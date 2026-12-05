'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SurfaceState } = require('../src/state');
const { INDEX_DEFINITIONS, ensureSchemaIndex, ensureSchemaIndexes } = require('../src/state/schema/indexes');
const { CHILD_SELF_EXIT_MS, CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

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

function reopen(store, writeFails = () => false) {
  store.state?.close();
  store.state = null;
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = chunk => {
    if (writeFails(String(chunk))) throw new Error('planted stderr failure');
    lines.push(String(chunk));
    return true;
  };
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
    assert.match(rebuilt.lines[0], new RegExp(`rebuilt index ${name}\\b`), 'other suites assert this text is absent, so it must stay this text');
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

// One row per call that collects its rebuild for the step to log after COMMIT.
const STEP_REBUILDS = [
  { name: 'bindings_conductor_unique', schema: '1.2' },
  { name: 'provision_conductor_unique', schema: '1.2' },
  { name: 'messages_delivery_backfill_idx', schema: '1.6' }
];

function staleStepStore(t, name, schema) {
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  seed(store.state);
  const expected = storedIndexSql(store.db, name);
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);
  store.state.db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(schema);
  return { store, expected, stale };
}

function dropTrigger(dbPath, name) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`DROP TRIGGER ${name}`);
  } finally {
    db.close();
  }
}

test('a migration step that rebuilds an index and then fails logs no rebuild and keeps the stored index, and logs it once the step commits', t => {
  for (const { name, schema } of STEP_REBUILDS) {
    const { store, expected, stale } = staleStepStore(t, name, schema);
    store.state.db.exec("CREATE TRIGGER fail_step BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT, 'step failed after the rebuild'); END");

    const failed = reopen(store);
    assert.match(failed.error?.message ?? '', /step failed after the rebuild/, name);
    assert.deepEqual(failed.lines, [], `${name}: no line for a rebuild the step rolled back`);
    assert.equal(storedIndexSql(store.db, name), stale, name);
    assert.equal(storedSchemaVersion(store.db), schema, name);

    dropTrigger(store.db, 'fail_step');
    const migrated = reopen(store);
    assert.equal(migrated.error, undefined, name);
    assert.equal(migrated.lines.length, 1, name);
    assert.match(migrated.lines[0], new RegExp(`\\b${name}\\b`));
    assert.equal(storedIndexSql(store.db, name), expected, name);
  }
});

const SQLITE_BUSY = 5;

// The store keeps SQLite's rollback journal, where a reader's shared lock blocks the exclusive lock a COMMIT takes but not the step's BEGIN IMMEDIATE.
function refuseFirstCommit(store) {
  const reader = new DatabaseSync(store.db);
  const exec = DatabaseSync.prototype.exec;
  const seen = { readerHeld: false, commitRefused: false };
  DatabaseSync.prototype.exec = function interposed(sql) {
    if (this === reader || seen.readerHeld || sql !== 'COMMIT') return exec.call(this, sql);
    exec.call(this, 'PRAGMA busy_timeout = 50');
    exec.call(reader, 'BEGIN');
    reader.prepare('SELECT count(*) AS n FROM meta').get();
    seen.readerHeld = true;
    try {
      return exec.call(this, sql);
    } catch (error) {
      seen.commitRefused = error?.errcode === SQLITE_BUSY;
      throw error;
    }
  };
  try {
    return { ...reopen(store), ...seen };
  } finally {
    DatabaseSync.prototype.exec = exec;
    if (seen.readerHeld) exec.call(reader, 'ROLLBACK');
    reader.close();
  }
}

test('a migration step whose COMMIT is refused while a reader holds the store logs no rebuild and keeps the stored index', { timeout: 30000 }, t => {
  for (const { name, schema } of STEP_REBUILDS) {
    const { store, stale } = staleStepStore(t, name, schema);

    const refused = refuseFirstCommit(store);
    assert.equal(refused.commitRefused, true, `${name}: the step's own COMMIT was refused`);
    assert.notEqual(refused.error, undefined, name);
    assert.deepEqual(refused.lines, [], `${name}: no line for a rebuild the refused COMMIT left uncommitted`);
    assert.equal(storedIndexSql(store.db, name), stale, name);
    assert.equal(storedSchemaVersion(store.db), schema, name);
  }
});

