const test = require('node:test');
const assert = require('node:assert/strict');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { createRecoveryHandoff } = require('../src/discord/recovery-handoff');
const { createBindingWakeController } = require('../src/cli');
const { fixture } = require('./issue-thread-fixture');

const FIRST = '2001';
const NOTICE = '2002';
const PARENT_LOOKUP_BY_CATCH_UP = 2;

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

async function until(f, predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await settle(f);
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function receiptKinds(f, id) {
  return f.state.db.prepare('SELECT kind, detail FROM receipts WHERE discord_id=? OR json_extract(detail, \'$.discordId\')=? ORDER BY id')
    .all(id, id).map(row => ({ kind: row.kind, ...JSON.parse(row.detail || '{}') }));
}

function connectTimeout() {
  return Object.assign(new Error('Connect Timeout Error (attempted addresses: 162.159.137.232:443)'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
}

function serviceUnavailable() {
  return Object.assign(new Error('Service Unavailable'), { status: 503 });
}

// Holds the parent until it is reconciled, where a connect timeout is retried on its own.
function missingAccess() {
  return Object.assign(new Error('Missing Access'), { status: 403, code: 50001 });
}

// The live sequence: the operator creates a thread under the bound parent, Discord posts its thread-created notice in
// the parent, and the first message arrives while the catch-up's read of the parent fails.
async function createThreadWhileParentReadFails(t, failure, { retryDelayMs = 5 } = {}) {
  const f = fixture(t);
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1999');
  Object.assign(f.child, { ownerId: 'operator' });
  f.gateway.ready = true;
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.gateway.recoveryHandoff = createRecoveryHandoff({
    logger: line => f.gateway.logger(line), active: () => !f.gateway.stopping, initialDelayMs: retryDelayMs, maxDelayMs: retryDelayMs * 4
  });
  const first = f.message(FIRST);
  const notice = { ...f.message(NOTICE, f.parent), type: 18, content: 'thread name' };
  f.histories.set(f.child.id, [first]);
  f.histories.set(f.parent.id, [notice]);
  const fetch = f.client.channels.fetch;
  let parentLookups = 0;
  f.client.channels.fetch = async id => {
    if (id === f.parent.id && ++parentLookups === PARENT_LOOKUP_BY_CATCH_UP) throw failure();
    return fetch(id);
  };
  f.listeners.get('threadCreate')(f.child, true);
  f.gateway.boundMessage(notice);
  f.gateway.boundMessage(first);
  await settle(f);
  return { f, logs };
}

function assertHeldSequence(f) {
  assert.ok(receiptKinds(f, NOTICE).some(row => row.kind === 'intake-rejected' && row.reason === 'system-message'), 'notice refused');
  const enrolled = f.state.db.prepare("SELECT detail FROM receipts WHERE kind='thread-enrolled'").all().map(row => JSON.parse(row.detail));
  assert.deepEqual(enrolled.map(row => [row.threadId, row.state]), [[f.child.id, THREAD_STATES.PENDING]]);
  const first = receiptKinds(f, FIRST).map(row => row.kind);
  assert.ok(first.includes('accepted') && first.includes('intake-held-not-ready'), `first message held: ${first}`);
}

function wake(f) {
  const controller = createBindingWakeController({
    getGateway: () => f.gateway, isReady: () => f.gateway.ready, isTransportReady: () => true, isStopping: () => f.gateway.stopping
  });
  controller.request();
  return controller.wait();
}

function delivered(f) {
  const stored = f.state.getMessage(FIRST);
  return f.state.getThreadEnrollment(f.child.id)?.state === THREAD_STATES.READY && stored?.state === MESSAGE_STATES.REPLIED;
}

function assertDeliveredInThread(f) {
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.READY);
  assert.equal(f.state.getMessage(FIRST).deliveryChannelId, f.child.id);
  assert.deepEqual(f.dispatched.map(message => message.id), [FIRST]);
  assert.ok(f.sends.some(send => send.channelId === f.child.id && send.content === 'thread answer'));
}

test('an automatic enrollment held by a parent read that failed turns ready and delivers its first message once the parent recovers', async t => {
  const { f } = await createThreadWhileParentReadFails(t, serviceUnavailable);
  assertHeldSequence(f);
  await until(f, () => delivered(f), 'the held first message to be delivered');
  assertDeliveredInThread(f);
});

test('a pending automatic enrollment whose parent stays unavailable is retried and logged by thread id', async t => {
  const { f, logs } = await createThreadWhileParentReadFails(t, missingAccess);
  assertHeldSequence(f);
  assert.equal(f.state.getBinding(f.parent.id).readiness, READINESS.UNAVAILABLE);
  const named = line => line.includes(`thread enrollment ${f.child.id}`) && line.includes(`parent ${f.parent.id} is unavailable`);
  await until(f, () => logs.some(named), 'a log line naming the pending thread and its parent');
  assert.match(logs.find(named), /Missing Access/);
  const recoveries = () => f.state.db.prepare("SELECT COUNT(*) AS count FROM receipts WHERE kind='binding-readiness'").get().count;
  const before = recoveries();
  const retried = f.fetched.filter(id => id === f.child.id).length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.PENDING);
  assert.equal(logs.filter(named).length, 1, 'a thread that stays pending is logged once an interval, not on every retry');
  assert.equal(recoveries(), before, 'a retry does not write the held parent again');
  assert.equal(f.fetched.filter(id => id === f.child.id).length, retried, 'the parent gate stops each retry before any thread read');
  f.state.reconcileIntake(f.parent.id);
  await until(f, () => delivered(f), 'the held first message after the parent recovered');
  assertDeliveredInThread(f);
  await until(f, () => logs.some(line => line.includes(`thread enrollment ${f.child.id} recovered`)), 'the hand-off to log the recovery');
});

test('a wake requested by thread recovery recovers a pending automatic enrollment in a running Gateway', async t => {
  // The thread's own retry waits a minute here, so only the wake can deliver the message.
  const { f } = await createThreadWhileParentReadFails(t, connectTimeout, { retryDelayMs: 60_000 });
  assertHeldSequence(f);
  // The operator reconciles the held parent, which records pending and wakes nothing, then recovers the thread.
  f.state.reconcileIntake(f.parent.id);
  assert.equal(f.state.reconcileIntake(f.child.id).state, THREAD_STATES.PENDING);
  await wake(f);
  await settle(f);
  assert.ok(delivered(f), 'the wake delivered the held first message');
  assertDeliveredInThread(f);
});

test('a retry whose delivery pass failed after the thread turned ready delivers the held message on its next run', async t => {
  const { f, logs } = await createThreadWhileParentReadFails(t, missingAccess);
  // The catch-up's own hand-off ends once its rerun reports no error, as it did live, so only the thread retry is left.
  await until(f, () => logs.some(line => line.includes(`live intake ${f.child.id} recovered`)), 'the catch-up hand-off to end');
  await until(f, () => logs.some(line => line.includes(`thread enrollment ${f.child.id} failed`)), 'the thread retry');
  const reconcile = f.gateway.reconcilePending;
  let failures = 0;
  f.gateway.reconcilePending = function (...args) {
    const ready = f.state.getThreadEnrollment(f.child.id)?.state === THREAD_STATES.READY;
    if (ready && failures === 0) {
      failures += 1;
      return Promise.reject(new Error('database is locked'));
    }
    return reconcile.apply(this, args);
  };
  f.state.reconcileIntake(f.parent.id);
  await until(f, () => delivered(f), 'the held first message after the failed delivery pass');
  assert.equal(failures, 1);
  assertDeliveredInThread(f);
});

test('a pending thread retry ends once the thread is retired', async t => {
  const { f, logs } = await createThreadWhileParentReadFails(t, connectTimeout);
  const key = `thread enrollment ${f.child.id}`;
  await until(f, () => logs.some(line => line.includes(`${key} failed`)), 'the first logged retry');
  f.gateway.retireDeletedThread(f.child.id);
  await until(f, () => logs.some(line => line.includes(`${key} ended without recovering`)), 'the retry to end for a retired thread');
  assert.equal(f.state.getThreadEnrollment(f.child.id).active, false);
});
