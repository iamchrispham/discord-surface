'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { SurfaceState } = require('../src/state');
const { withinStoreReadDeadline } = require('../src/state/store-read-deadline');
const { fifoSwapEnvironment, startFifoProbe } = require('./helpers/store-fifo-swap.cjs');

const ROOT = path.join(__dirname, '..');
// The bound starts just before the open, so only the watchdog thread's start and the kill must fit in the hold.
const BOUND_MS = 1500;
const HOLD_MS = BOUND_MS + 2000;

// Runs one command in a child with the bound injected, ended by the child's spawn timeout if all else fails.
const RUNNER = `
const request = JSON.parse(process.argv[1]);
if (request.slowCheckMs) {
  const { prototype } = require('node:sqlite').DatabaseSync;
  const { prepare } = prototype;
  prototype.prepare = function (sql, ...rest) {
    if (/integrity_check/.test(sql)) { const until = Date.now() + request.slowCheckMs; while (Date.now() < until); }
    return prepare.call(this, sql, ...rest);
  };
}
if (request.changeCopyAfterSync) {
  const fs = require('node:fs');
  new (require('node:worker_threads').Worker)("setTimeout(() => process.kill(process.pid, 'SIGKILL'), 25000);", { eval: true }).unref();
  const { linkSync } = fs;
  let changed = false;
  fs.linkSync = (from, to, ...rest) => {
    const copy = String(to).replace('.before-compact-', '.compact-');
    if (!changed && copy !== String(to)) {
      changed = true;
      fs.unlinkSync(copy);
      require('node:child_process').execFileSync('mkfifo', ['-m', '600', copy]);
    }
    return linkSync(from, to, ...rest);
  };
}
const fail = error => { process.stderr.write('discord-surface: ' + error.message + '\\n'); process.exitCode = 1; };
const done = value => process.stdout.write(JSON.stringify(value));
if (request.command === 'peer-result') {
  const cli = require(request.root + '/src/cli');
  const { createPeerResultCommand } = require(request.root + '/src/cli/peer-result');
  const command = createPeerResultCommand({ required: (args, key) => args[key], openState: cli.openState, print: done,
    resolveCurrentClaudeCaller: cli.resolveCurrentClaudeCaller });
  command(request.args, { readTimeoutMs: request.readTimeoutMs }).catch(fail);
} else if (request.command === 'compact-store') {
  const { compactStore } = require(request.root + '/src/state/store-compaction');
  compactStore({ dbPath: request.dbPath, swap: request.swap, gatewayStatus: () => ({ state: 'stopped' }),
    readTimeoutMs: request.readTimeoutMs }).then(done, fail);
} else {
  const { withinStoreReadDeadline } = require(request.root + '/src/state/store-read-deadline');
  withinStoreReadDeadline('fixture', () => { const until = Date.now() + request.readMs; while (Date.now() < until); }, request.readTimeoutMs);
  setTimeout(() => done('alive'), request.idleMs);
}
`;

function run(request, env) {
  const started = Date.now();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', RUNNER, JSON.stringify({ root: ROOT, ...request })],
    { env, timeout: 30000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-read-deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'surface.sqlite');
  new SurfaceState(dbPath).close();
  return { dir, dbPath };
}

function assertTimedOut(result, command) {
  assert.equal(result.signal, 'SIGKILL', `${command} ended ${result.status} (${result.signal}): ${result.stderr}`);
  assert.match(result.stderr, new RegExp(`discord-surface: ${command} database read timed out after ${BOUND_MS} ms`));
  assert.equal(result.stdout, '');
}

test('peer-result gives up on a store swapped for a FIFO after its check instead of waiting for a writer', async t => {
  const { dbPath } = store(t);
  const probe = startFifoProbe(dbPath, HOLD_MS);
  const result = await run({ command: 'peer-result', readTimeoutMs: BOUND_MS,
    args: { provider: 'codex', 'correlation-id': 'swapped-store', db: dbPath } }, fifoSwapEnvironment(dbPath));
  assert.equal(await probe, 'no-reader', 'peer-result was still waiting on the FIFO after its bound');
  assertTimedOut(result, 'peer-result');
});

