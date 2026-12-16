'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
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
