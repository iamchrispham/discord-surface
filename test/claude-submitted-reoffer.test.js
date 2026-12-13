'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { ChannelType } = require('discord.js');

const { SurfaceState, READINESS } = require('../src/state');
const { createBindingWakeController } = require('../src/cli');
const { ClaudeChannel } = require('../src/claude-channel');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, postUnixJson, probeClaudeChannel } = require('../src/native');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');

const NATIVE_ID = '79e3da8e-94b4-4aff-8f88-b45b3a451dd1';
const OTHER_NATIVE_ID = '44444444-4444-4444-8444-444444444444';
const FIRST_INSTANCE = '11111111-1111-4111-8111-111111111111';
const SECOND_INSTANCE = '22222222-2222-4222-8222-222222222222';
const THIRD_INSTANCE = '33333333-3333-4333-8333-333333333333';
const REOFFER_DELAYS = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000];
const FIRST_ACK = { recorded: true, duplicate: false };
const DUPLICATE_ACK = { recorded: false, duplicate: true };

function acknowledgeNotifications(state, ids) {
  return ids.map(id => {
    const { nativeId, generation } = state.getMessage(id);
    const { recorded, duplicate } = recordNativeAcknowledgment(state, {
      provider: 'claude', messageId: id, nativeId, generation
    });
    return { recorded, duplicate };
  });
}

function listenerWakeFixture(t, { post, probe } = {}) {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-wake-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const endpoint = path.join(dir, 'listener.sock');
  const secretFile = path.join(dir, 'unused');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile });
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID, workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setIntakeBaseline(bound.channelId, '100', 'fixture');
  state.markIntakeBoundary(bound.channelId, READINESS.READY);
  state.setBindingReadiness(bound.channelId, READINESS.READY, 'listener ready', bound);
  const discordChannel = {
    id: bound.channelId, guildId: bound.guildId, type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }), messages: { async fetch() { return { async react() {} }; } }
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot' }, channels: { fetch: async () => discordChannel }, async login() {}, async destroy() {}
  });
  const gateway = new DiscordGateway({ state, client, fetchHistory: async (_channel, { after }) =>
    state.listMessages().filter(message => !after || BigInt(message.id) > BigInt(after)).map(message => ({
      id: message.id, guildId: '100', channelId: '101', author: { id: '900', bot: false },
      content: message.content, attachments: []
    })), providers: {
    claude: new ClaudeProvider({ post, waitForReply: () => ({ stopped: true }) })
  } });
  const reconcile = gateway.reconcilePending.bind(gateway);
  t.mock.method(gateway, 'reconcilePending', async (...args) => {
    const result = await reconcile(...args);
    // Exercise the schedule where dispatch settles before reconciliation returns.
    await gateway.consumer.waitForNativeWork();
    return result;
  });
  gateway.ready = true;
  gateway.transportReady = true;
  const errors = [];
  const controllers = [];
  let elapsed = 0;
  const createWake = () => {
    const controller = createBindingWakeController({
      getGateway: () => gateway, isReady: () => gateway.ready,
      isTransportReady: () => gateway.transportReady, isStopping: () => gateway.stopping,
      probeClaudeChannel: probe,
      elapsed: () => elapsed,
      logger: error => errors.push(error)
    });
    controllers.push(controller);
    return controller;
  };
  const wake = createWake();
  let listener;
  t.after(async () => {
    const drained = Promise.all(controllers.map(controller => controller.stop()));
    await gateway.stop();
    await drained;
    await listener?.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, gateway, state, wake, createWake, errors,
    elapse(ms) {
      elapsed += ms;
      t.mock.timers.tick(ms);
    },
    async startGateway() {
      state.recoverAfterRestart();
      await gateway.start(secretFile);
      assert.equal(gateway.transportReady, true);
      const current = state.getMessage('102');
      assert.equal(state.currentMessageBinding(current).ready, true, JSON.stringify(state.getIntakeWatermark('101')));
      await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
      wake.start();
      await wake.wait();
      assert.deepEqual(errors, []);
    },
    listenerIdentity() {
      return probeClaudeChannel(endpoint, { nativeId: NATIVE_ID, generation: bound.generation, workspace: dir, endpoint });
    },
    reofferOutcomes() {
      return state.listReceiptsOfKind('claude-reoffer-outcome').map(receipt => JSON.parse(receipt.detail));
    },
    async replaceListener(notification) {
      await listener?.stop();
      listener = new ClaudeChannel({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { notification } });
      await listener.start();
    },
    enqueue(id) {
      assert.equal(state.acceptDiscordMessage({
        id, guildId: bound.guildId, channelId: bound.channelId, authorId: '900', isBot: false,
        attachments: [], content: `Please handle request ${id}.`
      }).accepted, true);
      assert.equal(state.getMessage(id).state, 'accepted');
    },
    async trigger() {
      wake.request();
      await wake.wait();
      assert.deepEqual(errors, []);
    }
  };
}

async function startRuntime(t, f, delivered) {
  const runtimePath = require.resolve('../src/cli/runtime-lifecycle');
  const requireRuntime = createRequire(runtimePath);
  const runtimeProcess = Object.assign(new EventEmitter(), {
    stderr: { write: message => t.diagnostic(message) },
    exit: code => exited.resolve(code)
  });
  const exited = Promise.withResolvers();
  const runtimeModule = { exports: {} };
  const load = compileFunction(fs.readFileSync(runtimePath, 'utf8'), ['require', 'module', 'process'], { filename: runtimePath });
  load(id => id === '../discord'
    ? { ...requireRuntime(id), DiscordGateway: class { constructor() { return f.gateway; } } }
    : requireRuntime(id), runtimeModule, runtimeProcess);
  const { runRuntime } = runtimeModule.exports.createRuntimeLifecycle({
    openState: () => ({ paths: { bindLock: path.join(f.dir, 'unused-lock'), pid: path.join(f.dir, 'unused-pid') }, state: f.state }),
    resolveCourierRoute: () => null,
    acquireHeldLockUntilAvailable: async () => ({ release() {} }),
    writePid() {}
  });
  const timeout = new AbortController();
  try {
    const received = await Promise.race([delivered.then(() => true), runRuntime({}).then(() => false), delay(2000, false, { signal: timeout.signal })]);
    assert.equal(received, true, 'production run starts the submitted re-offer without a binding wake');
  } finally {
    timeout.abort();
    runtimeProcess.emit('SIGTERM');
    assert.equal(await exited.promise, 0);
  }
}

test('a replacement listener receives one notification for a message waiting at wake', { timeout: 10000 }, async t => {
  let posts = 0;
  const f = listenerWakeFixture(t, { post: (...args) => { posts += 1; return postUnixJson(...args); } });
  const previous = [];
  const replacement = [];
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));

  await f.trigger();

  assert.equal(f.state.getMessage('102').state, 'submitted');
  assert.deepEqual(previous, []);
  assert.deepEqual(replacement, ['102'], 'notifications received by the replacement in one wake');
  assert.equal(posts, 1, 'the wake makes no second POST to the original recipient');
  assert.deepEqual(f.reofferOutcomes(), []);
});

test('a handover in this wake prevents another POST to the same listener', { timeout: 10000 }, async t => {
  const received = [];
  let posts = 0;
  const f = listenerWakeFixture(t, {
    post(...args) {
      posts += 1;
      return postUnixJson(...args);
    }
  });
  const markSubmitted = f.state.markSubmitted.bind(f.state);
  // Isolate reconciliation's recipient evidence from the durable original-recipient fence.
  t.mock.method(f.state, 'markSubmitted', (id, cursor, marker) => markSubmitted(id, cursor, marker));
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');

  await f.trigger();

  assert.deepEqual(received, ['102']);
  assert.equal(f.state.submittedListenerInstanceId(f.state.getMessage('102')), undefined);
  assert.equal(posts, 1, 'the initial POST is the only request on the wire');
});

