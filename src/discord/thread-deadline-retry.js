'use strict';

const { guardListener, scheduleTimeout } = require('../scheduled-callback');
const { printedCommand } = require('../cli/printed-command');
const { MESSAGE_STATES } = require('../state');
const { THREAD_STATES } = require('../state/thread-enrollment');
const { RECOVERY_DEADLINE_MARKER_PREFIX, isInterruptedRetryBoundary, isRetryableFetchBoundary } = require('./recovery-fetch');
const { recoverThread } = require('./thread-enrollment');
const { retryPendingThread } = require('./pending-thread-retry');
const { REFUSAL_MINUTE_MS, REFUSAL_RETURN_DEADLINE_LIMIT, refusalDelay } =
  require('../../dist/state/thread-enrollment/refusals');

// The longest delay setTimeout holds; a longer one fires at once.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isThreadDeadline(enrollment) {
  return enrollment?.active && enrollment.state === THREAD_STATES.UNAVAILABLE &&
    enrollment.detail?.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX);
}

function isRetryableThreadDelivery(enrollment) {
  return enrollment?.active && isRetryableFetchBoundary(enrollment.state, enrollment.detail);
}

function threadRecoveryCommand(threadId) {
  return printedCommand(`recover --intake-channel-id ${threadId}`);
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
        retriesExhausted: true, recoverCommand: threadRecoveryCommand(threadId)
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
      settle(id, entry, startedAt, _epoch, rateLimit) {
        entry.attempts += 1;
        entry.due = startedAt + refusalDelay(entry.attempts);
        entry.rateLimitWait = Boolean(rateLimit) && entry.attempts < REFUSAL_RETURN_DEADLINE_LIMIT;
        let reason = entry.delivery ? 'retryable delivery failure' : 'recovery deadline';
        if (rateLimit) {
          reason = 'rate limit';
          entry.due = Math.max(entry.due, Date.now() + Math.min(rateLimit.retryAfterMs ?? 0, MAX_TIMER_DELAY_MS));
        }
        const count = `${entry.attempts}/${REFUSAL_RETURN_DEADLINE_LIMIT}`;
        const next = entry.attempts === REFUSAL_RETURN_DEADLINE_LIMIT
          ? `Automatic retries ended. Run ${threadRecoveryCommand(id)}`
          : `Next try at ${new Date(entry.due).toISOString()}.`;
        log(`Thread ${id} ${reason} (${count}). ${next}`);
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

  function retryBoundary(enrollment, delivery) {
    return isThreadDeadline(enrollment) || (delivery && isRetryableThreadDelivery(enrollment));
  }

  function ownsThread(entry, enrollment) {
    return enrollment?.active && enrollment.parentChannelId === entry.binding.channelId &&
      gateway.isCurrentBinding(entry.binding) && !state.holdsRefusedThread(enrollment, entry.binding);
  }

  function owesDelivery(entry, enrollment) {
    return entry.deliveryPending && enrollment.state === THREAD_STATES.READY;
  }

  function expediteDelivery(entry) {
    if (entry.running || !entry.deliveryPending || !entry.deliveryWork?.ended) return false;
    entry.due = Math.min(entry.due, Date.now());
    return true;
  }

  function watchDelivery(id, entry, deadline, signal) {
    const finished = Promise.withResolvers();
    const work = { ended: false, finished: finished.promise };
    entry.deliveryWork = work;
    return guardListener('thread retry delivery completion', () => {
      finished.resolve();
      if (entries.get(id) !== entry || entry.deliveryWork !== work) return;
      if (!signal.aborted && Date.now() < deadline) {
        entry.deliveryWork = null;
        return;
      }
      work.ended = true;
      if (expediteDelivery(entry)) {
        arm();
        publish();
      }
    }, log);
  }

  function ownsDelivery(id, enrollment) {
    const entry = entries.get(id);
    if (!entry) return false;
    const current = enrollment ?? state.getThreadEnrollment(id);
    return ownsThread(entry, current) && (owesDelivery(entry, current) ||
      (current.state === THREAD_STATES.READY && entry.running && !entry.running.signal.aborted) ||
      // A wait a repeated 429 named holds the thread on either route.
      ((entry.delivery || entry.rateLimitWait) && (retryBoundary(current, true) || isInterruptedRetryBoundary(current))));
  }

  function observe(enrollment, previous, delivery = false) {
    if (!enrollment || gateway.stopping || (!gateway.starting && !gateway.started)) return;
    const id = enrollment.threadId;
    const entry = entries.get(id);
    const boundary = retryBoundary(enrollment, delivery || entry?.delivery);
    const binding = boundary && state.getBinding(enrollment.parentChannelId);
    if (binding?.active && !state.holdsRefusedThread(enrollment, binding)) {
      if (entry && ownsThread(entry, enrollment) && (delivery || entry.delivery || previous?.state !== THREAD_STATES.READY)) {
        entry.delivery ||= delivery;
        return;
      }
      finishTry(id, entry, tryEnd.closed);
      entries.set(id, { binding, delivery, attempts: 0, due: Date.now() + REFUSAL_MINUTE_MS });
    } else if (entry) {
      // The running try still owes delivery or a hand-off after its boundary write.
      if (ownsThread(entry, enrollment) &&
          (owesDelivery(entry, enrollment) || isInterruptedRetryBoundary(enrollment) ||
            (entry.running && !entry.running.signal.aborted))) return;
      finishTry(id, entry, tryEnd.closed);
    } else return;
    arm();
    publish();
  }

  function observeDeliveryFailure(enrollment) {
    if (isRetryableThreadDelivery(enrollment)) observe(enrollment, null, true);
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
    if (!ownsThread(entry, enrollment)) return finishTry(id, entry, tryEnd.closed);
    const deliveryPending = owesDelivery(entry, enrollment);
    if (!deliveryPending && !retryBoundary(enrollment, entry.delivery) && !isInterruptedRetryBoundary(enrollment)) {
      return finishTry(id, entry, tryEnd.closed);
    }
    const completionWake = deliveryPending && entry.deliveryWork?.ended;
    const generalRecovery = gateway.recoveryPromise || gateway.recoveryFollowupPromise ||
      gateway.liveCheckpointPromise || gateway.reconnectPromise;
    if ((!completionWake && generalRecovery) || !state.getMessageRoute(enrollment.parentChannelId)?.ready) {
      return finishTry(id, entry, tryEnd.defer);
    }

    const controller = new AbortController();
    entry.running = controller;
    publish();
    const attempt = { channel: null, deadlineReached: false, delivery: entry.delivery, deliveryFailed: false, rateLimit: null };
    const epoch = gateway.lifecycleEpoch;
    const stillRunning = () => entries.get(id) === entry && !controller.signal.aborted &&
      online() && gateway.isCurrentLifecycle(epoch);
    const finish = (outcome, error) => finishTry(id, entry, outcome, startedAt, epoch, error);
    try {
      if (!deliveryPending) {
        await recoverThread(gateway, enrollment, controller.signal, epoch,
          wait, false, startedAt + gateway.recoveryTimeoutMs, false, undefined, attempt);
      }
      if (!stillRunning()) return finish(tryEnd.defer);
      const repeatedRateLimit = Boolean(attempt.rateLimit && entry.rateLimited);
      entry.rateLimited = Boolean(attempt.rateLimit);
      let current = state.getThreadEnrollment(id);
      if (!ownsThread(entry, current)) return finish(tryEnd.closed);
      if (current.state === THREAD_STATES.READY) {
        let deliveryTimedOut = false;
        let remaining;
        try {
          const qualifiedThread = { threadId: id, channel: attempt.channel, binding: entry.binding,
            watchDelivery: deadline => watchDelivery(id, entry, deadline, controller.signal),
            continueDelivery: deliveryPending, previousDelivery: deliveryPending ? entry.deliveryWork?.finished : undefined,
            retainNativeObservation: true, onDeliveryDeadline: () => { deliveryTimedOut = true; } };
          remaining = await gateway._reconcilePending(new Date().toISOString(), controller.signal, true, [id], null, undefined, qualifiedThread);
        } catch (error) {
          if (!stillRunning()) return finish(tryEnd.defer);
          if (ownsDelivery(id) && isRetryableThreadDelivery(state.getThreadEnrollment(id))) return finish(tryEnd.deadline);
          return finish(gateway.isCurrentBinding(entry.binding) ? tryEnd.handOff : tryEnd.closed, error);
        }
        if (!stillRunning()) return finish(tryEnd.defer);
        current = state.getThreadEnrollment(id);
        if (!ownsThread(entry, current)) return finish(tryEnd.closed);
        if (current.state === THREAD_STATES.READY) {
          entry.deliveryPending = deliveryTimedOut && remaining.some(message => message.state !== MESSAGE_STATES.SUBMITTED);
          return finish(entry.deliveryPending ? tryEnd.defer : tryEnd.closed);
        }
        entry.deliveryPending = false;
        if (entry.delivery && isRetryableThreadDelivery(current)) return finish(tryEnd.deadline);
      }
      if (entry.delivery && retryBoundary(current, true)) return finish(attempt.deliveryFailed ? tryEnd.deadline : tryEnd.defer);
      if (isThreadDeadline(current)) return finish(attempt.deadlineReached ? tryEnd.deadline : tryEnd.defer);
      // A first rate limit keeps its unspent try; a repeated one spends a try.
      if (isInterruptedRetryBoundary(current)) return finish(repeatedRateLimit ? tryEnd.deadline : tryEnd.defer, attempt.rateLimit);
      const fetchState = current.state === THREAD_STATES.PENDING ? THREAD_STATES.UNAVAILABLE : current.state;
      if (isRetryableFetchBoundary(fetchState, current.detail)) {
        return finish(tryEnd.handOff, new Error(current.detail));
      }
      // Explicit recovery cleared the pending detail and owns the next read through the wake.
      return finish(current.state === THREAD_STATES.PENDING && current.detail ? tryEnd.pending : tryEnd.closed);
    } catch (error) {
      finish(tryEnd.defer);
      throw error;
    } finally {
      controller.abort();
      entry.running = null;
      expediteDelivery(entry);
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
      for (const [id, entry] of entries) {
        if ((entry.delivery || entry.deliveryPending) && gateway.started && !gateway.stopping) entry.running?.abort();
        else finishTry(id, entry, tryEnd.closed);
      }
      publish();
    }
    arm();
  }

  return { observe, observeDeliveryFailure, foreground, transportChanged, ownsDelivery,
    owns: enrollment => (entries.has(enrollment.threadId) && isThreadDeadline(enrollment)) ||
      ownsDelivery(enrollment.threadId, enrollment) };
}

module.exports = { createThreadDeadlineRetry, isThreadDeadline, isRetryableThreadDelivery, threadRecoveryCommand };
