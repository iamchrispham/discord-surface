'use strict';
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { fixture, addRecipient } = require('./fixtures/peer-fixture');
const { CHILD_SELF_EXIT_MS, CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');
const { KINDS } = require('../src/agent-message');
const { openStore } = require('../src/state/store-open');
const { processIdentity } = require('../dist/claude/socket-ownership/lock-owner.js');

const CLI = path.resolve(__dirname, '../src/cli.js');
const NATIVE_ID = '11111111-1111-1111-1111-111111111111';
const CORRELATION_ID = 'interrupted-write';
const CLI_DEADLINE = `data:text/javascript,setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS}).unref()`;

function interruptedStore(t) {
  const f = fixture(t);
  const source = f.state.dbPath;
  f.state.db.prepare("UPDATE bindings SET provider='codex' WHERE channel_id='101'").run();
  f.enroll('102');
  const caller = f.state.getBinding('101');
  const recipient = addRecipient(f);
  const packet = {
    id: CORRELATION_ID, kind: KINDS.REQUEST,
    source: { guildId: '100', channelId: '102', provider: 'codex', nativeId: NATIVE_ID, generation: caller.generation },
    target: { guildId: '100', channelId: '202', provider: 'codex', nativeId: recipient.nativeId, generation: recipient.generation },
    routingVersion: 2, replyTo: null, text: 'inspect this request'
  };
  f.state.receipt(null, 'direct-post-attempt', {
    journal: 'direct-post-v1', requestId: packet.id, guildId: caller.guildId,
    channelId: caller.channelId, provider: caller.provider, nativeId: caller.nativeId, generation: caller.generation,
    partIndex: 0, partCount: 1, attemptId: 'journal-fixture', agentPacket: packet
  });
  f.state.close();

  const dir = path.join(fs.realpathSync.native(path.dirname(source)), 'interrupted');
  fs.mkdirSync(dir);
  const db = path.join(dir, 'surface.sqlite');
  const journal = `${db}-journal`;
  const clean = fs.readFileSync(source);
  const writer = new DatabaseSync(source);
  try {
    writer.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=2; BEGIN');
    try {
      writer.exec("UPDATE config SET value='uncommitted'; CREATE TABLE spill (value TEXT)");
      const insert = writer.prepare('INSERT INTO spill VALUES (?)');
      for (let row = 0; row < 96; row++) insert.run('x'.repeat(4000));
      // The spilled pages and journal together capture the on-disk transaction before SQLite can roll it back.
      fs.copyFileSync(source, db);
      fs.copyFileSync(`${source}-journal`, journal);
    } finally { writer.exec('ROLLBACK'); }
  } finally { writer.close(); }
  assert.equal(fs.readFileSync(db).equals(clean), false, 'the uncommitted pages must reach the copied store');
  fs.writeFileSync(path.join(dir, 'neighbor.txt'), 'unchanged');
  return { dir, db, journal };
}

function contents(dir) {
  return Object.fromEntries(fs.readdirSync(dir).map(name => [
    name, createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')
  ]));
}

function cli(dir, ...args) {
  const result = spawnSync(process.execPath, ['--import', CLI_DEADLINE, CLI, ...args, '--state-dir', dir], {
    encoding: 'utf8', timeout: CHILD_KILL_MS, killSignal: 'SIGKILL',
    env: { ...process.env, CODEX_SESSION_ID: NATIVE_ID, CODEX_THREAD_ID: NATIVE_ID }
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

const courierInput = (dir, db) => cli(dir, 'courier-input', '--db', db, '--courier-route-id', 'route-1',
  '--message-id', 'message-1', '--attempt-id', 'attempt-1', '--native-id', NATIVE_ID);

function cleanStore(t) {
  const f = fixture(t);
  f.state.close();
  const dir = fs.realpathSync.native(path.dirname(f.state.dbPath));
  return { dir, db: path.join(dir, 'surface.sqlite') };
}

const holdMaintenance = db => fs.writeFileSync(`${db}.maintenance`,
  JSON.stringify({ pid: process.pid, start: processIdentity(process.pid) }));

const journalLine = journal => `the store could not be opened: ${journal} was left by an interrupted write. `
  + 'Run `discord-surface status` on the same store to recover it (the store file must be writable)';

function assertJournalRefusal(result, journal) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `discord-surface: ${journalLine(journal)}\n`);
}

test('peer-result names an interrupted write journal and leaves recovery to status', t => {
  const { dir, db, journal } = interruptedStore(t);
  const args = ['peer-result', '--provider', 'codex', '--correlation-id', CORRELATION_ID];
  const before = contents(dir);
  const result = cli(dir, ...args);
  assert.deepEqual(contents(dir), before, 'peer-result changed the store directory');
  assertJournalRefusal(result, journal);

  const repair = cli(dir, 'status');
  assert.equal(repair.status, 0, repair.stderr);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(JSON.parse(repair.stdout).config.operatorId, '900');
  const recovered = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(recovered.prepare("SELECT name FROM sqlite_master WHERE name='spill'").get(), undefined);
  } finally { recovered.close(); }
  const reread = cli(dir, ...args);
  assert.equal(reread.status, 0, reread.stderr);
  assert.equal(JSON.parse(reread.stdout).correlationId, CORRELATION_ID);
});

test('a read-only store open with a read deadline, as compact-store checks a store, names the journal', t => {
  const { dir, journal } = interruptedStore(t);
  const before = contents(dir);
  // SQLite keeps the journal beside the store's real name, so the open goes through a link to the folder.
  const linked = `${dir}-link`;
  fs.symlinkSync(dir, linked);
  assert.throws(() => openStore(path.join(linked, 'surface.sqlite'), { readOnly: true,
    readDeadline: { command: 'compact-store', timeoutMs: CHILD_SELF_EXIT_MS } }), { message: journalLine(journal) });
  assert.deepEqual(contents(dir), before, 'the read-only open changed the store directory');
});

test('courier-input reports the same journal in its child without changing store files', t => {
  const { dir, db, journal } = interruptedStore(t);
  const before = contents(dir);
  const result = courierInput(dir, db);
  assert.deepEqual(contents(dir), before, 'courier-input changed the store directory');
  assertJournalRefusal(result, journal);
});

// Each expected line other than the journal line is main's own message for the same case.
test('with the store file read-only, the line says the repair needs it writable, and status fails as on main',
  { skip: process.getuid?.() === 0 && 'root can write a read-only file' }, t => {
    const { dir, db, journal } = interruptedStore(t);
    fs.chmodSync(db, 0o400);
    const args = ['peer-result', '--provider', 'codex', '--correlation-id', CORRELATION_ID];
    const before = contents(dir);
    assertJournalRefusal(cli(dir, ...args), journal);
    assert.deepEqual(contents(dir), before, 'peer-result changed the store directory');

    const repair = cli(dir, 'status');
    assert.equal(repair.status, 1, repair.stderr);
    assert.equal(repair.stdout, '');
    assert.equal(repair.stderr, 'discord-surface: state database is not usable: attempt to write a readonly database\n');
    assert.equal(fs.existsSync(journal), true);
    assertJournalRefusal(cli(dir, ...args), journal);
  });

test('while store maintenance runs, each read-only command keeps main\'s order of checks', t => {
  const corrupt = cleanStore(t);
  fs.writeFileSync(corrupt.db, 'x'.repeat(8192));
  holdMaintenance(corrupt.db);
  const journal = interruptedStore(t);
  holdMaintenance(journal.db);
  const maintenance = 'discord-surface: state database is not usable: store maintenance is running '
    + `(pid ${process.pid}); retry after it finishes\n`;

  // courier-input checks for maintenance before its first read.
  for (const { dir, db } of [corrupt, journal]) {
    const result = courierInput(dir, db);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, maintenance);
  }
  // peer-result reads first, inside its deadline.
  const reader = cli(corrupt.dir, 'peer-result', '--provider', 'codex', '--correlation-id', CORRELATION_ID);
  assert.equal(reader.status, 1, reader.stderr);
  assert.equal(reader.stderr, 'discord-surface: state database is not usable: file is not a database\n');
  assertJournalRefusal(cli(journal.dir, 'peer-result', '--provider', 'codex', '--correlation-id', CORRELATION_ID), journal.journal);
});

