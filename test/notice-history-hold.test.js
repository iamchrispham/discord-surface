'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setup, reconcile, START } = require('./notice-history-fixture');

for (const variant of ['old reply without a nonce', 'old reply with a different nonce', 'its own reply with a nonce']) {
  test(`a second hold distinguishes ${variant}`, { timeout: 5_000 }, async t => {
    const h = setup(t, 'uncertain');
    const firstStarted = Promise.withResolvers();
    const acceptFirst = Promise.withResolvers();
    h.postResult = async () => { firstStarted.resolve(); await acceptFirst.promise; };
    const firstGateway = h.gateway();
    const firstWork = reconcile(firstGateway);
    await firstStarted.promise;
    await firstGateway.stop();
    await firstWork;

    t.mock.timers.setTime(START + 1_000);
    assert.equal(h.state.reconcileUncertain(h.id, 'not_submitted').state, 'accepted');
    assert.equal(h.state.claimDispatch(h.id).claimed, true);
    h.state.markUncertain(h.id, new Error('the second dispatch has no result'));
    const secondGateway = h.reopen();
    const loss = t.mock.method(secondGateway.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost outcome'); });
    h.postResult = undefined;
    const acceptedSecond = variant === 'its own reply with a nonce';
    h.accepts = acceptedSecond;
    await reconcile(secondGateway);
    loss.mock.restore();
    await secondGateway.stop();
    const [firstPost, secondPost] = h.posts;
    assert.equal(firstPost.content, secondPost.content);
    assert.deepEqual(firstPost.message_reference, secondPost.message_reference);
    assert.notEqual(firstPost.nonce, secondPost.nonce);
    const secondReply = h.history[0];
    if (secondReply) secondReply.nonce = secondPost.nonce;

    t.mock.timers.setTime(START + 2_000);
    h.accepts = true;
    acceptFirst.resolve();
    await acceptFirst.promise;
    await Promise.resolve();
    const oldReply = h.history[0];
    assert.ok(oldReply && oldReply !== secondReply);
    if (variant === 'old reply without a nonce') delete oldReply.nonce;
    else oldReply.nonce = firstPost.nonce;

    t.mock.timers.setTime(START + 61_000);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, acceptedSecond ? 2 : 3);
    assert.equal(h.history.length, 2);
    const [, current] = h.outcomes();
    assert.equal(current.outcome, 'sent');
    assert.equal(current.holdId, h.state.listUncertainHolds(h.id)[0].holdId);
    assert.equal(current.noticeMessageId, acceptedSecond ? secondReply.id : h.history[0].id);
    assert.notEqual(current.noticeMessageId, oldReply.id);
  });
}
