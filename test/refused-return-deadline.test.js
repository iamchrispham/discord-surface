'use strict';

const assert = require('node:assert/strict');
const { dirname } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { isReturningRefusal } = require('../dist/state/thread-enrollment/refusals');
const { main } = require('../src/cli');
const { fixture } = require('./helpers/intake-recovery-fixture');

const THREAD = '2000';
const MINUTE = 60_000;
const DEADLINE = 30_000;
const options = { timeout: 10_000 };
const denied = () => Object.assign(new Error('Missing Access'), { status: 403, code: 50001 });
const limited = () => Object.assign(new Error('Rate limited'), { status: 429, rawError: { retry_after: 30 } });
const serverError = () => Object.assign(new Error('Internal Server Error'), { status: 500 });

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

async function advance(t, f, elapsed) {
  t.mock.timers.tick(elapsed);
  await settle(f);
}

async function begin(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t, { refusalTick: () => Date.now() });
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.enableDelivery();
  f.fail({ kind: 'history', id: THREAD, error: denied() });
  await f.gateway.start(f.secret);
  await advance(t, f, 0);
  f.fail(null);
  return { f, logs };
}

function record(f) {
  const row = f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(`thread-access-refused:${THREAD}`);
  return row ? JSON.parse(row.value) : null;
}

function post(f, id, { live = false, history = true } = {}) {
  const message = f.message(id, THREAD);
  if (history) f.history.get(THREAD).push(message);
  if (live) f.gateway.boundMessage(message);
}

async function postWithCachedDenial(f, id) {
  const message = f.message(id, THREAD);
  message.channel = { ...message.channel, permissionsFor: () => ({ has: () => false }) };
  f.gateway.boundMessage(message);
  await settle(f);
}

function pauseIntake(t, f, target) {
  const original = f.gateway.consumer.intakeMessage;
  const entered = Promise.withResolvers();
  const hook = t.mock.method(f.gateway.consumer, 'intakeMessage', async function (...args) {
    const [message, , coverage, , , signal] = args;
    if (message.id !== target || !coverage) return original.apply(this, args);
    entered.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return original.apply(this, args);
  });
  return { entered: entered.promise, restore: () => hook.mock.restore() };
}

async function expireReturn(t, f, id = '101') {
  const hold = pauseIntake(t, f, id);
  t.mock.timers.tick(record(f).nextTryAt - Date.now());
  await Promise.race([hold.entered, settle(f).then(() => assert.fail(
    `Return did not reach intake ${id}: ${JSON.stringify({ boundary: f.boundary(THREAD), record: record(f) })}`
  ))]);
  assert.equal(f.boundary(THREAD).state, 'pending');
  await advance(t, f, DEADLINE);
  hold.restore();
}

async function status(t, f, all) {
  let output = '';
  const previous = process.argv;
  const stdout = t.mock.method(process.stdout, 'write', chunk => { output += chunk; return true; });
  try {
    process.argv = [previous[0], previous[1], 'status', '--state-dir', dirname(f.secret), ...(all ? ['--all'] : [])];
    await main();
  } finally {
    process.argv = previous;
    stdout.mock.restore();
  }
  return JSON.parse(output).readiness.refusedThreads?.find(row => row.threadId === THREAD);
}

test('a timed out return dispatches kept, history and pending live messages in order', options, async t => {
  const { f, logs } = await begin(t);
  f.channels.get(THREAD).locked = true;
  post(f, '101', { live: true, history: false });
  await settle(f);
  f.channels.get(THREAD).locked = false;
  post(f, '102');
  post(f, '103');
  const startedAt = record(f).nextTryAt;
  await expireReturn(t, f, '103');
  const expiredAt = Date.now();
  assert.equal(expiredAt - startedAt, DEADLINE);
  post(f, '104', { live: true, history: false });
  await settle(f);
  assert.deepEqual(f.dispatched, []);

  const due = record(f).nextTryAt;
  await advance(t, f, due - Date.now() - 1);
  assert.equal(f.boundary(THREAD).state, 'pending');
  await advance(t, f, 1);
  assert.equal(Date.now() - startedAt, 2 * MINUTE);
  assert.equal(Date.now() - expiredAt, 90_000);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102', '103', '104']);
  assert.equal(record(f), null);
  assert.deepEqual(logs.filter(line => line.includes('return deadline')), [
    `Refused thread 2000 return deadline (1/10). Next try at ${new Date(due).toISOString()}.`
  ]);
  await advance(t, f, 24 * 60 * MINUTE);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102', '103', '104']);
});

