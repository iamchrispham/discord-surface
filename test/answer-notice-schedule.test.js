'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

const root = process.cwd();
const { DiscordGateway, waitForRecoveryOperation } = require(join(root, 'src/discord'));
const { SurfaceState } = require(join(root, 'src/state'));
const { noticeWait } = require(join(root, 'src/state/notice-retries'));
const { storeRateLimitWait } = require(join(root, 'src/state/transport-receipts'));
const storeNoticeWait = (state, destination, dueAt, at, global) =>
  storeRateLimitWait(state, global ? { global } : { notice: destination }, { retryAfterMs: dueAt - at, at });
const { ChannelType } = require(require.resolve('discord.js', { paths: [root] }));
const { presentation, click, canonicalRoute, NATIVE_ID } = require(join(root, 'test/decision-state-fixture'));
const { startUnrecordedAnswerNotice, flushEndedAnswerNotices } = require(join(root, 'src/discord/unrecorded-answer-notice'));
const ending = require(join(root, 'dist/state/decision/ended-answer-notice'));
const START = 1_765_000_000_000;
const ID = '78101';
const TARGET = { interactionId: ID, threadId: '78111', parentChannelId: 'channel', guildId: 'guild' };

function diskPath() {
  const directory = mkdtempSync(join(tmpdir(), '739-disk-'));
  return join(directory, 'scratch.sqlite');
}

function setup(t, disk = null, binding = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const state = Object.assign(Object.create(SurfaceState.prototype), {
    db: new DatabaseSync(disk ?? ':memory:'), dbPath: disk ?? join(require('node:os').tmpdir(), 'memory-store-781.sqlite'),
    ordinaryHandoffPauses: new Set(), ordinaryHandoffPauseSnapshots: new Map()
  });
  if (disk) state.db.exec('PRAGMA journal_mode=PERSIST; PRAGMA busy_timeout=0');
  state.db.exec('PRAGMA foreign_keys = ON');
  state.createSchema();
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: join(require('node:os').tmpdir(), 'synthetic-secret') });
  state.bind({ channelId: 'channel', guildId: 'guild', provider: 'codex', nativeId: NATIVE_ID, workspace: root, ...binding }, { intakeCutoff: '100' });
  state.setBindingReadiness('channel', 'ready');

  const events = { posts: [], fetches: [], logs: [], gateways: [] };
  const parent = {
    messages: { async fetch() { return []; } },
    id: 'channel', guildId: 'guild', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    async send(payload) {
      events.posts.push({ at: Date.now() - START, content: payload.content, mentions: payload.allowedMentions });
      return events.send ? events.send(payload) : { id: 'posted-781' };
    }
  };
  function createGateway(gatewayState = state) {
    const gateway = new DiscordGateway({ state: gatewayState, providers: {}, logger: line => events.logs.push(line), client: {
      user: { id: 'bot' }, on() {}, off() {}, async login() {}, async destroy() {}, channels: {
        async fetch(id, options) {
          events.fetches.push({ id, at: Date.now() - START });
          return events.lookup ? events.lookup(id, options) : parent;
        }
      }
    } });
    gateway.started = gateway.ready = gateway.transportReady = true;
    events.gateways.push(gateway);
    return gateway;
  }
  t.after(async () => {
    for (const gateway of events.gateways) await gateway.stop();
    state.close();
  });
  return { state, events, parent, createGateway };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
async function idle(...gateways) {
  await turn();
  await Promise.all(gateways.flatMap(gateway => [...gateway.inFlight]));
  await turn();
}
async function tick(t, ms, ...gateways) {
  t.mock.timers.tick(ms);
  await idle(...gateways);
}

const sendEnding = (gateway, options) => flushEndedAnswerNotices(gateway, waitForRecoveryOperation, options);
const describe = (t, data) => t.diagnostic(JSON.stringify(data));

