'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { setup, drain, setMessages, failChildLookup, leaveHeld, SUCCESSOR } = require('./thread-held-message-fixture');
const { NATIVE } = require('./issue-thread-fixture');

const OPTIONS = { timeout: 12000 };
const rebind = (state, parent, nativeId = SUCCESSOR, intakeCutoff = null) =>
  state.rebind({ ...parent, nativeId }, { intakeCutoff });
const handoff = (state, parent) => state.handoffConductor({
  ...parent, fromNativeId: parent.nativeId, fromGeneration: parent.generation,
  nativeId: SUCCESSOR, handoffId: 'held-generation'
});
const ordinaryHandoff = (state, parent) => {
  const identity = { sessionId: SUCCESSOR, threadId: SUCCESSOR };
  return state.handoffOrdinary({
    ...parent, fromNativeId: parent.nativeId, fromGeneration: parent.generation,
    nativeId: SUCCESSOR, handoffId: 'held-generation', identity,
    nativeProof: { ...identity, file: path.join(parent.workspace, 'successor.jsonl'), workspace: parent.workspace }
  });
};
const dropReceipts = (state, threadId) => state.listReceiptsOfKind('intake-rejected').map(row => JSON.parse(row.detail))
  .filter(receipt => receipt.deliveryChannelId === threadId && Object.hasOwn(receipt, 'heldGeneration'));
const intake = (f, message) => f.listeners.get('messageCreate')(message);

const paths = [
  ['unfenced rebind', rebind],
  ['unfenced conductor handoff', handoff, { conductorId: 'conductor', repoKey: 'repo' }],
  ['unfenced ordinary handoff', ordinaryHandoff, {}, { ordinary: true }],
  ['unbind then unfenced rebind', (state, parent) => { state.unbind(parent.channelId); return rebind(state, parent); }],
  ['generation changes during enrollment', rebind, {}, { inFlight: true }],
  ['thread newer than the discovery marker', rebind, {}, { markerId: '1990' }],
  ['same-session unfenced rebind', (state, parent) => rebind(state, parent, NATIVE)],
  ['two unfenced generation changes', (state, parent) => rebind(state, rebind(state, parent), NATIVE)],
  ['fenced rebind with messages already held after the fence', (state, parent) => rebind(state, parent, SUCCESSOR, '2023'),
    {}, { fenced: true }]
];

for (const [name, change, fields = {}, options = {}] of paths) {
  for (const restart of [false, true]) {
    test(`${name} with ${restart ? 'a restart' : 'the Gateway kept running'}`, OPTIONS, async t => {
      const f = setup(t, {}, fields, options.markerId, { ordinary: Boolean(options.ordinary) });
      t.mock.method(console, 'warn', line => f.logs.push(line));
      f.setActive([]);
      const first = f.reopen();
      await first.start();
      f.setActive([f.child]);
      const [before, second, afterFence, later] = setMessages(f, '2021', '2022', '2025', '2030');
      f.histories.set(f.child.id, []);
      let release;
      if (options.inFlight) {
        const fetch = f.client.channels.fetch;
        const entered = Promise.withResolvers();
        const pending = Promise.withResolvers();
        f.client.channels.fetch = async id => {
          if (id !== f.child.id) return fetch(id);
          f.client.channels.fetch = fetch;
          entered.resolve();
          return pending.promise;
        };
        release = () => pending.resolve(f.child);
        intake(f, before);
        await entered.promise;
        intake(f, second);
      } else {
        const restore = failChildLookup(f);
        intake(f, before);
        intake(f, second);
        if (options.fenced) intake(f, afterFence);
        await drain(first);
        restore();
      }
      assert.equal(readHeldThread(first.state, f.child.id)?.earliest, before.id);
      assert.equal(first.state.getThreadEnrollment(f.child.id), null);
      const old = first.state.getBinding(f.parent.id);
      const current = change(first.state, old);
      if (options.markerId) first.state.ensureAutoEnrollmentMarker(f.parent.id, options.markerId);
      f.histories.set(f.child.id, options.fenced ? [before, second, afterFence, later] : [before, second, later]);

      let live = first;
      if (restart) {
        await first.gateway.stop();
        live = f.reopen();
        await live.start();
      }
      release?.();
      if (!restart && options.inFlight) await drain(live);
      if (!(restart && options.markerId)) intake(f, later);
      await drain(live);
      intake(f, before);
      await drain(live);

      const delivered = options.fenced ? [afterFence, later] : [later];
      if (options.markerId) assert.equal(live.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, f.child.id);
      assert.deepEqual(f.dispatched.map(row => [row.id, row.nativeId, row.generation]).sort(),
        delivered.map(message => [message.id, current.nativeId, current.generation]), f.logs.join('\n'));
      assert.equal(f.sends.filter(send => send.channelId === f.child.id).length, delivered.length);
      for (const message of delivered) assert.equal(live.state.getMessage(message.id)?.state, 'replied');
      for (const message of [before, second]) assert.equal(live.state.getMessage(message.id), null);
      const receipts = dropReceipts(live.state, f.child.id);
      assert.deepEqual(receipts.map(receipt => receipt.discordId).sort(), [before.id, second.id]);
      for (const receipt of receipts) {
        assert.equal(receipt.channelId, f.parent.id);
        assert.equal(receipt.heldGeneration, old.generation);
        assert.equal(typeof receipt.generation, 'number');
        if (options.fenced) assert.equal(receipt.reason, 'before-intake-cutoff');
      }
      const discarded = f.logs.filter(line => line.includes('discarded message'));
      assert.equal(discarded.length, 2, discarded.join('\n'));
      for (const message of [before, second]) assert.equal(discarded.filter(line => line.includes(message.id)).length, 1);
    });
  }
}

