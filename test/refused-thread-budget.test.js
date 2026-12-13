'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { threadRefusalReason } = require('../src/discord/thread-enrollment');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { Client, DiscordAPIError, RateLimitError } = require('discord.js');
const { claimThreadRefusal } = require('../dist/state/thread-enrollment/refusals');

const MINUTE = 60_000;
const denied = () => Object.assign(new Error('Missing access'), { status: 403, code: 50001 });

function seed(f, count) {
  const binding = f.state.getBinding('1000');
  for (let index = 0; index < count; index++) {
    const thread = String(2000 + index);
    f.state.enrollThread({ threadId: thread, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: '100' }, binding);
    f.state.markThreadBoundary(thread, 'unavailable', 'Missing access', null, null, binding,
      undefined, undefined, undefined, threadRefusalReason(denied()));
  }
}

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
}

function recordRequests(f, answer, allowOrdinary = false) {
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = async (id, options) => {
    if (id === '1000' || (allowOrdinary && !options?.force)) return fetch(id, options);
    assert.equal(options?.force, true);
    return answer(id);
  };
  return () => { f.gateway.client.channels.fetch = fetch; };
}

for (const [shape, refused] of [
  ['HTTP status and code', denied],
  ['SDK DiscordAPIError', () => new DiscordAPIError({ message: 'Missing access', code: 50001 }, 50001, 403, 'GET', 'https://discord.invalid', {})],
  ['wrapped status and code', () => new Error('wrapper', { cause: denied() })],
  ['double wrapped status and code', () => ({ cause: { cause: denied() } })],
  ['code without a status', () => ({ code: 50013 })],
  ['response status and body code', () => ({ response: { status: 403 }, body: { code: 50001 } })],
  ['plain 403', () => ({ statusCode: 403 })],
  ['wrapped 401', () => ({ cause: { status: 401 } })],
  ['SDK rate limit', () => new RateLimitError({ retryAfter: MINUTE })],
  ['wrapped rate limit', () => ({ cause: { status: 429, retry_after: 60 } })]
]) {
  test(`the shared budget counts ${shape}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const f = fixture(t, { refusalTick: () => Date.now() });
    seed(f, 11);
    const calls = [];
    recordRequests(f, id => { calls.push(id); throw refused(); });
    await f.gateway.start(f.secret);
    t.mock.timers.tick(MINUTE);
    await settle(f);
    assert.equal(calls.length, 10);
    assert.equal(new Set(calls).size, 10);
  });
}

for (const scenario of [
  { name: 'local seven-minute pause', count: 1, minutes: 7 },
  { name: 'SDK seven-minute pause across restart', count: 1, minutes: 7, restart: true, sdk: true },
  { name: 'global seven-minute pause across restart', count: 2, minutes: 7, restart: true, global: true },
  { name: 'missing retry time', count: 1, minutes: 1 }
]) {
  test(`a 429 preserves refusal and honors a ${scenario.name}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const f = fixture(t, { refusalTick: () => Date.now() });
    f.enableDelivery();
    seed(f, scenario.count);
    const calls = [];
    const install = () => {
      if (scenario.sdk && !calls.length) {
        const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0,
          makeRequest: async () => {
            calls.push('2000');
            return new Response(JSON.stringify({ retry_after: 420 }), { status: 429 });
          }
        } });
        Object.defineProperty(client, 'user', { value: { id: 'bot' } });
        f.gateway.client = client;
      } else {
        recordRequests(f, id => {
          calls.push(id);
          if (calls.length === 1) throw { status: 429, global: scenario.global,
            ...(scenario.minutes === 7 ? { retryAfterMs: 7 * MINUTE } : {}) };
          if (id === '2000') return f.channels.get(id);
          throw denied();
        }, true);
      }
    };
    await f.gateway.start(f.secret);
    install();
    f.history.get('2000').push(f.message('101', '2000'));
    t.mock.timers.tick(MINUTE);
    await settle(f);
    const original = f.state.getReadiness().refusedThreads.find(row => row.threadId === '2000');
    assert.equal(original.reason, 'missing-access');
    assert.equal(original.attempts, 0);
    assert.equal(Date.parse(original.nextTryAt) - Date.now(), scenario.minutes * MINUTE);
    if (scenario.restart) {
      await f.reopen();
      install();
      await f.gateway.start(f.secret);
    }
    for (let min = 1; min < scenario.minutes; min++) {
      t.mock.timers.tick(MINUTE);
      await settle(f);
      assert.deepEqual(calls, ['2000']);
    }
    t.mock.timers.tick(MINUTE - 1);
    await settle(f);
    assert.deepEqual(calls, ['2000']);
    t.mock.timers.tick(1);
    await settle(f);
    await f.gateway.consumer.waitForNativeWork();
    assert.equal(calls.filter(id => id === '2000').length, 2);
    assert.equal(f.boundary('2000').state, 'ready');
    assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  });
}

