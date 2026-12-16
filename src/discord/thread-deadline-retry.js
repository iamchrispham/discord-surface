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

  function remove(id) {
    entries.get(id)?.running?.abort();
    entries.delete(id);
  }

  function eligible(enrollment, binding) {
    return isThreadDeadline(enrollment) && binding?.active && !state.holdsRefusedThread(enrollment, binding);
  }

  function observe(enrollment) {
    if (!enrollment || gateway.stopping || (!gateway.starting && !gateway.started)) return;
    const id = enrollment.threadId;
    const entry = entries.get(id);
    const binding = isThreadDeadline(enrollment) && state.getBinding(enrollment.parentChannelId);
    if (eligible(enrollment, binding)) {
      if (entry && gateway.isCurrentBinding(entry.binding)) return;
      remove(id);
      entries.set(id, { binding, attempts: 0, due: Date.now() + REFUSAL_MINUTE_MS });
    } else if (entry && !(enrollment.active && isInterruptedRetryBoundary(enrollment))) {
      if (enrollment.state === THREAD_STATES.READY && entry.running && !entry.running.signal.aborted) return;
      remove(id);
    } else return;
    arm();
    publish();
  }

  function foreground(enrollment, signal) {
    const entry = entries.get(enrollment.threadId);
    if (!entry || entry.running?.signal === signal) return;
    if (enrollment.state === THREAD_STATES.PENDING && !isInterruptedRetryBoundary(enrollment)) {
      remove(enrollment.threadId);
      arm();
      publish();
    } else entry.running?.abort();
  }

  const run = guardListener('thread deadline retry work', async (id, entry, startedAt) => {
    const enrollment = state.getThreadEnrollment(id);
    if (!gateway.isCurrentBinding(entry.binding) || enrollment?.parentChannelId !== entry.binding.channelId) {
      remove(id);
      return;
    }
    const interrupted = enrollment?.active && isInterruptedRetryBoundary(enrollment) &&
      !state.holdsRefusedThread(enrollment, entry.binding);
    if (!eligible(enrollment, entry.binding) && !interrupted) {
      remove(id);
      return;
    }
    if (gateway.recoveryPromise || gateway.recoveryFollowupPromise || gateway.liveCheckpointPromise ||
        gateway.reconnectPromise || !state.getMessageRoute(enrollment.parentChannelId)?.ready) return;

    const controller = new AbortController();
    entry.running = controller;
    publish();
    const attempt = { channel: null, deadlineReached: false };
    const epoch = gateway.lifecycleEpoch;
    try {
      const ready = await recoverThread(gateway, enrollment, controller.signal, epoch,
        wait, false, startedAt + gateway.recoveryTimeoutMs, false, undefined, attempt);
      if (controller.signal.aborted || entries.get(id) !== entry || !online()) return;
      if (!gateway.isCurrentBinding(entry.binding)) {
        entries.delete(id);
        return;
      }
      if (ready) {
        entries.delete(id);
        await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [id],
          qualifiedThread: { channel: attempt.channel, binding: entry.binding } });
        return;
      }
      const current = state.getThreadEnrollment(id);
      if (!attempt.deadlineReached || !eligible(current, entry.binding)) {
        entries.delete(id);
        if (!isThreadDeadline(current) && isRetryableFetchBoundary(current?.state, current?.detail)) {
          gateway.handOffFailedRecovery('thread recovery', epoch, [id], undefined, new Error(current.detail));
        } else retryPendingThread(gateway, id);
        return;
      }
      entry.attempts += 1;
      entry.due = startedAt + refusalDelay(entry.attempts);
      const count = `${entry.attempts}/${REFUSAL_RETURN_DEADLINE_LIMIT}`;
      const next = entry.attempts === REFUSAL_RETURN_DEADLINE_LIMIT
        ? `Automatic retries ended. Run recover --intake-channel-id ${id}.`
        : `Next try at ${new Date(entry.due).toISOString()}.`;
      log(`Thread ${id} recovery deadline (${count}). ${next}`);
    } finally {
      controller.abort();
      entry.running = null;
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
      for (const id of entries.keys()) remove(id);
      publish();
    }
    arm();
  }

  return { observe, foreground, transportChanged, owns: enrollment => entries.has(enrollment.threadId) && isThreadDeadline(enrollment) };
}

module.exports = { createThreadDeadlineRetry, isThreadDeadline };