function failedClick(state) {
  const binding = state.getBinding('channel');
  state.enrollThread({ threadId: TARGET.threadId, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
  const input = presentation(state, { channelId: TARGET.threadId, binding, canonicalRoute: canonicalRoute(root, '781'), content: 'synthetic question' });
  assert.equal(state.registerDecisionPresentation(input).created, true);
  state.recordDecisionPresentationOutcome(input.presentationId, 'sent', 'question-message');
  const answer = click(state, { interactionId: ID, channelId: TARGET.threadId, messageId: 'question-message',
    presentationId: input.presentationId });
  assert.equal(state.admitDecisionClickAndBeginCallback(answer).accepted, true);
  state.recordDecisionCallbackOutcome(ID, 'sent');
  state.retireDeletedThread(TARGET.threadId);
  const work = state.listDecisionRecoveryClicks().retired[0];
  state.recordDeletedAnswerFailure(work, 'unavailable', START - 61000);
  return work.click;
}

const { recordEndedAnswerInTransaction } = require(join(root, 'dist/state/decision/ended-answer-notice'));
const FIRST = 'unrecorded-decision-answer-notice:';
const ENDING = 'ended-decision-answer:';
const GAP = 60_000;
const HOUR = 3_600_000;
const postKinds = events => events.posts.map(post => post.content.includes('was dropped') ? 'ending' : 'first');
const stored = (state, kind) => JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?')
  .get((kind === 'first' ? FIRST : ENDING) + ID)?.value ?? 'null');
const send = (kind, gateway, click) => kind === 'first'
  ? startUnrecordedAnswerNotice(gateway, click, Date.now(), undefined, waitForRecoveryOperation)
  : sendEnding(gateway, { retry: true });

function secondConnection(state) {
  const db = new DatabaseSync(state.dbPath);
  db.exec('PRAGMA journal_mode=PERSIST; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON');
  return Object.assign(Object.create(SurfaceState.prototype), { db, dbPath: state.dbPath,
    ordinaryHandoffPauses: new Set(), ordinaryHandoffPauseSnapshots: new Map() });
}

function limit() {
  return Object.assign(new Error('fixture 429'), { status: 429, retry_after: 1, global: true });
}

async function boot(t, createGateway) {
  const gateway = createGateway();
  const dir = mkdtempSync(join(tmpdir(), '739-boot-'));
  const secret = join(dir, 'synthetic-secret');
  writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  t.mock.method(gateway, 'registerApplicationCommand', async () => {});
  t.mock.method(gateway, 'recoverTransport', async () => {
    gateway.ready = true;
    return { ready: true, state: 'ready' };
  });
  await gateway.start(secret);
  await idle(gateway);
  return gateway;
}

test('a first notice still owed after its binding recovers without a reconnect', async t => {
  const { state, parent, events, createGateway } = setup(t);
  const click = failedClick(state);
  const gateway = createGateway();
  const binding = state.getBinding('channel');
  events.lookup = async () => {
    state.setBindingReadiness('channel', 'recovering', 'fixture pause', binding);
    return parent;
  };
  send('first', gateway, click);
  await idle(gateway);
  assert.equal(stored(state, 'first')?.tries, 0);
  state.setBindingReadiness('channel', 'ready', null, binding);
  assert.equal(state.getBinding('channel').generation, binding.generation);
  events.lookup = null;
  await tick(t, GAP, gateway);
  await tick(t, GAP, gateway);
  describe(t, { posts: postKinds(events), status: stored(state, 'first')?.state, tries: stored(state, 'first')?.tries });
  assert.deepEqual(postKinds(events), ['first']);
});

test('readiness restored on another connection wakes the first notice within a minute', async t => {
  const { state, events, parent, createGateway } = setup(t, diskPath());
  const click = failedClick(state);
  const gateway = createGateway();
  const other = secondConnection(state);
  t.after(() => other.close());
  const binding = state.getBinding('channel');
  events.lookup = async () => {
    state.setBindingReadiness('channel', 'recovering', 'fixture pause', binding);
    return parent;
  };
  send('first', gateway, click);
  await idle(gateway);
  assert.equal(stored(state, 'first').tries, 0);
  assert.equal(other.setBindingReadiness('channel', 'ready', null, binding)?.readiness, 'ready');
  events.lookup = null;
  await tick(t, GAP - 1, gateway);
  assert.deepEqual(postKinds(events), []);
  await tick(t, 1, gateway);
  assert.deepEqual(postKinds(events), ['first']);
  assert.equal(events.posts[0].at, GAP);
});

for (const definite of [false, true]) {
  test(`five ${definite ? 'definite' : 'transient'} parent lookup failures preserve the ending notice budget`, async t => {
    const { state, events, createGateway } = setup(t);
    const click = failedClick(state);
    state.unbind('channel');
    const gateway = createGateway();
    const failures = definite ? Array.from({ length: 5 }, () => ({ status: 404 })) : [
      { status: 503 }, { code: 'ECONNRESET' }, { recoveryKind: 'deadline' }, { cause: { code: 'ETIMEDOUT' } }, {}
    ];
    events.lookup = () => { throw Object.assign(new Error('parent lookup failed'), failures[events.fetches.length - 1]); };
    send('ending', gateway, click);
    await idle(gateway);
    for (let i = 0; i < 4; i++) await tick(t, GAP, gateway);
    assert.equal(events.fetches.length, 5);
    assert.equal(events.posts.length, 0);
    assert.equal(stored(state, 'ending').tries, definite ? 5 : 0);
    events.lookup = null;
    await tick(t, GAP, gateway);
    assert.deepEqual(postKinds(events), definite ? [] : ['ending']);
    assert.equal(stored(state, 'ending').notice, definite ? 'exhausted' : 'posted');
    assert.equal(stored(state, 'ending').tries, definite ? 5 : 1);
    assert.equal(events.logs.filter(line => line.includes('after five tries')).length, definite ? 1 : 0);
  });
}

for (const record of ['first failure', 'first reservation', 'ending']) {
  test(`an unreadable ${record} arms no notice wake`, async t => {
    const { state, events, createGateway } = setup(t);
    const click = failedClick(state);
    if (record === 'ending') {
      state.unbind('channel');
      state.db.prepare("UPDATE meta SET value=json_set(value,'$.endedAt','invalid') WHERE key=?").run(ENDING + ID);
      assert.equal(ending.listEndedAnswers(state).length, 0);
    } else if (record === 'first reservation') {
      state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(FIRST + ID, JSON.stringify({
        binding: { ...click.binding, nativeId: null }, state: 'retrying', tries: 0, attemptedAt: START - 1
      }));
    } else {
      state.db.prepare("UPDATE meta SET value=json_set(value,'$.failedTries',-1) WHERE key=?")
        .run('deleted-decision-answer-failure:' + ID);
    }
    const gateway = createGateway();
    const timer = setTimeout;
    const delays = [];
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (new Error().stack.includes('/answer-notice-scheduler.js:')) delays.push(delay);
      return timer(callback, delay, ...args);
    });
    send(record === 'ending' ? 'ending' : 'first', gateway, click);
    await idle(gateway);
    for (let i = 0; i < 4; i++) await tick(t, 1, gateway);
    assert.deepEqual(delays, []);
    assert.deepEqual(events.fetches, []);
  });
}

