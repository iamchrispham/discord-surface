'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { scheduleTimeout } = require('../scheduled-callback');

const HANDOFF_INITIAL_DELAY_MS = 1000;
const HANDOFF_MAX_DELAY_MS = 60_000;
// Retries have no limit, so a repeated failure is logged once an hour, plus at most one change of its text an hour.
const HANDOFF_FAILURE_LOG_INTERVAL_MS = 60 * 60_000;
// A rerun returns or resolves to this when it tried no work because a later recovery owns it. It is an empty list, so a
// reconciliation pass can return it in place of its result.
const HANDOFF_NOT_RUN = Object.freeze([]);

function describeDuration(ms) {
  if (ms >= 3_600_000) return plural(Math.floor(ms / 3_600_000), 'hour');
  if (ms >= 60_000) return plural(Math.floor(ms / 60_000), 'minute');
  return plural(Math.floor(ms / 1000), 'second');
}

function plural(count, unit) {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

// A caught value need not be an Error: its message getter can throw, and an object with no prototype has no toString.
function failureText(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return 'a value that cannot be printed';
  }
}

// A guarded failure no longer restarts the process, so durable work it leaves stranded is handed here instead of
// waiting for a restart. Queued work runs again until it succeeds, on a delay that doubles to a one minute cap
// while failures keep coming. Each key backs off on its own, so one failing key never holds back another.
// Stopping drops the queue: the work is durable, and the next startup's recovery owns it.
function createRecoveryHandoff({ logger, active = () => true, initialDelayMs = HANDOFF_INITIAL_DELAY_MS,
  maxDelayMs = HANDOFF_MAX_DELAY_MS, failureLogIntervalMs = HANDOFF_FAILURE_LOG_INTERVAL_MS } = {}) {
  const pending = new Map();
  const backoff = new Map();
  // Ends when a run succeeds or tries nothing, or stop clears it, not at the quiet minute, which can pass while a slow
  // failing run is in flight.
  const failing = new Map();
  // The run executing the current work, so a failure it hands back for its own key is told apart from another caller's.
  const runs = new AsyncLocalStorage();
  const idleWaiters = [];
  let inFlight = 0;
  let generation = 0;

  function log(line) {
    try { logger?.(line); } catch {}
  }

  function settleIdle() {
    if (pending.size || inFlight) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  function ended(key, episode, how) {
    log(`recovery hand-off for ${String(key)} ended without recovering after ${describeDuration(Date.now() - episode.since)}, ` +
      `${plural(episode.failedRuns, 'failed run')}: ${how}`);
  }

  function clear() {
    generation += 1;
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    backoff.clear();
    const episodes = [...failing];
    failing.clear();
    for (const [key, episode] of episodes) ended(key, episode, 'stopped');
    settleIdle();
  }

  function cancel(key) {
    const queued = pending.get(key);
    if (queued) clearTimeout(queued.timer);
    pending.delete(key);
    backoff.delete(key);
    const episode = failing.get(key);
    if (episode) {
      failing.delete(key);
      ended(key, episode, 'another recovery owns the work');
    }
    settleIdle();
  }

  // Logs a key's first failure, its first change of text in an interval, and one line an interval while it lasts.
  function noteFailure(key, error, counted = true) {
    const message = failureText(error);
    const now = Date.now();
    const episode = failing.get(key);
    if (!episode) {
      failing.set(key, { since: now, failedRuns: 1, message, loggedAt: now, changedAt: -Infinity });
      return log(`recovery hand-off for ${String(key)} failed: ${message}`);
    }
    if (counted) episode.failedRuns += 1;
    const intervalDue = now - episode.loggedAt >= failureLogIntervalMs;
    const changeDue = message !== episode.message && now - episode.changedAt >= failureLogIntervalMs;
    if (!intervalDue && !changeDue) return;
    if (!intervalDue) episode.changedAt = now;
    episode.message = message;
    episode.loggedAt = now;
    log(`recovery hand-off for ${String(key)} still failing after ${describeDuration(now - episode.since)}, ` +
      `${plural(episode.failedRuns, 'failed run')}: ${message}`);
  }

  function recovered(key, from, result) {
    const episode = failing.get(key);
    // A run that queued its own key again handed its work back, so the key has not recovered.
    if (!episode || from !== generation || pending.has(key)) return;
    failing.delete(key);
    // A run that tried nothing has not recovered either, and the recovery that owns the work logs its own failures.
    if (result === HANDOFF_NOT_RUN) return ended(key, episode, 'another recovery owns the work');
    log(`recovery hand-off for ${String(key)} recovered after ${describeDuration(Date.now() - episode.since)}, ` +
      `${plural(episode.failedRuns, 'failed run')}`);
  }

  function failed(key, task, error, from, own) {
    // Work that was running when stop began is the next startup's to recover, even after the Gateway starts again.
    if (from !== generation) return log(`recovery hand-off for ${String(key)} failed: ${failureText(error)}`);
    // A run whose own work handed its key back with a failure, as a decision recovery it starts does, failed once, so
    // its own text counts only as a change of text.
    if (!pending.get(key)?.failures.has(error)) noteFailure(key, error, !own.handedBack);
    retry(key, task);
  }

  function run(key) {
    const { task } = pending.get(key);
    pending.delete(key);
    if (!active()) return clear();
    backoff.get(key).lastRunAt = Date.now();
    const own = { key, handedBack: false };
    let result;
    try {
      result = runs.run(own, task);
    } catch (error) {
      failed(key, task, error, generation, own);
      return settleIdle();
    }
    if (typeof result?.then !== 'function') {
      recovered(key, generation, result);
      return settleIdle();
    }
    // Async work is not awaited, so one slow task cannot hold the rest of the queue.
    const from = generation;
    inFlight += 1;
    Promise.resolve(result).then(value => recovered(key, from, value), error => failed(key, task, error, from, own)).finally(() => {
      inFlight -= 1;
      settleIdle();
    });
  }

  // A third argument is the failure that sent the work here, logged under the key's line rate. Its presence, not its
  // value, marks a failure, because a caught value can be undefined. One failure handed in by several callers that
  // share the work that threw it is counted once.
  function retry(key, task, ...failure) {
    if (!active()) {
      if (failure.length) log(`recovery hand-off for ${String(key)} failed: ${failureText(failure[0])}`);
      return;
    }
    const queued = pending.get(key);
    if (failure.length) {
      const own = runs.getStore();
      if (own?.key === key) own.handedBack = true;
      if (!queued?.failures.has(failure[0])) noteFailure(key, failure[0]);
    }
    if (queued) {
      if (failure.length) queued.failures.add(failure[0]);
      return;
    }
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
    pending.set(key, { task, timer, failures: new Set(failure) });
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

  const isRetrying = key => pending.has(key) || failing.has(key);
  return { attempt, cancel, clear, idle, isPending: key => pending.has(key), isRetrying, keys: () => [...backoff.keys()], retry };
}

module.exports = { HANDOFF_FAILURE_LOG_INTERVAL_MS, HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS, HANDOFF_NOT_RUN,
  createRecoveryHandoff };
