'use strict';

const STORE_READ_TIMEOUT_MS = 15000;

const storeReadTimedOut = (command, timeoutMs) => `${command} database read timed out after ${timeoutMs} ms`;

// outcome[0]: 0 while reading, 1 once the read returned, 2 once the deadline claimed it.
const WATCHDOG = `
const { workerData: { outcome, pid, deadline, line } } = require('node:worker_threads');
setTimeout(() => {
  if (Atomics.compareExchange(outcome, 0, 0, 2) !== 0) return;
  try { require('node:fs').writeSync(2, line); } catch {}
  process.kill(pid, 'SIGKILL');
}, Math.max(0, deadline - Date.now()));
`;

// A read-only open of a path swapped for a FIFO blocks in open(), where this thread runs no timer or signal handler and
// process.exit would wait on it, so a thread of its own ends the process at the deadline.
function withinStoreReadDeadline(command, read, timeoutMs = STORE_READ_TIMEOUT_MS) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`${command} store read names no deadline`);
  const { Worker } = require('node:worker_threads');
  const outcome = new Int32Array(new SharedArrayBuffer(4));
  const watchdog = new Worker(WATCHDOG, { eval: true, workerData: { outcome, pid: process.pid,
    deadline: Date.now() + timeoutMs, line: `discord-surface: ${storeReadTimedOut(command, timeoutMs)}\n` } });
  watchdog.unref();
  try {
    return read();
  } finally {
    // Losing the claim means the kill is already on its way, and nothing may follow the timeout line.
    if (Atomics.compareExchange(outcome, 0, 0, 1) === 0) watchdog.terminate();
    else Atomics.wait(outcome, 0, 2);
  }
}

module.exports = { STORE_READ_TIMEOUT_MS, storeReadTimedOut, withinStoreReadDeadline };