for (const population of [11, 50, 200, 500]) {
  test(`every due thread gets a turn among ${population} refusals`, async t => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
    const f = fixture(t, { refusalTick: () => Date.now() });
    f.enableDelivery();
    seed(f, population);
    const busy = new Set(Array.from({ length: 10 }, (_, i) => String(2000 + i)));
    const quiet = population === 200 ? '2199' : null;
    for (let i = 1; i < population; i++) {
      const id = String(2000 + i);
      f.channels.set(id, { ...f.channels.get('2000'), id });
      f.history.set(id, []);
    }
    if (quiet) f.history.get(quiet).push(f.message('101', quiet));
    const firstTry = new Map();
    const refused = [];
    recordRequests(f, id => {
      if (!firstTry.has(id)) firstTry.set(id, Date.now() - start);
      if (id === quiet && Date.now() >= start + 5 * MINUTE) return f.channels.get(id);
      refused.push(Date.now());
      throw denied();
    }, true);
    await f.gateway.start(f.secret);
    const windows = Math.ceil(population / 10);
    for (let minute = 0; minute <= windows + 1; minute++) {
      if (quiet) {
        for (const id of busy) f.gateway.boundMessage(f.message(String(10_000 + 10 * minute + Number(id) - 2000), id));
        await settle(f);
      }
      t.mock.timers.tick(minute ? MINUTE : 0);
      await settle(f);
    }
    await f.gateway.consumer.waitForNativeWork();
    assert.equal(firstTry.size, population);
    const longestWait = Math.max(...[...firstTry].map(([id, at]) => at - (quiet && busy.has(id) ? 0 : MINUTE)));
    assert.ok(longestWait <= windows * MINUTE, `longest wait ${longestWait}ms`);
    for (let i = 10; i < refused.length; i++) assert.ok(refused[i] - refused[i - 10] >= MINUTE);
    if (quiet) assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
    t.diagnostic(JSON.stringify({ population, longestWaitMs: longestWait, refusals: refused.length }));
  });
}

for (const count of [1, 50, 500]) {
  test(`${count} continuously refused threads retain the retry bound over a day and through 20 starts`, async t => {
    const origin = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
    const f = fixture(t, { refusalTick: () => Date.now() - origin });
    seed(f, count);
    const calls = [];
    recordRequests(f, id => { calls.push({ id, at: Date.now() - origin }); throw denied(); });
    await f.gateway.start(f.secret);
    let tenMinutes;
    for (let halfMinute = 1; halfMinute <= 2_880; halfMinute++) {
      t.mock.timers.tick(MINUTE / 2);
      await settle(f);
      if (halfMinute < 20) {
        await f.reopen();
        await f.gateway.start(f.secret);
        t.mock.timers.tick(0);
        await settle(f);
      }
      if (halfMinute === 20) tenMinutes = calls.length;
    }
    const last = new Map();
    for (const [i, { id, at }] of calls.entries()) {
      if (i >= 10) assert.ok(at - calls[i - 10].at >= MINUTE);
      if (last.has(id)) assert.ok(at - last.get(id) >= MINUTE);
      last.set(id, at);
    }
    t.diagnostic(JSON.stringify({ threads: count, tenMinutes, fullDay: calls.length, refused: calls.length, dispatched: f.dispatched.length }));
    assert.equal(tenMinutes, count === 1 ? 3 : 100);
    assert.equal(calls.length, { 1: 28, 50: 1400, 500: 12500 }[count]);
    assert.equal(last.size, count);
    assert.equal(f.state.listThreadEnrollments().filter(thread => thread.state === 'unavailable').length, count);
    assert.deepEqual(f.dispatched, []);
  });

  test(`${count} continuously refused threads make the same ten-minute total without restarts`, async t => {
    const origin = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
    const f = fixture(t, { refusalTick: () => Date.now() - origin });
    seed(f, count);
    let requests = 0;
    recordRequests(f, () => { requests++; throw denied(); });
    await f.gateway.start(f.secret);
    for (let minute = 1; minute <= 10; minute++) {
      t.mock.timers.tick(MINUTE);
      await settle(f);
    }
    assert.equal(requests, count === 1 ? 3 : 100);
    assert.deepEqual(f.dispatched, []);
    t.diagnostic(JSON.stringify({ threads: count, starts: 1, tenMinutes: requests, refused: requests, dispatched: 0 }));
  });
}

