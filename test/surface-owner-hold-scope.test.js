'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { createBindingWakeController, GATEWAY_CAPABILITIES, main, requestGatewayRecovery } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { writePid } = require('../src/cli/runtime-custody');
const { DiscordGateway } = require('../src/discord');
const { MESSAGE_STATES, NATIVE_ACK_RECEIPT, SurfaceState } = require('../src/state');
const { fixture } = require('./issue-thread-fixture');

const cutoff = () => new Date(Date.now() + 1).toISOString();
const sent = f => f.dispatched.map(message => message.id);
const uncertain = { status: 'uncertain', error: new Error('delivery unknown') };
const noAnswer = { status: 'not_submitted', noAnswer: true, error: new Error('no answer') };

async function drain() {
  for (let turn = 0; turn < 8; turn++) await new Promise(resolve => setImmediate(resolve));
}

function accept(f, id, channel = f.child, state = f.state) {
  assert.equal(state.acceptDiscordMessage({
    id, channelId: channel.id, guildId: 'guild', authorId: 'operator', content: 'message', isBot: false
  }, { ready: true }).accepted, true);
}

async function emit(f, id, channel = f.parent) {
  const message = f.message(id, channel);
  f.histories.get(channel.id).push(message);
  f.gateway.boundMessage(message);
  await drain();
}

function arrangeThread(f, id) {
  const thread = f.makeChannel(id, ChannelType.PublicThread);
  f.channels.set(id, thread);
  f.histories.set(id, []);
  f.state.enrollThread({ threadId: id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '0' });
  f.state.setThreadBaseline(id, null);
  f.state.markThreadBoundary(id, 'ready');
  return thread;
}

function outcomes(f, ...responses) {
  const original = f.gateway.providers.codex.dispatch;
  f.gateway.providers.codex.dispatch = async message => {
    if (!responses.length) return original(message);
    f.dispatched.push(message);
    return responses.shift();
  };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
}

async function tick(t, elapsed) {
  t.mock.timers.tick(elapsed);
  await drain();
}

async function status(t, f) {
  const argv = process.argv;
  const chunks = [];
  const originalWrite = process.stdout.write;
  const write = t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (typeof chunk === 'string' && chunk.startsWith('{\n  "config":')) {
      chunks.push(chunk);
      return true;
    }
    return originalWrite.call(this, chunk, ...args);
  });
  try {
    process.argv = [process.execPath, 'src/cli.js', 'status', '--state-dir', f.dir, '--db', f.state.dbPath];
    await main();
  } finally {
    process.argv = argv;
    write.mock.restore();
  }
  assert.equal(chunks.length, 1);
  return JSON.parse(chunks[0]);
}

test('pending, unavailable and gapped thread custody lets its parent and sibling pass', { timeout: 5000 }, async t => {
  const f = fixture(t); f.ready();
  const sibling = arrangeThread(f, '3000');
  accept(f, '101');
  accept(f, '102');
  for (const [index, boundary] of ['pending', 'unavailable', 'gap'].entries()) {
    f.state.markThreadBoundary(f.child.id, boundary, 'fixture');
    await emit(f, String(103 + index * 2));
    await emit(f, String(104 + index * 2), sibling);
    assert.deepEqual(sent(f), ['103', '104', '105', '106', '107', '108'].slice(0, (index + 1) * 2));
    const printed = await status(t, f);
    assert.deepEqual(printed.held, []);
    assert.deepEqual(printed.heldSessions, [{
      provider: 'codex', nativeId: f.state.getBinding(f.parent.id).nativeId, generation: 1, messageId: '101',
      channelId: f.parent.id, deliveryChannelId: f.child.id, reason: 'thread_not_ready', threadState: boundary,
      since: f.state.getMessage('101').createdAt,
      endsWith: boundary === 'pending' ? 'automatic' :
        `discord-surface recover --intake-channel-id ${f.child.id} --state-dir='${f.dir}' --db='${f.state.dbPath}'`, waiting: 1
    }]);
  }
  assert.deepEqual(sent(f), ['103', '104', '105', '106', '107', '108']);
  f.state.markThreadBoundary(f.child.id, 'ready');
  await f.gateway.reconcilePending(cutoff());
  await drain();
  assert.deepEqual(sent(f), ['103', '104', '105', '106', '107', '108', '101', '102']);
  assert.deepEqual((await status(t, f)).heldSessions, []);
});

