'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const MINUTE = 60_000;
const HAND_OFF = `thread enrollment ${THREAD}`;
// Minutes after the thread was held when each timed try runs: a first 429 keeps its unspent minute,
// and every repeated 429 spends a try on the 1, 2, 4 ... 60 minute schedule.
const TRY_MINUTES = [1, 2, 4, 8, 16, 32, 64, 124, 184, 244, 304];

const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t, options) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let rows = [];
  const f = fixture(t, { ...options, onThreadDeadlineRetries: value => { rows = value; } });
  f.enableDelivery();
  return Object.assign(f, {
    rows: () => rows,
    schedule: () => rows.map(({ attempts, nextTryAt }) => [attempts, nextTryAt]),
    lookups: () => f.calls.filter(call => call.id === THREAD && call.kind === 'channel').length,
    tick: ms => t.mock.timers.tick(ms),
    async advance(ms) {
      t.mock.timers.tick(ms);
      await flush();
      await Promise.all([...f.gateway.inFlight]);
      await flush();
    }
  });
}

async function holdOnDelivery503(f) {
  await f.gateway.start(f.secret);
  const message = { ...f.message('101', THREAD), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(PARENT) }).accepted, true);
  f.history.get(THREAD).push(message);
  f.fail({ id: THREAD, kind: 'channel', status: 503 });
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [THREAD] });
  f.fail(null);
  assert.match(f.boundary(THREAD).detail, /503/);
}

async function holdOnStartupDeadline(f) {
  f.history.get(THREAD).push(f.message('101', THREAD));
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
    f.tick(f.gateway.recoveryTimeoutMs);
    await flush();
    await startup;
  } finally {
    f.gateway.fetchHistory = fetchHistory;
    held.resolve([]);
  }
  assert.match(f.boundary(THREAD).detail, /^Discord recovery deadline:/);
}

const ROUTES = {
  'delivery 503': holdOnDelivery503,
  'startup deadline': holdOnStartupDeadline
};

// Answers the next `count` lookups of the thread with a raw 429, then lets lookups through.
function rateLimitLookups(f, count, fields = {}) {
  const fetch = f.gateway.client.channels.fetch;
  let left = count;
  f.gateway.client.channels.fetch = (id, ...rest) => {
    if (id !== THREAD || left === 0) return fetch(id, ...rest);
    left -= 1;
    f.calls.push({ kind: 'channel', id });
    return Promise.reject(Object.assign(new Error('fetch failed'), { status: 429, ...fields }));
  };
}

async function hold(t, route, options) {
  const f = setup(t, options);
  await ROUTES[route](f);
  const heldAt = Date.now();
  assert.deepEqual(f.schedule(), [[0, new Date(heldAt + MINUTE).toISOString()]]);
  return Object.assign(f, { at: minutes => heldAt + minutes * MINUTE, iso: minutes => new Date(heldAt + minutes * MINUTE).toISOString() });
}

// Runs timed tries 1..count, each answered by a 429, checking every read happens on the schedule with one owner.
async function walkRateLimitedTries(f, count) {
  const base = f.lookups();
  for (let index = 0; index < count; index += 1) {
    await f.advance(f.at(TRY_MINUTES[index]) - Date.now() - 1);
    assert.equal(f.lookups(), base + index, `no read before try ${index + 1}`);
    await f.advance(1);
    assert.equal(f.lookups(), base + index + 1, `try ${index + 1} reads once`);
    const next = index === 10 ? null : f.iso(TRY_MINUTES[index + 1]);
    assert.deepEqual({ schedule: f.schedule(), handOff: f.gateway.recoveryHandoff.isRetrying(HAND_OFF) },
      { schedule: [[index, next]], handOff: false }, `after try ${index + 1}`);
    assert.equal(f.boundary(THREAD).state, 'pending');
  }
  assert.deepEqual(f.dispatched, []);
}