test('a suppressed attempt remains fenced across wake controller restarts', { timeout: 10000 }, async t => {
  const received = [];
  const replacement = [];
  let posts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      posts += 1;
      const result = await postUnixJson(...args);
      if (posts === 1) delete result.listenerInstanceId;
      if (posts === 3) throw Object.assign(new Error('response lost'), { wrote: true });
      return result;
    }
  });
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.trigger();
  assert.deepEqual(received, ['102']);

  const restart = async () => {
    const wake = f.createWake();
    wake.request();
    await wake.wait();
    assert.deepEqual(f.errors, []);
  };
  await restart();
  assert.equal(posts, 2, 'a confirmed suppression consumes the same attempt as a delivered duplicate');
  assert.deepEqual(received, ['102']);

  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
  await restart();
  assert.deepEqual(replacement, ['102'], 'a new listener remains eligible');
  assert.deepEqual(f.reofferOutcomes().map(outcome => outcome.outcome), ['duplicate_suppressed', 'uncertain']);
  await restart();
  assert.equal(posts, 3, 'an unanswered attempt remains fenced for the replacement');
  assert.deepEqual(replacement, ['102']);
});

test('a replacement listener receives previously submitted work after hand-over', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const handedOver = [];
  const replacement = [];
  await f.replaceListener(async event => handedOver.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(handedOver, ['102']);
  assert.equal(f.state.getMessage('102').state, 'submitted');
  assert.equal(f.state.hasNativeAcknowledgment(f.state.getMessage('102')), false);
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));

  await f.trigger();

  assert.deepEqual(replacement, ['102'], 'notifications for older submitted work the replacement had never received');
});

test('a no-write re-offer can deliver on a later wake without duplicating delivery', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const previous = [];
  const replacement = [];
  let attempts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      if (++attempts === 2) throw Object.assign(new Error('connect refused before writing'), { wrote: false });
      return postUnixJson(...args);
    }
  });
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(previous, ['102']);
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));

  await f.trigger();
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['not_submitted']);
  assert.deepEqual(replacement, []);
  await f.trigger();
  await f.wake.stop();
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
  f.elapse(999);
  await restarted.wait();
  assert.equal(attempts, 2, 'same-process and startup scans respect the persisted cooldown');

  f.elapse(1);
  await restarted.wait();
  assert.deepEqual(replacement, ['102'], 'a restarted Gateway delivers at the remaining floor without another event');
  restarted.request();
  await restarted.wait();
  assert.equal(attempts, 3, 'success consumes the retry across wakes and restarts');
  assert.deepEqual(replacement, ['102']);
});

async function refusedReofferFixture(t, failures = Infinity, canVerify = () => true, { omitOriginalIdentity = false } = {}) {
  let attempts = 0;
  let probes = 0;
  const previous = [];
  const received = [];
  const f = listenerWakeFixture(t, {
    async post(...args) {
      if (++attempts > 1 && attempts <= failures + 1) {
        throw Object.assign(new Error('connect refused before writing'), { wrote: false });
      }
      const result = await postUnixJson(...args);
      if (attempts === 1 && omitOriginalIdentity) delete result.listenerInstanceId;
      return result;
    },
    async probe(...args) {
      return await canVerify(++probes) ? probeClaudeChannel(...args) : null;
    }
  });
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  await f.trigger();
  assert.equal(attempts, 2);
  return { ...f, attempts: () => attempts, probes: () => probes, previous, received };
}

test('a known-unsent offer retries without another event after one elapsed second', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t, 1);
  const wallClock = Date.now();
  const dateNow = t.mock.method(Date, 'now', () => wallClock + 60_000);
  await f.trigger();
  assert.equal(f.attempts(), 2, 'a forward wall-clock jump cannot advance the retry');
  dateNow.mock.mockImplementation(() => wallClock - 60_000);
  f.elapse(999);
  await f.wake.wait();
  assert.equal(f.attempts(), 2);
  f.elapse(1);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102'], 'an elapsed timer wakes the binding despite a backward wall-clock jump');
  await f.trigger();
  assert.equal(f.attempts(), 3);
  assert.deepEqual(f.received, ['102']);
});

for (const obstruction of ['listener identity', 'binding readiness', 'transport readiness']) {
  test(`a due re-offer retries without a wake after losing ${obstruction}`, { timeout: 10000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await refusedReofferFixture(t, 1, turn => obstruction !== 'listener identity' || turn !== 2);
    const setReady = ready => {
      if (obstruction === 'binding readiness') {
        f.state.setBindingReadiness('101', ready ? READINESS.READY : READINESS.PENDING);
        assert.equal(f.state.currentMessageBinding(f.state.getMessage('102')).ready, ready);
      }
      if (obstruction === 'transport readiness') f.gateway.transportReady = ready;
    };
    setReady(false);
    f.elapse(1000);
    await f.wake.wait();
    assert.equal(f.attempts(), 2, 'the blocked turn made no POST');
    setReady(true);
    f.elapse(999);
    await f.wake.wait();
    assert.deepEqual(f.received, [], 'the failed pass waits before trying again');
    f.elapse(1);
    await f.wake.wait();
    assert.deepEqual(f.received, ['102'], 'the Gateway delivered without a reconnect or binding wake');
    await f.trigger();
    assert.equal(f.attempts(), 3, 'a later wake did not repeat delivery');
  });
}

test('failed identity checks back off without spending a single offer', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let canVerify = false;
  const f = await refusedReofferFixture(t, 1, turn => turn === 1 || canVerify);
  const delays = [1000, ...REOFFER_DELAYS];
  for (const [index, delay] of delays.entries()) {
    f.elapse(delay - 1);
    await f.wake.wait();
    assert.equal(f.probes(), index + 1);
    f.elapse(1);
    await f.wake.wait();
    assert.equal(f.probes(), index + 2);
  }
  assert.equal(f.attempts(), 2);
  assert.equal(f.reofferOutcomes().length, 1);
  canVerify = true;
  f.elapse(60_000);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102']);
});

test('stop prevents another probe after an identity failure', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t, 1, turn => turn !== 2);
  f.elapse(1000);
  await f.wake.wait();
  assert.equal(f.probes(), 2, 'the first retry reached its failed identity check');
  await f.wake.stop();
  f.elapse(60_000);
  await f.wake.wait();
  assert.equal(f.probes(), 2, 'the rearmed timer did not probe after stop');
  assert.equal(f.attempts(), 2);
});

test('a blocked turn does not spend a no-write offer or increase its delay', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t, 2, turn => turn !== 2);
  f.elapse(1000);
  await f.wake.wait();
  f.elapse(1000);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the third turn made the second known-unsent offer');
  f.elapse(1999);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the result waits for the two actual refusals');
  f.elapse(1);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102']);
});

test('refusal retries keep a one-minute cap and bounded rows beyond ten offers', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 24);
  const delays = [...REOFFER_DELAYS, ...Array(15).fill(60_000)];
  for (const [index, wait] of delays.entries()) {
    f.elapse(wait - 1);
    await f.wake.wait();
    assert.equal(f.attempts(), index + 2, 'the next attempt waits for its whole delay');
    f.elapse(1);
    await f.wake.wait();
    assert.equal(f.attempts(), index + 3, 'the timer wakes exactly one additional attempt');
    assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 1);
    assert.equal(f.reofferOutcomes().length, 1);
  }
  assert.deepEqual(f.received, ['102']);
  assert.equal(f.state.getMessage('102').state, 'submitted');
  await f.trigger();
  assert.equal(f.attempts(), 26, 'success closes the retry');
});

test('a ready wake respects the remaining cooldown at maximum backoff', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 10);
  for (const wait of REOFFER_DELAYS) {
    f.elapse(wait);
    await f.wake.wait();
  }
  assert.equal(f.attempts(), 11);
  await f.trigger();
  await f.trigger();
  assert.equal(f.attempts(), 11, 'ordinary wakes preserve the maximum cooldown');
  f.elapse(60_000);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102']);
});

