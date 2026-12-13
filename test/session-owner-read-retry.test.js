'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { main } = require('../src/cli');
const { MESSAGE_STATES, SurfaceState } = require('../src/state');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

async function drain() {
  for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setImmediate(resolve));
}

function outage(t, { failures = Infinity } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  f.ready();
  const initial = Date.now();
  const reads = [];
  const callbacks = [];
  const logs = [];
  let interruptRead;
  f.gateway.logger = line => logs.push(line);
  const list = f.state.listMessagesInStates.bind(f.state);
  f.state.listMessagesInStates = (...args) => {
    reads.push([args[1], Date.now() - initial]);
    const interrupt = interruptRead;
    interruptRead = undefined;
    interrupt?.();
    if (failures-- <= 0) return list(...args);
    throw new Error('predecessor read failed');
  };
  const handoff = f.gateway.recoveryHandoff;
  const isOwnerRecheck = key => key === 'owner predecessors' || key.startsWith('owner hold ');
  const retry = handoff.retry;
  handoff.retry = (key, task, ...failure) => retry(key, () => {
    if (isOwnerRecheck(key)) callbacks.push(Date.now() - initial);
    return task();
  }, ...failure);
  return {
    f, reads, callbacks, logs,
    interruptNextRead(action) { interruptRead = action; },
    recover() { failures = 0; },
    fail() { failures = Infinity; },
    pending() { return handoff.keys().filter(key => isOwnerRecheck(key) && handoff.isPending(key)); },
    async move(ms) { t.mock.timers.tick(ms); await drain(); },
    async send(id, channel = f.parent) {
      const message = f.message(String(id), channel);
      f.histories.get(channel.id).push(message);
      f.gateway.boundMessage(message);
      await drain();
    }
  };
}

function acceptPredecessor(f, { uncertain = false } = {}) {
  const { state, parent } = f;
  assert.equal(state.acceptDiscordMessage({
    id: '101', channelId: parent.id, guildId: 'guild', authorId: 'operator',
    content: 'already accepted', isBot: false
  }, { ready: true }).accepted, true);
  if (uncertain) {
    assert.equal(state.claimDispatch('101').claimed, true);
    state.markUncertain('101', new Error('fixture'));
  }
}

async function holdDuringOutage(h, { uncertain = false } = {}) {
  acceptPredecessor(h.f, { uncertain });
  await h.send(102);
  h.fail();
  await h.move(200);
}

for (const arrivals of [1, 2, 5, 50]) {
  test(`a waiting predecessor shares its timer during an outage with ${arrivals} later messages`, { timeout: 10000 }, async t => {
    const h = outage(t, { failures: 0 });
    await holdDuringOutage(h, { uncertain: true });
    for (let index = 0; index < arrivals; index++) await h.send(103 + index);
    await h.move(800);
    await h.move(200);
    await h.move(1800);
    await h.move(200);
    for (const seconds of [4, 8, 16, 32, ...Array(8).fill(60)]) {
      await h.move(seconds * 1000 - 200);
      await h.move(200);
    }
    await h.move(56_800);
    const callbacks = [1000, 3000, 7000, 15000, 31000, 63000,
      ...Array.from({ length: 8 }, (_, index) => 123000 + index * 60000)];
    t.diagnostic(JSON.stringify({ arrivals, at: '10m', reads: h.reads.length, callbacks: h.callbacks, logs: h.logs.length }));
    assert.deepEqual(h.callbacks, callbacks);
    const scheduledReads = h.reads.filter(([, at]) => at >= 1000);
    assert.deepEqual(scheduledReads, callbacks.map(at => ['102', at]));
    assert.equal(h.logs.length, 1);
    assert.equal(h.pending().length, 1);
    if (arrivals === 50) {
      await h.move(3000);
      for (let count = 16; count <= 1444; count++) await h.move(60_000);
      await h.move(57_000);
      const retryReads = h.reads.filter(([, at]) => at >= 1000);
      t.diagnostic(JSON.stringify({ arrivals, at: '24h', reads: h.reads.length, callbacks: h.callbacks.length, logs: h.logs.length }));
      assert.deepEqual([retryReads.length, h.callbacks.length, h.logs.length], [1444, 1444, 24]);
      assert.deepEqual(retryReads.map(([, at]) => at), h.callbacks);
      assert.deepEqual(h.f.dispatched, []);
    }
  });
}