test('a repeatedly declined claim cannot wake twice in one second', async t => {
  const { state, events, createGateway } = setup(t);
  const click = failedClick(state);
  const gateway = createGateway();
  const getBinding = state.getBinding.bind(state);
  const lookup = t.mock.method(state, 'getBinding', id => ({ ...getBinding(id), readiness: 'recovering' }));
  const timer = setTimeout;
  const wakes = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (!new Error().stack.includes('/answer-notice-scheduler.js:')) return timer(callback, delay, ...args);
    return timer((...given) => { wakes.push(Date.now() - START); return callback(...given); }, delay, ...args);
  });
  send('first', gateway, click);
  await idle(gateway);
  for (let i = 0; i < 4; i++) await tick(t, 1, gateway);
  assert.deepEqual(wakes, [1]);
  await tick(t, 996, gateway);
  assert.deepEqual(wakes, [1]);
  lookup.mock.restore();
  await tick(t, 1, gateway);
  assert.deepEqual(wakes, [1, 1001]);
  assert.deepEqual(postKinds(events), ['first']);
});

for (const kind of ['first', 'ending']) {
  test(`${kind} retries an unsaved result after the scratch store recovers`, async t => {
    const { state, events, parent, createGateway } = setup(t, diskPath());
    const click = failedClick(state);
    if (kind === 'ending') state.unbind('channel');
    const gateway = createGateway();
    const other = secondConnection(state);
    t.after(() => other.close());
    events.lookup = async () => {
      other.db.exec('BEGIN EXCLUSIVE');
      if (kind === 'first') {
        ++gateway.connectionEpoch;
        return parent;
      }
      throw Object.assign(new Error('unavailable parent'), { status: 404 });
    };
    send(kind, gateway, click);
    await idle(gateway);
    assert.ok(events.logs.some(line => line.includes('database is locked')));
    other.db.exec('ROLLBACK');
    describe(t, { before: stored(state, kind), posts: postKinds(events) });
    assert.equal(kind === 'first' ? stored(state, kind)?.state : stored(state, kind)?.notice,
      kind === 'first' ? 'reserved' : 'pending');
    events.lookup = null;
    await tick(t, GAP, gateway);
    await tick(t, GAP, gateway);
    assert.deepEqual(postKinds(events), [kind]);
    describe(t, { after: stored(state, kind), postTimes: events.posts.map(post => post.at) });
  });

  test(`${kind} definite 429 remains owed across stop when its result cannot be saved`, async t => {
    const { state, events, createGateway } = setup(t, diskPath());
    const click = failedClick(state);
    if (kind === 'ending') state.unbind('channel');
    const gateway = createGateway();
    const other = secondConnection(state);
    t.after(() => other.close());
    events.send = async () => {
      other.db.exec('BEGIN EXCLUSIVE');
      throw limit();
    };
    send(kind, gateway, click);
    await idle(gateway);
    assert.ok(events.logs.some(line => line.includes('database is locked')));
    other.db.exec('ROLLBACK');
    await gateway.stop();
    events.send = null;
    const replacement = await boot(t, createGateway);
    if (kind === 'first') send(kind, replacement, click);
    await idle(replacement);
    await tick(t, GAP, replacement);
    await tick(t, GAP, replacement);
    describe(t, { posts: postKinds(events), attempts: events.posts.map(post => post.at), row: stored(state, kind) });
    assert.equal(events.posts.length, 2, 'expected initial refused attempt and next-run successful attempt');
  });
}