test('a step whose committed rebuild cannot be logged still runs the rest of the open', t => {
  const later = INDEX_DEFINITIONS.find(candidate => candidate.name === 'acknowledgment_receipt_idx');
  for (const { name, schema } of STEP_REBUILDS) {
    const { store } = staleStepStore(t, name, schema);
    const laterExpected = storedIndexSql(store.db, later.name);
    replaceIndex(store, later.name, staleDefinition(store.state, later));
    store.state.db.exec('DROP TABLE thread_enrollments');

    const failed = reopen(store, line => line.includes(`rebuilt index ${name} `));
    assert.match(failed.error?.message ?? '', /planted stderr failure/, name);
    assert.equal(storedIndexSql(store.db, later.name), laterExpected, `${name}: the full index check after the step ran`);
    assert.doesNotThrow(() => new SurfaceState(store.db, { requireCurrentSchema: true }).close(), `${name}: an open that requires the current schema is not refused`);
  }
});

const LATER_REFUSAL = 'bindings_native_id_unique';
const STEP_SCHEMAS = [...new Set(STEP_REBUILDS.map(row => row.schema))];
const loggedNames = lines => lines.map(line => /rebuilt index (\w+)/.exec(line)?.[1]);

// Every rebuild the step collects, then repeated rows that make the full index check after its COMMIT refuse the open.
function stepThenLaterRefusal(t, schema) {
  const names = STEP_REBUILDS.filter(row => row.schema === schema).map(row => row.name);
  const store = openStore(t);
  seed(store.state);
  const expected = names.map(name => storedIndexSql(store.db, name));
  for (const name of [...names, LATER_REFUSAL]) {
    replaceIndex(store, name, staleDefinition(store.state, INDEX_DEFINITIONS.find(candidate => candidate.name === name)));
  }
  DUPLICATES[LATER_REFUSAL](store.state.db);
  store.state.db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(schema);
  return { store, names, expected };
}

test('a step logs every rebuild it committed when the index check after it refuses the open, and the open fails with that refusal', t => {
  for (const schema of STEP_SCHEMAS) {
    const { store, names, expected } = stepThenLaterRefusal(t, schema);

    const failed = reopen(store);
    assert.match(failed.error?.message ?? '', new RegExp(`unique index ${LATER_REFUSAL} cannot be built`), schema);
    assert.deepEqual(loggedNames(failed.lines), names, `${schema}: one line per committed rebuild`);
    assert.deepEqual(names.map(name => storedIndexSql(store.db, name)), expected, `${schema}: the logged rebuilds persisted`);
    assert.notEqual(storedSchemaVersion(store.db), schema, `${schema}: the step committed`);
  }
});

test('a line write that fails does not hide a later refusal of the open, and the step still writes its other lines', t => {
  for (const schema of STEP_SCHEMAS) {
    const { store, names } = stepThenLaterRefusal(t, schema);
    const [unwritable, ...writable] = names;

    const failed = reopen(store, line => line.includes(`rebuilt index ${unwritable} `));
    assert.match(failed.error?.message ?? '', new RegExp(`unique index ${LATER_REFUSAL} cannot be built`), schema);
    assert.deepEqual(loggedNames(failed.lines), writable, schema);
  }
});

test('a 1.1 store runs every later step in the same open and logs what they commit, and keeps its 1.1 step when the next one fails', t => {
  const name = 'bindings_conductor_unique';
  const migrating = staleStepStore(t, name, '1.1');
  const migrated = reopen(migrating.store);
  assert.equal(migrated.error, undefined);
  assert.deepEqual(loggedNames(migrated.lines), [name]);
  assert.equal(storedIndexSql(migrating.store.db, name), migrating.expected);

  const failing = staleStepStore(t, name, '1.1');
  failing.store.state.db.exec("CREATE TRIGGER fail_step BEFORE UPDATE ON meta WHEN NEW.value != '1.2' BEGIN SELECT RAISE(ABORT, 'step failed after the rebuild'); END");
  const failed = reopen(failing.store);
  assert.match(failed.error?.message ?? '', /step failed after the rebuild/);
  assert.deepEqual(failed.lines, [], 'no line for the rebuild the failed step rolled back');
  assert.equal(storedIndexSql(failing.store.db, name), failing.stale);
  assert.equal(storedSchemaVersion(failing.store.db), '1.2', 'the 1.1 step stays committed');
});