for (const count of [2, 5, 50]) {
  test(`${count} messages share one read retry chain for a 24-hour outage`, { timeout: 10000 }, async t => {
    const h = outage(t);
    const ids = Array.from({ length: count }, (_, index) => 101 + index);
    for (const id of ids.slice().reverse()) await h.send(id);
    assert.equal(h.pending().length, 1, 'one pending retry after older messages arrive');
    assert.equal(h.reads.length, count);
    await h.move(999);
    assert.equal(h.reads.length, count, 'the clock starts on the first failure');
    await h.move(1);
    assert.deepEqual(h.reads.at(-1), ['101', 1000], 'the callback reads the current head');
    for (const seconds of [2, 4, 8, 16, 32, ...Array(8).fill(60)]) await h.move(seconds * 1000);
    await h.move(57_000);
    assert.deepEqual([h.reads.length, h.callbacks.length, h.logs.length], [count + 14, 14, 1]);
    t.diagnostic(`10m: ${h.reads.length} reads, ${h.callbacks.length} callbacks, ${h.logs.length} logs.`);
    await h.move(3000);
    for (let retry = 16; retry <= 1444; retry++) await h.move(60_000);
    await h.move(57_000);
    assert.deepEqual([h.reads.length, h.callbacks.length, h.logs.length], [count + 1444, 1444, 24]);
    for (const id of ids) assert.equal(h.f.state.getMessage(String(id)).state, MESSAGE_STATES.ACCEPTED);
    assert.deepEqual(h.f.dispatched, []);
    t.diagnostic(`24h: ${h.reads.length} reads, ${h.callbacks.length} callbacks, ${h.logs.length} logs.`);
    h.recover();
    await h.move(3000);
    for (let index = 0; index < count; index++) await drain();
    assert.deepEqual(h.f.dispatched.map(message => message.id), ids.map(String));
    assert.deepEqual(h.pending(), []);
  });
}

test('two sessions each own their retry and stopping clears both timers', async t => {
  const h = outage(t);
  const { f } = h;
  const channel = f.makeChannel('3000', ChannelType.GuildText);
  f.channels.set(channel.id, channel);
  f.histories.set(channel.id, []);
  f.state.bind({ channelId: channel.id, guildId: 'guild', provider: 'codex',
    nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '0' });
  await h.send(102);
  await h.send(101);
  await h.send(202, channel);
  await h.send(201, channel);
  assert.equal(h.pending().length, 2);
  await h.move(1000);
  assert.deepEqual(h.reads.slice(-2), [['101', 1000], ['201', 1000]]);
  assert.deepEqual(h.callbacks, [1000, 1000]);
  assert.equal(h.logs.length, 2);
  t.diagnostic(JSON.stringify({ sessions: 2, reads: h.reads.length, callbacks: h.callbacks.length, logs: h.logs.length }));
  await f.gateway.stop();
  assert.deepEqual(h.pending(), []);
  await h.move(60_000);
  assert.equal(h.reads.length, 6);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(f.state.getMessage('201').state, MESSAGE_STATES.ACCEPTED);
});

test('a successful read ends the retry after three failures', async t => {
  const h = outage(t, { failures: 3 });
  await h.send(101);
  for (const ms of [1000, 2000, 4000]) await h.move(ms);
  t.diagnostic(JSON.stringify({ reads: h.reads.length, callbacks: h.callbacks.length, logs: h.logs.length }));
  assert.deepEqual(h.reads, [0, 1000, 3000, 7000].map(at => ['101', at]));
  assert.deepEqual(h.callbacks, [1000, 3000, 7000]);
  assert.equal(h.logs.length, 2);
  assert.deepEqual(h.f.dispatched.map(row => row.id), ['101']);
  assert.deepEqual(h.pending(), []);
});