test('stop saves a known ending refusal for a fresh store connection', async t => {
  const { state, events, createGateway } = setup(t, diskPath());
  const click = failedClick(state);
  state.unbind('channel');
  const gateway = createGateway();
  const locker = secondConnection(state);
  t.after(() => locker.close());
  events.send = () => {
    locker.db.exec('BEGIN EXCLUSIVE');
    throw limit();
  };
  send('ending', gateway, click);
  await idle(gateway);
  assert.equal(events.posts.length, 1);
  assert.ok(events.logs.some(line => line.includes('database is locked')));
  locker.db.exec('ROLLBACK');
  await gateway.stop();

  const reopened = secondConnection(state);
  t.after(() => reopened.close());
  assert.deepEqual([stored(reopened, 'ending').notice, stored(reopened, 'ending').tries], ['retrying', 1]);
  events.send = null;
  const replacement = await boot(t, () => createGateway(reopened));
  await tick(t, GAP, replacement);
  assert.deepEqual(postKinds(events), ['ending', 'ending']);
  assert.equal(stored(reopened, 'ending').notice, 'posted');
});

test('first notice can be retried after stop when the pre-POST refund was refused', async t => {
  const { state, events, parent, createGateway } = setup(t, diskPath());
  const click = failedClick(state);
  const gateway = createGateway();
  const other = secondConnection(state);
  t.after(() => other.close());
  events.lookup = async () => {
    ++gateway.connectionEpoch;
    other.db.exec('BEGIN EXCLUSIVE');
    return parent;
  };
  send('first', gateway, click);
  await idle(gateway);
  assert.ok(events.logs.some(line => line.includes('database is locked')));
  other.db.exec('ROLLBACK');
  await gateway.stop();
  events.lookup = null;
  const replacement = await boot(t, createGateway);
  await replacement.startDecisionRecovery(undefined, null, true);
  send('first', replacement, click);
  await idle(replacement);
  await tick(t, GAP, replacement);
  await tick(t, GAP, replacement);
  describe(t, { posts: postKinds(events), state: stored(state, 'first')?.state, tries: stored(state, 'first')?.tries });
  assert.deepEqual(postKinds(events), ['first']);
});
function sqlMeter(t, state) {
  let metric = {};
  const prepare = state.db.prepare.bind(state.db);
  const exec = state.db.exec.bind(state.db);
  const reset = () => { metric = { sql: 0, rows: 0, waitReads: 0, endingRows: 0 }; };
  reset();
  t.mock.method(state.db, 'exec', sql => { metric.sql++; return exec(sql); });
  t.mock.method(state.db, 'prepare', sql => {
    const statement = prepare(sql);
    return new Proxy(statement, { get(target, name) {
      if (!['get', 'all', 'run'].includes(name)) return Reflect.get(target, name);
      return (...args) => {
        metric.sql++;
        const result = target[name](...args);
        if (name === 'all') metric.rows += result.length;
        if (name === 'get' && result !== undefined) metric.rows++;
        if (sql.includes('SELECT MAX(CAST(value AS INTEGER))')) metric.waitReads++;
        if (sql.startsWith('SELECT key,value FROM meta WHERE key GLOB') && args[0] === ENDING + '*') metric.endingRows += result.length;
        return result;
      };
    } });
  });
  return { reset, take: () => ({ ...metric }) };
}