test('two Gateways sharing the store share the ten-request refusal limit', async t => {
  const origin = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
  const refusalTick = () => Date.now() - origin;
  const f = fixture(t, { refusalTick });
  seed(f, 50);
  const calls = [];
  recordRequests(f, id => { calls.push({ id, time: refusalTick() }); throw denied(); });
  const otherState = new SurfaceState(f.state.dbPath, { refusalTick });
  const other = new DiscordGateway({ state: otherState, client: f.gateway.client,
    fetchHistory: f.gateway.fetchHistory, providers: f.gateway.providers });
  try {
    await f.gateway.start(f.secret);
    await other.start(f.secret);
    t.mock.timers.tick(MINUTE);
    await Promise.all([...f.gateway.inFlight, ...other.inFlight]);
    assert.equal(calls.length, 10);
    assert.equal(new Set(calls.map(call => call.id)).size, 10);
    t.mock.timers.tick(MINUTE);
    await Promise.all([...f.gateway.inFlight, ...other.inFlight]);
    assert.equal(calls.length, 20);
    assert.equal(new Set(calls.map(call => call.id)).size, 20);
    assert.deepEqual(f.dispatched, []);
    t.diagnostic(JSON.stringify({ requests: calls.length, refused: calls.length, unavailable: 50, dispatched: 0 }));
  } finally { await other.stop(); otherState.close(); }
});

test('wall-clock jumps do not refill the rolling request budget', async t => {
  const origin = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
  let elapsed = 0;
  const f = fixture(t, { refusalTick: () => elapsed });
  seed(f, 50);
  const calls = [];
  recordRequests(f, id => { calls.push({ id, elapsed }); throw denied(); });
  await f.gateway.start(f.secret);
  elapsed = MINUTE;
  t.mock.timers.tick(MINUTE);
  await settle(f);
  assert.equal(calls.length, 10);
  for (const difference of [-60 * MINUTE, 24 * 60 * MINUTE]) {
    t.mock.timers.setTime(origin + difference);
    await f.reopen();
    await f.gateway.start(f.secret);
    t.mock.timers.tick(0);
    await settle(f);
    assert.equal(calls.length, 10);
  }
  elapsed += MINUTE;
  t.mock.timers.tick(MINUTE);
  await settle(f);
  assert.equal(calls.length, 20);
  assert.deepEqual(f.dispatched, []);
  t.diagnostic(JSON.stringify({ requests: calls.length, refused: calls.length, unavailable: 50, dispatched: 0 }));
});

