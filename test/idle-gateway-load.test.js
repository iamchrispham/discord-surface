'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { REACTION, recordNativeAcknowledgment } = require('../src/acknowledgment');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, CodexProvider, observeSubmitted, waitForReply } = require('../src/native');
const { createRuntimeLifecycle } = require('../src/cli/runtime-lifecycle');
const { SurfaceState } = require('../src/state');
const { channelId, createIdleStore, EPOCH, nativeId, seedLiveWaitingShape } = require('./helpers/idle-gateway-store');
const { idleGatewayOptions } = require('./helpers/idle-gateway-client');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POLL = 100;
const WATCH_SETTLE = 50;
const flush = () => new Promise(resolve => setImmediate(resolve));

function countSql(t, db) {
  const executions = new Map();
  const preparations = new Map();
  const increment = (counts, sql) => counts.set(sql, (counts.get(sql) ?? 0) + 1);
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (text, ...args) => {
    const sql = text.trim().replace(/\s+/g, ' ');
    increment(preparations, sql);
    const statement = prepare(text, ...args);
    for (const method of ['get', 'all', 'run', 'iterate']) {
      const execute = statement[method].bind(statement);
      statement[method] = (...params) => {
        increment(executions, sql);
        return execute(...params);
      };
    }
    return statement;
  });
  return {
    executions, preparations,
    reset() { executions.clear(); preparations.clear(); }
  };
}

