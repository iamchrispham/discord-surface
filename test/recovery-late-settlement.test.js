'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { fixture: threadFixture } = require('./issue-thread-fixture');

// No loaded machine spends this long, so a recovery deadline expires only when a test ticks the mocked clock.
const RECOVERY_TIMEOUT_MS = 60_000;
const WAIT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

// setImmediate is never mocked, so the same wait works while setTimeout is.
const turn = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, ms = WAIT_MS) {
  const until = Date.now() + ms;
  while (!predicate() && Date.now() < until) await turn();
  return predicate();
}

function event() {
  let fire;
  const fired = new Promise(resolve => { fire = resolve; });
  return { fire, fired };
}

async function withMockedClock(t, step) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    return await step(() => t.mock.timers.tick(RECOVERY_TIMEOUT_MS));
  } finally {
    t.mock.timers.reset();
  }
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
  await turn();
  submissions.release();
  await waitFor(() => f.state.getMessage('101').state === 'replied');
  let timer;
  try {
    await Promise.race([f.gateway.consumer.waitForNativeWork(), new Promise(resolve => { timer = setTimeout(resolve, WAIT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
  assertSubmittedOnce(f, submissions.count);
}

test('a dispatch still in flight after its recovery pass is submitted once while the next pass runs', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { f, submissions } = acceptedFixture(t, { hold: true });
  await withMockedClock(t, async expire => {
    await reconcile(f);
    assert.equal(await waitFor(() => submissions.count === 1), true);
    let nextPassDone = false;
    const nextPass = reconcile(f).finally(() => { nextPassDone = true; });
    await waitFor(() => nextPassDone || submissions.count > 1);
    assert.equal(submissions.count, 1, 'the next pass leaves the in-flight dispatch alone');
    if (!nextPassDone) expire();
    await nextPass;
  });
  await settleDispatches(f, submissions);
});

for (const nextAttempt of ['in flight', 'replied']) {
  test(`a dispatch hand-off that outlives its deadline is not submitted again when the next attempt is ${nextAttempt}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const { f, submissions } = acceptedFixture(t, { hold: nextAttempt === 'in flight' });
    const consumer = f.gateway.consumer;
    const handOff = consumer.handleStoredMessage;
    const handOffStarted = event();
    let handOffs = 0;
    let runLateHandOff = null;
    consumer.handleStoredMessage = (...args) => {
      handOffs += 1;
      if (handOffs > 1) return handOff(...args);
      handOffStarted.fire();
      return new Promise((resolve, reject) => { runLateHandOff = () => handOff(...args).then(resolve, reject); });
    };

    await withMockedClock(t, async expire => {
      const pass = reconcile(f);
      await handOffStarted.fired;
      expire();
      await pass;
    });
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

const missingAccess = () => Object.assign(new Error('Missing Access'), { status: 403, code: 50001 });

async function receiptAfterLookupDeadline(t, settle) {
  const f = threadFixture(t);
  f.ready('100');
  assert.equal((await f.gateway.consumer.intakeMessage(f.message('101'), true)).accepted, true);
  const stored = f.state.getMessage('101');
  assert.equal(stored.deliveryChannelId, f.child.id);
  f.gateway.recoveryTimeoutMs = RECOVERY_TIMEOUT_MS;
  const fetch = f.client.channels.fetch;
  const lookupStarted = event();
  let answer = null;
  f.client.channels.fetch = id => id === f.child.id
    ? new Promise((resolve, reject) => { answer = { resolve, reject }; lookupStarted.fire(); })
    : fetch(id);
  const before = f.state.getThreadEnrollment(f.child.id);
  await withMockedClock(t, async expire => {
    const pending = f.gateway.consumer.issueTransportReceipt(stored);
    await lookupStarted.fired;
    if (settle === 'timely') answer.reject(missingAccess());
    else expire();
    await pending;
  });
  if (settle !== 'timely') {
    const atDeadline = f.state.getTransportReceipt('101');
    assert.deepEqual(f.state.getThreadEnrollment(f.child.id), before, 'nothing is written at the deadline');
    if (settle === 'late failure') {
      answer.reject(missingAccess());
      await waitFor(() => f.state.getThreadEnrollment(f.child.id).state !== before.state);
    } else {
      answer.resolve(f.child);
      await turn();
      await turn();
      assert.deepEqual(f.state.getThreadEnrollment(f.child.id), before);
    }
    assert.deepEqual(f.state.getTransportReceipt('101'), atDeadline, 'the recorded receipt outcome is kept');
  }
  assert.equal(receiptKinds(f, '101').filter(kind => kind === 'transport-receipt-outcome').length, 1);
  assert.deepEqual([f.reactions.length, f.sends.length], [0, 0], 'no receipt is sent');
  const { state, detail } = f.state.getThreadEnrollment(f.child.id);
  return { state, detail };
}

test('a reply-channel lookup that fails after the receipt deadline records the same thread fact a timely failure does', { timeout: TEST_TIMEOUT_MS }, async t => {
  const timely = await receiptAfterLookupDeadline(t, 'timely');
  assert.notEqual(timely.state, 'ready');
  assert.deepEqual(await receiptAfterLookupDeadline(t, 'late failure'), timely);
});

test('a reply-channel lookup that succeeds after the receipt deadline writes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  assert.equal((await receiptAfterLookupDeadline(t, 'late success')).state, 'ready');
});