test('a pending thread at its kept-message limit retains live intake after a return deadline', { timeout: 120_000 }, async t => {
  const { f } = await begin(t);
  post(f, '101');
  const entered = Promise.withResolvers();
  const hold = t.mock.method(f.gateway.consumer, 'intakeMessage', async (_message, _ready, _coverage, _binding, _townHall, signal) => {
    entered.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  });
  t.mock.timers.tick(record(f).nextTryAt - Date.now());
  await Promise.race([entered.promise, settle(f).then(() => assert.fail('Return did not reach history intake'))]);
  await advance(t, f, DEADLINE);
  hold.mock.restore();
  const retry = record(f);
  assert.equal(retry.returnDeadlineAttempts, 1);
  assert.ok(retry.nextTryAt > Date.now());
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(isReturningRefusal(f.state, THREAD), false);

  const keptCount = () => f.state.db.prepare('SELECT COUNT(*) AS count FROM meta WHERE key GLOB ?')
    .get(`thread-refusal-message:${THREAD}:*`).count;
  assert.equal(keptCount(), 0);
  post(f, '103', { live: true, history: false });
  await settle(f);
  assert.equal(keptCount(), 1, 'the pending refusal retains the first live message');

  for (let id = 102; id <= 1101; id++) {
    if (id !== 103) post(f, String(id), { live: true, history: false });
  }
  await settle(f);
  assert.equal(keptCount(), 1000);
  post(f, '1102', { live: true, history: false });
  await settle(f);
  assert.equal(keptCount(), 1001, 'the pending thread keeps live messages past the idle limit');
  assert.deepEqual(f.dispatched, []);

  await advance(t, f, retry.nextTryAt - Date.now());
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), Array.from({ length: 1002 }, (_, i) => String(101 + i)));
  assert.equal(f.cursor(THREAD), '1102');
  assert.equal(keptCount(), 0);
  assert.equal(record(f), null);
});

test('live messages stay held during the first return and are delivered once in order', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const intake = f.gateway.consumer.intakeMessage;
  const hold = t.mock.method(f.gateway.consumer, 'intakeMessage', async function (...args) {
    if (args[0].id === '101' && args[2]) {
      entered.resolve();
      await release.promise;
    }
    return intake.apply(this, args);
  });
  const kept = () => f.state.db.prepare('SELECT key FROM meta WHERE key GLOB ? ORDER BY key')
    .all(`thread-refusal-message:${THREAD}:*`).map(({ key }) => key.split(':').at(-1));
  const live = ['102', '103'];
  const stored = () => live.map(id => f.state.getMessage(id)?.state ?? null);
  const dispatched = () => f.dispatched.map(message => message.id);
  t.mock.timers.tick(MINUTE);
  try {
    await Promise.race([entered.promise, settle(f).then(() => assert.fail('Return did not reach intake'))]);
    const returning = new Set(f.gateway.inFlight);
    post(f, live[0], { live: true });
    post(f, live[1], { live: true, history: false });
    await Promise.all([...f.gateway.inFlight].filter(work => !returning.has(work)));
    assert.equal(f.boundary(THREAD).state, 'pending');
    assert.equal(record(f).returnDeadlineAttempts ?? 0, 0);
    assert.equal(record(f).attempts, 1);
    assert.deepEqual(kept(), live);
    assert.deepEqual(stored(), [null, null]);
    assert.deepEqual(dispatched(), []);
  } finally {
    release.resolve();
    hold.mock.restore();
    await settle(f);
  }
  await advance(t, f, 0);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(kept(), []);
  assert.equal(f.cursor(THREAD), '103');
  assert.equal(record(f), null);
  assert.deepEqual(stored(), ['replied', 'replied']);
  assert.deepEqual(dispatched(), ['101', '102', '103']);
});

