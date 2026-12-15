'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createConnectionReport, gatewayStatusWithConnectionReport } = require('../src/discord/connection-report');

const HOUR = 3_600_000;
const START = Date.parse('2026-12-14T20:00:00Z');
const KEY = 'gateway.connection-report';
const WRITER = { pid: 718, startedAt: '2026-12-14T19:00:00.000Z' };
const RUNTIME = { state: 'running', ...WRITER, connection: 'unverified-live' };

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
  const report = createConnectionReport(db, WRITER, line => lines.push(line));
  t.after(() => { if (db.isOpen) db.close(); });
  return { db, report, lines, advance };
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

test('closed and busy writes log once per failed event and later events can still be saved', t => {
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

test('a stop removes only the report it last saved, and mismatched identities are stale', t => {
  const { db, report, advance } = fixture(t);
  report.disconnect();
  const otherWriter = { ...WRITER, startedAt: '2026-12-14T19:20:00.000Z' };
  const other = createConnectionReport(db, otherWriter, () => {});
  other.ready();
  report.clear();
  advance(HOUR);
  const expected = { state: 'connected', since: '2026-12-14T20:00:00.000Z', stale: true };
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME).lastConnectionReport, expected);
  assert.deepEqual(gatewayStatusWithConnectionReport(db, { ...RUNTIME, ...otherWriter }).lastConnectionReport,
    { ...expected, stale: false });
  other.clear();
  assert.deepEqual(gatewayStatusWithConnectionReport(db, RUNTIME), RUNTIME);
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
