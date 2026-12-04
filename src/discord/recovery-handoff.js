'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const HANDOFF_INITIAL_DELAY_MS = 1000;
const HANDOFF_MAX_DELAY_MS = 60_000;

// A guarded failure no longer restarts the process, so durable work it leaves stranded is handed here instead of
// waiting for a restart. Queued work runs again until it succeeds, on a delay that doubles to a one minute cap
// while failures keep coming. Each key backs off on its own, so one failing key never holds back another.
// Stopping drops the queue: the work is durable, and the next startup's recovery owns it.
function createRecoveryHandoff({ logger, active = () => true, initialDelayMs = HANDOFF_INITIAL_DELAY_MS,
  maxDelayMs = HANDOFF_MAX_DELAY_MS } = {}) {
  const pending = new Map();
  const backoff = new Map();
  const idleWaiters = [];
  let inFlight = 0;
  let generation = 0;

  function settleIdle() {
    if (pending.size || inFlight) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  function clear() {
    generation += 1;
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    backoff.clear();
    settleIdle();
  }

  function failed(key, task, error, from = generation) {
    try { logger?.(`recovery hand-off for ${String(key)} failed: ${error?.message ?? error}`); } catch {}
    // Work that was running when stop began is the next startup's to recover, even after the Gateway starts again.
    if (from === generation) retry(key, task);
  }

  function run(key) {
    const { task } = pending.get(key);
    pending.delete(key);
    if (!active()) return clear();
    backoff.get(key).lastRunAt = Date.now();
    let result;
    try {
      result = task();
    } catch (error) {
      failed(key, task, error);
      return settleIdle();
    }
    // Async work is not awaited, so one slow task cannot hold the rest of the queue.
    if (typeof result?.then !== 'function') return settleIdle();
    const from = generation;
    inFlight += 1;
    Promise.resolve(result).then(undefined, error => failed(key, task, error, from)).finally(() => {
      inFlight -= 1;
      settleIdle();
    });
  }

  function retry(key, task) {
    if (!active() || pending.has(key)) return;
    const now = Date.now();
    // A key's delay starts over only after a quiet minute, so work that fails again in a later callback still backs off.
    for (const [quietKey, quiet] of backoff) {
      if (now - quiet.lastRunAt > maxDelayMs && !pending.has(quietKey)) backoff.delete(quietKey);
    }
    const state = backoff.get(key) ?? { delay: 0, lastRunAt: -Infinity };
    state.delay = Math.min(Math.max(state.delay * 2, initialDelayMs), maxDelayMs);
    backoff.set(key, state);
    const timer = scheduleTimeout('recovery hand-off', () => run(key), state.delay, logger);
    timer.unref?.();
    pending.set(key, { task, timer });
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

  return { attempt, clear, idle, keys: () => [...backoff.keys()], retry };
}

module.exports = { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS, createRecoveryHandoff };
