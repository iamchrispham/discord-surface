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

function laterReofferTimers(timers) {
  return timers.mock.calls.filter(call => call.arguments[1] > 1000 && REOFFER_DELAYS.includes(call.arguments[1]));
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
  const createWake = () => {
    const controller = createBindingWakeController({
      getGateway: () => gateway, isReady: () => gateway.ready,
      isTransportReady: () => gateway.transportReady, isStopping: () => gateway.stopping,
      probeClaudeChannel: probe,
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
  const f = listenerWakeFixture(t);
  const previous = [];
  const replacement = [];
  await f.replaceListener(async event => previous.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.replaceListener(async event => replacement.push(event.params.meta.messageId));

  await f.trigger();

  assert.equal(f.state.getMessage('102').state, 'submitted');
  assert.deepEqual(previous, []);
  assert.deepEqual(replacement, ['102'], 'notifications received by the replacement in one wake');
  const [outcome] = f.reofferOutcomes();
  assert.equal(outcome?.outcome, 'duplicate_suppressed', 'the listener confirms suppression rather than another delivery');
  assert.equal(outcome.recipientListenerInstanceId, outcome.listenerInstanceId);
});

test('a suppressed attempt remains fenced across wake controller restarts', { timeout: 10000 }, async t => {
  const received = [];
  const replacement = [];
  let posts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      posts += 1;
      const result = await postUnixJson(...args);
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
  t.mock.timers.tick(999);
  await restarted.wait();
  assert.equal(attempts, 2, 'same-process and startup scans respect the persisted cooldown');

  t.mock.timers.tick(1);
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
  await f.replaceListener(async () => {});
  f.enqueue('102');
  await f.gateway.reconcilePending();
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  await f.trigger();
  assert.equal(attempts, 2);
  return { ...f, attempts: () => attempts, probes: () => probes, received };
}

test('a known-unsent offer retries without another event after one elapsed second', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t, 1);
  const wallClock = Date.now();
  const dateNow = t.mock.method(Date, 'now', () => wallClock + 60_000);
  await f.trigger();
  assert.equal(f.attempts(), 2, 'a forward wall-clock jump cannot advance the retry');
  dateNow.mock.mockImplementation(() => wallClock - 60_000);
  t.mock.timers.tick(999);
  await f.wake.wait();
  assert.equal(f.attempts(), 2);
  t.mock.timers.tick(1);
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
    t.mock.timers.tick(1000);
    await f.wake.wait();
    assert.equal(f.attempts(), 2, 'the blocked turn made no POST');
    setReady(true);
    t.mock.timers.tick(1999);
    await f.wake.wait();
    assert.deepEqual(f.received, [], 'the replacement turn waits for its own backoff');
    t.mock.timers.tick(1);
    await f.wake.wait();
    assert.deepEqual(f.received, ['102'], 'the Gateway delivered without a reconnect or binding wake');
    await f.trigger();
    assert.equal(f.attempts(), 3, 'a later wake did not repeat delivery');
  });
}

test('round 4: failed identity checks keep bounded timers without spending an offer', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timers = t.mock.method(globalThis, 'setTimeout');
  let canVerify = false;
  const f = await refusedReofferFixture(t, 1, turn => turn === 1 || canVerify);
  for (const delay of REOFFER_DELAYS) {
    t.mock.timers.tick(delay);
    await f.wake.wait();
  }
  assert.equal(f.probes(), 10, 'the initial offer and nine blocked turns each checked the listener');
  assert.deepEqual(laterReofferTimers(timers).map(call => call.arguments[1]), [...REOFFER_DELAYS.slice(1), 60000]);
  assert.equal(f.attempts(), 2);
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 1);
  assert.equal(f.reofferOutcomes().length, 1);
  t.mock.timers.tick(59_999);
  await f.wake.wait();
  assert.equal(f.probes(), 10, 'a blocked timer at maximum backoff cannot probe early');
  canVerify = true;
  t.mock.timers.tick(1);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102']);
});

