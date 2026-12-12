const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../discord/recovery-handoff');

const REOFFER_RECEIPT_KINDS = Object.freeze({
  ATTEMPT: 'claude-reoffer-attempt',
  OUTCOME: 'claude-reoffer-outcome',
  REPLACED: 'claude-reoffer-listener-replaced'
});

const DISPATCH_OUTCOMES = Object.freeze({ submitted: 'submitted', not_submitted: 'not_submitted', uncertain: 'uncertain' });
const POST_OUTCOMES = Object.freeze({ blocked: 'blocked', deferred: 'deferred', duplicateSuppressed: 'duplicate_suppressed' });
const LISTENER_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_NO_WRITE_OFFERS = 10;

function retryDelay(step) {
  return Math.min(HANDOFF_INITIAL_DELAY_MS * 2 ** (step - 1), HANDOFF_MAX_DELAY_MS);
}

function verifiedInstanceId(value) {
  return typeof value === 'string' && LISTENER_INSTANCE_ID.test(value) ? value : null;
}

function attemptKey(messageId, detail) {
  return JSON.stringify([messageId, detail.nativeId, detail.generation, detail.listenerInstanceId]);
}

function receiptDetail(receipt) {
  if (!receipt.discord_id) return null;
  let detail;
  try { detail = typeof receipt.detail === 'string' ? JSON.parse(receipt.detail) : receipt.detail; }
  catch { return null; }
  return typeof detail?.nativeId === 'string' && typeof detail.listenerInstanceId === 'string' ? detail : null;
}

function recordRecipient(closed, messageId, detail, recipientListenerInstanceId) {
  if (verifiedInstanceId(recipientListenerInstanceId)) {
    const key = attemptKey(messageId, { ...detail, listenerInstanceId: recipientListenerInstanceId });
    closed.add(key);
    return key;
  }
}

function reofferReceipts(state) {
  const attempts = new Map();
  const closed = new Set();
  if (typeof state.listReceiptsOfKind !== 'function') return { attempts, closed };
  // An unreadable outcome must never reopen an attempt or stop an unrelated offer.
  const history = [
    ...state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.ATTEMPT),
    ...state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.OUTCOME, []),
    ...state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.REPLACED)
  ].sort((a, b) => a.id - b.id);
  for (const receipt of history) {
    const detail = receiptDetail(receipt);
    if (!detail) continue;
    const messageId = receipt.discord_id;
    const key = attemptKey(messageId, detail);
    if (receipt.kind === REOFFER_RECEIPT_KINDS.REPLACED) {
      closed.add(key);
      continue;
    }
    const attempt = attempts.get(key);
    if (receipt.kind === REOFFER_RECEIPT_KINDS.ATTEMPT) {
      attempts.set(key, { messageId, detail, failedOffers: attempt?.failedOffers ?? 0, retryAt: Infinity, pending: true });
      continue;
    }
    if (attempt?.pending) {
      attempt.pending = false;
      const finishedAt = Date.parse(receipt.created_at);
      if (detail.outcome === DISPATCH_OUTCOMES.not_submitted) {
        attempt.failedOffers += 1;
        attempt.retryAt = Number.isFinite(finishedAt) ? finishedAt + retryDelay(attempt.failedOffers) : 0;
      } else {
        closed.add(key);
      }
    }
    if (detail.outcome === DISPATCH_OUTCOMES.submitted || detail.outcome === POST_OUTCOMES.duplicateSuppressed) {
      recordRecipient(closed, receipt.discord_id, detail, detail.recipientListenerInstanceId);
    }
    if (detail.outcome === DISPATCH_OUTCOMES.uncertain) {
      recordRecipient(closed, receipt.discord_id, detail, detail.verifiedAfterPost);
    }
  }
  return { attempts, closed };
}

function sameBinding(current, expected) {
  return current?.active && current.channelId === expected?.channelId && current.provider === PROVIDERS.CLAUDE &&
    current.nativeId === expected.nativeId && current.generation === expected.generation && current.endpoint === expected.endpoint;
}

function submittedCandidate(state, binding, messageId) {
  const message = state.getMessage(messageId);
  if (message?.state !== MESSAGE_STATES.SUBMITTED) return null;
  const route = state.currentMessageBinding(message);
  if (!route.current || !sameBinding(route.binding, binding) || state.hasNativeAcknowledgment(message)) return null;
  return { message, ready: route.ready };
}

