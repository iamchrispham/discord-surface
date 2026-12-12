'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SurfaceState, MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { deriveLiaisonFacts, rawReceiptFor } = require('../src/liaison');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');

function accept(f, id) {
  const result = f.state.acceptDiscordMessage({
    id, channelId: f.child.id, guildId: 'guild', authorId: 'operator', content: 'thread question'
  });
  assert.equal(result.accepted, true);
  return result.message;
}

async function replay(f, message) {
  f.gateway.boundMessage(message);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForReceipts();
}

const receipt = (f, id = '101') => f.state.getTransportReceipt(id);
const savedReactions = f => f.reactions.filter(reaction => reaction.reaction === '📥');
const deadline = () => Object.assign(new Error('target lookup timed out'), { recoveryKind: 'deadline' });

test('a target read timeout retries on the next Gateway duplicate after the native reply', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const read = f.child.messages.fetch;
  let failedReads = 0;
  f.child.messages.fetch = async id => {
    if (id === '101' && failedReads++ === 0) throw deadline();
    return read(id);
  };
  const message = f.message('101');
  await replay(f, message);
  await f.gateway.consumer.waitForNativeWork();
  const first = receipt(f);
  assert.equal(first.outcome.outcome, 'not_sent');
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);
  assert.equal(savedReactions(f).length, 0);

  // Reopening the database after a settled failure still permits the one receipt-only retry.
  const reopened = new SurfaceState(f.state.dbPath);
  t.after(() => reopened.close());
  reopened.recoverAfterRestart();
  await replay(f, message);
  const retried = reopened.getTransportReceipt('101');
  assert.equal(retried.outcome.outcome, 'sent');
  assert.equal(retried.attempt.nonce, first.attempt.nonce);
  await replay(f, message);
  assert.equal(savedReactions(f).length, 1);
  assert.equal(f.dispatched.length, 1);
});

test('a permission refusal stays closed across duplicate Gateway events', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const message = f.message('101');
  let reads = 0;
  f.child.messages.fetch = async () => {
    reads += 1;
    throw Object.assign(new Error('target read refused'), { status: 403, code: 50001 });
  };
  await f.gateway.consumer.issueTransportReceipt(message);
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  await replay(f, message);
  await replay(f, message);
  assert.equal(reads, 1);
  assert.equal(savedReactions(f).length, 0);
});

test('a rate-limited stored channel lookup leaves the enrolled route ready for a healthy replay', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const stored = accept(f, '101');
  let reads = 0;
  f.client.channels.fetch = async () => {
    if (++reads === 1) throw Object.assign(new Error('channel lookup rate limited'), { status: 429, retryAfterMs: 0 });
    return f.child;
  };
  await f.gateway.consumer.issueTransportReceipt(stored);
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.READY);
  const raw = rawReceiptFor(f.state, '101');
  assert.equal(raw.transport.outcome.outcome, 'not_sent');
  assert.equal(raw.transport.outcome.retryable, true);
  const fact = deriveLiaisonFacts(raw).facts.find(item => item.id === 'receipt-outcome');
  assert.match(fact.text, /not sent because the target lookup was rate limited/);
  await replay(f, f.message('101'));
  assert.equal(reads, 2);
  assert.equal(savedReactions(f).length, 1);
  assert.equal(receipt(f).outcome.outcome, 'sent');
});

test('one thread lookup establishes a wait for twenty simultaneous receipts and their replays', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const messages = Array.from({ length: 20 }, (_, i) => accept(f, String(101 + i)));
  let reads = 0;
  let limited = true;
  f.client.channels.fetch = async () => {
    reads += 1;
    if (limited) throw Object.assign(new Error('channel lookup rate limited'), { status: 429, retryAfterMs: 60_000 });
    return f.child;
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await Promise.all(messages.map(message => f.gateway.consumer.issueTransportReceipt(message)));
  await Promise.all(messages.map(message => f.gateway.consumer.issueTransportReceipt(message, { retryOnly: true })));
  assert.equal(reads, 1);
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  assert.equal(receipt(f, '120').outcome.retryable, true);

  await f.gateway.stop();
  const reopened = new SurfaceState(f.state.dbPath);
  t.after(() => reopened.close());
  const replacement = new DiscordGateway({ state: reopened, client: f.client, providers: {} });
  t.after(() => replacement.stop());
  limited = false;
  t.mock.timers.tick(59_999);
  await replacement.consumer.issueTransportReceipt(messages[0], { retryOnly: true });
  assert.equal(reads, 1);
  assert.notEqual(reopened.getTransportReceipt('101').attempt.retry, true);
  t.mock.timers.tick(1);
  await replacement.consumer.issueTransportReceipt(messages[0], { retryOnly: true });
  await replacement.consumer.issueTransportReceipt(messages[0], { retryOnly: true });
  assert.equal(reads, 2);
  assert.equal(reopened.getTransportReceipt('101').outcome.outcome, 'sent');
  assert.equal(savedReactions(f).length, 1);
});