test('one retired click reads the same number of rows with one or 500 settled endings', async t => {
  const rows = [];
  for (const size of [1, 500]) {
    await t.test(`${size} settled endings`, async t => {
      const { state, createGateway } = setup(t);
      const owed = failedClick(state);
      state.setBindingReadiness(TARGET.parentChannelId, 'recovering');
      const gateway = createGateway();
      const insert = state.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      state.transaction(() => {
        for (let count = 0; count < size; count++) {
          const interactionId = `779-settled-${count}`;
          insert.run(ENDING + interactionId, JSON.stringify({ ...TARGET, interactionId, notice: 'posted', tries: 1, endedAt: START }));
        }
      });
      assert.deepEqual(state.listDecisionRecoveryClicks().retired.map(item => item.click.interactionId), [owed.interactionId]);
      const meter = sqlMeter(t, state);
      await gateway.startDecisionRecovery(undefined, null, true);
      await idle(gateway);
      rows.push(meter.take().rows);
    });
  }
  t.diagnostic(JSON.stringify({ endings: [1, 500], rows }));
  assert.ok(rows[0] > 0);
  assert.equal(rows[1], rows[0]);
});

for (const count of [1, 50, 500]) {
  test(`start, recovery pass and a single due wake with ${count} settled endings`, async t => {
    const { state, events, createGateway } = setup(t);
    const insert = state.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    state.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = `739-settled-${i}`;
        insert.run(ENDING + id, JSON.stringify({ ...TARGET, interactionId: id, notice: 'posted', tries: 1, endedAt: START }));
      }
      insert.run(ENDING + ID, JSON.stringify({
        ...TARGET, notice: 'retrying', tries: 1, endedAt: START, retryAt: START + GAP
      }));
    });
    const meter = sqlMeter(t, state);
    const gateway = await boot(t, createGateway);
    const startCost = meter.take();
    meter.reset();
    await gateway.startDecisionRecovery(undefined, null, true);
    await idle(gateway);
    const passCost = meter.take();
    meter.reset();
    await tick(t, GAP, gateway);
    const wakeCost = meter.take();
    describe(t, { settled: count, startCost, passCost, wakeCost });
    assert.deepEqual(postKinds(events), ['ending']);
    for (const cost of [startCost, passCost, wakeCost]) assert.equal(cost.endingRows, 0);
  });

  test(`start, recovery pass and one wake with ${count} retrying endings, one due at the wake`, async t => {
    const { state, parent, events, createGateway } = setup(t);
    const insert = state.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)');
    state.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = `781-cost-${i}`;
        const retryAt = START + (i === 0 ? GAP : HOUR * 2);
        insert.run(ENDING + id, JSON.stringify({ ...TARGET, interactionId: id, notice: 'retrying', tries: 1, endedAt: START, retryAt }));
      }
    });
    const meter = sqlMeter(t, state);
    const gateway = await boot(t, createGateway);
    const startCost = meter.take();
    meter.reset();
    await gateway.startDecisionRecovery(undefined, null, true);
    await idle(gateway);
    const passCost = meter.take();
    await tick(t, 0, gateway);
    meter.reset();
    await tick(t, GAP, gateway);
    const wakeCost = meter.take();
    describe(t, { count, startCost, passCost, wakeCost, posts: postKinds(events) });
    assert.equal(parent.id, 'channel');
    assert.deepEqual(postKinds(events), ['ending']);
    assert.equal(startCost.waitReads, 0, 'no per-notice read expected when all retries are future-dated');
  });

  test(`start, recovery pass and wake with ${count} pending endings inside the same global wait`, async t => {
    const { state, events, createGateway } = setup(t);
    state.transaction(() => {
      for (let i = 0; i < count; i++) {
        recordEndedAnswerInTransaction(state, { ...TARGET, interactionId: `781-pending-${i}` }, START);
      }
    });
    storeNoticeWait(state, 'channel', START + HOUR, START, true);
    const meter = sqlMeter(t, state);
    const gateway = await boot(t, createGateway);
    const startCost = meter.take();
    meter.reset();
    await gateway.startDecisionRecovery(undefined, null, true);
    await idle(gateway);
    const passCost = meter.take();
    await tick(t, 0, gateway);
    meter.reset();
    await tick(t, GAP, gateway);
    const beforeExpiry = meter.take();
    const clock = Date.now();
    meter.reset();
    await tick(t, START + HOUR - clock, gateway);
    const expiryCost = meter.take();
    describe(t, { pending: count, startCost, passCost, beforeExpiry, expiryCost, posts: events.posts.length });
    assert.equal(events.posts.length, count);
    assert.equal(passCost.waitReads, 0, 'no per-row reads expected for pending notices inside the same active wait');
  });
}
for (const [scenario, expectedWakes] of Object.entries({
  'offline with debt': 60, 'offline with no debt': 0, 'paused binding at due time': 60, 'hour-long rate limit': 1, 'idle': 0
})) {
  test(`one hour of timer behavior ${scenario}`, async t => {
    const { state, events, createGateway } = setup(t);
    const gateway = createGateway();
    const click = scenario === 'offline with no debt' || scenario === 'idle' ? null : failedClick(state);
    const timer = setTimeout;
    let wakes = 0;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (!/\/(notice-retry-schedule|answer-notice-scheduler)\.js:/.test(new Error().stack)) return timer(callback, delay, ...args);
      return timer((...given) => { wakes++; return callback(...given); }, delay, ...args);
    });
    if (scenario.startsWith('offline')) {
      gateway.setTransportReady(false);
      if (click) send('first', gateway, click);
      else await gateway.startDecisionRecovery(undefined, null, true);
    } else if (scenario === 'paused binding at due time') {
      storeNoticeWait(state, 'channel', START + GAP, START, false);
      send('first', gateway, click);
      state.setBindingReadiness('channel', 'recovering');
      await idle(gateway);
    } else if (click) {
      storeNoticeWait(state, 'channel', START + HOUR, START, true);
      send('first', gateway, click);
    } else {
      await gateway.startDecisionRecovery(undefined, null, true);
    }
    for (let i = 0; i < 60; i++) await tick(t, GAP, gateway);
    describe(t, { scenario, wakes, attempts: events.posts.map(post => post.at) });
    assert.equal(wakes, expectedWakes);
  });
}