function createClaudeSubmittedReoffer({ probeClaudeChannel, requestRetry, logger = error => process.stderr.write(`discord-surface: Claude re-offer failed: ${error.message}\n`) } = {}) {
  const verifiedInstances = new Map();
  const retries = new Map();

  function cancelRetry(key) {
    const retry = retries.get(key);
    if (retry?.timer) clearTimeout(retry.timer);
    retries.delete(key);
  }

  function scheduleRetry(retry, delay, isStopping) {
    if (isStopping?.() || !requestRetry || retry.timer) return;
    verifiedInstances.delete(retry.binding.channelId);
    retry.timer = scheduleTimeout('submitted Claude re-offer', () => {
      retry.timer = null;
      if (isStopping?.()) return cancelRetry(retry.key);
      requestRetry(retry);
    }, delay, line => logger(new Error(line)));
    retry.timer.unref?.();
  }

  function retainBlocked(retry, isStopping) {
    if (retries.get(retry.key) !== retry || retry.timer || isStopping?.()) return;
    retry.step += 1;
    scheduleRetry(retry, retryDelay(retry.step), isStopping);
  }

  function restoreRetries(state, snapshot, bindings, { attempts, closed }, selected, isStopping) {
    const submitted = new Map(snapshot.filter(message => message?.state === MESSAGE_STATES.SUBMITTED)
      .map(message => [message.id, message]));
    const byChannel = new Map(bindings.map(binding => [binding.channelId, binding]));
    for (const [key, { messageId, detail, failedOffers, retryAt }] of attempts) {
      if (retryAt === Infinity || closed.has(key) || retries.has(key) || !verifiedInstanceId(detail.listenerInstanceId)) continue;
      const message = submitted.get(messageId);
      if (message?.nativeId !== detail.nativeId || message.generation !== detail.generation) continue;
      const binding = byChannel.get(message.channelId);
      if (!binding || !submittedCandidate(state, binding, messageId)) continue;
      if (state.submittedListenerInstanceId?.(message) === detail.listenerInstanceId) continue;
      const retry = { binding, messageId, key, detail, step: failedOffers, timer: null };
      retries.set(key, retry);
      selected.add(retry);
      const remaining = Math.min(retryAt - Date.now(), retryDelay(failedOffers));
      if (failedOffers < MAX_NO_WRITE_OFFERS && remaining > 0) scheduleRetry(retry, remaining, isStopping);
    }
  }

  function retireReplaced(state, binding, listenerInstanceId, closed) {
    for (const retry of retries.values()) {
      if (!sameBinding(binding, retry.binding) || retry.detail.listenerInstanceId === listenerInstanceId) continue;
      try {
        state.receipt(retry.messageId, REOFFER_RECEIPT_KINDS.REPLACED, retry.detail);
        closed.add(retry.key);
        cancelRetry(retry.key);
      } catch (error) {
        logger(error);
      }
    }
  }

  async function probe(binding) {
    let proof;
    try {
      proof = await probeClaudeChannel(binding.endpoint, {
        nativeId: binding.nativeId,
        generation: binding.generation,
        workspace: binding.workspace,
        endpoint: binding.endpoint
      });
    } catch (error) {
      return null;
    }
    return verifiedInstanceId(proof?.listenerInstanceId);
  }

  function candidates(snapshot, binding) {
    return snapshot.filter(message => message && message.state === MESSAGE_STATES.SUBMITTED &&
      message.channelId === binding.channelId && message.provider === PROVIDERS.CLAUDE &&
      message.nativeId === binding.nativeId && message.generation === binding.generation);
  }

  async function post(state, gateway, binding, message, detail, { attempts, closed }, {
    isStopping, isTransportReady, alreadyHandedTo, startup, key
  }) {
    if (isStopping?.()) return;
    const candidate = submittedCandidate(state, binding, message.id);
    if (!candidate) return cancelRetry(key);
    const current = candidate.message;
    const retry = retries.get(key);
    const original = verifiedInstanceId(state.submittedListenerInstanceId?.(current));
    if (!alreadyHandedTo && original === detail.listenerInstanceId) return cancelRetry(key);
    if (startup && !original && !retry) return;
    const attempt = attempts.get(key);
    if (closed.has(key) || attempt?.retryAt === Infinity) return cancelRetry(key);
    if (retry?.timer) return POST_OUTCOMES.deferred;
    if (!candidate.ready || !isTransportReady()) return POST_OUTCOMES.blocked;
    state.receipt(current.id, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
    cancelRetry(key);
    const recorded = { failedOffers: attempt?.failedOffers ?? 0, retryAt: Infinity };
    attempts.set(key, recorded);
    let outcome = DISPATCH_OUTCOMES.uncertain;
    let recipientListenerInstanceId;
    try {
      const result = await gateway.providers.claude.dispatch(current, {
        alreadyHandedTo: alreadyHandedTo || detail.listenerInstanceId
      });
      if (result?.status === DISPATCH_OUTCOMES.submitted) {
        outcome = result.duplicateSuppressed ? POST_OUTCOMES.duplicateSuppressed : result.status;
        recipientListenerInstanceId = result.listenerInstanceId;
      } else if (result?.status === DISPATCH_OUTCOMES.not_submitted) {
        outcome = result.status;
      }
    } catch (error) {
      logger(error);
    }
    const verifiedAfterPost = outcome === DISPATCH_OUTCOMES.uncertain ? await probe(binding) : undefined;
    state.receipt(current.id, REOFFER_RECEIPT_KINDS.OUTCOME, { ...detail, outcome, recipientListenerInstanceId, verifiedAfterPost });
    const recipient = recordRecipient(closed, current.id, detail, recipientListenerInstanceId ?? verifiedAfterPost);
    if (recipient) cancelRetry(recipient);
    if (outcome === DISPATCH_OUTCOMES.not_submitted) {
      recorded.failedOffers += 1;
      const step = Math.max(retry?.step ?? 0, recorded.failedOffers - 1) + 1;
      const delay = retryDelay(step);
      recorded.retryAt = Date.now() + delay;
      if (isStopping?.()) return;
      const next = { binding, messageId: current.id, key, detail, step, timer: null };
      retries.set(key, next);
      if (recorded.failedOffers < MAX_NO_WRITE_OFFERS) scheduleRetry(next, delay, isStopping);
      if (!submittedCandidate(state, binding, current.id)) cancelRetry(key);
      return POST_OUTCOMES.deferred;
    }
  }

  async function runBinding(state, gateway, binding, snapshot, receipts, {
    isStopping, isTransportReady, handedOver, startup, byMessage, timed
  }) {
    const messages = candidates(snapshot, binding);
    const listenerInstanceId = isTransportReady() ? await probe(binding) : null;
    if (isStopping?.()) return;
    const bindingMatches = sameBinding(state.getBinding(binding.channelId), binding);
    const detail = bindingMatches && listenerInstanceId
      ? { nativeId: binding.nativeId, generation: binding.generation, listenerInstanceId }
      : null;
    if (detail) retireReplaced(state, binding, listenerInstanceId, receipts.closed);
    const previous = verifiedInstances.get(binding.channelId);
    if (detail && !startup && !timed && !messages.some(message => byMessage.has(message.id)) &&
      previous && previous.nativeId === binding.nativeId && previous.generation === binding.generation &&
      previous.endpoint === binding.endpoint && previous.listenerInstanceId === listenerInstanceId) return;
    let deferred = false;
    for (const message of messages) {
      if (isStopping?.()) return;
      const entries = byMessage.get(message.id) ?? [];
      if (!bindingMatches) {
        for (const retry of entries) cancelRetry(retry.key);
        continue;
      }
      const key = detail && attemptKey(message.id, detail);
      if (detail && (!timed || entries.some(retry => retry.key === key && retries.get(key) === retry))) {
        try {
          const result = await post(state, gateway, binding, message, detail, receipts, {
            isStopping, isTransportReady, startup, key, alreadyHandedTo: handedOver?.get(message.id)
          });
          if (result === POST_OUTCOMES.blocked || result === POST_OUTCOMES.deferred) deferred = true;
        } catch (error) {
          deferred = true;
          logger(error);
        }
      }
    }
    if (detail && !startup && !timed && !deferred) {
      // A deferred candidate needs another wake even when the listener is unchanged.
      verifiedInstances.set(binding.channelId, { ...detail, endpoint: binding.endpoint });
    }
  }

  async function run({ gateway, isStopping, isTransportReady = () => true, handedOver, startup = false, retryTargets } = {}) {
    const selected = new Set(retryTargets ?? retries.values());
    try {
      const state = gateway?.state;
      if (!state || typeof state.listBindings !== 'function' || typeof gateway?.providers?.claude?.dispatch !== 'function') return;
      if (isStopping?.()) return;
      const receipts = reofferReceipts(state);
      for (const [key, { binding, messageId }] of retries) {
        if (receipts.closed.has(key) || receipts.attempts.get(key)?.retryAt === Infinity ||
          !submittedCandidate(state, binding, messageId)) cancelRetry(key);
      }
      const bindings = state.listBindings()
        .filter(binding => binding.active && binding.provider === PROVIDERS.CLAUDE && binding.endpoint);
      const snapshot = retryTargets ? [] : state.recoveryCandidates();
      if (!retryTargets) restoreRetries(state, snapshot, bindings, receipts, selected, isStopping);
      const byMessage = new Map();
      for (const retry of selected) {
        if (retries.get(retry.key) !== retry || (retryTargets && retry.timer)) continue;
        const { messageId } = retry;
        const entries = byMessage.get(messageId) ?? [];
        if (retryTargets && !entries.length) snapshot.push(state.getMessage(messageId));
        entries.push(retry);
        byMessage.set(messageId, entries);
      }
      if (retryTargets && !byMessage.size) return;
      for (const binding of bindings) {
        if (isStopping?.()) return;
        if (retryTargets && !snapshot.some(message => message?.channelId === binding.channelId)) continue;
        try {
          await runBinding(state, gateway, binding, snapshot, receipts, {
            isStopping, isTransportReady, handedOver, startup, byMessage, timed: Boolean(retryTargets)
          });
        } catch (error) {
          logger(error);
        }
      }
    } finally {
      // A committed attempt replaces its entry. An untouched entry still needs its turn.
      for (const retry of selected) retainBlocked(retry, isStopping);
    }
  }

  function stop() {
    for (const key of retries.keys()) cancelRetry(key);
  }

  return { run, stop, verifiedInstances };
}

module.exports = { createClaudeSubmittedReoffer, REOFFER_RECEIPT_KINDS };