test('ten deadlines survive reopening the store and leave a visible pending thread', options, async t => {
  const { f, logs } = await begin(t);
  post(f, '101');
  const delays = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60].map(minutes => minutes * MINUTE);
  let lastStart = Date.now();
  for (const [index, delay] of delays.entries()) {
    assert.equal(record(f).nextTryAt - lastStart, delay);
    lastStart = record(f).nextTryAt;
    await expireReturn(t, f);
    assert.equal(record(f).returnDeadlineAttempts, index + 1);
    if (index === 0) {
      for (const all of [false, true]) {
        const row = await status(t, f, all);
        assert.ok(row, 'status lists the pending refusal');
        assert.equal(row.returnDeadlineAttempts, 1);
        assert.equal(row.returnRetriesExhausted, false);
        assert.equal(row.nextTryAt, new Date(record(f).nextTryAt).toISOString());
        assert.equal(row.recoverCommand, `discord-surface recover --intake-channel-id 2000 --state-dir='${dirname(f.secret)}'`);
      }
    }
    if (index === 8) {
      const saved = record(f);
      f.fail({ kind: 'channel', id: THREAD, error: limited() });
      await f.reopen();
      assert.deepEqual(record(f), saved);
      f.gateway.logger = line => logs.push(line);
      await f.gateway.start(f.secret);
      await advance(t, f, 0);
      assert.deepEqual(record(f), saved);
      f.fail(null);
    }
  }
  const requests = f.calls.length;
  for (let hour = 0; hour < 24; hour += 1) await advance(t, f, 60 * MINUTE);
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(f.calls.length, requests);
  assert.deepEqual(f.dispatched, []);
  for (const all of [false, true]) {
    const row = await status(t, f, all);
    assert.ok(row, 'status lists the exhausted refusal');
    assert.equal(row.returnDeadlineAttempts, 10);
    assert.equal(row.returnRetriesExhausted, true);
    assert.equal(row.nextTryAt, null);
    assert.equal(row.recoverCommand, `discord-surface recover --intake-channel-id 2000 --state-dir='${dirname(f.secret)}'`);
  }
  assert.equal(logs.filter(line => line.includes('return deadline')).length, 10);
  assert.match(logs.at(-1), /Automatic retries ended.*recover --intake-channel-id 2000/);
  assert.ok(logs.at(-1).endsWith('Run discord-surface recover --intake-channel-id 2000.'), logs.at(-1));
  await f.gateway.checkpointHealthyIntake(new AbortController().signal, f.gateway.lifecycleEpoch, new Map([[THREAD, 1]]));
  assert.equal(f.calls.length, requests);
});

for (const outcome of ['refused', 'rate limit', 'deleted']) {
  test(`a pending return handles ${outcome} without charging another deadline`, options, async t => {
    const { f } = await begin(t);
    post(f, '101');
    await expireReturn(t, f);
    const saved = record(f);
    const errors = { refused: denied(), 'rate limit': limited(),
      deleted: Object.assign(new Error('Unknown Channel'), { status: 404, code: 10003 }) };
    f.fail({ kind: 'channel', id: THREAD, error: errors[outcome] });
    const requests = f.calls.length;
    await advance(t, f, saved.nextTryAt - Date.now());
    assert.equal(f.calls.length, requests + 1);
    if (outcome === 'deleted') {
      assert.equal(f.boundary(THREAD).active, false);
      assert.equal(record(f), null);
    } else {
      assert.equal(record(f).returnDeadlineAttempts, 1);
      assert.equal(f.boundary(THREAD).state, outcome === 'refused' ? 'unavailable' : 'pending');
      assert.equal(record(f).attempts, saved.attempts + Number(outcome === 'refused'));
      if (outcome === 'rate limit') assert.equal(record(f).retryNotBefore.at, Date.now() + 30_000);
    }
    assert.deepEqual(f.dispatched, []);
  });
}

