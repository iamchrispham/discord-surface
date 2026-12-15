'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { BindingError } = require('../src/state');
const { assertRecoveryMessageId } = require('../dist/state/recovery-message-id');
const { fixture } = require('./direct-post-fixture');

const directPost = { kind: 'directPost', requestId: 'request', attemptId: 'attempt' };
const room = { kind: 'townHallRoom', journalKey: 'broadcast', postId: 'room', attemptId: 'attempt' };
const child = { kind: 'townHallChild', journalKey: 'broadcast', postId: 'child', attemptId: 'attempt' };
const form = /requires a Discord message id/;
const conflict = /already belongs to another post/;

function owner(t) {
  const { state } = fixture(t);
  return { state, check: (id, post = directPost) =>
    state.transaction(() => assertRecoveryMessageId(state.db, BindingError, id, post)) };
}

test('typed evidence must be the exact decimal text of a positive unsigned 64-bit ID', t => {
  const { check } = owner(t);
  for (const id of ['1', '18446744073709551615']) assert.doesNotThrow(() => check(id));
  for (const id of [undefined, true, 7, '', '0', '0008001', '12\n', '12\0', '12 3', '１２',
    '18446744073709551616', '123456789012345678901', 'https://discord.com/channels/1/2/3']) {
    assert.throws(() => check(id), form, JSON.stringify(id));
  }
});

test('only the same attempt may reuse an ID it owns and any second owner still conflicts', t => {
  const { state, check } = owner(t);
  state.receipt(null, 'direct-post-outcome', { requestId: directPost.requestId, attemptId: directPost.attemptId, messageId: '101' });
  state.receipt(null, 'town-hall-publication-part/v1:broadcast:room', { attemptId: room.attemptId, messageId: '102' });
  state.receipt(null, 'town-hall-child-post/v1:broadcast:child', { attemptId: child.attemptId, messageId: '103' });
  for (const [id, post] of [['101', directPost], ['102', room], ['103', child]]) {
    assert.doesNotThrow(() => check(id, post));
    assert.throws(() => check(id, { ...post, attemptId: 'different' }), conflict);
  }
  assert.throws(() => check('101', { ...directPost, requestId: 'other' }), conflict);
  state.receipt(null, 'decision-presentation', { messageId: '101' });
  assert.throws(() => check('101'), conflict);
});

test('legacy room, decision, notice, and interaction posts still own their recorded IDs', t => {
  const { state, check } = owner(t);
  const posts = [
    ['town-hall-publication/v1:legacy', 'messageId'],
    ['decision-presentation', 'messageId'],
    ['decision-presentation-outcome', 'messageId'],
    ['dispatch-failed-notice-outcome', 'noticeMessageId'],
    ['not-submitted-notice-outcome', 'noticeMessageId'],
    ['uncertain-notice-outcome', 'noticeMessageId'],
    ['transport-receipt-outcome', 'receiptMessageId'],
    ['transport-receipt-outcome', 'responseMessageId']
  ];
  for (const [index, [kind, field]] of posts.entries()) {
    const id = String(100 + index);
    state.receipt(null, kind, { [field]: id });
    assert.throws(() => check(id), conflict, kind);
  }
  state.receipt(null, 'direct-post-outcome', { messageId: '0009001' });
  state.receipt(null, 'transport-receipt-outcome', { targetMessageId: '9001' });
  assert.doesNotThrow(() => check('9001'));
});