test('every index rebuild entry refuses a caller that does not say whether its release is the commit, and null inside an open transaction', t => {
  const { state } = openStore(t);
  const entries = {
    ensureSchemaIndex: uncommitted => ensureSchemaIndex(state.db, 'messages_state_idx', uncommitted),
    ensureSchemaIndexes: uncommitted => ensureSchemaIndexes(state.db, uncommitted),
    ensureThreadEnrollmentSchema: uncommitted => state.ensureThreadEnrollmentSchema(uncommitted),
    ensureDirectPostIndexes: uncommitted => state.ensureDirectPostIndexes(uncommitted)
  };
  for (const [entry, call] of Object.entries(entries)) {
    assert.throws(() => call(), TypeError, entry);
    assert.doesNotThrow(() => call(null), entry);
    state.db.exec('BEGIN');
    try {
      assert.throws(() => call(null), TypeError, `${entry}: null inside a transaction, where every index already matches`);
      assert.doesNotThrow(() => call([]), entry);
    } finally {
      state.db.exec('ROLLBACK');
    }
  }
});

test('the open-transaction check of a call that logs at once takes no lock and writes nothing', t => {
  const store = openStore(t);
  store.state.close();
  store.state = null;
  const db = new DatabaseSync(store.db);
  const holder = new DatabaseSync(store.db);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const before = fs.readFileSync(store.db);
    // Another connection holds the exclusive lock until the check's COMMIT, so any lock the check takes fails at once.
    holder.exec('BEGIN EXCLUSIVE');
    let held = true;
    db.exec = sql => {
      const result = DatabaseSync.prototype.exec.call(db, sql);
      if (held && sql === 'COMMIT') {
        holder.exec('ROLLBACK');
        held = false;
      }
      return result;
    };
    try {
      ensureSchemaIndex(db, 'messages_state_idx', null);
    } finally {
      if (held) holder.exec('ROLLBACK');
    }
    assert.equal(held, false, 'the check ran under the held lock');
    assert.deepEqual(fs.readFileSync(store.db), before);
    assert.deepEqual(fs.readdirSync(store.dir), [path.basename(store.db)]);
  } finally {
    db.close();
    holder.close();
  }
});

test('the open-transaction check whose COMMIT is refused reports the refusal and leaves no transaction or lock behind', t => {
  const store = openStore(t);
  const { db } = store.state;
  for (let index = 0; index < 3; index++) store.state.receipt(null, 'fixture', { index });
  const other = new DatabaseSync(store.db);
  t.after(() => other.close());
  other.exec('PRAGMA busy_timeout = 0');

  const running = db.prepare("UPDATE receipts SET kind='touched' WHERE kind='fixture' RETURNING id").iterate();
  running.next();
  assert.throws(() => ensureSchemaIndex(db, 'messages_state_idx', null), /cannot commit transaction - SQL statements in progress/);
  [...running];

  assert.doesNotThrow(() => { db.exec('BEGIN'); db.exec('ROLLBACK'); }, 'the connection has no transaction open');
  assert.doesNotThrow(() => { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); }, 'another connection can take the write lock');
});

// Exact bytes, since `ulimit -f` counts 512-byte blocks in some shells and 1024-byte blocks in others.
// The alarm survives exec, so the child ends on its own deadline even while SQLite blocks its event loop.
const LIMIT_FILE_SIZE = 'import os, resource, signal, sys\nlimit = int(sys.argv[1])\nresource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))\nsignal.alarm(int(sys.argv[2]))\nos.execv(sys.argv[3], sys.argv[3:])\n';
const OPEN_AND_REPORT = `
const { DatabaseSync } = require('node:sqlite');
const exec = DatabaseSync.prototype.exec;
const report = {};
DatabaseSync.prototype.exec = function traced(sql) {
  if (sql === 'SAVEPOINT schema_index_rebuild') {
    report.settings ??= Object.fromEntries(['page_size', 'cache_size', 'journal_mode'].map(name => [name, Object.values(this.prepare('PRAGMA ' + name).get())[0]]));
  }
  try { return exec.call(this, sql); } catch (error) { if (sql === 'ROLLBACK TO schema_index_rebuild') report.rollback = error.message; throw error; }
};
const { SurfaceState } = require(process.argv[2]);
try { new SurfaceState(process.argv[1]).close(); } catch (error) { report.open = error.message; }
process.stdout.write(JSON.stringify(report));
`;
// The limit is sized for these: with another page size, page cache or journal, the I/O error lands in another statement.
const REBUILD_STORAGE_SETTINGS = { page_size: 4096, cache_size: -2000, journal_mode: 'delete' };

