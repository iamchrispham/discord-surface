'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const OPTIONS = { timeout: 8000 };
const EPOCH = Date.parse('2026-01-01T00:00:00Z');
const idAt = offset => discordIdAt(EPOCH + offset);

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
  const f = fixture(t);
  const child = Object.assign(f.makeChannel(idAt(10), ChannelType.PublicThread), { ownerId: 'operator' });
  f.channels.set(child.id, child);
  f.histories.set(child.id, []);
  f.state.ensureAutoEnrollmentMarker(f.parent.id, idAt(1));
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.gateway.ready = true;
  const message = offset => f.message(idAt(offset), child);
  const rebind = (nativeId = SUCCESSOR, options = {}) => {
    t.mock.timers.setTime(EPOCH + 30);
    f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex', nativeId, workspace: f.dir }, options);
  };
  return { ...f, child, logs, message, rebind };
}

async function settle(gateway) {
  await Promise.all([...gateway.inFlight]);
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

function failEnrollment(f) {
  const fetch = f.client.channels.fetch;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.client.channels.fetch = async id => {
    if (id === f.child.id) {
      f.client.channels.fetch = fetch;
      entered.resolve();
      await finish.promise;
      throw new Error('first enrollment fetch failed');
    }
    return fetch(id);
  };
  return { entered: entered.promise, finish: finish.resolve };
}

function assertTakenIn(f, ids, all, nativeId = SUCCESSOR) {
  const takenIn = all.map(id => f.state.getMessage(id)).filter(Boolean);
  assert.deepEqual(takenIn.map(row => row.id), ids, 'messages taken into SQLite custody');
  const { generation } = f.state.getBinding(f.parent.id);
  assert.deepEqual(takenIn.map(row => [row.nativeId, row.generation]), ids.map(() => [nativeId, generation]));
  assert.deepEqual(f.dispatched.map(row => row.id).sort(), [...ids].sort(), 'messages dispatched once');
}

test('a rebind without a cutoff excludes two held messages from history', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [old, older, current] = [11, 12, 31].map(f.message);
  f.histories.set(f.child.id, [old, older, current]);
  f.gateway.boundMessage(old);
  await first.entered;
  f.gateway.boundMessage(older);
  first.finish();
  await settle(f.gateway);
  f.rebind();
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [old.id, older.id, current.id]);
});

test('a post-rebind message that joins a failing attempt is kept even before it appears in history', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [old, afterFenceBeforeRebind, joined, trigger] = [11, 25, 31, 32].map(f.message);
  f.histories.set(f.child.id, [old, afterFenceBeforeRebind, trigger]);
  f.gateway.boundMessage(old);
  await first.entered;
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  f.gateway.boundMessage(joined);
  first.finish();
  await settle(f.gateway);
  f.gateway.boundMessage(trigger);
  await settle(f.gateway);
  assertTakenIn(f, [joined.id, trigger.id], [old.id, afterFenceBeforeRebind.id, joined.id, trigger.id]);
});

test('unbind and rebind exclude held messages and messages written while unbound', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, gap, current] = [11, 25, 31].map(f.message);
  f.histories.set(f.child.id, [held, gap, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  t.mock.timers.setTime(EPOCH + 20);
  f.state.unbind(f.parent.id);
  f.gateway.boundMessage(gap);
  first.finish();
  await settle(f.gateway);
  f.rebind();
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, gap.id, current.id]);
});

test('a rebind to the same session drops old held messages and logs each message ID', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, second, current] = [11, 12, 31].map(f.message);
  f.histories.set(f.child.id, [held, second, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  f.gateway.boundMessage(second);
  f.rebind(NATIVE);
  first.finish();
  await settle(f.gateway);
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, second.id, current.id], NATIVE);
  assert.deepEqual(f.logs.filter(line => line.includes('binding changed') && line.includes('message')).map(line =>
    [held.id, second.id].find(id => line.includes(id))), [held.id, second.id]);
});

test('a restarted Gateway does not recover the retired generation through startup history', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, delayed, current] = [11, 24, 31].map(f.message);
  f.histories.set(f.child.id, [held, delayed, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  first.finish();
  await settle(f.gateway);
  await f.gateway.stop();
  f.rebind();
  // A marker recorded for the new generation by an earlier Gateway can predate the rebind.
  f.state.ensureAutoEnrollmentMarker(f.parent.id, idAt(1));
  const secret = f.state.requireConfig().secretFile;
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.client.rest = { async get() {
    return { threads: [{ id: f.child.id, type: f.child.type, parent_id: f.parent.id, owner_id: 'operator',
      thread_metadata: { archived: false, locked: false } }] };
  } };
  const restarted = new DiscordGateway({ state: f.state, client: f.client, providers: f.gateway.providers,
    recoveryOptions: { ordinaryNativePreflight: async () => true } });
  try {
    await restarted.start(secret);
    assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'startup must not enroll a pre-rebind thread from creation');
    f.listeners.get('messageCreate')(delayed);
    await settle(restarted);
    assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'delayed old message must not set the boundary');
    f.listeners.get('messageCreate')(current);
    await settle(restarted);
    assertTakenIn(f, [current.id], [held.id, delayed.id, current.id]);
  } finally {
    await restarted.stop();
  }
});

test('a rebind before the enrollment microtask runs cannot borrow the superseded cutoff', OPTIONS, async t => {
  const f = setup(t);
  const [old, current] = [11, 31].map(f.message);
  f.histories.set(f.child.id, [old, current]);
  f.gateway.boundMessage(old);
  f.rebind();
  await settle(f.gateway);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'superseded attempt must not commit under the successor');
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [old.id, current.id]);
});

test('a delayed message at the observed cutoff cannot enroll even if the cutoff exceeds the transition time', OPTIONS, async t => {
  const f = setup(t);
  const [atFence, current] = [35, 36].map(f.message);
  f.histories.set(f.child.id, [atFence, current]);
  f.rebind(SUCCESSOR, { intakeCutoff: atFence.id });
  f.gateway.boundMessage(atFence);
  await settle(f.gateway);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'the trigger must be newer than the observed cutoff');
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [atFence.id, current.id]);
});

test('stopping a Gateway abandons its failed enrollment retry list', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  f.gateway.boundMessage(f.message(11));
  await first.entered;
  first.finish();
  await settle(f.gateway);
  assert.equal(f.gateway.autoEnrollmentRetries.size, 1, 'the failed attempt held a retry before stop');
  await f.gateway.stop();
  assert.equal(f.gateway.autoEnrollmentRetries.size, 0, 'stopping retires the in-memory queue');
});

test('a message arriving when the failed attempt releases the queue starts another enrollment', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, delayed, current] = [11, 25, 31].map(f.message);
  f.histories.set(f.child.id, [current]);
  f.gateway.boundMessage(held);
  await first.entered;
  f.rebind();
  f.gateway.boundMessage(delayed);
  f.gateway.logger = line => {
    if (line.endsWith('first enrollment fetch failed')) queueMicrotask(() => f.gateway.boundMessage(current));
  };
  first.finish();
  await settle(f.gateway);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, delayed.id, current.id]);
});