test('stop cancels the timer rearmed after a failed identity check', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const f = await refusedReofferFixture(t, 1, turn => turn !== 2);
  t.mock.timers.tick(1000);
  await f.wake.wait();
  const [rearmed] = laterReofferTimers(timers);
  assert.equal(rearmed?.arguments[1], 2000, 'the blocked turn rearmed a timer');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  await f.wake.stop();
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === rearmed.result), 'stop cleared the rearmed timer');
  t.mock.timers.tick(60_000);
  await f.wake.wait();
  assert.equal(f.probes(), 2, 'the rearmed timer did not probe after stop');
  assert.equal(f.attempts(), 2);
});

test('a blocked turn and a no-write offer advance the same backoff', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t, 2, turn => turn !== 2);
  t.mock.timers.tick(1000);
  await f.wake.wait();
  t.mock.timers.tick(2000);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the third turn made the second known-unsent offer');
  t.mock.timers.tick(3999);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the known-unsent result kept the blocked turn in the backoff');
  t.mock.timers.tick(1);
  await f.wake.wait();
  assert.deepEqual(f.received, ['102']);
});

test('a refusing listener gets ten tries with a backoff capped at one minute', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const f = await refusedReofferFixture(t);
  for (const [index, wait] of REOFFER_DELAYS.entries()) {
    t.mock.timers.tick(wait - 1);
    await f.wake.wait();
    assert.equal(f.attempts(), index + 2, 'the next attempt waits for its whole delay');
    t.mock.timers.tick(1);
    await f.wake.wait();
    assert.equal(f.attempts(), index + 3, 'the timer wakes exactly one additional attempt');
  }
  assert.deepEqual(laterReofferTimers(timers).map(call => call.arguments[1]), REOFFER_DELAYS.slice(1), 'failure ten did not arm another timer');
  t.mock.timers.tick(600_000);
  await f.wake.wait();
  assert.equal(f.attempts(), 11, 'ten re-offers including the first failure');
  assert.equal(f.state.getMessage('102').state, 'submitted');
  await f.trigger();
  assert.equal(f.attempts(), 12, 'an ordinary wake can still retry the durable submission');
  t.mock.timers.tick(600_000);
  await f.wake.wait();
  assert.equal(f.attempts(), 12);
});

test('at the retry limit each ordinary wake immediately makes one offer', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t);
  for (const wait of REOFFER_DELAYS) {
    t.mock.timers.tick(wait);
    await f.wake.wait();
  }
  assert.equal(f.attempts(), 11);
  await f.trigger();
  assert.equal(f.attempts(), 12, 'the first wake at the cap offers immediately');
  await f.trigger();
  assert.equal(f.attempts(), 13, 'the next wake at the cap also offers once');
});

for (const obstruction of ['transport', 'identity']) {
  test(`round 4: a capped wake blocked by ${obstruction} delivers without another wake`, { timeout: 10000 }, async t => {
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
      t.mock.timers.tick(wait);
      await f.wake.wait();
    }
    assert.equal(f.reofferOutcomes().length, 10);
    pause = true;
    f.wake.request();
    await entered.promise;
    if (obstruction === 'transport') f.gateway.transportReady = false;
    release.resolve();
    await f.wake.wait();
    assert.equal(f.attempts(), 11, 'a blocked wake makes no offer');
    pause = false;
    f.gateway.transportReady = true;
    f.wake.start();
    await f.wake.wait();
    t.mock.timers.tick(59_999);
    await f.wake.wait();
    assert.deepEqual(f.received, []);
    t.mock.timers.tick(1);
    await f.wake.wait();
    assert.deepEqual(f.received, ['102']);
    await f.trigger();
    assert.equal(f.attempts(), 12, 'later wakes do not POST again');
  });
}

