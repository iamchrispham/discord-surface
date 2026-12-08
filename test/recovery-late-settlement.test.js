'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { fixture: threadFixture } = require('./issue-thread-fixture');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Long enough that a loaded machine still starts each operation before its deadline.
const RECOVERY_TIMEOUT_MS = 150;

async function waitFor(predicate, ms = 1500) {
  const until = Date.now() + ms;
  while (!predicate() && Date.now() < until) await delay(5);
  return predicate();
}

function receiptKinds(f, id) {
  return f.state.db.prepare('SELECT kind FROM receipts WHERE discord_id=? ORDER BY id').all(id).map(row => row.kind);
}

// Every held submission is released together, before the fixture stops the gateway, so none can strand another.
function acceptedFixture(t, { hold }) {
  const held = [];
  const submissions = { count: 0, release: () => held.splice(0).forEach(release => release()) };
  t.after(() => submissions.release());
  const f = fixture(t);
  const message = f.message('101', '1000');
  assert.equal(f.state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false }).accepted, true);
  f.enableDelivery();
  f.gateway.recoveryTimeoutMs = RECOVERY_TIMEOUT_MS;
  f.gateway.sendAcknowledgment = async () => {};
  const dispatch = f.gateway.providers.codex.dispatch;
  f.gateway.providers.codex.dispatch = (...args) => {
    submissions.count += 1;
    if (!hold) return dispatch(...args);
    return new Promise(resolve => held.push(() => resolve(dispatch(...args))));
  };
  return { f, submissions };
}

const reconcile = f => f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });

function assertSubmittedOnce(f, submissions) {
  assert.equal(submissions, 1, 'one submission to the native session');
  assert.equal(receiptKinds(f, '101').filter(kind => kind === 'dispatching').length, 1, 'one dispatch claim');
  assert.equal(f.state.getMessage('101').state, 'replied');
  assert.equal(f.replies.length, 1, 'one reply');
}

async function settleDispatches(f, submissions) {
  await delay(20);
  submissions.release();
  await waitFor(() => f.state.getMessage('101').state === 'replied');
  await Promise.race([f.gateway.consumer.waitForNativeWork(), delay(1500)]);
  assertSubmittedOnce(f, submissions.count);
}

test('a dispatch that settles after the recovery deadline is submitted once while the next pass runs', { timeout: 5000 }, async t => {
  const { f, submissions } = acceptedFixture(t, { hold: true });
  const deadline = Date.now() + f.gateway.recoveryTimeoutMs;
  await reconcile(f);
  assert.equal(submissions.count, 1);
  await waitFor(() => Date.now() > deadline + 10);
  await reconcile(f);
  assert.equal(submissions.count, 1, 'the next pass leaves the in-flight dispatch alone');
  await settleDispatches(f, submissions);
});

for (const nextAttempt of ['in flight', 'replied']) {
  test(`a dispatch hand-off that outlives its deadline is not submitted again when the next attempt is ${nextAttempt}`, { timeout: 5000 }, async t => {
    const { f, submissions } = acceptedFixture(t, { hold: nextAttempt === 'in flight' });
    const consumer = f.gateway.consumer;
    const handOff = consumer.handleStoredMessage;
    let handOffs = 0;
    let runLateHandOff = null;
    consumer.handleStoredMessage = (...args) => {
      handOffs += 1;
      if (handOffs > 1) return handOff(...args);
      return new Promise((resolve, reject) => { runLateHandOff = () => handOff(...args).then(resolve, reject); });
    };

    await reconcile(f);
    assert.equal(handOffs, 1, 'an attempt that reached its deadline starts no second attempt in the same pass');
    assert.ok(receiptKinds(f, '101').includes('recovery-unavailable'), 'the pass recorded its deadline');
    assert.equal(f.state.getMessage('101').state, 'accepted');

    await reconcile(f);
    assert.equal(handOffs, 2);
    if (nextAttempt === 'replied') assert.equal(await waitFor(() => f.state.getMessage('101').state === 'replied'), true);
    else assert.equal(await waitFor(() => submissions.count === 1), true);

    runLateHandOff();
    await settleDispatches(f, submissions);
  });
}

async function receiptAfterLookupDeadline(t, settle) {
  const f = threadFixture(t);
  f.ready('100');
  assert.equal((await f.gateway.consumer.intakeMessage(f.message('101'), true)).accepted, true);
  const stored = f.state.getMessage('101');
  assert.equal(stored.deliveryChannelId, f.child.id);
  const fetch = f.client.channels.fetch;
  let answer = null;
  let asked;
  const lookupStarted = new Promise(resolve => { asked = resolve; });
  f.client.channels.fetch = id => id === f.child.id
    ? new Promise((resolve, reject) => { answer = { resolve, reject }; asked(); })
    : fetch(id);
  if (settle === 'timely') {
    const pending = f.gateway.consumer.issueTransportReceipt(stored);
    await lookupStarted;
    answer.reject(missingAccess());
    await pending;
  } else {
    f.gateway.recoveryTimeoutMs = RECOVERY_TIMEOUT_MS;
    const before = f.state.getThreadEnrollment(f.child.id);
    await f.gateway.consumer.issueTransportReceipt(stored);
    assert.ok(answer, 'the lookup started before its deadline');
    const atDeadline = f.state.getTransportReceipt('101');
    assert.deepEqual(f.state.getThreadEnrollment(f.child.id), before, 'nothing is written at the deadline');
    if (settle === 'late failure') {
      answer.reject(missingAccess());
      await waitFor(() => f.state.getThreadEnrollment(f.child.id).state !== before.state);
    } else {
      answer.resolve(f.child);
      await delay(20);
      assert.deepEqual(f.state.getThreadEnrollment(f.child.id), before);
    }
    assert.deepEqual(f.state.getTransportReceipt('101'), atDeadline, 'the recorded receipt outcome is kept');
  }
  assert.equal(receiptKinds(f, '101').filter(kind => kind === 'transport-receipt-outcome').length, 1);
  assert.deepEqual([f.reactions.length, f.sends.length], [0, 0], 'no receipt is sent');
  const { state, detail } = f.state.getThreadEnrollment(f.child.id);
  return { state, detail };
}

const missingAccess = () => Object.assign(new Error('Missing Access'), { status: 403, code: 50001 });

test('a reply-channel lookup that fails after the receipt deadline records the same thread fact a timely failure does', { timeout: 5000 }, async t => {
  const timely = await receiptAfterLookupDeadline(t, 'timely');
  assert.notEqual(timely.state, 'ready');
  assert.deepEqual(await receiptAfterLookupDeadline(t, 'late failure'), timely);
});

test('a reply-channel lookup that succeeds after the receipt deadline writes nothing', { timeout: 5000 }, async t => {
  assert.equal((await receiptAfterLookupDeadline(t, 'late success')).state, 'ready');
});
