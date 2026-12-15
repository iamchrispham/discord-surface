'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readHeldThread, rememberHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { heldMessageRejection } = require('../src/state/intake-rejection');
const { THREAD_RECEIPT_KINDS } = require('../src/state/thread-enrollment');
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
const dropReceipts = (state, threadId) => state.listReceiptsOfKind(THREAD_RECEIPT_KINDS.HELD_DROP)
  .map(row => JSON.parse(row.detail)).filter(receipt => receipt.deliveryChannelId === threadId);
const intake = (f, message) => f.listeners.get('messageCreate')(message);

test('failed enrollment keeps the saved hold bounded through 10,000 messages', { timeout: 45000 }, async t => {
  const f = setup(t);
  f.setActive([]);
  const live = f.reopen();
  await live.start();
  const restore = failChildLookup(f);
  const sizes = [];
  const exactCounts = [];
  let last = 0;
  let value;
  for (const count of [100, 101, 1000, 10000]) {
    for (let i = last + 1; i <= count; i++) intake(f, f.message(String(10000000000000000000n + BigInt(i))));
    await drain(live);
    assert.equal(live.state.getThreadEnrollment(f.child.id), null);
    ({ value } = live.state.db.prepare('SELECT value FROM meta WHERE key=?').get(`held-thread:${f.child.id}`));
    sizes.push(Buffer.byteLength(value));
    exactCounts.push(JSON.parse(value).entries.filter(entry => entry.throughId === undefined).length);
    if (count >= 1000) assert.equal(sizes.at(-1), sizes[1], `saved bytes at ${count} vs 101 messages`);
    last = count;
  }
  restore();
  t.diagnostic(`saved bytes at 100, 101, 1,000, 10,000 messages: ${sizes.join(', ')}`);
  assert.ok(sizes.every(size => size <= 15666));
  assert.deepEqual(exactCounts, [100, 100, 100, 100]);
  assert.equal(live.gateway.autoEnrollmentRetries.get(f.child.id).waiting.length, 100);
  assert.deepEqual(JSON.parse(value).entries.slice(100), [
    { id: '10000000000000000101', generation: 1, throughId: '10000000000000010000' }
  ]);
});

for (const restart of [false, true]) {
  for (const fenced of [false, true]) {
    test(`overflow follows its generation after a ${fenced ? 'fenced' : 'unfenced'} change ${restart ? 'with restart' : 'live'}`,
      OPTIONS, async t => {
        const f = setup(t);
        f.setActive([]);
        const first = f.reopen();
        await first.start();
        const restore = failChildLookup(f);
        const exact = Array.from({ length: 100 }, (_, i) => f.message(String(2100 + i)));
        const [a, middleA, lastA, b, middleB, lastB, later] = setMessages(f, '2200', '2201', '2202', '2210', '2211', '2212', '2230');
        for (const message of [...exact, a, lastA]) intake(f, message);
        await drain(first);
        const parent = first.state.getBinding(f.parent.id);
        const second = rebind(first.state, parent, SUCCESSOR, '2120');
        for (const message of [b, lastB]) intake(f, message);
        await drain(first);
        restore();
        const record = readHeldThread(first.state, f.child.id);
        const remainingExact = exact.slice(21);
        assert.deepEqual(record.entries.slice(0, remainingExact.length).map(entry => [entry.id, entry.generation]),
          remainingExact.map(message => [message.id, parent.generation]));
        assert.deepEqual(record.entries.slice(remainingExact.length), [
          { id: a.id, generation: parent.generation, throughId: lastA.id },
          { id: b.id, generation: second.generation, throughId: lastB.id }
        ]);
        const current = rebind(first.state, second, NATIVE, fenced ? '2201' : null);
        f.histories.set(f.child.id, [...exact, a, middleA, lastA, b, middleB, lastB, later]);
        f.setActive([f.child]);
        let live = first;
        if (restart) {
          await first.gateway.stop();
          live = f.reopen();
          await live.start();
        }
        intake(f, later);
        await drain(live);
        intake(f, middleA);
        await drain(live);
        const delivered = fenced ? [lastA, b, middleB, lastB, later] : [later];
        assert.deepEqual(f.dispatched.map(row => [row.id, row.generation]).sort(),
          delivered.map(message => [message.id, current.generation]), f.logs.join('\n'));
        const receipts = dropReceipts(live.state, f.child.id);
        assert.deepEqual(receipts.filter(row => row.heldThroughId === undefined).map(row => row.discordId).sort(),
          exact.map(message => message.id));
        assert.deepEqual(receipts.filter(row => row.heldThroughId !== undefined)
          .map(row => [row.discordId, row.heldThroughId, row.heldGeneration, row.reason]), fenced
          ? [[a.id, middleA.id, parent.generation, 'before-intake-cutoff']]
          : [
            [a.id, lastA.id, parent.generation, 'held-binding-generation-changed'],
            [b.id, lastB.id, second.generation, 'held-binding-generation-changed']
          ]);
        assert.equal(live.state.getMessage(middleA.id), null);
        assert.equal(readHeldThread(live.state, f.child.id), null);
      });
  }
}

