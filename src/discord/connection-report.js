'use strict';

const { guardListener, scheduleTimeout } = require('../scheduled-callback');
const { CONNECTION } = require('../state/connection-report');

const HOUR_MS = 60 * 60 * 1000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

function createConnectionReport(store, writer, logger) {
  let report;
  let baseline;
  let lastSaved;
  let repeat;
  let retry;
  let retryDelay = INITIAL_RETRY_MS;
  let saveFailureLogged = false;

  function attemptWrite(write, logFailure = true) {
    try {
      write();
      return true;
    }
    catch (error) {
      if (logFailure) {
        guardListener('Discord Gateway connection report write diagnostic', () => {
          const { caughtError } = require('./recovery-fetch');
          logger(`Discord Gateway connection report write failed: ${caughtError(error).message}`);
        }, logger)();
      }
      return false;
    }
  }

  function cancelRetry() {
    clearTimeout(retry);
    retry = undefined;
    retryDelay = INITIAL_RETRY_MS;
  }

  function scheduleRetry() {
    if (retry) return;
    retry = scheduleTimeout('Discord Gateway connection report retry', () => {
      retry = undefined;
      save(true);
    }, retryDelay, logger);
    retry.unref();
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
  }

  function captureBaseline() {
    if (baseline === undefined) baseline = store.readConnectionReportValue();
  }

  function save(delayed = false) {
    if (!writer) return;
    const saved = attemptWrite(() => {
      captureBaseline();
      const value = store.saveConnectionReport(report, writer, delayed ? { expectedValue: baseline } : undefined);
      if (value !== undefined) baseline = lastSaved = value;
    }, !saveFailureLogged);
    if (saved) {
      cancelRetry();
    } else {
      saveFailureLogged = true;
      scheduleRetry();
    }
  }

  function cancelRepeat() {
    clearTimeout(repeat);
    repeat = undefined;
  }

  function scheduleRepeat(disconnectedAt) {
    repeat = scheduleTimeout('Discord Gateway disconnected report', () => {
      guardListener('Discord Gateway disconnected report log', () => {
        const hours = Math.floor((performance.now() - disconnectedAt) / HOUR_MS);
        logger(`${new Date().toISOString()} Discord Gateway still disconnected for ${hours}h (since ${report.since})`);
      }, logger)();
      guardListener('Discord Gateway disconnected report save', () => save(true), logger)();
      scheduleRepeat(disconnectedAt);
    }, HOUR_MS, logger);
    repeat.unref();
  }

  function transition(state, detail) {
    if (report?.state === state) return;
    const observedAt = performance.now();
    cancelRepeat();
    cancelRetry();
    saveFailureLogged = false;
    report = { state, since: new Date().toISOString() };
    guardListener('Discord Gateway connection transition log', () => logger(`${report.since} Discord Gateway ${detail}`), logger)();
    save();
    if (state === CONNECTION.DISCONNECTED) scheduleRepeat(observedAt);
  }

  return {
    start() {
      if (!writer) return;
      try { captureBaseline(); } catch { /* The first save can retry the read. */ }
    },
    ready() { transition(CONNECTION.CONNECTED, 'ready'); },
    disconnect() { transition(CONNECTION.DISCONNECTED, 'disconnected'); },
    clear() {
      cancelRepeat();
      cancelRetry();
      report = undefined;
      baseline = undefined;
      if (lastSaved === undefined) return;
      attemptWrite(() => {
        store.removeConnectionReport(lastSaved);
        lastSaved = undefined;
      });
    }
  };
}

module.exports = { createConnectionReport };
