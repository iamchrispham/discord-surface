const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../discord/recovery-handoff');

const REOFFER_RECEIPT_KINDS = Object.freeze({
  ATTEMPT: 'claude-reoffer-attempt',
  OUTCOME: 'claude-reoffer-outcome'
});

const DISPATCH_OUTCOMES = Object.freeze({ submitted: 'submitted', not_submitted: 'not_submitted', uncertain: 'uncertain' });
const POST_OUTCOMES = Object.freeze({ blocked: 'blocked', deferred: 'deferred', duplicateSuppressed: 'duplicate_suppressed' });
const LISTENER_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_TRIES = 10;

function retryDelay(tries) {
  return Math.min(HANDOFF_INITIAL_DELAY_MS * 2 ** (tries - 1), HANDOFF_MAX_DELAY_MS);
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

function recordRecipient(posted, messageId, detail, recipientListenerInstanceId) {
  if (verifiedInstanceId(recipientListenerInstanceId)) {
    posted.add(attemptKey(messageId, { ...detail, listenerInstanceId: recipientListenerInstanceId }));
  }
}

function reofferReceipts(state) {
  const attempts = new Map();
  const posted = new Set();
  if (typeof state.listReceiptsOfKind !== 'function') return { attempts, posted };
  for (const receipt of state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.ATTEMPT)) {
    const detail = receiptDetail(receipt);
    if (!detail) continue;
    const key = attemptKey(receipt.discord_id, detail);
    const tries = (attempts.get(key)?.tries ?? 0) + 1;
    attempts.set(key, { id: receipt.id, tries, retryAt: Infinity });
  }
  // An unreadable outcome must never reopen an attempt or stop an unrelated offer.
  for (const receipt of state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.OUTCOME, [])) {
    const detail = receiptDetail(receipt);
    if (!detail) continue;
    const attempt = attempts.get(attemptKey(receipt.discord_id, detail));
    if (attempt && receipt.id > attempt.id) {
      const finishedAt = Date.parse(receipt.created_at);
      if (detail.outcome === DISPATCH_OUTCOMES.not_submitted) {
        attempt.retryAt = Number.isFinite(finishedAt) ? finishedAt + retryDelay(attempt.tries) : 0;
      } else {
        attempt.retryAt = Infinity;
      }
    }
    if (detail.outcome === DISPATCH_OUTCOMES.submitted || detail.outcome === POST_OUTCOMES.duplicateSuppressed) {
      recordRecipient(posted, receipt.discord_id, detail, detail.recipientListenerInstanceId);
    }
    if (detail.outcome === DISPATCH_OUTCOMES.uncertain) {
      recordRecipient(posted, receipt.discord_id, detail, detail.verifiedAfterPost);
    }
  }
  return { attempts, posted };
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

  function scheduleRetry({ state, binding, messageId, key, turns, delay, isStopping }) {
    if (isStopping?.() || !requestRetry || !submittedCandidate(state, binding, messageId)) return;
    const retry = { binding, messageId, key, turns, timer: null };
    retries.set(key, retry);
    verifiedInstances.delete(binding.channelId);
    if (turns < MAX_TRIES) {
      retry.timer = scheduleTimeout('submitted Claude re-offer', () => {
        retry.timer = null;
        if (isStopping?.()) return cancelRetry(key);
        requestRetry(retry);
      }, delay, line => logger(new Error(line)));
      retry.timer.unref?.();
    }
  }

  function settleDue(state, due, blocked, isStopping) {
    for (const retry of due) {
      if (retries.get(retry.key) !== retry) continue;
      cancelRetry(retry.key);
      if (blocked) {
        const turns = retry.turns + 1;
        scheduleRetry({ ...retry, state, turns, delay: retryDelay(turns), isStopping });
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

  async function post(state, gateway, binding, message, detail, { attempts, posted }, {
    isStopping, isTransportReady, alreadyHandedTo, startup, timed
  }) {
    if (isStopping?.()) return;
    const candidate = submittedCandidate(state, binding, message.id);
    if (!candidate) return;
    if (!candidate.ready || !isTransportReady()) return POST_OUTCOMES.blocked;
    const current = candidate.message;
    const original = verifiedInstanceId(state.submittedListenerInstanceId?.(current));
    if (startup && !original) return;
    if (!alreadyHandedTo && original === detail.listenerInstanceId) return;
    const key = attemptKey(current.id, detail);
    const attempt = attempts.get(key);
    if (posted.has(key) || attempt?.retryAt === Infinity) return;
    const retry = retries.get(key);
    const turns = Math.max(attempt?.tries ?? 0, retry?.turns ?? 0);
    if (turns >= MAX_TRIES && (startup || timed)) return POST_OUTCOMES.deferred;
    if (retry?.timer) return POST_OUTCOMES.deferred;
    if (attempt && !retry && turns < MAX_TRIES) {
      const remaining = attempt.retryAt - Date.now();
      if (remaining > 0) {
        const delay = Math.min(remaining, retryDelay(attempt.tries));
        scheduleRetry({ state, binding, messageId: current.id, key, delay, turns, isStopping });
        return POST_OUTCOMES.deferred;
      }
    }
    cancelRetry(key);
    state.receipt(current.id, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
    const recorded = { tries: (attempt?.tries ?? 0) + 1, retryAt: Infinity };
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
    recordRecipient(posted, current.id, detail, recipientListenerInstanceId);
    recordRecipient(posted, current.id, detail, verifiedAfterPost);
    if (outcome === DISPATCH_OUTCOMES.not_submitted) {
      recorded.retryAt = Date.now() + retryDelay(recorded.tries);
      const spent = turns + 1;
      scheduleRetry({ state, binding, messageId: current.id, key, delay: retryDelay(spent), turns: spent, isStopping });
      return POST_OUTCOMES.deferred;
    }
  }

  async function runBinding(state, gateway, binding, snapshot, receipts, {
    isStopping, isTransportReady, handedOver, startup, dueByMessage
  }) {
    const messages = candidates(snapshot, binding);
    const listenerInstanceId = isTransportReady() ? await probe(binding) : null;
    if (isStopping?.()) return;
    const bindingMatches = sameBinding(state.getBinding(binding.channelId), binding);
    if (!listenerInstanceId || !bindingMatches) {
      if (dueByMessage) {
        for (const message of messages) settleDue(state, dueByMessage.get(message.id), bindingMatches, isStopping);
      }
      return;
    }
    const previous = verifiedInstances.get(binding.channelId);
    if (!startup && !dueByMessage && previous && previous.nativeId === binding.nativeId && previous.generation === binding.generation &&
      previous.endpoint === binding.endpoint && previous.listenerInstanceId === listenerInstanceId) return;
    const detail = { nativeId: binding.nativeId, generation: binding.generation, listenerInstanceId };
    let deferred = false;
    for (const message of messages) {
      if (isStopping?.()) return;
      const due = dueByMessage?.get(message.id);
      const result = await post(state, gateway, binding, message, detail, receipts, {
        isStopping, isTransportReady, startup, timed: Boolean(due), alreadyHandedTo: handedOver?.get(message.id)
      });
      const blocked = result === POST_OUTCOMES.blocked;
      if (due) settleDue(state, due, blocked, isStopping);
      if (blocked || result === POST_OUTCOMES.deferred) deferred = true;
    }
    if (!startup && !dueByMessage && !deferred) {
      // A deferred candidate needs another wake even when the listener is unchanged.
      verifiedInstances.set(binding.channelId, { ...detail, endpoint: binding.endpoint });
    }
  }

  async function run({ gateway, isStopping, isTransportReady = () => true, handedOver, startup = false, retryTargets } = {}) {
    const state = gateway?.state;
    if (!state || typeof state.listBindings !== 'function' || typeof gateway?.providers?.claude?.dispatch !== 'function') return;
    if (isStopping?.()) return;
    for (const [key, { binding, messageId }] of retries) {
      if (!submittedCandidate(state, binding, messageId)) cancelRetry(key);
    }
    let snapshot;
    let dueByMessage;
    if (retryTargets) {
      const dueMessages = new Map();
      dueByMessage = new Map();
      for (const retry of retryTargets) {
        if (retries.get(retry.key) !== retry) continue;
        const { binding, messageId } = retry;
        const candidate = submittedCandidate(state, binding, messageId);
        if (!candidate) continue;
        dueMessages.set(messageId, candidate.message);
        const due = dueByMessage.get(messageId) ?? [];
        due.push(retry);
        dueByMessage.set(messageId, due);
      }
      if (!dueMessages.size) return;
      snapshot = [...dueMessages.values()];
    } else {
      snapshot = state.recoveryCandidates();
    }
    const receipts = reofferReceipts(state);
    for (const binding of state.listBindings()) {
      if (isStopping?.()) return;
      if (!binding.active || binding.provider !== PROVIDERS.CLAUDE || !binding.endpoint) continue;
      if (dueByMessage && !snapshot.some(message =>
        dueByMessage.get(message.id).some(retry => sameBinding(binding, retry.binding)))) continue;
      try {
        await runBinding(state, gateway, binding, snapshot, receipts, { isStopping, isTransportReady, handedOver, startup, dueByMessage });
      } catch (error) {
        logger(error);
      }
    }
  }

  function stop() {
    for (const key of retries.keys()) cancelRetry(key);
  }

  return { run, stop, verifiedInstances };
}

module.exports = { createClaudeSubmittedReoffer, REOFFER_RECEIPT_KINDS };
