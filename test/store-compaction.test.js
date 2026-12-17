'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState, READINESS } = require('../src/state');
const { readinessFence } = require('../src/state/agent-completion');
const { processIdentity } = require('../dist/claude/socket-ownership/lock-owner.js');
const { compactStore } = require('../src/state/store-compaction');
const { seededChoice } = require('./helpers/seeded-choice');

const CLI = path.resolve(__dirname, '..', 'src', 'cli.js');
const AFTER_EVERY_CUTOFF = '99999999999999999999';
const CHANNELS = ['101', '102'];

function storeWith(t, write) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-compaction-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const dbPath = path.join(stateDir, 'surface.sqlite');
  const state = new SurfaceState(dbPath);
  try {
    state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(stateDir, 'secret') });
    for (const [index, channelId] of CHANNELS.entries()) {
      state.bind({ guildId: '100', channelId, provider: 'claude', nativeId: `11111111-1111-1111-1111-11111111111${index}`,
        workspace: stateDir, endpoint: `/tmp/store-compaction-${index}.sock`, conductorId: `conductor-${index}`,
        repoKey: `github.com/test/r${index}` }, { intakeCutoff: '100' });
      state.markIntakeBoundary(channelId, 'ready', 'fixture history recovered');
    }
    const lastId = () => state.db.prepare('SELECT MAX(id) AS id FROM receipts').get().id;
    // Appends on every call, so the store holds the repeats compaction removes.
    const readiness = (channelId, value, detail) => {
      state.receipt(null, 'binding-readiness', { channelId, readiness: value, detail });
      return lastId();
    };
    let candidates = 0;
    const candidate = channelId => {
      const id = String(9000 + candidates++);
      state.acceptDiscordMessage({ id, guildId: '100', channelId, authorId: '900', isBot: false, content: `candidate ${id}` }, { ready: true });
      state.receipt(id, 'agent-message', { packet: { id: `result-${id}`, kind: 'result' } });
      return lastId();
    };
    const checkpoint = channelId => {
      state.checkpointIntake(channelId, '100', state.getBinding(channelId));
      return lastId();
    };
    write({ state, readiness, candidate, checkpoint });
  } finally { state.close(); }
  return { stateDir, dbPath };
}

function compact(stateDir, ...flags) {
  return compactWithEnvironment(stateDir, {}, ...flags);
}

function compactWithEnvironment(stateDir, environment, ...flags) {
  const result = spawnSync(process.execPath, [CLI, 'compact-store', '--state-dir', stateDir, ...flags],
    { encoding: 'utf8', timeout: 120000, env: { ...process.env, NODE_OPTIONS: '', ...environment } });
  return { status: result.status, signal: result.signal, report: result.status === 0 ? JSON.parse(result.stdout) : null, stderr: result.stderr, pid: result.pid };
}

function receiptIds(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT id FROM receipts ORDER BY id').all().map(row => row.id); }
  finally { db.close(); }
}

function storeFiles(stateDir) {
  return fs.readdirSync(stateDir).filter(name => name !== 'secret').sort();
}

function fenceAnswersAtEveryPosition(dbPath, last) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const answers = [];
    for (const channelId of CHANNELS) {
      for (let candidateId = 1; candidateId <= last + 1; candidateId++) {
        for (const discordId of [null, AFTER_EVERY_CUTOFF]) {
          const { allowed, cutoffFollowsExplicitDemotion } = readinessFence(db, channelId, candidateId, discordId);
          answers.push(`${channelId}@${candidateId}/${discordId}: ${allowed} ${cutoffFollowsExplicitDemotion}`);
        }
      }
    }
    return answers;
  } finally { db.close(); }
}

