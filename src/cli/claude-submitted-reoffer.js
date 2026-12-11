const { MESSAGE_STATES, PROVIDERS } = require('../state');

const REOFFER_RECEIPT_KINDS = Object.freeze({
  ATTEMPT: 'claude-reoffer-attempt',
  OUTCOME: 'claude-reoffer-outcome'
});

const DISPATCH_OUTCOMES = Object.freeze({ submitted: 'submitted', not_submitted: 'not_submitted', uncertain: 'uncertain' });
const POST_OUTCOMES = Object.freeze({ deferred: 'deferred', duplicateSuppressed: 'duplicate_suppressed' });
const LISTENER_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RETRY_DELAY_MS = 1000;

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
  if (typeof recipientListenerInstanceId === 'string' && LISTENER_INSTANCE_ID.test(recipientListenerInstanceId)) {
    posted.add(attemptKey(messageId, { ...detail, listenerInstanceId: recipientListenerInstanceId }));
  }
}

function reofferReceipts(state) {
  const attempts = new Map();
  const posted = new Set();
  if (typeof state.listReceiptsOfKind !== 'function') return { attempts, posted };
  for (const receipt of state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.ATTEMPT)) {
    const detail = receiptDetail(receipt);
    if (detail) attempts.set(attemptKey(receipt.discord_id, detail), { id: receipt.id, retryAt: Infinity });
  }
  // An unreadable outcome must never reopen an attempt or stop an unrelated offer.
  for (const receipt of state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.OUTCOME, [])) {
    const detail = receiptDetail(receipt);
    if (!detail) continue;
    const attempt = attempts.get(attemptKey(receipt.discord_id, detail));
    if (attempt && receipt.id > attempt.id) {
      const finishedAt = Date.parse(receipt.created_at);
      attempt.retryAt = detail.outcome === DISPATCH_OUTCOMES.not_submitted && Number.isFinite(finishedAt)
        ? finishedAt + RETRY_DELAY_MS : Infinity;
    }
    if (detail.outcome === DISPATCH_OUTCOMES.submitted || detail.outcome === POST_OUTCOMES.duplicateSuppressed) {
      recordRecipient(posted, receipt.discord_id, detail, detail.recipientListenerInstanceId);
    }
  }
  return { attempts, posted };
}

function createClaudeSubmittedReoffer({ probeClaudeChannel, logger = error => process.stderr.write(`discord-surface: Claude re-offer failed: ${error.message}\n`) } = {}) {
  const verifiedInstances = new Map();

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
    return typeof proof?.listenerInstanceId === 'string' && LISTENER_INSTANCE_ID.test(proof.listenerInstanceId)
      ? proof.listenerInstanceId
      : null;
  }

  function candidates(snapshot, binding) {
    return snapshot.filter(message => message && message.state === MESSAGE_STATES.SUBMITTED &&
      message.channelId === binding.channelId && message.provider === PROVIDERS.CLAUDE &&
      message.nativeId === binding.nativeId && message.generation === binding.generation);
  }

  async function post(state, gateway, binding, message, detail, { attempts, posted }, isStopping, alreadyHandedTo) {
    if (isStopping?.()) return;
    const current = state.getMessage(message.id);
    if (!current || current.state !== MESSAGE_STATES.SUBMITTED) return;
    const route = state.currentMessageBinding(current);
    if (!route.current || route.binding?.endpoint !== binding.endpoint) return;
    if (!route.ready) return POST_OUTCOMES.deferred;
    if (state.hasNativeAcknowledgment(current)) return;
    const key = attemptKey(current.id, detail);
    const attempt = attempts.get(key);
    if (posted.has(key) || attempt?.retryAt === Infinity) return;
    if (!alreadyHandedTo && state.wasSubmittedToListener?.(current, detail.listenerInstanceId)) return;
    if (attempt && Date.now() < attempt.retryAt) return POST_OUTCOMES.deferred;
    state.receipt(current.id, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
    const recorded = { retryAt: Infinity };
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
    state.receipt(current.id, REOFFER_RECEIPT_KINDS.OUTCOME, { ...detail, outcome, recipientListenerInstanceId });
    recordRecipient(posted, current.id, detail, recipientListenerInstanceId);
    if (outcome === DISPATCH_OUTCOMES.not_submitted) {
      recorded.retryAt = Date.now() + RETRY_DELAY_MS;
      return POST_OUTCOMES.deferred;
    }
  }

  async function runBinding(state, gateway, binding, snapshot, receipts, isStopping, handedOver) {
    const listenerInstanceId = await probe(binding);
    if (!listenerInstanceId || isStopping?.()) return;
    const current = state.getBinding(binding.channelId);
    if (!current || !current.active || current.provider !== PROVIDERS.CLAUDE ||
      current.nativeId !== binding.nativeId || current.generation !== binding.generation ||
      current.endpoint !== binding.endpoint) return;
    const previous = verifiedInstances.get(binding.channelId);
    if (previous && previous.nativeId === binding.nativeId && previous.generation === binding.generation &&
      previous.endpoint === binding.endpoint && previous.listenerInstanceId === listenerInstanceId) return;
    const detail = { nativeId: binding.nativeId, generation: binding.generation, listenerInstanceId };
    let deferred = false;
    for (const message of candidates(snapshot, binding)) {
      if (isStopping?.()) return;
      const result = await post(state, gateway, binding, message, detail, receipts, isStopping, handedOver?.get(message.id));
      if (result === POST_OUTCOMES.deferred) deferred = true;
    }
    if (!deferred) {
      // A deferred candidate needs another wake even when the listener is unchanged.
      verifiedInstances.set(binding.channelId, { ...detail, endpoint: binding.endpoint });
    }
  }

  async function run({ gateway, isStopping, handedOver } = {}) {
    const state = gateway?.state;
    if (!state || typeof state.listBindings !== 'function' || typeof gateway?.providers?.claude?.dispatch !== 'function') return;
    if (isStopping?.()) return;
    const snapshot = state.recoveryCandidates();
    const receipts = reofferReceipts(state);
    for (const binding of state.listBindings()) {
      if (isStopping?.()) return;
      if (!binding.active || binding.provider !== PROVIDERS.CLAUDE || !binding.endpoint) continue;
      try {
        await runBinding(state, gateway, binding, snapshot, receipts, isStopping, handedOver);
      } catch (error) {
        logger(error);
      }
    }
  }

  return { run, verifiedInstances };
}

module.exports = { createClaudeSubmittedReoffer, REOFFER_RECEIPT_KINDS };
