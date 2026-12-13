'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { threadRefusalReason } = require('../src/discord/thread-enrollment');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');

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

function recordRequests(f, answer) {
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = async (id, options) => {
    if (id === '1000') return fetch(id, options);
    assert.equal(options?.force, true);
    return answer(id);
  };
  return () => { f.gateway.client.channels.fetch = fetch; };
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
    assert.equal(calls.length, { 1: 28, 50: 1400, 500: 12780 }[count]);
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