test('compact-store removes exact repeats, keeps the first of each run, and replaces the store only when asked', t => {
  const removable = [];
  const kept = [];
  const next = seededChoice(499);
  const values = [[READINESS.RECOVERING, 'Gateway shard disconnected'], [READINESS.READY, 'Gateway resumed'], [READINESS.GAP, 'history request refused']];
  const generated = new Set();
  const repeats = [];
  const { stateDir, dbPath } = storeWith(t, ({ readiness: append, candidate, checkpoint: cut }) => {
    const newest = new Map();
    // A repeat matches its channel's newest fence row, and a candidate writes no fence row.
    const readiness = (channelId, ...value) => {
      const id = append(channelId, ...value);
      if (newest.get(channelId) === `${value}`) repeats.push(id);
      newest.set(channelId, `${value}`);
      return id;
    };
    const checkpoint = channelId => {
      newest.set(channelId, 'checkpoint');
      return cut(channelId);
    };
    kept.push(readiness('101', READINESS.GAP, 'history request refused'), checkpoint('101'));
    kept.push(readiness('101', READINESS.RECOVERING, 'Gateway shard disconnected'));
    kept.push(readiness('102', READINESS.RECOVERING, 'Gateway shard disconnected'));
    removable.push(readiness('101', READINESS.RECOVERING, 'Gateway shard disconnected'));
    removable.push(readiness('102', READINESS.RECOVERING, 'Gateway shard disconnected'));
    kept.push(candidate('101'));
    removable.push(readiness('101', READINESS.RECOVERING, 'Gateway shard disconnected'));
    kept.push(readiness('101', READINESS.READY, 'Gateway resumed'), candidate('102'));
    for (let step = 0; step < 200; step++) {
      const channelId = CHANNELS[next(2)];
      const roll = next(20);
      const kind = roll < 2 ? ['checkpoint', 'candidate'][roll] : values[next(values.length)];
      generated.add(`${channelId} ${kind}`);
      if (kind === 'checkpoint') checkpoint(channelId);
      else if (kind === 'candidate') candidate(channelId);
      else readiness(channelId, ...kind);
    }
  });
  for (const channelId of CHANNELS) {
    for (const kind of ['checkpoint', 'candidate', ...values]) {
      assert.ok(generated.has(`${channelId} ${kind}`), `the seeded run never produced ${kind} on channel ${channelId}`);
    }
  }
  const original = receiptIds(dbPath);
  const originalBytes = fs.statSync(dbPath).size;

  const dry = compact(stateDir);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.report.swapped, false);
  assert.deepEqual(receiptIds(dbPath), original);
  assert.deepEqual(storeFiles(stateDir), ['surface.sqlite']);
  assert.ok(dry.report.checks.fenceAnswersCompared > 0);

  const swapped = compact(stateDir, '--swap');
  assert.equal(swapped.status, 0, swapped.stderr);
  assert.equal(swapped.report.swapped, true);
  assert.equal(swapped.report.removedRepeats, dry.report.removedRepeats);
  assert.equal(swapped.report.before.bytes, originalBytes);
  const survivors = new Set(receiptIds(dbPath));
  assert.equal(survivors.size, original.length - swapped.report.removedRepeats);
  assert.deepEqual(removable.filter(id => survivors.has(id)), []);
  assert.deepEqual(kept.filter(id => !survivors.has(id)), []);
  assert.deepEqual(original.filter(id => !survivors.has(id)), repeats);
  assert.deepEqual(receiptIds(swapped.report.backup), original);
  assert.deepEqual(storeFiles(stateDir), ['surface.sqlite', path.basename(swapped.report.backup)]);
  // Both stores are probed over the original's ids, since compaction can remove the last receipt.
  const answers = fenceAnswersAtEveryPosition(swapped.report.backup, original.at(-1));
  assert.deepEqual(fenceAnswersAtEveryPosition(dbPath, original.at(-1)), answers);
  for (const outcome of [': true false', ': false true', ': false false']) assert.ok(answers.some(answer => answer.endsWith(outcome)), outcome);

  const sequence = file => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all(); } finally { db.close(); }
  };
  assert.deepEqual(sequence(dbPath), sequence(swapped.report.backup));
  const reopened = new SurfaceState(dbPath);
  t.after(() => reopened.close());
  assert.equal(reopened.getBindingReadinessReceipt('101').readiness, receiptDetail(swapped.report.backup, '101').readiness);
});

function receiptDetail(dbPath, channelId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.parse(db.prepare(`SELECT detail FROM receipts WHERE kind='binding-readiness'
      AND json_extract(detail, '$.channelId')=? ORDER BY id DESC LIMIT 1`).get(channelId).detail);
  } finally { db.close(); }
}

function repeatedStore(t) {
  const store = storeWith(t, ({ readiness }) => {
    for (let call = 0; call < 3; call++) readiness('101', READINESS.RECOVERING, 'Gateway shard disconnected');
  });
  return { ...store, original: receiptIds(store.dbPath) };
}