function storeFiles(dir) {
  return fs.readdirSync(dir).map(name => `${name.replace(/compact-[0-9TZ-]+$/, 'compact-<time>')} ${fs.lstatSync(path.join(dir, name)).isFIFO() ? 'fifo' : 'file'}`).sort();
}

// Runs compaction with and without --swap while swapAt(dbPath) names the read-only open to swap, after every check on its path.
async function compactionGivesUp(t, swapAt) {
  await Promise.all([false, true].map(async swap => {
    const { dir, dbPath } = store(t);
    const kept = path.join(dir, 'original-store-link');
    fs.linkSync(dbPath, kept);
    const before = fs.readFileSync(kept);
    const [target, at] = swapAt(dbPath);
    const probe = startFifoProbe(at.prefix ? `${target}*` : target, HOLD_MS);
    const result = await run({ command: 'compact-store', dbPath, swap, readTimeoutMs: BOUND_MS }, fifoSwapEnvironment(target, at));
    assert.equal(await probe, 'no-reader', `compact-store${swap ? ' --swap' : ''} was still waiting on the FIFO after its bound`);
    assertTimedOut(result, 'compact-store');
    assert.deepEqual(fs.readFileSync(kept), before, 'the original store changed');
    const swappedOriginal = target === dbPath;
    assert.deepEqual(storeFiles(dir), [
      'original-store-link file',
      `surface.sqlite ${swappedOriginal ? 'fifo' : 'file'}`,
      `surface.sqlite.compact-<time> ${swappedOriginal ? 'file' : 'fifo'}`,
      'surface.sqlite.maintenance file'
    ].sort(), 'a killed run leaves its lock and its compacted copy, and no backup of a swap');
  }));
}

test('compact-store gives up on the original store swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [dbPath, { nth: 1 }]));

test('compact-store gives up on the compacted copy swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [`${dbPath}.compact-`, { nth: 1, prefix: true }]));

test('compact-store gives up on the compacted copy reopened as a store swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [`${dbPath}.compact-`, { nth: 2, prefix: true }]));

test('compact-store --swap refuses a compacted copy swapped for a FIFO before its sync instead of waiting or renaming it', async t => {
  const { dir, dbPath } = store(t);
  const before = fs.readFileSync(dbPath);
  const probe = startFifoProbe(`${dbPath}.compact-*`, BOUND_MS, HOLD_MS);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS },
    fifoSwapEnvironment(`${dbPath}.compact-`, { nth: 3, prefix: true }));
  assert.notEqual(await probe, 'freed-reader', 'the swap was still waiting on the FIFO');
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /surface\.sqlite\.compact-[0-9TZ-]+ is not a regular file; nothing was replaced/);
  assert.deepEqual(fs.readFileSync(dbPath), before);
  assert.deepEqual(storeFiles(dir), ['surface.sqlite file']);
});

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The backup link marks the gap between the copy's sync and the rename, so the runner swaps the copy for a FIFO there.
test('compact-store --swap puts the original store back when the compacted copy changes between its sync and the swap', async t => {
  const { dir, dbPath } = store(t);
  const before = sha256(dbPath);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, changeCopyAfterSync: true }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
  const backup = result.stderr.match(/the compacted copy changed before the swap, so the original store is back in place; its backup is kept at (\S+)\n/)?.[1];
  assert.ok(backup, result.stderr);
  assert.ok(fs.lstatSync(dbPath).isFile(), 'the store path does not hold a regular file');
  assert.equal(sha256(dbPath), before);
  assert.equal(sha256(backup), before);
  assert.deepEqual(storeFiles(dir), ['surface.sqlite file', `${path.basename(backup).replace(/compact-[0-9TZ-]+$/, 'compact-<time>')} file`]);
  assert.match(path.basename(backup), /^surface\.sqlite\.before-compact-[0-9TZ-]+$/);
});

