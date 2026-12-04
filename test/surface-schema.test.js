const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState, StateCorruptError, READINESS } = require('../src/state');
const { DiscordGateway } = require('../src/discord');
const { CODEX_ID, fixture, attachmentMetadata, historyPermissions } = require('./surface-fixtures');

test('simulated: malformed required columns fail closed even with a known schema version', () => {
  const { db, state } = fixture();
  state.db.exec('ALTER TABLE bindings RENAME COLUMN active TO malformed_active');
  state.close();
  // SQLite result code 1 (SQLITE_ERROR): a query names the renamed column.
  assert.throws(() => new SurfaceState(db), error => error instanceof StateCorruptError && /^state database is not usable: /.test(error.message) &&
    error.cause?.errcode === 1);
});

test('simulated: v1.3 migration preserves a recorded cutoff and recovers older history after held live custody', async () => {
  const { dir, db, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline('channel-codex', '100', 'recorded v1.3 cutoff');
  state.markIntakeBoundary('channel-codex', 'ready');
  state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held live input' });
  state.close();
  const legacy = new DatabaseSync(db);
  legacy.exec("ALTER TABLE intake_watermarks DROP COLUMN recovered_through_id; UPDATE meta SET value='1.3' WHERE key='schema';");
  legacy.close();

  const migrated = new SurfaceState(db);
  assert.equal(migrated.getIntakeWatermark('channel-codex').recovered_through_id, '100');
  assert.equal(migrated.getBinding('channel-codex').readiness, READINESS.PENDING);
  const secret = path.join(dir, 'discord.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fake-token\n', { mode: 0o600 });
  const channel = { id: 'channel-codex', guildId: 'guild-1', topic: '', permissionsFor: () => historyPermissions() };
  const client = {
    user: { id: 'bot-1' },
    on() {}, off() {}, async login() {}, channels: { fetch: async () => channel }, async destroy() {}
  };
  const historyAttachment = attachmentMetadata({ filename: 'history.png', size: 654 });
  const gateway = new DiscordGateway({ state: migrated, client, fetchHistory: async (_channel, options) => {
    assert.equal(options.after, '100');
    return [
      { id: '200', guildId: 'guild-1', channelId: 'channel-codex', author: { id: 'operator-1', bot: false }, content: 'held live input' },
      { id: '101', guildId: 'guild-1', channelId: 'channel-codex', author: { id: 'operator-1', bot: false }, content: 'older history', attachments: [historyAttachment] }
    ];
  } });
  await gateway.start(secret);
  assert.ok(migrated.getMessage('101'));
  assert.ok(migrated.getMessage('200'));
  assert.deepEqual(migrated.getMessage('101').attachments, [historyAttachment]);
  assert.equal(migrated.getIntakeWatermark('channel-codex').recovered_through_id, '200');
  await gateway.stop();
  migrated.close();
});

test('simulated: v1.4 migration adds empty attachment metadata to legacy messages', () => {
  const { dir, db, state } = fixture('legacy-attachments.sqlite');
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '111', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'legacy text' });
  state.db.exec("ALTER TABLE messages DROP COLUMN attachments; UPDATE meta SET value='1.4' WHERE key='schema';");
  state.close();

  const migrated = new SurfaceState(db);
  assert.deepEqual(migrated.getMessage('111').attachments, []);
  assert.equal(migrated.db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, '1.8');
  migrated.close();
});