test('an unbind records the drop without any successor', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '2021');
  const first = await leaveHeld(f, message);
  first.state.unbind(f.parent.id);
  await first.gateway.stop();
  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.equal(readHeldThread(next.state, f.child.id), null);
  assert.equal(next.state.getMessage(message.id), null);
  assert.deepEqual(dropReceipts(next.state, f.child.id).map(row => [row.discordId, row.generation, row.reason]),
    [[message.id, 1, 'held-parent-inactive']]);
  assert.deepEqual(f.sends, []);
});

test('restart retries an interrupted drop without losing the record or reporting a false discard', OPTIONS, async t => {
  const f = setup(t, {}, {}, '1990');
  f.setActive([]);
  const [message, later] = setMessages(f, '2021', '2030');
  const first = await leaveHeld(f, message);
  rebind(first.state, first.state.getBinding(f.parent.id));
  first.state.ensureAutoEnrollmentMarker(f.parent.id, '1990');
  first.state.db.exec(`CREATE TEMP TRIGGER refuse_held_drop BEFORE INSERT ON receipts
    WHEN json_type(NEW.detail, '$.heldGeneration') IS NOT NULL BEGIN SELECT RAISE(FAIL, 'simulated receipt failure'); END`);
  await first.gateway.stop();
  assert.equal(readHeldThread(first.state, f.child.id)?.earliest, message.id);
  assert.deepEqual(dropReceipts(first.state, f.child.id), []);
  assert.ok(f.logs.every(line => !line.includes('discarded message')));
  f.setActive([f.child]);

  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.deepEqual(f.dispatched.map(row => row.id), [later.id]);
  assert.deepEqual(dropReceipts(next.state, f.child.id).map(row => row.discordId), [message.id]);
  assert.equal(f.logs.filter(line => line.includes(`discarded message ${message.id}`)).length, 1);
});

test('a legacy held record with no generation cannot be replayed from newer-thread history', OPTIONS, async t => {
  const f = setup(t, {}, {}, '1990');
  const [message, middle, last, later] = setMessages(f, '2021', '2022', '2023', '2030');
  rebind(f.state, f.state.getBinding(f.parent.id));
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1990');
  f.state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(`held-thread:${f.child.id}`,
    JSON.stringify({ parentChannelId: f.parent.id, earliest: message.id, latest: last.id }));
  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.deepEqual(f.dispatched.map(row => row.id), [later.id]);
  assert.deepEqual(dropReceipts(next.state, f.child.id).map(row => [row.discordId, row.heldThroughId, row.heldGeneration]),
    [[message.id, last.id, null]]);
  for (const retired of [message, middle, last]) assert.equal(next.state.getMessage(retired.id), null);
});
