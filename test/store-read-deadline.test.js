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
const { fifoSwapEnvironment, recordPid, settleAll, startFifoProbe } = require('./helpers/store-fifo-swap.cjs');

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
    if (/^PRAGMA (?:integrity_check|foreign_key_check)$/.test(sql)) { const until = Date.now() + request.slowCheckMs; while (Date.now() < until); }
    return prepare.call(this, sql, ...rest);
  };
}
const fs = require('node:fs');
const COPY = /\\.compact-[0-9TZ-]+$/;
if (request.changeCopyAfterSync || request.removeStoreAfterRename || request.copyAfterChmod || request.replaceStoreAfterLink || request.removeCopyBefore) {
  new (require('node:worker_threads').Worker)("setTimeout(() => process.kill(process.pid, 'SIGKILL'), 25000);", { eval: true }).unref();
}
if (request.changeCopyAfterSync) {
  const { linkSync } = fs;
  let changed = false;
  fs.linkSync = (from, to, ...rest) => {
    const copy = String(to).replace('.before-compact-', '.compact-');
    if (!changed && copy !== String(to)) {
      changed = true;
      fs.unlinkSync(copy);
      if (request.changeCopyAfterSync === 'fifo') require('node:child_process').execFileSync('mkfifo', ['-m', '600', copy]);
    }
    return linkSync(from, to, ...rest);
  };
}
if (request.removeStoreAfterRename) {
  const { renameSync } = fs;
  fs.renameSync = (from, to, ...rest) => {
    renameSync(from, to, ...rest);
    if (COPY.test(String(from)) && String(to) === request.dbPath) fs.unlinkSync(to);
  };
}
if (request.replaceStoreAfterLink) {
  const { linkSync } = fs;
  fs.linkSync = (from, to, ...rest) => {
    linkSync(from, to, ...rest);
    if (String(to).includes('.before-compact-')) {
      fs.renameSync(from, from + '.moved');
      fs.mkdirSync(from);
    }
  };
}
if (request.copyAfterChmod === 'socket') {
  // A name relative to the store's folder keeps the socket address under the platform's length limit.
  process.chdir(require('node:path').dirname(request.dbPath));
  require('node:net').createServer().listen('copy.sock').unref();
}
if (request.copyAfterChmod) {
  const { chmodSync } = fs;
  fs.chmodSync = (file, ...rest) => {
    chmodSync(file, ...rest);
    if (!COPY.test(String(file))) return;
    fs.unlinkSync(file);
    if (request.copyAfterChmod === 'directory') fs.mkdirSync(file);
    if (request.copyAfterChmod === 'dangling') fs.symlinkSync(file + '.gone', file);
    if (request.copyAfterChmod === 'socket') fs.renameSync('copy.sock', file);
  };
}
if (request.removeCopyBefore) {
  const { call, nth = 1, dangling } = request.removeCopyBefore;
  const original = fs[call];
  let seen = 0;
  fs[call] = (file, ...rest) => {
    if (COPY.test(String(file)) && ++seen === nth) {
      fs.unlinkSync(file);
      if (dangling) fs.symlinkSync(file + '.gone', file);
    }
    return original(file, ...rest);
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
} else if (request.command === 'verify-store') {
  const { createVerifyStoreCommand } = require(request.root + '/src/cli/verify-store');
  try {
    createVerifyStoreCommand({ openState: require(request.root + '/src/cli').openState, print: done })(request.args, { readTimeoutMs: request.readTimeoutMs });
  } catch (error) { fail(error); }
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
  recordPid(child.pid);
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
  return fs.readdirSync(dir).map(name => `${name.replace(/(compact-(?:copy-)?)[0-9TZ-]+$/, '$1<time>')} ${fs.lstatSync(path.join(dir, name)).isFIFO() ? 'fifo' : 'file'}`).sort();
}

// Runs compaction with and without --swap while swapAt(dbPath) names the open to swap, after every check on its path,
// and expects the store and copy files a killed run leaves beside its lock.
async function compactionGivesUp(t, swapAt, left) {
  await settleAll([false, true].map(async swap => {
    const { dir, dbPath } = store(t);
    const kept = path.join(dir, 'original-store-link');
    fs.linkSync(dbPath, kept);
    const before = fs.readFileSync(kept);
    const [target, at] = swapAt(dbPath);
    const probe = startFifoProbe(at.prefix ? `${target}*` : `${target}${at.suffix ?? ''}`, HOLD_MS);
    const result = await run({ command: 'compact-store', dbPath, swap, readTimeoutMs: BOUND_MS }, fifoSwapEnvironment(target, at));
    assert.equal(await probe, 'no-reader', `compact-store${swap ? ' --swap' : ''} was still waiting on the FIFO after its bound`);
    assertTimedOut(result, 'compact-store');
    assert.deepEqual(fs.readFileSync(kept), before, 'the original store changed');
    assert.deepEqual(storeFiles(dir), ['original-store-link file', 'surface.sqlite.maintenance file', ...left].sort(),
      'a killed run leaves its lock and what it had copied, and no backup of a swap');
  }));
}

const COPY_SWAPPED = ['surface.sqlite file', 'surface.sqlite.compact-<time> fifo'];

test('compact-store gives up on the original store swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [dbPath, { nth: 1 }], ['surface.sqlite fifo', 'surface.sqlite.compact-<time> file']));

test('compact-store gives up on the compacted copy swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [`${dbPath}.compact-`, { nth: 1, prefix: true }], COPY_SWAPPED));

test('compact-store gives up on the compacted copy reopened as a store swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [`${dbPath}.compact-`, { nth: 2, prefix: true }], COPY_SWAPPED));

// SQLite answers a refused read-write open with a read-only one, which waits for a writer like any other.
test('compact-store gives up on the store it copies swapped for a FIFO it cannot write and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [dbPath, { nth: 1, readWrite: true, mode: '400' }], ['surface.sqlite fifo']));

test('compact-store gives up on the copy it prunes swapped for a FIFO it cannot write and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [`${dbPath}.compact-copy-`, { nth: 1, prefix: true, readWrite: true, mode: '400' }],
    ['surface.sqlite file', 'surface.sqlite.compact-copy-<time> fifo']));

// The check runs before the open, and SQLite reads -journal and -wal at the first read, so a FIFO swapped in at the open
// holds that read, which the deadline also covers.
test('peer-result gives up on a journal or write-ahead log swapped for a FIFO after its check', async t => {
  await settleAll([['-journal', '600'], ['-journal', '400'], ['-wal', '400']].map(async ([suffix, mode]) => {
    const { dbPath } = store(t);
    const probe = startFifoProbe(`${dbPath}${suffix}`, HOLD_MS);
    const result = await run({ command: 'peer-result', readTimeoutMs: BOUND_MS,
      args: { provider: 'codex', 'correlation-id': 'swapped-journal', db: dbPath } }, fifoSwapEnvironment(dbPath, { nth: 1, suffix, mode }));
    assert.equal(await probe, 'no-reader', `peer-result was still waiting on a mode ${mode} FIFO at ${suffix} after its bound`);
    assertTimedOut(result, 'peer-result');
  }));
});

test('compact-store gives up on the journal of the store it copies swapped for a FIFO after its checks and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [dbPath, { nth: 1, readWrite: true, suffix: '-journal' }], ['surface.sqlite file', 'surface.sqlite-journal fifo']));

test('compact-store gives up on the write-ahead log of the store it copies swapped for a FIFO it cannot write and leaves the original store untouched',
  t => compactionGivesUp(t, dbPath => [dbPath, { nth: 1, readWrite: true, suffix: '-wal', mode: '400' }], ['surface.sqlite file', 'surface.sqlite-wal fifo']));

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
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, changeCopyAfterSync: 'fifo' }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
  const backup = result.stderr.match(/what is at the store path after the swap is not the compacted copy that was checked, so the original store is back in place; its backup is kept at (\S+)\n/)?.[1];
  assert.ok(backup, result.stderr);
  assert.ok(fs.lstatSync(dbPath).isFile(), 'the store path does not hold a regular file');
  assert.equal(sha256(dbPath), before);
  assert.equal(sha256(backup), before);
  assert.deepEqual(storeFiles(dir), ['surface.sqlite file', `${path.basename(backup).replace(/compact-[0-9TZ-]+$/, 'compact-<time>')} file`]);
  assert.match(path.basename(backup), /^surface\.sqlite\.before-compact-[0-9TZ-]+$/);
});

test('compact-store --swap puts the original store back when the store path is removed after the swap', async t => {
  const { dir, dbPath } = store(t);
  const before = sha256(dbPath);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, removeStoreAfterRename: true }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
  const backup = result.stderr.match(/the store path could not be read after the swap \(ENOENT\), so the original store is back in place; its backup is kept at (\S+)\n/)?.[1];
  assert.ok(backup, result.stderr);
  assert.equal(sha256(dbPath), before);
  assert.equal(sha256(backup), before);
  assert.deepEqual(storeFiles(dir), ['surface.sqlite file', 'surface.sqlite.before-compact-<time> file']);
});

test('compact-store --swap refuses a compacted copy swapped for a directory before it links the backup', async t => {
  const { dir, dbPath } = store(t);
  const before = sha256(dbPath);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, copyAfterChmod: 'directory' }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  const copy = result.stderr.match(/discord-surface: (\S+) is not a regular file; nothing was replaced\n/)?.[1];
  assert.ok(copy, result.stderr);
  assert.ok(fs.lstatSync(copy).isDirectory(), 'the refused copy is the directory swapped in');
  assert.equal(sha256(dbPath), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['surface.sqlite', path.basename(copy)]);
});