for (const obstruction of ['transport', 'identity']) {
  test(`a due offer blocked by ${obstruction} delivers without another wake`, { timeout: 10000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let pause = false;
    const f = await refusedReofferFixture(t, 10, async () => {
      if (!pause) return true;
      entered.resolve();
      await release.promise;
      return obstruction !== 'identity';
    });
    for (const wait of REOFFER_DELAYS) {
      f.elapse(wait);
      await f.wake.wait();
    }
    assert.equal(f.attempts(), 11);
    pause = true;
    f.elapse(60_000);
    await entered.promise;
    if (obstruction === 'transport') f.gateway.transportReady = false;
    release.resolve();
    await f.wake.wait();
    assert.equal(f.attempts(), 11, 'a blocked turn makes no offer');
    pause = false;
    f.gateway.transportReady = true;
    f.elapse(999);
    await f.wake.wait();
    assert.deepEqual(f.received, []);
    f.elapse(1);
    await f.wake.wait();
    assert.deepEqual(f.received, ['102']);
    await f.trigger();
    assert.equal(f.attempts(), 12, 'later wakes do not POST again');
  });
}

test('a restart continues a saved no-write without a recorded original recipient', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 1, () => true, { omitOriginalIdentity: true });
  await f.wake.stop();
  f.elapse(750);
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
  f.elapse(249);
  await restarted.wait();
  assert.equal(f.attempts(), 2, 'startup preserves the remaining no-write delay');
  assert.deepEqual(f.received, []);
  f.elapse(1);
  await restarted.wait();
  assert.deepEqual(f.received, ['102'], 'the restarted timer delivers without an ordinary wake');
  restarted.request();
  await restarted.wait();
  assert.equal(f.attempts(), 3);
  assert.deepEqual(acknowledgeNotifications(f.state, [...f.previous, ...f.received]), [FIRST_ACK, DUPLICATE_ACK]);
});

test('startup preserves the remaining delay at maximum backoff', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 10);
  for (const wait of REOFFER_DELAYS) {
    f.elapse(wait);
    await f.wake.wait();
  }
  await f.wake.stop();
  f.elapse(45_000);
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
  f.elapse(14_999);
  await restarted.wait();
  assert.deepEqual(f.received, []);
  f.elapse(1);
  await restarted.wait();
  assert.deepEqual(f.received, ['102']);
  restarted.request();
  await restarted.wait();
  assert.equal(f.attempts(), 12);
});

test('a no-write schedules a successor even without a recorded original recipient', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 1, undefined, { omitOriginalIdentity: true });
  const other = [];
  await f.replaceListener(async event => other.push(event.params.meta.messageId));
  f.elapse(1000);
  await f.wake.wait();
  assert.deepEqual(other, ['102'], 'the scheduled check offers to the verified successor');
  await f.trigger();
  await f.trigger();
  f.elapse(600_000);
  await f.wake.wait();
  assert.deepEqual(f.received, []);
  assert.deepEqual(other, ['102'], 'later wakes do not repeat the offer');
  assert.equal(f.attempts(), 3);
  assert.deepEqual(acknowledgeNotifications(f.state, [...f.previous, ...other]), [FIRST_ACK, DUPLICATE_ACK]);
});

function retryWalk(t, ids = ['102']) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const controllers = [];
  t.after(() => Promise.all(controllers.map(wake => wake.stop())));
  const f = listenerWakeFixture(t);
  const timers = new Map();
  let now = Date.now();
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const handle = { unref() {} };
    timers.set(handle, { callback, at: now + delay });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', handle => timers.delete(handle));
  for (const id of ids) {
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    f.state.markSubmitted(id, null, null, FIRST_INSTANCE);
  }
  const posts = [];
  const checks = [];
  const errors = [];
  const gates = {
    ready: true, listener: SECOND_INSTANCE, probe: async () => {},
    reconcile: async () => {}, outcome: 'not_submitted'
  };
  const deliveries = [];
  let activeProbes = 0;
  let maxProbes = 0;
  let verified;
  const gateway = {
    state: f.state,
    providers: { claude: { async dispatch(message) {
      posts.push([message.id, gates.listener]);
      if (gates.beforeDispatch) await gates.beforeDispatch(message);
      if (gates.outcome !== 'not_submitted') deliveries.push([message.id, gates.listener]);
      if (gates.outcome === 'throw') throw new Error('POST response lost');
      if (gates.outcome) return { status: gates.outcome, listenerInstanceId: gates.listener };
    } } },
    async recoverTransport() { return { ready: true }; },
    reconcilePending: () => gates.reconcile()
  };
  function createWake() {
    const controller = createBindingWakeController({
      getGateway: () => gateway,
      isReady: () => gates.ready,
      isTransportReady: () => gates.ready,
      elapsed: () => now,
      async probeClaudeChannel() {
        checks.push(now);
        maxProbes = Math.max(maxProbes, ++activeProbes);
        verified = undefined;
        try {
          await gates.probe();
          verified = gates.listener;
          return { listenerInstanceId: verified };
        } finally {
          activeProbes -= 1;
        }
      },
      logger: error => errors.push(error)
    });
    controllers.push(controller);
    return controller;
  }
  let controller = createWake();
  async function request() {
    controller.request();
    await controller.wait();
  }
  async function start() {
    controller.start();
    await controller.wait();
  }
  function advance(ms) {
    now += ms;
    t.mock.timers.tick(ms);
    for (const [handle, timer] of timers) {
      if (timer.at <= now && timers.delete(handle)) timer.callback();
    }
  }
  async function tick(ms) {
    advance(ms);
    await controller.wait();
  }
  function assertTimer(delay) {
    assert.deepEqual([...timers.values()].map(timer => timer.at - now), delay === null ? [] : [delay]);
  }
  return {
    ...f, gates, posts, checks, errors, assertTimer, request, start, advance, tick,
    deliveries, timers, activeProbes: () => activeProbes, maxProbes: () => maxProbes,
    verified: () => verified,
    forgetProbe: () => { verified = undefined; },
    requestNow: () => controller.request(),
    startNow: () => controller.start(),
    wait: () => controller.wait(), stop: () => controller.stop(),
    async restart() {
      await controller.stop();
      verified = undefined;
      controller = createWake();
      await start();
    }
  };
}

test('an overdue retry waits a full second after the active pass finishes', async t => {
  const f = retryWalk(t, ['102', '103']);
  f.gates.beforeDispatch = async message => {
    if (message.id === '103') {
      f.advance(2500);
      f.gates.outcome = 'submitted';
    }
  };
  await f.start();
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103']);
  assert.deepEqual(f.deliveries, [['103', SECOND_INSTANCE]]);

  const [startedAt] = f.checks;
  const passTimes = () => f.checks.map(at => at - startedAt);
  f.gates.outcome = 'submitted';
  await f.tick(0);
  assert.deepEqual(passTimes(), [0], 'an overdue retry cannot start an immediate pass');
  await f.tick(999);
  assert.deepEqual(passTimes(), [0], 'only the initial pass has run before the floor expires');
  await f.tick(1);
  assert.deepEqual(passTimes(), [0, 3500]);
  assert.deepEqual(f.deliveries, [['103', SECOND_INSTANCE], ['102', SECOND_INSTANCE]]);
});

test('an unready replacement receives the message without a second wake', async t => {
  const f = retryWalk(t);
  await f.start();
  f.gates.listener = THIRD_INSTANCE;
  f.gates.outcome = 'submitted';
  f.state.setBindingReadiness('101', READINESS.PENDING);
  await f.tick(1000);
  assert.deepEqual(f.deliveries, []);
  f.state.setBindingReadiness('101', READINESS.READY);
  await f.tick(1000);
  assert.deepEqual(f.deliveries, [['102', THIRD_INSTANCE]]);
});

test('a returning listener keeps its no-write retry across restart', async t => {
  const f = retryWalk(t);
  await f.start();
  f.gates.listener = THIRD_INSTANCE;
  await f.request();
  f.gates.listener = SECOND_INSTANCE;
  f.gates.outcome = 'submitted';
  await f.restart();
  await f.tick(1000);
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE], ['102', THIRD_INSTANCE], ['102', SECOND_INSTANCE]]);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
});

test('startup retries a failed first store read without a wake', async t => {
  const f = retryWalk(t);
  const read = f.state.recoveryCandidates.bind(f.state);
  let fail = true;
  t.mock.method(f.state, 'recoveryCandidates', (...args) => {
    if (fail) throw new Error('first candidate read refused');
    return read(...args);
  });
  f.gates.outcome = 'submitted';
  await f.start();
  assert.deepEqual(f.deliveries, []);
  assert.equal(f.errors.length, 1);
  fail = false;
  await f.tick(1000);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
});

