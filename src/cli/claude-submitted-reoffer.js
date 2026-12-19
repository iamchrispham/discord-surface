'use strict';

const { randomUUID } = require('node:crypto');
const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../discord/recovery-handoff');
const { compactReofferAttempt } = require('../state/store-compaction');
const { readStoreVersion } = require('../state/read-version');
const { LISTENER_CAPABILITIES } = require('../../dist/claude/listener-capabilities');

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

function savedStep(value) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, MAX_BACKOFF_STEP) : 0;
}

function receiptRetryDue(receipt, detail, step, clockId, bootWall) {
  const timestamp = Date.parse(receipt.created_at);
  if (!Number.isFinite(timestamp)) return 0;
  const finished = Number.isFinite(detail.finishedAtMs) ? detail.finishedAtMs : timestamp;
  const anchored = detail.clockId === clockId ? finished : Math.min(finished, bootWall);
  return anchored + retryDelay(step);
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
  let latestAttempt;
  let addressRefusals = 0;
  let addressRetryDue = 0;
  const superseded = [];
  for (const receipt of history) {
    const detail = receiptDetail(receipt, message);
    if (!detail) continue;
    const sameListener = detail.listenerInstanceId === listener;
    if (receipt.kind === REOFFER_RECEIPT_KINDS.ATTEMPT) {
      latestAttempt = detail;
      addressRefusals = 0;
      addressRetryDue = 0;
      if (!sameListener) continue;
      if (pending) return null;
      pending = receipt.id;
      noWrites = Math.max(noWrites, savedStep(detail.noWrites));
      continue;
    }
    if ((detail.outcome === OUTCOMES.UNCERTAIN && detail.verifiedAfterPost === listener) ||
        ([OUTCOMES.SUBMITTED, OUTCOMES.SUPPRESSED].includes(detail.outcome) && detail.recipientListenerInstanceId === listener)) {
      return null;
    }
    if (detail.outcome === OUTCOMES.NO_WRITE && detail.addressRefused === true &&
        latestAttempt?.listenerInstanceId === detail.listenerInstanceId) {
      addressRefusals = nextStep(savedStep(latestAttempt.addressRefusals));
      addressRetryDue = receiptRetryDue(receipt, detail, addressRefusals, clockId, bootWall);
    }
    if (!sameListener || !pending) continue;
    if (detail.outcome !== OUTCOMES.NO_WRITE) return null;
    superseded.push(pending, receipt.id);
    pending = undefined;
    // A stop is not a refusal, so the offer is owed again at once.
    if (detail.stopped === true) continue;
    noWrites = nextStep(noWrites);
    due = receiptRetryDue(receipt, detail, noWrites, clockId, bootWall);
  }
  return pending ? null : { noWrites, due: Math.max(due, addressRetryDue), superseded, addressRefusals };
}

function sameBinding(current, expected) {
  return current?.active && current.channelId === expected.channelId && current.provider === expected.provider &&
    current.nativeId === expected.nativeId && current.generation === expected.generation &&
    current.endpoint === expected.endpoint && current.workspace === expected.workspace;
}

