'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const REPORT_KEY = 'gateway.connection-report';
const HOUR_MS = 60 * 60 * 1000;
const CONNECTION = Object.freeze({ CONNECTED: 'connected', DISCONNECTED: 'disconnected' });

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function createConnectionReport(db, writer, logger) {
  let report;
  let lastSaved;
  let repeat;

  function attemptWrite(write) {
    try { write(); }
    catch (error) {
      const { caughtError } = require('./recovery-fetch');
      logger(`Discord Gateway connection report write failed: ${caughtError(error).message}`);
    }
  }

  function save() {
    if (!writer) return;
    attemptWrite(() => {
      const value = JSON.stringify({ ...report, writer });
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(REPORT_KEY, value);
      lastSaved = value;
    });
  }

  function cancelRepeat() {
    clearTimeout(repeat);
    repeat = undefined;
  }

  function scheduleRepeat(disconnectedAt) {
    repeat = scheduleTimeout('Discord Gateway disconnected report', () => {
      const hours = Math.floor((performance.now() - disconnectedAt) / HOUR_MS);
      logger(`${new Date().toISOString()} Discord Gateway still disconnected for ${hours}h (since ${report.since})`);
      save();
      scheduleRepeat(disconnectedAt);
    }, HOUR_MS, logger);
    repeat.unref();
  }

  function transition(state, detail) {
    if (report?.state === state) return;
    const observedAt = performance.now();
    cancelRepeat();
    report = { state, since: new Date().toISOString() };
    logger(`${report.since} Discord Gateway ${detail}`);
    save();
    if (state === CONNECTION.DISCONNECTED) scheduleRepeat(observedAt);
  }

  return {
    ready() { transition(CONNECTION.CONNECTED, 'ready'); },
    disconnect() { transition(CONNECTION.DISCONNECTED, 'disconnected'); },
    clear() {
      cancelRepeat();
      report = undefined;
      if (lastSaved === undefined) return;
      attemptWrite(() => {
        db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(REPORT_KEY, lastSaved);
        lastSaved = undefined;
      });
    }
  };
}

function gatewayStatusWithConnectionReport(db, runtime) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(REPORT_KEY);
  if (!row) return runtime;
  let report;
  try { report = JSON.parse(row.value); } catch { return runtime; }
  const { state, since, writer } = report || {};
  if (!Object.values(CONNECTION).includes(state) || !isTimestamp(since) ||
      !Number.isSafeInteger(writer?.pid) || writer.pid <= 0 || !isTimestamp(writer.startedAt)) return runtime;
  const stale = runtime.state !== 'running' || runtime.pid !== writer.pid || runtime.startedAt !== writer.startedAt;
  return { ...runtime, lastConnectionReport: { state, since, stale } };
}

module.exports = { createConnectionReport, gatewayStatusWithConnectionReport };