for (const route of Object.keys(ROUTES)) {
  for (const limits of [2, 3, 10]) {
    test(`${limits} rate-limited lookups after a ${route} stay with the timed retry, then deliver once`, async t => {
      const f = await hold(t, route);
      rateLimitLookups(f, limits);
      await walkRateLimitedTries(f, limits);
      const before = f.lookups();
      await f.advance(f.at(TRY_MINUTES[limits]) - Date.now() - 1);
      assert.equal(f.lookups(), before);
      await f.advance(1);
      await f.gateway.consumer.waitForNativeWork();
      assert.equal(f.boundary(THREAD).state, 'ready');
      assert.deepEqual(f.schedule(), []);
      assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
      // The reply's own channel lookup can land after this point, so count history reads, which only recovery makes.
      const historyReads = () => f.calls.filter(call => call.id === THREAD && call.kind === 'history').length;
      const finished = historyReads();
      await f.advance(2 * 60 * MINUTE);
      assert.equal(historyReads(), finished);
      assert.equal(f.gateway.recoveryHandoff.isRetrying(HAND_OFF), false);
      assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
    });
  }

  test(`eleven rate-limited lookups after a ${route} end the retry like ten failed tries`, async t => {
    const f = await hold(t, route);
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    rateLimitLookups(f, Infinity);
    await walkRateLimitedTries(f, 11);
    const [row] = f.rows();
    assert.deepEqual({ attempts: row.attempts, nextTryAt: row.nextTryAt, retriesExhausted: row.retriesExhausted,
      recoverCommand: row.recoverCommand },
    { attempts: 10, nextTryAt: null, retriesExhausted: true, recoverCommand: `discord-surface recover --intake-channel-id ${THREAD}` });
    assert.ok(logs.includes(`Thread ${THREAD} rate limit (10/10). Automatic retries ended. Run discord-surface recover --intake-channel-id ${THREAD}`),
      logs.join('\n'));
    const exhausted = f.lookups();
    await f.advance(2 * 60 * MINUTE);
    assert.equal(f.lookups(), exhausted);
    assert.equal(f.gateway.recoveryHandoff.isRetrying(HAND_OFF), false);
    assert.deepEqual(f.dispatched, []);
  });
}

for (const [route, options] of [['delivery 503'], ['startup deadline'], ['startup deadline', { adoptThread: false }]]) {
  const name = options ? `${route} before adoption` : route;
  test(`a run of rate limits after a ${name} reads four times in twelve minutes`, async t => {
    const f = await hold(t, route, options);
    rateLimitLookups(f, Infinity);
    const before = f.lookups();
    for (let second = 0; second < 12 * 60; second += 1) await f.advance(1000);
    assert.deepEqual({ reads: f.lookups() - before, schedule: f.schedule(), handOff: f.gateway.recoveryHandoff.isRetrying(HAND_OFF) },
      { reads: 4, schedule: [[3, f.iso(16)]], handOff: false });
    assert.deepEqual(f.dispatched, []);
  });
}

// The route's own failure at the try two minutes in: a history deadline at start-up, a 503 on delivery.
async function spendRouteFailure(f, route) {
  if (route === 'delivery 503') {
    f.fail({ id: THREAD, kind: 'channel', status: 503 });
    await f.advance(f.at(2) - Date.now());
    f.fail(null);
    return;
  }
  const fetchHistory = f.gateway.fetchHistory;
  const held = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => channel.id === THREAD ? held.promise : fetchHistory(channel, options);
  f.tick(f.at(2) - Date.now());
  await flush();
  f.tick(f.gateway.recoveryTimeoutMs);
  await flush();
  await Promise.all([...f.gateway.inFlight]);
  f.gateway.fetchHistory = fetchHistory;
  held.resolve([]);
}

for (const route of Object.keys(ROUTES)) test(`a rate limit after a spent ${route} is a first rate limit again`, async t => {
  const f = await hold(t, route);
  rateLimitLookups(f, 1);
  await f.advance(f.at(1) - Date.now());
  assert.deepEqual(f.schedule(), [[0, f.iso(2)]]);
  await spendRouteFailure(f, route);
  assert.deepEqual(f.schedule(), [[1, f.iso(4)]]);
  rateLimitLookups(f, 2);
  await f.advance(f.at(4) - Date.now());
  assert.deepEqual(f.schedule(), [[1, f.iso(6)]]);
  await f.advance(f.at(6) - Date.now());
  assert.deepEqual(f.schedule(), [[2, f.iso(10)]]);
  await f.advance(f.at(10) - Date.now());
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

for (const route of Object.keys(ROUTES)) test(`a repeated 429 after a ${route} naming a wait past the timer limit waits the longest delay the timer holds`, async t => {
  const f = await hold(t, route);
  rateLimitLookups(f, 2, { rawError: { retry_after: 1e13 } });
  await f.advance(f.at(1) - Date.now());
  await f.advance(f.at(2) - Date.now());
  assert.deepEqual(f.schedule(), [[1, new Date(f.at(2) + 2_147_483_647).toISOString()]]);
  const before = f.lookups();
  await f.advance(60 * MINUTE);
  assert.equal(f.lookups(), before);
});

for (const route of Object.keys(ROUTES)) test(`a repeated 429 after a ${route} waits for the time it names when that is later than the schedule`, async t => {
  const f = await hold(t, route);
  rateLimitLookups(f, 2, { rawError: { message: 'You are being rate limited.', retry_after: 300 } });
  await f.advance(f.at(1) - Date.now());
  assert.deepEqual(f.schedule(), [[0, f.iso(2)]], 'a first 429 keeps its unspent minute, as before');
  await f.advance(f.at(2) - Date.now());
  assert.deepEqual(f.schedule(), [[1, f.iso(7)]]);
  const before = f.lookups();
  await f.advance(f.at(7) - Date.now() - 1);
  assert.equal(f.lookups(), before);
  await f.advance(1);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});