for (const kind of ['first', 'ending']) {
  test(`${kind} notice sleeps until an hour-long 429 after a timed wake`, async t => {
    const { state, events, createGateway } = setup(t);
    const click = failedClick(state);
    if (kind === 'ending') state.unbind('channel');
    const gateway = createGateway();
    const timer = setTimeout;
    let wakes = 0;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (!/\/(notice-retry-schedule|answer-notice-scheduler)\.js:/.test(new Error().stack)) return timer(callback, delay, ...args);
      return timer((...given) => { wakes++; return callback(...given); }, delay, ...args);
    });
    storeNoticeWait(state, 'channel', START + 1000, START, false);
    events.send = async () => {
      if (events.posts.length === 1) throw Object.assign(limit(), { retry_after: 3600 });
      return { id: 'posted' };
    };
    send(kind, gateway, click);
    await tick(t, 1000, gateway);
    assert.equal(noticeWait(state, 'unrelated-channel'), START + 1000 + HOUR);
    const firstWake = wakes;
    const meter = sqlMeter(t, state);
    for (let i = 0; i < 59; i++) await tick(t, GAP, gateway);
    const prematureWakes = wakes - firstWake;
    const prematureSql = meter.take();
    await tick(t, GAP, gateway);
    describe(t, { kind, prematureWakes, prematureSql, postTimes: events.posts.map(post => post.at) });
    assert.deepEqual(events.posts.map(post => post.at), [1000, 3_601_000]);
    assert.equal(prematureWakes, 0);
  });
}

