'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');

const KEY = 'gateway.bot-user-id';
const FIRST_BOT = '901';
const NEXT_BOT = '902';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-750-bot-id-'));
  const secretFile = path.join(dir, 'discord.env');
  const dbPath = path.join(dir, 'surface.sqlite');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const state = new SurfaceState(dbPath);
  state.setConfig({ operatorId: '900', guildId: '100', secretFile });
  const client = new EventEmitter();
  const logs = [];
  const gateway = new DiscordGateway({ state, client, logger: line => logs.push(line) });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  t.after(async () => {
    try { await gateway.stop(); }
    finally { state.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const read = key => state.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
  return { client, gateway, secretFile, state, dbPath, read, logs };
}

test('a connected Gateway saves its bot ID once and preserves it for offline recovery', async t => {
  const { client, gateway, secretFile, state, dbPath, read } = fixture(t);
  const schema = read('schema');
  const login = Promise.withResolvers();
  client.login = () => login.promise;
  state.db.exec(`
    CREATE TEMP TABLE bot_id_writes (value TEXT);
    CREATE TEMP TRIGGER bot_id_insert AFTER INSERT ON main.meta WHEN NEW.key = '${KEY}'
      BEGIN INSERT INTO bot_id_writes VALUES (NEW.value); END;
    CREATE TEMP TRIGGER bot_id_update AFTER UPDATE ON main.meta WHEN NEW.key = '${KEY}'
      BEGIN INSERT INTO bot_id_writes VALUES (NEW.value); END;
  `);
  const savedIds = () => state.db.prepare('SELECT value FROM bot_id_writes ORDER BY rowid').all().map(row => row.value);

  const started = gateway.start(secretFile);
  assert.equal(read(KEY), undefined);
  client.user = { id: FIRST_BOT };
  login.resolve();
  await started;
  await nextTurn();
  assert.equal(read(KEY), FIRST_BOT);
  assert.deepEqual(savedIds(), [FIRST_BOT]);

  client.emit('shardReconnecting');
  client.emit('shardResume');
  await gateway.reconnectPromise;
  await nextTurn();
  assert.deepEqual(savedIds(), [FIRST_BOT]);

  await gateway.stop();
  const restartedClient = new EventEmitter();
  restartedClient.login = async () => { restartedClient.user = { id: NEXT_BOT }; };
  const restarted = new DiscordGateway({ state, client: restartedClient });
  try { await restarted.start(secretFile); await nextTurn(); }
  finally { await restarted.stop(); }
  assert.deepEqual(savedIds(), [FIRST_BOT, NEXT_BOT]);
  assert.equal(read('schema'), schema);

  const offline = new SurfaceState(dbPath, { readOnly: true });
  try { assert.equal(offline.db.prepare('SELECT value FROM meta WHERE key=?').get(KEY)?.value, NEXT_BOT); }
  finally { offline.close(); }
});

test('a failed login leaves the previously saved Gateway identity intact', async t => {
  const { client, gateway, secretFile, state, read } = fixture(t);
  state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(KEY, FIRST_BOT);
  client.user = { id: NEXT_BOT };
  client.login = async () => { throw new Error('fixture login failed'); };
  await assert.rejects(gateway.start(secretFile), /fixture login failed/);
  assert.equal(read(KEY), FIRST_BOT);
});

test('a ready event saves the bot ID when login did not expose it yet', async t => {
  const { client, gateway, secretFile, read } = fixture(t);
  client.login = async () => {};
  await gateway.start(secretFile);
  assert.equal(read(KEY), undefined);

  client.user = { id: FIRST_BOT };
  client.emit('shardReady');
  await gateway.reconnectPromise;
  await nextTurn();
  assert.equal(read(KEY), FIRST_BOT);
});

test('a refused bot ID write leaves the Gateway available and logs the failed write', async t => {
  const { client, gateway, secretFile, state, read, logs } = fixture(t);
  state.db.exec(`CREATE TEMP TRIGGER refuse_bot_id BEFORE INSERT ON main.meta WHEN NEW.key = '${KEY}'
    BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END;`);
  client.login = async () => { client.user = { id: FIRST_BOT }; };

  await gateway.start(secretFile);
  assert.equal(gateway.transportReady, true);
  await nextTurn();
  assert.equal(read(KEY), undefined);
  assert.ok(logs.some(line => line.includes('fixture write refused')));
});

test('shard readiness can save an ID even if login later rejects', async t => {
  const { client, gateway, secretFile, read } = fixture(t);
  client.user = { id: FIRST_BOT };
  client.login = async () => {
    client.emit('shardReady');
    throw new Error('fixture login failed after readiness');
  };
  await assert.rejects(gateway.start(secretFile), /fixture login failed after readiness/);
  assert.equal(read(KEY), FIRST_BOT);
});

function traceBotIdUpserts(t, state, gateway) {
  const prepare = state.db.prepare.bind(state.db);
  const attempts = [];
  t.mock.method(state.db, 'prepare', sql => {
    const statement = prepare(sql);
    if (/^INSERT INTO meta\(key, value\)/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = (key, ...args) => {
        if (key === KEY) attempts.push({
          ready: gateway.transportReady,
          timeout: prepare('PRAGMA busy_timeout').get().timeout
        });
        return run(key, ...args);
      };
    }
    return statement;
  });
  return attempts;
}

function startWithWriter(t, botId) {
  const f = fixture(t);
  f.state.db.prepare('INSERT INTO meta(key,value) VALUES (?, ?)').run(KEY, FIRST_BOT);
  f.state.db.exec('PRAGMA busy_timeout = 20');
  const attempts = traceBotIdUpserts(t, f.state, f.gateway);
  const login = Promise.withResolvers();
  f.client.user = { id: botId };
  f.client.login = () => login.promise;
  const writer = new DatabaseSync(f.dbPath);
  const started = f.gateway.start(f.secretFile);
  writer.exec('BEGIN IMMEDIATE');
  f.client.emit('shardReady', 0);
  login.resolve();
  return { ...f, attempts, writer, started };
}

test('the saved bot ID takes no write lock at shard readiness', async t => {
  const { attempts, gateway, writer, started, read, logs } = startWithWriter(t, FIRST_BOT);
  try {
    await started;
    assert.equal(gateway.transportReady, true);
    await nextTurn();
    assert.deepEqual(attempts, []);
    assert.equal(read(KEY), FIRST_BOT);
    assert.equal(logs.filter(line => line.includes('bot user ID write failed')).length, 0);
  } finally {
    writer.close();
  }
});

test('a changed ID tries after transport readiness and retries on the next connection', async t => {
  const { attempts, client, gateway, writer, started, state, read, logs } = startWithWriter(t, NEXT_BOT);
  try {
    await started;
    assert.equal(gateway.transportReady, true);
    assert.deepEqual(attempts, []);
    await nextTurn();
    assert.deepEqual(attempts, [{ ready: true, timeout: 0 }]);
    assert.equal(state.db.prepare('PRAGMA busy_timeout').get().timeout, 20);
    assert.equal(read(KEY), FIRST_BOT);
    assert.equal(logs.filter(line => line.includes('bot user ID write failed')).length, 1);
  } finally {
    writer.close();
  }

  client.emit('shardReconnecting', 0);
  client.emit('shardReady', 0);
  await gateway.reconnectPromise;
  await nextTurn();
  assert.deepEqual(attempts, [{ ready: true, timeout: 0 }, { ready: true, timeout: 0 }]);
  assert.equal(read(KEY), NEXT_BOT);
});
