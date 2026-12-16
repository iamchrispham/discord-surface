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
const { observeSubmitted } = require('../src/native');
const { channelId, createIdleStore, EPOCH, nativeId } = require('./helpers/idle-gateway-store');
const { idleGatewayOptions } = require('./helpers/idle-gateway-client');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POLL = 100;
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
  const gateway = new DiscordGateway(options);
  t.after(async () => {
    try {
      await gateway.stop();
      assert.deepEqual(unexpected, []);
    } finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await gateway.start(secretFile);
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
  return { state, gateway, channel, client, storeChanged, sql, timers };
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