test('an unbind committed after authorization yields the first notice followed by the ending', async t => {
  const { state, events, createGateway } = setup(t, diskPath());
  const click = failedClick(state);
  const gateway = createGateway();
  gateway.client.rest = {};
  gateway.discordToken = 'fixture-token';
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    assert.equal(request.method, 'POST');
    events.posts.push(JSON.parse(request.body));
    return Response.json({ id: 'posted-739' });
  });
  const other = secondConnection(state);
  t.after(() => other.close());
  const permission = gateway.historyPermission.bind(gateway);
  const exec = state.db.exec.bind(state.db);
  let authorized = false;
  let inAuthorization = false;
  t.mock.method(gateway, 'historyPermission', (...args) => {
    inAuthorization = true;
    return permission(...args);
  });
  t.mock.method(state.db, 'exec', sql => {
    const result = exec(sql);
    if (sql === 'COMMIT' && inAuthorization && !authorized) {
      authorized = true;
      assert.equal(other.unbind('channel'), true);
    }
    return result;
  });
  send('first', gateway, click);
  await idle(gateway);
  assert.equal(authorized, true);
  assert.deepEqual(postKinds(events), ['first']);
  gateway.answerNotices.changed();
  await idle(gateway);
  await tick(t, 0, gateway);
  assert.deepEqual(postKinds(events), ['first', 'ending']);
});