test('a refusal after ten deadlines does not restart deadline retries', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  for (let attempt = 0; attempt < 10; attempt++) await expireReturn(t, f);
  assert.equal(record(f).returnDeadlineAttempts, 10);

  f.fail({ kind: 'channel', id: THREAD, error: denied() });
  await f.gateway.beginReconnectRecovery('test access refused again');
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(record(f).returnDeadlineAttempts, 10);
  f.fail(null);

  await expireReturn(t, f);
  assert.equal(record(f).returnDeadlineAttempts, 10);
  assert.equal(f.boundary(THREAD).state, 'pending');
  const requests = f.calls.length;
  await advance(t, f, 6 * 60 * MINUTE);
  assert.equal(f.calls.length, requests);
  assert.deepEqual(f.dispatched, []);
});

test('a live message denied by cached permissions keeps the pending return count', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  const requests = f.calls.length;

  await postWithCachedDenial(f, '102');
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(record(f).reason, 'permission-check-failed');
  assert.equal(f.calls.length, requests);
  assert.equal(record(f).returnDeadlineAttempts, 1);
  assert.deepEqual(f.dispatched, []);
});

test('deadlines alternating with cached live denials stop after ten deadlines', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  for (let index = 1; index <= 10; index++) {
    await expireReturn(t, f);
    if (index < 10) await postWithCachedDenial(f, String(101 + index));
  }

  assert.equal(record(f).returnDeadlineAttempts, 10);
  assert.equal(f.boundary(THREAD).state, 'pending');
  const requests = f.calls.length;
  await advance(t, f, 6 * 60 * MINUTE);
  assert.equal(f.calls.length, requests);
  assert.deepEqual(f.dispatched, []);
});

test('a refusal after the thread becomes ready starts without a deadline count', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  await postWithCachedDenial(f, '102');
  assert.equal(record(f).returnDeadlineAttempts, 1);

  await advance(t, f, record(f).nextTryAt - Date.now());
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.equal(record(f), null);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);

  await postWithCachedDenial(f, '103');
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(record(f).attempts, 0);
  assert.equal(record(f).returnDeadlineAttempts, undefined);
});

test('a server error on a pending return keeps its three deadlines', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  for (let attempt = 0; attempt < 3; attempt++) await expireReturn(t, f);
  const saved = record(f);
  assert.equal(saved.returnDeadlineAttempts, 3);

  f.fail({ kind: 'history', id: THREAD, error: serverError() });
  await advance(t, f, saved.nextTryAt - Date.now());
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  const failed = record(f);
  assert.equal(failed.reason, saved.reason);
  assert.equal(failed.refusedAt, saved.refusedAt);
  assert.equal(failed.returnDeadlineAttempts, 3);
});

test('a failed reconnect after ten deadlines allows one more return before stopping', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  for (let attempt = 0; attempt < 10; attempt++) await expireReturn(t, f);
  assert.equal(record(f).returnDeadlineAttempts, 10);

  f.fail({ kind: 'history', id: THREAD, error: new Error('Discord read failed') });
  await f.gateway.beginReconnectRecovery('test reconnect server error');
  await advance(t, f, 0);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  f.fail(null);

  let furtherTries = 0;
  do {
    await expireReturn(t, f);
    furtherTries++;
  } while (record(f).returnDeadlineAttempts < 10 && furtherTries < 10);
  assert.equal(furtherTries, 1);
  assert.equal(record(f).returnDeadlineAttempts, 10);
  assert.equal(f.boundary(THREAD).state, 'pending');
  const requests = f.calls.length;
  await advance(t, f, 6 * 60 * MINUTE);
  assert.equal(f.calls.length - requests, 0);
});

for (const status of [500, 503]) {
  test(`a reconnect after ten deadlines whose thread read gets a ${status} returns the thread at its next try and delivers once`, options, async t => {
    const { f } = await begin(t);
    post(f, '101');
    for (let attempt = 0; attempt < 10; attempt++) await expireReturn(t, f);
    f.fail({ kind: 'history', id: THREAD, error: Object.assign(new Error('Server Error'), { status }) });
    await f.gateway.beginReconnectRecovery('test reconnect server error');
    await advance(t, f, 0);
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    f.fail(null);
    const threadReads = () => f.calls.filter(call => call.id === THREAD).length;
    const reads = threadReads();
    const due = record(f).nextTryAt;
    while (Date.now() + MINUTE < due) await advance(t, f, MINUTE);
    assert.deepEqual([threadReads(), f.boundary(THREAD).state, f.dispatched.length], [reads, 'unavailable', 0]);
    await advance(t, f, MINUTE);
    assert.ok(threadReads() > reads);
    assert.deepEqual([f.boundary(THREAD).state, record(f), f.dispatched.map(message => message.id)], ['ready', null, ['101']]);
    await advance(t, f, 6 * 60 * MINUTE);
    assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  });
}

