'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Client, ChannelType, PermissionFlagsBits, Routes } = require('discord.js');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { createRefusedThreadRest, createRefusedThreadTransport } = require('../src/discord/refused-thread-transport');
const { assertPublicThread } = require('../src/discord/thread-enrollment');

const THREAD = '2000';
const MINUTE = 60_000;
const refusal = code => Object.assign(new Error('Discord refused access'), { status: 403, code });

async function advance(t, f, ms = 0) {
  await Promise.all([...f.gateway.inFlight]);
  t.mock.timers.tick(ms);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

async function begin(t, fault = { kind: 'history', id: THREAD, error: refusal(50001) }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  f.fail(fault);
  await f.gateway.start(f.secret);
  await advance(t, f);
  return f;
}

function post(f, id, live = false) {
  const message = f.message(id, THREAD);
  f.history.get(THREAD).push(message);
  if (live) f.gateway.boundMessage(message);
  return message;
}

function ids(f) {
  return f.dispatched.map(message => message.id);
}

function status(f) {
  return f.state.getReadiness().refusedThreads || [];
}

test('the running Gateway recovers a quiet thread at its stored minute after a 50001', async t => {
  const f = await begin(t);
  const since = new Date().toISOString();
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(status(f), [{ threadId: THREAD, reason: 'missing-access', refusedAt: since, attempts: 0,
    nextTryAt: new Date(Date.now() + MINUTE).toISOString(), recoverCommand: 'recover --intake-channel-id 2000' }]);
  post(f, '101');
  post(f, '102');
  const requests = f.calls.length;
  f.fail(null);
  await advance(t, f, MINUTE - 1);
  assert.equal(f.calls.length, requests);
  await advance(t, f, 1);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(ids(f), ['101', '102']);
  assert.deepEqual(status(f), []);
});

test('the qualifying trigger after a 50013 waits for history and is dispatched once', async t => {
  const f = await begin(t, { kind: 'history', id: THREAD, error: refusal(50013) });
  post(f, '101');
  post(f, '102');
  f.fail(null);
  const trigger = post(f, '103', true);
  assert.equal(f.state.getMessage(trigger.id), null);
  await advance(t, f);
  f.gateway.boundMessage(trigger);
  await advance(t, f);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(ids(f), ['101', '102', '103']);
});

test('a trigger arriving after reconcile committed still waits for older history', async t => {
  const f = await begin(t);
  post(f, '101');
  post(f, '102');
  f.fail(null);
  const intake = f.gateway.consumer.intakeMessage;
  let trigger;
  let earlyMessage;
  f.gateway.consumer.intakeMessage = async (...args) => {
    if (!trigger && args[2] !== null) {
      assert.equal(f.boundary(THREAD).state, 'pending');
      const active = new Set(f.gateway.inFlight);
      trigger = post(f, '103', true);
      await Promise.all([...f.gateway.inFlight].filter(work => !active.has(work)));
      earlyMessage = f.state.getMessage(trigger.id);
    }
    return intake(...args);
  };
  await advance(t, f, MINUTE);
  assert.equal(earlyMessage, null);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(ids(f), ['101', '102', '103']);
});

for (const scenario of [
  { name: 'one history omission', history: ['101', '102', '104'], live: ['103'] },
  { name: 'two history omissions', history: ['101', '102', '104'], live: ['103'], retry: true },
  { name: 'two missing live messages', history: ['101', '104'], live: ['103', '102'] },
  { name: 'live message older than the whole history result', history: ['102', '103', '104'], live: ['101'] },
  { name: 'Gateway restart before the read', history: ['101', '102', '104'], live: ['103'], restart: true }
]) {
  test(`refused thread restores held messages in order after ${scenario.name}`, { timeout: 10000 }, async t => {
    const f = await begin(t);
    for (const id of scenario.history) post(f, id);
    const live = scenario.live.map(id => f.message(id, THREAD));
    for (const event of live) f.gateway.boundMessage(event);
    await Promise.all([...f.gateway.inFlight]);
    assert.deepEqual(ids(f), []);
    if (scenario.restart) {
      await f.reopen();
      await f.gateway.start(f.secret);
    }
    if (scenario.retry) {
      f.fail({ kind: 'history', id: THREAD, after: '104', error: refusal(50001) });
      await advance(t, f, MINUTE);
      assert.deepEqual(ids(f), []);
      assert.equal(f.cursor(THREAD), '100');
    }
    f.fail(null);
    await advance(t, f, 2 * MINUTE);
    for (const event of live) f.gateway.boundMessage(event);
    await advance(t, f, MINUTE);
    assert.equal(f.cursor(THREAD), '104');
    assert.equal(f.boundary(THREAD).state, 'ready');
    assert.deepEqual(ids(f), ['101', '102', '103', '104']);
  });
}

for (const stage of ['lookup', 'history', 'finished']) {
  for (const access of ['refused', 'restored']) {
    test(`second Gateway starts during ${stage} with access ${access}`, { timeout: 10000 }, async t => {
      const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50001) });
      post(f, '101');
      f.fail(null);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const requests = [];
      const fetch = f.gateway.client.channels.fetch;
      const fetchHistory = f.gateway.fetchHistory;
      f.gateway.client.channels.fetch = async (id, opts) => {
        if (id !== THREAD || !opts?.force) return fetch(id, opts);
        requests.push('lookup');
        if (stage === 'lookup') { entered.resolve(); await release.promise; }
        if (access === 'refused' && stage !== 'history') throw refusal(50001);
        return fetch(id, opts);
      };
      f.gateway.fetchHistory = async (channel, options) => {
        if (channel.id !== THREAD) return fetchHistory(channel, options);
        requests.push('history');
        if (stage === 'history') { entered.resolve(); await release.promise; }
        if (access === 'refused') throw refusal(50001);
        return fetchHistory(channel, options);
      };
      const secondState = new SurfaceState(f.state.dbPath, { refusalTick: () => Date.now() });
      let overlappingLookups = 0;
      let complete = false;
      const secondClient = { ...f.gateway.client, channels: { fetch(id, opts) {
        if (id === THREAD && !complete) overlappingLookups++;
        return f.gateway.client.channels.fetch(id, opts);
      } } };
      const second = new DiscordGateway({ state: secondState, client: secondClient,
        fetchHistory, providers: f.gateway.providers });
      try {
        t.mock.timers.tick(MINUTE);
        if (stage === 'finished') {
          await advance(t, f);
          complete = true;
        } else {
          await entered.promise;
        }
        await second.start(f.secret);
        t.mock.timers.tick(0);
        await Promise.all([...second.inFlight]);
        assert.equal(overlappingLookups, 0);
        release.resolve();
        await advance(t, f);
        assert.equal(requests.filter(kind => kind === 'lookup').length, 1);
        assert.deepEqual(ids(f), access === 'refused' ? [] : ['101']);
        const budget = f.state.db.prepare('SELECT value FROM meta WHERE key=?').get('thread-refusal-budget');
        const refused = JSON.parse(budget.value).entries.length;
        assert.equal(refused, access === 'refused' ? 1 : 0);
        t.diagnostic(JSON.stringify({ stage, access, requests, refused, dispatched: ids(f) }));
      } finally {
        release.resolve();
        await advance(t, f);
        await second.stop();
        secondState.close();
      }
    });
  }
}

