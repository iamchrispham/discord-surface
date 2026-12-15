'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createConnectionReport } = require('../src/discord/connection-report');
const { SurfaceState } = require('../src/state');

const HOUR = 3_600_000;
const START = Date.parse('2026-12-14T20:00:00Z');
const KEY = 'gateway.connection-report';
const WRITER = { pid: 718, startedAt: '2026-12-14T19:00:00.000Z' };
const RUNTIME = { state: 'running', ...WRITER, connection: 'unverified-live' };
const SAVE_FAILURE = 'Discord Gateway connection report write failed: database is locked';

function stateWithDatabase(db) {
  return Object.assign(Object.create(SurfaceState.prototype), { db });
}

function gatewayStatusWithConnectionReport(db, runtime) {
  return stateWithDatabase(db).gatewayStatusWithConnectionReport(runtime);
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
  const lines = [];
  let wallTime = START;
  let monotonicTime = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.property(globalThis, 'Date', class extends Date {
    constructor(...args) { super(...(args.length ? args : [wallTime])); }
    static now() { return wallTime; }
  });
  t.mock.method(performance, 'now', () => monotonicTime);
  const advance = (elapsed, wall = Date.now() + elapsed) => {
    monotonicTime += elapsed;
    wallTime = wall;
    t.mock.timers.tick(elapsed);
  };
  const report = createConnectionReport(stateWithDatabase(db), WRITER, line => lines.push(line));
  t.after(() => { if (db.isOpen) db.close(); });
  return { db, report, lines, advance };
}

function controlSaves(t, db) {
  const prepare = db.prepare.bind(db);
  const attempts = [];
  let locked = false;
  t.mock.method(db, 'prepare', sql => {
    if (sql.startsWith('INSERT')) {
      attempts.push(performance.now());
      if (locked) throw new Error('database is locked');
    }
    return prepare(sql);
  });
  return { attempts, setLocked(value) { locked = value; } };
}

test('the disconnected repeat uses elapsed time despite a backward wall clock', t => {
  const { db, report, lines, advance } = fixture(t);
  report.disconnect();
  advance(1000, START - HOUR);
  report.disconnect();
  advance(HOUR - 1001);
  assert.equal(lines.length, 1);
  advance(1);
  assert.deepEqual(lines, [
    '2026-12-14T20:00:00.000Z Discord Gateway disconnected',
    '2026-12-14T19:59:59.000Z Discord Gateway still disconnected for 1h (since 2026-12-14T20:00:00.000Z)'
  ]);
  assert.equal(db.prepare('SELECT total_changes() AS count').get().count, 2);
  assert.equal(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport.since, '2026-12-14T20:00:00.000Z');
  report.ready();
  advance(HOUR);
  assert.equal(lines.length, 3);
});

test('closed and busy writes log once per state and report a failed stop deletion', t => {
  const { db, report, lines, advance } = fixture(t);
  const original = db.prepare.bind(db);
  let busy = true;
  t.mock.method(db, 'prepare', sql => {
    if (busy && sql.startsWith('INSERT')) throw Object.assign(new Error('database is locked'), { errcode: 5 });
    return original(sql);
  });
  report.disconnect();
  assert.deepEqual(lines.map(line => line.replace(/^\d\S+ /, '')), [
    'Discord Gateway disconnected', 'Discord Gateway connection report write failed: database is locked'
  ]);
  busy = false;
  advance(HOUR);
  assert.equal(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport.state, 'disconnected');
  db.close();
  report.ready();
  report.clear();
  advance(HOUR);
  assert.equal(lines.filter(line => /write failed/.test(line)).length, 3);
  assert.equal(lines.filter(line => /still disconnected/.test(line)).length, 1);
});