test('a receipt write retry-after limits its own thread without replaying that write', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const sibling = f.makeChannel('3000', f.child.type);
  f.state.enrollThread({ threadId: sibling.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '0' }, f.state.getBinding(f.parent.id));
  f.state.setThreadBaseline(sibling.id, null, f.state.getBinding(f.parent.id));
  f.state.markThreadBoundary(sibling.id, THREAD_STATES.READY, 'fixture adoption', null, null, f.state.getBinding(f.parent.id));
  accept(f, '101');
  accept(f, '102');
  assert.equal(f.state.acceptDiscordMessage({
    id: '103', channelId: sibling.id, guildId: 'guild', authorId: 'operator', content: 'sibling question'
  }).accepted, true);
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  const writes = [];
  t.mock.method(globalThis, 'fetch', async url => {
    writes.push(new URL(url).pathname.split('/')[4]);
    return writes.length === 1
      ? new Response(null, { status: 429, headers: { 'retry-after': '2.125' } })
      : new Response(null, { status: 204 });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await f.gateway.consumer.issueTransportReceipt(f.message('101'));
  await f.gateway.consumer.issueTransportReceipt(f.message('103', sibling));
  t.mock.timers.tick(2_124);
  await f.gateway.consumer.issueTransportReceipt(f.message('102'));
  assert.deepEqual(writes, [f.child.id, sibling.id]);
  t.mock.timers.tick(1);
  await f.gateway.consumer.issueTransportReceipt(f.message('101'), { retryOnly: true });
  await f.gateway.consumer.issueTransportReceipt(f.message('102'), { retryOnly: true });
  assert.deepEqual(writes, [f.child.id, sibling.id, f.child.id]);
  assert.equal(receipt(f).outcome.outcome, 'rate_limited');
  assert.equal(receipt(f, '102').outcome.outcome, 'sent');
});

test('a queued replay retains its retry when a wrapped SDK error sets a longer wait', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const first = f.message('101');
  const second = accept(f, '102');
  const reads = [];
  const throttle = Promise.withResolvers();
  const readStarted = Promise.withResolvers();
  f.client.channels.fetch = async (_id, options) => {
    reads.push(Boolean(options?.force));
    if (reads.length === 1) {
      readStarted.resolve();
      return throttle.promise;
    }
    return f.child;
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fetchMessage = f.child.messages.fetch;
  f.child.messages.fetch = async () => { throw Object.assign(new Error('message target absent'), { status: 404 }); };
  await f.gateway.consumer.issueTransportReceipt(first);
  f.child.messages.fetch = fetchMessage;
  assert.equal(receipt(f).outcome.retryable, true);
  const other = f.gateway.consumer.issueTransportReceipt(second);
  await readStarted.promise;
  const replay = f.gateway.consumer.issueTransportReceipt(first, { retryOnly: true });
  throttle.reject({ outcome: 'rate_limited', cause: { name: 'RateLimitError', retryAfter: 2500, timeToReset: 1000 } });
  await Promise.all([other, replay]);
  assert.deepEqual(reads, [false]);
  assert.notEqual(receipt(f).attempt.retry, true);
  t.mock.timers.tick(2_499);
  await f.gateway.consumer.issueTransportReceipt(first, { retryOnly: true });
  assert.deepEqual(reads, [false]);
  t.mock.timers.tick(1);
  await f.gateway.consumer.issueTransportReceipt(first, { retryOnly: true });
  assert.deepEqual(reads, [false, true]);
  assert.equal(receipt(f).outcome.outcome, 'sent');
});

for (const [status, lookupFailure] of [[404, 'not_found'], [429, 'rate_limited']]) {
  test(`fallback receipt target fetch preserves ${lookupFailure}`, { timeout: 15_000 }, async t => {
    const f = fixture(t); f.ready();
    accept(f, '101');
    const consumer = createSurfaceConsumer({ state: f.state });
    f.child.messages.fetch = async () => { throw Object.assign(new Error('target fetch failed'), { status }); };
    await consumer.issueTransportReceipt(f.message('101'));
    assert.equal(receipt(f).outcome.lookupFailure, lookupFailure);
    assert.equal(receipt(f).outcome.outcome, 'not_sent');
    assert.equal(savedReactions(f).length, 0);
  });
}

test('a rate-limited receipt retry leaves the thread ready for the next operator message', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const stored = accept(f, '101');
  const enrollment = f.state.getThreadEnrollment(f.child.id);
  const reads = [];
  let resolveFirstRead;
  const firstRead = new Promise(resolve => { resolveFirstRead = resolve; });
  f.client.channels.fetch = async (id, options) => {
    reads.push({ id, force: options?.force === true });
    if (reads.length === 1) return firstRead;
    throw Object.assign(new Error('channel lookup rate limited'), { status: 429 });
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const attempt = f.gateway.consumer.issueTransportReceipt(stored);
    await Promise.resolve();
    t.mock.timers.tick(f.gateway.recoveryTimeoutMs);
    await attempt;
  } finally {
    resolveFirstRead(f.child);
    t.mock.timers.reset();
  }
  assert.equal(receipt(f).outcome.retryable, true);
  assert.deepEqual(f.state.getThreadEnrollment(f.child.id), enrollment);
  await f.gateway.consumer.processAccepted(f.message('101'));
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);

  await replay(f, f.message('101'));
  assert.deepEqual(reads, [{ id: f.child.id, force: false }, { id: f.child.id, force: true }]);
  assert.equal(receipt(f).attempt.retry, true);
  const raw = rawReceiptFor(f.state, '101');
  assert.equal(raw.transport.outcome.outcome, 'not_sent');
  assert.notEqual(raw.transport.outcome.retryable, true);
  const fact = deriveLiaisonFacts(raw).facts.find(item => item.id === 'receipt-outcome');
  assert.match(fact.text, /not sent because the target lookup was rate limited/);

  const afterRetry = f.state.getThreadEnrollment(f.child.id);
  await replay(f, f.message('102'));
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual({ state: afterRetry.state, nextAccepted: Boolean(f.state.getMessage('102')) },
    { state: THREAD_STATES.READY, nextAccepted: true });
  assert.equal(afterRetry.active, enrollment.active);
  assert.equal(afterRetry.detail, enrollment.detail);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
});

