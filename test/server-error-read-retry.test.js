'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { threadDeadlineStatus } = require('../src/cli/thread-deadline-status');
const { isRetryableFetchBoundary, recoveryFetch, retryPendingBoundaryDetail } = require('../src/discord/recovery-fetch');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const MINUTE = 60_000;
const CADENCE = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60];

const caught = fields => recoveryFetch(async () => { throw Object.assign(new Error('fetch failed'), fields); })
  .then(() => assert.fail('the read must fail'), error => error);
const pendingDetail = detail => retryPendingBoundaryDetail('thread retry', { state: 'unavailable', detail });

test('a read failing with any status from 500 to 599 is stored with that status and read back as passing', async () => {
  for (const status of [500, 501, 502, 504, 520, 599]) {
    const error = await caught({ status });
    assert.equal(error.message, `Discord HTTP ${status} during recovery: fetch failed`);
    assert.equal(error.cause.status, status);
    assert.equal(isRetryableFetchBoundary('unavailable', error.message), true, String(status));
    assert.equal(pendingDetail(error.message), `Discord recovery retry pending: thread retry after HTTP ${status}`);
  }
  const thrown = await recoveryFetch(() => Promise.reject({ status: 502 })).catch(error => error);
  assert.equal(thrown.message, 'Discord HTTP 502 during recovery: Server Error');
});

test('a 503, and a row stored with the 503 wording, keep their text and their retry', async () => {
  assert.equal((await caught({ status: 503 })).message, 'Discord HTTP 503 during recovery: fetch failed');
  const thrown = await recoveryFetch(() => Promise.reject({ status: 503 })).catch(error => error);
  assert.equal(thrown.message, 'Discord HTTP 503 during recovery: Service Unavailable');
  const stored = 'Discord HTTP 503 during recovery: Service Unavailable';
  assert.equal(isRetryableFetchBoundary('unavailable', stored), true);
  assert.equal(pendingDetail(stored), 'Discord recovery retry pending: thread retry after HTTP 503');
});

test('any other status, and a server error that carries recovery control metadata, stay as thrown', async () => {
  for (const status of [400, 403, 404, 429, 499, 600, '500', 500.5]) {
    const original = Object.assign(new Error('fetch failed'), { status });
    assert.equal(await recoveryFetch(async () => { throw original; }).catch(error => error), original, String(status));
  }
  const control = Object.assign(new Error('Discord recovery stopped'), { status: 500, recoveryKind: 'stopped' });
  assert.equal(await recoveryFetch(async () => { throw control; }).catch(error => error), control);
  assert.equal(isRetryableFetchBoundary('unavailable', 'Discord HTTP 429 during recovery: x'), false);
  assert.equal(isRetryableFetchBoundary('gap', 'Discord HTTP 500 during recovery: x'), false);
});

function setup(t, options) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let retries = [];
  const f = fixture(t, { ...options, onThreadDeadlineRetries: rows => { retries = rows; } });
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.enableDelivery();
  return Object.assign(f, {
    logs,
    rows: () => retries,
    retries: () => retries.map(row => [row.attempts, row.nextTryAt]),
    lookups: () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length,
    dispatchedIds: () => f.dispatched.map(message => message.id)
  });
}

function accept(f, id) {
  const message = { ...f.message(id, THREAD), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(PARENT) }).accepted, true);
  f.history.get(THREAD).push(message);
}

async function advance(t, f, elapsed) {
  t.mock.timers.tick(elapsed);
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

const LOOKUPS = {
  notice: f => assert.rejects(f.gateway.sendTransportReceipt(f.state.getMessage('101'), { content: 'notice' }), { outcome: 'not_sent' }),
  reply: f => f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [THREAD] })
};

