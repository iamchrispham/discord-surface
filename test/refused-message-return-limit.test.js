'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { stageRefusedMessage } = require('../src/state/thread-enrollment/refused-messages');

const THREAD = '2000';
const MINUTE = 60_000;
const range = (first, length) => Array.from({ length }, (_, offset) => String(first + offset));

function fill(f, threadId, ids) {
  f.state.transaction(() => {
    for (const id of ids) stageRefusedMessage(f.state, { threadId }, { generation: 1 }, {
      id, channelId: threadId, guildId: 'guild', authorId: 'operator', content: 'fresh work', isBot: false, attachments: []
    });
  });
}

function kept(f) {
  const { thread, store } = f.state.db.prepare(`SELECT COUNT(*) AS store,
    COUNT(CASE WHEN key GLOB 'thread-refusal-message:2000:*' THEN 1 END) AS thread
    FROM meta WHERE key GLOB 'thread-refusal-message:*'`).get();
  return { thread, store };
}

async function automaticReturn(f, t) {
  t.mock.timers.tick(MINUTE);
  await Promise.all([...f.gateway.inFlight]);
}

async function returnWithLiveArrival(t, {
  seed = [], storeFull = false, history, late, deleted = false, failReplay = false,
  prepareReturn, runReturn = automaticReturn
}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  f.gateway.historyPageLimit = 100;
  f.fail({ kind: 'history', id: THREAD, error: Object.assign(new Error('Missing access'), { status: 403, code: 50001 }) });
  await f.gateway.start(f.secret);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  fill(f, THREAD, seed);
  if (storeFull) {
    for (const id of range(2100, 5)) fill(f, id, range(20000, 1000));
  }
  f.history.set(THREAD, history.map(id => f.message(id, THREAD)));
  f.fail(null);
  await prepareReturn?.(f);
  const peak = kept(f);
  const accept = f.state.acceptDiscordMessage;
  t.mock.method(f.state, 'acceptDiscordMessage', function (...args) {
    const result = accept.apply(this, args);
    if (!args[1]?.replayRefused) {
      const counts = kept(f);
      peak.thread = Math.max(peak.thread, counts.thread);
      peak.store = Math.max(peak.store, counts.store);
    }
    return result;
  });
  const read = f.gateway.fetchHistory;
  let injected = false;
  t.mock.method(f.gateway, 'fetchHistory', async function (channel, options) {
    const page = await read.call(this, channel, options);
    if (!injected && late && channel.id === THREAD) {
      injected = true;
      const activeWork = new Set(f.gateway.inFlight);
      const message = f.message(late, THREAD);
      f.history.get(THREAD).push(message);
      f.gateway.boundMessage(message);
      await Promise.all([...f.gateway.inFlight].filter(work => !activeWork.has(work)));
      if (deleted) f.history.get(THREAD).pop();
    }
    return page;
  });
  if (failReplay) {
    f.state.db.exec(`CREATE TEMP TRIGGER fail_replay BEFORE INSERT ON messages
      BEGIN SELECT RAISE(ABORT, 'fixture replay failed'); END`);
  }
  const firstCall = f.calls.length;
  await runReturn(f, t);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(injected, Boolean(late));
  return { f, result: {
    state: f.boundary(THREAD).state,
    cursor: f.cursor(THREAD),
    ids: f.dispatched.map(message => message.id),
    requests: f.calls.slice(firstCall).filter(call => call.id === THREAD).map(call => [call.kind, call.after ?? null]),
    peak,
    remaining: kept(f)
  } };
}

test('a returning thread with 1,000 kept messages delivers two more in order', async t => {
  const { result } = await returnWithLiveArrival(t, { seed: range(101, 1000), history: ['1101'], late: '1102' });
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.ids, range(101, 1002));
  assert.equal(result.cursor, '1102');
  assert.deepEqual(result.requests, [['channel', null], ['history', '100']]);
  assert.deepEqual(result.peak, { thread: 1002, store: 1002 });
  assert.deepEqual(result.remaining, { thread: 0, store: 0 });
});

function reconcileThread(f) {
  assert.equal(f.state.reconcileIntake(THREAD).state, 'pending');
}

async function retryAcceptedCustody(f, t) {
  f.state.markThreadBoundary(THREAD, 'ready');
  const message = f.message('101', THREAD);
  assert.equal(f.state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false }).accepted, true);
  const lookupStarted = Promise.withResolvers();
  const lookupResult = Promise.withResolvers();
  const fetchChannel = f.gateway.client.channels.fetch;
  let started = false;
  t.mock.method(f.gateway.client.channels, 'fetch', function (id, ...args) {
    if (id !== THREAD || started) return fetchChannel.call(this, id, ...args);
    started = true;
    lookupStarted.resolve();
    return lookupResult.promise;
  });
  const retryStarted = Promise.withResolvers();
  const recover = f.gateway.recoverTransport;
  t.mock.method(f.gateway, 'recoverTransport', function (...args) {
    const result = recover.apply(this, args);
    if (args[0] === 'accepted custody recovery retry') retryStarted.resolve(result);
    return result;
  });

  const timeout = f.gateway.recoveryTimeoutMs;
  f.gateway.recoveryTimeoutMs = 50;
  const pass = f.gateway.reconcilePending();
  await lookupStarted.promise;
  t.mock.timers.tick(50);
  await pass;
  f.gateway.recoveryTimeoutMs = timeout;
  lookupResult.resolve(f.channels.get(THREAD));
  await retryStarted.promise;
  await f.gateway.reconcilePending(undefined, { readyOnly: true, channelIds: [THREAD] });
}

