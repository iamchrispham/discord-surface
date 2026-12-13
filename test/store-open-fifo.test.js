'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { SurfaceState } = require('../src/state');
const { recordPid, startFifoWriter } = require('./helpers/store-fifo-swap.cjs');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const PRELOAD = path.join(__dirname, 'helpers', 'store-open-preload.cjs');
// A refused open returns long before this, and a command still blocked on the FIFO then is freed by its writer.
const HOLD_MS = 8000;
const PATHS = ['', '-journal', '-wal'];
const MODES = ['600', '400'];
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_')));

function cli(args, { env = {}, input = '' } = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, ['--require', PRELOAD, CLI, ...args],
    { cwd: ROOT, env: { ...ENV, ...env }, timeout: 30000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'pipe'] });
  recordPid(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

function store(t, configured = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-open-fifo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  if (configured) {
    state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
    fs.writeFileSync(path.join(dir, 'discord.secret'), 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  }
  state.close();
  return { dir, db };
}

// Name, type, mode and size of everything in the folder, so a refused open is seen to create, change and remove nothing.
function listing(dir) {
  return fs.readdirSync(dir).sort().map(name => {
    const stat = fs.lstatSync(path.join(dir, name));
    const type = stat.isFIFO() ? 'fifo' : stat.isDirectory() ? 'dir' : 'file';
    return `${name.replace(/(compact-(?:copy-)?)[0-9TZ-]+$/, '$1<time>')} ${type} ${(stat.mode & 0o777).toString(8)} ${type === 'file' ? stat.size : '-'}`;
  });
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function placeFifo(file, mode) {
  fs.rmSync(file, { force: true });
  execFileSync('mkfifo', ['-m', mode, file]);
}

const refusal = file => `the store could not be opened: ${file} is a FIFO, not a regular file`;

const COURIER_NATIVE = '01a27000-0000-7000-8000-000000000701';
const COMMANDS = {
  'peer-result': { args: dir => ['peer-result', '--state-dir', dir, '--provider', 'codex', '--correlation-id', 'fifo'] },
  status: { args: dir => ['status', '--state-dir', dir] },
  'courier-guard': { args: dir => ['courier-guard', '--state-dir', dir, '--courier-route-id', 'route-1'], input: '{}', status: 2, bare: true },
  'courier-input': {
    args: dir => ['courier-input', '--db', path.join(dir, 'surface.sqlite'), '--courier-route-id', 'route-1',
      '--message-id', 'message-1', '--attempt-id', 'attempt-1', '--native-id', COURIER_NATIVE],
    env: { CODEX_SESSION_ID: COURIER_NATIVE, CODEX_THREAD_ID: COURIER_NATIVE }
  },
  start: { args: dir => ['start', '--state-dir', dir] },
  run: { args: dir => ['run', '--state-dir', dir], env: { DISCORD_SURFACE_LOCK_HELD: '1' } },
  'compact-store': { args: dir => ['compact-store', '--state-dir', dir] },
  'compact-store --swap': { args: dir => ['compact-store', '--state-dir', dir, '--swap'] }
};

// The command's log of what it asked Node to create, kept beside the store's folder so the folder listing ignores it.
function createdLog(t, dir) {
  const log = `${dir}.created`;
  t.after(() => fs.rmSync(log, { force: true }));
  return { log, read: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

async function refusedAtOnce(t, name, suffix, mode) {
  const command = COMMANDS[name];
  const { dir, db } = store(t);
  const created = createdLog(t, dir);
  const file = `${db}${suffix}`;
  placeFifo(file, mode);
  const bytes = suffix ? sha256(db) : null;
  const before = listing(dir);
  const writer = startFifoWriter(file, HOLD_MS);
  const result = await cli(command.args(dir), { env: { ...command.env, DISCORD_SURFACE_TEST_CREATED_LOG: created.log }, input: command.input });
  const after = listing(dir);
  writer.writeNow();
  assert.equal(await writer.result, 'no-reader', `${name} was still waiting on a mode ${mode} FIFO at ${file}`);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, command.status ?? 1, result.stderr);
  assert.equal(result.stderr, `${command.bare ? '' : 'discord-surface: '}${refusal(file)}\n`);
  assert.deepEqual(after, before, 'the refused open changed the folder');
  assert.equal(created.read(), '', 'the refused open created a file, even if it removed it again');
  if (bytes) assert.equal(sha256(db), bytes, 'the refused open changed the store');
}

for (const name of Object.keys(COMMANDS)) {
  test(`${name} refuses a store, journal or write-ahead log that is a FIFO at once, names it and changes nothing`, async t => {
    await Promise.all(PATHS.flatMap(suffix => MODES.map(mode => refusedAtOnce(t, name, suffix, mode))));
  });
}

test('the Gateway refuses its store at start and at every restart without a step toward Discord, and starts once it is repaired', async t => {
  const { dir, db } = store(t, true);
  const journal = `${db}-journal`;
  const marker = path.join(dir, 'client-marker');
  const created = createdLog(t, dir);
  const env = { DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_SURFACE_TEST_CLIENT_MARKER: marker };
  for (const mode of MODES) {
    for (const attempt of ['start', 'restart']) {
      // Placed again for each attempt, because the writer makes the FIFO writable to open it.
      placeFifo(journal, mode);
      const before = listing(dir);
      const writer = startFifoWriter(journal, HOLD_MS);
      const result = await cli(['run', '--state-dir', dir], { env: { ...env, DISCORD_SURFACE_TEST_CREATED_LOG: created.log } });
      const after = listing(dir);
      writer.writeNow();
      assert.equal(await writer.result, 'no-reader', `the ${attempt} was still waiting on the FIFO`);
      assert.equal(result.status, 1, `${attempt}: ${result.stderr}`);
      assert.equal(result.stderr, `discord-surface: ${refusal(journal)}\n`, attempt);
      assert.deepEqual(after, before, `the ${attempt} left a pid file, a lock or another change behind`);
      assert.equal(created.read(), '', `the ${attempt} created a file, even if it removed it again`);
      assert.equal(fs.existsSync(marker), false, `the ${attempt} took a step toward Discord`);
    }
  }
  fs.rmSync(journal);
  const repaired = await cli(['run', '--state-dir', dir], { env });
  assert.equal(repaired.status, 1, repaired.stderr);
  assert.match(repaired.stderr, /the fixture stops before Discord/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'client', 'the repaired start did not reach its Discord client');
  assert.equal(fs.existsSync(path.join(dir, 'runtime.pid')), false);
});

const TARGETS = { copy: 'surface.sqlite.compact-copy-<time>', compacted: 'surface.sqlite.compact-<time>' };

test('compact-store refuses a FIFO at the target of its copy or its compacted copy at once and leaves it and the store as they were', async t => {
  const cases = Object.keys(TARGETS).flatMap(target => MODES.flatMap(mode => ['check', 'create'].map(at => ({ target, mode, at }))));
  await Promise.all(cases.map(async ({ target, mode, at }) => {
    const { dir, db } = store(t);
    const bytes = sha256(db);
    const writer = startFifoWriter(`${db}.${target === 'copy' ? 'compact-copy-' : 'compact-'}*`, HOLD_MS, 20000);
    const result = await cli(['compact-store', '--state-dir', dir],
      { env: { DISCORD_SURFACE_TEST_FIFO_TARGET: JSON.stringify({ target, mode, at }) } });
    writer.writeNow();
    const label = `${target} ${mode} at its ${at}`;
    assert.equal(await writer.result, 'no-reader', `${label}: compact-store was still waiting on the FIFO`);
    const fifo = fs.readdirSync(dir).find(name => fs.lstatSync(path.join(dir, name)).isFIFO());
    assert.ok(fifo, `${label}: no FIFO was placed`);
    const file = path.join(dir, fifo);
    assert.equal(result.signal, null, `${label}: ${result.stderr}`);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    const why = at === 'check' ? refusal(file) : 'EEXIST';
    assert.equal(result.stderr, `discord-surface: ${file} could not be created (${why}); nothing was replaced\n`, label);
    assert.equal(sha256(db), bytes, `${label}: the store changed`);
    assert.deepEqual(listing(dir).map(row => row.split(' ').slice(0, 2).join(' ')), ['surface.sqlite file', `${TARGETS[target]} fifo`],
      `${label}: the refused target was removed, or a lock or copy was left`);
  }));
});

test('a directory, a socket or a link to a FIFO at the store path is refused and named', async t => {
  const { dir, db } = store(t);
  const cases = {
    directory: [() => fs.mkdirSync(db), 'a directory'],
    socket: [() => new Promise((resolve, reject) => {
      const server = net.createServer().once('error', reject);
      server.listen(db, () => { server.unref(); t.after(() => server.close()); resolve(); });
    }), 'a socket'],
    'link to a FIFO': [() => { execFileSync('mkfifo', ['-m', '400', `${db}.fifo`]); fs.symlinkSync(`${db}.fifo`, db); }, 'a FIFO']
  };
  for (const [name, [make, kind]] of Object.entries(cases)) {
    fs.rmSync(db, { recursive: true, force: true });
    fs.rmSync(`${db}.fifo`, { force: true });
    await make();
    const before = listing(dir);
    assert.throws(() => new SurfaceState(db), { message: `the store could not be opened: ${db} is ${kind}, not a regular file` }, name);
    assert.deepEqual(listing(dir), before, name);
  }
});

test('a store that does not exist yet, one behind a link and a journal left by an interrupted write still open', async t => {
  const { dir } = store(t);
  const fresh = path.join(dir, 'fresh', 'surface.sqlite');
  new SurfaceState(fresh).close();
  assert.ok(fs.lstatSync(fresh).isFile(), 'a first run did not create its store');

  const linked = path.join(dir, 'linked.sqlite');
  fs.symlinkSync(fresh, linked);
  new SurfaceState(linked).close();

  // The child ends itself mid-write once its changed pages are on disk, leaving the journal SQLite must roll back.
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
  state.close();
  const interrupted = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size = 1; BEGIN; CREATE TABLE filler (value TEXT); UPDATE config SET value = 'interrupted';");
    const insert = db.prepare('INSERT INTO filler VALUES (?)');
    for (let row = 0; row < 2000; row++) insert.run('x'.repeat(500));
    process.kill(process.pid, 'SIGKILL');
  `, db], { stdio: 'ignore', timeout: 20000, killSignal: 'SIGKILL' });
  recordPid(interrupted.pid);
  const [, signal] = await new Promise(resolve => interrupted.once('close', (...args) => resolve(args)));
  assert.equal(signal, 'SIGKILL');
  assert.ok(fs.lstatSync(`${db}-journal`).size > 0, 'the interrupted write left no journal');
  const recovered = new SurfaceState(db);
  try {
    assert.equal(recovered.requireConfig().operatorId, 'operator-1');
    assert.equal(recovered.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='filler'").get().n, 0);
  } finally { recovered.close(); }
});
