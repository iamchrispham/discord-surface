'use strict';

const REPORT_KEY = 'gateway.connection-report';
const CONNECTION = Object.freeze({ CONNECTED: 'connected', DISCONNECTED: 'disconnected' });

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function writeConnectionReport(db, report, writer) {
  const value = JSON.stringify({ ...report, writer });
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(REPORT_KEY, value);
  return value;
}

function isSameWriter(left, right) {
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

function saveConnectionReport(report, writer, condition) {
  if (condition === undefined) return writeConnectionReport(this.db, report, writer);
  return this.transaction(() => {
    const current = readConnectionReportValue.call(this);
    if (current !== condition.expectedValue && parseConnectionReport(current)) return undefined;
    return writeConnectionReport(this.db, report, writer);
  });
}

function removeConnectionReport(value) {
  this.db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(REPORT_KEY, value);
}

function readConnectionReportRow(db) {
  return db.prepare('SELECT value FROM meta WHERE key=?').get(REPORT_KEY);
}

function readConnectionReportValue() {
  return readConnectionReportRow(this.db)?.value ?? null;
}

function parseConnectionReport(value) {
  if (value === null) return undefined;
  let report;
  try { report = JSON.parse(value); } catch { return undefined; }
  const { state, since, writer } = report || {};
  if (!Object.values(CONNECTION).includes(state) || !isTimestamp(since) ||
      !Number.isSafeInteger(writer?.pid) || writer.pid <= 0 || !isTimestamp(writer.startedAt)) return undefined;
  return { state, since, writer };
}

function gatewayStatusWithConnectionReport(runtime) {
  const report = parseConnectionReport(readConnectionReportValue.call(this));
  if (!report) return runtime;
  const { state, since, writer } = report;
  const stale = runtime.state !== 'running' || !isSameWriter(runtime, writer);
  return { ...runtime, lastConnectionReport: { state, since, stale } };
}

module.exports = { CONNECTION, readConnectionReportValue, saveConnectionReport, removeConnectionReport, gatewayStatusWithConnectionReport };