test('compact-store refuses, and changes nothing, while the store may be written', async t => {
  await t.test('another process holds the store open', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    const holder = new DatabaseSync(dbPath);
    try {
      const refused = compact(stateDir, '--swap');
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, new RegExp(`the store is open in process ${process.pid}\\b`));
    } finally { holder.close(); }
    assert.deepEqual(receiptIds(dbPath), original);
    assert.deepEqual(storeFiles(stateDir), ['surface.sqlite']);
  });

  await t.test('a Gateway pid file names a live process', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    fs.writeFileSync(path.join(stateDir, 'runtime.pid'), JSON.stringify({ pid: process.pid, stateDir, db: dbPath, command: 'run' }));
    const refused = compact(stateDir, '--swap');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /the Gateway state is unknown/);
    assert.deepEqual(receiptIds(dbPath), original);
    assert.deepEqual(storeFiles(stateDir), ['runtime.pid', 'surface.sqlite']);
  });

  await t.test('a live maintenance lock refuses every opener and a second compaction', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    fs.writeFileSync(`${dbPath}.maintenance`, JSON.stringify({ pid: process.pid, start: processIdentity(process.pid) }));
    assert.throws(() => new SurfaceState(dbPath), /store maintenance is running \(pid \d+\)/);
    const status = spawnSync(process.execPath, [CLI, 'status', '--state-dir', stateDir], { encoding: 'utf8', timeout: 60000 });
    assert.equal(status.status, 1);
    assert.match(status.stderr, /store maintenance is running/);
    const refused = compact(stateDir, '--swap');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /store maintenance is already running/);
    assert.equal(fs.existsSync(`${dbPath}.maintenance`), true);
    assert.deepEqual(receiptIds(dbPath), original);
  });

  // An update outside receipts keeps every row count, so only the file identity can notice it.
  await t.test('a write during the copy refuses the swap and stays in the store', async t => {
    const { dbPath } = repeatedStore(t);
    const writer = new DatabaseSync(dbPath);
    writer.exec('PRAGMA busy_timeout = 5000');
    const running = compactStore({ dbPath, swap: true, gatewayStatus: () => ({ state: 'stopped' }) });
    writer.prepare("UPDATE bindings SET updated_at='written during the copy' WHERE channel_id='101'").run();
    writer.close();
    await assert.rejects(running, /the store changed during compaction; nothing was replaced/);
    const store = new DatabaseSync(dbPath, { readOnly: true });
    t.after(() => store.close());
    assert.equal(store.prepare("SELECT updated_at FROM bindings WHERE channel_id='101'").get().updated_at, 'written during the copy');
  });

  await t.test('the open-file check fails without naming a holder', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    const bin = path.join(stateDir, 'failing-lsof');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/sh\necho "lsof: cannot read the process table" >&2\nexit 1\n', { mode: 0o700 });
    const refused = compactWithEnvironment(stateDir, { PATH: `${bin}:${process.env.PATH}` }, '--swap');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /cannot list processes holding the store: lsof exited 1: lsof: cannot read the process table/);
    assert.deepEqual(receiptIds(dbPath), original);
  });

  const LEFT_BY_A_GONE_PROCESS = 'ps:Thu Jan  1 00:00:00 1970';
  const leftLocks = [
    ['a dead process', () => ({ pid: spawnSync(process.execPath, ['-e', ''], { timeout: 30000 }).pid, start: LEFT_BY_A_GONE_PROCESS })],
    ['a pid since reused by a live process', () => ({ pid: process.pid, start: LEFT_BY_A_GONE_PROCESS })],
    // Pid 1 is the system's init process, owned by root.
    ['a pid since reused by another user\'s process', () => ({ pid: 1, start: LEFT_BY_A_GONE_PROCESS })]
  ];
  for (const [owner, record] of leftLocks) {
    await t.test(`a lock left by ${owner} lets openers in and makes compaction ask for its removal`, t => {
      const { stateDir, dbPath, original } = repeatedStore(t);
      const lock = record();
      fs.writeFileSync(`${dbPath}.maintenance`, JSON.stringify(lock));
      new SurfaceState(dbPath).close();
      const refused = compact(stateDir, '--swap');
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, new RegExp(`maintenance lock left by pid ${lock.pid} remains`));
      assert.deepEqual(receiptIds(dbPath), original);
    });
  }

  await t.test('an empty lock lets openers in and makes compaction name the file to remove', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    fs.writeFileSync(`${dbPath}.maintenance`, '');
    new SurfaceState(dbPath).close();
    const refused = compact(stateDir, '--swap');
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(`an unreadable maintenance lock remains at ${dbPath}.maintenance; remove it`), refused.stderr);
    assert.deepEqual(receiptIds(dbPath), original);
  });

  await t.test('a lock that cannot be read refuses every opener and names the file', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    const lockPath = `${dbPath}.maintenance`;
    // A directory fails the read with EISDIR even for root, which reads past file permissions.
    fs.mkdirSync(lockPath);
    const refusal = text => text.includes(`remove ${lockPath} with rm -r`) && /store itself is intact/.test(text) && /no compact-store is running/.test(text);
    assert.throws(() => new SurfaceState(dbPath), error => refusal(error.message));
    const status = spawnSync(process.execPath, [CLI, 'status', '--state-dir', stateDir], { encoding: 'utf8', timeout: 60000 });
    assert.equal(status.status, 1);
    assert.ok(refusal(status.stderr), status.stderr);
    const refused = compact(stateDir, '--swap');
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(`an unreadable maintenance lock remains at ${lockPath}; remove it with rm -r`), refused.stderr);
    assert.deepEqual(receiptIds(dbPath), original);
  });

  await t.test('a named pipe at the lock path refuses every opener instead of blocking on it', t => {
    const { stateDir, dbPath, original } = repeatedStore(t);
    const lockPath = `${dbPath}.maintenance`;
    assert.equal(spawnSync('mkfifo', [lockPath]).status, 0);
    // A read of a pipe with no writer blocks, so each open runs in a child that its timeout ends.
    const status = spawnSync(process.execPath, [CLI, 'status', '--state-dir', stateDir], { encoding: 'utf8', timeout: 60000 });
    assert.equal(status.status, 1, `status ended by ${status.signal}: ${status.stderr}`);
    assert.ok(status.stderr.includes(`maintenance lock at ${lockPath} (not a regular file)`), status.stderr);
    const refused = compact(stateDir, '--swap');
    assert.equal(refused.status, 1, refused.stderr);
    assert.ok(refused.stderr.includes(`an unreadable maintenance lock remains at ${lockPath}; remove it`), refused.stderr);
    assert.deepEqual(receiptIds(dbPath), original);
  });
});