test('a throwing ordinary wake leaves the startup offer runnable', async t => {
  const f = retryWalk(t);
  f.gates.reconcile = async () => {
    f.startNow();
    throw new Error('ordinary reconciliation refused');
  };
  f.gates.outcome = 'submitted';
  await f.request();
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
});

test('a suspended ordinary wake cannot hide an elapsed retry', async t => {
  const f = retryWalk(t);
  await f.start();
  const pause = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.gates.reconcile = () => { entered.resolve(); return pause.promise; };
  f.requestNow();
  await entered.promise;
  try {
    f.gates.outcome = 'submitted';
    f.advance(1000);
    // Drain only microtasks. The ordinary wake remains suspended.
    for (let turn = 0; turn < 32; turn += 1) await Promise.resolve();
    assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
  } finally {
    pause.resolve();
    await f.wait();
  }
});

async function walkReofferEvents(t, seed) {
  const f = retryWalk(t, ['102', '103']);
  const read = f.state.recoveryCandidates.bind(f.state);
  const write = f.state.receipt.bind(f.state);
  let failRead = false;
  let failWrite = false;
  let failProbe = false;
  let failWake = false;
  t.mock.method(f.state, 'recoveryCandidates', (...args) => {
    if (failRead) throw new Error('candidate read refused');
    return read(...args);
  });
  t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (failWrite && kind === 'claude-reoffer-attempt') throw new Error('attempt refused');
    return write(id, kind, detail);
  });
  f.gates.probe = async () => {
    if (failProbe) throw new Error('identity unavailable');
  };
  f.gates.reconcile = async () => {
    if (failWake) throw new Error('ordinary reconciliation refused');
  };
  const events = [
    ['wake', () => f.request()],
    ['transport down', () => { f.gates.ready = false; f.forgetProbe(); }],
    ['transport ready', () => { f.gates.ready = true; return f.start(); }],
    ['listener replaced', () => {
      if (f.gates.listener !== THIRD_INSTANCE) f.forgetProbe();
      f.gates.listener = THIRD_INSTANCE;
    }],
    ['listener returns', () => {
      if (f.gates.listener !== SECOND_INSTANCE) f.forgetProbe();
      f.gates.listener = SECOND_INSTANCE;
    }],
    ['listener check fails', () => { failProbe = !failProbe; }],
    ['store read throws', () => { failRead = !failRead; }],
    ['attempt write throws', () => { failWrite = !failWrite; }],
    ['dispatch submits', () => { f.gates.outcome = 'submitted'; }],
    ['dispatch refuses', () => { f.gates.outcome = 'not_submitted'; }],
    ['dispatch gives no result', () => { f.gates.outcome = null; }],
    ['dispatch throws', () => { f.gates.outcome = 'throw'; }],
    ['ordinary wake throws', () => { failWake = !failWake; return f.request(); }],
    ['timer advances', () => f.tick(60_000)],
    ['stop', async () => { await f.stop(); stopped = true; }],
    ['restart', async () => { await f.restart(); stopped = false; }]
  ];
  let stopped = false;
  const sequence = ['start with two no-writes'];
  await f.start();
  let rng = seed;
  for (let step = 0; step < 32; step += 1) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const [name, action] = events[(rng >>> 16) % events.length];
    sequence.push(name);
    const context = `seed=${seed} step=${step + 1}: ${sequence.join(', ')}`;
    await action();
    assert.ok(f.timers.size <= 1, `I3 timers: ${context}, received ${f.timers.size}`);
    assert.ok(f.maxProbes() <= 1, `I3 passes: ${context}`);
    assert.equal(new Set(f.deliveries.map(pair => JSON.stringify(pair))).size, f.deliveries.length, `I2: ${context}`);
    if (stopped) {
      assert.equal(f.timers.size + f.activeProbes(), 0, `I4: ${context}`);
    } else if (f.gates.ready && f.verified() === f.gates.listener) {
      const owed = ['102', '103'].some(id => {
        const matches = row => row.discord_id === id && JSON.parse(row.detail).listenerInstanceId === f.gates.listener;
        const attempt = f.state.listReceiptsOfKind('claude-reoffer-attempt').filter(matches).at(-1);
        const outcome = f.state.listReceiptsOfKind('claude-reoffer-outcome').filter(matches).at(-1);
        return attempt && outcome?.id > attempt.id && JSON.parse(outcome.detail).outcome === 'not_submitted';
      });
      if (owed) assert.ok(f.timers.size || f.activeProbes(), `I1: ${context}`);
    }
  }
}

test('submitted re-offer invariants hold through seeded controller sequences', async t => {
  for (let seed = 1; seed <= 16; seed += 1) {
    await t.test(`seed ${seed}`, subtest => walkReofferEvents(subtest, seed));
  }
});

test('overlapping wakes keep one pass and one timer for two refusals', { timeout: 10000 }, async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.request();
  f.assertTimer(1000);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.gates.probe = () => { entered.resolve(); return release.promise; };
  f.advance(1000);
  await entered.promise;
  try {
    f.assertTimer(null);
    f.startNow();
    f.startNow();
    await Promise.resolve();
    assert.equal(f.activeProbes(), 1);
  } finally {
    release.resolve();
  }
  await f.wait();
  assert.equal(f.maxProbes(), 1);
  assert.equal(f.checks.length, 3, 'readiness events during a pass coalesce into one later pass');
  assert.equal(f.posts.length, 4, 'only the elapsed timer lets both rows post again');
  f.assertTimer(2000);
  await f.stop();
  f.assertTimer(null);
  await f.tick(600_000);
  assert.equal(f.posts.length, 4);
});

test('a refused startup attempt write preserves the old no-write proof and retries', { timeout: 10000 }, async t => {
  const f = retryWalk(t);
  await f.request();
  await f.stop();
  f.advance(1000);
  f.state.db.exec(`
    CREATE TEMP TABLE reoffer_test_refusal (enabled INTEGER NOT NULL);
    INSERT INTO reoffer_test_refusal VALUES (1);
    CREATE TEMP TRIGGER refuse_reoffer_test_attempt BEFORE INSERT ON main.receipts
    WHEN NEW.kind = 'claude-reoffer-attempt' AND (SELECT enabled FROM reoffer_test_refusal) = 1
    BEGIN SELECT RAISE(FAIL, 'temporary attempt write refusal'); END;
  `);
  await f.restart();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /temporary attempt write refusal/);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['not_submitted']);

  f.state.db.exec('UPDATE reoffer_test_refusal SET enabled = 0');
  f.gates.outcome = 'submitted';
  await f.tick(999);
  assert.equal(f.posts.length, 1);
  await f.tick(1);
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE], ['102', SECOND_INSTANCE]]);
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['submitted']);
});

test('a read failure before the binding loop preserves both due submissions', { timeout: 10000 }, async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.request();
  const listBindings = t.mock.method(f.state, 'listBindings', () => { throw new Error('temporary binding read failure'); });
  await f.tick(1000);
  listBindings.mock.restore();
  assert.ok(f.errors.length > 0);
  for (const error of f.errors) assert.match(error.message, /temporary binding read failure/);
  assert.equal(f.posts.length, 2);

  f.gates.outcome = 'submitted';
  await f.tick(1000);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103', '102', '103']);
  assert.deepEqual(f.deliveries.map(([id]) => id), ['102', '103']);
});

test('a saved attempt with a refused outcome write stays fenced through restart', { timeout: 10000 }, async t => {
  const f = retryWalk(t);
  await f.request();
  const receipt = f.state.receipt.bind(f.state);
  const write = t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (kind === 'claude-reoffer-outcome') throw new Error('temporary outcome write refusal');
    return receipt(id, kind, detail);
  });
  f.gates.outcome = 'submitted';
  await f.tick(1000);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /temporary outcome write refusal/);
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 1);
  assert.deepEqual(f.reofferOutcomes(), []);
  await f.stop();
  write.mock.restore();
  await f.restart();
  await f.request();
  await f.tick(600_000);
  assert.equal(f.posts.length, 2, 'an uncertain attempt stays closed after restart');
  assert.deepEqual(f.reofferOutcomes(), []);
});