test('deadlines alternating with server errors stop after ten deadlines', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  let deadlines = 0;
  while (deadlines < 14) {
    await expireReturn(t, f);
    deadlines++;
    if (record(f).returnDeadlineAttempts >= 10) break;

    f.fail({ kind: 'history', id: THREAD, error: serverError() });
    await advance(t, f, record(f).nextTryAt - Date.now());
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    f.fail(null);
  }
  assert.equal(deadlines, 10);
  assert.equal(f.boundary(THREAD).state, 'pending');
  const requests = f.calls.length;
  await advance(t, f, 6 * 60 * MINUTE);
  assert.equal(f.calls.length - requests, 0);
});

for (const stage of ['lookup', 'history']) {
  test(`a resumed pending return counts a deadline during ${stage}`, options, async t => {
    const { f } = await begin(t);
    post(f, '101');
    await expireReturn(t, f);
    const entered = Promise.withResolvers();
    const waitForAbort = signal => {
      entered.resolve();
      return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const hook = stage === 'lookup'
      ? t.mock.method(f.gateway.client.channels, 'fetch', (_id, options) => waitForAbort(options.signal))
      : t.mock.method(f.gateway, 'fetchHistory', (_channel, options) => waitForAbort(options.signal));
    t.mock.timers.tick(record(f).nextTryAt - Date.now());
    await entered.promise;
    await advance(t, f, DEADLINE);
    hook.mock.restore();
    assert.equal(record(f).returnDeadlineAttempts, 2);
    assert.equal(f.boundary(THREAD).state, 'pending');
    await advance(t, f, record(f).nextTryAt - Date.now());
    assert.equal(f.boundary(THREAD).state, 'ready');
    assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  });
}

test('a stop after reconciliation does not count as a deadline', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  const hold = pauseIntake(t, f, '101');
  t.mock.timers.tick(MINUTE);
  await hold.entered;
  await f.gateway.stop();
  hold.restore();
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(record(f).returnDeadlineAttempts, undefined);
  assert.deepEqual(f.dispatched, []);
});

test('a deadline that fires before stop is counted once', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  const hold = pauseIntake(t, f, '101');
  t.mock.timers.tick(MINUTE);
  await hold.entered;
  t.mock.timers.tick(DEADLINE);
  await f.gateway.stop();
  hold.restore();
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(record(f).returnDeadlineAttempts, 1);
  assert.deepEqual(f.dispatched, []);
});

test('manual recovery can end the wait before its scheduled try', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  f.state.reconcileIntake(THREAD);
  await f.gateway.recoverTransport('explicit test recover', f.gateway.lifecycleEpoch, [THREAD]);
  await f.gateway.reconcilePending(undefined, { readyOnly: true, channelIds: [THREAD] });
  await advance(t, f, 0);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  assert.equal(record(f), null);
});

for (const retirement of ['unbind', 'rebind']) {
  test(`a pending return loses its claim on parent ${retirement}`, options, async t => {
    const { f } = await begin(t);
    post(f, '101');
    await expireReturn(t, f);
    const fetch = f.gateway.client.channels.fetch;
    const lookup = t.mock.method(f.gateway.client.channels, 'fetch', function (...args) {
      return fetch.apply(this, args);
    });
    if (retirement === 'unbind') f.state.unbind('1000');
    else f.state.rebind({ ...f.state.getBinding('1000'), nativeId: '22222222-2222-2222-2222-222222222222' }, { intakeCutoff: '101' });
    await advance(t, f, 5 * MINUTE);
    assert.equal(record(f), null);
    assert.ok(lookup.mock.calls.every(call => !call.arguments[1]?.force), 'no lookup owned by the retired refusal');
    assert.deepEqual(f.dispatched, []);
  });
}

