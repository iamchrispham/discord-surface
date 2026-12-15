'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { fixture, addRecipient } = require('./fixtures/peer-fixture');
const { CHILD_SELF_EXIT_MS, CHILD_KILL_MS } = require('./child-process-limits');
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
