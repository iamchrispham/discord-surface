'use strict';

const { randomUUID } = require('node:crypto');
const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../discord/recovery-handoff');
const { compactReofferAttempt } = require('../state/store-compaction');

const REOFFER_RECEIPT_KINDS = Object.freeze({
  ATTEMPT: 'claude-reoffer-attempt',
  OUTCOME: 'claude-reoffer-outcome'
});
const OUTCOMES = Object.freeze({
  SUBMITTED: 'submitted', NO_WRITE: 'not_submitted', UNCERTAIN: 'uncertain', SUPPRESSED: 'duplicate_suppressed'
});
const LISTENER_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BACKOFF_STEP = 1 + Math.ceil(Math.log2(HANDOFF_MAX_DELAY_MS / HANDOFF_INITIAL_DELAY_MS));

function nextStep(step) { return Math.min(step + 1, MAX_BACKOFF_STEP); }
function retryDelay(step) {
  return Math.min(HANDOFF_INITIAL_DELAY_MS * 2 ** (step - 1), HANDOFF_MAX_DELAY_MS);
}

function verifiedInstanceId(value) {
  return typeof value === 'string' && LISTENER_INSTANCE_ID.test(value) ? value : null;
}

function receiptDetail(receipt, message) {
  let detail;
  try { detail = JSON.parse(receipt.detail); } catch { return null; }
  return detail?.nativeId === message.nativeId && detail.generation === message.generation &&
    verifiedInstanceId(detail.listenerInstanceId) ? detail : null;
}

function offerEvidence(state, message, listener, clockId, bootWall) {
  const history = [
    ...state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.ATTEMPT, undefined, message.id),
    ...state.listReceiptsOfKind(REOFFER_RECEIPT_KINDS.OUTCOME, [], message.id)
  ].sort((a, b) => a.id - b.id);
  let pending;
  let noWrites = 0;
  let due = 0;
  const superseded = [];
  for (const receipt of history) {
    const detail = receiptDetail(receipt, message);
    if (!detail) continue;
    const sameListener = detail.listenerInstanceId === listener;
    if (receipt.kind === REOFFER_RECEIPT_KINDS.ATTEMPT) {
      if (!sameListener) continue;
      if (pending) return null;
      pending = receipt.id;
      if (Number.isInteger(detail.noWrites) && detail.noWrites > 0) {
        noWrites = Math.max(noWrites, Math.min(detail.noWrites, MAX_BACKOFF_STEP));
      }
      continue;
    }
    if ((detail.outcome === OUTCOMES.UNCERTAIN && detail.verifiedAfterPost === listener) ||
        ([OUTCOMES.SUBMITTED, OUTCOMES.SUPPRESSED].includes(detail.outcome) && detail.recipientListenerInstanceId === listener)) {
      return null;
    }
    if (!sameListener || !pending) continue;
    if (detail.outcome !== OUTCOMES.NO_WRITE) return null;
    noWrites = nextStep(noWrites);
    superseded.push(pending, receipt.id);
    pending = undefined;
    const timestamp = Date.parse(receipt.created_at);
    const finished = Number.isFinite(detail.finishedAtMs) ? detail.finishedAtMs : timestamp;
    const anchored = detail.clockId === clockId ? finished : Math.min(finished, bootWall);
    due = Number.isFinite(timestamp) ? anchored + retryDelay(noWrites) : 0;
  }
  return pending ? null : { noWrites, due, superseded };
}

function sameBinding(current, expected) {
  return current?.active && current.channelId === expected.channelId && current.provider === expected.provider &&
    current.nativeId === expected.nativeId && current.generation === expected.generation &&
    current.endpoint === expected.endpoint && current.workspace === expected.workspace;
}

function submittedCandidate(state, messageId) {
  const message = state.getMessage(messageId);
  if (message?.state !== MESSAGE_STATES.SUBMITTED || message.provider !== PROVIDERS.CLAUDE ||
      state.hasNativeAcknowledgment(message)) return null;
  const route = state.currentMessageBinding(message);
  if (!route.current) return null;
  return { message, route, original: verifiedInstanceId(state.submittedListenerInstanceId(message)) };
}

