'use strict';

const { guardListener, scheduleTimeout } = require('../scheduled-callback');
const { THREAD_STATES } = require('../state/thread-enrollment');
const { RECOVERY_DEADLINE_MARKER_PREFIX, isInterruptedRetryBoundary, isRetryableFetchBoundary } = require('./recovery-fetch');
const { recoverThread } = require('./thread-enrollment');
const { retryPendingThread } = require('./pending-thread-retry');
const { REFUSAL_MINUTE_MS, REFUSAL_RETURN_DEADLINE_LIMIT, refusalDelay } =
  require('../../dist/state/thread-enrollment/refusals');

function isThreadDeadline(enrollment) {
  return enrollment?.active && enrollment.state === THREAD_STATES.UNAVAILABLE &&
    enrollment.detail?.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX);
}

function createThreadDeadlineRetry(gateway, wait, report) {
  const { state } = gateway;
  const entries = new Map();
  const online = () => gateway.started && gateway.transportReady && !gateway.stopping;
  const log = line => gateway.logger(line);
  let timer;

  function publish() {
    report?.([...entries].map(([threadId, entry]) => ({
      threadId, parentChannelId: entry.binding.channelId, generation: entry.binding.generation,
      attempts: entry.attempts, nextTryAt: entry.running || entry.attempts === REFUSAL_RETURN_DEADLINE_LIMIT
        ? null : new Date(entry.due).toISOString(),
      ...(entry.attempts === REFUSAL_RETURN_DEADLINE_LIMIT ? {
        retriesExhausted: true, recoverCommand: `recover --intake-channel-id ${threadId}`
      } : {})
    })));
  }

  function arm() {
    clearTimeout(timer);
    timer = undefined;
    if (!online()) return;
    let due = Infinity;
    for (const entry of entries.values()) {
      if (!entry.running && entry.attempts < REFUSAL_RETURN_DEADLINE_LIMIT) due = Math.min(due, entry.due);
    }
    if (!Number.isFinite(due)) return;
    timer = scheduleTimeout('thread deadline retry', drain, Math.max(0, due - Date.now()), log);
    timer.unref();
  }

  const tryEnd = {
    defer: { keep: true },
    deadline: {
      keep: true,
      settle(id, entry, startedAt) {
        entry.attempts += 1;
        entry.due = startedAt + refusalDelay(entry.attempts);
        const count = `${entry.attempts}/${REFUSAL_RETURN_DEADLINE_LIMIT}`;
        const next = entry.attempts === REFUSAL_RETURN_DEADLINE_LIMIT
          ? `Automatic retries ended. Run recover --intake-channel-id ${id}.`
          : `Next try at ${new Date(entry.due).toISOString()}.`;
        log(`Thread ${id} recovery deadline (${count}). ${next}`);
      }
    },
    handOff: {
      settle(id, _entry, _startedAt, epoch, error) {
        gateway.handOffFailedRecovery('thread recovery', epoch, [id], undefined, error);
      }
    },
    pending: { settle: id => retryPendingThread(gateway, id) },
    closed: {}
  };

  function finishTry(id, entry, outcome, startedAt, epoch, error) {
    if (!entry || entries.get(id) !== entry) return;
    outcome.settle?.(id, entry, startedAt, epoch, error);
    if (outcome.keep) return;
    entries.delete(id);
    entry.running?.abort();
  }

  function eligible(enrollment, binding) {
    return isThreadDeadline(enrollment) && binding?.active && !state.holdsRefusedThread(enrollment, binding);
  }

  function ownsThread(entry, enrollment) {
    return enrollment?.active && enrollment.parentChannelId === entry.binding.channelId &&
      gateway.isCurrentBinding(entry.binding) && !state.holdsRefusedThread(enrollment, entry.binding);
  }

  function observe(enrollment, previous) {
    if (!enrollment || gateway.stopping || (!gateway.starting && !gateway.started)) return;
    const id = enrollment.threadId;
    const entry = entries.get(id);
    const binding = isThreadDeadline(enrollment) && state.getBinding(enrollment.parentChannelId);
    if (eligible(enrollment, binding)) {
      if (entry && ownsThread(entry, enrollment) && previous?.state !== THREAD_STATES.READY) return;
      finishTry(id, entry, tryEnd.closed);
      entries.set(id, { binding, attempts: 0, due: Date.now() + REFUSAL_MINUTE_MS });
    } else if (entry) {
      // The running try still owes delivery or a hand-off after its boundary write.
      if (ownsThread(entry, enrollment) &&
          (isInterruptedRetryBoundary(enrollment) || (entry.running && !entry.running.signal.aborted))) {
        if (entry.delivery) entry.delivery.boundary = enrollment;
        return;
      }
      finishTry(id, entry, tryEnd.closed);
    } else return;
    arm();
    publish();
  }

  function foreground(enrollment, signal) {
    const entry = entries.get(enrollment.threadId);
    if (!entry || entry.running?.signal === signal) return;
    if (!ownsThread(entry, enrollment) || (enrollment.state === THREAD_STATES.PENDING && !isInterruptedRetryBoundary(enrollment))) {
      finishTry(enrollment.threadId, entry, tryEnd.closed);
      arm();
      publish();
    } else entry.running?.abort();
  }

  const run = guardListener('thread deadline retry work', async (id, entry, startedAt) => {
    const enrollment = state.getThreadEnrollment(id);
    if (!ownsThread(entry, enrollment) || (!isThreadDeadline(enrollment) && !isInterruptedRetryBoundary(enrollment))) {
      return finishTry(id, entry, tryEnd.closed);
    }
    if (gateway.recoveryPromise || gateway.recoveryFollowupPromise || gateway.liveCheckpointPromise ||
        gateway.reconnectPromise || !state.getMessageRoute(enrollment.parentChannelId)?.ready) {
      return finishTry(id, entry, tryEnd.defer);
    }

    const controller = new AbortController();
    entry.running = controller;
    publish();
    const attempt = { channel: null, deadlineReached: false };
    const epoch = gateway.lifecycleEpoch;
    const stillRunning = () => entries.get(id) === entry && !controller.signal.aborted &&
      online() && gateway.isCurrentLifecycle(epoch);
    const finish = (outcome, error) => finishTry(id, entry, outcome, startedAt, epoch, error);
    let recovered = false;
    try {
      recovered = await recoverThread(gateway, enrollment, controller.signal, epoch,
        wait, false, startedAt + gateway.recoveryTimeoutMs, false, undefined, attempt);
      if (!stillRunning()) return finish(tryEnd.defer);
      const current = state.getThreadEnrollment(id);
      if (!ownsThread(entry, current)) return finish(tryEnd.closed);
      if (current.state === THREAD_STATES.READY) {
        const delivery = entry.delivery = { boundary: null };
        await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [id],
          qualifiedThread: { channel: attempt.channel, binding: entry.binding } });
        if (!stillRunning()) return finish(tryEnd.defer);
        const boundary = delivery.boundary;
        if (isInterruptedRetryBoundary(boundary)) return finish(tryEnd.defer);
        if (boundary?.state !== THREAD_STATES.PENDING || !boundary.detail) return finish(tryEnd.closed);
        if (isRetryableFetchBoundary(THREAD_STATES.UNAVAILABLE, boundary.detail)) {
          return finish(tryEnd.handOff, new Error(boundary.detail));
        }
        return finish(tryEnd.pending);
      }
      if (isThreadDeadline(current)) return finish(attempt.deadlineReached ? tryEnd.deadline : tryEnd.defer);
      if (isInterruptedRetryBoundary(current)) return finish(tryEnd.defer);
      const fetchState = current.state === THREAD_STATES.PENDING ? THREAD_STATES.UNAVAILABLE : current.state;
      if (isRetryableFetchBoundary(fetchState, current.detail)) {
        return finish(tryEnd.handOff, new Error(current.detail));
      }
      // Explicit recovery cleared the pending detail and owns the next read through the wake.
      return finish(current.state === THREAD_STATES.PENDING && current.detail ? tryEnd.pending : tryEnd.closed);
    } catch (error) {
      if ((recovered || entry.delivery) && stillRunning()) {
        return finish(gateway.isCurrentBinding(entry.binding) ? tryEnd.handOff : tryEnd.closed, error);
      }
      finish(tryEnd.defer);
      throw error;
    } finally {
      controller.abort();
      entry.running = null;
      entry.delivery = null;
    }
  }, log);

  function drain() {
    const startedAt = Date.now();
    for (const [id, entry] of entries) {
      if (!online() || entry.running || entry.due > startedAt || entry.attempts >= REFUSAL_RETURN_DEADLINE_LIMIT) continue;
      entry.due = startedAt + refusalDelay(entry.attempts);
      const task = run(id, entry, startedAt).finally(() => {
        gateway.inFlight.delete(task);
        arm();
        publish();
      });
      gateway.inFlight.add(task);
    }
    arm();
  }

  function transportChanged() {
    if (!online() && (gateway.started || !gateway.starting || gateway.stopping)) {
      for (const [id, entry] of entries) finishTry(id, entry, tryEnd.closed);
      publish();
    }
    arm();
  }

  return { observe, foreground, transportChanged, owns: enrollment => entries.has(enrollment.threadId) && isThreadDeadline(enrollment) };
}

module.exports = { createThreadDeadlineRetry, isThreadDeadline };
