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

async function returned(t, { kept = [], fillStore = false, history, lateId, deleted = false, lateDuringReplay = false, beforeReadId }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  f.gateway.historyPageLimit = 100;
  f.fail({ kind: 'history', id: THREAD, error: Object.assign(new Error('Missing access'), { status: 403, code: 50001 }) });
  await f.gateway.start(f.secret);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  fill(f, THREAD, kept);
  if (fillStore) {
    for (const id of range(2100, 5)) fill(f, id, range(20000, id === '2104' && beforeReadId ? 999 : 1000));
  }
  if (beforeReadId) {
    f.channels.get(THREAD).locked = true;
    f.gateway.boundMessage(f.message(beforeReadId, THREAD));
    await Promise.all([...f.gateway.inFlight]);
    f.channels.get(THREAD).locked = false;
    assert.equal(f.boundary(THREAD).lastSeenId, beforeReadId);
  }
  f.history.set(THREAD, history.map(id => f.message(id, THREAD)));
  const seen = { thread: 0, store: 0 };
  const count = f.state.db.prepare(`SELECT COUNT(*) AS store,
    COUNT(CASE WHEN key GLOB 'thread-refusal-message:2000:*' THEN 1 END) AS thread
    FROM meta WHERE key GLOB 'thread-refusal-message:*'`);
  const sample = () => {
    const sizes = count.get();
    seen.thread = Math.max(seen.thread, sizes.thread);
    seen.store = Math.max(seen.store, sizes.store);
    return { thread: sizes.thread, store: sizes.store };
  };
  const intake = f.state.acceptDiscordMessage;
  t.mock.method(f.state, 'acceptDiscordMessage', function (...args) {
    const result = intake.apply(this, args);
    if (!args[1]?.replayRefused) sample();
    return result;
  });
  const before = sample();
  const read = f.gateway.fetchHistory;
  let injected = false;
  async function injectLate() {
    injected = true;
    const activeWork = new Set(f.gateway.inFlight);
    const message = f.message(lateId, THREAD);
    f.history.get(THREAD).push(message);
    f.gateway.boundMessage(message);
    await Promise.all([...f.gateway.inFlight].filter(work => !activeWork.has(work)));
    if (deleted) f.history.get(THREAD).pop();
  }
  t.mock.method(f.gateway, 'fetchHistory', async function (channel, options) {
    const page = await read.call(this, channel, options);
    if (!lateDuringReplay && !injected && lateId && channel.id === THREAD && page.length < options.limit) {
      await injectLate();
    }
    return page;
  });
  if (lateDuringReplay) {
    const stageHistory = f.gateway.consumer.intakeMessage;
    t.mock.method(f.gateway.consumer, 'intakeMessage', async function (message, ready, coverageId, ...args) {
      if (!injected && message.channelId === THREAD && coverageId) await injectLate();
      return stageHistory.call(this, message, ready, coverageId, ...args);
    });
  }
  const firstCall = f.calls.length;
  f.fail(null);
  t.mock.timers.tick(MINUTE);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(injected, Boolean(lateId));
  const receipts = f.state.db.prepare(`SELECT detail FROM receipts WHERE kind='intake-rejected'
    AND json_extract(detail, '$.discordId')=? ORDER BY id`).all(lateId ?? '').map(row => JSON.parse(row.detail));
  return {
    state: f.boundary(THREAD).state,
    cursor: f.cursor(THREAD),
    ids: f.dispatched.map(message => message.id),
    requests: f.calls.slice(firstCall).filter(call => call.id === THREAD).map(call => [call.kind, call.after ?? null]),
    before,
    after: sample(),
    peak: seen,
    limits: receipts.flatMap(receipt => receipt.refusedMessageLimit ?? [])
  };
}

test('at the thread cap, the same return delivers 1,002 messages in order', async t => {
  const r = await returned(t, { kept: range(101, 1000), history: ['1101'], lateId: '1102' });
  assert.deepEqual(r.peak, { thread: 1000, store: 1000 });
  assert.deepEqual(r.limits, ['thread']);
  assert.equal(r.state, 'ready');
  assert.equal(r.cursor, '1102');
  assert.deepEqual(r.ids, range(101, 1002));
  assert.deepEqual(r.requests, [['channel', null], ['history', '100'], ['history', '1101']]);
  assert.deepEqual(r.after, { thread: 0, store: 0 });
});

test('at the store cap, the returning thread reads late arrivals from history', async t => {
  const r = await returned(t, { fillStore: true, history: ['101'], lateId: '102' });
  assert.deepEqual(r.peak, { thread: 0, store: 5000 });
  assert.deepEqual(r.limits, ['store']);
  assert.equal(r.state, 'ready');
  assert.deepEqual(r.ids, ['101', '102']);
  assert.deepEqual(r.requests, [['channel', null], ['history', '100'], ['history', '101']]);
  assert.deepEqual(r.after, { thread: 0, store: 5000 });
});

test('an overflow deleted before the re-read leaves its receipt and the thread ready', async t => {
  const r = await returned(t, { fillStore: true, history: ['101'], lateId: '102', deleted: true });
  assert.deepEqual(r.peak, { thread: 0, store: 5000 });
  assert.deepEqual(r.limits, ['store']);
  assert.equal(r.state, 'ready');
  assert.equal(r.cursor, '101');
  assert.deepEqual(r.ids, ['101']);
  assert.deepEqual(r.requests, [['channel', null], ['history', '100'], ['history', '101']]);
});

test('overflow during deferred intake still uses the same return', async t => {
  const r = await returned(t, { fillStore: true, history: ['101'], lateId: '102', lateDuringReplay: true });
  assert.deepEqual(r.peak, { thread: 0, store: 5000 });
  assert.deepEqual(r.limits, ['store']);
  assert.equal(r.state, 'ready');
  assert.deepEqual(r.ids, ['101', '102']);
});

test('exceeding the history bound still ends in GAP at 1,000', async t => {
  const r = await returned(t, { kept: range(101, 1000), history: range(101, 1001) });
  assert.deepEqual(r.peak, { thread: 1000, store: 1000 });
  assert.equal(r.state, 'gap');
  assert.equal(r.cursor, '1100');
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.requests, [['channel', null], ...[100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]
    .map(cursor => ['history', String(cursor)])]);
  assert.deepEqual(r.after, { thread: 0, store: 0 });
});

test('below both caps, requests, kept rows and delivery order match main', async t => {
  const r = await returned(t, { kept: ['101'], history: ['101', '102'], lateId: '103' });
  assert.deepEqual(r, {
    state: 'ready', cursor: '103', ids: ['101', '102', '103'],
    requests: [['channel', null], ['history', '100']],
    before: { thread: 1, store: 1 }, after: { thread: 0, store: 0 }, peak: { thread: 3, store: 3 }, limits: []
  });
});

test('an out-of-order overflow is picked up even when lastSeenId stays put', async t => {
  const r = await returned(t, { fillStore: true, beforeReadId: '103', history: ['101'], lateId: '102' });
  assert.deepEqual(r.peak, { thread: 1, store: 5000 });
  assert.deepEqual(r.limits, ['store']);
  assert.equal(r.state, 'ready');
  assert.deepEqual(r.ids, ['101', '102', '103']);
});