for (const omitOriginalIdentity of [false, true]) {
  test(`round 4: restart retries a saved no-write with ${omitOriginalIdentity ? 'no' : 'a recorded'} original recipient`,
    { timeout: 10000 }, async t => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      let canVerify = true;
      const f = await refusedReofferFixture(t, 1, () => canVerify, { omitOriginalIdentity });
      await f.wake.stop();
      t.mock.timers.tick(750);
      canVerify = false;
      const restarted = f.createWake();
      restarted.start();
      await restarted.wait();
      assert.equal(f.probes(), 2, 'startup reached the blocked identity check');
      t.mock.timers.tick(249);
      await restarted.wait();
      assert.equal(f.probes(), 2, 'restart observes the remaining delay');
      t.mock.timers.tick(1);
      await restarted.wait();
      canVerify = true;
      t.mock.timers.tick(2000);
      await restarted.wait();
      assert.deepEqual(f.received, ['102']);
      restarted.request();
      await restarted.wait();
      assert.equal(f.attempts(), 3);
    });
}

test('round 4: startup at the retry limit offers once to the same verified listener', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = await refusedReofferFixture(t, 10);
  for (const wait of REOFFER_DELAYS) {
    t.mock.timers.tick(wait);
    await f.wake.wait();
  }
  assert.equal(f.reofferOutcomes().length, 10);
  await f.wake.stop();
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
  assert.deepEqual(f.received, ['102']);
  restarted.request();
  await restarted.wait();
  assert.equal(f.attempts(), 12);
});

test('a verified replacement retires the old timed retry and receives one offer on its wake', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const f = await refusedReofferFixture(t, 1, undefined, { omitOriginalIdentity: true });
  const other = [];
  await f.replaceListener(async event => other.push(event.params.meta.messageId));
  t.mock.timers.tick(1000);
  await f.wake.wait();
  assert.deepEqual(other, [], 'a saved retry does not let an unproven listener receive the message');
  assert.equal(f.attempts(), 2);
  await f.trigger();
  await f.trigger();
  const checks = f.probes();
  t.mock.timers.tick(600_000);
  await f.wake.wait();
  assert.deepEqual(other, ['102'], 'the ordinary wake offers to the replacement once');
  assert.equal(f.attempts(), 3);
  assert.equal(f.probes(), checks, 'the old entry schedules no further checks');
  assert.deepEqual(laterReofferTimers(timers), [], 'the old retry never rearms');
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
  const gateway = {
    state: f.state,
    providers: { claude: { async dispatch(message) {
      posts.push([message.id, gates.listener]);
      return { status: gates.outcome, listenerInstanceId: gates.listener };
    } } },
    async recoverTransport() { return { ready: true }; },
    reconcilePending: () => gates.reconcile()
  };
  function createWake() {
    const controller = createBindingWakeController({
      getGateway: () => gateway,
      isReady: () => gates.ready,
      isTransportReady: () => gates.ready,
      async probeClaudeChannel() {
        checks.push(now);
        await gates.probe();
        return { listenerInstanceId: gates.listener };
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
  function assertState(phase, expectedDelays, expectedOffers) {
    assert.deepEqual([...timers.values()].map(timer => timer.at - now).sort((a, b) => a - b),
      [...expectedDelays].sort((a, b) => a - b), `${phase}: live retry timers`);
    for (const [id, count] of Object.entries(expectedOffers)) {
      assert.equal(f.state.listReceiptsOfKind('claude-reoffer-outcome').filter(row =>
        row.discord_id === id && JSON.parse(row.detail).outcome === 'not_submitted').length, count,
      `${phase}: counted offers for ${id}`);
    }
  }
  return {
    ...f, gates, posts, checks, errors, assertState, request, start, advance, tick,
    wait: () => controller.wait(), stop: () => controller.stop(),
    async restart() {
      await controller.stop();
      controller = createWake();
      await start();
    }
  };
}

test('a no-write entry keeps exactly one live timer, an active pass or a quiescent cap',
  { timeout: 10000 }, async t => {
    const f = retryWalk(t);
    await f.request();
    f.assertState('initial no-write', [1000], { 102: 1 });

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.gates.listener = null;
    f.gates.probe = () => { entered.resolve(); return release.promise; };
    f.advance(1000);
    await entered.promise;
    try {
      f.assertState('active check at expiry', [], { 102: 1 });
    } finally {
      release.resolve();
    }
    await f.wait();
    f.assertState('first blocked turn', [2000], { 102: 1 });

    f.gates.listener = SECOND_INSTANCE;
    const delays = [...REOFFER_DELAYS.slice(1), 60_000];
    for (const [index, wait] of delays.entries()) {
      await f.tick(wait);
      f.assertState(`no-write ${index + 2}`, delays.slice(index + 1, index + 2), { 102: index + 2 });
    }
    await f.tick(60_000);
    f.assertState('quiescent cap', [], { 102: 10 });

    f.gates.listener = null;
    await f.request();
    f.assertState('blocked wake at cap', [60_000], { 102: 10 });
    await f.restart();
    f.assertState('blocked startup at cap', [60_000], { 102: 10 });
    await f.tick(60_000);
    f.assertState('repeated block at cap', [60_000], { 102: 10 });
    await f.stop();
    f.assertState('stop', [], { 102: 10 });
    const checks = f.checks.length;
    await f.tick(600_000);
    assert.equal(f.checks.length, checks, 'no timer fires after stop');
    assert.equal(f.state.getMessage('102').state, 'submitted');
  });

test('a refused startup attempt write leaves a saved retry timer', { timeout: 10000 }, async t => {
  const f = retryWalk(t);
  await f.request();
  f.assertState('saved failure', [1000], { 102: 1 });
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
  f.assertState('refused attempt write', [2000], { 102: 1 });

  f.state.db.exec('UPDATE reoffer_test_refusal SET enabled = 0');
  f.gates.outcome = 'submitted';
  await f.tick(1999);
  assert.equal(f.posts.length, 1);
  await f.tick(1);
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE], ['102', SECOND_INSTANCE]]);
  f.assertState('confirmed offer', [], { 102: 1 });
});

test('a read failure before the binding loop rearms every due entry', { timeout: 10000 }, async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.request();
  f.assertState('saved failures', [1000, 1000], { 102: 1, 103: 1 });
  const listBindings = t.mock.method(f.state, 'listBindings', () => { throw new Error('temporary binding read failure'); });
  await f.tick(1000);
  listBindings.mock.restore();
  assert.ok(f.errors.length > 0);
  for (const error of f.errors) assert.match(error.message, /temporary binding read failure/);
  f.assertState('read failed before binding loop', [2000, 2000], { 102: 1, 103: 1 });

  f.gates.outcome = 'submitted';
  await f.tick(2000);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103', '102', '103']);
  f.assertState('both confirmed', [], { 102: 1, 103: 1 });
});