const notUsable = reason => `discord-surface: state database is not usable: ${reason}\n`;
const READ_ONLY_COMMANDS = {
  'peer-result': store => cli(store.dir, 'peer-result', '--provider', 'codex', '--correlation-id', CORRELATION_ID),
  'courier-input': store => courierInput(store.dir, store.db)
};
const readOnlyCommands = store => Object.fromEntries(Object.entries(READ_ONLY_COMMANDS).map(([name, run]) => [name, run(store)]));

function assertMainMessages(results, expected) {
  for (const [command, result] of Object.entries(results)) {
    assert.equal(result.status, 1, `${command}: ${result.stderr}`);
    assert.equal(result.stdout, '', command);
    assert.equal(result.stderr, expected[command], command);
  }
}

// Holds the store's write lock until its stdin closes, or past the CLI's own kill bound at the latest.
const LOCK_HOLDER = `
setTimeout(() => process.exit(124), ${CHILD_KILL_MS + 5000}).unref();
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN EXCLUSIVE; UPDATE config SET value='locked'");
process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); process.exit(0); });
process.stdin.resume();
process.stdout.write('holding\\n');
`;

async function whileLocked(db, run) {
  const holder = spawn(process.execPath, ['-e', LOCK_HOLDER, db],
    { stdio: ['pipe', 'pipe', 'inherit'], timeout: CHILD_TEST_TIMEOUT_MS, killSignal: 'SIGKILL' });
  const exited = new Promise(resolve => holder.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve);
      holder.once('exit', () => reject(new Error('the lock holder exited before it held the lock')));
    });
    return run();
  } finally {
    holder.stdin.end();
    assert.deepEqual(await exited, { code: 0, signal: null }, 'the lock holder outlived the commands');
  }
}

