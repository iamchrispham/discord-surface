'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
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
  assert.equal(read(KEY), FIRST_BOT);
  assert.deepEqual(savedIds(), [FIRST_BOT]);

  client.emit('shardReconnecting');
  client.emit('shardResume');
  await gateway.reconnectPromise;
  assert.deepEqual(savedIds(), [FIRST_BOT]);

  await gateway.stop();
  const restartedClient = new EventEmitter();
  restartedClient.login = async () => { restartedClient.user = { id: NEXT_BOT }; };
  const restarted = new DiscordGateway({ state, client: restartedClient });
  try { await restarted.start(secretFile); }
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
  assert.equal(read(KEY), FIRST_BOT);
});

test('a refused bot ID write leaves the Gateway available and logs the failed write', async t => {
  const { client, gateway, secretFile, state, read, logs } = fixture(t);
  state.db.exec(`CREATE TEMP TRIGGER refuse_bot_id BEFORE INSERT ON main.meta WHEN NEW.key = '${KEY}'
    BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END;`);
  client.login = async () => { client.user = { id: FIRST_BOT }; };

  await gateway.start(secretFile);
  assert.equal(gateway.transportReady, true);
  assert.equal(read(KEY), undefined);
  assert.ok(logs.some(line => line.includes('fixture write refused')));
});