function createClaudeSubmittedReoffer({
  probeClaudeChannel, elapsed = () => performance.now(), getGateway,
  logger = error => process.stderr.write(`discord-surface: Claude re-offer failed: ${error.message}\n`)
} = {}) {
  const bootWall = Date.now();
  const bootElapsed = elapsed();
  const clockId = randomUUID();
  const now = () => bootWall + (elapsed() - bootElapsed);
  let blockedTurns = 0;
  let saveOutcome;
  let timer;
  let pending;
  let running;
  let stopped = false;

  const stopping = context => stopped || context.isStopping?.();

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function arm(context, due) {
    if (stopping(context) || !Number.isFinite(due)) return;
    const { gateway, isStopping, isTransportReady } = context;
    const remaining = due - now();
    const delay = remaining > 0 ? Math.ceil(remaining) : HANDOFF_INITIAL_DELAY_MS;
    const handle = scheduleTimeout('submitted Claude re-offer', () => {
      if (timer !== handle) return;
      timer = undefined;
      run({ gateway: getGateway ? getGateway() : gateway, isStopping, isTransportReady });
    }, delay, line => logger(new Error(line)));
    timer = handle;
    timer.unref?.();
  }

  async function probe(binding) {
    try {
      const { nativeId, generation, workspace, endpoint } = binding;
      const proof = await probeClaudeChannel(endpoint, { nativeId, generation, workspace, endpoint });
      return verifiedInstanceId(proof?.listenerInstanceId);
    } catch { return null; }
  }

  async function sweep(context) {
    let due = Infinity;
    let blocked = false;
    let firstError;
    const defer = time => { due = Math.min(due, time); };
    const block = error => { blocked = true; firstError ??= error; };
    const { gateway, ordinary, handedOver, isTransportReady = () => true } = context;
    const state = gateway?.state;
    const stopRequested = () => stopping(context);

    async function offer(binding, messageId, listenerInstanceId) {
      const evidence = offerEvidence(state, { ...binding, id: messageId }, listenerInstanceId, clockId, bootWall);
      if (!evidence) return;
      const candidate = submittedCandidate(state, messageId);
      if (!candidate || stopRequested()) return;
      const { message, route, original } = candidate;
      const sameWake = verifiedInstanceId(handedOver.get(messageId));
      const automatic = Boolean(original || sameWake);
      if ((!automatic && !ordinary) || listenerInstanceId === original || listenerInstanceId === sameWake) return;
      if (evidence.due > now()) {
        if (automatic) defer(evidence.due);
        return;
      }
      if (!sameBinding(route.binding, binding) || !route.ready || !isTransportReady()) {
        if (automatic) block();
        return;
      }

      const detail = { nativeId: binding.nativeId, generation: binding.generation, listenerInstanceId };
      if (evidence.superseded.length) {
        compactReofferAttempt(state, messageId, { ...detail, noWrites: evidence.noWrites }, evidence.superseded);
      } else {
        state.receipt(messageId, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
      }
      let result;
      try {
        result = await gateway.providers.claude.dispatch(message, { alreadyHandedTo: sameWake || listenerInstanceId });
      } catch (error) { block(error); }

      let outcome = OUTCOMES.UNCERTAIN;
      let recipientListenerInstanceId;
      if (result?.status === OUTCOMES.SUBMITTED) {
        outcome = result.duplicateSuppressed ? OUTCOMES.SUPPRESSED : OUTCOMES.SUBMITTED;
        recipientListenerInstanceId = verifiedInstanceId(result.listenerInstanceId);
      } else if (result?.status === OUTCOMES.NO_WRITE) {
        outcome = OUTCOMES.NO_WRITE;
      }
      const finishedAtMs = now();
      const verifiedAfterPost = outcome === OUTCOMES.UNCERTAIN && !stopRequested() ? await probe(binding) : undefined;
      saveOutcome = () => state.receipt(messageId, REOFFER_RECEIPT_KINDS.OUTCOME, {
        ...detail, outcome, recipientListenerInstanceId, verifiedAfterPost, finishedAtMs, clockId
      });
      saveOutcome();
      saveOutcome = undefined;
      if (outcome === OUTCOMES.NO_WRITE && automatic) {
        defer(finishedAtMs + retryDelay(nextStep(evidence.noWrites)));
      }
    }

    try {
      if (stopRequested()) return;
      if (saveOutcome) {
        saveOutcome();
        saveOutcome = undefined;
      }
      if (!state || typeof state.listBindings !== 'function' || typeof gateway?.providers?.claude?.dispatch !== 'function') return;
      const byChannel = new Map();
      for (const row of state.recoveryCandidates()) {
        if (row.state !== MESSAGE_STATES.SUBMITTED || row.provider !== PROVIDERS.CLAUDE) continue;
        const current = submittedCandidate(state, row.id);
        if (!current || (!ordinary && !current.original && !handedOver.has(row.id))) continue;
        const channel = current.route.binding.channelId;
        if (!byChannel.has(channel)) byChannel.set(channel, []);
        byChannel.get(channel).push(row.id);
      }
      if (!byChannel.size) return;
      for (const binding of state.listBindings()) {
        if (stopRequested()) return;
        const messages = byChannel.get(binding.channelId);
        if (!messages || !binding.active || binding.provider !== PROVIDERS.CLAUDE || !binding.endpoint) continue;
        if (!isTransportReady()) return block();
        const listener = await probe(binding);
        if (!listener) {
          block();
          continue;
        }
        for (const id of messages) {
          if (stopRequested()) return;
          try {
            await offer(binding, id, listener);
          } catch (error) {
            block(error);
            if (saveOutcome) return;
          }
        }
      }
    } catch (error) {
      block(error);
    } finally {
      blockedTurns = blocked ? nextStep(blockedTurns) : 0;
      if (blocked) defer(now() + retryDelay(blockedTurns));
      arm(context, due);
      if (firstError) logger(firstError);
    }
  }

  async function drain() {
    try {
      while (pending && !stopping(pending)) {
        const context = pending;
        pending = undefined;
        clearTimer();
        await sweep(context);
      }
    } finally {
      running = undefined;
    }
  }

  function run(context = {}) {
    if (stopping(context)) return;
    const handedOver = pending?.handedOver ?? new Map();
    for (const [id, listener] of context.handedOver ?? []) handedOver.set(id, listener);
    pending = { ...context, ordinary: Boolean(pending?.ordinary || context.ordinary), handedOver };
    running ??= Promise.resolve().then(drain);
    return running;
  }

  function stop() {
    stopped = true;
    pending = undefined;
    clearTimer();
    return running;
  }

  return { run, stop, wait: () => running };
}

module.exports = { createClaudeSubmittedReoffer, REOFFER_RECEIPT_KINDS };