test('a directly bound thread is refreshed before retrying its receipt', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const binding = f.state.getBinding(f.parent.id);
  f.state.bind({ ...binding, channelId: f.child.id, nativeId: SUCCESSOR }, { intakeCutoff: '0' });
  f.state.setBindingReadiness(f.child.id, 'ready', 'direct thread binding', f.state.getBinding(f.child.id));
  const stored = accept(f, '101');
  assert.equal(stored.channelId, f.child.id);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  const message = f.message('101');
  const read = f.child.messages.fetch;
  f.child.messages.fetch = async () => { throw deadline(); };
  await f.gateway.consumer.issueTransportReceipt(message);
  assert.equal(receipt(f).outcome.retryable, true);
  f.child.messages.fetch = read;
  f.gateway.ready = true;

  const reads = [];
  f.client.channels.fetch = async (id, options) => {
    reads.push({ id, force: options?.force === true });
    return options?.force ? { ...f.child, archived: true } : f.child;
  };
  await replay(f, message);
  assert.equal(receipt(f).attempt.retry, true);
  assert.deepEqual({ reads, writes: [...f.sends, ...savedReactions(f)] },
    { reads: [{ id: f.child.id, force: true }], writes: [] });
  const raw = rawReceiptFor(f.state, '101');
  assert.equal(raw.transport.outcome.outcome, 'not_sent');
  const fact = deriveLiaisonFacts(raw).facts.find(item => item.id === 'receipt-outcome');
  assert.match(fact.text, /not sent because the thread was archived/);
});

for (const readiness of [THREAD_STATES.READY, THREAD_STATES.PENDING]) {
  test(`a receipt retry never writes into an archived thread at ${readiness} readiness`, { timeout: 15_000 }, async t => {
    const f = fixture(t); f.ready();
    accept(f, '101');
    const message = f.message('101');
    const read = f.child.messages.fetch;
    f.child.messages.fetch = async () => { throw deadline(); };
    await f.gateway.consumer.issueTransportReceipt(message);
    assert.equal(receipt(f).outcome.retryable, true);
    f.child.messages.fetch = read;
    f.state.markThreadBoundary(f.child.id, readiness, 'thread readiness', null, null, f.state.getBinding(f.parent.id));
    const archived = { ...f.child, archived: true, locked: readiness === THREAD_STATES.PENDING };
    f.client.channels.fetch = async (id, options) => options?.force ? archived : f.child;

    await replay(f, message);
    assert.equal(receipt(f).attempt.retry, true);
    assert.deepEqual([...f.sends, ...savedReactions(f)], []);
    const raw = rawReceiptFor(f.state, '101');
    assert.equal(raw.transport.outcome.outcome, 'not_sent');
    assert.notEqual(raw.transport.outcome.retryable, true);
    assert.equal(f.state.getThreadEnrollment(f.child.id).state, readiness);
    const fact = deriveLiaisonFacts(raw).facts.find(item => item.id === 'receipt-outcome');
    assert.match(fact.text, /not sent because the thread was archived/);

    f.client.channels.fetch = async () => f.child;
    await replay(f, message);
    assert.deepEqual([...f.sends, ...savedReactions(f)], []);
  });
}