for (const action of ['unbind', 'rebind', 'stop']) {
  test(`${action} clears the timer when a predecessor and a read failure overlap`, async t => {
    const h = outage(t, { failures: 0 });
    const { f } = h;
    await holdDuringOutage(h);
    await h.send(103);
    const before = h.pending().length;
    if (action === 'stop') {
      await f.gateway.stop();
    } else {
      const prior = f.state.getBinding(f.parent.id);
      for (const messageId of ['101', '102', '103']) {
        f.state.reconcileAcceptedNotExecuted({ messageId, nativeId: prior.nativeId,
          generation: prior.generation, evidenceScope: 'fixture' });
      }
      if (action === 'unbind') f.state.unbind(f.parent.id);
      else f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex',
        nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '103', expectedBinding: prior });
    }
    const after = h.pending().length;
    await drain();
    const afterDrain = h.pending().length;
    await h.move(1000);
    t.diagnostic(JSON.stringify({ action, before, after, afterDrain, callbacks: h.callbacks.length, logs: h.logs.length }));
    assert.equal(after, 0, 'no pending owner timer after retirement');
    assert.equal(afterDrain, 0, 'no pending owner timer after commit microtasks');
    assert.equal(before, 1, 'one timer before retirement');
    assert.deepEqual(h.callbacks, []);
    assert.deepEqual(f.dispatched, []);
    assert.equal(f.state.getMessage('101').state, action === 'stop' ? MESSAGE_STATES.ACCEPTED : MESSAGE_STATES.REJECTED);
  });
}

for (const change of ['unbind', 'rebind']) {
  test(`${change} cancels a pending retry after old custody is settled`, async t => {
    const h = outage(t);
    const { f } = h;
    await h.send(101);
    await h.move(1000);
    assert.equal(h.pending().length, 1);
    f.state.reconcileAcceptedNotExecuted({ messageId: '101', nativeId: NATIVE, generation: 1, evidenceScope: 'fixture' });
    if (change === 'unbind') f.state.unbind(f.parent.id);
    else f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex',
      nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '101', expectedBinding: f.state.getBinding(f.parent.id) });
    await drain();
    assert.deepEqual(h.pending(), []);
    await h.move(60_000);
    assert.equal(h.reads.length, 2);
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REJECTED);
    assert.deepEqual(f.dispatched, []);
  });
}

function settleOldCustody(state, binding) {
  state.reconcileAcceptedNotExecuted({ messageId: '101', nativeId: binding.nativeId,
    generation: binding.generation, evidenceScope: 'fixture' });
}

function rebind(f, state, binding) {
  state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex',
    nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '101', expectedBinding: binding });
}

for (const change of ['unbind', 'rebind', 'generation']) {
  test(`retirement during an owner read leaves no retry after ${change}`, { timeout: 5000 }, async t => {
    const h = outage(t);
    const { f } = h;
    await h.send(101);
    assert.equal(h.pending().length, 1);
    h.interruptNextRead(() => {
      const binding = f.state.getBinding(f.parent.id);
      if (change === 'generation') {
        f.state.transaction(() => f.state.db.prepare(
          'UPDATE bindings SET generation = generation + 1 WHERE channel_id = ?'
        ).run(f.parent.id));
      } else {
        settleOldCustody(f.state, binding);
        if (change === 'unbind') f.state.unbind(f.parent.id);
        else rebind(f, f.state, binding);
      }
    });
    await h.move(1000);
    assert.deepEqual(h.reads, [['101', 0], ['101', 1000]]);
    assert.deepEqual(h.callbacks, [1000]);
    assert.equal(h.pending().length, 0, 'pending timers after the retired binding’s read settled');
    assert.deepEqual(f.dispatched, []);
  });
}

