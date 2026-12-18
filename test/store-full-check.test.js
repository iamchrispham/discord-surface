'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState } = require('../src/state');
const { compactStore } = require('../src/state/store-compaction');
const { CODEX_ID } = require('./surface-fixtures');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
// Ends each command at its own deadline and, given a marker, stops the Gateway before any step toward Discord.
const PRELOAD = path.join(__dirname, 'helpers', 'store-open-preload.cjs');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_')));
const DAMAGED_KIND = 'damaged-index-entry';
const FULL_SCAN = /^PRAGMA\s+(?:integrity_check|foreign_key_check)$/i;
const NOT_USABLE = check => `discord-surface: state database is not usable: state ${check} check failed\n`;

function store(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'store-full-check-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  try {
    state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
    state.bind({ channelId: '1000', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    state.receipt(null, DAMAGED_KIND, {});
  } finally { state.close(); }
  fs.writeFileSync(path.join(dir, 'discord.secret'), 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  return { dir, db };
}

function write(db, sql, ...values) {
  const raw = new DatabaseSync(db, { enableForeignKeyConstraints: false });
  try { raw.prepare(sql).run(...values); } finally { raw.close(); }
}

// A clicked button stores its message without a delivery channel, which the next writable open fills in.
const withPendingBackfill = ({ dir, db }) => write(db, `INSERT INTO messages(discord_id, guild_id, channel_id, author_id, content,
  attachments, provider, native_id, workspace, generation, state, created_at, updated_at)
  VALUES('2000', 'guild-1', '1000', 'operator-1', 'clicked', '[]', 'codex', ?, ?, 1, 'accepted', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
CODEX_ID, dir);

const withOrphanReceipt = ({ db }) => write(db,
  "INSERT INTO receipts(discord_id, kind, detail, created_at) VALUES('missing-message', 'orphan', '{}', '2026-01-01T00:00:00.000Z')");

// One byte of the index entry changes in the index's own page, so the index no longer matches its table. Only a whole-store
// scan reads that page: no open, no binding read and no read of that receipt by id does.
function damageIndex({ db }) {
  const raw = new DatabaseSync(db, { readOnly: true });
  let rootpage;
  let pageSize;
  try {
    ({ rootpage } = raw.prepare("SELECT rootpage FROM sqlite_master WHERE name='acknowledgment_receipt_idx'").get());
    pageSize = raw.prepare('PRAGMA page_size').get().page_size;
  } finally { raw.close(); }
  const bytes = fs.readFileSync(db);
  const page = bytes.subarray((rootpage - 1) * pageSize, rootpage * pageSize);
  const at = page.indexOf(DAMAGED_KIND);
  assert.ok(at >= 0, 'the index page holds no entry to damage');
  page[at + DAMAGED_KIND.length - 1] ^= 0x20;
  fs.writeFileSync(db, bytes);
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const listing = dir => fs.readdirSync(dir).sort().map(name => `${name} ${fs.lstatSync(path.join(dir, name)).size}`);

function cli(args, env = {}) {
  return spawnSync(process.execPath, ['--require', PRELOAD, CLI, ...args],
    { cwd: ROOT, env: { ...ENV, NODE_OPTIONS: '', ...env }, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
}

// The public command. Both processes it runs, `start` and the runtime it launches, log their scans and stop before Discord.
function start({ dir }) {
  const scans = path.join(dir, 'scans.log');
  const marker = path.join(dir, 'client-marker');
  const envRecord = path.join(dir, 'runtime-env.json');
  const preloads = [PRELOAD, ...['store-scan-log.cjs', 'runtime-env-record.cjs'].map(name => path.join(__dirname, 'helpers', name))]
    .map(file => `--require=${JSON.stringify(file)}`).join(' ');
  const result = spawnSync(process.execPath, [CLI, 'start', '--state-dir', dir], { cwd: ROOT, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
    env: { ...ENV, NODE_OPTIONS: preloads, TMPDIR: dir, DISCORD_SURFACE_TEST_SCAN_LOG: scans, DISCORD_SURFACE_TEST_CLIENT_MARKER: marker,
      DISCORD_SURFACE_TEST_ENV_RECORD: envRecord } });
  const scanned = fs.existsSync(scans) ? fs.readFileSync(scans, 'utf8').trim().split('\n').map(line => line.replace(/^\d+ /, '')) : [];
  const runtimeEnv = fs.existsSync(envRecord) ? JSON.parse(fs.readFileSync(envRecord, 'utf8')) : null;
  return { ...result, scanned, reachedDiscord: fs.existsSync(marker), runtimeEnv };
}

const receiptCount = db => {
  const raw = new DatabaseSync(db, { readOnly: true });
  try { return raw.prepare('SELECT COUNT(*) AS count FROM receipts').get().count; } finally { raw.close(); }
};
const olderVersion = ({ db }) => write(db, "UPDATE meta SET value='1.7' WHERE key='schema'");

function statementsRun(open) {
  const { prototype } = DatabaseSync;
  const { prepare, exec } = prototype;
  const seen = [];
  prototype.prepare = function (sql, ...rest) { seen.push(String(sql)); return prepare.call(this, sql, ...rest); };
  prototype.exec = function (sql, ...rest) { seen.push(String(sql)); return exec.call(this, sql, ...rest); };
  try { open(); } finally {
    prototype.prepare = prepare;
    prototype.exec = exec;
  }
  return seen.flatMap(sql => sql.split(';')).map(sql => sql.trim()).filter(Boolean);
}

test('an ordinary open runs only checks whose cost does not grow with the store, and an open that asks runs both scans', t => {
  const fixture = store(t);
  withPendingBackfill(fixture);
  // Writable first, so it meets the delivery backfill a clicked button leaves.
  const opens = [['writable', {}], ['read-only', { readOnly: true }], ['current schema', { requireCurrentSchema: true }]];
  for (const [name, options] of opens) {
    const statements = statementsRun(() => new SurfaceState(fixture.db, options).close());
    assert.deepEqual(statements.filter(sql => FULL_SCAN.test(sql)), [], `the ${name} open scanned the whole store`);
    assert.ok(statements.includes('PRAGMA integrity_check(bindings)'), `the ${name} open did not check the bindings table`);
    assert.ok(statements.includes('PRAGMA cell_size_check = ON'), `the ${name} open did not turn on the page check`);
  }
  const asked = statementsRun(() => new SurfaceState(fixture.db, { readOnly: true, fullCheck: true }).close());
  assert.deepEqual(asked.filter(sql => FULL_SCAN.test(sql)), ['PRAGMA integrity_check', 'PRAGMA foreign_key_check']);
});

test('the Gateway refuses a store with a damaged index at start, before it writes anything or takes a step toward Discord', t => {
  const fixture = store(t);
  withPendingBackfill(fixture);
  damageIndex(fixture);
  const marker = path.join(fixture.dir, 'client-marker');
  const bytes = sha256(fixture.db);
  const files = listing(fixture.dir);
  const result = cli(['run', '--state-dir', fixture.dir], { DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_SURFACE_TEST_CLIENT_MARKER: marker });
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.stderr, NOT_USABLE('integrity'));
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(marker), false, 'the refused start took a step toward Discord');
  assert.equal(sha256(fixture.db), bytes, 'the refused start wrote to the store');
  assert.deepEqual(listing(fixture.dir), files, 'the refused start left a pid file, a lock or another file');
});

test('the public start refuses a damaged store before it writes anything, also when the store needs a version step', t => {
  const cases = [
    ['a damaged index', 'integrity', damageIndex],
    ['a receipt naming a missing message', 'foreign key', withOrphanReceipt],
    ['a damaged index and an older schema version', 'integrity', fixture => { olderVersion(fixture); damageIndex(fixture); }]
  ];
  for (const [name, check, damage] of cases) {
    const fixture = store(t);
    withPendingBackfill(fixture);
    damage(fixture);
    const bytes = sha256(fixture.db);
    const receipts = receiptCount(fixture.db);
    const result = start(fixture);
    assert.equal(result.stderr, NOT_USABLE(check), name);
    assert.notEqual(result.status, 0, name);
    assert.equal(sha256(fixture.db), bytes, `${name}: the refused start wrote to the store`);
    assert.equal(receiptCount(fixture.db), receipts, name);
    assert.equal(result.reachedDiscord, false, `${name}: the refused start took a step toward Discord`);
  }
});

test('the public start scans a sound store once and starts as before, also when it steps the schema version', t => {
  for (const [name, prepare] of [['current version', () => {}], ['older version', olderVersion]]) {
    const fixture = store(t);
    withPendingBackfill(fixture);
    prepare(fixture);
    const result = start(fixture);
    assert.match(result.stderr, /the fixture stops before Discord/, name);
    assert.equal(result.reachedDiscord, true, name);
    assert.deepEqual(result.scanned, ['PRAGMA integrity_check', 'PRAGMA foreign_key_check'], `${name}: scans of one start`);
    assert.equal(fs.existsSync(path.join(fixture.dir, 'runtime.pid')), false, name);
    const reopened = new SurfaceState(fixture.db, { readOnly: true });
    try {
      assert.equal(reopened.db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, '1.8', name);
    } finally { reopened.close(); }
  }
});

test('the runtime that start launches no longer holds the variable that says the store was checked, so nothing it starts inherits it', t => {
  const result = start(store(t));
  assert.equal(result.reachedDiscord, true, result.stderr);
  assert.deepEqual(result.runtimeEnv, { DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_SURFACE_STORE_CHECKED: null });
});

test('a migration to the current schema version refuses a damaged store before it changes anything, and checks a sound one once', t => {
  const damaged = store(t);
  olderVersion(damaged);
  damageIndex(damaged);
  const bytes = sha256(damaged.db);
  assert.throws(() => new SurfaceState(damaged.db), { message: 'state database is not usable: state integrity check failed' });
  assert.equal(sha256(damaged.db), bytes, 'the refused migration changed the store');
  const sound = store(t);
  olderVersion(sound);
  const statements = statementsRun(() => new SurfaceState(sound.db).close());
  assert.deepEqual(statements.filter(sql => FULL_SCAN.test(sql)), ['PRAGMA integrity_check', 'PRAGMA foreign_key_check']);
  const reopened = new SurfaceState(sound.db, { readOnly: true });
  try {
    assert.equal(reopened.db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, '1.8');
  } finally { reopened.close(); }
});

test('verify-store exits 0 on a sound store, and 1 naming the check a damaged store fails, and changes neither', t => {
  const sound = store(t);
  // A writable open would fill this in, so the bytes below also show the store was opened read-only.
  withPendingBackfill(sound);
  const bytes = sha256(sound.db);
  const passed = cli(['verify-store', '--state-dir', sound.dir]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(JSON.parse(passed.stdout), { db: sound.db, integrityCheck: 'ok', foreignKeyCheck: 'ok' });
  assert.equal(sha256(sound.db), bytes, 'verify-store wrote to a sound store');
  for (const [check, damage] of [['integrity', damageIndex], ['foreign key', withOrphanReceipt]]) {
    const damaged = store(t);
    damage(damaged);
    const before = sha256(damaged.db);
    const failed = cli(['verify-store', '--state-dir', damaged.dir]);
    assert.equal(failed.stderr, NOT_USABLE(check));
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.equal(sha256(damaged.db), before, `verify-store wrote to a store failing its ${check} check`);
  }
});

test('compaction refuses a compacted copy with a foreign key violation', async t => {
  const fixture = store(t);
  withOrphanReceipt(fixture);
  await assert.rejects(compactStore({ dbPath: fixture.db, gatewayStatus: () => ({ state: 'stopped' }) }),
    { message: /^compacted store failed its checks: foreign_key_check: receipts row \d+ names a missing messages row$/ });
});