async function start(t, shape, transport = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-760-idle-'));
  const { state, secretFile } = createIdleStore(dir, shape);
  const live = shape.liveWaiting ? seedLiveWaitingShape(state, dir) : null;
  let storeChanged;
  t.mock.method(fs, 'watch', (_dir, listener) => {
    const watcher = new EventEmitter();
    watcher.close = () => {};
    storeChanged = () => listener('change', path.basename(state.dbPath));
    return watcher;
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: EPOCH });
  const set = globalThis.setTimeout;
  const timers = { fired: 0 };
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => set(() => {
    timers.fired++;
    return callback(...args);
  }, delay));
  const sql = countSql(t, state.db);
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (transport.fetch) return transport.fetch(url, request);
    unexpected.push(String(url));
    throw new Error('Unexpected simulated transport call');
  });
  const { channel, client, options } = idleGatewayOptions({ ...transport, state });
  const observers = new Map();
  if (live) {
    const codex = new CodexProvider({ root: dir, run: async () => assert.fail('unexpected native process') });
    const claude = new ClaudeProvider({ waitForReply: (id, options) => waitForReply(state, id, options),
      post: async () => assert.fail('unexpected native socket') });
    for (const [name, provider] of Object.entries({ codex, claude })) {
      const observe = provider.observe.bind(provider);
      t.mock.method(provider, 'observe', (...args) => {
        observers.set(name, (observers.get(name) ?? 0) + 1);
        return observe(...args);
      });
      t.mock.method(provider, 'dispatch', transport.dispatch);
    }
    options.providers = { codex, claude };
    options.recoveryOptions.ordinaryNativePreflight = async binding => live.bindingStatus(Number(binding.channelId) - 1000) === 'ready';
    for (let index = 0; index < 12; index++) {
      const messageId = String(10000 + index);
      recordNativeAcknowledgment(state, { provider: 'claude', messageId, nativeId: nativeId(7), generation: 1 });
      state.receipt(messageId, 'native-ack-reaction', { outcome: 'sent' });
    }
    state.recoverAfterRestart();
  }
  const gateway = new DiscordGateway(options);
  const wake = live && createRuntimeLifecycle({}).createBindingWakeController({ getGateway: () => gateway,
    isReady: () => gateway.ready, isTransportReady: () => gateway.transportReady, isStopping: () => gateway.stopping,
    probeClaudeChannel: async () => null });
  t.after(async () => {
    try {
      await wake?.stop();
      await gateway.stop();
      assert.deepEqual(unexpected, []);
    } finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await gateway.start(secretFile);
  if (live) {
    live.keepReadiness();
    await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    wake.start();
    await wake.wait();
  }
  if (shape.pendingBinding) {
    state.transaction(() => {
      const binding = state.db.prepare('UPDATE bindings SET readiness=? WHERE channel_id=?');
      const watermark = state.db.prepare('UPDATE intake_watermarks SET state=? WHERE channel_id=?');
      for (let index = 10; index < 15; index++) {
        const readiness = index === 14 ? 'pending' : 'unavailable';
        binding.run(readiness, channelId(index));
        watermark.run(readiness, channelId(index));
      }
    });
  }
  t.mock.timers.tick(POLL);
  await flush();
  sql.reset();
  timers.fired = 0;
  return { state, gateway, channel, client, storeChanged, sql, timers, live, observers, secretFile };
}

const total = counts => [...counts.values()].reduce((sum, n) => sum + n, 0);

for (const [label, shape] of [['with waiting messages and a pending binding', { pendingBinding: true }],
  ['with an empty store', { empty: true }]]) {
  test(`one idle hour ${label} has a bounded number of timers, executions and prepares`, async t => {
    const { sql, timers } = await start(t, shape);
    for (let time = 0; time < HOUR; time += POLL) t.mock.timers.tick(POLL);
    const observed = { timers: timers.fired, executions: total(sql.executions), prepares: total(sql.preparations) };
    t.diagnostic(JSON.stringify({ ...observed, sql: Object.fromEntries(sql.executions) }));
    assert.equal(observed.timers, HOUR / POLL);
    assert.ok(observed.executions <= 36_061, `expected at most 36061 executions, received ${observed.executions}`);
    assert.ok(observed.prepares <= 61, `expected at most 61 prepares, received ${observed.prepares}`);
  });
}

test('poll sees same-store and cross-connection binding changes on the next 100 ms tick', async t => {
  const { state, gateway } = await start(t, { scale: 0 });
  const seen = [];
  t.mock.method(gateway, 'wakeThreadDiscovery', binding => {
    if (binding.channelId === channelId(0)) seen.push([binding.generation, Date.now() - EPOCH]);
  });
  state.db.prepare('UPDATE bindings SET generation=2 WHERE channel_id=?').run(channelId(0));
  t.mock.timers.tick(POLL - 1);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1);
  await flush();
  const writer = new DatabaseSync(state.dbPath);
  try {
    writer.prepare('UPDATE bindings SET generation=3 WHERE channel_id=?').run(channelId(0));
  } finally {
    writer.close();
  }
  t.mock.timers.tick(POLL - 1);
  assert.deepEqual(seen, [[2, 200]]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(seen, [[2, 200], [3, 300]]);
});

const PICKUP = '200000';
const RECEIPTS_AFTER = 'SELECT id, discord_id, kind FROM receipts WHERE id>?';
const looks = sql => [...sql.executions].filter(([text]) => text.startsWith(RECEIPTS_AFTER)).reduce((sum, [, n]) => sum + n, 0);
const ownWrites = state => state.db.prepare('SELECT total_changes() AS n').get().n;

function commitElsewhere(state, sql) {
  const writer = new DatabaseSync(state.dbPath);
  try {
    writer.prepare(sql).run();
  } finally {
    writer.close();
  }
}

// A message the session took, whose pickup is recorded through a second connection, as a listener's process records it.
async function submitted(t) {
  const requests = [];
  const started = await start(t, { scale: 0, history: false }, {
    dispatch: async () => ({ status: 'submitted' }),
    async fetch(url, request) {
      requests.push([Date.now() - EPOCH, request.method, decodeURIComponent(url)]);
      return { ok: true, status: 200, json: async () => ({ id: '888888' }) };
    }
  });
  const { state, gateway, channel, client } = started;
  await client.listeners('messageCreate')[0]({
    id: PICKUP, guildId: 'guild', channelId: channelId(9), channel: channel(channelId(9)),
    author: { id: 'operator', bot: false }, content: 'Synthetic live input'
  });
  await flush();
  await gateway.consumer.waitForNativeWork();
  assert.equal(state.getMessage(PICKUP).state, 'submitted');
  const pickUp = () => {
    const listener = new SurfaceState(state.dbPath, { machineIdReader: () => 'fake-machine' });
    try {
      recordNativeAcknowledgment(listener, { provider: 'codex', messageId: PICKUP, nativeId: nativeId(9), generation: 1 });
    } finally {
      listener.close();
    }
  };
  const acks = () => requests.filter(([, method, url]) => method === 'PUT' && url.includes(REACTION.ACKNOWLEDGED))
    .map(([at]) => at);
  return { ...started, requests, acks, pickUp };
}

async function settle() {
  for (let turn = 0; turn < 6; turn++) await flush();
}

test('a pickup recorded by another connection is acknowledged one settle time after the next poll with no folder event', async t => {
  const { acks, pickUp } = await submitted(t);
  pickUp();
  t.mock.timers.tick(POLL);
  await settle();
  t.mock.timers.tick(WATCH_SETTLE - 1);
  await settle();
  const beforeLook = acks();
  t.mock.timers.tick(1);
  await settle();
  const atLook = acks();
  for (let elapsed = 0; elapsed < HOUR; elapsed += MINUTE) {
    t.mock.timers.tick(MINUTE);
    await settle();
  }
  assert.deepEqual({ beforeLook, atLook, afterAnHour: acks() }, { beforeLook: [], atLook: [250], afterAnHour: [250] });
});

test('a pickup and its folder event just before a poll turn get the reaction one settle time after the event, as on main', async t => {
  const { acks, pickUp, storeChanged } = await submitted(t);
  t.mock.timers.tick(95);
  await settle();
  pickUp();
  storeChanged();
  for (let elapsed = 0; elapsed < 100; elapsed += 5) {
    t.mock.timers.tick(5);
    await settle();
  }
  assert.deepEqual(acks(), [245]);
});

// Recorded from 9b3cd5f0, where only the folder event wakes the pickup watch.
const MAIN_PICKUP_WITH_EVENT = { acks: [150], requests: 1, writes: 3 };

test('a pickup recorded by another connection with a folder event as well is acknowledged as on main', async t => {
  const { acks, requests, state, storeChanged, pickUp } = await submitted(t);
  pickUp();
  const before = { requests: requests.length, writes: ownWrites(state) };
  storeChanged();
  for (let elapsed = 0; elapsed < 1000; elapsed += 10) {
    t.mock.timers.tick(10);
    await settle();
  }
  assert.deepEqual({ acks: acks(), requests: requests.length - before.requests, writes: ownWrites(state) - before.writes },
    MAIN_PICKUP_WITH_EVENT);
});

test('the poll\'s second look at an unrelated commit with a folder event sends nothing and writes nothing', async t => {
  let requests = 0;
  const { state, sql, storeChanged } = await start(t, { scale: 0, history: false }, {
    fetch: async () => { requests++; return { ok: true, status: 204 }; }
  });
  const writes = ownWrites(state);
  t.mock.timers.tick(20);
  commitElsewhere(state, "INSERT INTO meta VALUES ('845-note', 'another process')");
  storeChanged();
  sql.reset();
  t.mock.timers.tick(50);
  await settle();
  const firstLook = looks(sql);
  sql.reset();
  t.mock.timers.tick(30);
  await settle();
  t.mock.timers.tick(WATCH_SETTLE);
  await settle();
  const secondLook = { looks: looks(sql), executions: total(sql.executions) };
  t.diagnostic(JSON.stringify({ secondLook: Object.fromEntries(sql.executions) }));
  for (let elapsed = 0; elapsed < 1000; elapsed += POLL) {
    t.mock.timers.tick(POLL);
    await settle();
  }
  assert.deepEqual({ firstLook, secondLook: secondLook.looks, requests, writes: ownWrites(state) - writes },
    { firstLook: 1, secondLook: 1, requests: 0, writes: 0 });
});

// Recorded from 9b3cd5f0: per 100 ms, [timers scheduled, callbacks fired, statements run, statements prepared],
// as runs of [count, row].
const MAIN_IDLE_INTERVALS = [[10, [1, 1, 1, 0]], [1, [1, 1, 4, 3]], [19, [1, 1, 1, 0]], [1, [1, 1, 4, 3]],
  [19, [1, 1, 1, 0]], [1, [1, 1, 4, 3]], [9, [1, 1, 1, 0]]];

test('with no commit from another connection an idle Gateway schedules, runs and reads the same each 100 ms as on main', async t => {
  let requests = 0;
  const { state, sql, timers } = await start(t, { scale: 0, history: false }, {
    fetch: async () => { requests++; return { ok: true, status: 204 }; }
  });
  const scheduled = globalThis.setTimeout.mock;
  const touch = state.db.prepare('UPDATE bindings SET updated_at=? WHERE channel_id=?');
  const rows = [];
  for (let interval = 0; interval < 60; interval++) {
    // The Gateway's own writes move the poll's change check but not data_version.
    if (interval % 20 === 10) touch.run(new Date().toISOString(), channelId(0));
    const before = [scheduled.callCount(), timers.fired, total(sql.executions), total(sql.preparations)];
    t.mock.timers.tick(POLL);
    await flush();
    const after = [scheduled.callCount(), timers.fired, total(sql.executions), total(sql.preparations)];
    rows.push(after.map((value, index) => value - before[index]));
  }
  const runs = [];
  for (const row of rows) {
    const last = runs.at(-1);
    if (last && last[1].join() === row.join()) last[0]++;
    else runs.push([1, row]);
  }
  t.diagnostic(JSON.stringify(runs));
  assert.deepEqual({ runs, requests }, { runs: MAIN_IDLE_INTERVALS, requests: 0 });
});

test('stop during a poll turn that woke the pickup watch leaves no timer, read or request behind', async t => {
  let requests = 0;
  const { state, gateway, sql, timers } = await start(t, { scale: 0, history: false }, {
    fetch: async () => { requests++; return { ok: true, status: 204 }; }
  });
  const wakeBy = t.mock.method(gateway.acknowledgments, 'wakeBy');
  const discover = gateway.townHallHoldRecovery.discover;
  let stopped;
  t.mock.method(gateway.townHallHoldRecovery, 'discover', (...args) => {
    stopped ??= gateway.stop();
    return discover(...args);
  });
  commitElsewhere(state, "INSERT INTO meta VALUES ('845-note', 'another process')");
  t.mock.timers.tick(POLL);
  await stopped;
  sql.reset();
  timers.fired = 0;
  const scheduled = globalThis.setTimeout.mock.callCount();
  for (let elapsed = 0; elapsed < MINUTE; elapsed += POLL) t.mock.timers.tick(POLL);
  await settle();
  assert.deepEqual({
    wakes: wakeBy.mock.callCount(), scheduled: globalThis.setTimeout.mock.callCount() - scheduled,
    fired: timers.fired, executions: total(sql.executions), requests
  }, { wakes: 1, scheduled: 0, fired: 0, executions: 0, requests: 0 });
});

test('after a failed receipt read the poll\'s wake waits for the watch\'s backoff to end', async t => {
  const { state, gateway, storeChanged } = await start(t, { scale: 0, history: false });
  const wakeBy = gateway.acknowledgments.wakeBy;
  const wakes = [];
  t.mock.method(gateway.acknowledgments, 'wakeBy', (...args) => {
    wakes.push(Date.now() - EPOCH);
    return wakeBy(...args);
  });
  const check = gateway.pickupOverdueReply.check;
  const drains = [];
  // Each drain asks for the overdue check first, so its calls mark when the watch looked.
  t.mock.method(gateway.pickupOverdueReply, 'check', now => {
    drains.push(now - EPOCH);
    if (drains.length === 1) throw new Error('fixture store busy');
    return check(now);
  });
  storeChanged();
  t.mock.timers.tick(50);
  await settle();
  commitElsewhere(state, "INSERT INTO meta VALUES ('845-note', 'another process')");
  t.mock.timers.tick(50);
  await settle();
  t.mock.timers.tick(949);
  await settle();
  const beforeBackoffEnds = [...drains];
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual({ wakes, beforeBackoffEnds, drains }, { wakes: [200], beforeBackoffEnds: [150], drains: [150, 1150] });
});

test('the first poll after a second start records the store version and wakes nothing', async t => {
  const { state, gateway, secretFile } = await start(t, { scale: 0, history: false });
  commitElsewhere(state, "INSERT INTO meta VALUES ('845-note', 'another process')");
  await gateway.start(secretFile);
  const wakeBy = t.mock.method(gateway.acknowledgments, 'wakeBy');
  t.mock.timers.tick(POLL);
  await settle();
  const firstLook = wakeBy.mock.callCount();
  commitElsewhere(state, "INSERT INTO meta VALUES ('845-later', 'another process')");
  t.mock.timers.tick(POLL);
  await settle();
  assert.deepEqual({ firstLook, nextLook: wakeBy.mock.callCount() }, { firstLook: 0, nextLook: 1 });
});

test('a submitted observer reuses custody reads and sees a changed root and a lost generation', async t => {
  const { state } = await start(t, { scale: 0 });
  const message = state.getMessage('10000');
  const getMessage = state.getMessage.bind(state);
  let reads = 0;
  t.mock.method(state, 'getMessage', id => {
    reads++;
    return getMessage(id);
  });
  const external = new DatabaseSync(state.dbPath);
  try {
    await observeSubmitted(state, message, {
      async observe(_message, _outcome, options) {
        const initial = reads;
        const root = path.dirname(state.dbPath);
        for (let i = 0; i < 20; i++) {
          assert.equal(options.isCurrent(), true);
          assert.equal(options.resolveRoot(), root);
        }
        assert.equal(reads - initial, 1, 'unchanged store should hydrate the message once');

        const moved = path.join(root, 'new-transcript-root');
        state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?').run(moved, message.channelId);
        assert.equal(options.resolveRoot(), moved);
        assert.equal(options.isCurrent(), true);
        assert.equal(reads - initial, 2);

        external.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run(message.channelId);
        assert.equal(options.isCurrent(), false);
        assert.equal(reads - initial, 3);
        return { stopped: true };
      }
    }).then(result => assert.ifError(result.error));
  } finally {
    external.close();
  }
});

test('live intake and dispatch, first retry, acknowledgment and reply retain their times', async t => {
  const times = { dispatch: [], ack: [], reply: [] };
  const now = () => Date.now() - EPOCH;
  const { state, gateway, channel, client, storeChanged } = await start(t, { scale: 0, history: false }, {
    async dispatch(message) {
      assert.equal(message.id, '200000');
      times.dispatch.push(now());
      return times.dispatch.length === 1
        ? { status: 'not_submitted', noAnswer: true, error: new Error('Synthetic owner did not answer') }
        : { status: 'submitted' };
    },
    async fetch(url, request) {
      if (request.method === 'PUT' && decodeURIComponent(url).includes(REACTION.ACKNOWLEDGED)) times.ack.push(now());
      return { ok: true, status: 200, json: async () => ({ id: '888888' }) };
    },
    send(_channel, payload) { times.reply.push([now(), payload.content]); }
  });
  const id = '200000';
  const destination = channelId(9);
  await client.listeners('messageCreate')[0]({
    id, guildId: 'guild', channelId: destination, channel: channel(destination),
    author: { id: 'operator', bot: false }, content: 'Synthetic live input'
  });
  await flush();
  await gateway.consumer.waitForNativeWork();
  assert.equal(state.getMessage(id)?.state, 'accepted', JSON.stringify(state.listReceiptsOfKind('intake-rejected')));
  assert.deepEqual(times.dispatch, [100]);
  t.mock.timers.tick(999);
  await flush();
  assert.deepEqual(times.dispatch, [100]);
  t.mock.timers.tick(1);
  await gateway.consumer.waitForNativeWork();
  await flush();
  assert.equal(state.getMessage(id).state, 'submitted');
  assert.deepEqual(times.dispatch, [100, 1100]);
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: nativeId(9), generation: 1 });
  state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: nativeId(9), generation: 1, text: 'Synthetic answer' });
  storeChanged();
  t.mock.timers.tick(49);
  assert.deepEqual(times.ack, []);
  assert.deepEqual(times.reply, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(times.ack, [1150]);
  assert.deepEqual(times.reply, [[1150, 'Synthetic answer']]);
  assert.equal(state.getMessage(id).state, 'replied');
  t.diagnostic(JSON.stringify(times));
});

