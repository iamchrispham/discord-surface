'use strict';

// A throw that escapes a timer, microtask or event listener exits the process, so every
// callback that can reach the database runs behind this guard.
const REPORT_INTERVAL_MS = 60_000;
const reports = new WeakMap();
const safeLoggers = new WeakSet();

function safeLogger(logger) {
  if (safeLoggers.has(logger)) return logger;
  const log = line => {
    try { logger(line); } catch {}
  };
  safeLoggers.add(log);
  return log;
}

function defaultLogger(line) {
  process.stderr.write(`discord-surface: ${line}\n`);
}

function errorMessage(error) {
  try { return String(error?.message ?? error); } catch { return 'unreadable error'; }
}

// node:sqlite gives every error the same code, so its SQLite result code is what tells a lock from a missing table.
function errorKind(error) {
  try { return `${error?.code ?? error?.name ?? ''}:${error?.errcode ?? ''}`; } catch { return ''; }
}

// shortcut: a suppressed count prints only with the next failure after the window; add a flush timer if counts must never be lost.
function report(label, error, logger) {
  let labels = reports.get(logger);
  if (!labels) reports.set(logger, labels = new Map());
  const now = Date.now();
  // Keyed by error kind too, so a lock error cannot hide a different failure for a minute.
  const key = `${label}\0${errorKind(error)}`;
  const last = labels.get(key);
  if (last && now - last.at < REPORT_INTERVAL_MS) {
    last.suppressed += 1;
    return;
  }
  labels.set(key, { at: now, suppressed: 0 });
  const suppressed = last?.suppressed ? ` (${last.suppressed} more since the last report)` : '';
  try { logger(`${label} callback failed: ${errorMessage(error)}${suppressed}`); } catch {}
}

function guard(label, callback, logger) {
  const log = typeof logger === 'function' ? logger : defaultLogger;
  return (...args) => {
    try {
      const result = callback(...args);
      // Never hand back a rejecting promise: an EventTarget treats that as uncaught too.
      return typeof result?.then === 'function' ? result.then(undefined, error => report(label, error, log)) : result;
    } catch (error) {
      report(label, error, log);
    }
  };
}

function scheduleTimeout(label, callback, delay, logger) {
  return setTimeout(guard(label, callback, logger), delay);
}

function scheduleInterval(label, callback, delay, logger) {
  return setInterval(guard(label, callback, logger), delay);
}

function scheduleImmediate(label, callback, logger) {
  return setImmediate(guard(label, callback, logger));
}

function scheduleMicrotask(label, callback, logger) {
  queueMicrotask(guard(label, callback, logger));
}

module.exports = { REPORT_INTERVAL_MS, guardListener: guard, safeLogger, scheduleImmediate, scheduleInterval, scheduleMicrotask, scheduleTimeout };