test('one retry backs off to one minute while the hourly observation stays on schedule', t => {
  const { db, report, lines, advance } = fixture(t);
  const saves = controlSaves(t, db);
  saves.setLocked(true);
  report.disconnect();
  assert.deepEqual(saves.attempts, [0]);
  for (const gap of [1, 2, 4, 8, 16, 32, ...Array(58).fill(60)]) {
    const count = saves.attempts.length;
    advance(gap * 1000 - 1);
    report.disconnect();
    assert.equal(saves.attempts.length, count);
    advance(1);
    assert.equal(saves.attempts.length, count + 1);
    assert.equal(saves.attempts.at(-1) - saves.attempts.at(-2), gap * 1000);
  }
  advance(57_000);
  assert.equal(saves.attempts.at(-1), HOUR);
  assert.equal(lines.filter(line => line.includes('still disconnected')).length, 1);
  assert.equal(lines.filter(line => line === SAVE_FAILURE).length, 1);
  assert.equal(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport, undefined);

  saves.setLocked(false);
  advance(2_999);
  assert.equal(saves.attempts.at(-1), HOUR);
  advance(1);
  assert.equal(saves.attempts.at(-1), HOUR + 3_000);
  const saved = gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport;
  assert.deepEqual(saved, { state: 'disconnected', since: new Date(START).toISOString(), stale: false });
  advance(60_000);
  assert.equal(saves.attempts.at(-1), HOUR + 3_000);
});

test('a newer ready replaces an unsaved disconnect and starts its own retry delay', t => {
  const { db, report, lines, advance } = fixture(t);
  const saves = controlSaves(t, db);
  report.ready();
  advance(100);
  saves.setLocked(true);
  report.disconnect();
  advance(1000);
  advance(500);
  report.ready();
  const readyTime = new Date().toISOString();

  saves.setLocked(false);
  advance(999);
  assert.equal(saves.attempts.at(-1), 1_600);
  advance(1);
  assert.deepEqual(saves.attempts, [0, 100, 1_100, 1_600, 2_600]);
  const saved = gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport;
  assert.deepEqual(saved, { state: 'connected', since: readyTime, stale: false });
  advance(HOUR);
  assert.equal(saves.attempts.at(-1), 2_600);
  assert.equal(lines.filter(line => line === SAVE_FAILURE).length, 2);
  assert.equal(lines.filter(line => line.includes('still disconnected')).length, 0);
});

test('a stop removes only the report it last saved, and mismatched identities are stale', t => {
  const { db, report, advance } = fixture(t);
  report.ready();
  const saves = controlSaves(t, db);
  saves.setLocked(true);
  report.disconnect();
  saves.setLocked(false);
  const otherWriter = { ...WRITER, startedAt: '2026-12-14T19:20:00.000Z' };
  const other = createConnectionReport(stateWithDatabase(db), otherWriter, () => {});
  other.ready();
  report.clear();
  advance(1_000);
  assert.deepEqual(saves.attempts, [0, 0]);
  advance(HOUR);
  const expected = { state: 'connected', since: '2026-12-14T20:00:00.000Z', stale: true };
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport, expected);
  assert.deepEqual(gatewayStatusWithConnectionReport(db, { ...RUNTIME, ...otherWriter }).lastConnectionReport,
    { ...expected, stale: false });
  other.clear();
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME), RUNTIME);
});

test('a retry and hourly refresh require the exact saved value even for the same identity', t => {
  const { db, report, advance } = fixture(t);
  report.ready();
  const saves = controlSaves(t, db);
  saves.setLocked(true);
  report.disconnect();

  const previous = db.prepare('SELECT value FROM meta WHERE key=?').get(KEY).value;
  const changed = ` ${previous}`;
  db.prepare('UPDATE meta SET value=? WHERE key=?').run(changed, KEY);
  saves.setLocked(false);

  advance(1_000);
  advance(HOUR - 1_000);
  assert.deepEqual(saves.attempts, [0]);
  assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get(KEY).value, changed);

  report.ready();
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport,
    { state: 'connected', since: new Date(START + HOUR).toISOString(), stale: false });
});

test('missing and malformed reports retain the old process status', t => {
  const { db } = fixture(t);
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME), RUNTIME);
  const since = new Date(START).toISOString();
  const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  for (const value of ['{broken', 'null', ...[
    { state: 'unrecognized', since, writer: WRITER },
    { state: 'connected', since: 'yesterday', writer: WRITER },
    { state: 'connected', since, writer: { ...WRITER, pid: '718' } }
  ].map(row => JSON.stringify(row))]) {
    put.run(KEY, value);
    assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME), RUNTIME);
  }
});