test('every other cause a read-only open can meet keeps main\'s message and exit code', async t => {
  await t.test('a store another process holds locked', async t => {
    const store = cleanStore(t);
    const expected = notUsable('database is locked');
    for (const [command, run] of Object.entries(READ_ONLY_COMMANDS)) {
      const result = await whileLocked(store.db, () => run(store));
      assertMainMessages({ [command]: result }, { [command]: expected });
    }
  });

  await t.test('a corrupt store', t => {
    const store = cleanStore(t);
    fs.writeFileSync(store.db, 'x'.repeat(8192));
    const expected = notUsable('file is not a database');
    assertMainMessages(readOnlyCommands(store), { 'peer-result': expected, 'courier-input': expected });
  });

  await t.test('a store of another schema version', t => {
    const store = cleanStore(t);
    const writer = new DatabaseSync(store.db);
    try { writer.exec("UPDATE meta SET value='0' WHERE key='schema'"); } finally { writer.close(); }
    const expected = notUsable('unsupported state schema');
    assertMainMessages(readOnlyCommands(store), { 'peer-result': expected, 'courier-input': expected });
  });

  await t.test('a missing store file', t => {
    const store = cleanStore(t);
    fs.rmSync(store.db);
    assertMainMessages(readOnlyCommands(store), {
      'peer-result': 'discord-surface: state database is missing\n',
      'courier-input': `discord-surface: ENOENT: no such file or directory, stat '${store.db}'\n`
    });
  });

  await t.test('a store file that is not readable', { skip: process.getuid?.() === 0 && 'root can read it' }, t => {
    const store = cleanStore(t);
    fs.chmodSync(store.db, 0o000);
    const expected = notUsable('unable to open database file');
    assertMainMessages(readOnlyCommands(store), { 'peer-result': expected, 'courier-input': expected });
  });
});
