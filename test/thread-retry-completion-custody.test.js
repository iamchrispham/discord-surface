'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const OTHER = '3000';
const MINUTE = 60_000;
const THREAD_MESSAGES = ['101', '102', '103'];

async function startWithDeadline(f, advance) {
  const fetchHistory = f.gateway.fetchHistory;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => {
    if (channel.id !== THREAD) return fetchHistory(channel, options);
    entered.resolve();
    return held.promise;
  };
  const startup = f.gateway.start(f.secret);
  try {
    await Promise.race([entered.promise, startup.then(() => assert.fail('Startup missed the thread read'))]);
    await advance(f.gateway.recoveryTimeoutMs);
    await startup;
  } finally {
    f.gateway.fetchHistory = fetchHistory;
    held.resolve([]);
  }
}

async function startTimedDelivery(t, route, ids, heldIds) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  let retries = [];
  const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
  const answers = new Map(heldIds.map(id => [id, Promise.withResolvers()]));
  const firstObservation = Promise.withResolvers();
  const previousStates = [];
  const provider = f.gateway.providers.codex;
  provider.dispatch = async message => {
    const previousId = ids[ids.indexOf(message.id) - 1];
    if (previousId) previousStates.push(f.state.getMessage(previousId).state);
    f.dispatched.push(message);
    return { status: 'submitted' };
  };
  provider.observe = async (message, _outcome, { signal }) => {
    if (message.id === ids[0]) firstObservation.resolve();
    await answers.get(message.id)?.promise;
    return signal.aborted ? { stopped: true } : { text: `answer ${message.id}` };
  };
  const threadDispatches = () => f.dispatched.map(message => message.id).filter(id => ids.includes(id));
  const threadReplies = () => f.replies.filter(reply => reply.channelId === THREAD).map(reply => reply.content);
  const messages = ids.map(id => ({ ...f.message(id, THREAD), authorId: 'operator', isBot: false, attachments: [] }));
  if (route === 'delivery 503') {
    await f.gateway.start(f.secret);
    f.history.get(THREAD).push(...messages);
    const expectedBinding = f.state.getBinding(PARENT);
    for (const message of messages) {
      assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding }).accepted, true);
      await advance(1);
    }
    f.fail({ id: THREAD, kind: 'channel', status: 503 });
    await f.gateway.reconcilePending(undefined, { channelIds: [THREAD] });
    f.fail(null);
  } else {
    f.history.get(THREAD).push(...messages);
    await startWithDeadline(f, advance);
  }
  const releaseAnswers = () => { for (const answer of answers.values()) answer.resolve(); };
  try {
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.equal(retries.length, 1);
    await advance(Date.parse(retries[0].nextTryAt) - Date.now());
    await firstObservation.promise;
    await advance(f.gateway.recoveryTimeoutMs + 1);
    await Promise.all([...f.gateway.inFlight]);
    assert.deepEqual(threadDispatches(), [ids[0]]);
    assert.equal(retries.length, 1);
    return { f, advance, answers, releaseAnswers, threadDispatches, threadReplies, previousStates,
      nextTryAt: () => Date.parse(retries[0]?.nextTryAt) };
  } catch (error) {
    releaseAnswers();
    throw error;
  }
}

async function holdOtherReconciliation(f, held) {
  const binding = { ...f.state.getBinding(PARENT), channelId: OTHER,
    nativeId: '33333333-3333-4333-8333-333333333333' };
  f.state.bind(binding, { intakeCutoff: '100' });
  f.state.setIntakeBaseline(OTHER, '100', 'fixture');
  f.state.markIntakeBoundary(OTHER, 'ready');
  f.channels.set(OTHER, { ...f.channels.get(PARENT), id: OTHER });
  f.history.set(OTHER, []);
  const message = { ...f.message('104', OTHER), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(OTHER) }).accepted, true);
  const fetch = f.gateway.client.channels.fetch;
  const entered = Promise.withResolvers();
  f.gateway.client.channels.fetch = id => {
    if (id !== OTHER) return fetch(id);
    entered.resolve();
    return held.promise;
  };
  const pass = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [OTHER] });
  await Promise.race([entered.promise, pass.then(() => assert.fail('The other channel missed its lookup'))]);
  return { done: pass };
}

function holdSecondReply(f) {
  const held = Promise.withResolvers();
  const thread = f.channels.get(THREAD);
  const send = thread.send;
  thread.send = async options => {
    if (options.content === 'answer 102') await held.promise;
    return send(options);
  };
  return held.resolve;
}