test('a retry rechecks the thread after fetching the reaction target', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const message = f.message('101');
  const read = f.child.messages.fetch;
  f.child.messages.fetch = async () => { throw deadline(); };
  await f.gateway.consumer.issueTransportReceipt(message);
  f.child.messages.fetch = async id => {
    f.child.archived = true;
    return read(id);
  };

  await replay(f, message);
  assert.equal(receipt(f).attempt.retry, true);
  assert.deepEqual(savedReactions(f), []);
  const fact = deriveLiaisonFacts(rawReceiptFor(f.state, '101')).facts.find(item => item.id === 'receipt-outcome');
  assert.match(fact.text, /not sent because the thread was archived/);
});

test('the retry stays closed after another pre-request failure', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const message = f.message('101');
  let reads = 0;
  f.child.messages.fetch = async () => { reads += 1; throw deadline(); };
  await f.gateway.consumer.issueTransportReceipt(message);
  f.gateway.ready = false;
  await replay(f, message);
  assert.equal(reads, 2);
  await replay(f, message);
  assert.equal(reads, 2);
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  assert.notEqual(receipt(f).outcome.retryable, true);
});

test('a write that might have reached Discord cannot reopen even if it reports not sent', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const message = f.message('101');
  let writes = 0;
  message.react = async () => {
    writes += 1;
    throw Object.assign(new Error('write outcome lacks pre-request proof'), { outcome: 'not_sent' });
  };
  await f.gateway.consumer.issueTransportReceipt(message);
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  await replay(f, message);
  assert.equal(writes, 1);
});

test('a duplicate with an old not-sent record or no attempt cannot open a retry', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  accept(f, '102');
  assert.equal(f.state.beginTransportReceipt('101').started, true);
  f.state.recordTransportReceiptOutcome('101', 'not_sent');
  await replay(f, f.message('101'));
  await replay(f, f.message('102'));
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  assert.equal(receipt(f, '102'), null);
  assert.equal(savedReactions(f).length, 0);
});

test('a pending retry hides the earlier outcome from other connections and restart closes it as unknown', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  accept(f, '101');
  const message = f.message('101');
  f.child.messages.fetch = async () => { throw deadline(); };
  await f.gateway.consumer.issueTransportReceipt(message);

  // Leave the committed attempt without an outcome, as a process interruption would.
  const other = new SurfaceState(f.state.dbPath);
  t.after(() => other.close());
  assert.equal(other.beginTransportReceipt('101', { retryOnly: true }).started, true);
  assert.equal(receipt(f).outcome, null);
  await replay(f, message);
  assert.equal(receipt(f).outcome, null);
  other.recoverAfterRestart();
  await replay(f, message);
  assert.equal(receipt(f).outcome.outcome, 'unknown');
  assert.equal(savedReactions(f).length, 0);
});

test('a duplicate cannot retry an unsent receipt under a successor binding', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.ready();
  const message = f.message('101');
  const read = f.child.messages.fetch;
  let failed = false;
  f.child.messages.fetch = async id => {
    if (id === '101' && !failed) { failed = true; throw deadline(); }
    return read(id);
  };
  await replay(f, message);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);
  f.child.messages.fetch = read;
  f.state.rebind({ ...f.state.getBinding(f.parent.id), nativeId: SUCCESSOR }, { intakeCutoff: '101' });
  const result = await f.gateway.consumer.issueTransportReceipt(message);
  assert.equal(result.started, false);
  await replay(f, message);
  assert.equal(receipt(f).outcome.outcome, 'not_sent');
  assert.equal(savedReactions(f).length, 0);
});

for (const [label, failure, reason, readChannel] of [
  ['not found', Object.assign(new Error('lookup failed'), { status: 404 }), /target was not found/, false],
  ['rate limited', { name: 'RateLimitError', message: 'lookup failed' }, /target lookup was rate limited/, true]
]) {
  test(`the status text keeps a ${label} read with a not-sent outcome`, { timeout: 15_000 }, async t => {
    const f = fixture(t); f.ready();
    const stored = accept(f, '101');
    const reject = async () => { throw failure; };
    if (readChannel) f.client.channels.fetch = reject;
    else f.child.messages.fetch = reject;
    await f.gateway.consumer.issueTransportReceipt(readChannel ? stored : f.message('101'));
    const raw = rawReceiptFor(f.state, '101');
    assert.equal(raw.transport.outcome.outcome, 'not_sent');
    const fact = deriveLiaisonFacts(raw).facts.find(item => item.id === 'receipt-outcome');
    assert.match(fact.text, /not sent/);
    assert.match(fact.text, reason);
  });
}