for (const [kind, prepareReturn, runReturn] of [
  ['manual recover', undefined, async f => {
    reconcileThread(f);
    await f.gateway.recoverTransport('explicit intake reconciliation requested', f.gateway.lifecycleEpoch, [THREAD]);
    await f.gateway.reconcilePending(undefined, { readyOnly: true, channelIds: [THREAD] });
  }],
  ['startup recovery', async f => {
    reconcileThread(f);
    await f.reopen();
    f.gateway.historyPageLimit = 100;
  }, async f => {
    await f.gateway.start(f.secret);
    await Promise.all([...f.gateway.inFlight]);
    await f.gateway.consumer.waitForNativeWork();
    await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  }],
  ['reconnect recovery', reconcileThread, async f => {
    f.gateway.boundDisconnect(null, 1006);
    await f.gateway.boundResume();
  }],
  ['live checkpoint recovery', reconcileThread, async f => {
    f.gateway.beginLiveCheckpoint(new Map([[THREAD, 1]]));
    await f.gateway.liveCheckpointPromise;
  }],
  ['accepted custody retry', undefined, retryAcceptedCustody]
]) {
  test(`${kind} with 1,000 kept messages delivers two more in order`, async t => {
    const { result } = await returnWithLiveArrival(t, {
      seed: range(101, 1000), history: ['1101'], late: '1102', prepareReturn, runReturn
    });
    assert.equal(result.state, 'ready');
    assert.equal(result.cursor, '1102');
    assert.deepEqual(result.ids, range(101, 1002));
    assert.deepEqual(result.remaining, { thread: 0, store: 0 });
  });
}

test('at the store limit a return delivers a live ID between two fetched IDs', async t => {
  const { result } = await returnWithLiveArrival(t, { storeFull: true, history: ['101', '103'], late: '102' });
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.ids, ['101', '102', '103']);
  assert.equal(result.cursor, '103');
  assert.deepEqual(result.requests, [['channel', null], ['history', '100']]);
  assert.deepEqual(result.peak, { thread: 3, store: 5003 });
  assert.deepEqual(result.remaining, { thread: 0, store: 5000 });
});

test('a live arrival deleted from Discord during the return is delivered from its kept copy', async t => {
  const { f, result } = await returnWithLiveArrival(t, { storeFull: true, history: ['101'], late: '102', deleted: true });
  assert.deepEqual(f.history.get(THREAD).map(message => message.id), ['101']);
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.ids, ['101', '102']);
  assert.equal(result.cursor, '102');
  assert.deepEqual(result.requests, [['channel', null], ['history', '100']]);
  assert.deepEqual(result.remaining, { thread: 0, store: 5000 });
});

test('a return beyond the history bound leaves GAP and the later live copy', async t => {
  const { result } = await returnWithLiveArrival(t, {
    seed: range(101, 1000), history: range(1101, 1001), late: '2102'
  });
  assert.equal(result.state, 'gap');
  assert.equal(result.cursor, '2100');
  assert.deepEqual(result.ids, []);
  assert.deepEqual(result.requests, [['channel', null], ...[100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000]
    .map(cursor => ['history', String(cursor)])]);
  assert.deepEqual(result.peak, { thread: 2001, store: 2001 });
  assert.deepEqual(result.remaining, { thread: 1, store: 1 });
});

test('below both limits, requests, kept rows and delivery order match main', async t => {
  const { result } = await returnWithLiveArrival(t, { seed: ['101'], history: ['101', '102'], late: '103' });
  assert.deepEqual(result, {
    state: 'ready', cursor: '103', ids: ['101', '102', '103'],
    requests: [['channel', null], ['history', '100']],
    peak: { thread: 3, store: 3 }, remaining: { thread: 0, store: 0 }
  });
});

test('a failed replay retains and counts its staged rows, then idle intake enforces the cap', async t => {
  const { f, result } = await returnWithLiveArrival(t, { seed: range(101, 1000), history: ['1101'], late: '1102', failReplay: true });
  assert.equal(result.state, 'unavailable');
  assert.deepEqual(result.ids, []);
  assert.deepEqual(result.remaining, { thread: 1002, store: 1002 });
  assert.equal(f.gateway.refusedThreadRecovery.returning(THREAD), false);
  const status = f.state.getReadiness().keptRefusedMessages;
  assert.deepEqual(status.threads.map(({ threadId, count }) => [threadId, count]), [[THREAD, 1002]]);
  assert.equal(status.total, 1002);

  f.channels.get(THREAD).locked = true;
  f.gateway.boundMessage(f.message('1103', THREAD));
  await Promise.all([...f.gateway.inFlight]);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(kept(f), { thread: 1002, store: 1002 });
  const receipt = f.state.db.prepare(`SELECT json_extract(detail, '$.refusedMessageLimit') AS limitName
    FROM receipts WHERE kind='intake-rejected' AND json_extract(detail, '$.discordId')=?`).get('1103');
  assert.equal(receipt.limitName, 'thread');
});
