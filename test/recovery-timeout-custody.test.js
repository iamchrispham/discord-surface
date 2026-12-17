'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ClaudeProvider, dispatchAndObserve } = require('../src/native');
const { fixture } = require('./helpers/intake-recovery-fixture');

const thread = '2000';
const parent = '1000';
const id = '101';

function accept(f) {
  const message = { ...f.message(id, thread), authorId: 'operator', isBot: false };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(parent) }).accepted, true);
}

function diagnostic(f) {
  const receipts = f.state.db.prepare('SELECT kind FROM receipts WHERE discord_id=?').all(id);
  return {
    error: f.state.getMessage(id).error,
    records: receipts.filter(row => row.kind === 'recovery-unavailable').length
  };
}

test('a first delivery lookup timeout leaves an undispatched message eligible for retirement', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t);
  await f.gateway.start(f.secret);
  accept(f);
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = channelId => {
    if (channelId !== thread) return fetch(channelId);
    entered.resolve();
    return held.promise;
  };
  const pass = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [thread] });
  try {
    await Promise.race([entered.promise, pass.then(() => assert.fail('Delivery pass did not look up the thread'))]);
    t.mock.timers.tick(f.gateway.recoveryTimeoutMs);
    await pass;

    const stored = f.state.getMessage(id);
    assert.equal(f.boundary(thread).state, 'unavailable');
    assert.deepEqual(f.dispatched, []);
    assert.equal(stored.state, 'accepted');
    assert.equal(f.state.hasMessageDispatchClaim(id), false);
    assert.deepEqual(diagnostic(f), { error: null, records: 0 });
    const retirement = f.state.reconcileAcceptedNotExecuted({ messageId: id, nativeId: stored.nativeId,
      generation: stored.generation, evidenceScope: 'The destination lookup timed out before dispatch' });
    assert.equal(retirement.message.state, 'rejected');
    assert.equal(f.state.unbind(parent), true);
  } finally {
    f.gateway.client.channels.fetch = fetch;
    held.resolve(f.channels.get(thread));
    await pass;
  }
});

const REFUSED = 'Claude channel rejected event: 409';
const LOOKUP_FAILURES = { 503: 'Discord HTTP 503 during recovery: fetch failed', deadline: 'Discord recovery deadline exceeded' };

// A session's listener answers the event with a 409, which the provider reports as a refusal.
const refusingListener = () => {
  const listener = new ClaudeProvider({ post: async () => ({ statusCode: 409, body: '', wrote: true }) });
  return { dispatch: message => listener.dispatch({ ...message, endpoint: 'listener.sock' }) };
};
// An app server that exits before it answers leaves the outcome unknown.
const silentSession = () => ({
  dispatch: async () => ({ status: 'not_submitted', noAnswer: true, error: new Error('app server exited before replying') })
});

async function failedLookup(t, f, failure) {
  if (failure === '503') {
    f.fail({ kind: 'channel', id: thread, status: 503 });
    await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [thread] });
    f.fail(null);
    return;
  }
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = channelId => {
    if (channelId !== thread) return fetch(channelId);
    entered.resolve();
    return held.promise;
  };
  const pass = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [thread] });
  try {
    await Promise.race([entered.promise, pass.then(() => assert.fail('Delivery pass did not look up the thread'))]);
    t.mock.timers.tick(f.gateway.recoveryTimeoutMs);
    await pass;
  } finally {
    f.gateway.client.channels.fetch = fetch;
    held.resolve(f.channels.get(thread));
    await pass;
  }
}

async function dispatchThenFailLookup(t, session, failure, options) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t, options);
  await f.gateway.start(f.secret);
  accept(f);
  f.history.get(thread).push({ ...f.message(id, thread), authorId: 'operator', isBot: false, attachments: [] });
  await dispatchAndObserve(f.state, id, { codex: session });
  assert.equal(f.state.getMessage(id).state, 'accepted');
  await failedLookup(t, f, failure);
  assert.equal(f.boundary(thread).state, 'unavailable');
  assert.equal(f.state.getMessage(id).state, 'accepted');
  return f;
}

function retireAndUnbind(f) {
  const stored = f.state.getMessage(id);
  const outcome = {};
  try {
    outcome.retirement = f.state.reconcileAcceptedNotExecuted({ messageId: id, nativeId: stored.nativeId,
      generation: stored.generation, evidenceScope: 'The listener refused the only dispatch' }).message.state;
  } catch (error) { outcome.retirement = error.message; }
  try { outcome.unbound = f.state.unbind(parent); }
  catch (error) { outcome.unbound = error.message; }
  return outcome;
}

