'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SurfaceState, MESSAGE_STATES } = require('../src/state');
const { deriveLiaisonFacts, rawReceiptFor } = require('../src/liaison');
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
