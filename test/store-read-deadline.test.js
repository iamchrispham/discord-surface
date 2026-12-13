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
  return fs.readdirSync(dir).map(name => `${name.replace(/(compact-(?:copy-)?)[0-9TZ-]+$/, '$1<time>')} ${fs.lstatSync(path.join(dir, name)).isFIFO() ? 'fifo' : 'file'}`).sort();
}

// Runs compaction with and without --swap while swapAt(dbPath) names the open to swap, after every check on its path,
// and expects the store and copy files a killed run leaves beside its lock.
async function compactionGivesUp(t, swapAt, left) {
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
    // The copy's first stat is the store open check inside its verification.
    'missing at its size read': [false, { call: 'statSync', nth: 2 }, 'read for its size'],
    'missing at its size read with --swap': [true, { call: 'statSync', nth: 2 }, 'read for its size']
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

// Every file in src that opens a store, by the spellings that open one: its opens, how many of them are bounded by
// withinStoreReadDeadline (directly or through a SurfaceState readDeadline), and why the rest cannot or may still wait.
const STORE_OPEN = /new DatabaseSync\(|new SurfaceState\(|\bopenState\(/g;
const BOUNDED = 'bounded';
const READ_WRITE = 'read-write only: on a FIFO the user can write the open returns at once and SQLite then fails it '
  + '(disk I/O error); on one the user cannot write SQLite falls back to a read-only open that waits (issue #701)';
const STORE_OPENS = {
  'src/cli.js': [9, 0, 'read-write at its own calls; openState passes its caller\'s options to SurfaceState, which bounds a read-only open by readDeadline'],
  'src/cli/binding-commands.js': [3, 0, READ_WRITE],
  'src/cli/board-refresh-commands.js': [1, 0, READ_WRITE],
  'src/cli/claude-listeners.js': [2, 0, READ_WRITE],
  'src/cli/conductor-handoff.js': [3, 0, READ_WRITE],
  'src/cli/direct-post-commands.js': [3, 0, READ_WRITE],
  'src/cli/native-completion-commands.js': [3, 0, READ_WRITE],
  'src/cli/ordinary-handoff.js': [1, 0, READ_WRITE],
  'src/cli/peer-result.js': [1, 1, BOUNDED],
  'src/cli/provision-commands.js': [1, 0, READ_WRITE],
  'src/cli/recovery-commands.js': [3, 0, READ_WRITE],
  'src/cli/runtime-lifecycle.js': [2, 0, READ_WRITE],
  'src/cli/ticket-thread-commands.js': [2, 0, READ_WRITE],
  'src/cli/town-hall-commands.js': [1, 0, READ_WRITE],
  'src/cli/watcher-commands.js': [3, 0, READ_WRITE],
  'src/courier-guard.js': [1, 0, READ_WRITE],
  'src/courier-input.js': [1, 1, BOUNDED],
  'src/ordinary-bind/codex.js': [3, 0, READ_WRITE],
  'src/ordinary-bind/index.js': [3, 0, READ_WRITE],
  'src/peer/server.js': [1, 0, READ_WRITE],
  'src/state.js': [2, 1, 'its read-only open is bounded when the caller passes readDeadline; its read-write open is every other command\'s, see READ_WRITE'],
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

// A bound around a helper (state.js's open, courier-input's readStore) counts as the one open that helper makes.
function boundedOpens(text) {
  let bounded = 0;
  for (const call of text.matchAll(/withinStoreReadDeadline\(/g)) {
    bounded += throughClosingParenthesis(text, call.index + call[0].length - 1).match(STORE_OPEN)?.length || 1;
  }
  for (const call of text.matchAll(/new SurfaceState\(|\bopenState\(/g)) {
    if (/readDeadline: \{/.test(throughClosingParenthesis(text, call.index + call[0].length - 1))) bounded++;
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
    assert.doesNotMatch(text, /\b(?:DatabaseSync|SurfaceState|openState)(?:\s*:|\s+as\b)/,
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
  assert.deepEqual(found, expected, 'store opens changed: list the file with its opens and bounded opens, and bound a read-only open with withinStoreReadDeadline');
});

// A limit on either call would also end a healthy copy of a large store.
const COPY_STEP = /\bbackup\(|\bvacuum\s+into\b/gi;
const SQLITE_NAMES = /\{([^}]*)\}\s*=\s*require\(\s*['"]node:sqlite['"]\s*\)|import\s*\{([^}]*)\}\s*from\s*['"]node:sqlite['"]/g;
const NO_LIMIT = 'opens its target and copies in one step, so it has no limit: issue #701';
const COPY_STEPS = {
  'src/state/store-compaction.js backup(': NO_LIMIT,
  'src/state/store-compaction.js VACUUM INTO': NO_LIMIT
};

test('every copy step in src that opens its own target is listed with why it has no limit', () => {
  const found = {};
  for (const file of sources()) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    for (const [, required, imported] of text.matchAll(SQLITE_NAMES)) {
      assert.doesNotMatch(required ?? imported, /\bbackup(?:\s*:|\s+as\b)/,
        `${relative} renames backup, which hides its copy steps from this list: call it as backup(`);
    }
    for (const [step] of text.matchAll(COPY_STEP)) {
      const site = `${relative} ${/^backup/i.test(step) ? 'backup(' : 'VACUUM INTO'}`;
      found[site] = (found[site] ?? 0) + 1;
    }
  }
  assert.deepEqual(found, Object.fromEntries(Object.keys(COPY_STEPS).map(site => [site, 1])),
    'copy steps changed: list each backup( call and VACUUM INTO statement in COPY_STEPS with why it has no limit');
});