function submittedCandidate(state, message) {
  if (message?.state !== MESSAGE_STATES.SUBMITTED || message.provider !== PROVIDERS.CLAUDE ||
      state.hasNativeAcknowledgment(message)) return null;
  const route = state.currentMessageBinding(message);
  if (!route.current) return null;
  return { message, route };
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
  const stopController = new AbortController();
  let candidateSnapshot;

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
      const listenerInstanceId = verifiedInstanceId(proof?.listenerInstanceId);
      return listenerInstanceId ? {
        listenerInstanceId,
        honorsOfferAddress: proof.capabilities?.includes(LISTENER_CAPABILITIES.addressedOffer) === true
      } : null;
    } catch { return null; }
  }

  function candidatesByChannel(state) {
    let version;
    try { version = readStoreVersion(state.db); } catch {}
    if (version !== undefined && candidateSnapshot?.state === state && candidateSnapshot.version === version) {
      return candidateSnapshot.byChannel;
    }
    candidateSnapshot = undefined;
    const byChannel = new Map();
    for (const row of state.recoveryCandidates()) {
      const current = submittedCandidate(state, row);
      if (!current) continue;
      const channel = current.route.binding.channelId;
      if (!byChannel.has(channel)) byChannel.set(channel, []);
      byChannel.get(channel).push(row.id);
    }
    if (version !== undefined) candidateSnapshot = { state, version, byChannel };
    return byChannel;
  }

  async function sweep(context) {
    let due = Infinity;
    let blocked = false;
    let firstError;
    const defer = time => { due = Math.min(due, time); };
    const block = error => { blocked = true; firstError ??= error; };
    const { gateway, handedOver, isTransportReady = () => true } = context;
    const state = gateway?.state;
    const stopRequested = () => stopping(context);

    async function offer(binding, messageId, { listenerInstanceId, honorsOfferAddress }) {
      const evidence = offerEvidence(state, { ...binding, id: messageId }, listenerInstanceId, clockId, bootWall);
      if (!evidence) return;
      const candidate = submittedCandidate(state, state.getMessage(messageId));
      if (!candidate || stopRequested()) return;
      const { message, route } = candidate;
      const original = verifiedInstanceId(state.submittedListenerInstanceId(message));
      const sameWake = verifiedInstanceId(handedOver.get(messageId));
      if (listenerInstanceId === original || listenerInstanceId === sameWake) return;
      if (evidence.due > now()) {
        defer(evidence.due);
        return;
      }
      if (!sameBinding(route.binding, binding) || !route.ready || !isTransportReady()) {
        block();
        return;
      }

      const detail = {
        nativeId: binding.nativeId, generation: binding.generation, listenerInstanceId,
        ...(evidence.addressRefusals ? { addressRefusals: evidence.addressRefusals } : {})
      };
      if (evidence.superseded.length) {
        compactReofferAttempt(state, messageId, { ...detail, noWrites: evidence.noWrites }, evidence.superseded);
      } else {
        state.receipt(messageId, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
      }
      let result;
      try {
        result = await gateway.providers.claude.dispatch(message, {
          alreadyHandedTo: sameWake || listenerInstanceId, offerTarget: listenerInstanceId, repeatOffer: true,
          stopSignal: stopController.signal
        });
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
      const addressRefused = outcome === OUTCOMES.NO_WRITE && result?.offerAddressRefused === true;
      const stoppedBeforeWrite = outcome === OUTCOMES.NO_WRITE && result?.stopped === true;
      const listenerAfterPost = outcome === OUTCOMES.UNCERTAIN && !honorsOfferAddress && !stopRequested()
        ? await probe(binding)
        : null;
      const verifiedAfterPost = listenerAfterPost && !listenerAfterPost.honorsOfferAddress
        ? listenerAfterPost.listenerInstanceId
        : undefined;
      saveOutcome = () => state.receipt(messageId, REOFFER_RECEIPT_KINDS.OUTCOME, {
        ...detail, outcome, recipientListenerInstanceId, verifiedAfterPost, finishedAtMs, clockId,
        ...(addressRefused ? { addressRefused } : {}),
        ...(stoppedBeforeWrite ? { stopped: true } : {})
      });
      saveOutcome();
      saveOutcome = undefined;
      if (outcome === OUTCOMES.NO_WRITE && !stoppedBeforeWrite) {
        const retryStep = addressRefused ? Math.max(evidence.addressRefusals, evidence.noWrites) : evidence.noWrites;
        defer(finishedAtMs + retryDelay(nextStep(retryStep)));
      }
    }

    try {
      if (stopRequested()) return;
      if (saveOutcome) {
        saveOutcome();
        saveOutcome = undefined;
      }
      if (!state || typeof state.listBindings !== 'function' || typeof gateway?.providers?.claude?.dispatch !== 'function') return;
      const byChannel = candidatesByChannel(state);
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
    pending = { ...context, handedOver };
    running ??= Promise.resolve().then(drain);
    return running;
  }

  function stop() {
    stopped = true;
    stopController.abort();
    pending = undefined;
    candidateSnapshot = undefined;
    clearTimer();
    return running;
  }

  return { run, stop, wait: () => running };
}

module.exports = { createClaudeSubmittedReoffer, REOFFER_OUTCOMES: OUTCOMES, REOFFER_RECEIPT_KINDS };