test('startup batches reads for the full waiting shape and a week-old transcript answer keeps its delivery time', async t => {
  const now = () => Date.now() - EPOCH;
  const times = { dispatch: [], ack: [], reply: [] };
  const target = '10063';
  const { state, live, observers, sql, storeChanged } = await start(t, { scale: 0, liveWaiting: true }, {
    async dispatch(message) {
      times.dispatch.push([now(), message.id]);
      return { status: 'not_submitted', noAnswer: true, error: new Error('Synthetic owner did not answer') };
    },
    async fetch(url, request) {
      if (request.method === 'PUT' && decodeURIComponent(url).includes(REACTION.ACKNOWLEDGED)) times.ack.push(now());
      return { ok: true, status: 200, json: async () => ({ id: '888888' }) };
    },
    send(_channel, payload) { times.reply.push([now(), payload.content]); }
  });
  const recovery = state.recoveryCandidates();
  const pending = recovery.filter(message => message.state === 'submitted');
  assert.equal(pending.length, 68);
  assert.equal(pending.filter(message => Date.parse(message.createdAt) < EPOCH - 7 * 86_400_000).length, 67);
  assert.equal(pending.filter(message => message.nativeId === nativeId(7)).length, 60);
  assert.equal(pending.filter(message => state.currentMessageBinding(message).ready).length, 8);
  assert.deepEqual(Object.fromEntries(observers), { claude: 14, codex: 3 });
  assert.equal(recovery.filter(message => message.state === 'accepted').length, 3);
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await flush();
    await flush();
  };
  await advance(150);
  const batchPrepares = [...sql.preparations].filter(([statement]) => statement.startsWith('WITH stamp AS'))
    .reduce((count, [, prepares]) => count + prepares, 0);
  sql.reset();
  for (let index = 0; index < 30; index++) await advance(25);
  const idle = { executions: total(sql.executions), prepares: total(sql.preparations),
    bySql: Object.fromEntries(sql.executions) };

  fs.appendFileSync(live.file(10), JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item',
    payload: { type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text: `[[discord-surface:${target}]]\nSynthetic late answer` }] } }) + '\n');
  await advance(249);
  assert.deepEqual(times.reply, []);
  await advance(1);
  assert.deepEqual(times.reply, [[1250, 'Synthetic late answer']]);
  storeChanged();
  await advance(49);
  assert.deepEqual(times.ack, []);
  await advance(1);
  assert.deepEqual(times.ack, [1300]);
  assert.equal(state.getMessage(target).state, 'replied');

  await advance(50);
  await advance(50);
  const claudeTarget = '10060';
  state.recordNativeReply({ provider: 'claude', messageId: claudeTarget, nativeId: nativeId(0), generation: 1,
    text: 'Synthetic late store answer' });
  await advance(99);
  assert.equal(times.reply.length, 1, JSON.stringify(times));
  await advance(1);
  assert.deepEqual(times.reply, [[1250, 'Synthetic late answer'], [1500, 'Synthetic late store answer']]);
  storeChanged();
  await advance(50);
  assert.deepEqual(times.ack, [1300, 1550]);
  assert.equal(state.getMessage(claudeTarget).state, 'replied');
  t.diagnostic(JSON.stringify({ idle, times }));
  assert.ok(idle.executions <= 20, `expected at most 20 idle executions, received ${idle.executions}`);
  assert.equal(batchPrepares, 1, 'prepare one shared submitted read');
  assert.ok(idle.prepares <= 1, `expected at most one idle preparation, received ${idle.prepares}`);
});