test('a refused outcome write can be completed in place before the next POST', async t => {
  const f = retryWalk(t, ['102', '103']);
  const receipt = f.state.receipt.bind(f.state);
  const write = t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (kind === 'claude-reoffer-outcome') throw new Error('temporary outcome write refusal');
    return receipt(id, kind, detail);
  });
  await f.start();
  assert.deepEqual(f.posts.map(([id]) => id), ['102']);
  assert.deepEqual(f.reofferOutcomes(), []);
  write.mock.restore();
  f.gates.outcome = 'submitted';
  await f.tick(1000);
  assert.deepEqual(f.deliveries.map(([id]) => id), ['102', '103']);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '102', '103']);
});

test('refusing receipt cleanup rolls back the write-ahead attempt', async t => {
  const f = retryWalk(t);
  await f.start();
  const before = f.state.listReceipts().filter(row => row.kind.startsWith('claude-reoffer-'));
  f.state.db.exec(`
    CREATE TEMP TABLE reoffer_cleanup_refusal (enabled INTEGER NOT NULL);
    INSERT INTO reoffer_cleanup_refusal VALUES (1);
    CREATE TEMP TRIGGER refuse_reoffer_cleanup BEFORE DELETE ON main.receipts
    WHEN OLD.kind = 'claude-reoffer-attempt' AND (SELECT enabled FROM reoffer_cleanup_refusal) = 1
    BEGIN SELECT RAISE(FAIL, 'temporary receipt cleanup refusal'); END;
  `);
  await f.tick(1000);
  assert.deepEqual(f.state.listReceipts().filter(row => row.kind.startsWith('claude-reoffer-')), before);
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE]]);
  assert.match(f.errors[0]?.message, /temporary receipt cleanup refusal/);
  f.state.db.exec('UPDATE reoffer_cleanup_refusal SET enabled = 0');
  f.gates.outcome = 'submitted';
  await f.tick(1000);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['submitted']);
});

test('a refused entry with a due sibling keeps custody of both retries', { timeout: 10000 }, async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.request();
  const receipt = f.state.receipt.bind(f.state);
  const write = t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (id === '102' && kind === 'claude-reoffer-attempt') throw new Error('temporary first-entry write failure');
    return receipt(id, kind, detail);
  });
  f.gates.outcome = 'submitted';
  await f.tick(1000);
  write.mock.restore();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /temporary first-entry write failure/);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103', '103']);
  await f.tick(1000);
  assert.deepEqual(f.deliveries.map(([id]) => id), ['103', '102']);
});

for (const interruption of ['transport drop', 'reconciliation error']) {
  test(`a due offer survives an ordinary wake interrupted by ${interruption}`, { timeout: 10000 }, async t => {
    const f = retryWalk(t);
    await f.request();
    f.gates.reconcile = async () => {
      if (interruption === 'reconciliation error') throw new Error('temporary reconciliation error');
      f.gates.ready = false;
    };
    await f.request();
    assert.deepEqual(f.deliveries, []);
    f.gates.reconcile = async () => {};
    f.gates.ready = true;
    f.gates.outcome = 'submitted';
    await f.tick(1000);
    assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
  });
}

test('old replacement receipts cannot suppress delivery to a returning listener', async t => {
  const f = retryWalk(t);
  await f.start();
  const [attempt] = f.state.listReceiptsOfKind('claude-reoffer-attempt');
  f.state.receipt('102', 'claude-reoffer-listener-replaced', JSON.parse(attempt.detail));
  f.gates.outcome = 'submitted';
  await f.restart();
  await f.tick(1000);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-listener-replaced').length, 1);
});

test('observing replacements never writes a retirement row', async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.start();
  for (const listener of [THIRD_INSTANCE, SECOND_INSTANCE, THIRD_INSTANCE]) {
    f.gates.listener = listener;
    await f.tick(60_000);
  }
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-listener-replaced').length, 0);
  assert.deepEqual(f.posts.map(([id, listener]) => [id, listener]), [
    ['102', SECOND_INSTANCE], ['103', SECOND_INSTANCE], ['102', THIRD_INSTANCE], ['103', THIRD_INSTANCE],
    ['102', SECOND_INSTANCE], ['103', SECOND_INSTANCE], ['102', THIRD_INSTANCE], ['103', THIRD_INSTANCE]
  ]);
});

test('a backward clock step before restart cannot extend the retry past one minute', async t => {
  const f = retryWalk(t);
  await f.start();
  for (const wait of REOFFER_DELAYS.slice(0, 6)) await f.tick(wait);
  const clock = Date.now();
  t.mock.method(Date, 'now', () => clock - 120_000);
  f.gates.outcome = 'submitted';
  await f.restart();
  await f.tick(59_999);
  assert.deepEqual(f.deliveries, []);
  await f.tick(1);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
});

test('an endpoint changed during its probe is checked again before any POST', async t => {
  const f = retryWalk(t);
  f.gates.outcome = 'submitted';
  f.gates.probe = async () => {
    f.state.db.prepare('UPDATE bindings SET endpoint=? WHERE channel_id=?')
      .run(path.join(f.dir, 'replacement.sock'), '101');
    f.gates.probe = async () => {};
  };
  await f.start();
  assert.deepEqual(f.posts, [], 'the old endpoint lost its authority before the attempt write');
  await f.tick(1000);
  assert.deepEqual(f.deliveries, [['102', SECOND_INSTANCE]]);
});

test('stopping the wake controller cancels the next refusal timer', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t);
  f.elapse(1000);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the retry was active before stopping');
  await f.wake.stop();
  f.elapse(60_000);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'stop cancels the pending retry');
});

test('a pending timer does not wake a binding after native acknowledgment', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t);
  const message = f.state.getMessage('102');
  const ack = recordNativeAcknowledgment(f.state, {
    provider: 'claude', messageId: message.id, nativeId: message.nativeId, generation: message.generation
  });
  assert.equal(ack.duplicate, false);
  const probes = f.probes();
  f.elapse(1000);
  await f.wake.wait();
  assert.equal(f.probes(), probes, 'an acknowledged submission does not wake the listener');
  assert.equal(f.attempts(), 2);
});

test('an unreadable no-write outcome time permits an immediate retry', { timeout: 10000 }, async t => {
  const f = await refusedReofferFixture(t, 1);
  const [outcome] = f.state.listReceiptsOfKind('claude-reoffer-outcome');
  f.state.db.prepare('UPDATE receipts SET created_at=? WHERE id=?').run('invalid', outcome.id);
  const restarted = f.createWake();
  restarted.request();
  await restarted.wait();
  assert.deepEqual(f.received, ['102']);
});

test('a lost response fences the listener verified after a replacement during POST', { timeout: 10000 }, async t => {
  const received = [];
  const later = [];
  let attempts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      if (++attempts !== 2) return postUnixJson(...args);
      await f.replaceListener(async event => received.push(event.params.meta.messageId));
      await postUnixJson(...args);
      throw Object.assign(new Error('response lost after notification'), { wrote: true });
    }
  });
  await f.replaceListener(async () => {});
  f.enqueue('102');
  await f.gateway.reconcilePending();
  await f.replaceListener(async () => assert.fail('the listener probed before the offer is replaced'));
  await f.trigger();
  assert.deepEqual(received, ['102']);
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['uncertain']);

  await f.trigger();
  const restarted = f.createWake();
  restarted.request();
  await restarted.wait();
  assert.equal(attempts, 2, 'neither a wake nor a restart sends to a possible recipient');
  await f.replaceListener(async event => later.push(event.params.meta.messageId));
  await f.trigger();
  assert.equal(attempts, 3);
  assert.deepEqual(later, ['102'], 'a later listener outside the uncertainty fence remains eligible');
});

test('Gateway startup re-offers to a listener attached during the stop', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const previous = [];
  const replacement = [];
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(previous, ['102']);
  assert.equal(f.state.getMessage('102').state, 'submitted');
  const delivered = Promise.withResolvers();
  await f.replaceListener(async event => {
    replacement.push(event.params.meta.messageId);
    delivered.resolve();
  });

  await startRuntime(t, f, delivered.promise);
  assert.deepEqual(replacement, ['102'], 'startup delivers with no attach wake');
});