for (const change of ['unbind', 'rebind']) {
  test(`a separate connection's ${change} permits only the pending owner tick, with no message read`, { timeout: 5000 }, async t => {
    const h = outage(t);
    const { f } = h;
    await h.send(101);
    assert.equal(h.pending().length, 1);
    const state = new SurfaceState(f.state.dbPath);
    try {
      const binding = state.getBinding(f.parent.id);
      settleOldCustody(state, binding);
      if (change === 'unbind') {
        const argv = process.argv;
        const print = process.stdout.write;
        const write = t.mock.method(process.stdout, 'write', function (chunk, ...args) {
          if (typeof chunk === 'string' && chunk.startsWith('{\n  "unbound":')) return true;
          return print.call(this, chunk, ...args);
        });
        try {
          process.argv = [process.execPath, 'src/cli.js', 'unbind', '--channel-id', f.parent.id,
            '--state-dir', f.dir, '--db', f.state.dbPath];
          assert.deepEqual(await main(), { unbound: true });
        } finally {
          process.argv = argv;
          write.mock.restore();
        }
      } else {
        rebind(f, state, binding);
      }
    } finally { state.close(); }
    assert.equal(h.pending().length, 1);
    const messageReads = t.mock.method(f.state, 'getMessage');
    await h.move(999);
    assert.deepEqual(h.callbacks, []);
    await h.move(1);
    assert.deepEqual(h.callbacks, [1000]);
    assert.deepEqual(h.pending(), []);
    await h.move(24 * 60 * 60 * 1000);
    assert.deepEqual(h.callbacks, [1000]);
    assert.deepEqual(h.reads, [['101', 0]]);
    assert.equal(messageReads.mock.callCount(), 0);
    assert.deepEqual(f.dispatched, []);
  });
}

test('a retired session keeps one retry until its binding can be read', { timeout: 5000 }, async t => {
  const h = outage(t);
  const { f } = h;
  await h.send(101);
  assert.equal(h.pending().length, 1);
  const state = new SurfaceState(f.state.dbPath);
  try {
    const binding = state.getBinding(f.parent.id);
    settleOldCustody(state, binding);
    rebind(f, state, binding);
  } finally { state.close(); }

  const getBinding = f.state.getBinding.bind(f.state);
  let bindingFailures = 2;
  const bindingReads = t.mock.method(f.state, 'getBinding', id => {
    assert.equal(id, f.parent.id);
    if (bindingFailures > 0) {
      bindingFailures--;
      throw new Error('binding read failed');
    }
    return getBinding(id);
  });
  const messageReads = t.mock.method(f.state, 'getMessage');

  await h.move(1000);
  assert.deepEqual(h.callbacks, [1000]);
  assert.equal(bindingReads.mock.callCount(), 2);
  assert.equal(h.pending().length, 1, 'one timer after the binding lookup fails');
  assert.equal(messageReads.mock.callCount(), 0, 'no message lookup on the failed tick');

  await h.move(2000);
  assert.deepEqual(h.callbacks, [1000, 3000]);
  assert.equal(bindingReads.mock.callCount(), 3);
  assert.equal(h.pending().length, 0, 'the first successful binding read clears the timer');
  assert.equal(messageReads.mock.callCount(), 0);
  assert.deepEqual(h.reads, [['101', 0]], 'no predecessor lookup on either tick');
  assert.deepEqual(f.dispatched, []);
  assert.deepEqual(f.sends, []);
});

test('reconciliation after a separate connection rebind retires the pending owner retry', { timeout: 5000 }, async t => {
  const h = outage(t);
  const { f } = h;
  await h.send(101);
  assert.equal(h.pending().length, 1);
  const state = new SurfaceState(f.state.dbPath);
  try {
    const binding = state.getBinding(f.parent.id);
    settleOldCustody(state, binding);
    rebind(f, state, binding);
  } finally { state.close(); }
  await f.gateway.reconcilePending();
  assert.deepEqual(h.pending(), []);
  await h.move(24 * 60 * 60 * 1000);
  assert.deepEqual(h.callbacks, []);
  assert.deepEqual(f.dispatched, []);
});