test('the store read deadline covers only the open, so a slow check of a healthy store runs past it', async t => {
  const { dbPath } = store(t);
  const compaction = await run({ command: 'compact-store', dbPath, swap: false, readTimeoutMs: 300, slowCheckMs: 600 }, process.env);
  assert.equal(compaction.status, 0, `compact-store ended ${compaction.status} (${compaction.signal}): ${compaction.stderr}`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_')));
  const peer = await run({ command: 'peer-result', readTimeoutMs: 300, slowCheckMs: 600,
    args: { provider: 'codex', 'correlation-id': 'slow-check', db: dbPath } }, env);
  assert.equal(peer.signal, null, peer.stderr);
  assert.equal(peer.status, 1, 'peer-result reached the caller check after its store open');
  assert.doesNotMatch(peer.stderr, /timed out/);
});

test('a store read that returns inside its deadline is not ended after it', async () => {
  const result = await run({ command: 'fixture', readMs: 300, readTimeoutMs: 600, idleMs: 900 }, process.env);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.stdout, '"alive"');
});

test('a slow store read is ended at its deadline, counted from when the read starts', async () => {
  const result = await run({ command: 'fixture', readMs: 5000, readTimeoutMs: 600, idleMs: 0 }, process.env);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.match(result.stderr, /discord-surface: fixture database read timed out after 600 ms/);
  assert.ok(result.elapsedMs < 4000, `ended after ${result.elapsedMs} ms`);
});

test('a store read with no positive whole deadline is refused before it reads', () => {
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, '15000', null]) {
    let read = false;
    assert.throws(() => withinStoreReadDeadline('fixture', () => { read = true; }, timeoutMs), /fixture store read names no deadline/);
    assert.equal(read, false);
  }
});

// Every file in src that opens a store, by the spellings that open one, with its count and why none of its opens can
// wait without end on a FIFO at the path. A read-only open waits for a writer, so it is BOUNDED by withinStoreReadDeadline,
// directly or through a SurfaceState readDeadline.
const STORE_OPEN = /new DatabaseSync\(|new SurfaceState\(|\bopenState\(/g;
const BOUNDED = 'bounded';
const READ_WRITE = 'read-write only: opening a FIFO read-write returns at once, and SQLite then fails it (disk I/O error)';
const STORE_OPENS = {
  'src/cli.js': [9, 'read-write at its own calls; openState passes its caller\'s options to SurfaceState, which bounds a read-only open by readDeadline'],
  'src/cli/binding-commands.js': [3, READ_WRITE],
  'src/cli/board-refresh-commands.js': [1, READ_WRITE],
  'src/cli/claude-listeners.js': [2, READ_WRITE],
  'src/cli/conductor-handoff.js': [3, READ_WRITE],
  'src/cli/direct-post-commands.js': [3, READ_WRITE],
  'src/cli/native-completion-commands.js': [3, READ_WRITE],
  'src/cli/ordinary-handoff.js': [1, READ_WRITE],
  'src/cli/peer-result.js': [1, BOUNDED],
  'src/cli/provision-commands.js': [1, READ_WRITE],
  'src/cli/recovery-commands.js': [3, READ_WRITE],
  'src/cli/runtime-lifecycle.js': [2, READ_WRITE],
  'src/cli/ticket-thread-commands.js': [2, READ_WRITE],
  'src/cli/watcher-commands.js': [3, READ_WRITE],
  'src/courier-guard.js': [1, READ_WRITE],
  'src/courier-input.js': [1, BOUNDED],
  'src/ordinary-bind/codex.js': [3, READ_WRITE],
  'src/ordinary-bind/index.js': [3, READ_WRITE],
  'src/peer/server.js': [1, READ_WRITE],
  'src/state.js': [2, BOUNDED],
  'src/state/store-compaction.js': [5, BOUNDED]
};

test('every store open in src is listed, and each read-only one is bounded by the store read deadline', () => {
  const sources = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
  const found = {};
  for (const file of sources(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    const count = text.match(STORE_OPEN)?.length ?? 0;
    if (!count) continue;
    const relative = path.relative(ROOT, file);
    found[relative] = count;
    if (STORE_OPENS[relative]?.[1] === BOUNDED) {
      assert.match(text, /withinStoreReadDeadline\(|readDeadline: \{/, `${relative} opens the store read-only without the store read deadline`);
    }
  }
  const expected = Object.fromEntries(Object.entries(STORE_OPENS).map(([file, [count]]) => [file, count]));
  assert.deepEqual(found, expected, 'store opens changed: list the file with its count, and bound a read-only open with withinStoreReadDeadline');
});