test('a saved attempt with a refused outcome write stays fenced through restart', { timeout: 10000 }, async t => {
  const f = retryWalk(t);
  await f.request();
  f.assertState('saved no-write', [1000], { 102: 1 });
  const receipt = f.state.receipt.bind(f.state);
  const write = t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (kind === 'claude-reoffer-outcome') throw new Error('temporary outcome write refusal');
    return receipt(id, kind, detail);
  });
  f.gates.outcome = 'submitted';
  await f.tick(1000);
  write.mock.restore();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /temporary outcome write refusal/);
  assert.equal(f.state.listReceiptsOfKind('claude-reoffer-attempt').length, 2);
  f.assertState('recorded attempt with no outcome', [], { 102: 1 });
  await f.restart();
  await f.request();
  await f.tick(600_000);
  assert.equal(f.posts.length, 2, 'an uncertain attempt stays closed after restart');
  f.assertState('closed recipient', [], { 102: 1 });
});

test('a refused entry with a due sibling keeps custody of both retries', { timeout: 10000 }, async t => {
  const f = retryWalk(t, ['102', '103']);
  await f.request();
  f.assertState('saved failures', [1000, 1000], { 102: 1, 103: 1 });
  const receipt = f.state.receipt.bind(f.state);
  const write = t.mock.method(f.state, 'receipt', (id, kind, detail) => {
    if (id === '102' && kind === 'claude-reoffer-attempt') throw new Error('temporary first-entry write failure');
    return receipt(id, kind, detail);
  });
  f.gates.outcome = 'submitted';
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.gates.reconcile = () => { entered.resolve(); return release.promise; };
  const wake = f.request();
  await entered.promise;
  f.advance(1000);
  release.resolve();
  await wake;
  write.mock.restore();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /temporary first-entry write failure/);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103', '103']);
  f.assertState('first entry blocked, sibling delivered', [2000], { 102: 1, 103: 1 });
  await f.tick(2000);
  assert.deepEqual(f.posts.map(([id]) => id), ['102', '103', '103', '102']);
  f.assertState('both confirmed', [], { 102: 1, 103: 1 });
});