test('an oversized round 1 hold compacts on restart and excludes its overflow on unbind', OPTIONS, async t => {
  const f = setup(t);
  f.setActive([]);
  const exact = Array.from({ length: 100 }, (_, i) => ({ id: String(2100 + i), generation: 1 }));
  const entries = [...exact, { id: '2200', generation: 1 }, { id: '2203', generation: 1 }];
  f.state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(`held-thread:${f.child.id}`,
    JSON.stringify({ parentChannelId: f.parent.id, generation: 1, earliest: '2100', latest: '2203', entries }));
  const live = f.reopen();
  await live.start();
  const record = readHeldThread(live.state, f.child.id);
  assert.deepEqual(JSON.parse(record.value).entries, [...exact, { id: '2200', generation: 1, throughId: '2203' }]);
  live.state.unbind(f.parent.id);
  assert.equal(readHeldThread(live.state, f.child.id), null);
  assert.deepEqual(dropReceipts(live.state, f.child.id).filter(row => row.heldThroughId !== undefined)
    .map(row => [row.discordId, row.heldThroughId, row.reason]), [['2200', '2203', 'held-parent-inactive']]);
  assert.equal(heldMessageRejection(live.state, f.parent.id, f.child.id, '2202'), 'held-parent-inactive');
});

test('the range cap preserves recent generations and denies unknown provenance without a fence', OPTIONS, async t => {
  const f = setup(t);
  let parent = f.state.getBinding(f.parent.id);
  for (let i = 2100; i < 2200; i++) rememberHeldThread(f.state, f.child.id, parent, String(i));
  for (let i = 0; i <= 100; i++) {
    if (i) parent = rebind(f.state, parent, i % 2 ? SUCCESSOR : NATIVE, '2099');
    rememberHeldThread(f.state, f.child.id, parent, String(2300 + i * 2));
  }
  const record = readHeldThread(f.state, f.child.id);
  const ranges = record.entries.filter(entry => entry.throughId !== undefined);
  assert.equal(ranges.length, 100);
  assert.ok(Buffer.byteLength(record.value) <= 15666);
  assert.deepEqual(ranges[0], { id: '2300', generation: null, throughId: '2302' });
  assert.deepEqual(ranges.at(-1), { id: '2500', generation: parent.generation, throughId: '2500' });

  const current = rebind(f.state, parent, SUCCESSOR);
  const [middle, later] = setMessages(f, '2301', '2600');
  const live = f.reopen();
  await live.start();
  intake(f, later);
  await drain(live);
  assert.deepEqual(f.dispatched.map(row => [row.id, row.generation]), [[later.id, current.generation]]);
  assert.deepEqual(dropReceipts(live.state, f.child.id).filter(row => row.heldGeneration === null)
    .map(row => [row.discordId, row.heldThroughId, row.reason]), [['2300', '2302', 'held-binding-generation-changed']]);
  assert.equal(live.state.getMessage(middle.id), null);
});

test('a prior range receipt covering the first ID does not erase a longer drop', OPTIONS, async t => {
  const f = setup(t);
  const parent = f.state.getBinding(f.parent.id);
  f.state.receipt(null, THREAD_RECEIPT_KINDS.HELD_DROP, {
    discordId: '2200', heldThroughId: '2201', heldGeneration: 1, channelId: f.parent.id,
    deliveryChannelId: f.child.id, reason: 'held-binding-generation-changed'
  });
  f.state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(`held-thread:${f.child.id}`,
    JSON.stringify({ parentChannelId: f.parent.id, generation: 1, earliest: '2200', latest: '2203' }));
  rebind(f.state, parent);
  f.setActive([]);
  const live = f.reopen();
  await live.start();
  assert.equal(heldMessageRejection(live.state, f.parent.id, f.child.id, '2203'), 'held-binding-generation-changed');
  assert.deepEqual(dropReceipts(live.state, f.child.id).map(row => row.heldThroughId), ['2201', '2203']);
});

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