test('a swap whose lock becomes unreadable partway still reports success and leaves that lock alone', t => {
  const { stateDir, dbPath, original } = repeatedStore(t);
  const lockPath = `${dbPath}.maintenance`;
  const bin = path.join(stateDir, 'pipe-swapping-lsof');
  fs.mkdirSync(bin);
  // The open-file check runs while compaction holds the lock, so this one swaps the lock for a pipe and reports no holder.
  fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/sh\nrm -f "$3.maintenance" && mkfifo "$3.maintenance"\nexit 1\n', { mode: 0o700 });
  const swapped = compactWithEnvironment(stateDir, { PATH: `${bin}:${process.env.PATH}` }, '--swap');
  assert.equal(swapped.status, 0, `compact-store exited ${swapped.status} (${swapped.signal}): ${swapped.stderr}`);
  assert.equal(swapped.report.swapped, true);
  assert.equal(receiptIds(dbPath).length, original.length - swapped.report.removedRepeats);
  assert.equal(fs.lstatSync(lockPath).isFIFO(), true);
});

const CHILD_PRELOAD = path.join(__dirname, 'helpers', 'compact-store-child.cjs');

function compactBounded(stateDir, environment, ...flags) {
  return compactWithEnvironment(stateDir, { NODE_OPTIONS: `--require=${JSON.stringify(CHILD_PRELOAD)}`, ...environment }, ...flags);
}

// The fake lsof runs while compaction holds the lock and before the swap, so the swap still finishes.
function swapWithLsof(t, script) {
  const store = repeatedStore(t);
  const bin = path.join(store.stateDir, 'cleanup-lsof');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'lsof'), `#!/bin/sh\n${script}\nexit 1\n`, { mode: 0o700 });
  return { ...store, swapped: compactBounded(store.stateDir, { PATH: `${bin}:${process.env.PATH}` }, '--swap') };
}

function assertFinishedSwap({ swapped, dbPath, original }) {
  assert.equal(swapped.status, 0, `compact-store exited ${swapped.status} (${swapped.signal}): ${swapped.stderr}`);
  assert.equal(swapped.report.swapped, true);
  assert.deepEqual(receiptIds(swapped.report.backup), original);
  assert.equal(receiptIds(dbPath).length, original.length - swapped.report.removedRepeats);
}