for (const status of [500, 502]) {
  for (const [route, lookup] of Object.entries(LOOKUPS)) {
    test(`a ${status} on the thread lookup for a ${route} is retried, and a later message is delivered once`, async t => {
      const f = setup(t);
      await f.gateway.start(f.secret);
      accept(f, '101');
      f.fail({ id: THREAD, kind: 'channel', status });
      await lookup(f);
      assert.equal(f.boundary(THREAD).state, 'unavailable');
      assert.deepEqual(f.retries(), [[0, new Date(Date.now() + MINUTE).toISOString()]]);
      assert.equal(f.boundary(THREAD).detail, `Discord HTTP ${status} during recovery: fetch failed`);
      f.fail(null);
      const later = f.message('102', THREAD);
      f.history.get(THREAD).push(later);
      f.gateway.boundMessage(later);
      const lookups = f.lookups();
      await advance(t, f, MINUTE - 1);
      assert.deepEqual([f.lookups(), f.dispatchedIds()], [lookups, []]);
      await advance(t, f, 1);
      assert.equal(f.boundary(THREAD).state, 'ready');
      assert.deepEqual(f.dispatchedIds(), ['101', '102']);
      await advance(t, f, 2 * 60 * MINUTE);
      assert.deepEqual(f.dispatchedIds(), ['101', '102']);
      assert.deepEqual(f.retries(), []);
    });
  }

  for (const id of [PARENT, THREAD]) {
    test(`a ${status} stored for channel ${id} is read again after the store reopens`, async t => {
      const f = fixture(t);
      f.fail({ id, kind: 'channel', status });
      await f.recover();
      assert.deepEqual([f.boundary(id).state, f.boundary(id).detail], ['unavailable', `Discord HTTP ${status} during recovery: fetch failed`]);
      await f.reopen();
      f.fail(null);
      f.calls.length = 0;
      await f.recover();
      assert.equal(f.boundary(id).state, 'ready');
      assert.ok(f.calls.some(call => call.kind === 'channel' && call.id === id));
    });
  }

  test(`a ${status} on a thread that is not adopted yet leaves it pending, as a 503 does`, async t => {
    const f = fixture(t, { adoptThread: false });
    f.fail({ id: THREAD, kind: 'channel', status });
    await f.recover();
    assert.equal(f.boundary(THREAD).state, 'pending');
    assert.equal(f.boundary(THREAD).detail, `Discord HTTP ${status} during recovery: fetch failed`);
  });
}

test('a 500 that never ends stops after the ten tries a 503 gets, then gives recovery advice', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  f.fail({ id: THREAD, kind: 'channel', status: 500 });
  await LOOKUPS.reply(f);
  const lookups = f.lookups();
  for (const [index, delay] of CADENCE.entries()) {
    assert.deepEqual(f.retries(), [[index, new Date(Date.now() + delay * MINUTE).toISOString()]]);
    await advance(t, f, delay * MINUTE);
    assert.equal(f.lookups(), lookups + index + 1);
  }
  await advance(t, f, 6 * 60 * MINUTE);
  assert.equal(f.lookups(), lookups + 10);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(f.dispatchedIds(), []);
  const status = threadDeadlineStatus({ state: 'running', threadDeadlineRetries: f.rows() }, f.state.getReadiness(), f.state.listBindings());
  assert.deepEqual(status.map(row => [row.attempts, row.retriesExhausted]), [[10, true]]);
  assert.ok(f.logs.some(line => line.includes('Automatic retries ended')));
});

for (const [name, fields, state] of [
  ['a 429', { status: 429, rawError: { retry_after: 1 } }, 'ready'],
  ['a 403', { status: 403 }, 'unavailable'],
  ['a missing permission', { status: 403, code: 50013 }, 'unavailable'],
  ['a 404', { status: 404 }, 'unavailable']
]) {
  test(`${name} on the thread lookup leaves the thread ${state} with no delivery retry, as on main`, async t => {
    const f = setup(t);
    await f.gateway.start(f.secret);
    accept(f, '101');
    f.fail({ id: THREAD, kind: 'channel', error: Object.assign(new Error('fetch failed'), fields) });
    await assert.rejects(f.gateway.threadDeliveryMessage({ id: '101' }), { outcome: 'not_sent', message: 'fetch failed' });
    assert.equal(f.boundary(THREAD).state, state);
    assert.deepEqual(f.retries(), []);
  });
}