test('Gateway startup skips a recorded handover to the listener that is still attached', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(received, ['102']);

  await f.startGateway();
  assert.deepEqual(received, ['102'], 'startup does not duplicate the original notification');
  assert.deepEqual(f.reofferOutcomes(), [], 'the original receipt names the current listener');
});

for (const scenario of [
  { name: 'incumbent remembers', outcome: 'duplicate_suppressed' },
  { name: 'replacement attached during the stop', outcome: 'submitted', replace: true },
  { name: 'incumbent forgot', outcome: 'submitted', later: 65 }
]) {
  test(`startup offers an unrecorded submission when the ${scenario.name}`, { timeout: 10000 }, async t => {
    const f = listenerWakeFixture(t);
    const received = [];
    const replacement = [];
    await f.replaceListener(async event => received.push(event.params.meta.messageId));
    f.enqueue('102');
    await f.gateway.reconcilePending();
    const { changes } = f.state.db.prepare(`UPDATE receipts SET detail=json_remove(detail, '$.listenerInstanceId', '$.nativeId', '$.generation')
      WHERE discord_id=? AND kind='submitted'`).run('102');
    assert.equal(changes, 1);
    assert.equal(f.state.submittedListenerInstanceId(f.state.getMessage('102')), undefined);
    const fillers = scenario.later ? await evictFirstNotification(f, scenario.later) : [];
    if (scenario.replace) await f.replaceListener(async event => replacement.push(event.params.meta.messageId));

    await f.startGateway();
    assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), [scenario.outcome], 'startup settles the offer without a wake');
    f.wake.start();
    await f.wake.wait();
    await f.trigger();
    assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), [scenario.outcome], 'the recorded outcome fences later scans');
    const repeated = scenario.later ? ['102'] : [];
    assert.deepEqual(received, ['102', ...fillers, ...repeated]);
    assert.deepEqual(replacement, scenario.replace ? ['102'] : []);
    const expectedAcks = ['102', ...fillers].map(() => FIRST_ACK);
    if (scenario.replace || scenario.later) expectedAcks.push(DUPLICATE_ACK);
    assert.deepEqual(acknowledgeNotifications(f.state, [...received, ...replacement]), expectedAcks);
  });
}

test('an unrecorded submission gets one offer per listener instance until pickup', { timeout: 10000 }, async t => {
  let offers = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      offers += 1;
      return postUnixJson(...args);
    }
  });
  f.enqueue('102');
  assert.equal(f.state.claimDispatch('102').claimed, true);
  assert.equal(f.state.markSubmitted('102').state, 'submitted');
  assert.equal(f.state.submittedListenerInstanceId(f.state.getMessage('102')), undefined);

  const notifications = [];
  async function attachListener() {
    const received = [];
    await f.replaceListener(async event => received.push(event.params.meta.messageId));
    notifications.push(received);
  }

  await attachListener();
  await f.startGateway();
  await attachListener();
  await f.trigger();
  await attachListener();
  await f.trigger();
  assert.equal(offers, 3);
  assert.deepEqual(notifications, [['102'], ['102'], ['102']]);

  await f.trigger();
  assert.equal(offers, 3, 'a second sweep for the third listener makes no offer');

  assert.deepEqual(acknowledgeNotifications(f.state, ['102']), [FIRST_ACK]);
  await attachListener();
  await f.trigger();
  assert.equal(offers, 3, 'pickup stops offers to future listeners');
  assert.deepEqual(notifications, [['102'], ['102'], ['102'], []]);
});

test('startup and wake hold an unrecorded submission until a listener reports its identity', { timeout: 10000 }, async t => {
  let reportsIdentity = false;
  let posts = 0;
  const received = [];
  const f = listenerWakeFixture(t, {
    async post(...args) {
      posts += 1;
      const result = await postUnixJson(...args);
      if (!reportsIdentity) delete result.listenerInstanceId;
      return result;
    },
    async probe(...args) {
      const proof = await probeClaudeChannel(...args);
      if (proof && !reportsIdentity) delete proof.listenerInstanceId;
      return proof;
    }
  });
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.equal(f.state.submittedListenerInstanceId(f.state.getMessage('102')), undefined);

  await f.startGateway();
  await f.trigger();
  assert.equal(posts, 1, 'without a verified listener, only the original POST is sent');
  assert.deepEqual(f.reofferOutcomes(), []);
  const replacement = [];
  reportsIdentity = true;
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
  f.wake.start();
  await f.wake.wait();
  assert.deepEqual(received, ['102']);
  assert.deepEqual(replacement, ['102'], 'a verified replacement receives the offer without a wake');
  assert.equal(posts, 2);
  assert.deepEqual(acknowledgeNotifications(f.state, [...received, ...replacement]), [FIRST_ACK, DUPLICATE_ACK]);
});

async function evictFirstNotification(f, later = 64) {
  const ids = Array.from({ length: later }, (_, index) => String(103 + index));
  for (const id of ids) {
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    assert.equal((await f.gateway.providers.claude.dispatch(f.state.getMessage(id))).status, 'submitted');
    f.state.markSubmitted(id);
    f.state.transition(id, 'submitted', 'replied', 'fixture-listener-memory');
  }
  return ids;
}

test('Gateway startup does not repeat a recorded handover after listener memory evicts it', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(received, ['102']);
  assert.equal(f.state.getMessage('102').state, 'submitted');

  await evictFirstNotification(f);
  assert.equal(received.length, 65);

  await f.startGateway();
  assert.equal(received.filter(id => id === '102').length, 1, 'startup cannot notify the same listener twice after eviction');
});

test('an older no-write outcome cannot reopen a later interrupted attempt', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = listenerWakeFixture(t);
  await f.replaceListener(async () => {});
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.equal(f.state.getMessage('102').state, 'submitted');
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  const { listenerInstanceId, generation } = await f.listenerIdentity();
  const detail = { listenerInstanceId, generation, nativeId: NATIVE_ID };
  f.state.receipt('102', 'claude-reoffer-attempt', detail);
  f.state.receipt('102', 'claude-reoffer-outcome', { ...detail, outcome: 'not_submitted' });
  f.state.receipt('102', 'claude-reoffer-attempt', detail);
  f.elapse(1000);

  await f.trigger();
  assert.deepEqual(received, [], 'a later attempt without an outcome may already have posted');
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 2);
});

test('an unreadable re-offer outcome does not block delivery to a replacement', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const previous = [];
  const replacement = [];
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.trigger();
  assert.deepEqual(previous, ['102']);
  const current = f.state.getMessage('102');
  const { listenerInstanceId } = await f.listenerIdentity();
  const detail = { nativeId: current.nativeId, generation: current.generation, listenerInstanceId };
  f.state.receipt('102', 'claude-reoffer-attempt', detail);
  f.state.receipt('102', 'claude-reoffer-outcome', { ...detail, outcome: 'duplicate_suppressed' });
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 1);

  // A negative row ID breaks the read without affecting the next generated ID.
  const { changes } = f.state.db.prepare('UPDATE receipts SET id=?, discord_id=NULL WHERE kind=?')
    .run(-9007199254740992n, 'claude-reoffer-outcome');
  assert.equal(changes, 1);
  assert.throws(() => f.state.listReceiptsOfKind('claude-reoffer-outcome'), { code: 'ERR_OUT_OF_RANGE' });
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
  f.wake.request();
  await f.wake.wait();

  assert.deepEqual(replacement, ['102'], 'the replacement receives work despite the unreadable outcome');
  assert.deepEqual(f.errors, []);
});

test('the listener notifies on a matching hint for a message it never notified', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  const { listenerInstanceId: alreadyHandedTo } = await f.listenerIdentity();
  assert.ok(alreadyHandedTo);
  f.enqueue('102');
  assert.equal(f.state.claimDispatch('102').claimed, true);
  f.state.markSubmitted('102');

  const result = await f.gateway.providers.claude.dispatch(f.state.getMessage('102'), { alreadyHandedTo });

  assert.deepEqual(received, ['102'], 'a matching hint alone cannot suppress the first notification');
  assert.equal(result.status, 'submitted');
  assert.equal(result.duplicateSuppressed, undefined);
});