test('a rebuild that fails after SQLite rolled the whole transaction back reports the original error', { timeout: CHILD_TEST_TIMEOUT_MS }, t => {
  const name = 'receipts_channel_kind_idx';
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  const insert = store.state.db.prepare("INSERT INTO receipts(kind, detail, created_at) VALUES('fixture', ?, 't')");
  store.state.db.exec('BEGIN');
  for (let index = 0; index < 2000; index++) insert.run(JSON.stringify({ channelId: String(index).padStart(2000, '0') }));
  store.state.db.exec('COMMIT');
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);
  store.state.db.exec('VACUUM');
  store.state.close();
  store.state = null;

  // The rebuilt index outgrows the page cache, and a spill past the file-size limit is an I/O error inside CREATE INDEX, which makes SQLite roll the whole transaction back.
  const limit = fs.statSync(store.db).size;
  const child = spawnSync('python3', ['-I', '-c', LIMIT_FILE_SIZE, String(limit), String(Math.ceil(CHILD_SELF_EXIT_MS / 1000)), process.execPath,
    '--disable-warning=ExperimentalWarning', '-e', OPEN_AND_REPORT, store.db, STATE_MODULE],
  { encoding: 'utf8', timeout: CHILD_KILL_MS, killSignal: 'SIGKILL' });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, `${child.signal ?? ''} ${child.stderr}`);
  const report = JSON.parse(child.stdout);
  assert.deepEqual(report.settings, REBUILD_STORAGE_SETTINGS, 'a storage setting the file-size limit is sized for moved');
  assert.match(report.rollback ?? '', /no such savepoint: schema_index_rebuild/, 'SQLite had already dropped the savepoint when the rebuild rolled back');
  assert.equal(report.open, 'state database is not usable: disk I/O error');
  assert.equal(storedIndexSql(store.db, name), stale);
});

test('a rebuild whose rollback also fails reports the original error and the rollback error', t => {
  const name = 'provision_conductor_unique';
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const store = openStore(t);
  seed(store.state);
  const stale = staleDefinition(store.state, definition);
  replaceIndex(store, name, stale);
  DUPLICATES[name](store.state.db);

  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function interposed(sql) {
    if (sql === 'ROLLBACK TO schema_index_rebuild') throw new Error('planted rollback failure');
    return exec.call(this, sql);
  };
  let refused;
  try {
    refused = reopen(store);
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  const message = refused.error?.message ?? '';
  assert.match(message, /UNIQUE constraint failed: provision_intents\.provider, provision_intents\.conductor_id/);
  assert.match(message, /planted rollback failure/);
  assert.equal(storedIndexSql(store.db, name), stale, 'closing the connection rolls the open transaction back');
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

// A comment between keywords reads as space; it is not stripped, since `--` also starts CLI flags in this source.
// A statement assembled from string pieces, or a name built with ${}, does not appear in the source text, so no scan of it can see one.
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\n]*\n)+`;
const INDEX_STATEMENT = new RegExp(String.raw`CREATE${GAP}(?:UNIQUE${GAP})?INDEX${GAP}(?:IF${GAP}NOT${GAP}EXISTS${GAP})?["\x60[]?(?:\w+["\x60\]]?(?:${GAP})?\.(?:${GAP})?["\x60[]?)?(\w+)`, 'gi');
const indexNamesCreatedIn = text => [...text.matchAll(INDEX_STATEMENT)].map(([, name]) => name);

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

test('the source scan reads through a comment between keywords and reads a schema-qualified name after the dot', () => {
  const migrationStep = `
    this.db.exec(\`
      CREATE /* planted */ INDEX block_comment_idx ON receipts(kind);
      CREATE UNIQUE -- planted
        INDEX IF NOT EXISTS line_comment_idx ON bindings(provider, workspace);
      CREATE INDEX main.qualified_idx ON messages(state);
      CREATE INDEX IF NOT EXISTS "main"."quoted_qualified_idx" ON messages(state);
      CREATE INDEX main . spaced_qualified_idx ON messages(state);
    \`);`;
  assert.deepEqual(indexNamesCreatedIn(migrationStep), ['block_comment_idx', 'line_comment_idx', 'qualified_idx', 'quoted_qualified_idx', 'spaced_qualified_idx']);
});