for (const detail of ['Changed display detail', '', 'Thread is locked']) {
  test(`stored refusal remains eligible with detail ${JSON.stringify(detail)}`, async t => {
    const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50001) });
    f.state.db.prepare('UPDATE thread_enrollments SET detail=? WHERE thread_id=?').run(detail, THREAD);
    assert.equal(status(f)[0]?.reason, 'missing-access');
    f.fail(null);
    await advance(t, f, MINUTE);
    assert.equal(f.boundary(THREAD).state, 'ready');
  });
}

test('50 posts coalesce and the next start respects the saved retry count', async t => {
  const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50013) });
  const requests = () => f.calls.filter(call => call.id === THREAD).length;
  const before = requests();
  for (let n = 101; n <= 150; n++) post(f, String(n), true);
  await advance(t, f);
  assert.equal(requests() - before, 1);
  assert.equal(status(f)[0].attempts, 1);
  assert.deepEqual(ids(f), []);
  await f.reopen();
  await f.gateway.start(f.secret);
  await advance(t, f, 0);
  assert.equal(requests() - before, 1);
  await advance(t, f, 2 * MINUTE);
  assert.equal(requests() - before, 2);
  assert.equal(status(f)[0].attempts, 2);
});

test('a manual-only or corrupt unavailable row makes no retry request', async t => {
  const f = await begin(t, { kind: 'history', id: THREAD, error: new Error('history parser failed') });
  const before = f.calls.length;
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(status(f), []);
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  f.state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(`thread-access-refused:${THREAD}`, '{');
  f.fail(null);
  await advance(t, f, MINUTE);
  assert.equal(f.calls.length, before);
  assert.deepEqual(status(f), []);
  assert.equal(warnings.length, 1);
  assert.equal(f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(`thread-access-refused:${THREAD}`), undefined);
});