for (const interruption of ['transport drop', 'reconciliation error']) {
  test(`a capped wake interrupted before re-offer survives ${interruption}`, { timeout: 10000 }, async t => {
    const f = retryWalk(t);
    await f.request();
    for (const wait of REOFFER_DELAYS) await f.tick(wait);
    f.assertState('quiescent cap', [], { 102: 10 });
    const probes = f.checks.length;
    f.gates.reconcile = async () => {
      if (interruption === 'reconciliation error') throw new Error('temporary reconciliation error');
      f.gates.ready = false;
    };
    await f.request();
    assert.equal(f.checks.length, probes, 'the interrupted wake cannot probe');
    f.assertState('interrupted wake at cap', [60_000], { 102: 10 });
    f.gates.reconcile = async () => {};
    f.gates.ready = true;
    f.gates.outcome = 'submitted';
    await f.start();
    assert.equal(f.checks.length, probes + 1, 'resume runs the retained wake');
    assert.equal(f.posts.length, 10, 'the pending timer defers the ready wake');
    f.assertState('ready wake respects pending timer', [60_000], { 102: 10 });
    await f.tick(60_000);
    assert.equal(f.posts.length, 11);
    f.assertState('confirmed offer after retained wake', [], { 102: 10 });
  });
}

test('a verified replacement retires even a pending old retry across restart', { timeout: 10000 }, async t => {
  const f = retryWalk(t);
  await f.request();
  f.assertState('old listener no-write', [1000], { 102: 1 });
  f.gates.listener = THIRD_INSTANCE;
  f.gates.outcome = 'submitted';
  await f.request();
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE], ['102', THIRD_INSTANCE]]);
  f.assertState('replacement retires the old timer', [], { 102: 1 });
  const probes = f.checks.length;
  await f.tick(600_000);
  assert.equal(f.checks.length, probes);
  f.gates.listener = null;
  await f.restart();
  f.assertState('restart with no identity answer cannot resurrect old retry', [], { 102: 1 });
  const startupProbes = f.checks.length;
  f.gates.listener = THIRD_INSTANCE;
  await f.tick(600_000);
  assert.equal(f.checks.length, startupProbes, 'idle restart adds no checks for the replaced listener');
  assert.deepEqual(f.posts, [['102', SECOND_INSTANCE], ['102', THIRD_INSTANCE]]);
});

test('stopping the wake controller cancels the next refusal timer', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await refusedReofferFixture(t);
  t.mock.timers.tick(1000);
  await f.wake.wait();
  assert.equal(f.attempts(), 3, 'the retry was active before stopping');
  await f.wake.stop();
  t.mock.timers.tick(60_000);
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
  t.mock.timers.tick(1000);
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

test('Gateway startup skips a parent-format receipt and an ordinary wake still offers it', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  assert.deepEqual(received, ['102']);
  const { changes } = f.state.db.prepare(`UPDATE receipts SET detail=json_remove(detail, '$.listenerInstanceId', '$.nativeId', '$.generation')
    WHERE discord_id=? AND kind='submitted'`).run('102');
  assert.equal(changes, 1);

  await f.startGateway();
  assert.deepEqual(f.reofferOutcomes(), [], 'startup has no evidence that the incumbent missed the handover');
  await f.trigger();
  assert.deepEqual(received, ['102'], 'the listener suppresses the repeat using its own memory');
  assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['duplicate_suppressed']);
});