for (const [failure, lookupError] of Object.entries(LOOKUP_FAILURES)) {
  test(`a dispatch the listener refused, then a lookup ${failure}, leaves the message retirable and its binding releasable`, { timeout: 8000 }, async t => {
    const f = await dispatchThenFailLookup(t, refusingListener(), failure);
    assert.deepEqual({ ...diagnostic(f), ...retireAndUnbind(f) },
      { error: REFUSED, records: 0, retirement: 'rejected', unbound: true });
    assert.deepEqual(f.dispatched, []);
  });

  test(`a dispatch with no answer, then a lookup ${failure}, still records the timeout and holds the binding`, { timeout: 8000 }, async t => {
    const f = await dispatchThenFailLookup(t, silentSession(), failure);
    assert.deepEqual({ ...diagnostic(f), ...retireAndUnbind(f) }, {
      error: lookupError, records: 1,
      retirement: 'not_executed refuses attempted or ambiguous custody',
      unbound: 'cannot unbind while work is unresolved'
    });
  });
}

test('a stored dispatch record that is not an object counts as an unknown outcome', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t);
  await f.gateway.start(f.secret);
  accept(f);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markNotSubmitted(id, new Error(REFUSED));
  const damaged = f.state.db.prepare("UPDATE receipts SET detail='null' WHERE discord_id=? AND kind='dispatch-not-submitted'").run(id);
  assert.equal(damaged.changes, 1);
  await failedLookup(t, f, '503');
  assert.deepEqual({ ...diagnostic(f), ...retireAndUnbind(f) }, {
    error: LOOKUP_FAILURES[503], records: 1,
    retirement: 'not_executed refuses attempted or ambiguous custody',
    unbound: 'cannot unbind while work is unresolved'
  });
});

test('a refused message is delivered once when the listener later accepts it', { timeout: 8000 }, async t => {
  let retries = [];
  const f = await dispatchThenFailLookup(t, refusingListener(), '503', { onThreadDeadlineRetries: rows => { retries = rows; } });
  assert.equal(diagnostic(f).records, 0);
  f.enableDelivery();
  assert.equal(retries.length, 1);
  t.mock.timers.tick(Date.parse(retries[0].nextTryAt) - Date.now());
  for (let turn = 0; turn < 1000 && f.state.getMessage(id).state !== 'replied'; turn += 1) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(10);
  }
  await Promise.all([...f.gateway.inFlight]);
  assert.equal(f.state.getMessage(id).state, 'replied');
  assert.deepEqual(f.dispatched.map(message => message.id), [id]);
  assert.deepEqual(f.replies.map(reply => [reply.channelId, reply.content]), [[thread, 'recovered answer']]);
});

test('the shared writer counts a claim only while no listener refusal answers it', t => {
  const f = fixture(t);
  const timeout = 'Discord recovery deadline exceeded';
  accept(f);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markNotSubmitted(id, new Error(REFUSED));
  f.state.markObservationUnavailable(id, timeout);
  assert.deepEqual(diagnostic(f), { error: REFUSED, records: 0 });

  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markNotSubmitted(id, new Error('app server exited before replying'));
  f.state.markObservationUnavailable(id, timeout);
  assert.deepEqual(diagnostic(f), { error: timeout, records: 1 });
});

test('the shared writer records an observation failure only after dispatch evidence exists', t => {
  const f = fixture(t);
  const timeout = 'Discord recovery deadline exceeded';
  accept(f);
  f.state.markObservationUnavailable(id, timeout);
  assert.deepEqual(diagnostic(f), { error: null, records: 0 });

  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markObservationUnavailable(id, timeout);
  assert.equal(f.state.getMessage(id).state, 'dispatching');
  assert.deepEqual(diagnostic(f), { error: null, records: 0 });

  f.state.markNotSubmitted(id, 'The dispatch returned before native acceptance');
  f.state.markObservationUnavailable(id, timeout);
  assert.equal(f.state.getMessage(id).state, 'accepted');
  assert.deepEqual(diagnostic(f), { error: timeout, records: 1 });

  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markSubmitted(id);
  f.state.markObservationUnavailable(id, timeout);
  assert.equal(f.state.getMessage(id).state, 'submitted');
  assert.deepEqual(diagnostic(f), { error: timeout, records: 2 });
});