test('status shows a refusal when an unrelated binding row is unreadable', async t => {
  const f = await begin(t);
  const channelId = '3000';
  f.state.bind({ ...f.state.getBinding('1000'), channelId,
    nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' });
  f.state.db.prepare('UPDATE bindings SET generation=? WHERE channel_id=?').run(9007199254740993n, channelId);
  const status = f.state.statusHistory({ all: true });
  assert.deepEqual(status.readiness.refusedThreads.map(record => record.threadId), [THREAD]);
  assert.equal(status.window.unreadable.find(row => row.read === 'binding').id, channelId);
});

test('a failed permission check retries, and locked events trigger no Discord request', async t => {
  const f = await begin(t);
  f.fail(null);
  const child = f.channels.get(THREAD);
  child.permissionsFor = () => ({ has: () => false });
  await advance(t, f, MINUTE);
  assert.equal(status(f)[0].reason, 'permission-check-failed');
  child.locked = true;
  child.permissionsFor = () => ({ has: () => true });
  const before = f.calls.length;
  post(f, '101', true);
  await advance(t, f);
  assert.equal(f.calls.length, before);
  await advance(t, f, 2 * MINUTE);
  assert.equal(status(f)[0].reason, 'locked');
  child.locked = false;
  child.archived = true;
  await advance(t, f, 4 * MINUTE);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(ids(f), ['101']);
});

for (const cachedRefusal of ['lock', 'permissions']) {
  test(`live custody survives cached ${cachedRefusal} after restart`, async t => {
    const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50001) });
    const child = f.channels.get(THREAD);
    if (cachedRefusal === 'lock') child.locked = true;
    else child.permissionsFor = () => ({ has: () => false });
    const requests = f.calls.length;
    post(f, '101');
    post(f, '103');
    f.gateway.boundMessage(f.message('102', THREAD));
    await advance(t, f);
    assert.equal(f.calls.length, requests);
    await f.reopen();
    await f.gateway.start(f.secret);
    child.locked = false;
    child.permissionsFor = () => ({ has: () => true });
    f.fail(null);
    await advance(t, f, MINUTE);
    assert.equal(f.cursor(THREAD), '103');
    assert.deepEqual(ids(f), ['101', '102', '103']);
  });
}

test('an observed 429 preserves the cooldown when the transport disconnects', async t => {
  const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50001) });
  const error = Object.assign(new Error('Discord rate limit at disconnect'), { recoveryKind: 'transport', retryAfterMs: 7 * MINUTE });
  Object.defineProperty(error, 'status', { get() {
    f.gateway.pauseConnection('simulated disconnect');
    return 429;
  } });
  f.fail({ kind: 'channel', id: THREAD, error });
  await advance(t, f, MINUTE);
  const [record] = status(f);
  assert.equal(record.reason, 'missing-access');
  assert.equal(record.attempts, 0);
  assert.equal(Date.parse(record.nextTryAt) - Date.now(), 7 * MINUTE);
});

test('a deleted thread drops the schedule and becomes inactive', async t => {
  const f = await begin(t);
  f.fail({ kind: 'channel', id: THREAD, error: Object.assign(new Error('gone'), { status: 404, code: 10003 }) });
  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).active, false);
  assert.deepEqual(status(f), []);
  const before = f.calls.length;
  await advance(t, f, MINUTE);
  assert.equal(f.calls.length, before);
});

for (const [kind, change] of [
  ['parent', child => { child.parentId = '9999'; }],
  ['guild', child => { child.guildId = 'other'; }],
  ['type', child => { child.type = 12; }]
]) {
  test(`a mismatched ${kind} is final for automatic return`, async t => {
    const f = await begin(t);
    f.fail(null);
    change(f.channels.get(THREAD));
    await advance(t, f, MINUTE);
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.deepEqual(status(f), []);
    const before = f.calls.length;
    await advance(t, f, MINUTE);
    assert.equal(f.calls.length, before);
  });
}