test('the listener notifies on a matching hint after notification evidence is evicted', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  const { listenerInstanceId: alreadyHandedTo } = await f.listenerIdentity();
  assert.ok(alreadyHandedTo);
  const provider = f.gateway.providers.claude;
  const ids = Array.from({ length: 65 }, (_, index) => String(102 + index));
  for (const id of ids) {
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    assert.equal((await provider.dispatch(f.state.getMessage(id))).status, 'submitted');
    f.state.markSubmitted(id);
  }
  assert.deepEqual(received, ids);

  const oldest = await provider.dispatch(f.state.getMessage(ids[0]), { alreadyHandedTo });
  assert.deepEqual(received.slice(ids.length), [ids[0]], 'the evicted message is notified again');
  assert.equal(oldest.status, 'submitted');
  assert.equal(oldest.duplicateSuppressed, undefined);

  const newest = await provider.dispatch(f.state.getMessage(ids.at(-1)), { alreadyHandedTo });
  assert.equal(newest.duplicateSuppressed, true, 'recent notification evidence survives eviction');
  assert.deepEqual(received, [...ids, ids[0]]);
});

test('an attach wake re-offers work still dispatching when the old listener received it', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const oldAccepted = Promise.withResolvers();
  const releaseDispatch = Promise.withResolvers();
  const replacement = [];
  const provider = f.gateway.providers.claude;
  const dispatch = provider.dispatch.bind(provider);
  t.mock.method(provider, 'dispatch', async message => {
    const result = await dispatch(message);
    oldAccepted.resolve(result);
    await releaseDispatch.promise;
    return result;
  });
  let stateAtNotification;
  await f.replaceListener(async () => { stateAtNotification = f.state.getMessage('102').state; });
  f.enqueue('102');
  const original = f.gateway.consumer.processAccepted({ id: '102' });
  try {
    assert.equal((await oldAccepted.promise).status, 'submitted');
    assert.equal(stateAtNotification, 'dispatching');
    assert.equal(f.state.getMessage('102').state, 'dispatching');
    await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
    const reconcile = f.gateway.reconcilePending.bind(f.gateway);
    t.mock.method(f.gateway, 'reconcilePending', async (...args) => {
      releaseDispatch.resolve();
      return reconcile(...args);
    });

    await f.trigger();
    const afterAttach = [...replacement];
    await f.trigger();
    await f.trigger();

    assert.equal(f.state.getMessage('102').state, 'submitted');
    assert.deepEqual(replacement, ['102'], 'the replacement receives the in-flight submission exactly once');
    assert.deepEqual(afterAttach, replacement, 'the submission arrives on the attach wake');
  } finally {
    releaseDispatch.resolve();
    await original;
  }
});

test('a listener attached during waiting delivery gets the next wake', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const handedOver = [];
  const replacement = [];
  await f.replaceListener(async event => handedOver.push(event.params.meta.messageId));
  f.enqueue('102');
  const reconcile = f.gateway.reconcilePending.bind(f.gateway);
  let replaced = false;
  t.mock.method(f.gateway, 'reconcilePending', async (...args) => {
    const result = await reconcile(...args);
    if (!replaced) {
      replaced = true;
      assert.equal(f.state.getMessage('102').state, 'submitted');
      await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
      f.wake.request();
    }
    return result;
  });

  await f.trigger();

  assert.deepEqual(handedOver, ['102']);
  assert.deepEqual(replacement, ['102'], 'the listener that missed the original hand-over gets a re-offer');
});

test('a replacement after a probe of the original receives work on the next wake', { timeout: 10000 }, async t => {
  const first = [];
  const replacement = [];
  let replacementInstanceId;
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      const previous = await probeClaudeChannel(...args);
      if (replacementInstanceId) return previous;
      assert.deepEqual(first, ['102'], 'the probed listener already received the waiting message');
      await f.replaceListener(async event => replacement.push(event.params.meta.messageId));
      const current = await probeClaudeChannel(...args);
      replacementInstanceId = current.listenerInstanceId;
      assert.notEqual(replacementInstanceId, previous.listenerInstanceId);
      return previous;
    }
  });
  await f.replaceListener(async event => first.push(event.params.meta.messageId));
  f.enqueue('102');

  await f.trigger();

  assert.deepEqual(replacement, [], 'the probe did not authorize a second POST to the original');
  await f.trigger();
  assert.deepEqual(replacement, ['102'], 'a fresh probe verifies the replacement');
  const [outcome] = f.reofferOutcomes();
  assert.equal(outcome.outcome, 'submitted');
  assert.equal(outcome.recipientListenerInstanceId, replacementInstanceId);
  assert.equal(outcome.recipientListenerInstanceId, outcome.listenerInstanceId);
});

test('a queued wake respects the recipient when the listener changes after the probe', { timeout: 10000 }, async t => {
  const first = [];
  const second = [];
  let changed = false;
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      const proof = await probeClaudeChannel(...args);
      if (!changed) {
        changed = true;
        assert.deepEqual(first, ['102']);
        await f.replaceListener(async event => second.push(event.params.meta.messageId));
        f.wake.request();
      }
      return proof;
    }
  });
  await f.replaceListener(async event => first.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  await f.replaceListener(async () => assert.fail('the verified listener was replaced before the offer'));

  await f.trigger();

  assert.deepEqual(second, ['102'], 'the listener that took the offer receives one notification');
  assert.deepEqual(f.reofferOutcomes().map(outcome => outcome.outcome), ['submitted'], 'the recipient receipt fences the queued wake');
  const [outcome] = f.reofferOutcomes();
  assert.notEqual(outcome.recipientListenerInstanceId, outcome.listenerInstanceId);
});

test('a refused hand-over leaves the replacement eligible for the existing retry', { timeout: 10000 }, async t => {
  const received = [];
  let attempts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      if (++attempts === 1) {
        await f.replaceListener(async event => received.push(event.params.meta.messageId));
        return { statusCode: 409, body: 'rejected', wrote: true };
      }
      return postUnixJson(...args);
    }
  });
  await f.replaceListener(async () => assert.fail('the failed hand-over must not notify the old listener'));
  f.enqueue('102');

  await f.trigger();
  await f.gateway.recoveryHandoff.idle();
  await f.trigger();

  assert.equal(attempts, 2);
  assert.equal(f.state.getMessage('102').state, 'submitted');
  assert.deepEqual(received, ['102']);
  assert.deepEqual(f.reofferOutcomes(), [], 'the waiting delivery is the only successful POST');
});

test('a failed re-offer read leaves waiting delivery running', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  const failure = new Error('re-offer receipt read failed');
  const readReceipts = f.state.listReceiptsOfKind.bind(f.state);
  t.mock.method(f.state, 'listReceiptsOfKind', kind => {
    if (kind === 'claude-reoffer-attempt') throw failure;
    return readReceipts(kind);
  });

  f.wake.request();
  await f.wake.wait();

  assert.deepEqual(f.errors.map(error => error.cause), [failure]);
  assert.deepEqual(received, ['102'], 'waiting delivery proceeds despite the re-offer read error');
});

