'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { THREAD_RECEIPT_KINDS } = require('../src/state/thread-enrollment');
const { setup, drain, leaveHeld, SUCCESSOR } = require('./thread-held-message-fixture');

const OPTIONS = { timeout: 8000 };
const receiptsFor = (state, id) => state.db.prepare(`SELECT kind, detail FROM receipts
  WHERE discord_id = ? OR json_extract(detail, '$.discordId') = ? ORDER BY id`).all(id, id);

for (const stickerOnly of [true, false]) {
  test(`a dropped ${stickerOnly ? 'sticker-only' : 'valid'} held event gets one receipt after history and replay`, OPTIONS, async t => {
    const f = setup(t, {}, {}, '1990');
    f.setActive([]);
    const held = f.message('2021');
    if (stickerOnly) Object.assign(held, { content: '', stickers: [{ id: '55' }] });
    const live = await leaveHeld(f, held);
    assert.equal(readHeldThread(live.state, f.child.id)?.earliest, held.id);
    const parent = live.state.getBinding(f.parent.id);
    live.state.rebind({ ...parent, nativeId: SUCCESSOR });
    live.state.ensureAutoEnrollmentMarker(f.parent.id, '1990');
    await live.gateway.stop();
    const original = receiptsFor(live.state, held.id);
    assert.equal(original.length, 1);
    assert.equal(original[0].kind, THREAD_RECEIPT_KINDS.HELD_DROP);
    assert.equal(JSON.parse(original[0].detail).heldGeneration, parent.generation);
    assert.equal(live.state.hasIntakeEvidence(held.id), false);

    const fresh = f.message('2030');
    f.setActive([f.child]);
    f.histories.set(f.child.id, [held, fresh]);
    const read = t.mock.method(f.child.messages, 'fetch');
    const next = f.reopen();
    await next.start();
    await drain(next);
    assert.ok(read.mock.calls.some(call => call.result instanceof Promise && call.arguments[0].after === f.child.id));
    f.listeners.get('messageCreate')(held);
    await drain(next);

    assert.deepEqual(receiptsFor(next.state, held.id), original);
    assert.equal(next.state.getMessage(held.id), null);
    assert.deepEqual(f.dispatched.map(message => message.id), [fresh.id]);
  });
}

test('a held drop seen before any enrollment keeps its original receipt', OPTIONS, async t => {
  const f = setup(t);
  f.setActive([]);
  const held = { ...f.message('2021'), content: '', stickers: [{ id: '55' }] };
  const live = await leaveHeld(f, held);
  live.state.unbind(f.parent.id);
  const original = receiptsFor(live.state, held.id);
  assert.equal(original.length, 1);
  assert.equal(original[0].kind, THREAD_RECEIPT_KINDS.HELD_DROP);
  f.listeners.get('messageCreate')(held);
  await drain(live);
  assert.deepEqual(receiptsFor(live.state, held.id), original);
  assert.equal(live.state.getThreadEnrollment(f.child.id), null);
  assert.deepEqual(f.dispatched, []);
});