for (const [kind, change] of [
  ['unbind', f => f.state.unbind('1000')],
  ['rebind', f => f.state.rebind({ ...f.state.getBinding('1000'), nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' })]
]) {
  test(`${kind} clears the refusal before another Discord request`, async t => {
    const f = await begin(t);
    const threadRequests = () => f.calls.filter(call => call.id === THREAD).length;
    const before = threadRequests();
    change(f);
    await advance(t, f, MINUTE);
    assert.equal(threadRequests(), before);
    assert.deepEqual(status(f), []);
    assert.equal(f.boundary(THREAD).active, kind === 'rebind');
    assert.equal(f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(`thread-access-refused:${THREAD}`), undefined);
  });
}

test('a manual reconcile supersedes an automatic lookup and retains history custody', async t => {
  const f = await begin(t);
  f.fail(null);
  post(f, '101');
  const fetch = f.gateway.client.channels.fetch;
  const historyRequests = () => f.calls.filter(call => call.id === THREAD && call.kind === 'history').length;
  const before = historyRequests();
  f.gateway.client.channels.fetch = async (id, options) => {
    if (id === THREAD && options?.force) f.state.reconcileIntake(THREAD);
    return fetch(id, options);
  };
  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.deepEqual(ids(f), []);
  assert.deepEqual(status(f), []);
  assert.equal(f.cursor(THREAD), '100');
  assert.equal(historyRequests(), before);
  await f.gateway.recoverTransport('explicit test recover', f.gateway.lifecycleEpoch, [THREAD]);
  await f.gateway.reconcilePending(undefined, { readyOnly: true, channelIds: [THREAD] });
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(ids(f), ['101']);
});

test('a return that exceeds the first read bound leaves the existing history gap', async t => {
  const f = await begin(t);
  f.fail(null);
  for (let id = 99; id <= 111; id++) post(f, String(id));
  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'gap');
  assert.equal(f.cursor(THREAD), '110');
  assert.equal(f.state.getMessage('99'), null);
  assert.equal(f.state.getMessage('100'), null);
  assert.ok(f.state.getMessage('101'));
  assert.equal(f.state.getMessage('111'), null);
  assert.deepEqual(ids(f), []);
});

test('a second refusal during history retains the schedule and does not admit a partial page', async t => {
  const f = await begin(t);
  post(f, '101');
  post(f, '102');
  f.fail({ kind: 'history', id: THREAD, after: '101', error: refusal(50013) });
  await advance(t, f, MINUTE);
  assert.equal(status(f)[0].reason, 'missing-permissions');
  assert.equal(status(f)[0].attempts, 1);
  assert.equal(f.cursor(THREAD), '100');
  assert.equal(f.state.getMessage('101'), null);
  f.fail(null);
  await advance(t, f, 2 * MINUTE);
  assert.deepEqual(ids(f), ['101', '102']);
});

test('successful and refused passes alternate without carrying a prior episode into the next', async t => {
  const f = await begin(t, { kind: 'channel', id: THREAD, error: refusal(50001) });
  const before = f.calls.length;
  await advance(t, f, MINUTE);
  assert.equal(status(f)[0].attempts, 1);
  post(f, '101');
  f.fail(null);
  await advance(t, f, 2 * MINUTE);
  assert.deepEqual(ids(f), ['101']);

  f.fail({ kind: 'channel', id: THREAD, error: refusal(50013) });
  await f.gateway.recoverTransport('second refusal', f.gateway.lifecycleEpoch, [THREAD]);
  assert.equal(status(f)[0].attempts, 0);
  assert.equal(status(f)[0].reason, 'missing-permissions');
  post(f, '102');
  f.fail(null);
  await advance(t, f, MINUTE);
  assert.deepEqual(ids(f), ['101', '102']);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(status(f), []);
  t.diagnostic(JSON.stringify({ requests: f.calls.length - before, refused: 2, state: 'ready', dispatched: 2 }));
});

test('the SDK lookup uses fresh qualification and an abortable history request', async t => {
  const client = new Client({ intents: [] });
  client.user = { id: '999' };
  const binding = { channelId: '1000', guildId: '123' };
  const controller = new AbortController();
  const child = { id: THREAD, parentId: '1000', guildId: '123', type: ChannelType.PublicThread,
    locked: false, isThread: () => true, permissionsFor: () => ({ has: () => false }) };
  t.mock.method(client.channels, '_add', () => child);
  const rights = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.SendMessagesInThreads;
  const data = new Map([
    [Routes.channel(THREAD), { id: THREAD, type: ChannelType.PublicThread, guild_id: '123', parent_id: '1000', thread_metadata: { locked: false } }],
    [Routes.channel('1000'), { id: '1000', type: ChannelType.GuildText, guild_id: '123', permission_overwrites: [] }],
    [Routes.guild('123'), { id: '123', owner_id: '321', roles: [{ id: '123', permissions: rights.toString() }] }],
    [Routes.guildMember('123', '999'), { roles: [] }],
    [Routes.channelMessages(THREAD), []]
  ]);
  const requests = [];
  t.mock.method(client.rest, 'get', async (route, options) => {
    requests.push(route);
    assert.equal(options.signal, controller.signal);
    assert.ok(data.has(route), route);
    return data.get(route);
  });
  const transport = createRefusedThreadTransport({ client }, binding, controller.signal, () => controller.signal.throwIfAborted(), client.rest);
  const fresh = await transport.fetchChannel(THREAD);
  assert.doesNotThrow(() => assertPublicThread(fresh, binding, THREAD, client.user));
  assert.deepEqual(await transport.fetchHistory(fresh, { after: '100', limit: 100 }), []);
  assert.deepEqual(requests, [...data.keys()]);
  controller.abort();
  await assert.rejects(transport.fetchHistory(fresh, { after: '100', limit: 100 }), { name: 'AbortError' });
  assert.equal(requests.length, 5);
});

test('the refusal REST client sends one request when Discord replies 429', async () => {
  let requests = 0;
  const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0, makeRequest: async () => {
    requests++;
    if (requests > 1) return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ retry_after: 0.001 }), { status: 429, headers: { 'Retry-After': '0.001' } });
  } } });
  const rest = createRefusedThreadRest({ client, discordToken: 'disposable-test-token' });
  await assert.rejects(rest.get(Routes.channel(THREAD)), error => error.name.startsWith('RateLimitError'));
  assert.equal(requests, 1);
});