test('a newly verified Claude listener re-offers an unacknowledged submitted row once', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  const bound = state.getBinding('101');
  const accepted = state.acceptDiscordMessage({
    id: '102', guildId: '100', channelId: '101', authorId: '900', isBot: false,
    attachments: [], content: 'Please handle this request.'
  });
  assert.equal(accepted.accepted, true);
  assert.equal(state.claimDispatch('102').claimed, true);
  assert.equal(state.markSubmitted('102').state, 'submitted');
  state.setBindingReadiness('101', READINESS.PENDING, 'listener pending', bound);
  const route = state.currentMessageBinding(state.getMessage('102'));
  assert.equal(route.current, true);
  assert.equal(route.ready, false);

  const posts = [];
  let instance = FIRST_INSTANCE;
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      return { status: 'submitted' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  let probeCalls = 0;
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => false,
    probeClaudeChannel: async (socketPath, expected) => {
      probeCalls += 1;
      assert.equal(socketPath, endpoint);
      assert.equal(expected.nativeId, NATIVE_ID);
      assert.equal(expected.generation, bound.generation);
      return { listenerInstanceId: instance, ...expected };
    }
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.equal(probeCalls, 1, 'the pending route probes the attached listener');
  assert.deepEqual(posts, [], 'a not-ready route defers the listener instance');

  state.setBindingReadiness('101', READINESS.READY, 'listener ready', state.getBinding('101'));
  await trigger();
  assert.deepEqual(posts, ['102']);
  assert.equal(state.getMessage('102').state, 'submitted');

  await trigger();
  assert.deepEqual(posts, ['102'], 'a repeated wake of one listener is inert');

  instance = SECOND_INSTANCE;
  await trigger();
  assert.deepEqual(posts, ['102', '102'], 'a replacement listener gets one re-offer');
  assert.equal(state.getMessage('102').state, 'submitted');

  const { recordNativeAcknowledgment } = require('../src/acknowledgment');
  assert.equal(recordNativeAcknowledgment(state, {
    provider: 'claude', messageId: '102', nativeId: NATIVE_ID, generation: bound.generation
  }).recorded, true);
  const latePickupDuplicate = recordNativeAcknowledgment(state, {
    provider: 'claude', messageId: '102', nativeId: NATIVE_ID, generation: bound.generation
  });
  assert.equal(latePickupDuplicate.recorded, false);
  assert.equal(latePickupDuplicate.duplicate, true);
  assert.equal(state.getMessage('102').state, 'submitted');
  instance = THIRD_INSTANCE;
  await trigger();
  assert.deepEqual(posts, ['102', '102'], 'a native ACK excludes later re-offers');
});

test('a deferred later row does not repeat an earlier row for the same listener', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-deferred-row-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', bound);
  const submit = id => {
    state.acceptDiscordMessage({
      id, guildId: '100', channelId: '101', authorId: '900', isBot: false,
      attachments: [], content: `Please handle request ${id}.`
    });
    state.claimDispatch(id);
    state.markSubmitted(id);
  };
  submit('102');
  submit('103');

  const posts = [];
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      if (message.id === '102') {
        state.setBindingReadiness('101', READINESS.PENDING, 'listener pending', state.getBinding('101'));
      }
      return { status: 'submitted' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => false,
    probeClaudeChannel: async (socketPath, expected) => {
      assert.equal(socketPath, endpoint);
      assert.equal(expected.nativeId, NATIVE_ID);
      assert.equal(expected.generation, bound.generation);
      return { listenerInstanceId: FIRST_INSTANCE, ...expected };
    }
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.deepEqual(posts, ['102'], 'the first row posts before the second row defers');
  assert.equal(state.getMessage('102').state, 'submitted');
  assert.equal(state.getMessage('103').state, 'submitted');

  state.setBindingReadiness('101', READINESS.READY, 'listener ready', state.getBinding('101'));
  await trigger();
  assert.deepEqual(posts, ['102', '103'], 'the deferred row posts without repeating the earlier row');
  assert.equal(state.getMessage('102').state, 'submitted');
  assert.equal(state.getMessage('103').state, 'submitted');
});

test('a re-offer skips submitted rows whose owner or generation is no longer current', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-wrong-owner-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', bound);
  const submit = id => {
    state.acceptDiscordMessage({
      id, guildId: '100', channelId: '101', authorId: '900', isBot: false,
      attachments: [], content: 'Please handle this request.'
    });
    state.claimDispatch(id);
    state.markSubmitted(id);
  };
  submit('103');
  state.transition('103', 'submitted', 'replied', 'fixture-drain');
  state.unbind('101', { expectedBinding: bound });
  const rebound = state.rebind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: OTHER_NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', state.getBinding('101'));
  state.transition('103', 'replied', 'submitted', 'fixture-stale');
  submit('102');
  assert.equal(state.currentMessageBinding(state.getMessage('103')).current, false);
  assert.equal(state.currentMessageBinding(state.getMessage('102')).current, true);

  const posts = [];
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      return { status: 'submitted' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => false,
    probeClaudeChannel: async (socketPath, expected) => {
      assert.equal(socketPath, endpoint);
      assert.equal(expected.nativeId, OTHER_NATIVE_ID);
      assert.equal(expected.generation, rebound.generation);
      return { listenerInstanceId: FIRST_INSTANCE, ...expected };
    }
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.deepEqual(posts, ['102']);
  assert.equal(state.getMessage('103').state, 'submitted');
});

test('a re-offer requires a verified listener identity', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-probe-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', bound);
  state.acceptDiscordMessage({
    id: '102', guildId: '100', channelId: '101', authorId: '900', isBot: false,
    attachments: [], content: 'Please handle this request.'
  });
  state.claimDispatch('102');
  state.markSubmitted('102');

  const posts = [];
  let probe = async (socketPath, expected) => ({ ...expected });
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      return { status: 'submitted' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => false,
    probeClaudeChannel: (socketPath, expected) => probe(socketPath, expected)
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.deepEqual(posts, []);

  probe = async () => { throw new Error('identity probe failed'); };
  await trigger();
  assert.deepEqual(posts, []);

  probe = async (socketPath, expected) => {
    assert.equal(socketPath, endpoint);
    assert.equal(expected.nativeId, NATIVE_ID);
    assert.equal(expected.generation, bound.generation);
    return { listenerInstanceId: FIRST_INSTANCE, ...expected };
  };
  await trigger();
  assert.deepEqual(posts, ['102']);
});

test('an uncertain dispatch is not repeated by the same listener but may be retried by a replacement', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-uncertain-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', bound);
  state.acceptDiscordMessage({
    id: '102', guildId: '100', channelId: '101', authorId: '900', isBot: false,
    attachments: [], content: 'Please handle this request.'
  });
  state.claimDispatch('102');
  state.markSubmitted('102');

  const posts = [];
  let instance = FIRST_INSTANCE;
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      return { status: 'uncertain' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => false,
    probeClaudeChannel: async (socketPath, expected) => {
      assert.equal(socketPath, endpoint);
      assert.equal(expected.nativeId, NATIVE_ID);
      assert.equal(expected.generation, bound.generation);
      return { listenerInstanceId: instance, ...expected };
    }
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.deepEqual(posts, ['102']);
  assert.equal(state.getMessage('102').state, 'submitted');

  await trigger();
  assert.deepEqual(posts, ['102'], 'an uncertain dispatch is not repeated by the same listener');

  instance = SECOND_INSTANCE;
  await trigger();
  assert.deepEqual(posts, ['102', '102'], 'a replacement listener may retry an uncertain dispatch');
});

test('a stop during a multi-row re-offer pass posts no further rows', async t => {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-stop-');
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'secret') });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID,
    workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setBindingReadiness('101', READINESS.READY, 'listener ready', bound);
  for (const id of ['102', '103']) {
    state.acceptDiscordMessage({
      id, guildId: '100', channelId: '101', authorId: '900', isBot: false,
      attachments: [], content: 'Please handle this request.'
    });
    state.claimDispatch(id);
    state.markSubmitted(id);
  }

  const posts = [];
  let stopping = false;
  const gateway = {
    state,
    providers: { claude: { async dispatch(message) {
      posts.push(message.id);
      stopping = true;
      return { status: 'submitted' };
    } } },
    pauseLiveDispatch() {},
    async recoverTransport() { return { ready: true, state: 'ready' }; },
    async reconcilePending() {}
  };
  const wake = createBindingWakeController({
    getGateway: () => gateway,
    isReady: () => true,
    isTransportReady: () => true,
    isStopping: () => stopping,
    probeClaudeChannel: async (socketPath, expected) => {
      assert.equal(socketPath, endpoint);
      assert.equal(expected.nativeId, NATIVE_ID);
      assert.equal(expected.generation, bound.generation);
      return { listenerInstanceId: FIRST_INSTANCE, ...expected };
    }
  });
  const trigger = async () => { wake.request(); await wake.wait(); };

  await trigger();
  assert.deepEqual(posts, ['102']);
  assert.equal(state.getMessage('102').state, 'submitted');
  assert.equal(state.getMessage('103').state, 'submitted');
});
