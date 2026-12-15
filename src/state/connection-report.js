'use strict';

const REPORT_KEY = 'gateway.connection-report';
const CONNECTION = Object.freeze({ CONNECTED: 'connected', DISCONNECTED: 'disconnected' });

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function saveConnectionReport(report, writer) {
  const value = JSON.stringify({ ...report, writer });
  this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(REPORT_KEY, value);
  return value;
}

function removeConnectionReport(value) {
  this.db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(REPORT_KEY, value);
}

function gatewayStatusWithConnectionReport(runtime) {
  const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(REPORT_KEY);
  if (!row) return runtime;
  let report;
  try { report = JSON.parse(row.value); } catch { return runtime; }
  const { state, since, writer } = report || {};
  if (!Object.values(CONNECTION).includes(state) || !isTimestamp(since) ||
      !Number.isSafeInteger(writer?.pid) || writer.pid <= 0 || !isTimestamp(writer.startedAt)) return runtime;
  const stale = runtime.state !== 'running' || runtime.pid !== writer.pid || runtime.startedAt !== writer.startedAt;
  return { ...runtime, lastConnectionReport: { state, since, stale } };
}

module.exports = { CONNECTION, saveConnectionReport, removeConnectionReport, gatewayStatusWithConnectionReport };