test('a known Discord rate limit schedules no SDK delay and sends no request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0 } });
  const rest = createRefusedThreadRest({ client, discordToken: 'disposable-test-token' });
  rest.globalRemaining = 0;
  rest.globalReset = Date.now() + MINUTE;
  const delay = t.mock.method(globalThis, 'setTimeout');
  const { signal } = new AbortController();
  const transport = createRefusedThreadTransport({ client }, { channelId: '1000', guildId: '123' }, signal, () => {}, rest);
  await assert.rejects(transport.fetchChannel(THREAD), /rate limit postponed the thread request/);
  assert.equal(delay.mock.callCount(), 0);
});

test('a failed reservation sends nothing, and a failed reconcile leaves both messages in history', async t => {
  const f = await begin(t);
  f.fail(null);
  post(f, '101');
  post(f, '102');
  const before = f.calls.length;
  f.state.db.exec(`CREATE TEMP TRIGGER fail_claim BEFORE INSERT ON meta WHEN NEW.key='thread-refusal-budget'
    BEGIN SELECT RAISE(ABORT, 'claim write failed'); END`);
  await assert.rejects(advance(t, f, MINUTE), /claim write failed/);
  assert.equal(f.calls.length, before);
  assert.equal(status(f)[0].attempts, 0);
  f.state.db.exec('DROP TRIGGER fail_claim');
  f.state.db.exec(`CREATE TEMP TRIGGER fail_return BEFORE INSERT ON receipts WHEN NEW.kind='thread-reconcile-requested'
    BEGIN SELECT RAISE(ABORT, 'return write failed'); END`);
  await advance(t, f, MINUTE);
  assert.ok(f.calls.length > before);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(status(f)[0].attempts, 1);
  assert.equal(f.cursor(THREAD), '100');
  assert.deepEqual(ids(f), []);
  f.state.db.exec('DROP TRIGGER fail_return');
  await advance(t, f, 2 * MINUTE);
  assert.deepEqual(ids(f), ['101', '102']);
});

test('stop cancels an in-flight lookup and a late response cannot advance the cursor', async t => {
  const f = await begin(t);
  const fetch = f.gateway.client.channels.fetch;
  let release;
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.gateway.client.channels.fetch = (id, options) => {
    if (id !== THREAD) return fetch(id, options);
    assert.equal(options.force, true);
    enter(options.signal);
    return new Promise(resolve => { release = resolve; });
  };
  t.mock.timers.tick(MINUTE);
  const signal = await entered;
  const stopped = f.gateway.stop();
  try { assert.equal(signal.aborted, true); }
  finally {
    release(f.channels.get(THREAD));
    await stopped;
  }
  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(f.cursor(THREAD), '100');
  assert.equal(status(f)[0].attempts, 1);
});