for (const kind of ['first', 'ending']) {
  test(`${kind} retrying with four refusals stops after the fifth`, async t => {
    const { state, events, createGateway } = setup(t);
    const click = failedClick(state);
    if (kind === 'ending') state.unbind('channel');
    const gateway = createGateway();
    events.send = () => { throw Object.assign(new Error('refusal at the limit'), { status: 403 }); };
    send(kind, gateway, click);
    await idle(gateway);
    const key = (kind === 'first' ? FIRST : ENDING) + ID;
    state.db.prepare('UPDATE meta SET value=json_set(value, \'$.tries\', 4) WHERE key=?').run(key);
    await tick(t, GAP, gateway);
    await tick(t, GAP, gateway);
    assert.equal(events.posts.length, 2);
    assert.equal(stored(state, kind)?.[kind === 'first' ? 'state' : 'notice'], 'exhausted');
    assert.equal(stored(state, kind)?.tries, 5);
  });
  for (const initial of ['initial', 'retrying']) {
    for (const block of ['offline', 'lookup', 'refused', 'destination', 'global']) {
      test(`${kind} ${initial} keeps a next try after ${block} without another pass`, async t => {
        const { state, events, createGateway } = setup(t);
        const click = failedClick(state);
        if (kind === 'ending') state.unbind('channel');
        const gateway = createGateway();
        let successful = 0;
        if (initial === 'retrying') {
          events.send = () => { throw Object.assign(new Error('first refusal'), { status: 403 }); };
          send(kind, gateway, click);
          await idle(gateway);
          assert.equal(stored(state, kind)?.tries, 1);
          events.posts.length = 0;
        }
        if (block === 'offline') gateway.setTransportReady(false);
        if (block === 'lookup') {
          events.lookup = () => { throw Object.assign(new Error('parent missing'), { status: 404 }); };
        }
        let firstPost = true;
        events.send = () => {
          if (firstPost) {
            firstPost = false;
            if (block === 'refused') throw Object.assign(new Error('definite refusal'), { status: 403 });
            if (block === 'destination' || block === 'global') {
              throw Object.assign(limit(), { global: block === 'global' });
            }
          }
          successful++;
          return { id: 'successful-739' };
        };
        if (initial === 'initial') {
          send(kind, gateway, click);
          await idle(gateway);
        } else if (block !== 'offline') {
          await tick(t, GAP, gateway);
        }
        assert.equal(successful, 0);
        gateway.transportReady = true;
        events.lookup = null;
        await tick(t, GAP, gateway);
        await tick(t, GAP, gateway);
        assert.equal(successful, 1);
        assert.equal(stored(state, kind)?.[kind === 'first' ? 'state' : 'notice'], 'posted');
      });
    }
  }
}

for (const kind of ['first', 'ending']) {
  for (const global of [false, true]) {
    test(`${kind} POST observes a ${global ? 'global' : 'destination'} wait added before final authorization`, async t => {
      const { state, events, createGateway } = setup(t, diskPath());
      const click = failedClick(state);
      if (kind === 'ending') state.unbind('channel');
      const gateway = createGateway();
      const other = secondConnection(state);
      t.after(() => other.close());
      let checkedParent = false;
      let wrote = false;
      const permission = gateway.historyPermission.bind(gateway);
      t.mock.method(gateway, 'historyPermission', (...args) => {
        checkedParent = true;
        return permission(...args);
      });
      const exec = state.db.exec.bind(state.db);
      t.mock.method(state.db, 'exec', sql => {
        if (!wrote && checkedParent && sql === 'BEGIN IMMEDIATE') {
          wrote = true;
          storeNoticeWait(other, 'channel', START + 1000, START, global);
        }
        return exec(sql);
      });
      send(kind, gateway, click);
      await idle(gateway);
      assert.equal(wrote, true);
      const before = events.posts.map(post => post.at);
      await tick(t, 1000, gateway);
      describe(t, { kind, global, before, after: events.posts.map(post => post.at) });
      assert.deepEqual(events.posts.map(post => post.at), [1000]);
    });
  }
}


test('failed startup clears the armed answer notice wake and the next start finds the debt', async t => {
  const { state, events, createGateway } = setup(t);
  state.transaction(() => recordEndedAnswerInTransaction(state, TARGET, START));
  storeNoticeWait(state, 'channel', START + 1000, START, false);
  const timer = setTimeout;
  let wakes = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (!new Error().stack.includes('/answer-notice-scheduler.js:')) return timer(callback, delay, ...args);
    return timer((...given) => { wakes++; return callback(...given); }, delay, ...args);
  });

  const gateway = createGateway();
  const secret = join(mkdtempSync(join(tmpdir(), '739-failed-start-')), 'discord.env');
  writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  t.mock.method(gateway, 'registerApplicationCommand', async () => {});
  t.mock.method(gateway, 'recoverTransport', async () => ({ ready: true, state: 'ready' }));
  const flush = t.mock.method(gateway, 'flushLegacyParentReconciliation', () => {
    throw new Error('late startup failed');
  });
  await assert.rejects(gateway.start(secret), /late startup failed/);
  await tick(t, 1000, gateway);
  assert.deepEqual([wakes, stored(state, 'ending').notice, postKinds(events)], [0, 'pending', []]);
  flush.mock.restore();
  await gateway.start(secret);
  await idle(gateway);
  assert.deepEqual(postKinds(events), ['ending']);
});
