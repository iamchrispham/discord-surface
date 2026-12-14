'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { REPORT_INTERVAL_MS, guardListener, scheduleMicrotask } = require('../src/scheduled-callback');

const OWNER = path.resolve(__dirname, '..', 'src', 'scheduled-callback.js');

function lockedDatabase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-callback-'));
  const file = path.join(dir, 'locked.sqlite');
  const holder = new DatabaseSync(file);
  holder.exec('CREATE TABLE t (x)');
  const reader = new DatabaseSync(file);
  reader.exec('PRAGMA busy_timeout = 0');
  holder.exec('BEGIN EXCLUSIVE');
  t.after(() => {
    holder.exec('ROLLBACK');
    holder.close();
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return () => reader.prepare('SELECT x FROM t').all();
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('a database error in every kind of scheduled callback is logged once and the process keeps running', { timeout: 60_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-callback-child-'));
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const owner = require(${JSON.stringify(OWNER)});
    const selfDestruct = setTimeout(() => { console.log(JSON.stringify({ selfDestruct: true })); process.exit(70); }, 30000);
    const file = ${JSON.stringify(path.join(dir, 'locked.sqlite'))};
    const holder = new DatabaseSync(file);
    holder.exec('CREATE TABLE t (x)');
    const reader = new DatabaseSync(file);
    reader.exec('PRAGMA busy_timeout = 0');
    holder.exec('BEGIN EXCLUSIVE');
    const lines = [];
    const logger = line => lines.push(line);
    const calls = { timeout: 0, interval: 0, immediate: 0, microtask: 0, async: 0 };
    const read = kind => { calls[kind] += 1; return reader.prepare('SELECT x FROM t').all(); };
    owner.scheduleTimeout('timeout', () => read('timeout'), 0, logger);
    owner.scheduleImmediate('immediate', () => read('immediate'), logger);
    owner.scheduleMicrotask('microtask', () => read('microtask'), logger);
    owner.scheduleTimeout('async', async () => read('async'), 0, logger);
    const interval = owner.scheduleInterval('interval', () => {
      if (calls.interval === 3 && calls.timeout && calls.immediate && calls.microtask && calls.async) {
        clearInterval(interval);
        clearTimeout(selfDestruct);
        holder.exec('ROLLBACK');
        setImmediate(() => console.log(JSON.stringify({ calls, lines })));
        return;
      }
      read('interval');
    }, 1, logger);
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 45_000 });
    assert.equal(result.status, 0, `child exited ${result.status} ${result.signal || ''}: ${result.stderr}`);
    const report = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.deepEqual(report.calls, { timeout: 1, interval: 3, immediate: 1, microtask: 1, async: 1 });
    assert.deepEqual(report.lines.map(line => line.split(' ')[0]).sort(),
      ['async', 'immediate', 'interval', 'microtask', 'timeout'], 'each label logs once however often it fails');
    for (const line of report.lines) assert.match(line, /callback failed: database is locked$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a database error in every kind of guarded event listener is logged once and the process keeps running', { timeout: 60_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-listener-child-'));
  const script = `
    const { EventEmitter } = require('node:events');
    const { DatabaseSync } = require('node:sqlite');
    const { guardListener } = require(${JSON.stringify(OWNER)});
    const selfDestruct = setTimeout(() => { console.log(JSON.stringify({ selfDestruct: true })); process.exit(70); }, 30000);
    const file = ${JSON.stringify(path.join(dir, 'locked.sqlite'))};
    const holder = new DatabaseSync(file);
    holder.exec('CREATE TABLE t (x)');
    const reader = new DatabaseSync(file);
    reader.exec('PRAGMA busy_timeout = 0');
    holder.exec('BEGIN EXCLUSIVE');
    const lines = [];
    const logger = line => lines.push(line);
    const calls = { abort: 0, target: 0, async: 0, emitter: 0 };
    const read = kind => { calls[kind] += 1; return reader.prepare('SELECT x FROM t').all(); };
    const controller = new AbortController();
    controller.signal.addEventListener('abort', guardListener('abort', () => read('abort'), logger), { once: true });
    const target = new EventTarget();
    target.addEventListener('probe', guardListener('target', () => read('target'), logger));
    target.addEventListener('probe', guardListener('async', async () => read('async'), logger));
    const emitter = new EventEmitter();
    emitter.on('probe', guardListener('emitter', () => read('emitter'), logger));
    setImmediate(() => {
      controller.abort();
      for (let index = 0; index < 3; index += 1) {
        target.dispatchEvent(new Event('probe'));
        emitter.emit('probe');
      }
      setImmediate(() => {
        clearTimeout(selfDestruct);
        holder.exec('ROLLBACK');
        console.log(JSON.stringify({ calls, lines }));
      });
    });
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 45_000 });
    assert.equal(result.status, 0, `child exited ${result.status} ${result.signal || ''}: ${result.stderr}`);
    const report = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.deepEqual(report.calls, { abort: 1, target: 3, async: 3, emitter: 3 });
    assert.deepEqual(report.lines.map(line => line.split(' ')[0]).sort(), ['abort', 'async', 'emitter', 'target'],
      'each label logs once however often it fails');
    for (const line of report.lines) assert.match(line, /callback failed: database is locked$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a different kind of failure under the same label is not hidden by the window', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const read = lockedDatabase(t);
  const lines = [];
  const logger = line => lines.push(line);
  const locked = guardListener('probe', read, logger);
  const broken = guardListener('probe', () => null.missing, logger);
  locked();
  broken();
  locked();
  broken();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^probe callback failed: database is locked$/);
  assert.match(lines[1], /^probe callback failed: Cannot read properties of null/);
});

test('a different SQLite failure under the same label is not hidden by a lock error', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const read = lockedDatabase(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const lines = [];
  const logger = line => lines.push(line);
  const locked = guardListener('probe', read, logger);
  const missing = guardListener('probe', () => db.prepare('SELECT x FROM missing').all(), logger);
  locked();
  missing();
  locked();
  missing();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^probe callback failed: database is locked$/);
  assert.match(lines[1], /^probe callback failed: no such table: missing$/);
});

test('a label that keeps failing logs again after the window with the suppressed count', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const read = lockedDatabase(t);
  const lines = [];
  const logger = line => lines.push(line);
  for (let index = 0; index < 3; index += 1) scheduleMicrotask('probe', read, logger);
  await flush();
  assert.equal(lines.length, 1);
  t.mock.timers.tick(REPORT_INTERVAL_MS - 1);
  scheduleMicrotask('probe', read, logger);
  await flush();
  assert.equal(lines.length, 1, 'a failure inside the window stays suppressed');
  t.mock.timers.tick(1);
  scheduleMicrotask('probe', read, logger);
  await flush();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /database is locked \(3 more since the last report\)$/);
});

test('the pending handoff poll keeps polling after a database read fails', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { DiscordGateway } = require('../src/discord.js');
  const read = lockedDatabase(t);
  const lines = [];
  let reads = 0;
  const gateway = {
    stopping: false,
    started: true,
    pendingHandoffRecoveryPollTimer: null,
    logger: line => lines.push(line),
    refusedThreadRecovery: { discover() {} },
    townHallHoldRecovery: { discover() {} },
    state: { listPendingOrdinaryHandoffChannels() { reads += 1; return read(); } },
    scheduleDeferredHandoffRecovery() {},
    schedulePendingHandoffRecoveryPoll: DiscordGateway.prototype.schedulePendingHandoffRecoveryPoll
  };
  gateway.schedulePendingHandoffRecoveryPoll();
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(reads, 2, 'a failed read must not end the poll');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^pending handoff recovery poll callback failed: database is locked$/);
  gateway.stopping = true;
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(reads, 2, 'a stopping gateway does not re-arm the poll');
});

test('the pending handoff poll recovers handoffs when refused thread discovery fails', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { DiscordGateway } = require('../src/discord.js');
  const read = lockedDatabase(t);
  const calls = [];
  const lines = [];
  const gateway = {
    stopping: false,
    started: true,
    pendingHandoffRecoveryPollTimer: null,
    logger: line => lines.push(line),
    refusedThreadRecovery: { discover() { calls.push('discover'); return read(); } },
    townHallHoldRecovery: { discover() {} },
    state: { listPendingOrdinaryHandoffChannels() { calls.push('read'); return ['123']; } },
    scheduleDeferredHandoffRecovery(channelId, options) { calls.push([channelId, options]); },
    schedulePendingHandoffRecoveryPoll: DiscordGateway.prototype.schedulePendingHandoffRecoveryPoll
  };
  gateway.schedulePendingHandoffRecoveryPoll();
  t.mock.timers.tick(100);
  assert.deepEqual(calls, ['discover', 'read', ['123', { pendingGeneration: true }]]);
  assert.deepEqual(lines, ['refused thread discovery callback failed: database is locked']);
});

test('the pending handoff poll recovers handoffs when town hall discovery fails', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { DiscordGateway } = require('../src/discord.js');
  const read = lockedDatabase(t);
  const calls = [];
  const lines = [];
  const gateway = {
    stopping: false,
    started: true,
    pendingHandoffRecoveryPollTimer: null,
    logger: line => lines.push(line),
    refusedThreadRecovery: { discover() {} },
    townHallHoldRecovery: { discover() { calls.push('discover'); return read(); } },
    state: { listPendingOrdinaryHandoffChannels() { calls.push('read'); return ['123']; } },
    scheduleDeferredHandoffRecovery(channelId, options) { calls.push([channelId, options]); },
    schedulePendingHandoffRecoveryPoll: DiscordGateway.prototype.schedulePendingHandoffRecoveryPoll
  };
  gateway.schedulePendingHandoffRecoveryPoll();
  t.mock.timers.tick(100);
  assert.deepEqual(calls, ['discover', 'read', ['123', { pendingGeneration: true }]]);
  assert.deepEqual(lines, ['town hall hold discovery callback failed: database is locked']);
});
