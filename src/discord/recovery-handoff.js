'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const HANDOFF_INITIAL_DELAY_MS = 1000;
const HANDOFF_MAX_DELAY_MS = 60_000;

// A guarded failure no longer restarts the process, so durable work it leaves stranded is handed here instead of
// waiting for a restart. Queued work runs again until it succeeds, on a delay that doubles to a one minute cap
// while failures keep coming. Stopping drops the queue: the work is durable, and the next startup's recovery owns it.
function createRecoveryHandoff({ logger, active = () => true, initialDelayMs = HANDOFF_INITIAL_DELAY_MS,
  maxDelayMs = HANDOFF_MAX_DELAY_MS } = {}) {
  const pending = new Map();
  const idleWaiters = [];
  let timer = null;
  let inFlight = 0;
  let delay = 0;
  let lastRunAt = -Infinity;

  function settleIdle() {
    if (pending.size || inFlight) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  function clear() {
    clearTimeout(timer);
    timer = null;
    pending.clear();
    settleIdle();
  }

  function arm() {
    if (timer || !pending.size) return settleIdle();
    // The delay starts over only after a quiet minute, so work that fails again in a later callback still backs off.
    delay = Date.now() - lastRunAt > maxDelayMs ? initialDelayMs : Math.min(Math.max(delay, initialDelayMs) * 2, maxDelayMs);
    timer = scheduleTimeout('recovery hand-off', run, delay, logger);
    timer.unref?.();
  }

  function failed(key, task, error) {
    try { logger?.(`recovery hand-off for ${String(key)} failed: ${error?.message ?? error}`); } catch {}
    retry(key, task);
  }

  function run() {
    timer = null;
    const tasks = [...pending];
    pending.clear();
    lastRunAt = Date.now();
    for (const [key, task] of tasks) {
      if (!active()) break;
      let result;
      try {
        result = task();
      } catch (error) {
        failed(key, task, error);
        continue;
      }
      // Async work is not awaited, so one slow task cannot hold the rest of the queue.
      if (typeof result?.then !== 'function') continue;
      inFlight += 1;
      Promise.resolve(result).then(undefined, error => failed(key, task, error)).finally(() => {
        inFlight -= 1;
        settleIdle();
      });
    }
    if (active()) arm();
    else clear();
  }

  function retry(key, task) {
    if (!active()) return;
    if (!pending.has(key)) pending.set(key, task);
    arm();
  }

  // Runs the work now. A throw queues `recovery` and is rethrown, so the caller's guard still reports it.
  function attempt(key, task, recovery = task) {
    try {
      return task();
    } catch (error) {
      retry(key, recovery);
      throw error;
    }
  }

  function idle() {
    if (!pending.size && !inFlight) return Promise.resolve();
    return new Promise(resolve => idleWaiters.push(resolve));
  }

  return { attempt, clear, idle, retry };
}

module.exports = { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS, createRecoveryHandoff };
