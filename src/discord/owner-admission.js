const { MESSAGE_STATES, READINESS } = require('../state');
const { guardListener, scheduleMicrotask } = require('../scheduled-callback');

const OWNER_BLOCKING_STATES = Object.freeze([MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN,
  MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLYING]);

function isDiscordId(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function sameNativeOwner(left, right) {
  return left.provider === right.provider && left.nativeId === right.nativeId;
}

function sameQueueBinding(left, right) {
  return sameNativeOwner(left, right) && left.channelId === right.channelId && left.generation === right.generation;
}

// Bounded rechecks require onUnsettledHold. Without it, a failed commit recheck waits for the next commit.
function createOwnerAdmission({ state, compareDiscordIds, onUnsettledHold = null, stopping = () => false }) {
  const nativeWork = new Map();
  const ownerQueues = new Map();
  const queuedNativeWork = new Map();
  const waitingOwners = new Map();
  let unsubscribeCommits;
  let commitRecheckQueued = false;
  let scheduledRecheck;
  let queueSequence = 0;

  function compareRecoveryCandidates(left, right) {
    if (sameNativeOwner(left, right) && isDiscordId(left.id) && isDiscordId(right.id)) {
      const byDiscordId = compareDiscordIds(left.id, right.id);
      if (byDiscordId !== 0) return byDiscordId;
    }
    return left.createdAt.localeCompare(right.createdAt);
  }

  function nativeOwnerKey(message) {
    const durable = message.provider && message.nativeId ? message : state.getMessage(message.id) || message;
    return `${durable.provider}:${durable.nativeId}`;
  }

  function hasCurrentNativeAcknowledgment(message) {
    if (!message || !state.hasNativeAcknowledgment(message)) return false;
    return state.currentMessageBinding(message).current;
  }

  function courierCustodyRequiresOwnerHold(messageId) {
    const latest = state.getMessage(messageId);
    const attempt = state.getCourierAttempt?.(messageId);
    return Boolean(latest && latest.state === MESSAGE_STATES.ACCEPTED &&
      !hasCurrentNativeAcknowledgment(latest) && attempt &&
      (state.hasCourierForwardClaim?.(messageId) ||
        !state.hasRetiredCourierAttempt?.(messageId, attempt.attempt.receiptId)));
  }

  function retiredCourierCustodyHeld(messageId) {
    const latest = state.getMessage(messageId);
    const attempt = state.getCourierAttempt?.(messageId);
    return Boolean(latest && latest.state === MESSAGE_STATES.ACCEPTED &&
      !hasCurrentNativeAcknowledgment(latest) && attempt &&
      !state.hasCourierForwardClaim?.(messageId) &&
      state.hasRetiredCourierAttempt?.(messageId, attempt.attempt.receiptId));
  }

  // A read deciding the not-submitted hold that throws proves nothing about an acknowledgment, so the session stays
  // held on this message, and the error fails the run so its retry reads again.
  function holdOnReadFailure(ownerEntry, read) {
    try {
      return read();
    } catch (error) {
      ownerEntry.dispatchBlocked = true;
      throw error;
    }
  }

  function refreshCourierCustodyBlock(messageId, ownerEntry) {
    if (ownerEntry.dispatchBlocked) return;
    ownerEntry.dispatchBlocked = holdOnReadFailure(ownerEntry, () => courierCustodyRequiresOwnerHold(messageId));
  }

  function ownerMessageIsTerminal(message) {
    return Boolean(message && [MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLY_FAILED, MESSAGE_STATES.REPLY_UNKNOWN,
      MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST, MESSAGE_STATES.REJECTED, MESSAGE_STATES.DISPATCH_FAILED].includes(message.state));
  }

  function ownerCanAdvance(messageId) {
    const message = state.getMessage(messageId);
    return !message || message.state === MESSAGE_STATES.ACCEPTED || ownerMessageIsTerminal(message) ||
      (message.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(message));
  }

  function ownerBindingReady(messageId) {
    const message = state.getMessage(messageId);
    if (!message) return true;
    if (ownerMessageIsTerminal(message)) return true;
    const route = state.getMessageRoute(message.deliveryChannelId || message.channelId);
    if (route) return route.ready;
    const binding = state.getBinding(message.channelId);
    return !binding || !binding.active || binding.readiness === READINESS.READY;
  }

  function releaseReadyOwnerBlock(message) {
    const ownerKey = nativeOwnerKey(message);
    const queue = ownerQueues.get(ownerKey);
    if (!queue?.blockedMessageId || !ownerBindingReady(queue.blockedMessageId)) return;
    const blocked = state.getMessage(queue.blockedMessageId);
    if (!blocked || !ownerMessageIsTerminal(blocked)) return;
    if (queue.active?.message.id === queue.blockedMessageId) queue.active = null;
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    pumpOwner(ownerKey);
  }

  function ownerQueueFor(key) {
    let queue = ownerQueues.get(key);
    if (!queue) {
      queue = { active: null, blockedMessageId: null, blockedReason: null, entries: [] };
      ownerQueues.set(key, queue);
    }
    return queue;
  }

  function ownerAdmissionOrder(messageId) {
    const rowId = state.getMessageRowId(messageId);
    return Number.isSafeInteger(rowId) ? rowId : null;
  }

  function compareOwnerEntries(left, right) {
    const discordOrder = compareRecoveryCandidates(left.queueMessage, right.queueMessage);
    if (discordOrder) return discordOrder;
    const createdAtOrder = left.queueMessage.createdAt.localeCompare(right.queueMessage.createdAt);
    if (createdAtOrder) return createdAtOrder;
    const leftAdmissionOrder = Number.isInteger(left.admissionOrder) ? left.admissionOrder : Number.MAX_SAFE_INTEGER;
    const rightAdmissionOrder = Number.isInteger(right.admissionOrder) ? right.admissionOrder : Number.MAX_SAFE_INTEGER;
    return leftAdmissionOrder - rightAdmissionOrder || left.sequence - right.sequence;
  }

  function blockingEarlierOwnerMessage(message) {
    // Only unfinished rows can block; reading every stored message here blocks the event loop for seconds on a large history.
    const messages = state.listMessagesInStates(OWNER_BLOCKING_STATES, message.id);
    const currentIndex = messages.findIndex(candidate => candidate.id === message.id);
    if (currentIndex < 0) return null;
    let earlier = null;
    for (const [candidateIndex, candidate] of messages.entries()) {
      const precedes = isDiscordId(candidate.id) && isDiscordId(message.id)
        ? compareDiscordIds(candidate.id, message.id) < 0
        : candidateIndex < currentIndex;
      if (precedes && isUntrackedBlocker(candidate, message) &&
        (!earlier || compareRecoveryCandidates(candidate, earlier) < 0)) earlier = candidate;
    }
    return earlier;
  }

  function isUntrackedBlocker(candidate, message) {
    const queued = candidate && queuedNativeWork.get(candidate.id);
    return candidate && sameNativeOwner(candidate, message) && OWNER_BLOCKING_STATES.includes(candidate.state) &&
      !nativeWork.has(candidate.id) && !(queued && sameQueueBinding(queued.queueMessage, candidate)) &&
      !(candidate.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(candidate));
  }

  function stopWatchingOwner(ownerKey) {
    waitingOwners.delete(ownerKey);
    if (waitingOwners.size) return;
    unsubscribeCommits?.();
    unsubscribeCommits = null;
  }

  const recheckWaitingOwner = guardListener('owner predecessor recheck', (ownerKey, messageId) => {
    const queue = ownerQueues.get(ownerKey);
    if (!queue?.entries.length) return stopWatchingOwner(ownerKey);
    const head = queue.entries[0].queueMessage;
    const blocked = state.getMessage(messageId);
    if (queue.blockedMessageId === messageId) {
      if (nativeWork.has(messageId)) return;
      if (blocked && sameNativeOwner(blocked, head) && !ownerMessageIsTerminal(blocked)) {
        if (blocked.state === MESSAGE_STATES.SUBMITTED) releaseAcknowledged(messageId);
        return;
      }
      queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
    } else if (isUntrackedBlocker(blocked, head)) {
      const current = state.getMessage(head.id);
      if (current && sameQueueBinding(current, head)) return;
    }
    pumpOwner(ownerKey);
  });

  function recheckOwnerHolds() {
    if (stopping()) return;
    for (const [ownerKey, messageId] of [...waitingOwners]) {
      if (waitingOwners.get(ownerKey) === messageId) recheckWaitingOwner(ownerKey, messageId);
    }
  }

  function scheduleHoldRecheck() {
    if (commitRecheckQueued) return;
    commitRecheckQueued = true;
    scheduleMicrotask('owner predecessor commit', () => {
      commitRecheckQueued = false;
      recheckOwnerHolds();
    });
  }

  function watchBlockedOwner(ownerKey, messageId) {
    const queue = ownerQueues.get(ownerKey);
    if (!queue?.entries.length || queue.active?.settleFailed) return stopWatchingOwner(ownerKey);
    waitingOwners.set(ownerKey, messageId);
    unsubscribeCommits ??= state.observeCommits?.(scheduleHoldRecheck);
    scheduleOwnerRecheck();
  }

  function scheduleOwnerRecheck() {
    if (!onUnsettledHold || scheduledRecheck || !waitingOwners.size || stopping()) return;
    const recheck = () => {
      if (scheduledRecheck !== recheck) return;
      scheduledRecheck = null;
      recheckOwnerHolds();
      scheduleOwnerRecheck();
    };
    scheduledRecheck = recheck;
    onUnsettledHold('owner predecessors', recheck);
  }

  function removeAbortHandler(entry) {
    entry.signal?.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  }

  // The reason the session stays blocked on this entry once its run ends, or false when the run releases it.
  function settledHold(entry) {
    if (ownerMessageIsTerminal(state.getMessage(entry.message.id))) return false;
    refreshCourierCustodyBlock(entry.message.id, entry);
    if (entry.dispatchBlocked || retiredCourierCustodyHeld(entry.message.id)) return 'not_submitted';
    return ownerCanAdvance(entry.message.id) && ownerBindingReady(entry.message.id) ? false : null;
  }

  function finishOwner(entry, recheck = false) {
    const queue = ownerQueues.get(entry.ownerKey);
    if (!queue || queue.active !== entry) return;
    // A read that throws keeps the not-submitted hold the owner just set, and the re-check decides again by the same rule.
    let hold = 'not_submitted';
    try {
      hold = holdOnReadFailure(entry, () => settledHold(entry));
      entry.settleFailed = false;
    } catch (error) {
      if (recheck) throw error;
      entry.settleFailed = true;
      retryOwner(entry.ownerKey, entry.message.id, error);
    }
    if (hold !== false) {
      queue.blockedMessageId = entry.message.id;
      queue.blockedReason = hold;
      watchBlockedOwner(entry.ownerKey, entry.message.id);
      return;
    }
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    queue.active = null;
    pumpOwner(entry.ownerKey);
  }

  // The hand-off keeps the first callback, even if the queue needs a different check by the time it runs.
  function retryOwner(ownerKey, messageId, error) {
    onUnsettledHold?.(`owner hold ${messageId} ${ownerKey}`, () => {
      const active = ownerQueues.get(ownerKey)?.active;
      if (active?.settleFailed) finishOwner(active, true);
      else pumpOwner(ownerKey);
    }, error);
  }

  function releaseAcknowledged(messageId) {
    const message = state.getMessage(messageId);
    if (!message || !hasCurrentNativeAcknowledgment(message) || !ownerCanAdvance(messageId)) return false;
    const ownerKey = nativeOwnerKey(message);
    const queue = ownerQueues.get(ownerKey);
    if (!queue) return false;
    if (queue.active?.message.id === messageId) {
      const active = queue.active;
      active.dispatchBlocked = false;
      finishOwner(active);
      return queue.active !== active;
    }
    if (!queue.blockedMessageId && waitingOwners.get(ownerKey) === messageId) {
      pumpOwner(ownerKey);
      return true;
    }
    if (queue.blockedMessageId !== messageId || !ownerBindingReady(queue.blockedMessageId)) return false;
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    pumpOwner(ownerKey);
    return true;
  }

  function releaseHandledWithoutPostId(messageId) {
    const message = state.getMessage(messageId);
    if (!message || ![MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST, MESSAGE_STATES.REJECTED].includes(message.state)) return false;
    const queue = ownerQueues.get(nativeOwnerKey(message));
    if (!queue) return false;
    if (queue.active?.message.id === messageId) {
      const activeWork = nativeWork.get(messageId);
      if (activeWork) {
        activeWork.controller?.abort();
        return false;
      }
      queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
      pumpOwner(nativeOwnerKey(message));
      return true;
    }
    if (queue.blockedMessageId !== messageId) return false;
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    pumpOwner(nativeOwnerKey(message));
    return true;
  }

  function releaseHandledWithoutPost(messageId = null) {
    if (messageId !== null) return releaseHandledWithoutPostId(messageId);
    let released = false;
    for (const queue of ownerQueues.values()) {
      const messageIds = new Set([
        queue.active?.message?.id,
        queue.blockedMessageId
      ].filter(Boolean));
      for (const queuedMessageId of messageIds) {
        released = releaseHandledWithoutPostId(queuedMessageId) || released;
      }
    }
    return released;
  }

  // One failed read must not leave the later entries unsettled or end the shutdown.
  const cancelQueuedOnStop = guardListener('queued owner work abort', cancelQueuedEntry);

  function cancelQueuedEntry(entry, message = undefined) {
    if (entry.started || entry.cancelled) return;
    entry.cancelled = true;
    removeAbortHandler(entry);
    queuedNativeWork.delete(entry.message.id);
    const queue = ownerQueues.get(entry.ownerKey);
    if (queue) {
      queue.entries = queue.entries.filter(item => item !== entry);
      if (!queue.entries.length) {
        stopWatchingOwner(entry.ownerKey);
        if (!queue.active && !queue.blockedMessageId) ownerQueues.delete(entry.ownerKey);
      }
    }
    try { if (message === undefined) message = state.getMessage(entry.message.id); }
    finally { entry.resolve({ status: 'stopped', message: message ?? null }); }
  }

  function startOwnerEntry(entry) {
    entry.started = true;
    queuedNativeWork.delete(entry.message.id);
    removeAbortHandler(entry);
    let result;
    try {
      result = entry.starter(() => finishOwner(entry), entry);
    } catch (error) {
      finishOwner(entry);
      entry.reject(error);
      return;
    }
    // Often called from the previous run's settle, so a read that throws here releases nothing instead of escaping into it.
    try {
      const startedMessage = state.getMessage(entry.message.id);
      if (startedMessage?.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(startedMessage)) {
        releaseAcknowledged(entry.message.id);
      }
    } catch {}
    Promise.resolve(result).then(entry.resolve, entry.reject);
  }

  function pumpOwner(ownerKey) {
    const queue = ownerQueues.get(ownerKey);
    if (!queue) return;
    if (queue.blockedMessageId) return watchBlockedOwner(ownerKey, queue.blockedMessageId);
    if (queue.active) return;
    while (queue.entries.length) {
      const entry = queue.entries[0];
      if (entry.cancelled || entry.signal?.aborted) {
        queue.entries.shift();
        cancelQueuedEntry(entry);
        continue;
      }
      let earlier;
      try {
        const current = state.getMessage(entry.message.id);
        if (!current || !sameQueueBinding(current, entry.queueMessage)) {
          cancelQueuedEntry(entry, current ?? null);
          continue;
        }
        // Recovery can own an earlier durable row before it has an entry in this queue.
        earlier = blockingEarlierOwnerMessage(current);
      } catch (error) {
        if (onUnsettledHold) {
          retryOwner(ownerKey, entry.message.id, error);
          return;
        }
      }
      if (earlier) return watchBlockedOwner(ownerKey, earlier.id);
      stopWatchingOwner(ownerKey);
      queue.entries.shift();
      queue.active = entry;
      startOwnerEntry(entry);
      return;
    }
    stopWatchingOwner(ownerKey);
    ownerQueues.delete(ownerKey);
  }

  function existingNativeWork(message, awaitExisting) {
    releaseReadyOwnerBlock(message);
    const existing = nativeWork.get(message.id)?.promise;
    if (existing) return awaitExisting ? existing : Promise.resolve({ status: 'observing', message: state.getMessage(message.id) });
    const queued = queuedNativeWork.get(message.id);
    if (!queued) return null;
    if (message.provider && message.nativeId && !sameQueueBinding(queued.queueMessage, message)) {
      const current = state.getMessage(message.id);
      if (current && !sameQueueBinding(queued.queueMessage, current)) {
        cancelQueuedEntry(queued, current);
        pumpOwner(queued.ownerKey);
        return null;
      }
    }
    return awaitExisting ? queued.promise : Promise.resolve({ status: 'observing', message: state.getMessage(message.id) });
  }

  function enqueueOwnerWork(message, signal, starter, awaitExisting = true, returnWhenQueued = false) {
    const existing = existingNativeWork(message, awaitExisting);
    if (existing) return existing;
    const ownerKey = nativeOwnerKey(message);
    const queue = ownerQueueFor(ownerKey);
    const queueMessage = state.getMessage(message.id) || message;
    const dispatchBlocked = queue.blockedReason === 'not_submitted';
    if (queue.blockedMessageId && ownerBindingReady(queue.blockedMessageId) && ownerCanAdvance(queue.blockedMessageId) &&
      (!dispatchBlocked || queue.blockedMessageId === message.id)) {
      if (queue.active?.message.id === queue.blockedMessageId) queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
    }
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    promise.catch(() => {});
    const entry = {
      message,
      queueMessage,
      ownerKey,
      starter,
      signal,
      promise,
      resolve,
      reject,
      admissionOrder: ownerAdmissionOrder(queueMessage.id),
      sequence: queueSequence++,
      started: false,
      cancelled: false,
      dispatchBlocked: false,
      onAbort: null
    };
    if (!queue.active && queue.blockedMessageId === message.id && ownerBindingReady(queue.blockedMessageId)) {
      queue.blockedMessageId = null;
      queue.active = entry;
      startOwnerEntry(entry);
      return promise;
    }
    if (queue.active?.message.id === message.id && !queue.active.started) {
      queue.active = entry;
      startOwnerEntry(entry);
      return promise;
    }
    if (queue.active && queue.active.message.id === message.id && !ownerCanAdvance(message.id)) {
      queue.active = entry;
      startOwnerEntry(entry);
      return promise;
    }
    queue.entries.push(entry);
    queue.entries.sort(compareOwnerEntries);
    queuedNativeWork.set(message.id, entry);
    if (signal) {
      entry.onAbort = guardListener('queued owner work abort', () => cancelQueuedEntry(entry));
      if (signal.aborted) entry.onAbort();
      else signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    pumpOwner(ownerKey);
    return returnWhenQueued ? Promise.resolve({ status: 'observing', message: state.getMessage(message.id) }) : promise;
  }

  function trackNativeWork(message, work, onSettled = null) {
    const tracked = Promise.resolve(work);
    const messageId = message.id;
    // F11: retain the ORIGINAL message reference so a later verified channel fetch can
    // refresh only this entry's delivery channel without replacing the promise/observer.
    nativeWork.set(messageId, { message, promise: tracked, controller: null });
    tracked.finally(() => {
      if (nativeWork.get(messageId)?.promise !== tracked) return;
      nativeWork.delete(messageId);
      try { onSettled?.(messageId); } catch {}
      if (waitingOwners.size) scheduleHoldRecheck();
    }).catch(() => {});
    return tracked;
  }

  function startNativeWork(message, signal, workFactory, onSettled = null) {
    const controller = new AbortController();
    const stopController = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const work = Promise.resolve().then(() => {
      if (controller.signal.aborted) return { status: 'stopped', message: null };
      return workFactory(controller.signal, stopController.signal);
    });
    const tracked = trackNativeWork(message, work, onSettled);
    const entry = nativeWork.get(message.id);
    if (entry?.promise === tracked) Object.assign(entry, { controller, stopController });
    tracked.finally(() => signal?.removeEventListener('abort', onAbort)).catch(() => {});
    return tracked;
  }

  // F11: a later verified channel fetch refreshes ONLY the existing entry's delivery
  // channel. A channel-less input never clears usable channel context, and the object,
  // promise and observer remain the same.
  function refreshNativeWorkChannel(message) {
    const channel = message?.channel;
    if (!channel) return false;
    let refreshed = false;
    const active = nativeWork.get(message.id);
    if (active?.message) { active.message.channel = channel; refreshed = true; }
    const queued = queuedNativeWork.get(message.id);
    if (queued?.message) { queued.message.channel = channel; refreshed = true; }
    return refreshed;
  }

  function abortNativeWork() {
    scheduledRecheck = null;
    for (const ownerKey of waitingOwners.keys()) stopWatchingOwner(ownerKey);
    for (const entry of nativeWork.values()) {
      entry.controller?.abort();
      entry.stopController?.abort();
    }
    for (const entry of queuedNativeWork.values()) cancelQueuedOnStop(entry);
    ownerQueues.clear();
  }

  async function waitForNativeWork() {
    while (nativeWork.size) {
      await Promise.allSettled([...nativeWork.values()].map(entry => entry.promise));
    }
  }

  function retryRetiredCourierWork(message, signal, options, startAccepted) {
    const ownerKey = nativeOwnerKey(message);
    const old = nativeWork.get(message.id);
    const queue = ownerQueues.get(ownerKey);
    if (old?.controller && queue && retiredCourierCustodyHeld(message.id)) {
      old.controller.abort();
      return old.promise.then(
        result => result?.error || signal?.aborted || ownerQueues.get(ownerKey) !== queue || !retiredCourierCustodyHeld(message.id)
          ? { status: 'stopped', message: state.getMessage(message.id) }
          : startAccepted(message, signal, options),
        () => ({ status: 'stopped', message: state.getMessage(message.id) })
      );
    }
    return startAccepted(message, signal, options);
  }

  return {
    abortNativeWork,
    enqueueOwnerWork,
    existingNativeWork,
    hasCurrentNativeAcknowledgment,
    holdOnReadFailure,
    refreshCourierCustodyBlock,
    refreshNativeWorkChannel,
    recheckOwnerHolds,
    releaseAcknowledged,
    releaseHandledWithoutPost,
    startNativeWork,
    waitForNativeWork,
    retryRetiredCourierWork
  };
}

module.exports = { createOwnerAdmission };