test('compact-store --swap names the compacted copy and replaces nothing when the copy cannot be opened for its sync', async t => {
  for (const copyAfterChmod of ['missing', 'dangling', 'socket']) {
    await t.test(copyAfterChmod, async t => {
      const { dir, dbPath } = store(t);
      const before = fs.readFileSync(dbPath);
      const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, copyAfterChmod }, process.env);
      assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
      const code = result.stderr.match(/^discord-surface: \S+\/surface\.sqlite\.compact-[0-9TZ-]+ could not be opened for its sync \(([^)]+)\); nothing was replaced\n$/)?.[1];
      assert.ok(code, result.stderr);
      if (copyAfterChmod !== 'socket') assert.equal(code, 'ENOENT');
      assert.deepEqual(fs.readFileSync(dbPath), before, 'the store changed');
      assert.deepEqual(storeFiles(dir), ['surface.sqlite file'], 'a backup name or copy was left');
    });
  }
});

test('compact-store names the compacted copy and replaces nothing when the copy is gone after its checks', async t => {
  const cases = {
    'missing at its mode change': [true, { call: 'chmodSync' }, 'set to mode 600'],
    'dangling at its mode change': [true, { call: 'chmodSync', dangling: true }, 'set to mode 600'],
    // The copy's first five stats are the check before it is made and the store open checks inside its verification.
    'missing at its size read': [false, { call: 'statSync', nth: 6 }, 'read for its size'],
    'missing at its size read with --swap': [true, { call: 'statSync', nth: 6 }, 'read for its size']
  };
  for (const [name, [swap, removeCopyBefore, step]] of Object.entries(cases)) {
    await t.test(name, async t => {
      const { dir, dbPath } = store(t);
      const before = fs.readFileSync(dbPath);
      const result = await run({ command: 'compact-store', dbPath, swap, readTimeoutMs: BOUND_MS, removeCopyBefore }, process.env);
      assert.equal(result.status, 1, `compact-store ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, new RegExp(`^discord-surface: \\S+/surface\\.sqlite\\.compact-[0-9TZ-]+ could not be ${step} \\(ENOENT\\); nothing was replaced\\n$`));
      assert.deepEqual(fs.readFileSync(dbPath), before, 'the store changed');
      assert.deepEqual(storeFiles(dir), ['surface.sqlite file'], 'a backup name or copy was left');
    });
  }
});

test('compact-store --swap removes the backup name and replaces nothing when the compacted copy is removed before its rename', async t => {
  const { dir, dbPath } = store(t);
  const before = sha256(dbPath);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, changeCopyAfterSync: 'remove' }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /replacing the store with \S+surface\.sqlite\.compact-[0-9TZ-]+ failed \(ENOENT\); nothing was replaced\n/);
  assert.equal(sha256(dbPath), before);
  assert.deepEqual(storeFiles(dir), ['surface.sqlite file']);
});

test('compact-store --swap keeps the backup name when the store path changed before a rename that failed', async t => {
  const { dbPath } = store(t);
  const before = sha256(dbPath);
  const result = await run({ command: 'compact-store', dbPath, swap: true, readTimeoutMs: BOUND_MS, replaceStoreAfterLink: true }, process.env);
  assert.equal(result.status, 1, `compact-store --swap ended ${result.status} (${result.signal}): ${result.stdout}${result.stderr}`);
  const backup = result.stderr.match(/replacing the store with \S+ failed \([A-Z]+\); the original store is kept at (\S+)\n/)?.[1];
  assert.ok(backup, result.stderr);
  assert.equal(sha256(backup), before);
});

test('the store read deadline covers only the open, so a slow check of a healthy store runs past it', async t => {
  const { dbPath } = store(t);
  const compaction = await run({ command: 'compact-store', dbPath, swap: false, readTimeoutMs: 300, slowCheckMs: 600 }, process.env);
  assert.equal(compaction.status, 0, `compact-store ended ${compaction.status} (${compaction.signal}): ${compaction.stderr}`);
  // verify-store is the read-only command whose open is still followed by both whole-store scans.
  const verify = await run({ command: 'verify-store', readTimeoutMs: 300, slowCheckMs: 600,
    args: { 'state-dir': path.dirname(dbPath), db: dbPath } }, process.env);
  assert.equal(verify.signal, null, verify.stderr);
  assert.equal(verify.status, 0, 'verify-store reached its result after its store open');
  assert.doesNotMatch(verify.stderr, /timed out/);
  assert.equal(JSON.parse(verify.stdout).integrityCheck, 'ok');
  assert.ok(verify.elapsedMs >= 1200, `the slowed scans took ${verify.elapsedMs} ms`);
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

// Every file in src that opens a store through its owner, by the calls that open one: its opens, how many of them carry
// the store read deadline (a readDeadline, or inside withinStoreReadDeadline), and why the rest may still wait.
const STORE_OPEN = /\bnew\s+SurfaceState\s*\(|(?<!function\s+)\bopenState\s*\(|(?<!function\s+)\bopenStore\s*\(/g;
const BOUNDED = 'bounded';
const READ_WRITE = 'read-write only: a store, journal or write-ahead log that is not a regular file is refused before the '
  + 'open, but one swapped for a FIFO after that check can hold it: on a FIFO the user cannot write, SQLite falls back to a '
  + 'read-only open that waits (issue #701)';
const STORE_OPENS = {
  'src/cli.js': [8, 0, 'read-write at its own calls; openState passes its caller\'s options to SurfaceState'],
  'src/cli/binding-commands.js': [3, 0, READ_WRITE],
  'src/cli/board-refresh-commands.js': [1, 0, READ_WRITE],
  'src/cli/claude-listeners.js': [2, 0, READ_WRITE],
  'src/cli/conductor-handoff.js': [3, 0, READ_WRITE],
  'src/cli/direct-post-commands.js': [3, 0, READ_WRITE],
  'src/cli/native-completion-commands.js': [3, 0, READ_WRITE],
  'src/cli/ordinary-handoff.js': [1, 0, READ_WRITE],
  'src/cli/peer-result.js': [1, 1, BOUNDED],
  'src/cli/provision-commands.js': [1, 0, READ_WRITE],
  'src/cli/recovery-commands.js': [2, 0, READ_WRITE],
  'src/cli/runtime-lifecycle.js': [2, 0, READ_WRITE],
  'src/cli/ticket-thread-commands.js': [2, 0, READ_WRITE],
  'src/cli/town-hall-commands.js': [1, 0, READ_WRITE],
  'src/cli/verify-store.js': [1, 1, BOUNDED],
  'src/cli/watcher-commands.js': [3, 0, READ_WRITE],
  'src/courier-guard.js': [1, 0, READ_WRITE],
  'src/courier-input.js': [1, 1, BOUNDED],
  'src/ordinary-bind/codex.js': [2, 0, READ_WRITE],
  'src/ordinary-bind/index.js': [2, 0, READ_WRITE],
  'src/peer/server.js': [1, 0, READ_WRITE],
  'src/state.js': [1, 1, 'its one open passes its caller\'s readDeadline to openStore, which only peer-result and compact-store pass'],
  'src/state/store-compaction.js': [5, 5, BOUNDED]
};

function throughClosingParenthesis(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')' && --depth === 0) return text.slice(open, index + 1);
  }
  return text.slice(open);
}

// A bound around a helper (courier-input's readStore) counts as the one open that helper makes.
function boundedOpens(text) {
  let bounded = 0;
  for (const call of text.matchAll(/withinStoreReadDeadline\s*\(/g)) {
    bounded += throughClosingParenthesis(text, call.index + call[0].length - 1).match(STORE_OPEN)?.length || 1;
  }
  for (const call of text.matchAll(STORE_OPEN)) {
    if (/\breadDeadline\b/.test(throughClosingParenthesis(text, call.index + call[0].length - 1))) bounded++;
  }
  return bounded;
}

function sources(directory = path.join(ROOT, 'src')) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

test('every store open in src is listed, and each read-only one is bounded by the store read deadline', () => {
  const found = {};
  for (const file of sources()) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    assert.doesNotMatch(text, /\b(?:SurfaceState|openState|openStore)(?:\s*:|\s+as\b)/,
      `${relative} renames a store opener, which hides its opens from this list: list the open under its own name`);
    const count = text.match(STORE_OPEN)?.length ?? 0;
    if (!count) continue;
    found[relative] = [count, boundedOpens(text)];
    if (STORE_OPENS[relative]?.[1] === 0) assert.doesNotMatch(text, /readOnly/, `${relative} is listed as read-write only, but opens the store read-only`);
  }
  for (const [file, [count, bounded, why]] of Object.entries(STORE_OPENS)) {
    if (why === BOUNDED) assert.equal(bounded, count, `${file} is listed as bounded, but only ${bounded} of its ${count} opens are`);
  }
  const expected = Object.fromEntries(Object.entries(STORE_OPENS).map(([file, [count, bounded]]) => [file, [count, bounded]]));
  assert.deepEqual(found, expected, 'store opens changed: list the file with its opens and bounded opens, and bound a read-only open with a readDeadline');
});

// The one owner of every SQLite open and copy step, which refuses a store, journal or write-ahead log that is not a
// regular file before SQLite sees it, and makes each copy target as the command's own new file first.
const OWNER = 'src/state/store-open.js';
// Each way into SQLite. Outside the owner any of them would open a store or a copy around that check.
const SQLITE_ENTRY = /\bDatabaseSync\b|['"`]node:sqlite['"`]|\bvacuum\s+into\b|\battach\s+(?:database\s+)?['"`?:@$]/gi;
// A copy step by any spelling: called with or without a space before the parenthesis, or read as a member into a variable.
const COPY_STEP = /(?<![\w$.])backup\s*\(|\.\s*backup\b(?!\s*=(?!=))|\[\s*['"`]backup['"`]\s*\]/g;
// The copy steps have no limit, because each opens its target and copies in one step and a limit would also end a
// healthy copy of a large store.
const OWNER_ENTRIES = {
  DatabaseSync: [3, 'imported once, and opened twice in openStore after refuseNonRegularStoreFiles'],
  backup: [2, 'imported once, and called once in copyStore, whose target createCopyTarget made'],
  'VACUUM INTO': [1, 'in vacuumStoreInto, whose target createCopyTarget made'],
  ATTACH: [0, 'never']
};

const aroundOwner = text => [...text.matchAll(SQLITE_ENTRY), ...text.matchAll(COPY_STEP)].map(([entry]) => entry);
const ownerEntries = text => ({
  DatabaseSync: text.match(/\bDatabaseSync\b/g)?.length ?? 0,
  backup: text.match(/\bbackup\b/g)?.length ?? 0,
  'VACUUM INTO': text.match(/\bvacuum\s+into\b/gi)?.length ?? 0,
  ATTACH: text.match(/\battach\s+(?:database\s+)?['"`?:@$]/gi)?.length ?? 0
});

test('every SQLite open and copy step in src is in the store open owner, and each one there is listed', () => {
  for (const file of sources()) {
    const relative = path.relative(ROOT, file);
    if (relative === OWNER) continue;
    assert.deepEqual(aroundOwner(fs.readFileSync(file, 'utf8')), [],
      `${relative} reaches SQLite around ${OWNER}: open a store with openStore, and copy one with copyStore or vacuumStoreInto`);
  }
  assert.deepEqual(ownerEntries(fs.readFileSync(path.join(ROOT, OWNER), 'utf8')),
    Object.fromEntries(Object.entries(OWNER_ENTRIES).map(([entry, [count]]) => [entry, count])),
    `SQLite opens or copy steps in ${OWNER} changed: list each in OWNER_ENTRIES with why the check covers it`);
});

test('the SQLite inventory catches an open or copy step read into a variable or written with a space before the parenthesis', () => {
  const owner = fs.readFileSync(path.join(ROOT, OWNER), 'utf8');
  const spellings = ['const copyStore = sqlite.backup;', 'await backup (db, target);', "const copy = sqlite['backup'];",
    'const Database = DatabaseSync;', 'new DatabaseSync (file);', "db.exec('vacuum  into ?');", "db.exec(\"ATTACH DATABASE 'x' AS y\");"];
  for (const spelling of spellings) {
    assert.notDeepEqual(ownerEntries(`${owner}\n${spelling}\n`), ownerEntries(owner), `the owner's list missed ${spelling}`);
    assert.notDeepEqual(aroundOwner(`${spelling}\n`), [], `the check outside the owner missed ${spelling}`);
  }
});
