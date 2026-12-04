'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SurfaceState } = require('../src/state');
const { INDEX_DEFINITIONS } = require('../src/state/schema/indexes');

const NATIVE_A = '79e3da8e-94b4-4aff-8f88-b45b3a451dd1';
const NATIVE_B = '44444444-4444-4444-8444-444444444444';
const NATIVE_C = '55555555-5555-4555-8555-555555555555';
const STATE_MODULE = path.join(__dirname, '..', 'src', 'state.js');
const SOURCE_ROOT = path.join(__dirname, '..', 'src');

const tableOf = definition => /^\w+/.exec(definition.target)[0];
const dropRebuildStatement = name => new RegExp(`^DROP INDEX (?:IF EXISTS )?${name}$`);

function openStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-index-definitions-'));
  const db = path.join(dir, 'surface.sqlite');
  const store = { dir, db, state: new SurfaceState(db) };
  t.after(() => {
    store.state?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function insertBinding(db, channelId, provider, nativeId, { active = 1, conductorId = null } = {}) {
  db.prepare(`INSERT INTO bindings(channel_id, guild_id, provider, native_id, workspace, conductor_id, readiness, generation, active, updated_at)
    VALUES(?, '100', ?, ?, '/tmp', ?, 'ready', 1, ?, 't')`).run(channelId, provider, nativeId, conductorId, active);
}

function insertIntent(db, provider, nativeId, conductorId) {
  db.prepare(`INSERT INTO provision_intents(provider, native_id, conductor_id, guild_id, category_id, workspace, marker, state, created_at, updated_at)
    VALUES(?, ?, ?, '100', '300', '/tmp', 'marker', 'pending', 't', 't')`).run(provider, nativeId, conductorId);
}

// Rows each unique index leaves out (inactive bindings, null conductors) repeat on purpose: they must never refuse an open.
function seed(state) {
  const { db } = state;
  insertBinding(db, '101', 'claude', NATIVE_A, { conductorId: 'conductor-1' });
  insertBinding(db, '102', 'claude', NATIVE_A, { active: 0, conductorId: 'conductor-1' });
  insertBinding(db, '103', 'codex', NATIVE_B);
  insertBinding(db, '104', 'codex', NATIVE_C);
  insertIntent(db, 'codex', NATIVE_A, null);
  insertIntent(db, 'codex', NATIVE_B, null);
  insertIntent(db, 'claude', NATIVE_C, 'conductor-1');
  db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, provider,
    native_id, workspace, generation, state, created_at, updated_at)
    VALUES('600', '100', '101', '101', '900', 'text', 'claude', ?, '/tmp', 1, 'replied', 't', 't')`).run(NATIVE_A);
  state.receipt('600', 'agent-message', { packet: { id: 'req-1' } });
  state.receipt(null, 'direct-post-outcome', { messageId: '700', nonce: 'nonce-1' });
  state.receipt(null, 'ordinary-bound', { channelId: '101', nativeId: NATIVE_A, workspace: '/tmp', generation: 1 });
}

function reopen(store) {
  store.state?.close();
  store.state = null;
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
  try {
    store.state = new SurfaceState(store.db);
    return { lines };
  } catch (error) {
    return { lines, error };
  } finally {
    process.stderr.write = write;
  }
}

function storedIndexSql(dbPath, name) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name)?.sql;
  } finally {
    db.close();
  }
}

function tableRows(dbPath, table) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  } finally {
    db.close();
  }
}

function replaceIndex(store, name, sql) {
  store.state.db.exec(`DROP INDEX ${name}; ${sql}`);
}

function staleDefinition(state, definition) {
  const firstColumn = state.db.prepare(`PRAGMA table_info(${tableOf(definition)})`).all()[0].name;
  return `CREATE INDEX ${definition.name} ON ${tableOf(definition)}(${firstColumn})`;
}

test('a writable open checks every schema index, rebuilds a stored definition that differs, logs it once and keeps the rows', t => {
  for (const definition of INDEX_DEFINITIONS) {
    const { name } = definition;
    const store = openStore(t);
    seed(store.state);
    const expected = storedIndexSql(store.db, name);
    const rows = tableRows(store.db, tableOf(definition));

    replaceIndex(store, name, expected.replace(' ON ', '\n        ON '));
    assert.deepEqual(reopen(store), { lines: [] }, `${name}: a whitespace-only difference is not rebuilt`);

    const stale = staleDefinition(store.state, definition);
    replaceIndex(store, name, stale);
    const rebuilt = reopen(store);
    assert.equal(rebuilt.error, undefined, name);
    assert.equal(storedIndexSql(store.db, name), expected, name);
    assert.equal(rebuilt.lines.length, 1, name);
    assert.match(rebuilt.lines[0], new RegExp(`\\b${name}\\b`));
    assert.deepEqual(tableRows(store.db, tableOf(definition)), rows, name);

    assert.deepEqual(reopen(store), { lines: [] }, `${name}: a rebuilt index is not rebuilt again`);
  }
});

const rowidsWhere = (db, table, where) => db.prepare(`SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid`).all().map(row => row.rowid);

const DUPLICATES = {
  bindings_native_id_unique: db => {
    insertBinding(db, '105', 'claude', NATIVE_A);
    return { table: 'bindings', key: `bindings (provider, native_id) = ("claude", "${NATIVE_A}")`, rowids: rowidsWhere(db, 'bindings', "channel_id IN ('101', '105')") };
  },
  bindings_conductor_unique: db => {
    insertBinding(db, '105', 'claude', NATIVE_B, { conductorId: 'conductor-1' });
    return { table: 'bindings', key: 'bindings (provider, conductor_id) = ("claude", "conductor-1")', rowids: rowidsWhere(db, 'bindings', "channel_id IN ('101', '105')") };
  },
  provision_conductor_unique: db => {
    insertIntent(db, 'claude', NATIVE_B, 'conductor-1');
    return { table: 'provision_intents', key: 'provision_intents (provider, conductor_id) = ("claude", "conductor-1")', rowids: rowidsWhere(db, 'provision_intents', "conductor_id='conductor-1'") };
  }
};

test('a unique index that existing rows already violate refuses the open, names the index and the rows, and keeps the stored index', t => {
  const uniqueDefinitions = INDEX_DEFINITIONS.filter(definition => definition.unique);
  assert.deepEqual(Object.keys(DUPLICATES).sort(), uniqueDefinitions.map(definition => definition.name).sort());
  for (const definition of uniqueDefinitions) {
    const { name } = definition;
    const store = openStore(t);
    seed(store.state);
    const stale = staleDefinition(store.state, definition);
    replaceIndex(store, name, stale);
    const duplicate = DUPLICATES[name](store.state.db);
    const rows = tableRows(store.db, duplicate.table);

    const refused = reopen(store);
    const message = refused.error?.message ?? '';
    assert.ok(message.includes(`unique index ${name} cannot be built because existing rows repeat its key: ${duplicate.key} in rowids `), message);
    assert.deepEqual(/in rowids ([\d, ]+)$/.exec(message)[1].split(', ').map(Number).sort((a, b) => a - b), duplicate.rowids);
    assert.equal(duplicate.rowids.length, 2);
    assert.deepEqual(refused.lines, []);
    assert.equal(storedIndexSql(store.db, name), stale, `${name}: the stored index is kept`);
    assert.deepEqual(tableRows(store.db, duplicate.table), rows);
  }
});

function storedSchemaVersion(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT value FROM meta WHERE key='schema'").get().value;
  } finally {
    db.close();
  }
}

const MIGRATION_STEP_UNIQUE_INDEXES = [
  { name: 'bindings_native_id_unique', schema: '1.1' },
  { name: 'bindings_conductor_unique', schema: '1.2' },
  { name: 'provision_conductor_unique', schema: '1.2' }
];

test('a migration step that builds a unique index over repeated rows refuses the open, names the index and the rows, and keeps the store', t => {
  for (const { name, schema } of MIGRATION_STEP_UNIQUE_INDEXES) {
    const store = openStore(t);
    seed(store.state);
    store.state.db.exec(`DROP INDEX ${name}`);
    const duplicate = DUPLICATES[name](store.state.db);
    store.state.db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(schema);
    const rows = tableRows(store.db, duplicate.table);

    const refused = reopen(store);
    const message = refused.error?.message ?? '';
    assert.ok(message.includes(`unique index ${name} cannot be built because existing rows repeat its key: ${duplicate.key} in rowids `), `${name}: ${message}`);
    assert.deepEqual(/in rowids ([\d, ]+)$/.exec(message)[1].split(', ').map(Number).sort((a, b) => a - b), duplicate.rowids);
    assert.deepEqual(refused.lines, []);
    assert.equal(storedIndexSql(store.db, name), undefined, `${name}: the failed step left no index behind`);
    assert.deepEqual(tableRows(store.db, duplicate.table), rows);
    assert.equal(storedSchemaVersion(store.db), schema, `${name}: the step rolled back`);
  }
});

test('a unique index refusal still names the rows when a reader arrives during the rebuild', { timeout: 30000 }, t => {
  const name = 'provision_conductor_unique';
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  seed(store.state);
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);
  const duplicate = DUPLICATES[name](store.state.db);

  const reader = new DatabaseSync(store.db);
  const exec = DatabaseSync.prototype.exec;
  let readerHeld = false;
  DatabaseSync.prototype.exec = function interposed(sql) {
    if (this !== reader && !readerHeld && sql === 'SAVEPOINT schema_index_rebuild') {
      exec.call(this, 'PRAGMA busy_timeout = 50');
      exec.call(reader, 'BEGIN');
      reader.prepare('SELECT count(*) AS n FROM meta').get();
      readerHeld = true;
    }
    return exec.call(this, sql);
  };
  let refused;
  try {
    refused = reopen(store);
  } finally {
    DatabaseSync.prototype.exec = exec;
    if (readerHeld) exec.call(reader, 'ROLLBACK');
    reader.close();
  }
  assert.equal(readerHeld, true);
  assert.ok(refused.error?.message.includes(`unique index ${name} cannot be built because existing rows repeat its key: ${duplicate.key}`), refused.error?.message);
  assert.equal(storedIndexSql(store.db, name), stale);
});

function holdLockBetweenDropAndCreate(store, name) {
  const other = new DatabaseSync(store.db);
  other.exec('PRAGMA busy_timeout = 0');
  const exec = DatabaseSync.prototype.exec;
  const seen = { writerRefused: null, readerHeld: false };
  DatabaseSync.prototype.exec = function interposed(sql) {
    const result = exec.call(this, sql);
    if (this !== other && !seen.readerHeld && dropRebuildStatement(name).test(sql)) {
      exec.call(this, 'PRAGMA busy_timeout = 50');
      try {
        exec.call(other, 'BEGIN IMMEDIATE');
        exec.call(other, 'ROLLBACK');
        seen.writerRefused = false;
      } catch (error) {
        seen.writerRefused = /database is locked/.test(error.message);
      }
      exec.call(other, 'BEGIN');
      other.prepare('SELECT count(*) AS n FROM meta').get();
      seen.readerHeld = true;
    }
    return result;
  };
  try {
    return { ...reopen(store), ...seen };
  } finally {
    DatabaseSync.prototype.exec = exec;
    if (seen.readerHeld) exec.call(other, 'ROLLBACK');
    other.close();
  }
}

test('a lock held between the drop and the create of a rebuild fails the open and leaves the index present', { timeout: 30000 }, t => {
  const name = 'provision_conductor_unique';
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  seed(store.state);
  const expected = storedIndexSql(store.db, name);
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);

  const held = holdLockBetweenDropAndCreate(store, name);
  assert.equal(held.readerHeld, true, 'the lock was taken between the drop and the create');
  assert.match(held.error?.message ?? '', /database is locked/);
  assert.equal(storedIndexSql(store.db, name), stale, 'the index is still present after the failed open');
  assert.equal(held.writerRefused, true, 'no other writer can take the write lock between the drop and the create');

  const retried = reopen(store);
  assert.equal(retried.error, undefined);
  assert.equal(storedIndexSql(store.db, name), expected);
  assert.equal(retried.lines.length, 1);
});

const CRASH_BETWEEN_DROP_AND_CREATE = `
const { DatabaseSync } = require('node:sqlite');
const [dbPath, statePath, pattern] = process.argv.slice(1);
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function interposed(sql) {
  const result = exec.call(this, sql);
  if (new RegExp(pattern).test(sql)) process.kill(process.pid, 'SIGKILL');
  return result;
};
const { SurfaceState } = require(statePath);
new SurfaceState(dbPath);
`;

test('a crash between the drop and the create of a rebuild leaves the index present', { timeout: 30000 }, t => {
  const name = 'provision_conductor_unique';
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  seed(store.state);
  const expected = storedIndexSql(store.db, name);
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);
  store.state.close();
  store.state = null;

  const child = spawnSync(process.execPath, ['-e', CRASH_BETWEEN_DROP_AND_CREATE, store.db, STATE_MODULE, dropRebuildStatement(name).source], {
    encoding: 'utf8',
    timeout: 20000,
    killSignal: 'SIGKILL'
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(storedIndexSql(store.db, name), stale, 'the index is still present after the crash');

  const retried = reopen(store);
  assert.equal(retried.error, undefined);
  assert.equal(storedIndexSql(store.db, name), expected);
  assert.equal(retried.lines.length, 1);
});

const indexNamesCreatedIn = text => [...text.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)/gi)].map(([, name]) => name);

test('every index the schema creates is in the checked list', t => {
  const checked = INDEX_DEFINITIONS.map(definition => definition.name).sort();
  const store = openStore(t);
  const stored = store.state.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all()
    .map(row => row.name);
  assert.deepEqual(stored, checked);

  const createdInSource = new Set();
  for (const file of fs.readdirSync(SOURCE_ROOT, { recursive: true })) {
    if (!/\.(?:c?js|ts)$/.test(file)) continue;
    for (const name of indexNamesCreatedIn(fs.readFileSync(path.join(SOURCE_ROOT, file), 'utf8'))) createdInSource.add(name);
  }
  assert.ok(createdInSource.size > 0, 'the source scan finds the migration statements');
  assert.deepEqual([...createdInSource].filter(name => !checked.includes(name)), []);
});

test('the source scan finds an index statement in a migration step whatever its letter case or quoting', () => {
  const migrationStep = `
    this.db.exec(\`
      create index if not exists lower_case_idx on receipts(kind);
      Create Unique Index Mixed_Case_Unique ON bindings(provider, workspace);
      CREATE INDEX IF NOT EXISTS "quoted_idx" ON messages(state);
    \`);`;
  assert.deepEqual(indexNamesCreatedIn(migrationStep), ['lower_case_idx', 'Mixed_Case_Unique', 'quoted_idx']);
});
