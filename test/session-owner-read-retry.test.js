'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { MESSAGE_STATES } = require('../src/state');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

async function drain() {
  for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setImmediate(resolve));
}

function outage(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  f.ready();
  const initial = Date.now();
  const reads = [];
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  const list = f.state.listMessagesInStates.bind(f.state);
  let failed = true;
  f.state.listMessagesInStates = (...args) => {
    if (!failed) return list(...args);
    reads.push([args[1], Date.now() - initial]);
    throw new Error('predecessor read failed');
  };
  const handoff = f.gateway.recoveryHandoff;
  return {
    f, reads, logs,
    recover() { failed = false; },
    pending() { return handoff.keys().filter(key => key.startsWith('owner hold ') && handoff.isPending(key)); },
    async move(ms) { t.mock.timers.tick(ms); await drain(); },
    async send(id, channel = f.parent) {
      const message = f.message(String(id), channel);
      f.histories.get(channel.id).push(message);
      f.gateway.boundMessage(message);
      await drain();
    }
  };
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
    assert.deepEqual([h.reads.length, h.logs.length], [count + 14, 1]);
    await h.move(3000);
    for (let retry = 16; retry <= 1444; retry++) await h.move(60_000);
    await h.move(57_000);
    assert.deepEqual([h.reads.length, h.logs.length], [count + 1444, 24]);
    for (const id of ids) assert.equal(h.f.state.getMessage(String(id)).state, MESSAGE_STATES.ACCEPTED);
    assert.deepEqual(h.f.dispatched, []);
    t.diagnostic(`10m: ${count + 14} reads, 1 log. 24h: ${count + 1444} reads, 24 logs.`);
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
  assert.equal(h.logs.length, 2);
  await f.gateway.stop();
  assert.deepEqual(h.pending(), []);
  await h.move(60_000);
  assert.equal(h.reads.length, 6);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(f.state.getMessage('201').state, MESSAGE_STATES.ACCEPTED);
});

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