test('a busy store saves the deadline before making another request', options, async t => {
  const { f, logs } = await begin(t);
  post(f, '101');
  const hold = pauseIntake(t, f, '101');
  t.mock.timers.tick(MINUTE);
  await hold.entered;
  const writer = new DatabaseSync(f.state.dbPath);
  f.state.db.exec('PRAGMA busy_timeout=0');
  writer.exec('BEGIN IMMEDIATE');
  try {
    t.mock.timers.tick(DEADLINE);
    await Promise.allSettled([...f.gateway.inFlight]);
    assert.equal(record(f).returnDeadlineAttempts, undefined);
    assert.match(logs.at(-1), /refused thread return callback failed: database is locked/i);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
    hold.restore();
  }
  const calls = f.calls.length;
  await advance(t, f, MINUTE);
  assert.equal(record(f).returnDeadlineAttempts, 1);
  assert.equal(f.calls.length, calls);
  await advance(t, f, record(f).nextTryAt - Date.now());
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('a scheduled claim waits for manual recovery already reading the thread', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  const due = record(f).nextTryAt;
  await advance(t, f, due - Date.now() - 1);
  const original = f.gateway.client.channels.fetch;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hook = t.mock.method(f.gateway.client.channels, 'fetch', async function (id, ...args) {
    if (id === THREAD && !args[0]?.force) {
      entered.resolve();
      await release.promise;
    }
    return original.call(this, id, ...args);
  });
  const exit = f.gateway.recoverTransport('explicit test recover', f.gateway.lifecycleEpoch, [THREAD]);
  try {
    await entered.promise;
    await advance(t, f, 1);
    assert.equal(record(f)?.attempts, 1);
    assert.equal(f.boundary(THREAD).state, 'pending');
  } finally {
    release.resolve();
    hook.mock.restore();
    await exit;
  }
  await f.gateway.reconcilePending(undefined, { readyOnly: true, channelIds: [THREAD] });
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('manual and timer wakes cannot start a second return while it is reading history', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = f.gateway.fetchHistory;
  let held = false;
  const pause = t.mock.method(f.gateway, 'fetchHistory', async function (channel, ...args) {
    if (channel.id === THREAD && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return fetch.call(this, channel, ...args);
  });
  t.mock.timers.tick(record(f).nextTryAt - Date.now());
  await entered.promise;
  try {
    const activeWork = [...f.gateway.inFlight];
    f.gateway.refusedThreadRecovery.refresh();
    f.gateway.refusedThreadRecovery.refresh();
    t.mock.timers.tick(0);
    assert.deepEqual([...f.gateway.inFlight], activeWork);
    f.state.reconcileIntake(THREAD);
    const recovery = await f.gateway.recoverTransport('explicit test recover', f.gateway.lifecycleEpoch, [THREAD]);
    assert.equal(recovery.ready, false);
    assert.equal(pause.mock.calls.filter(call => call.arguments[0].id === THREAD).length, 1);
    assert.equal(record(f).attempts, 2);
  } finally {
    release.resolve();
    pause.mock.restore();
    await settle(f);
  }
  await advance(t, f, 0);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('a reconnect that leaves a return pending preserves its scheduled time', options, async t => {
  const { f } = await begin(t);
  post(f, '101');
  await expireReturn(t, f);
  const saved = record(f);
  f.fail({ kind: 'channel', id: THREAD, error: limited() });
  await f.gateway.beginReconnectRecovery('test resumed connection');
  await advance(t, f, 0);
  assert.deepEqual(record(f), saved);
  f.fail(null);
  await advance(t, f, saved.nextTryAt - Date.now());
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('a pending thread with no refusal does not join the refusal schedule', options, async t => {
  const { f } = await begin(t);
  const unrelated = '3000';
  const parent = f.state.getBinding('1000');
  f.state.enrollThread({ threadId: unrelated, parentChannelId: parent.channelId,
    guildId: parent.guildId, adoptionCutoff: '100' }, parent);
  assert.equal(f.boundary(unrelated).state, 'pending');
  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.equal(record(f), null);
  await advance(t, f, 24 * 60 * MINUTE);
  assert.equal(f.calls.filter(call => call.id === unrelated).length, 0);
  assert.equal(f.boundary(unrelated).state, 'pending');
});