test('a swap whose cleanup cannot remove a file still reports the finished swap and names the file', async t => {
  await t.test('a leftover of the compacted copy, and the lock is still released', t => {
    // A non-empty directory where cleanup removes the compacted copy's -wal file.
    const run = swapWithLsof(t, 'for f in "$3".compact-*; do if [ -f "$f" ]; then mkdir -p "$f-wal/kept"; fi; done');
    assert.equal(fs.existsSync(`${run.dbPath}.maintenance`), false, 'the lock was left behind');
    assertFinishedSwap(run);
    const leftover = path.join(run.stateDir, storeFiles(run.stateDir).find(name => name.endsWith('-wal')));
    assert.ok(run.swapped.stderr.includes(`could not remove ${leftover}`), run.swapped.stderr);
    assert.equal(fs.existsSync(`${run.dbPath}.maintenance`), false);
  });

  await t.test('the lock itself', { skip: process.platform !== 'darwin' && 'only chflags refuses one file\'s removal without root' }, t => {
    let run;
    try {
      run = swapWithLsof(t, 'chflags uchg "$3.maintenance"');
      assertFinishedSwap(run);
      assert.ok(run.swapped.stderr.includes(`could not remove ${run.dbPath}.maintenance (EPERM)`), run.swapped.stderr);
    } finally {
      if (run) spawnSync('chflags', ['nouchg', `${run.dbPath}.maintenance`]);
    }
  });

  await t.test('the temporary lock file, and the lock is still released', t => {
    const store = repeatedStore(t);
    const lockPath = `${store.dbPath}.maintenance`;
    const swapped = compactBounded(store.stateDir, { COMPACT_CHILD_FAIL: 'lock-removal', COMPACT_CHILD_LOCK: lockPath }, '--swap');
    assertFinishedSwap({ ...store, swapped });
    assert.ok(swapped.stderr.includes(`could not remove ${lockPath}.${swapped.pid} (EPERM)`), swapped.stderr);
    assert.equal(fs.existsSync(lockPath), false, 'the lock was left behind');
  });
});

test('lock taking refuses a pipe or a link at its temporary file instead of blocking on or following it', async t => {
  for (const plant of ['pipe', 'link']) {
    await t.test(plant, t => {
      const { stateDir, dbPath, original } = repeatedStore(t);
      const lockPath = `${dbPath}.maintenance`;
      const target = path.join(stateDir, 'link-target');
      fs.writeFileSync(target, 'untouched');
      const refused = compactBounded(stateDir, { COMPACT_CHILD_PLANT: plant, COMPACT_CHILD_LOCK: lockPath, COMPACT_CHILD_LINK_TARGET: target }, '--swap');
      assert.equal(refused.status, 1, `compact-store ended by ${refused.signal}: ${refused.stderr}`);
      assert.ok(refused.stderr.includes(`${lockPath}.`) && refused.stderr.includes('already exists'), refused.stderr);
      assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
      assert.equal(fs.existsSync(lockPath), false);
      assert.deepEqual(receiptIds(dbPath), original);
    });
  }
});

test('lock taking removes its temporary file when writing it fails', async t => {
  for (const [fault, reason] of [['lock-write', 'ENOSPC'], ['lock-short-write', 'wrote 1 of'], ['lock-sync', 'EIO']]) {
    await t.test(fault, t => {
      const { stateDir, dbPath, original } = repeatedStore(t);
      const refused = compactBounded(stateDir, { COMPACT_CHILD_FAIL: fault, COMPACT_CHILD_LOCK: `${dbPath}.maintenance` }, '--swap');
      assert.equal(refused.status, 1, `compact-store ended by ${refused.signal}: ${refused.stderr}`);
      assert.ok(refused.stderr.includes(reason), refused.stderr);
      assert.deepEqual(storeFiles(stateDir), ['surface.sqlite']);
      assert.deepEqual(receiptIds(dbPath), original);
    });
  }
});

test('a swap whose directory sync fails reports it done but not yet durable, names the backup, and exits non-zero', t => {
  const { stateDir, dbPath, original } = repeatedStore(t);
  const swapped = compactBounded(stateDir, { COMPACT_CHILD_FAIL: 'directory-sync' }, '--swap');
  assert.equal(swapped.status, 1, `compact-store ended by ${swapped.signal}: ${swapped.stderr}`);
  const backup = storeFiles(stateDir).find(name => name.startsWith('surface.sqlite.before-compact-'));
  assert.deepEqual(storeFiles(stateDir), ['surface.sqlite', backup]);
  assert.deepEqual(receiptIds(path.join(stateDir, backup)), original);
  assert.ok(receiptIds(dbPath).length < original.length, 'the compacted store is not in place');
  assert.ok(swapped.stderr.includes(`kept at ${path.join(stateDir, backup)}`), swapped.stderr);
  assert.match(swapped.stderr, /done but not yet durable/);
  assert.match(swapped.stderr, /do not run the swap again/i);
  assert.match(swapped.stderr, /check with discord-surface status after the next restart/);
});
