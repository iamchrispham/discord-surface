const { DISPATCH_CLAIM_RECEIPT, MESSAGE_STATES, READINESS } = require('../state');
const { guardListener, scheduleMicrotask } = require('../scheduled-callback');
const { caughtError } = require('./recovery-fetch');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { COURIER_RECEIPT_KINDS } = require('../../dist/state/courier-route/constants');
const { createResendApprovals } = require('./resend-approvals');
const { MESSAGE_SET_ASIDE, readMessageForWork } = require('../state/unreadable-message');
const { OWNER_BLOCKING_STATES, hasCurrentNativeAcknowledgment: hasCurrentAck, isDiscordId,
  deliveryRouteId, nativeOwnerKey: ownerKeyOf, ownerHoldScope, ownerHoldCovers, unreadyThreadHold } = require('../state/owner-hold');

function sameNativeOwner(left, right) {
  return left.provider === right.provider && left.nativeId === right.nativeId;
}

function sameQueueBinding(left, right) {
  return sameNativeOwner(left, right) && left.channelId === right.channelId && left.generation === right.generation;
}

const ownerReadRetryKey = ownerKey => `owner hold ${ownerKey}`;
const dispatchOrderId = message => message.operatorTownHall?.messageId ?? message.id;

// Bounded rechecks require onUnsettledHold. Without it, a failed commit recheck waits for the next commit.
function createOwnerAdmission({ state, compareDiscordIds, holdsDispatch = null, onUnsettledHold = null, cancelUnsettledHold = null,
  onSettledPredecessor = null, canRecoverResends = () => false, stopping = () => false, logger }) {
  const nativeWork = new Map();
  const ownerQueues = new Map();
  const queuedNativeWork = new Map();
  const waitingOwners = new Map();
  const ownerRechecks = new Map();
  const resendApprovals = createResendApprovals(state);
  let unsubscribeCommits;
  let commitRecheckQueued = false;
  let queueSequence = 0;

  const readWorkMessage = messageId => readMessageForWork(state, messageId, { logger });
  const getWorkMessage = messageId => readWorkMessage(messageId).message;

  function compareRecoveryCandidates(left, right) {
    if (sameNativeOwner(left, right) && isDiscordId(dispatchOrderId(left)) && isDiscordId(dispatchOrderId(right))) {
      const byDiscordId = compareDiscordIds(dispatchOrderId(left), dispatchOrderId(right));
      if (byDiscordId !== 0) return byDiscordId;
    }
    return left.createdAt.localeCompare(right.createdAt);
  }

  function nativeOwnerKey(message) {
    const durable = message.provider && message.nativeId ? message : getWorkMessage(message.id) || message;
    return ownerKeyOf(durable);
  }

  function hasCurrentNativeAcknowledgment(message) {
    return hasCurrentAck(state, message);
  }

  function courierCustodyRequiresOwnerHold(messageId) {
    const latest = getWorkMessage(messageId);
    const attempt = state.getCourierAttempt?.(messageId);
    return Boolean(latest && latest.state === MESSAGE_STATES.ACCEPTED &&
      !hasCurrentNativeAcknowledgment(latest) && attempt &&
      (state.hasCourierForwardClaim?.(messageId) ||
        !state.hasRetiredCourierAttempt?.(messageId, attempt.attempt.receiptId) ||
        state.awaitsExplicitCourierRecovery?.(latest)));
  }

  function retiredCourierCustodyHeld(messageId) {
    const latest = getWorkMessage(messageId);
    const attempt = state.getCourierAttempt?.(messageId);
    return Boolean(latest && latest.state === MESSAGE_STATES.ACCEPTED &&
      !hasCurrentNativeAcknowledgment(latest) && attempt &&
      !state.hasCourierForwardClaim?.(messageId) &&
      state.hasRetiredCourierAttempt?.(messageId, attempt.attempt.receiptId));
  }

  function holdOnReadFailure(ownerEntry, read, restart = false) {
    try {
      return read();
    } catch (cause) {
      const error = caughtError(cause);
      ownerEntry.failedRead = { error, restart };
      throw error;
    }
  }

  function refreshCourierCustodyBlock(messageId, ownerEntry, restart = false) {
    if (ownerEntry.dispatchBlocked) return;
    ownerEntry.dispatchBlocked = holdOnReadFailure(ownerEntry, () => courierCustodyRequiresOwnerHold(messageId), restart);
  }

  function ownerMessageIsTerminal(message) {
    return Boolean(message && [MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLY_FAILED, MESSAGE_STATES.REPLY_UNKNOWN,
      MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST, MESSAGE_STATES.REJECTED, MESSAGE_STATES.DISPATCH_FAILED].includes(message.state));
  }

  function ownerCanAdvance(messageId) {
    const message = getWorkMessage(messageId);
    return !message || message.state === MESSAGE_STATES.ACCEPTED || ownerMessageIsTerminal(message) ||
      (message.state === MESSAGE_STATES.UNCERTAIN && !ownerHoldScope(state, message)) ||
      (message.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(message));
  }

  function ownerBindingReady(messageId) {
    const message = getWorkMessage(messageId);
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
    const { message: blocked, setAside } = readWorkMessage(queue.blockedMessageId);
    if (!setAside && !ownerMessageIsTerminal(blocked)) return;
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

  function blockingEarlierOwnerMessage(message, { earliest = false } = {}) {
    // Only unfinished rows can block; reading every stored message here blocks the event loop for seconds on a large history.
    const messages = state.listMessagesInStates(OWNER_BLOCKING_STATES, message.id, message);
    const currentIndex = messages.findIndex(candidate => candidate.id === message.id);
    if (currentIndex < 0) return null;
    let earlier = null;
    for (const [candidateIndex, candidate] of messages.entries()) {
      const precedes = isDiscordId(dispatchOrderId(candidate)) && isDiscordId(dispatchOrderId(message))
        ? compareDiscordIds(dispatchOrderId(candidate), dispatchOrderId(message)) < 0
        : candidateIndex < currentIndex;
      if (!precedes || !isDurableBlocker(candidate, message)) continue;
      const scope = ownerHoldScope(state, candidate);
      if (!ownerHoldCovers(scope, message)) continue;
      if (!earliest && !scope.threadId) return { message: candidate, scope };
      if (!earlier || compareRecoveryCandidates(candidate, earlier.message) < 0) earlier = { message: candidate, scope };
    }
    return earlier;
  }

  function isDurableBlocker(candidate, message) {
    const queued = candidate && queuedNativeWork.get(candidate.id);
    return candidate && sameNativeOwner(candidate, message) && OWNER_BLOCKING_STATES.includes(candidate.state) &&
      // A refused claim can still be unwinding while its accepted row needs to run again.
      (!nativeWork.has(candidate.id) || [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.UNCERTAIN].includes(candidate.state)) &&
      !(queued && sameQueueBinding(queued.queueMessage, candidate)) &&
      !(candidate.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(candidate));
  }

  function stopWatchingOwner(ownerKey) {
    waitingOwners.delete(ownerKey);
    releaseCommitObserver();
  }

  function releaseCommitObserver() {
    if (waitingOwners.size || (cancelUnsettledHold && ownerRechecks.size)) return;
    unsubscribeCommits?.();
    unsubscribeCommits = null;
  }

  function cancelOwnerRecheck(ownerKey) {
    if (cancelUnsettledHold && ownerRechecks.delete(ownerKey)) cancelUnsettledHold(ownerReadRetryKey(ownerKey));
    releaseCommitObserver();
  }

  function pruneOwnerRecheck(ownerKey) {
    const resends = resendApprovals.current(ownerKey);
    const queue = ownerQueues.get(ownerKey);
    if (!queue) {
      if (resends.length) return true;
      cancelOwnerRecheck(ownerKey);
      return false;
    }
    const bindings = new Map();
    const current = ({ queueMessage }) => {
      const { channelId } = queueMessage;
      if (!bindings.has(channelId)) bindings.set(channelId, state.getBinding(channelId));
      const binding = bindings.get(channelId);
      return binding?.active && sameQueueBinding(binding, queueMessage);
    };
    for (const entry of queue.entries) {
      if (!current(entry)) cancelQueuedEntry(entry, null);
    }
    const active = queue.active;
    if (active?.settleFailed && !current(active)) {
      if (active.failedRead?.restart) active.resolve({ status: 'stopped', message: null });
      queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
    }
    if (queue.entries.length || queue.active?.settleFailed) return true;
    if (!queue.active && !queue.blockedMessageId) ownerQueues.delete(ownerKey);
    stopWatchingOwner(ownerKey);
    if (resends.length) return true;
    cancelOwnerRecheck(ownerKey);
    return false;
  }

  function ownerNeedsRecheck(ownerKey) {
    if (stopping()) return false;
    if (!cancelUnsettledHold) return true;
    try { return pruneOwnerRecheck(ownerKey); }
    catch { return true; }
  }

  function pruneOwnerRechecks() {
    for (const ownerKey of ownerRechecks.keys()) ownerNeedsRecheck(ownerKey);
  }

  function observeResendApprovals(messageIds) {
    if (stopping()) return;
    resendApprovals.observe(messageIds);
    for (const ownerKey of resendApprovals.keys()) {
      if (ownerNeedsRecheck(ownerKey)) scheduleOwnerRecheck(ownerKey);
    }
  }

  function recheckApprovedResends(ownerKey) {
    if (!canRecoverResends() || !onSettledPredecessor) return;
    const ready = resendApprovals.current(ownerKey)
      .filter(({ message, binding }) => binding.ready && !nativeWork.has(message.id))
      .map(({ message }) => message)
      .sort(compareRecoveryCandidates);
    if (ready.length) return onSettledPredecessor(ready.map(message => message.id), { approvedResendsOnly: true });
  }

  function recheckSettledPredecessor(ownerKey, waiting, message) {
    const { messageId } = waiting;
    if (!waiting.uncertain || waiting.recovery || waitingOwners.get(ownerKey) !== waiting ||
      nativeWork.has(messageId) || !onSettledPredecessor) return;
    const current = message ?? getWorkMessage(messageId);
    if (!current || !sameQueueBinding(current, waiting.uncertain) ||
      ![MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.SUBMITTED].includes(current.state) ||
      hasCurrentNativeAcknowledgment(current) || !ownerBindingReady(messageId)) return;
    return recoverWaitingPredecessor(ownerKey, waiting, messageId);
  }

  function recoverWaitingPredecessor(ownerKey, waiting, messageId) {
    waiting.recovery = true;
    return Promise.resolve().then(() => {
      if (stopping() || waitingOwners.get(ownerKey) !== waiting) return;
      return onSettledPredecessor([messageId]);
    }).finally(() => { waiting.recovery = false; });
  }

  // A resend or retirement is spent once a dispatch claim follows it: the parent's own outcome then decides any retry.
  function unspentResend(messageId) {
    const latestId = kind => state.listReceiptsOfKind(kind, undefined, messageId).at(-1)?.id ?? 0;
    const resend = latestId(COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED);
    return resend > 0 && resend > latestId(DISPATCH_CLAIM_RECEIPT);
  }

  function recheckEarlierResend(ownerKey) {
    const waiting = waitingOwners.get(ownerKey);
    const head = ownerQueues.get(ownerKey)?.entries[0]?.queueMessage;
    if (!head || !waiting || waiting.recovery || !onSettledPredecessor) return;
    const message = blockingEarlierOwnerMessage(head, { earliest: true })?.message;
    if (message?.state !== MESSAGE_STATES.ACCEPTED || nativeWork.has(message.id) || !unspentResend(message.id) ||
      state.awaitsExplicitCourierRecovery?.(message)) return;
    const binding = state.currentMessageBinding(message);
    if (!binding.current || !binding.ready || hasCurrentNativeAcknowledgment(message)) return;
    return recoverWaitingPredecessor(ownerKey, waiting, message.id);
  }

  const recheckWaitingOwner = guardListener('owner predecessor recheck', (ownerKey, waiting) => {
    const queue = ownerQueues.get(ownerKey);
    if (!queue?.entries.length) return stopWatchingOwner(ownerKey);
    const { messageId } = waiting;
    if (queue.blockedMessageId === messageId) {
      if (nativeWork.has(messageId)) return;
      const blocked = getWorkMessage(messageId);
      const head = queue.entries[0].queueMessage;
      if (blocked && sameNativeOwner(blocked, head) && !ownerMessageIsTerminal(blocked) &&
          (blocked.state !== MESSAGE_STATES.UNCERTAIN || ownerHoldScope(state, blocked))) {
        if (blocked.state === MESSAGE_STATES.SUBMITTED) releaseAcknowledged(messageId);
        return recheckSettledPredecessor(ownerKey, waiting, blocked);
      }
      queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
    }
    pumpOwner(ownerKey);
    return recheckSettledPredecessor(ownerKey, waiting);
  });

  function recheckWaitingOwners() {
    if (stopping()) return;
    for (const [ownerKey, waiting] of [...waitingOwners]) {
      if (waitingOwners.get(ownerKey) === waiting && !ownerRechecks.get(ownerKey)?.readFailed) {
        recheckWaitingOwner(ownerKey, waiting);
      }
    }
  }

  function recheckOwnerHolds() {
    pruneOwnerRechecks();
    recheckWaitingOwners();
  }

  function observeOwnerCommit() {
    pruneOwnerRechecks();
    scheduleHoldRecheck();
  }

  function scheduleHoldRecheck() {
    if (commitRecheckQueued || !waitingOwners.size) return;
    commitRecheckQueued = true;
    scheduleMicrotask('owner predecessor commit', () => {
      commitRecheckQueued = false;
      recheckWaitingOwners();
    });
  }

  function watchBlockedOwner(ownerKey, messageId, uncertain) {
    const queue = ownerQueues.get(ownerKey);
    if (!queue?.entries.length || queue.active?.settleFailed) return stopWatchingOwner(ownerKey);
    const previous = waitingOwners.get(ownerKey);
    if (previous?.messageId !== messageId) waitingOwners.set(ownerKey, { messageId, uncertain });
    else if (uncertain) previous.uncertain = uncertain;
    unsubscribeCommits ??= state.observeCommits?.(observeOwnerCommit);
    scheduleOwnerRecheck(ownerKey);
  }

  function scheduleOwnerRecheck(ownerKey, ...failure) {
    if (!onUnsettledHold) return;
    const existing = ownerRechecks.get(ownerKey);
    if (existing && !failure.length) return;
    if (!ownerNeedsRecheck(ownerKey)) return;
    const recheck = existing ?? { readFailed: false };
    if (failure.length) recheck.readFailed = true;
    ownerRechecks.set(ownerKey, recheck);
    if (cancelUnsettledHold) unsubscribeCommits ??= state.observeCommits?.(observeOwnerCommit);
    onUnsettledHold(ownerReadRetryKey(ownerKey), () => runOwnerRecheck(ownerKey, recheck), ...failure);
  }

  function runOwnerRecheck(ownerKey, recheck) {
    if (ownerRechecks.get(ownerKey) !== recheck || stopping()) return HANDOFF_NOT_RUN;
    try {
      if (cancelUnsettledHold) pruneOwnerRecheck(ownerKey);
      if (ownerRechecks.get(ownerKey) !== recheck) return HANDOFF_NOT_RUN;
      ownerRechecks.delete(ownerKey);
      const waiting = waitingOwners.get(ownerKey);
      let result = waiting && !ownerQueues.get(ownerKey)?.active?.settleFailed
        ? recheckWaitingOwner(ownerKey, waiting)
        : retryCurrentOwner(ownerKey);
      if (waiting && !result && !ownerRechecks.get(ownerKey)?.readFailed) {
        result = recheckEarlierResend(ownerKey);
      }
      if (!result || result === HANDOFF_NOT_RUN) result = recheckApprovedResends(ownerKey) ?? result;
      if (waitingOwners.has(ownerKey) || resendApprovals.has(ownerKey)) scheduleOwnerRecheck(ownerKey);
      return result;
    } catch (cause) {
      if (!ownerNeedsRecheck(ownerKey)) return HANDOFF_NOT_RUN;
      const pending = ownerRechecks.get(ownerKey) ?? recheck;
      pending.readFailed = true;
      ownerRechecks.set(ownerKey, pending);
      throw cause;
    } finally {
      releaseCommitObserver();
    }
  }

  function removeAbortHandler(entry) {
    entry.signal?.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  }

  function settledHold(entry) {
    const message = getWorkMessage(entry.message.id);
    if (ownerMessageIsTerminal(message) ||
      (message?.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(message))) return false;
    // The durable queue orders uncertainty by ID, including when an earlier message is sent again.
    if (message?.state === MESSAGE_STATES.UNCERTAIN) return false;
    refreshCourierCustodyBlock(entry.message.id, entry);
    if (entry.dispatchBlocked || retiredCourierCustodyHeld(entry.message.id)) return 'not_submitted';
    if (message && unreadyThreadHold(state, message)) return false;
    return ownerCanAdvance(entry.message.id) && ownerBindingReady(entry.message.id) ? false : null;
  }

  function finishOwner(entry, recheck = false) {
    const queue = ownerQueues.get(entry.ownerKey);
    if (!queue || queue.active !== entry) return;
    let hold;
    try {
      if (entry.failedRead) throw entry.failedRead.error;
      hold = settledHold(entry);
      entry.settleFailed = false;
    } catch (cause) {
      const error = caughtError(cause);
      entry.failedRead ??= { error, restart: false };
      if (recheck) throw error;
      entry.settleFailed = Boolean(onUnsettledHold);
      queue.blockedMessageId = entry.message.id;
      queue.blockedReason = entry.settleFailed ? 'store_read_failed' : 'not_submitted';
      scheduleOwnerRecheck(entry.ownerKey, error);
      return;
    }
    if (hold !== false) {
      queue.blockedMessageId = entry.message.id;
      queue.blockedReason = hold;
      watchBlockedOwner(entry.ownerKey, entry.message.id, null);
      return;
    }
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    queue.active = null;
    pumpOwner(entry.ownerKey);
  }

  function retryCurrentOwner(ownerKey) {
    const queue = ownerQueues.get(ownerKey);
    if (stopping() || !queue) return HANDOFF_NOT_RUN;
    const entry = queue.active;
    if (!entry) return pumpOwner(ownerKey);
    if (!entry.settleFailed) return HANDOFF_NOT_RUN;
    if (!entry.failedRead?.restart) {
      entry.failedRead = null;
      return finishOwner(entry, true);
    }
    const current = getWorkMessage(entry.message.id);
    const sameCustody = current?.state === MESSAGE_STATES.ACCEPTED && sameQueueBinding(current, entry.queueMessage);
    entry.failedRead = null;
    entry.settleFailed = false;
    queue.active = null;
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    if (sameCustody && !entry.signal?.aborted) {
      entry.started = false;
      queueEntry(queue, entry);
    } else {
      entry.resolve({ status: 'stopped', message: current ?? null });
    }
    return pumpOwner(ownerKey);
  }

  function releaseAcknowledged(messageId) {
    const message = getWorkMessage(messageId);
    if (!message || !hasCurrentNativeAcknowledgment(message) || !ownerCanAdvance(messageId)) return false;
    const ownerKey = nativeOwnerKey(message);
    const queue = ownerQueues.get(ownerKey);
    if (!queue) return false;
    if (queue.active?.message.id === messageId) {
      const active = queue.active;
      if (active.settleFailed) return false;
      active.dispatchBlocked = false;
      finishOwner(active);
      return queue.active !== active;
    }
    if (!queue.blockedMessageId && waitingOwners.get(ownerKey)?.messageId === messageId) {
      pumpOwner(ownerKey);
      return true;
    }
    if (queue.blockedMessageId !== messageId) return false;
    queue.blockedMessageId = null;
    queue.blockedReason = null;
    pumpOwner(ownerKey);
    return true;
  }

  function releaseHandledWithoutPostId(messageId) {
    const message = getWorkMessage(messageId);
    if (!message || ![MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST, MESSAGE_STATES.REJECTED].includes(message.state)) return false;
    const queue = ownerQueues.get(nativeOwnerKey(message));
    if (!queue) return false;
    if (queue.active?.message.id === messageId) {
      const activeWork = nativeWork.get(messageId);
      if (activeWork) {
        activeWork.controller?.abort();
        return false;
      }
      if (queue.active.failedRead?.restart) queue.active.resolve({ status: message.state, message });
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

  function cancelQueuedEntry(entry, message = undefined, status = 'stopped') {
    if (entry.started || entry.cancelled) return;
    entry.cancelled = true;
    removeAbortHandler(entry);
    queuedNativeWork.delete(entry.message.id);
    const queue = ownerQueues.get(entry.ownerKey);
    if (queue) {
      queue.entries = queue.entries.filter(item => item !== entry);
      if (!queue.entries.length) {
        stopWatchingOwner(entry.ownerKey);
        if (!queue.active && !queue.blockedMessageId) {
          ownerQueues.delete(entry.ownerKey);
          cancelOwnerRecheck(entry.ownerKey);
        }
      }
    }
    try { if (message === undefined) message = getWorkMessage(entry.message.id); }
    finally { entry.resolve({ status, message: message ?? null }); }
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
      if (!entry.failedRead?.restart || !onUnsettledHold) entry.reject(error);
      return;
    }
    // Often called from the previous run's settle, so a read that throws here releases nothing instead of escaping into it.
    try {
      const startedMessage = state.getMessage(entry.message.id);
      if (startedMessage?.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(startedMessage)) {
        releaseAcknowledged(entry.message.id);
      }
    } catch {}
    Promise.resolve(result).then(entry.resolve, error => {
      if (!entry.failedRead?.restart || !onUnsettledHold) entry.reject(error);
    });
  }

  function pumpOwner(ownerKey) {
    const queue = ownerQueues.get(ownerKey);
    if (!queue) return;
    if (queue.blockedMessageId) {
      return watchBlockedOwner(ownerKey, queue.blockedMessageId, null);
    }
    if (queue.active) return;
    let blocker;
    for (const entry of [...queue.entries]) {
      if (entry.cancelled || entry.signal?.aborted) {
        cancelQueuedEntry(entry);
        continue;
      }
      let earlier;
      try {
        const { message: current, setAside } = readWorkMessage(entry.message.id);
        if (!current || !sameQueueBinding(current, entry.queueMessage) || ownerMessageIsTerminal(current)) {
          cancelQueuedEntry(entry, current ?? null, setAside ? MESSAGE_SET_ASIDE : undefined);
          continue;
        }
        if (unreadyThreadHold(state, current)) {
          cancelQueuedEntry(entry, current, 'binding-not-ready');
          continue;
        }
        if (current.state === MESSAGE_STATES.ACCEPTED && holdsDispatch?.(current)) {
          blocker ??= current;
          continue;
        }
        // Recovery can own an earlier durable row before it has an entry in this queue.
        earlier = blockingEarlierOwnerMessage(current);
      } catch (error) {
        if (onUnsettledHold) {
          scheduleOwnerRecheck(ownerKey, error);
          return;
        }
      }
      if (earlier) {
        blocker ??= earlier.message;
        if (!earlier.scope.threadId) break;
        continue;
      }
      stopWatchingOwner(ownerKey);
      queue.entries.splice(queue.entries.indexOf(entry), 1);
      queue.active = entry;
      startOwnerEntry(entry);
      return;
    }
    if (blocker) return watchBlockedOwner(ownerKey, blocker.id,
      blocker.state === MESSAGE_STATES.UNCERTAIN ? blocker : null);
    stopWatchingOwner(ownerKey);
    ownerQueues.delete(ownerKey);
    cancelOwnerRecheck(ownerKey);
  }

  function existingNativeWork(message, awaitExisting) {
    releaseReadyOwnerBlock(message);
    const existing = nativeWork.get(message.id)?.promise;
    if (existing) return awaitExisting ? existing : Promise.resolve({ status: 'observing', message: getWorkMessage(message.id) });
    const queued = queuedNativeWork.get(message.id);
    if (!queued) return null;
    if (message.provider && message.nativeId && !sameQueueBinding(queued.queueMessage, message)) {
      const current = getWorkMessage(message.id);
      if (current && !sameQueueBinding(queued.queueMessage, current)) {
        cancelQueuedEntry(queued, current);
        pumpOwner(queued.ownerKey);
        return null;
      }
    }
    return awaitExisting ? queued.promise : Promise.resolve({ status: 'observing', message: getWorkMessage(message.id) });
  }

  function activeDeliveryPredecessors(message) {
    const work = [];
    for (const [id, active] of nativeWork) {
      if (id === message.id || active.message.channelId !== deliveryRouteId(message)) continue;
      const earlier = getWorkMessage(id);
      if (earlier && sameQueueBinding(earlier, message) && deliveryRouteId(earlier) === deliveryRouteId(message) &&
          compareRecoveryCandidates(earlier, message) < 0) work.push(active.promise);
    }
    return work;
  }

  function enqueueOwnerWork(message, signal, starter, awaitExisting = true, returnWhenQueued = false) {
    const existing = existingNativeWork(message, awaitExisting);
    if (existing) return existing;
    const ownerKey = nativeOwnerKey(message);
    const stored = readWorkMessage(message.id);
    if (stored.setAside) return Promise.resolve({ status: MESSAGE_SET_ASIDE, message: null });
    const queue = ownerQueueFor(ownerKey);
    const queueMessage = stored.message || message;
    const dispatchBlocked = queue.blockedReason === 'not_submitted';
    const failedRead = queue.active?.settleFailed ? queue.active.failedRead : null;
    const ownsHold = queue.blockedMessageId === message.id;
    if (queue.blockedMessageId && (!failedRead || ownsHold && !failedRead.restart) &&
      ownerBindingReady(queue.blockedMessageId) && ownerCanAdvance(queue.blockedMessageId) &&
      (!dispatchBlocked || ownsHold)) {
      if (queue.active?.message.id === queue.blockedMessageId) queue.active = null;
      queue.blockedMessageId = null;
      queue.blockedReason = null;
    }
    if (queue.active?.settleFailed && ownsHold) {
      return awaitExisting ? queue.active.promise : Promise.resolve({ status: 'observing', message: queueMessage });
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
    queueEntry(queue, entry);
    pumpOwner(ownerKey);
    return returnWhenQueued ? Promise.resolve({ status: 'observing', message: getWorkMessage(message.id) }) : promise;
  }

  function queueEntry(queue, entry) {
    queue.entries.push(entry);
    queue.entries.sort(compareOwnerEntries);
    queuedNativeWork.set(entry.message.id, entry);
    if (entry.signal) {
      entry.onAbort = guardListener('queued owner work abort', () => cancelQueuedEntry(entry));
      if (entry.signal.aborted) entry.onAbort();
      else entry.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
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
    const releasePassSignal = () => signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const work = Promise.resolve().then(() => {
      if (controller.signal.aborted) return { status: 'stopped', message: null };
      return workFactory(controller.signal, stopController.signal, releasePassSignal);
    });
    const tracked = trackNativeWork(message, work, onSettled);
    const entry = nativeWork.get(message.id);
    if (entry?.promise === tracked) Object.assign(entry, { controller, stopController });
    tracked.finally(releasePassSignal).catch(() => {});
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
    resendApprovals.clear();
    for (const ownerKey of ownerRechecks.keys()) cancelOwnerRecheck(ownerKey);
    ownerRechecks.clear();
    for (const ownerKey of waitingOwners.keys()) stopWatchingOwner(ownerKey);
    releaseCommitObserver();
    for (const entry of nativeWork.values()) {
      entry.controller?.abort();
      entry.stopController?.abort();
    }
    for (const entry of queuedNativeWork.values()) cancelQueuedOnStop(entry);
    for (const { active } of ownerQueues.values()) {
      if (active?.failedRead?.restart) active.resolve({ status: 'stopped', message: null });
    }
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
          ? { status: 'stopped', message: getWorkMessage(message.id) }
          : startAccepted(message, signal, options),
        () => ({ status: 'stopped', message: getWorkMessage(message.id) })
      );
    }
    return startAccepted(message, signal, options);
  }

  return {
    activeDeliveryPredecessors,
    abortNativeWork,
    enqueueOwnerWork,
    existingNativeWork,
    hasCurrentNativeAcknowledgment,
    holdOnReadFailure,
    observeResendApprovals,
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