for (const route of ['delivery 503', 'startup deadline']) {
  test(`${route} keeps each completion with its thread during another channel's reconciliation`, { timeout: 8000 }, async t => {
    const { f, advance, answers, releaseAnswers, threadDispatches, threadReplies, previousStates } =
      await startTimedDelivery(t, route, THREAD_MESSAGES, ['101', '102']);
    const held = Promise.withResolvers();
    const releaseSecondReply = holdSecondReply(f);
    let other;
    try {
      other = await holdOtherReconciliation(f, held);
      answers.get('101').resolve();
      await advance(0);
      await advance(999);
      assert.deepEqual(threadDispatches(), ['101', '102'], 'next dispatch while the other channel still waits');
      assert.deepEqual(threadReplies(), ['answer 101']);
      assert.ok(f.gateway.recoveryPromise);

      answers.get('102').resolve();
      await advance(1);
      assert.equal(f.state.getMessage('102').state, 'replying');
      assert.deepEqual(threadDispatches(), ['101', '102'], 'third dispatch waits for the second reply');
      releaseSecondReply();
      await advance(0);
      await advance(999);
      assert.deepEqual(threadDispatches(), THREAD_MESSAGES, 'third dispatch within one second of the second reply');
      assert.deepEqual(threadReplies(), THREAD_MESSAGES.map(id => `answer ${id}`));
      assert.deepEqual(previousStates, ['replied', 'replied']);
      assert.ok(f.gateway.recoveryPromise);
    } finally {
      releaseAnswers();
      releaseSecondReply();
      held.resolve(f.channels.get(OTHER));
      await other?.done;
    }
    await advance(2 * MINUTE);
    await Promise.all([...f.gateway.inFlight]);
    assert.deepEqual(threadDispatches(), THREAD_MESSAGES, 'no duplicate dispatch at the fallback slot');
    assert.deepEqual(threadReplies(), THREAD_MESSAGES.map(id => `answer ${id}`));
  });

  test(`${route} keeps the third dispatch behind a second reply that outlasts the fallback`, { timeout: 8000 }, async t => {
    const { f, advance, releaseAnswers, threadDispatches, threadReplies, nextTryAt } =
      await startTimedDelivery(t, route, THREAD_MESSAGES, ['101']);
    const releaseSecondReply = holdSecondReply(f);
    try {
      releaseAnswers();
      await f.gateway.consumer.waitForNativeWork();
      await advance(1);
      assert.equal(f.state.getMessage('102').state, 'replying');
      assert.deepEqual(threadDispatches(), ['101', '102']);
      await advance(f.gateway.recoveryTimeoutMs + 1);
      await Promise.all([...f.gateway.inFlight]);
      const lookups = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
      const before = lookups();
      await advance(nextTryAt() - Date.now());
      assert.ok(lookups() > before, 'the fallback still checks the thread');
      assert.deepEqual(threadDispatches(), ['101', '102'], 'the fallback does not dispatch ahead of the held reply');
      releaseSecondReply();
      await advance(0);
      await advance(999);
      assert.deepEqual(threadDispatches(), THREAD_MESSAGES);
      assert.deepEqual(threadReplies(), THREAD_MESSAGES.map(id => `answer ${id}`));
    } finally { releaseSecondReply(); }
  });

  test(`${route} allows retirement and unbind after a never-dispatched message times out`, { timeout: 8000 }, async t => {
    const { f, releaseAnswers, threadDispatches } = await startTimedDelivery(t, route, ['101', '102'], ['101']);
    try {
      const message = f.state.getMessage('102');
      assert.equal(message.state, 'accepted');
      assert.equal(f.state.hasMessageDispatchClaim(message.id), false);
      const receipts = id => f.state.db.prepare('SELECT kind FROM receipts WHERE discord_id=?').all(id).map(row => row.kind);
      let retirement;
      try {
        retirement = f.state.reconcileAcceptedNotExecuted({ messageId: message.id, nativeId: message.nativeId,
          generation: message.generation, evidenceScope: 'Fixture confirms the session received only 101' }).message.state;
      } catch (error) { retirement = error.message; }
      releaseAnswers();
      await f.gateway.consumer.waitForNativeWork();
      let unbound;
      try { unbound = f.state.unbind(PARENT); }
      catch (error) { unbound = error.message; }
      assert.deepEqual({
        error: message.error,
        unavailable: receipts('102').includes('recovery-unavailable'),
        retirement,
        unbound,
        dispatched: threadDispatches()
      }, { error: null, unavailable: false, retirement: 'rejected', unbound: true, dispatched: ['101'] });
    } finally { releaseAnswers(); }
  });

  test(`${route} does not record a timeout when the woken thread lookup expires before dispatch`, { timeout: 8000 }, async t => {
    const { f, advance, releaseAnswers, threadDispatches } = await startTimedDelivery(t, route, ['101', '102'], ['101']);
    const timeoutReceipts = () => f.state.db.prepare('SELECT id FROM receipts WHERE discord_id=? AND kind=?')
      .all('102', 'recovery-unavailable');
    const before = { error: f.state.getMessage('102').error, receipts: timeoutReceipts() };
    const held = Promise.withResolvers();
    const fetch = f.gateway.client.channels.fetch;
    let lookupStarted = false;
    f.gateway.client.channels.fetch = id => {
      if (id !== THREAD) return fetch(id);
      lookupStarted = true;
      return held.promise;
    };
    try {
      releaseAnswers();
      await f.gateway.consumer.waitForNativeWork();
      await advance(1);
      assert.equal(lookupStarted, true);
      await advance(f.gateway.recoveryTimeoutMs + 1);
      await Promise.all([...f.gateway.inFlight]);
      const message = f.state.getMessage('102');
      assert.equal(message.state, 'accepted');
      assert.deepEqual({ error: message.error, receipts: timeoutReceipts() }, before);
      assert.equal(f.state.hasMessageDispatchClaim(message.id), false);
      assert.deepEqual(threadDispatches(), ['101']);
    } finally {
      f.gateway.client.channels.fetch = fetch;
      held.resolve(f.channels.get(THREAD));
    }
  });
}