test('a sent thread message still holds every route after its thread becomes unavailable', { timeout: 5000 }, async t => {
  const f = fixture(t); f.ready();
  const sibling = arrangeThread(f, '3000');
  outcomes(f, uncertain);
  await emit(f, '101', f.child);
  f.state.markThreadBoundary(f.child.id, 'unavailable', 'fixture');
  await emit(f, '102');
  await emit(f, '103', sibling);
  assert.deepEqual(sent(f), ['101']);
  const { heldSessions, held } = await status(t, f);
  assert.equal(heldSessions[0].messageId, '101');
  assert.equal(heldSessions[0].reason, 'uncertain_delivery');
  assert.equal(heldSessions[0].waiting, 2);
  assert.equal(held[0].deliveryChannelId, f.child.id);
  assert.equal(held[0].messageId, '101');

  await f.gateway.stop();
  const store = new SurfaceState(f.state.dbPath);
  store.recoverAfterRestart();
  const gateway = new DiscordGateway({ state: store, client: f.client, providers: f.gateway.providers });
  gateway.ready = true;
  t.after(async () => { await gateway.stop(); store.close(); });
  await gateway.reconcilePending(cutoff());
  await drain();
  assert.deepEqual(sent(f), ['101']);
});

test('readiness changing during the claim preserves order within the thread', { timeout: 5000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  accept(f, '102');
  const claim = f.state.claimDispatch.bind(f.state);
  let flipped = false;
  f.state.claimDispatch = id => {
    if (id !== '101' || flipped) return claim(id);
    flipped = true;
    f.state.markThreadBoundary(f.child.id, 'pending', 'fixture');
    const refused = claim(id);
    assert.equal(refused.reason, 'binding-not-ready');
    f.state.markThreadBoundary(f.child.id, 'ready', 'fixture');
    return refused;
  };
  const earlier = f.gateway.consumer.handleStoredMessage(f.message('101', f.child));
  const later = f.gateway.consumer.handleStoredMessage(f.message('102', f.child), null, { handoff: true });
  await Promise.all([earlier, later]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(sent(f), [], 'the later row is still waiting for the older unsent row');
  await f.gateway.reconcilePending(cutoff());
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(sent(f), ['101', '102']);
});

test('status reports a submitted predecessor until current acknowledgment, then reports a not-submitted hold', { timeout: 5000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101', f.parent);
  accept(f, '102');
  assert.equal(f.state.claimDispatch('101').claimed, true);
  f.state.markSubmitted('101');
  const message = f.state.getMessage('101');
  assert.deepEqual((await status(t, f)).heldSessions.map(({ reason, messageId, waiting, endsWith }) =>
    [reason, messageId, waiting, endsWith]), [['sent_not_acknowledged', '101', 1, 'automatic']]);
  f.state.receipt('101', NATIVE_ACK_RECEIPT, { provider: message.provider, nativeId: message.nativeId, generation: message.generation });
  assert.deepEqual((await status(t, f)).heldSessions, []);
  assert.equal(f.state.claimDispatch('102').claimed, true);
  f.state.markNotSubmitted('102', new Error('run again after recovery'));
  const printed = await status(t, f);
  assert.deepEqual(printed.heldSessions.map(({ reason, messageId, waiting, endsWith }) =>
    [reason, messageId, waiting, endsWith]), [['not_submitted', '102', 0,
    `discord-surface recover --intake-channel-id 2000 --state-dir='${f.dir}' --db='${f.state.dbPath}'`]]);
  assert.equal(printed.held[0].messageId, '102');
});

test('restart reconciliation skips two unready threads independently of the parent', { timeout: 5000 }, async t => {
  const f = fixture(t); f.ready();
  const sibling = arrangeThread(f, '3000');
  accept(f, '101'); accept(f, '102', sibling); accept(f, '103', f.parent); accept(f, '104', sibling);
  f.state.markThreadBoundary(f.child.id, 'pending', 'fixture');
  f.state.markThreadBoundary(sibling.id, 'unavailable', 'fixture');
  const store = new SurfaceState(f.state.dbPath);
  store.recoverAfterRestart();
  const gateway = new DiscordGateway({ state: store, client: f.client, providers: f.gateway.providers });
  gateway.ready = true;
  t.after(async () => { await gateway.stop(); store.close(); });
  await gateway.reconcilePending(cutoff());
  await drain();
  assert.deepEqual(sent(f), ['103']);
  store.markThreadBoundary(sibling.id, 'ready');
  await gateway.reconcilePending(cutoff());
  await drain();
  assert.deepEqual(sent(f), ['103', '102', '104']);
  assert.equal(store.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
});

for (const entry of ['live', 'reconciliation']) {
  test(`one failed custody read during ${entry} starts its own hand-off and retries in order`, { timeout: 5000 }, async t => {
    clock(t);
    const f = fixture(t); f.ready();
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    const getAttempt = f.state.getCourierAttempt.bind(f.state);
    let reads = 0;
    f.state.getCourierAttempt = id => {
      if (id === '101' && ++reads === 2) throw new Error('one failed custody read');
      return getAttempt(id);
    };
    if (entry === 'live') await emit(f, '101');
    else {
      accept(f, '101', f.parent);
      await f.gateway.reconcilePending(cutoff());
    }
    await emit(f, '102');
    assert.equal(f.gateway.recoveryHandoff.keys().some(key => String(key).startsWith('live intake ')), false);
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
    await tick(t, 999);
    assert.deepEqual(sent(f), []);
    await tick(t, 1);
    assert.deepEqual(sent(f), ['101', '102']);
    assert.match(logs[0], /recovery hand-off for owner hold codex:.* failed: one failed custody read/);
    assert.match(logs[1], /recovered after 1 second/);
  });
}

test('repeated read failures retry on the capped schedule and keep the queue held', { timeout: 5000 }, async t => {
  clock(t);
  const f = fixture(t); f.ready();
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  const getAttempt = f.state.getCourierAttempt.bind(f.state);
  let reads = 0;
  let recovered = false;
  f.state.getCourierAttempt = id => {
    if (id === '101' && ++reads > 1 && !recovered) throw new Error('store unavailable');
    return getAttempt(id);
  };
  await emit(f, '101');
  await emit(f, '102');
  for (const delay of [1, 2, 4, 8, 16, 32, ...Array(8).fill(60)]) await tick(t, delay * 1000);
  await tick(t, 57_000);
  t.diagnostic(`Ten simulated minutes: ${reads - 2} retries, ${logs.length} failure log line(s)`);
  assert.equal(reads, 16);
  assert.equal(logs.length, 1);
  assert.deepEqual(sent(f), []);
  recovered = true;
  await tick(t, 3000);
  assert.deepEqual(sent(f), ['101', '102']);
});

test('a genuine not-submitted outcome uses only the 1, 2 and 4 second delivery waits', { timeout: 5000 }, async t => {
  clock(t);
  const f = fixture(t); f.ready();
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  outcomes(f, noAnswer, noAnswer, noAnswer);
  await emit(f, '101');
  await emit(f, '102');
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    await tick(t, delay - 1);
    assert.deepEqual(sent(f), Array(index + 1).fill('101'));
    await tick(t, 1);
  }
  assert.deepEqual(sent(f), ['101', '101', '101', '101', '102']);
  const handoff = f.gateway.recoveryHandoff;
  const keys = handoff.keys();
  assert.equal(keys.includes('not-submitted 101'), true);
  assert.deepEqual(keys.filter(key => key.startsWith('owner hold ') && handoff.isRetrying(key)), []);
  assert.deepEqual(logs.filter(line => line.includes('recovery hand-off for owner hold ')), []);
});

for (const resolution of ['submitted', 'not_submitted']) {
  test(`recover --message-id ${resolution} wakes the Gateway and delivers its waiting messages before any recheck`, { timeout: 5000 }, async t => {
    clock(t);
    const f = fixture(t); f.ready();
    outcomes(f, uncertain);
    await emit(f, '101');
    await emit(f, '102');
    await emit(f, '103', f.child);
    const pidFile = path.join(f.dir, 'gateway.pid');
    writePid(pidFile, 'guild', f.dir, f.state.dbPath);
    const { capabilities } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    const runtime = { state: 'running', pid: 27, capabilities };
    const wake = createBindingWakeController({ getGateway: () => f.gateway, isReady: () => true });
    t.after(() => wake.stop());
    let output;
    let wakes = 0;
    const { recover } = createRecoveryCommands({
      required: (args, key) => args[key], GATEWAY_CAPABILITIES,
      openState: () => ({ paths: {}, state: new SurfaceState(f.state.dbPath) }),
      print: value => { output = value; },
      gatewayProcessStatus: () => runtime,
      requestGatewayRecovery: (paths, options) => requestGatewayRecovery(paths, {
        ...options, status: () => runtime, kill(pid, signal) {
          assert.equal(pid, runtime.pid);
          assert.equal(signal, 'SIGUSR2');
          wakes++;
          wake.request();
        }
      })
    });
    if (resolution === 'submitted') {
      const { provider, nativeId, generation } = f.state.getMessage('101');
      f.state.receipt('101', NATIVE_ACK_RECEIPT, { provider, nativeId, generation });
    }
    assert.deepEqual(sent(f), ['101']);
    const started = Date.now();
    recover({ 'message-id': '101', resolution });
    await wake.wait();
    await drain();
    assert.equal(wakes, 1);
    assert.equal(output.gatewayWake.requested, true);
    assert.deepEqual(sent(f), resolution === 'submitted' ? ['101', '102', '103'] : ['101', '101', '102', '103']);
    assert.equal(Date.now() - started, 0);
    t.diagnostic(`Recovered in ${Date.now() - started}ms simulated time without advancing the clock`);
  });
}

for (const [runtime, reason, label] of [
  [{ state: 'running', pid: 27, capabilities: [GATEWAY_CAPABILITIES.ordinaryBindWake] }, 'gateway-wake-unsupported', 'an earlier Gateway'],
  [{ state: 'stopped' }, 'gateway-not-running', 'a stopped Gateway']
]) {
  test(`message recovery commits with ${label} without a signal`, { timeout: 5000 }, async t => {
    const f = fixture(t); f.ready();
    outcomes(f, uncertain);
    await emit(f, '101');
    let output;
    const signals = [];
    const { recover } = createRecoveryCommands({
      required: (args, key) => args[key], GATEWAY_CAPABILITIES,
      openState: () => ({ paths: {}, state: new SurfaceState(f.state.dbPath) }),
      print: value => { output = value; },
      gatewayProcessStatus: () => runtime,
      requestGatewayRecovery: (paths, options) => requestGatewayRecovery(paths, {
        ...options, status: () => runtime, kill(pid, signal) { signals.push([pid, signal]); }
      })
    });
    recover({ 'message-id': '101', resolution: 'not_submitted' });
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
    assert.deepEqual(signals, []);
    assert.equal(output.gatewayWake.requested, false);
    assert.equal(output.gatewayWake.reason, reason);
    assert.match(output.gatewayWake.detail, /Gateway with message settlement wake support rechecks waiting messages within 60 seconds/);
    assert.match(output.gatewayWake.detail, /stopped Gateway reads the resolution at startup/);
    assert.match(output.gatewayWake.detail, /Restart a running Gateway without message settlement wake support .* not_submitted resolution/);
  });
}

for (const resolution of ['submitted', 'not_submitted']) {
  test(`the owner recheck reads a ${resolution} resolution committed without a wake`, { timeout: 5000 }, async t => {
    clock(t);
    const f = fixture(t); f.ready();
    outcomes(f, uncertain);
    await emit(f, '101');
    await emit(f, '102');
    for (const delay of [1000, 2000, 4000, 8000, 16000, 32000]) await tick(t, delay);
    const store = new SurfaceState(f.state.dbPath);
    try {
      if (resolution === 'submitted') {
        const { provider, nativeId, generation } = store.getMessage('101');
        store.receipt('101', NATIVE_ACK_RECEIPT, { provider, nativeId, generation });
      }
      store.reconcileUncertain('101', resolution);
    } finally {
      store.close();
    }
    assert.deepEqual(sent(f), ['101']);
    await tick(t, 59_999);
    assert.deepEqual(sent(f), ['101']);
    await tick(t, 1);
    assert.deepEqual(sent(f), resolution === 'submitted' ? ['101', '102'] : ['101', '101', '102']);
  });
}