test('Gateway startup skips an original accepted without a listener identity', { timeout: 10000 }, async t => {
  const received = [];
  const f = listenerWakeFixture(t, {
    async post(socket, event) {
      const { listenerInstanceId, ...result } = await postUnixJson(socket, event);
      return result;
    }
  });
  await f.replaceListener(async event => received.push(event.params.meta.messageId));
  f.enqueue('102');
  await f.gateway.reconcilePending();
  const [submitted] = f.state.listReceiptsOfKind('submitted');
  assert.equal(JSON.parse(submitted.detail).listenerInstanceId, undefined);

  await f.startGateway();
  assert.deepEqual(received, ['102'], 'a listener that omits the original identity receives no startup repeat');
  assert.deepEqual(f.reofferOutcomes(), []);
});

async function evictFirstNotification(f) {
  for (let n = 103; n <= 166; n += 1) {
    const id = String(n);
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    assert.equal((await f.gateway.providers.claude.dispatch(f.state.getMessage(id))).status, 'submitted');
    f.state.markSubmitted(id);
    f.state.transition(id, 'submitted', 'replied', 'fixture-listener-memory');
  }
}

for (const restart of [false, true]) {
  test(`a saved no-write repeats an evicted identity-less delivery ${restart ? 'with' : 'without'} a restart`,
    { timeout: 10000 }, async t => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      const received = [];
      let first = true;
      let refuse = false;
      const f = listenerWakeFixture(t, {
        async post(...args) {
          if (refuse) throw Object.assign(new Error('connect refused before writing'), { wrote: false });
          const result = await postUnixJson(...args);
          if (first) {
            delete result.listenerInstanceId;
            first = false;
          }
          return result;
        }
      });
      await f.replaceListener(async event => received.push(event.params.meta.messageId));
      f.enqueue('102');
      await f.gateway.reconcilePending();
      assert.equal(f.state.submittedListenerInstanceId(f.state.getMessage('102')), undefined);
      const { listenerInstanceId } = await f.listenerIdentity();
      await evictFirstNotification(f);
      refuse = true;
      await f.trigger();
      assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['not_submitted']);
      refuse = false;

      let controller = f.wake;
      if (restart) await controller.stop();
      t.mock.timers.tick(750);
      if (restart) {
        controller = f.createWake();
        controller.start();
        await controller.wait();
      }
      t.mock.timers.tick(249);
      await controller.wait();
      assert.equal(received.filter(id => id === '102').length, 1);
      t.mock.timers.tick(1);
      await controller.wait();
      assert.equal((await f.listenerIdentity()).listenerInstanceId, listenerInstanceId);
      assert.equal(received.filter(id => id === '102').length, 2);
      assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), ['not_submitted', 'submitted']);
    });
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
  t.mock.timers.tick(1000);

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

test('a replacement after the re-offer probe receives work in the same wake', { timeout: 10000 }, async t => {
  const first = [];
  const replacement = [];
  let replacementInstanceId;
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      const previous = await probeClaudeChannel(...args);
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

  assert.deepEqual(replacement, ['102'], 'the replacement receives the re-offer before another wake');
  const [outcome] = f.reofferOutcomes();
  assert.equal(outcome.outcome, 'submitted');
  assert.equal(outcome.recipientListenerInstanceId, replacementInstanceId);
  assert.notEqual(outcome.recipientListenerInstanceId, outcome.listenerInstanceId);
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

  await f.trigger();

  assert.deepEqual(second, ['102'], 'the listener that took the offer receives one notification');
  assert.deepEqual(f.reofferOutcomes().map(outcome => outcome.outcome), ['submitted'], 'the recipient receipt fences the queued wake');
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
  assert.ok(f.reofferOutcomes().every(outcome => outcome.outcome === 'duplicate_suppressed'));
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

  assert.deepEqual(f.errors, [failure]);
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