// The schema the 1.1 release created, which is the only shape a 1.1 store has.
const SCHEMA_1_1 = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta(key, value) VALUES ('schema', '1.1');
  CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE bindings (
    channel_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude')),
    native_id TEXT NOT NULL,
    workspace TEXT NOT NULL,
    endpoint TEXT,
    generation INTEGER NOT NULL CHECK(generation > 0),
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX bindings_native_id_unique ON bindings(native_id);
  CREATE TABLE messages (
    discord_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL REFERENCES bindings(channel_id),
    author_id TEXT NOT NULL,
    content TEXT NOT NULL,
    provider TEXT NOT NULL,
    native_id TEXT NOT NULL,
    workspace TEXT NOT NULL,
    endpoint TEXT,
    generation INTEGER NOT NULL,
    state TEXT NOT NULL,
    reply_text TEXT,
    reply_nonce TEXT UNIQUE,
    reply_message_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX messages_state_idx ON messages(state);
  CREATE TABLE receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discord_id TEXT REFERENCES messages(discord_id),
    kind TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

function schema11Store(t, extraSql = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-schema-1-1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const raw = new DatabaseSync(db);
  try {
    raw.exec(SCHEMA_1_1 + extraSql);
  } finally {
    raw.close();
  }
  return db;
}

function storeShape(db) {
  const raw = new DatabaseSync(db, { readOnly: true });
  try {
    const columns = table => raw.prepare(`PRAGMA table_info(${table})`).all()
      .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
    return {
      tables: Object.fromEntries(tables.map(table => [table, columns(table)])),
      indexes: raw.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='index' ORDER BY name").all()
    };
  } finally {
    raw.close();
  }
}

test('a store with the 1.1 shape opens with every table, column and index a new store has', t => {
  const migrated = schema11Store(t);
  new SurfaceState(migrated).close();
  const created = path.join(path.dirname(migrated), 'created.sqlite');
  new SurfaceState(created).close();
  assert.deepEqual(storeShape(migrated), storeShape(created));
});

// Enough for every legitimate 1.1 open, so an open that repeats a step stops here instead of at the stack limit.
const COMMIT_CAP = 50;

function openCountingCommits(db, afterCommit = () => {}) {
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  DatabaseSync.prototype.exec = function counted(sql) {
    const result = exec.call(this, sql);
    if (sql === 'COMMIT') {
      if (++commits > COMMIT_CAP) throw new Error(`the open passed ${COMMIT_CAP} commits`);
      afterCommit(this);
    }
    return result;
  };
  try {
    new SurfaceState(db).close();
    return { commits };
  } catch (error) {
    return { commits, error };
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}

const VERSION_BLOCKERS = {
  'a trigger that ignores the update': 'CREATE TRIGGER keep_version BEFORE UPDATE ON meta BEGIN SELECT RAISE(IGNORE); END;',
  'meta replaced by a view': `ALTER TABLE meta RENAME TO meta_rows;
    CREATE VIEW meta AS SELECT key, value FROM meta_rows;
    CREATE TRIGGER keep_version INSTEAD OF UPDATE ON meta BEGIN SELECT 1; END;`
};

test('a 1.1 store whose version cannot move refuses the open before any commit, names the version, and keeps the store unlocked', t => {
  for (const [blocker, sql] of Object.entries(VERSION_BLOCKERS)) {
    const db = schema11Store(t, sql);
    const before = fs.readFileSync(db);

    const refused = openCountingCommits(db);
    assert.ok(refused.error instanceof StateCorruptError, `${blocker}: ${refused.error?.message}`);
    assert.match(refused.error.message, /state schema is still 1\.1 after its migration step/, blocker);
    assert.equal(refused.commits, 0, blocker);
    assert.deepEqual(fs.readFileSync(db), before, `${blocker}: the store is unchanged`);
    assert.deepEqual(fs.readdirSync(path.dirname(db)), ['surface.sqlite'], `${blocker}: no journal is left`);
    const writer = new DatabaseSync(db);
    try {
      writer.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK;');
    } finally {
      writer.close();
    }
  }
});

test('a 1.1 store whose version another writer sets back to 1.1 once after the step commits still opens', t => {
  const db = schema11Store(t);
  let setBack = false;
  const opened = openCountingCommits(db, connection => {
    if (setBack || connection.prepare("SELECT value FROM meta WHERE key='schema'").get().value !== '1.2') return;
    const writer = new DatabaseSync(db);
    try {
      writer.exec("UPDATE meta SET value='1.1' WHERE key='schema'");
    } finally {
      writer.close();
    }
    setBack = true;
  });
  assert.equal(opened.error, undefined);
  assert.equal(setBack, true);
});