for (const full of [false, true]) {
  test(`a restarted clock expires ${full ? 'a full budget' : 'its own reservation'}`, async t => {
    let tick = 500 * MINUTE;
    const timeout = 30_000;
    const f = fixture(t, { refusalTick: () => tick });
    seed(f, full ? 11 : 1);
    const start = Date.now();
    for (let index = 0; index < (full ? 10 : 1); index++) {
      assert.ok(claimThreadRefusal(f.state, String(2000 + index), start, true, timeout, tick)?.id);
    }
    await f.reopen();
    const target = full ? '2010' : '2000';
    const now = start + 2 * MINUTE;
    tick = 0;
    const held = claimThreadRefusal(f.state, target, now, true, timeout, tick);
    assert.equal(held?.id, undefined);
    assert.equal(Boolean(held?.limited), full);
    assert.equal(held?.next, now + MINUTE + timeout);
    tick = MINUTE + timeout + 1;
    assert.ok(claimThreadRefusal(f.state, target, now + tick, true, timeout, tick)?.id,
      'the unused reservation window passed on the restarted clock');
  });
}

test('an idle tick saves a rebased budget once and the next idle tick writes nothing', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  let tick = 500 * MINUTE;
  const f = fixture(t, { refusalTick: () => tick });
  seed(f, 1);
  assert.ok(claimThreadRefusal(f.state, '2000', start, true, 30_000, tick)?.id);
  await f.reopen();
  tick = 0;
  t.mock.timers.setTime(start + 2 * MINUTE);
  const writes = () => Number(f.state.db.prepare('SELECT total_changes() AS total').get().total);
  await f.gateway.start(f.secret);
  const calls = f.calls.length;
  const before = writes();
  t.mock.timers.tick(0);
  await settle(f);
  const afterRebase = writes();
  tick = MINUTE;
  t.mock.timers.tick(MINUTE);
  await settle(f);
  const idleWrites = [afterRebase - before, writes() - afterRebase];
  t.diagnostic(JSON.stringify({ idleWrites, requests: f.calls.length - calls }));
  assert.equal(f.calls.length, calls);
  assert.deepEqual(idleWrites, [1, 0]);
});

test('a year-2100 next try cannot strand a thread and a negative count is removed', async t => {
  const origin = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
  const f = fixture(t, { refusalTick: () => Date.now() - origin });
  seed(f, 2);
  const edit = (thread, field, value) => f.state.db.prepare('UPDATE meta SET value=json_set(value, ?, ?) WHERE key=?')
    .run(`$.${field}`, value, `thread-access-refused:${thread}`);
  edit('2000', 'nextTryAt', Date.UTC(2100, 0));
  edit('2001', 'attempts', -1);
  const warnings = [];
  t.mock.method(console, 'warn', warning => warnings.push(warning));
  const calls = [];
  recordRequests(f, id => { calls.push(id); throw denied(); });
  await f.gateway.start(f.secret);
  t.mock.timers.tick(MINUTE);
  await settle(f);
  assert.deepEqual(calls, ['2000']);
  assert.equal(warnings.length, 1);
  assert.equal(f.state.getReadiness().refusedThreads.length, 1);
  assert.deepEqual(f.dispatched, []);
  t.diagnostic(JSON.stringify({ requests: 1, refused: 1, unavailable: 2, dispatched: 0 }));
});

test('500 threads refused together can recover after minute two without spending successes', async t => {
  const origin = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin });
  const f = fixture(t, { refusalTick: () => Date.now() - origin });
  seed(f, 500);
  let requests = 0;
  let refused = 0;
  const fetch = f.gateway.fetchHistory;
  f.gateway.fetchHistory = async (channel, options) => {
    if (channel.id === '1000') return fetch(channel, options);
    requests++;
    return [];
  };
  recordRequests(f, id => {
    requests++;
    if (Date.now() - origin < 2 * MINUTE) { refused++; throw denied(); }
    return { ...f.channels.get('2000'), id };
  });
  await f.gateway.start(f.secret);
  for (let minute = 1; minute <= 3; minute++) {
    t.mock.timers.tick(MINUTE);
    await settle(f);
  }
  const ready = f.state.listThreadEnrollments().filter(thread => thread.state === 'ready').length;
  t.diagnostic(JSON.stringify({ requests, refused, ready, dispatched: f.dispatched.length }));
  assert.equal(ready, 500);
  assert.equal(requests, 1010);
  assert.equal(refused, 10);
  assert.deepEqual(f.dispatched, []);
});
