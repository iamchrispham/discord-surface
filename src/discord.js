const { createLiveCheckpointHandlers } = require('./discord/live-checkpoint');
const { createLiveAttachmentRecoveryHandlers } = require('./discord/live-attachment-recovery');
const { createPendingReconciliationHandlers } = require('./discord/pending-reconciliation');
const { createTransportRecoveryWaiter } = require('./discord/transport-recovery-waiter');
const { createTransportRecoveryHandlers } = require('./discord/transport-recovery');
const { createRefusedThreadRecovery } = require('./discord/refused-thread-recovery');
const { createThreadDeadlineRetry } = require('./discord/thread-deadline-retry');
const { createTownHallHoldRecovery } = require('./discord/town-hall-hold-recovery');
const { createOperatorTownHall } = require('./discord/operator-town-hall');
const { discoverPendingThreads, needsThreadDiscovery, skipThreadDiscovery } = require('./discord/startup-thread-enrollment');
const { createReconnectThreadDiscovery } = require('./discord/reconnect-thread-discovery');
const { withRateLimitWait, withRequestSignal } = require('./discord/rate-limit-wait');
const path = require('node:path');
const {
  AGENT_ATTACHMENT_RECOVERY_KINDS,
  fetchAgentAttachment,
  normalizeAgentMessage
} = require('./agent-attachment');
const fs = require('node:fs');
const { ACK_WAITING, acknowledgmentCommand, createAcknowledgmentDelivery, waitForAcknowledgment, watchAcknowledgments } = require('./acknowledgment');
const { CODEX_VALIDATION_KINDS, agentCompletionCommand, watcherNoticeCompletionCommand, ClaudeProvider, CodexProvider, probeClaudeChannel, validateCodexSessionIdentityAsync, waitForReply } = require('./native');
const { BindingError, DISPATCH_OUTCOMES, MESSAGE_STATES, READINESS, RECOVERY_LIMITS, UnresolvedWorkError } = require('./state');
const { CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX } = require('./ordinary/constants');
const { conductorMarkerMatches } = require('./topic');
const { discordAttachmentInputs } = require('./attachments');
const { captureForwarded } = require('./forwarded-message');
const { voiceMessageFromDiscordMessage } = require('./voice-message');
const { readForwardedPage } = require('./discord/forwarded-history');
const { openRegularFile, readDirectPostFileSnapshot } = require('./direct-post-file');
const { assertPublicThread, autoEnrollmentCutoff, discordIdAt, enrollPublicThread, historyPermission, isAfterAutoEnrollmentCutoff, isAutoEnrollableThread, isConfirmedThreadMismatch, recoverThread, ThreadQualificationError, threadRefusalReason } = require('./discord/thread-enrollment');
const { discardHeldThread, reconcileHeldMessages, saveHeldThread, HELD_MESSAGE_LIMIT } = require('./discord/held-thread-enrollment');
const {
  caughtError,
  caughtField,
  caughtMessage,
  caughtReader,
  caughtText,
  classifyRecoveryFailure,
  isDeletedChannelError,
  isInterruptedRetryBoundary,
  isPreAdoptionRetryableThread,
  isRetryableFetchBoundary,
  isRetryableIntakeBoundary,
  refusesUnqualifiedBaseline,
  recoveryFetch,
  recoveryKind,
  retryPendingBoundaryDetail
} = require('./discord/recovery-fetch');
const { NATIVE_PROOF_PHASES, nativeProofDeadlineDetail, isNativeProofRetryBoundary, isNativeProofBeforeBindingBoundary } = require('./discord/native-proof-recovery');
const {
  attachReconciliationWaiter,
  hasReconciliationLookup,
  invalidateReconciliationWaiters,
  pruneReconciliationWaiters,
  startReconciliationLookup,
  storeReconciliationSnapshot
} = require('../dist/discord/reconciliation-lookups.js');
const { THREAD_STATES, THREAD_INTAKE_REASONS } = require('./state/thread-enrollment');
const { readMessageForWork } = require('./state/unreadable-message');
const { isDiscoveredThreadHistoryPending } = require('../dist/state/thread-enrollment/contracts.js');
const { heldParentRequestIds, legacyParentReconciliationChannel } = require('./state/legacy-agent-request-route');
const { parseComponentInteraction, parseCsInteraction, sendInteractionCallback, upsertGuildCsCommand } = require('./discord-interaction');
const { createDecisionConsumer, createDeletedAnswerAttempts } = require('./discord/decision');
const { sendDiscordMessage, fetchDiscordChannel } = require('./discord/http-transport');
const { sendGatewayTransportReceipt } = require('./discord/transport-receipts');
const { createSurfaceConsumer: createSurfaceConsumerImpl } = require('./discord/surface-consumer');
const { createGatewayLifecycleHandlers, handleShardDisconnect, hasStartupFinalClose } = require('./discord/lifecycle');
const { guardListener, safeLogger, scheduleImmediate, scheduleMicrotask, scheduleTimeout } = require('./scheduled-callback');
const { HANDOFF_NOT_RUN, createRecoveryHandoff } = require('./discord/recovery-handoff');
const { createDeletedAnswerRetry } = require('./discord/deleted-answer-retry');
const { startAnswerNotice } = require('./discord/unrecorded-answer-notice');
const { createAnswerNoticeScheduler } = require('./discord/answer-notice-scheduler');
const { RECOVERY_POLICIES } = require('./discord/recovery-policy');
const { createNotSubmittedFollowUp } = require('./discord/not-submitted-follow-up');
const { createPickupOverdueReply } = require('./discord/pickup-overdue-reply');
const { createVoiceMessageReply } = require('./discord/voice-message-reply');
const { createVoiceTranscriber } = require('./voice-transcript/queue');
const { VOICE_RESULTS } = require('./voice-transcript/types');
const { readNoticeHistory } = require('./discord/notice-history');
const { retryPendingThread } = require('./discord/pending-thread-retry');
const { readPendingHandoffChannels, readBindings, readOrdinaryBinding } = require('./discord/recovery-poll-reads');
const { lastExternalStoreVersion, readStoreVersion } = require('./state/read-version');

const requireInstalled = require;
const DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS = 100;
const DEFERRED_HANDOFF_RECOVERY_MAX_DELAY_MS = 5000;
const LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS = 1000;
const LIVE_CHECKPOINT_RETRY_MAX_DELAY_MS = 30_000;
const PENDING_HANDOFF_RECOVERY_POLL_MS = 100;
const INTERACTION_CALLBACK_TIMEOUT_MS = 2500;
const RECOVERY_WAITER_DEADLINE_GRACE_MS = 250;
const AUTO_ENROLLMENT_THREAD_LIMIT = 100;
const CLOSING_CUSTODY_DETAIL = 'live Discord custody arrived while recovery readiness was closing';
const INTERACTION_REJECTION_MESSAGES = Object.freeze({
  'inactive-binding': 'This channel is not connected to an active status session.',
  'binding-not-ready': 'The status session is still recovering. Try again shortly.',
  'handoff-intake-paused': 'Status intake is paused during handoff. Try again shortly.',
  'unauthorized-interaction': 'You are not authorized to use /cs.',
  'unknown-binding': 'This channel is not connected to a status session.',
  'stale-binding': 'The status session changed before /cs was accepted. Try again shortly.'
});
const gatewayLifecycleHandlers = createGatewayLifecycleHandlers({
  readSecret,
  recoveryError,
  waitForRecoveryOperation,
  CODEX_VALIDATION_KINDS,
  READINESS,
  THREAD_STATES,
  isNativeProofRetryBoundary,
  CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX,
  watchAcknowledgments,
  MESSAGE_STATES,
  ACK_WAITING,
  invalidateReconciliationWaiters,
  DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS,
  LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS
});

function recoveryError(kind, detail) {
  const error = new Error(detail);
  error.recoveryKind = kind;
  return error;
}

function waitForRecoveryOperation(operation, signal, deadline, onDeadline = null, timeoutError = null) {
  if (signal?.aborted) return Promise.reject(recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord recovery was stopped'));
  const expired = () => timeoutError ?? recoveryError(CODEX_VALIDATION_KINDS.DEADLINE, 'Discord recovery deadline exceeded');
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(expired());
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    // Handed to the operation and aborted when this wait gives up, so a read nobody waits for stops asking Discord.
    const request = new AbortController();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const onAbort = () => {
      finish(reject, recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord recovery was stopped'));
      request.abort();
    };
    timer = scheduleTimeout('Discord recovery deadline', () => {
      // Settled first, so an onDeadline that aborts this wait's own signal cannot report a stop.
      finish(reject, expired());
      request.abort();
      onDeadline?.();
    }, remaining);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => operation(request.signal)).then(
      value => finish(resolve, value),
      error => finish(reject, error)
    );
  });
}

function interactionRejectionMessage(reason) {
  return INTERACTION_REJECTION_MESSAGES[reason] || 'The status command is temporarily unavailable. Try again shortly.';
}

function compareDiscordIds(left, right) {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a > b ? 1 : -1;
  } catch {
    return String(left).localeCompare(String(right));
  }
}

function discordIdAfter(left, right) {
  if (!left || !right) return false;
  return compareDiscordIds(left, right) > 0;
}

function conductorMarkerMatchesTopic(topic, binding) {
  if (!binding.conductorId && !binding.repoKey) return true;
  if (!binding.conductorId || !binding.repoKey || typeof topic !== 'string') return false;
  return conductorMarkerMatches(topic, binding);
}

function bindingIdentityMatches(expected, current) {
  return Boolean(current?.active) && current.channelId === expected.channelId && current.guildId === expected.guildId &&
    current.provider === expected.provider && current.nativeId === expected.nativeId &&
    current.generation === expected.generation && current.conductorId === expected.conductorId && current.repoKey === expected.repoKey;
}

function decisionScopeCovers(running, requested) {
  if (running === null) return true;
  return requested !== null && [...requested].every(channelId => running.has(channelId));
}

function decisionRecoveryKey(channelIds) {
  return `decision recovery ${channelIds ? [...channelIds].sort().join(' ') : 'all channels'}`;
}

// F12: a resolved channel is only usable when its guild/channel identity agrees with
// the stored message destination tuple. Absent stored metadata stays compatible.
function storedChannelMatches(channel, stored) {
  if (!stored) return true;
  const expectedChannelId = stored.deliveryChannelId || stored.channelId;
  if (typeof expectedChannelId === 'string' && expectedChannelId &&
      typeof channel?.id === 'string' && channel.id !== expectedChannelId) return false;
  if (typeof stored.guildId === 'string' && stored.guildId &&
      typeof channel?.guildId === 'string' && channel.guildId !== stored.guildId) return false;
  return true;
}

function readSecret(secretFile) {
  if (!fs.existsSync(secretFile)) throw new Error('Discord secret file does not exist');
  const fd = openRegularFile(secretFile, 'Discord secret file');
  let text;
  try {
    if (fs.fstatSync(fd).mode & 0o077) throw new Error('Discord secret file must be owner-only');
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split(/\r?\n/);
  const assignment = lines.find(line => /^\s*DISCORD_TOKEN\s*=/.test(line));
  const match = assignment?.match(/^\s*DISCORD_TOKEN\s*=\s*(.*?)\s*$/);
  if (!match) throw new Error('Discord secret file must contain a DISCORD_TOKEN assignment');
  let token = match[1];
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) token = token.slice(1, -1);
  if (!token) throw new Error('Discord secret file contains an empty DISCORD_TOKEN');
  return token;
}

function eventToInput(message) {
  const forwarded = captureForwarded(message);
  const voiceMessage = voiceMessageFromDiscordMessage(message);
  return {
    id: message.id,
    type: message.type,
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author?.id,
    isBot: Boolean(message.author?.bot),
    content: message.content,
    attachments: discordAttachmentInputs(message.attachments),
    nonce: message.nonce == null ? null : String(message.nonce),
    ...(forwarded ? { forwarded } : {}),
    ...(voiceMessage ? { voiceMessage } : {})
  };
}

// A caught value whose getter throws says nothing about delivery, so it reads as unknown.
function classifyReplyError(error) {
  const read = key => caughtField(error, key);
  const [outcome, message, status, code] = ['outcome', 'message', 'status', 'code'].map(read);
  try {
    if (outcome) return outcome;
    if (typeof message === 'string' && /authorization|stale|custody|generation/i.test(message)) return 'failed';
    if ([400, 401, 403, 404, 413].includes(status) || code === 50013) return 'failed';
    if (status >= 500 || read('potentiallyDelivered') || read('wrote') || read('name') === 'TypeError') return 'unknown';
    if (['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return 'unknown';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function createSurfaceConsumer(options) {
  return createSurfaceConsumerImpl(options, { recoveryError, recoveryKind, compareDiscordIds, bindingIdentityMatches, eventToInput, classifyReplyError });
}

const liveAttachmentRecovery = createLiveAttachmentRecoveryHandlers({ BindingError, recoveryKind, bindingIdentityMatches, AGENT_ATTACHMENT_RECOVERY_KINDS, CODEX_VALIDATION_KINDS, READINESS, THREAD_STATES });
const pendingReconciliation = createPendingReconciliationHandlers({ heldParentRequestIds, MESSAGE_STATES, CODEX_VALIDATION_KINDS, recoveryKind, waitForRecoveryOperation, startReconciliationLookup, recoveryFetch, attachReconciliationWaiter, storeReconciliationSnapshot, hasReconciliationLookup, assertPublicThread, storedChannelMatches, conductorMarkerMatchesTopic, DISPATCH_OUTCOMES });
const transportRecovery = createTransportRecoveryHandlers({ READINESS, THREAD_STATES, RECOVERY_POLICIES, recoveryKind, createTransportRecoveryWaiter, RECOVERY_WAITER_DEADLINE_GRACE_MS });

const { createOutboundDeliveryHandlers } = require('./discord/outbound-delivery');
const { createConnectionReport } = require('./discord/connection-report');
const outboundDeliveryHandlers = createOutboundDeliveryHandlers({ bindingIdentityMatches, recoveryKind, CODEX_VALIDATION_KINDS, classifyRecoveryFailure, isRetryableFetchBoundary, THREAD_STATES, recoveryFetch, assertPublicThread, storedChannelMatches, readDirectPostFileSnapshot, classifyReplyError, waitForAcknowledgment });

const liveCheckpointHandlers = createLiveCheckpointHandlers({
  heldParentRequestIds,
  CODEX_VALIDATION_KINDS,
  recoveryKind,
  THREAD_STATES,
  LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS,
  LIVE_CHECKPOINT_RETRY_MAX_DELAY_MS,
  READINESS,
  waitForRecoveryOperation,
  recoveryError,
  compareDiscordIds,
  recoverThread
});

class DiscordGateway {
  constructor({ state, stateDir = path.dirname(state.dbPath), client, logger = () => {}, observeOptions = {}, providers, fetchHistory, recoveryOptions = {}, onReady = null, onFinalClose = null, interactionFetch = globalThis.fetch, courierRoute = null, runtimeIdentity, onThreadDeadlineRetries } = {}) {
    this.state = state;
    this.stateDir = stateDir;
    this.logger = safeLogger(logger);
    this.connectionReport = createConnectionReport(state, runtimeIdentity, this.logger);
    this.onReady = typeof onReady === 'function' ? onReady : null;
    this.onFinalClose = onFinalClose;
    this.interactionFetch = interactionFetch;
    this.client = client || this.createClient();
    this.discordToken = null;
    this.acknowledgments = null;
    this.controllers = new Set();
    this.receiptControllers = new Set();
    this.noticeHistoryControllers = new Set();
    this.inFlight = new Set();
    this.autoEnrollments = new Map();
    this.autoEnrollmentRetries = new Map();
    this.discoveredThreadGenerations = new Map();
    this.overflowThreadDiscoveries = new Map();
    this.threadDiscoveryWakes = new Set();
    this.autoEnrollmentSince = discordIdAt(Date.now());
    this.stopping = false;
    this.state.setThreadBoundaryObserver?.((previous, updated) => this.noteThreadBoundaryTransition(previous, updated));
    this.stopPromise = null;
    this.startPromise = null;
    this.starting = false;
    this.started = false;
    this.lifecycleEpoch = 0;
    this.connectionEpoch = 0;
    this.readyConnection = null;
    this.observedBotUserId = null;
    this.recoveryController = null;
    this.recoveryPromise = null;
    this.decisionRecoveryPromise = null;
    this.decisionRecoveryScope = null;
    this.decisionRecoveryController = null;
    this.decisionRecoveryRequests = new Map();
    this.recoveryFollowupPromise = null;
    this.recoveryFollowupScope = null;
    this.recoveryActiveWaiters = new Set();
    this.recoveryRetryScheduledChannels = new Set();
    this.closingCustodyRetries = new Map();
    this.pendingRecoveryChannels = new Set();
    this.pendingRecoveryRequests = [];
    this.pendingFullRecovery = false;
    this.liveCheckpointController = null;
    this.liveCheckpointPromise = null;
    this.liveIntakeCounts = new Map();
    this.liveAttachmentRecoveryTimers = new Set();
    this.attachmentIntakeBlockedChannels = new Set();
    this.attachmentIntakeRetryPendingChannels = new Set();
    this.attachmentIntakeRetryMessages = new Map();
    this.attachmentIntakeRetryInFlight = new Map();
    this.liveCheckpointRetryTimer = null;
    this.liveCheckpointRetryChannels = null;
    this.liveCheckpointRetryDelayMs = LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS;
    this.reconnectPromise = null;
    this.deferredHandoffRecoveryTimer = null;
    this.deferredHandoffRecoveryTimerDeadline = null;
    this.pendingHandoffRecoveryPollTimer = null;
    this.deferredHandoffRecoveryChannels = new Set();
    this.pendingHandoffRecoveryChannels = new Set();
    this.deferredHandoffRecoveryDelayMs = DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS;
    this.recoveryHandoff = createRecoveryHandoff({ logger: line => this.logger(line), active: () => !this.stopping });
    this.refusedThreadRecovery = createRefusedThreadRecovery(this, waitForRecoveryOperation);
    this.threadDeadlineRetry = createThreadDeadlineRetry(this, waitForRecoveryOperation, onThreadDeadlineRetries);
    this.deletedAnswerAttempts = createDeletedAnswerAttempts({
      track: (controller, signal, work) => {
        this.controllers.add(controller);
        this.inFlight.add(work);
        return changed => {
          this.controllers.delete(controller);
          this.inFlight.delete(work);
          if (changed && this.canSendDeliveryNotice()) this.answerNotices.refresh(true, signal);
        };
      },
      defer: id => this.deletedAnswerRetry.defer(id),
      begin: id => this.deletedAnswerRetry.begin(id),
      onError: (click, error) => this.handOffDecisionRecovery(new Set([click.channelId]), error)
    });
    this.deletedAnswerRetry = createDeletedAnswerRetry(async () => {
      const epoch = this.lifecycleEpoch;
      await this.decisionRecoveryPromise;
      if (this.isCurrentLifecycle(epoch)) await this.startDecisionRecovery(undefined, null, true);
    }, line => this.logger(line), this.deletedAnswerAttempts);
    this.townHallHoldRecovery = createTownHallHoldRecovery(this);
    this.operatorTownHall = createOperatorTownHall(this, { eventToInput, sendDiscordMessage, waitForRecoveryOperation,
      readyBinding: READINESS.READY });
    this.reconnectThreadDiscovery = createReconnectThreadDiscovery(this, waitForRecoveryOperation);
    this.transportReady = false;
    this.interactionRecoveryPromise = null;
    this.interactionRecoveryResolve = null;
    this.fetchHistoryInjected = typeof fetchHistory === 'function';
    this.fetchHistory = fetchHistory || ((channel, options) => channel.messages?.fetch(options));
    this.historyPageLimit = Math.min(RECOVERY_LIMITS.pageSize, Math.max(1, Number(recoveryOptions.pageLimit || RECOVERY_LIMITS.pageSize)));
    this.historyMaxPages = Math.min(RECOVERY_LIMITS.maxPages, Math.max(1, Number(recoveryOptions.maxPages || RECOVERY_LIMITS.maxPages)));
    this.historyMaxMessages = Math.min(RECOVERY_LIMITS.maxMessages, Math.max(1, Number(recoveryOptions.maxMessages || RECOVERY_LIMITS.maxMessages)));
    this.recoveryTimeoutMs = Math.min(RECOVERY_LIMITS.timeoutMs, Math.max(1000, Number(recoveryOptions.timeoutMs || RECOVERY_LIMITS.timeoutMs)));
    const callbackTimeout = Number(recoveryOptions.interactionCallbackTimeoutMs);
    this.interactionCallbackTimeoutMs = Number.isFinite(callbackTimeout) && callbackTimeout > 0
      ? Math.min(3000, callbackTimeout)
      : INTERACTION_CALLBACK_TIMEOUT_MS;
    this.liveCheckpointThreshold = Math.max(1, Math.floor(this.historyMaxMessages / 2));
    this.codexSessionRoot = recoveryOptions.codexSessionRoot;
    this.ready = false;
    this.deliverAcknowledgment = createAcknowledgmentDelivery({
      state,
      send: (message, reaction) => this.sendAcknowledgment(message, reaction)
    });
    const completionFor = message => {
      if (message.watcherNotice) return watcherNoticeCompletionCommand(message, state.dbPath, undefined, this.stateDir);
      if (message.agentMessage) return agentCompletionCommand(message, state.dbPath, undefined, this.stateDir);
      return null;
    };
    this.providers = providers || {
      codex: new CodexProvider({
        acknowledgmentFor: message => acknowledgmentCommand(message, state.dbPath),
        completionFor,
        courierInputFor: envelope => {
          const routeId = envelope?.route?.routeId;
          const messageId = envelope?.messageId;
          const attemptId = envelope?.attemptId;
          const nativeId = envelope?.courier?.nativeId;
          if (typeof routeId !== 'string' || routeId.length === 0 ||
            typeof messageId !== 'string' || messageId.length === 0 ||
            typeof attemptId !== 'string' || attemptId.length === 0 ||
            typeof nativeId !== 'string' || nativeId.length === 0) return null;
          return [
            process.execPath,
            '--disable-warning=ExperimentalWarning',
            path.join(__dirname, 'cli.js'),
            'courier-input',
            '--db', state.dbPath,
            `--courier-route-id=${routeId}`,
            '--message-id', messageId,
            '--attempt-id', attemptId,
            '--native-id', nativeId
          ];
        }
      }),
      claude: new ClaudeProvider({
        waitForReply: (id, options) => waitForReply(state, id, options),
        completionFor
      })
    };
    this.ordinaryNativePreflight = recoveryOptions.ordinaryNativePreflight || (async (binding, options = {}) => {
      if (binding.provider === 'codex') return validateCodexSessionIdentityAsync(binding.nativeId, binding.workspace, binding.sessionRoot || this.codexSessionRoot, options);
      if (binding.provider === 'claude') {
        return probeClaudeChannel(binding.endpoint, {
          nativeId: binding.nativeId,
          generation: binding.generation,
          workspace: binding.workspace,
          endpoint: binding.endpoint
        });
      }
      throw new Error(`unsupported ordinary provider: ${binding.provider}`);
    });
    const onNativeUnavailable = observeOptions.onNativeUnavailable;
    this.consumer = createSurfaceConsumer({
      state,
      stateDir: this.stateDir,
      providers: this.providers,
      agentCredential: () => this.discordToken,
      agentBotId: () => this.client.user?.id || null,
      observeOperatorTownHallEcho: message => this.operatorTownHall.observeEcho(message),
      holdsDispatch: message => this.operatorTownHall.holdsDispatch(message),
      agentAttachmentFetch: recoveryOptions.agentAttachmentFetch,
      agentAttachmentTimeoutMs: this.recoveryTimeoutMs,
      readyForLiveIntake: () => this.ready,
      sendReply: (message, reply) => this.sendReply(message, reply),
      prepareReply: (messageId, signal) => this.prepareReply(messageId, signal),
      onUnrecordedReply: messageId => this.recoveryHandoff.retry(`reply ${messageId}`,
        this.unrecordedReplySettlement(messageId, 'reply outcome could not be recorded')),
      sendTransportReceipt: (message, receipt) => this.sendTransportReceipt(message, receipt),
      onNotSubmitted: (message, outcome) => this.notSubmittedFollowUp.noteNotSubmitted(message, outcome),
      onUncertain: message => this.notSubmittedFollowUp.noteUncertain(message),
      waitingForRefusalRetry: messageId => this.notSubmittedFollowUp.waitingForRefusalRetry(messageId),
      onUnsettledHold: (key, recheck, ...failure) => this.recoveryHandoff.retry(key, recheck, ...failure),
      cancelUnsettledHold: key => this.recoveryHandoff.cancel(key),
      onSettledPredecessor: (messageIds, { approvedResendsOnly = false } = {}) =>
        this.reconcilePending(approvedResendsOnly ? null : undefined, { allowPaused: true, messageIds, approvedResendsOnly }),
      canRecoverResends: () => this.started && this.transportReady,
      heldAfterLaunchFailure: messageId => this.notSubmittedFollowUp.heldAfterLaunchFailure(messageId),
      onLaunched: messageId => {
        this.notSubmittedFollowUp.noteLaunched(messageId);
        this.pickupOverdueReply.noteHandOver(messageId);
      },
      onVoiceAccepted: () => this.voiceTranscriber.nudge(),
      courierRoute: courierRoute || recoveryOptions.courierRoute || null,
      observeOptions: {
        ...observeOptions,
        logger: line => this.logger(line),
        stopping: () => this.stopping,
        onNativeUnavailable: (message, error, outcome) => {
          try { onNativeUnavailable?.(message, error, outcome); } catch {}
          this.handleNativeUnavailable(message, error, outcome);
        }
      }
    });
    this.answerNotices = createAnswerNoticeScheduler(this, startAnswerNotice, waitForRecoveryOperation);
    this.notSubmittedFollowUp = createNotSubmittedFollowUp({
      state,
      recoveryHandoff: this.recoveryHandoff,
      send: (message, notice) => this.sendTransportReceipt(message, notice),
      readNoticeHistory: (id, detail, content, source) => readNoticeHistory(this, id, detail, content, source, waitForRecoveryOperation),
      deliver: message => this.consumer.processAccepted(message, null, { continueUntilFinal: true, awaitExisting: false, awaitDispatchOutcome: true }),
      stopping: () => this.stopping,
      canSendNotice: () => this.canSendDeliveryNotice(),
      logger: line => this.logger(line),
      track: work => {
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      }
    });
    this.pickupOverdueReply = createPickupOverdueReply({
      state,
      send: (message, notice) => this.sendTransportReceipt(message, notice),
      canSend: () => this.canSendDeliveryNotice(),
      track: work => {
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      },
      wakeBy: at => this.acknowledgments?.wakeBy(at),
      logger: line => this.logger(line)
    });
    this.voiceMessageReply = createVoiceMessageReply({
      state,
      send: (message, notice) => this.sendTransportReceipt(message, notice),
      canSend: () => this.canSendDeliveryNotice(),
      track: work => {
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      },
      logger: line => this.logger(line)
    });
    this.voiceTranscriber = createVoiceTranscriber({
      state,
      rest: () => this.client.rest,
      controllers: this.controllers,
      track: work => {
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      },
      stopping: () => this.stopping,
      watching: () => this.acknowledgments !== null,
      canPost: () => this.canSendDeliveryNotice(),
      quote: (job, text) => this.voiceMessageReply.postFirst({ discordId: job.id, channelId: job.channelId,
        deliveryChannelId: job.deliveryChannelId, result: VOICE_RESULTS.TEXT, text, refusedAt: Date.now() }),
      // The plain reply is started before the pass that hands the message over or lets later ones go.
      onResult: ({ channelId }) => {
        this.voiceMessageReply.check(Date.now());
        const pass = () => this.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [channelId] });
        const work = pass().catch(error => this.recoveryHandoff.retry(`voice message pass ${channelId}`, pass, error));
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      },
      logger: line => this.logger(line)
    });
    this.decisionConsumer = createDecisionConsumer({
      state,
      deletedAnswerAttempts: this.deletedAnswerAttempts,
      deletedAnswerRetry: this.deletedAnswerRetry,
      interactionFetch: this.interactionFetch,
      callbackTimeoutMs: this.interactionCallbackTimeoutMs,
      decisionAttemptTimeoutMs: recoveryOptions.decisionAttemptTimeoutMs,
      waitForDecisionOperation: (work, timeoutMs, abort, timeoutError) =>
        waitForRecoveryOperation(work, undefined, Date.now() + timeoutMs, abort, timeoutError),
      logger: line => this.logger(line),
      waitForDispatch: (channelId, signal) => this.waitForInteractionDispatch({ channelId }, signal),
      processAccepted: (message, signal, options) => this.consumer.processAccepted(message, signal, options),
      onReplyFailed: message => this.notSubmittedFollowUp.resendFailureNotice(message),
      project: (input, signal) => this.projectDecisionMessage(input, signal)
    });
    const log = line => this.logger(line);
    const intakeLiveMessage = (message, heldBinding) => {
      if (this.stopping) return;
      if (!heldBinding && this.operatorTownHall.accept(message)) return;
      let handoffRecovery = null;
      let route = this.state.getMessageRoute(message?.channelId);
      if (!heldBinding) {
        const authorityId = message?.channel?.parentId || message?.channelId;
        guardListener('Discord message discovery', () => {
          this.wakeThreadDiscovery(route?.binding ?? (typeof authorityId === 'string' && this.state.getBinding(authorityId)));
        }, log)();
      }
      if (!heldBinding && !route && this.autoEnrollThread(message?.channel, message)) return;
      const authorityId = route?.binding.channelId || message?.channelId;
      if (typeof authorityId === 'string') {
        handoffRecovery = this.state.recoverInterruptedOrdinaryHandoffIntake?.(authorityId);
      }
      route = this.state.getMessageRoute(message?.channelId);
      const binding = route?.binding;
      if (heldBinding && !bindingIdentityMatches(heldBinding, binding)) return;
      let canWakeRefusal = true;
      if (route?.enrollment && !(route.enrollment.state === THREAD_STATES.PENDING && this.refusedThreadRecovery.returning(route.deliveryChannelId))) {
        try { assertPublicThread(message.channel, binding, route.deliveryChannelId, this.client.user); }
        catch (error) {
          const reason = threadRefusalReason(error);
          if (route.enrollment.state !== THREAD_STATES.UNAVAILABLE) {
            this.markThreadBoundary(route.deliveryChannelId, THREAD_STATES.UNAVAILABLE, classifyRecoveryFailure(error).detail,
              null, null, binding, undefined, undefined, route.enrollment, reason, undefined, false, isConfirmedThreadMismatch(error));
          }
          if (!reason) return;
          route = this.state.getMessageRoute(route.deliveryChannelId);
          if (route?.enrollment?.state !== THREAD_STATES.UNAVAILABLE) return;
          canWakeRefusal = false;
        }
      }
      guardListener('Discord message handoff scheduling', () => {
        if (handoffRecovery?.deferred) this.scheduleDeferredHandoffRecovery(authorityId);
        else if (!handoffRecovery && binding?.active && binding.readiness === READINESS.PENDING &&
          this.state.isOrdinaryBinding?.(binding)) {
          this.scheduleDeferredHandoffRecovery(authorityId, { pendingGeneration: true });
        }
      }, log)();
      const bindingReady = binding?.readiness === READINESS.READY && (!route?.enrollment || route.enrollment.state === THREAD_STATES.READY);
      const readyLive = this.ready && bindingReady;
      const heldReady = !this.ready && bindingReady;
      const controller = new AbortController();
      this.controllers.add(controller);
      const work = (readyLive
        ? this.consumer.handleMessage(message, controller.signal, binding, () => this.noteLiveIntake(message))
        : this.consumer.intakeMessage(message, bindingReady, null, binding, true, controller.signal).then(intake => {
          if (intake?.logRefusedMessageLimit) {
            this.logger(`Refused thread ${message.channelId} reached the ${intake.logRefusedMessageLimit} limit for kept messages.`);
          }
          if (canWakeRefusal && intake?.reason === THREAD_INTAKE_REASONS.UNAVAILABLE && route?.enrollment &&
              isAfterAutoEnrollmentCutoff(message.id, route.handoffCutoffId || '0')) {
            guardListener('Discord message refusal wake', () => this.refusedThreadRecovery.nudge(route.deliveryChannelId), log)();
          }
          if (heldReady && !intake?.stale) this.noteLiveIntake(message);
          return intake;
        }))
        .catch(async error => {
          let gapRecorded = false;
          if (this.isAttachmentIntakeFailure(error)) {
            try {
              await this.recordLiveAttachmentGap(message, binding, error, controller.signal);
              gapRecorded = true;
            } catch (recoveryError) {
              this.logger(`live attachment gap recovery failed: ${caughtError(recoveryError).message}`);
            }
          }
          this.logger(`message handling failed: ${caughtError(error).message}`);
          if (!gapRecorded) this.recoveryHandoff.retry(`live intake ${message?.channelId}`, () => this.catchUpLiveIntake(message));
        })
        .finally(() => {
          this.controllers.delete(controller);
        });
      this.inFlight.add(work);
      work.finally(() => this.inFlight.delete(work));
    };
    // A dropped live message is in Discord history, so the hand-off catches the channel up the way startup does.
    this.boundMessage = guardListener('Discord message', (message, heldBinding) => {
      captureForwarded(message);
      return this.recoveryHandoff.attempt(`live intake ${message?.channelId}`,
        () => intakeLiveMessage(message, heldBinding), () => this.catchUpLiveIntake(message));
    }, log);
    this.boundMessageUpdate = guardListener('Discord Town Hall edit', (_previous, message) => {
      if (this.stopping || message?.editedTimestamp == null) return;
      return this.recoveryHandoff.attempt(`town hall edit ${message.id}`, () => this.operatorTownHall.accept(message));
    }, log);
    this.boundInteraction = guardListener('Discord interaction', interaction => {
      if (this.stopping) return;
      const controller = new AbortController();
      this.controllers.add(controller);
      const work = this.handleInteraction(interaction, controller.signal)
        .catch(error => {
          this.logger(`interaction handling failed: ${caughtError(error).message}`);
          // Accepted custody and an admitted click are both picked up by a reconciliation scoped to this interaction.
          this.recoveryHandoff.retry(`interaction ${interaction?.id}`, () => this.reconcilePending(undefined, {
            readyOnly: true,
            channelIds: [interaction?.channelId],
            messageIds: [interaction?.id]
          }));
        })
        .finally(() => this.controllers.delete(controller));
      this.inFlight.add(work);
      work.finally(() => this.inFlight.delete(work));
    }, log);
    this.boundResume = guardListener('Discord resume', () => {
      return this.onTransportReconnect('resume');
    }, log);
    this.boundDisconnect = guardListener('Discord shard disconnect',
      (closeEvent, shardId) => handleShardDisconnect.call(this, closeEvent, shardId), log);
    this.boundReconnecting = guardListener('Discord shard reconnecting',
      shardId => this.pauseConnection(`Discord shard reconnecting${shardId === undefined ? '' : ` (${shardId})`}`), log);
    this.boundShardReady = guardListener('Discord shard ready', shardId => {
      return this.onTransportReconnect(`shard-ready${shardId === undefined ? '' : ` (${shardId})`}`, true);
    }, log);
    this.boundThreadCreate = guardListener('Discord thread create', (thread, newlyCreated) => {
      if (newlyCreated === true) {
        if (typeof thread?.parentId === 'string') {
          guardListener('Discord thread create discovery', () => this.wakeThreadDiscovery(this.state.getBinding(thread.parentId)), log)();
        }
        this.autoEnrollThread(thread);
      }
    }, log);
    this.retryStaleEnrollment = guardListener('Discord thread enrollment retry',
      ({ thread, binding }) => {
        const current = this.state.getBinding(thread.parentId);
        if (!current?.active) return;
        const retry = this.autoEnrollmentRetries.get(thread.id);
        if (!retry) return;
        const route = this.state.getMessageRoute(thread.id);
        if (route?.enrollment && bindingIdentityMatches(current, route.binding)) {
          this.autoEnrollmentRetries.delete(thread.id);
          return;
        }
        if (current.generation !== binding.generation) this.autoEnrollThread(thread, null, true);
      }, log);
    this.boundThreadDelete = guardListener('Discord thread delete', thread => { this.retireDeletedThread(thread?.id); }, log);
    this.client.on('messageCreate', this.boundMessage);
    this.client.on?.('messageUpdate', this.boundMessageUpdate);
    this.client.on?.('threadCreate', this.boundThreadCreate);
    this.client.on?.('threadDelete', this.boundThreadDelete);
    this.client.on?.('interactionCreate', this.boundInteraction);
    this.client.on?.('shardResume', this.boundResume);
    this.client.on?.('resume', this.boundResume);
    this.client.on?.('shardDisconnect', this.boundDisconnect);
    this.client.on?.('shardReconnecting', this.boundReconnecting);
    this.client.on?.('shardReady', this.boundShardReady);
  }

  async handleInteraction(interaction, signal) {
    const expectedApplicationId = this.client.application?.id || null;
    const parsedComponent = parseComponentInteraction(interaction, expectedApplicationId);
    if (parsedComponent) return this.decisionConsumer.handleParsed(parsedComponent, signal);
    const parsed = parseCsInteraction(interaction, expectedApplicationId);
    if (!parsed) return { accepted: false, reason: 'invalid-interaction' };
    const binding = this.state.getBinding(parsed.channelId);
    const ownerPid = process.pid;
    const ownerIdentity = typeof this.state.directPostOwnerIdentity === 'function'
      ? this.state.directPostOwnerIdentity(ownerPid)
      : null;
    const accepted = this.state.acceptInteraction(parsed, binding, {
      claimCallback: true,
      ownerPid,
      ownerIdentity
    });
    if (!accepted.accepted) {
      if (!accepted.duplicate) await this.sendInteractionRejection(parsed, accepted.reason, signal);
      return accepted;
    }
    const callback = accepted.callback || this.state.beginInteractionCallback(parsed.id);
    if (callback.started) {
      let result;
      try {
        result = await sendInteractionCallback(parsed, {
          signal,
          fetchImpl: this.interactionFetch,
          timeoutMs: this.interactionCallbackTimeoutMs
        });
      } catch (error) {
        result = { outcome: 'unknown', reason: caughtText(error).slice(0, 200) };
      }
      this.state.recordInteractionCallbackOutcome(parsed.id, result.outcome, {
        ...(result.responseMessageId ? { responseMessageId: result.responseMessageId } : {}),
        ...(result.statusCode === undefined ? {} : { statusCode: result.statusCode }),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.visibility ? { visibility: result.visibility } : {}),
        ...(result.terminal ? { terminal: true } : {})
      });
    }
    const message = this.state.getMessage(parsed.id);
    if (!message) return { accepted: false, reason: 'interaction-custody-missing' };
    if (!await this.waitForInteractionDispatch(message, signal)) return { ...accepted, message, deferred: true };
    return this.consumer.processAccepted(message, signal);
  }

  async projectDecisionMessage({ click, answer }, signal) {
    const assertActive = () => {
      if (signal?.aborted || this.stopping) throw Object.assign(new Error('decision projection stopped'), { outcome: 'not_sent' });
    };
    assertActive();
    const channel = await this.client.channels?.fetch?.(click.channelId);
    assertActive();
    const message = await channel?.messages?.fetch?.(click.messageId);
    if (!message || typeof message.edit !== 'function') {
      throw Object.assign(new Error('decision question message cannot be edited'), { outcome: 'not_sent' });
    }
    assertActive();
    const stored = this.state.getMessage(click.interactionId);
    if (stored) {
      this.state.assertMessageCurrent(click.interactionId, 'decision-projection');
    } else {
      const config = this.state.requireConfig();
      const current = this.state.getBinding(click.binding.channelId);
      const sameBinding = Boolean(current?.active) && current.channelId === click.binding.channelId &&
        current.guildId === click.binding.guildId && current.provider === click.binding.provider &&
        current.nativeId === click.binding.nativeId && current.workspace === click.binding.workspace &&
        (current.sessionRoot || null) === (click.binding.sessionRoot || null) &&
        (current.endpoint || null) === (click.binding.endpoint || null) &&
        (current.conductorId || null) === (click.binding.conductorId || null) &&
        (current.repoKey || null) === (click.binding.repoKey || null) && current.generation === click.binding.generation;
      if (!sameBinding || config.guildId !== click.guildId || config.operatorId !== click.actorId) {
        throw new Error('decision projection authorization is no longer valid');
      }
    }
    return message.edit({ embeds: [{ description: answer }], components: [] });
  }

  async sendInteractionRejection(interaction, reason, signal) {
    try {
      return await sendInteractionCallback(interaction, {
        signal,
        fetchImpl: this.interactionFetch,
        content: interactionRejectionMessage(reason),
        ephemeral: true,
        timeoutMs: this.interactionCallbackTimeoutMs
      });
    } catch (error) {
      const read = caughtReader(error);
      this.logger(`Discord interaction rejection callback failed: ${caughtMessage(error, read)}`);
      return { outcome: 'unknown', reason: caughtText(error, read).slice(0, 200) };
    }
  }

  createInteractionRecoveryBarrier() {
    if (this.interactionRecoveryPromise) return this.interactionRecoveryPromise;
    this.interactionRecoveryPromise = new Promise(resolve => {
      this.interactionRecoveryResolve = resolve;
    });
    return this.interactionRecoveryPromise;
  }

  resolveInteractionRecovery(ready) {
    const resolve = this.interactionRecoveryResolve;
    this.interactionRecoveryResolve = null;
    const promise = this.interactionRecoveryPromise;
    this.interactionRecoveryPromise = null;
    resolve?.(Boolean(ready));
    return promise;
  }

  async waitForInteractionDispatch(message, signal) {
    if (signal?.aborted || this.stopping) return false;
    const barrier = this.interactionRecoveryPromise;
    if (barrier) {
      const ready = await new Promise(resolve => {
        let settled = false;
        const finish = value => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish(false);
        signal?.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(barrier).then(finish, () => finish(false));
      });
      if (!ready || signal?.aborted || this.stopping) return false;
    }
    const pending = [this.startPromise, this.reconnectPromise, this.recoveryPromise].filter(Boolean);
    if (pending.length) await Promise.all(pending.map(promise => Promise.resolve(promise).catch(() => null)));
    if (signal?.aborted || this.stopping) return false;
    if (!this.started) return false;
    if (!this.transportReady || !this.ready) return false;
    return this.state.getBinding(message.channelId)?.readiness === READINESS.READY;
  }

  async registerApplicationCommand(guildId = this.state.requireConfig().guildId) {
    return upsertGuildCsCommand(this.client.application?.commands, guildId);
  }

  queueLegacyParentReconciliation(parentChannelId, threadId = null) {
    if (this.stopping || typeof parentChannelId !== 'string') return;
    const pending = this.pendingLegacyParentRecoveryChannels || new Set();
    pending.add(parentChannelId);
    this.pendingLegacyParentRecoveryChannels = pending;
    if (typeof threadId === 'string' && threadId) {
      const pendingThreads = this.pendingLegacyParentRecoveryThreads || new Map();
      const threads = pendingThreads.get(parentChannelId) || new Set();
      threads.add(threadId);
      pendingThreads.set(parentChannelId, threads);
      this.pendingLegacyParentRecoveryThreads = pendingThreads;
    }
    this.flushLegacyParentReconciliation();
  }

  flushLegacyParentReconciliation() {
    if (this.stopping || !this.started || this.pendingLegacyParentRecoveryQueued) return;
    this.pendingLegacyParentRecoveryQueued = true;
    scheduleMicrotask('legacy parent reconciliation', () => {
      this.pendingLegacyParentRecoveryQueued = false;
      this.recoveryHandoff.attempt('legacy parent reconciliation', () => this.reconcileLegacyParents());
    }, this.logger);
  }

  reconcileLegacyParents() {
    if (this.stopping || !this.started) return HANDOFF_NOT_RUN;
    const channelIds = [...(this.pendingLegacyParentRecoveryChannels || [])];
    if (!channelIds.length) return HANDOFF_NOT_RUN;
    const affectedThreadIds = channelIds.flatMap(channelId =>
      [...(this.pendingLegacyParentRecoveryThreads?.get(channelId) || [])]);
    // Read before clearing, so a failed read leaves the channels queued for the hand-off.
    const messageIds = heldParentRequestIds(this.state, channelIds, affectedThreadIds);
    const queuedThreads = new Map(channelIds.map(channelId => [channelId, this.pendingLegacyParentRecoveryThreads?.get(channelId)]));
    this.pendingLegacyParentRecoveryChannels?.clear();
    channelIds.forEach(channelId => this.pendingLegacyParentRecoveryThreads?.delete(channelId));
    if (!messageIds.length) return;
    return this.reconcilePending(undefined, {
      allowPaused: true,
      readyOnly: true,
      channelIds,
      messageIds
    }).catch(recoveryError => {
      // The pass started after the queue was cleared, so its channels go back for the hand-off to run again.
      const pending = this.pendingLegacyParentRecoveryChannels ||= new Set();
      const pendingThreads = this.pendingLegacyParentRecoveryThreads ||= new Map();
      for (const [channelId, threads] of queuedThreads) {
        pending.add(channelId);
        if (threads) pendingThreads.set(channelId, new Set([...(pendingThreads.get(channelId) || []), ...threads]));
      }
      this.recoveryHandoff.retry('legacy parent reconciliation', () => this.reconcileLegacyParents(), recoveryError);
    });
  }

  noteThreadBoundaryTransition(previous, updated) {
    this.threadDeadlineRetry.observe(updated, previous);
    if (updated?.state === THREAD_STATES.UNAVAILABLE && (previous?.state !== updated.state || previous?.detail !== updated.detail)) {
      this.refusedThreadRecovery.refresh();
    }
    const parentChannelId = legacyParentReconciliationChannel(previous, updated);
    if (parentChannelId) this.queueLegacyParentReconciliation(parentChannelId, updated.threadId);
  }

  markThreadBoundary(...args) {
    return this.state.markThreadBoundary(...args);
  }

  createClient() {
    const { Client, GatewayIntentBits } = requireInstalled('discord.js');
    return withRateLimitWait(new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] }));
  }

  markThreadDeliveryUnavailable(message, error) { return outboundDeliveryHandlers.markThreadDeliveryUnavailable.apply(this, arguments); }

  async threadDeliveryMessage(message) { return outboundDeliveryHandlers.threadDeliveryMessage.apply(this, arguments); }

  async sendReply(message, reply) { return outboundDeliveryHandlers.sendReply.apply(this, arguments); }

  prepareReply(messageId, signal) { return outboundDeliveryHandlers.prepareReply.apply(this, arguments); }

  async sendAcknowledgment(message, reaction) { return outboundDeliveryHandlers.sendAcknowledgment.apply(this, arguments); }

  async sendTransportReceipt(message, receipt) {
    return await sendGatewayTransportReceipt(this, message, receipt, waitForRecoveryOperation);
  }

  isCurrentLifecycle(epoch) {
    return !this.stopping && this.lifecycleEpoch === epoch;
  }

  pauseLiveDispatch() {
    if (this.stopping) return;
    this.ready = false;
  }

  canSendDeliveryNotice() {
    return this.started && this.transportReady && !this.stopping;
  }

  setTransportReady(ready, config) {
    const wasReady = this.canSendDeliveryNotice();
    this.transportReady = ready;
    if (!ready) this.operatorTownHall.pause();
    this.threadDeadlineRetry.transportChanged();
    const identity = this.observedBotUserId;
    if (ready && identity && !identity.scheduled && !identity.attempted) {
      identity.scheduled = true;
      scheduleImmediate('Discord Gateway bot user ID save', () => this.saveObservedBotUserId(identity), this.logger);
    }
    this.refusedThreadRecovery.transportChanged();
    this.townHallHoldRecovery.transportChanged();
    if (this.canSendDeliveryNotice()) {
      if (!wasReady) {
        this.answerNotices.refresh(true);
        this.operatorTownHall.resume(config);
        this.voiceTranscriber.nudge();
      }
      this.notSubmittedFollowUp.schedule.arm(Date.now());
      this.reconnectThreadDiscovery.wake();
    } else {
      this.notSubmittedFollowUp.schedule.clear();
      guardListener('Discord transport pause answer notices', () => this.answerNotices.refresh(), this.logger)();
    }
    if (!this.canSendDeliveryNotice()) {
      for (const controller of this.noticeHistoryControllers) controller.abort();
    }
  }

  onTransportReconnect(reason, newSession = false) {
    if (hasStartupFinalClose(this)) return Promise.resolve({ ready: false, state: 'starting' });
    if (!this.stopping && (this.starting || this.started)) {
      guardListener('Discord reconnect readiness report', () => this.recordConnectionReady(), this.logger)();
      if (newSession && this.readyConnection !== null && this.readyConnection !== this.connectionEpoch) {
        guardListener('Discord reconnect discovery request', () => this.reconnectThreadDiscovery.request(this.connectionEpoch), this.logger)();
      }
      this.readyConnection = this.connectionEpoch;
    }
    if (this.started) return this.beginReconnectRecovery(reason);
    return Promise.resolve({ ready: false, state: this.starting ? 'starting' : 'stopped' });
  }

  recordConnectionReady() {
    this.connectionReport.ready();
    const botUserId = this.client.user?.id;
    if (!botUserId) return;
    const { connectionEpoch, lifecycleEpoch } = this;
    const previous = this.observedBotUserId;
    if (previous?.botUserId === botUserId && previous.connectionEpoch === connectionEpoch &&
        previous.lifecycleEpoch === lifecycleEpoch) return;
    this.observedBotUserId = { botUserId, connectionEpoch, lifecycleEpoch, scheduled: false, attempted: false };
  }

  saveObservedBotUserId(identity = this.observedBotUserId) {
    if (!identity || identity !== this.observedBotUserId || identity.attempted ||
        identity.connectionEpoch !== this.connectionEpoch || !this.isCurrentLifecycle(identity.lifecycleEpoch)) return;
    identity.attempted = true;
    try { this.state.saveGatewayBotUserId(identity.botUserId); }
    catch (error) { this.logger(`Discord Gateway bot user ID write failed: ${caughtError(error).message}`); }
  }

  pauseConnection(detail) {
    if (this.stopping) return;
    if (this.starting || this.started) {
      guardListener('Discord shard disconnect report', () => this.connectionReport.disconnect(), this.logger)();
    }
    this.ready = false;
    this.setTransportReady(false);
    const retiredConnection = { gateway: this, epoch: this.connectionEpoch };
    this.connectionEpoch += 1;
    pruneReconciliationWaiters(this.client, retiredConnection);
    this.recoveryController?.abort();
    this.liveCheckpointController?.abort();
    for (const binding of this.state.listBindings().filter(item => item.active)) {
      try { this.state.setBindingReadiness(binding.channelId, READINESS.RECOVERING, detail, binding); }
      catch (error) { this.logger(`Discord disconnect readiness update failed: ${caughtError(error).message}`); }
    }
  }

  autoEnrollThread(thread, message = null, pendingOnly = false) {
    if (this.stopping || typeof thread?.parentId !== 'string') return false;
    const parent = this.state.getBinding(thread.parentId);
    const operatorId = parent?.active ? this.state.requireConfig().operatorId : null;
    const qualified = isAutoEnrollableThread(this.state, thread, operatorId);
    const attempt = this.autoEnrollments.get(thread.id);
    const waiting = attempt?.waiting ?? this.autoEnrollmentRetries.get(thread.id)?.waiting ?? [];
    const { binding, transition, trigger, rejected } = reconcileHeldMessages(this, thread.id, thread.parentId, waiting,
      { message: qualified ? message : null });
    if (!attempt && !waiting.length) this.autoEnrollmentRetries.delete(thread.id);
    if (!binding?.active) return false;
    if (!qualified) {
      discardHeldThread(this, thread.id, binding.channelId);
      return false;
    }
    if (pendingOnly && !waiting.length && !trigger) return false;
    if (rejected) return true;
    const operatorMessage = message?.author?.id === operatorId && !message.author.bot && message.guildId === binding.guildId;
    if (operatorMessage) saveHeldThread(this, thread.id, binding, message);
    if (this.stopping) return Boolean(message);
    if (!attempt && !this.autoEnrollmentRetries.has(thread.id) &&
        this.autoEnrollments.size + this.autoEnrollmentRetries.size >= AUTO_ENROLLMENT_THREAD_LIMIT) {
      if (message) {
        this.overflowThreadDiscoveries.set(binding.channelId, Symbol());
        this.logger(`thread enrollment holds ${AUTO_ENROLLMENT_THREAD_LIMIT} threads, so message ${message.id} is not held; scheduled discovery of eligible thread history for parent ${binding.channelId}`);
      }
      return Boolean(message);
    }
    if (message) this.holdForEnrollment(thread.id, waiting, message, binding);
    if (attempt) return true;
    const marker = this.state.ensureAutoEnrollmentMarker(thread.parentId, this.autoEnrollmentSince);
    const selectCutoff = preserved => {
      const earliest = waiting.reduce((first, pending) =>
        first === null || compareDiscordIds(pending.id, first) < 0 ? pending.id : first, preserved);
      return marker && autoEnrollmentCutoff(thread.id, marker, earliest, transition);
    };
    const cutoff = selectCutoff(trigger);
    if (!cutoff) return false;
    this.autoEnrollmentRetries.delete(thread.id);
    const controller = new AbortController();
    const pending = { waiting, controller };
    this.autoEnrollments.set(thread.id, pending);
    this.controllers.add(controller);
    const catchUp = () => this.catchUpLiveIntake({ channelId: thread.id });
    let transferCutoff = null;
    // An expired attempt is aborted, so a fetch that settles late cannot write the enrollment after its held messages moved on.
    const work = waitForRecoveryOperation(() => enrollPublicThread(this.state, this.client, thread.parentId, thread.id,
      controller.signal, cutoff, { binding, operatorId, refreshAutomaticCutoff: () => {
        const current = reconcileHeldMessages(this, thread.id, thread.parentId, waiting);
        transferCutoff = bindingIdentityMatches(binding, current.binding) ? selectCutoff(current.trigger) : null;
        return transferCutoff;
      } }),
      controller.signal, Date.now() + this.recoveryTimeoutMs, () => controller.abort())
      .then(() => {
        if (this.stopping || this.autoEnrollments.get(thread.id) !== pending) return;
        if (transferCutoff) this.releaseHeldEnrollmentMessages(thread, waiting);
        this.autoEnrollments.delete(thread.id);
        return catchUp().catch(error => this.recoveryHandoff.retry(`live intake ${thread.id}`, catchUp, error));
      }).catch(error => {
        if (this.autoEnrollments.get(thread.id) !== pending) return;
        if (!this.stopping) {
          if (isDeletedChannelError(error)) {
            this.boundThreadDelete(thread);
            return;
          }
          if (error instanceof ThreadQualificationError && this.isCurrentBinding(binding)) {
            discardHeldThread(this, thread.id, binding.channelId);
          }
          this.autoEnrollments.delete(thread.id);
          if (waiting.length) this.autoEnrollmentRetries.set(thread.id, { thread, binding, waiting });
        }
        this.logger(`thread enrollment for ${thread.id} failed: ${caughtError(error).message}`);
        if (!this.stopping && waiting.length) this.retryStaleEnrollment({ thread, binding });
      })
      .finally(() => {
        this.controllers.delete(controller);
      });
    this.inFlight.add(work);
    work.finally(() => this.inFlight.delete(work));
    return true;
  }

  holdForEnrollment(threadId, held, message, binding) {
    if (held.length < HELD_MESSAGE_LIMIT) held.push({ id: message.id, message, binding });
    else this.logger(`thread enrollment for ${threadId} holds ${HELD_MESSAGE_LIMIT} messages, so message ${message.id} is not held; it is read from the thread's history after an enrollment succeeds`);
  }

  releaseHeldEnrollmentMessages(thread, waiting) {
    const { binding } = reconcileHeldMessages(this, thread.id, thread.parentId, waiting, { transferred: true });
    for (const { message } of waiting) this.boundMessage(message, binding);
  }

  discardStoppedEnrollmentMessages() {
    const release = (threadId, held) => {
      if (!held.length) return;
      try { reconcileHeldMessages(this, threadId, held[0].binding.channelId, held, { stopping: true }); }
      catch (error) {
        this.logger(`thread enrollment for ${threadId}: could not retire held messages at stop: ${caughtError(error).message}`);
        return;
      }
      for (const { id } of held) {
        this.logger(`thread enrollment for ${threadId}: released message ${id} from memory at stop; it remains in Discord history`);
      }
    };
    for (const [threadId, { waiting }] of this.autoEnrollments) release(threadId, waiting);
    for (const [threadId, { waiting }] of this.autoEnrollmentRetries) release(threadId, waiting);
    this.autoEnrollments.clear();
    this.autoEnrollmentRetries.clear();
  }

  retryChangedEnrollments() {
    for (const retry of this.autoEnrollmentRetries.values()) this.retryStaleEnrollment(retry);
  }

  wakeThreadDiscovery(binding) {
    if (binding && !binding.active) {
      skipThreadDiscovery(this, binding, 'parent binding is inactive');
      return;
    }
    if (!this.transportReady || !needsThreadDiscovery(this, binding) ||
        this.threadDiscoveryWakes.has(binding.channelId)) return;
    const { channelId } = binding;
    const retryKey = `thread discovery ${channelId}`;
    if (this.recoveryHandoff.isRetrying(retryKey)) return;
    const rerun = () => this.transportReady
      ? this.catchUpLiveIntake({ channelId }, { recoveryPolicy: RECOVERY_POLICIES.THREAD_DISCOVERY })
      : HANDOFF_NOT_RUN;
    this.threadDiscoveryWakes.add(channelId);
    const work = rerun()
      .catch(error => this.recoveryHandoff.retry(retryKey, rerun, error))
      .finally(() => {
        this.threadDiscoveryWakes.delete(channelId);
        this.inFlight.delete(work);
      });
    this.inFlight.add(work);
  }

  // Called once a recovery pass settles, outside its deadline, so a binding that turned ready while the Gateway runs
  // keeps its marker through a later stop.
  recordReadyBindingMarkers() {
    if (this.stopping) return;
    for (const binding of this.state.listBindings()) {
      if (binding.active && binding.readiness === READINESS.READY) this.state.ensureAutoEnrollmentMarker(binding.channelId, this.autoEnrollmentSince);
    }
  }

  retireDeletedThread(threadId) {
    if (typeof threadId !== 'string') return null;
    const attempt = this.autoEnrollments.get(threadId);
    const retry = this.autoEnrollmentRetries.get(threadId);
    this.autoEnrollments.delete(threadId);
    this.autoEnrollmentRetries.delete(threadId);
    attempt?.controller.abort();
    for (const { id } of attempt?.waiting ?? retry?.waiting ?? []) {
      this.logger(`thread enrollment for ${threadId}: released message ${id} because the thread was deleted`);
    }
    const retired = this.state.retireDeletedThread(threadId);
    if (retired && !this.stopping) {
      try {
        for (const message of this.notSubmittedFollowUp.readFailureNotices({ deletedThreadId: threadId })) {
          if (message.decisionResult) {
            guardListener(`Discord thread delete notice ${message.id}`, () => this.notSubmittedFollowUp.resendFailureNotice(message), this.logger)();
          }
        }
      } catch (error) {
        this.logger(`Could not read pending decision notices for deleted thread ${threadId}: ${caughtError(error).message}`);
      }
    }
    return retired;
  }

  async catchUpLiveIntake(message, { recoveryPolicy } = {}) {
    if (this.operatorTownHall.accept(message)) return;
    const route = this.state.getMessageRoute(message?.channelId);
    if (!route?.binding.active) return HANDOFF_NOT_RUN;
    const channelIds = [...new Set([route.binding.channelId, message.channelId])];
    const recovery = await this.recoverTransport('live intake catch-up', this.lifecycleEpoch, channelIds, null, { recoveryPolicy });
    if (recovery.state === 'stopped') return HANDOFF_NOT_RUN;
    if (recovery.ready || this.ready) {
      await this.reconcilePending(undefined, { readyOnly: true, channelIds });
    }
    // Transport recovery reports a failed pass as a result, so rethrow it, once the routes it recovered are dispatched,
    // for the hand-off to run the catch-up again.
    if (recovery.error) throw recovery.error;
  }

  // Startup marks a reply it cannot account for as unknown, which releases the owner's later messages.
  unrecordedReplySettlement(messageId, reason) {
    return () => {
      const { message: current } = readMessageForWork(this.state, messageId, { logger: this.logger });
      if (current?.state !== MESSAGE_STATES.REPLYING) return current;
      return this.state.markReplyFailure(messageId, new Error(reason), true);
    };
  }

  beginReconnectRecovery(reason, launchRelease = true) {
    if (this.stopping) return Promise.resolve({ ready: false, state: 'stopped' });
    this.pauseLiveDispatch();
    this.setTransportReady(false);
    this.createInteractionRecoveryBarrier();
    const connectionEpoch = this.connectionEpoch;
    const lifecycleEpoch = this.lifecycleEpoch;
    const previousRecovery = this.recoveryPromise;
    const previousCheckpoint = this.liveCheckpointPromise;
    const task = (async () => {
      await previousRecovery?.catch(() => {});
      await previousCheckpoint?.catch(() => {});
      if (this.stopping || connectionEpoch !== this.connectionEpoch) return { ready: false, state: 'stopped' };
      const townHallRead = this.operatorTownHall.recover();
      if (townHallRead) {
        await townHallRead;
        if (this.stopping || connectionEpoch !== this.connectionEpoch) return { ready: false, state: 'stopped' };
      }
      const result = await this.recoverTransport('reconnect', lifecycleEpoch);
      if (this.isCurrentLifecycle(lifecycleEpoch) && !this.stopping && connectionEpoch === this.connectionEpoch && result.state !== 'stopped') {
        this.setTransportReady(true);
        if (result.ready) await this.reconcilePending(undefined, { launchRelease });
        else await this.reconcilePending(undefined, { allowPaused: true, readyOnly: true, launchRelease });
        if (!this.stopping && connectionEpoch === this.connectionEpoch) this.onReady?.();
        if (result.error) this.handOffFailedRecovery('reconnect', lifecycleEpoch);
      }
      return result;
    })().catch(error => {
      // A later disconnect or stop moves the connection epoch, and the recovery that connection starts owns the work.
      this.recoveryHandoff.retry(`reconnect recovery ${connectionEpoch}`, () => {
        if (connectionEpoch !== this.connectionEpoch) return HANDOFF_NOT_RUN;
        return this.beginReconnectRecovery(reason, false).then(result => result.state === 'stopped' ? HANDOFF_NOT_RUN : result);
      }, error);
      return { ready: false, state: recoveryKind(error) || 'unavailable', error: caughtError(error) };
    });
    this.reconnectPromise = task;
    task.finally(() => {
      this.resolveInteractionRecovery(this.transportReady && this.ready);
      if (this.reconnectPromise === task) this.reconnectPromise = null;
    }).catch(() => {});
    return task;
  }

  async start(secretFile) {
    return gatewayLifecycleHandlers.start.apply(this, arguments);
  }

  normalizeFetchedMessage(message, channel) {
    return {
      ...message,
      guildId: message.guildId || channel.guildId || this.state.requireConfig().guildId,
      channelId: message.channelId || channel.id,
      channel
    };
  }

  readForwardedPage(page) {
    return readForwardedPage(page);
  }

  historyMessages(result) {
    if (!result) return [];
    if (Array.isArray(result)) return result;
    if (typeof result.values === 'function') return [...result.values()];
    if (typeof result[Symbol.iterator] === 'function') return [...result];
    return [];
  }

  historyPermission(channel, { requireSend = false } = {}) {
    return historyPermission(channel, this.client.user, requireSend);
  }

  async recordBoundary(binding, channel, state, detail, gapFrom = null, gapTo = null, signal = null, deadline = null, expectedBoundary = undefined, expectedReadiness = undefined) {
    if (signal?.aborted || !this.isCurrentBinding(binding)) return null;
    let watermark;
    try {
      watermark = this.state.markIntakeBoundary(binding.channelId, state, detail, gapFrom, gapTo, binding, null, expectedBoundary, expectedReadiness);
    } catch (error) {
      if (!(error instanceof UnresolvedWorkError) || state !== 'ready') throw error;
      const blockedDetail = `${detail}; legacy topic migration custody is unresolved`;
      watermark = this.state.markIntakeBoundary(binding.channelId, READINESS.UNAVAILABLE, blockedDetail, gapFrom, gapTo, binding, null, expectedBoundary, expectedReadiness);
      return watermark ? { watermark, topicPublished: false, publication: null, blocked: true, error: caughtError(error) } : null;
    }
    if (!watermark) return null;
    return { watermark, topicPublished: true, publication: null };
  }

  isAttachmentIntakeFailure(error) { return liveAttachmentRecovery.isAttachmentIntakeFailure.apply(this, arguments); }

  async retryLiveAttachment(message, binding) { return liveAttachmentRecovery.retryLiveAttachment.apply(this, arguments); }

  retryPendingLiveAttachment(channelId) { return liveAttachmentRecovery.retryPendingLiveAttachment.apply(this, arguments); }

  async recordLiveAttachmentGap(message, binding, error, signal = null) { return liveAttachmentRecovery.recordLiveAttachmentGap.apply(this, arguments); }

  releaseRecoveredAttachmentIntake(channelId = null) { return liveAttachmentRecovery.releaseRecoveredAttachmentIntake.apply(this, arguments); }

  isPreAdoptionRetryableThread(channelId) {
    const enrollment = this.state.getThreadEnrollment?.(channelId);
    return isPreAdoptionRetryableThread(enrollment) &&
      !this.state.holdsRefusedThread?.(enrollment, this.state.getBinding(enrollment.parentChannelId));
  }

  isRetryableNativeProofBoundary(binding) {
    if (!binding?.active || !this.state.isOrdinaryBinding?.(binding)) return false;
    const watermark = this.state.getIntakeWatermark(binding.channelId);
    return isNativeProofRetryBoundary(watermark?.state, watermark?.detail);
  }

  noteLiveIntake(message) {
    const channelId = typeof message?.channelId === 'string' ? message.channelId : null;
    if (!channelId || this.stopping || !this.state.getMessageRoute(channelId)?.binding.active) return;
    if (this.isPreAdoptionRetryableThread(channelId)) return;
    const count = (this.liveIntakeCounts.get(channelId) || 0) + 1;
    this.liveIntakeCounts.set(channelId, count);
    if (count < this.liveCheckpointThreshold || this.liveCheckpointPromise || this.recoveryPromise) return;
    if (this.liveCheckpointRetryTimer) {
      const retryChannels = this.liveCheckpointRetryChannels || new Set();
      retryChannels.add(channelId);
      this.liveCheckpointRetryChannels = retryChannels;
      return;
    }
    this.liveIntakeCounts.set(channelId, 0);
    this.beginLiveCheckpoint(new Map([[channelId, count]]));
  }

  scheduleHeldLiveCheckpoints() {
    if (this.stopping || this.recoveryPromise || this.liveCheckpointPromise) return;
    const heldChannels = [...this.liveIntakeCounts.entries()]
      .filter(([channelId, count]) => count >= this.liveCheckpointThreshold && this.state.getMessageRoute(channelId)?.binding.active && !this.isPreAdoptionRetryableThread(channelId));
    if (!heldChannels.length) return;
    if (this.liveCheckpointRetryTimer) {
      const retryChannels = this.liveCheckpointRetryChannels || new Set();
      for (const [channelId] of heldChannels) retryChannels.add(channelId);
      this.liveCheckpointRetryChannels = retryChannels;
      return;
    }
    const triggeredCounts = new Map(heldChannels);
    for (const [channelId] of heldChannels) this.liveIntakeCounts.set(channelId, 0);
    this.beginLiveCheckpoint(triggeredCounts);
  }

  scheduleDeferredHandoffRecovery(channelId, { pendingGeneration = false } = {}) {
    if (this.stopping || typeof channelId !== 'string') return;
    const channels = pendingGeneration ? this.pendingHandoffRecoveryChannels : this.deferredHandoffRecoveryChannels;
    channels.add(channelId);
    const delay = Math.max(1, this.deferredHandoffRecoveryDelayMs);
    const timerDeadline = Date.now() + delay;
    if (this.deferredHandoffRecoveryTimer) {
      const currentDeadline = this.deferredHandoffRecoveryTimerDeadline ?? Number.POSITIVE_INFINITY;
      if (timerDeadline >= currentDeadline) return;
      clearTimeout(this.deferredHandoffRecoveryTimer);
      this.deferredHandoffRecoveryTimer = null;
    }
    this.deferredHandoffRecoveryDelayMs = Math.min(delay * 2, DEFERRED_HANDOFF_RECOVERY_MAX_DELAY_MS);
    const timer = scheduleTimeout('deferred handoff recovery', () => {
      if (this.deferredHandoffRecoveryTimer !== timer) return;
      this.deferredHandoffRecoveryTimer = null;
      this.deferredHandoffRecoveryTimerDeadline = null;
      if (this.stopping || (!this.deferredHandoffRecoveryChannels.size && !this.pendingHandoffRecoveryChannels.size)) return;
      const deferredChannels = [...this.deferredHandoffRecoveryChannels];
      const pendingChannels = [...this.pendingHandoffRecoveryChannels];
      this.deferredHandoffRecoveryChannels.clear();
      this.pendingHandoffRecoveryChannels.clear();
      const requeue = (channelIds, pendingGeneration = false) => {
        for (const deferredChannelId of channelIds) {
          this.scheduleDeferredHandoffRecovery(deferredChannelId, { pendingGeneration });
        }
      };
      if (this.started && !this.transportReady) {
        requeue(deferredChannels);
        requeue(pendingChannels, true);
        return;
      }
      return Promise.resolve().then(async () => {
        if (this.stopping) return;
        if (this.recoveryPromise) {
          requeue(deferredChannels);
          requeue(pendingChannels, true);
          return;
        }
        const recoverableChannels = new Set();
        const reconcileOnlyChannels = new Set();
        for (const channelId of new Set([...deferredChannels, ...pendingChannels])) {
          guardListener(`deferred handoff recovery read ${channelId}`, () => {
            const binding = this.state.getBinding(channelId);
            const recovery = this.state.recoverInterruptedOrdinaryHandoffIntake?.(channelId, binding);
            const liveHandoffFence = this.state.ordinaryHandoffPauses?.has(channelId);
            if (recovery?.deferred) {
              this.deferredHandoffRecoveryChannels.add(channelId);
            } else if (recovery && binding?.active) {
              recoverableChannels.add(channelId);
            } else if (liveHandoffFence) {
              return;
            } else if (binding?.active && this.state.isOrdinaryBinding?.(binding) &&
              [READINESS.PENDING, READINESS.RECOVERING].includes(binding.readiness)) {
              recoverableChannels.add(channelId);
            } else if (binding?.active && binding.readiness === READINESS.READY) {
              reconcileOnlyChannels.add(channelId);
            }
          }, this.logger)();
        }
        for (const channelId of recoverableChannels) {
          await guardListener(`deferred handoff recovery channel ${channelId}`, async () => {
            const channelIds = new Set([channelId]);
            const recovery = await this.recoverTransport('ordinary-handoff', this.lifecycleEpoch, channelIds);
            if (recovery.error) this.handOffFailedRecovery('ordinary-handoff', this.lifecycleEpoch, channelIds);
            if (recovery.ready) await this.reconcilePending(undefined, { channelIds });
            else if (this.ready) await this.reconcilePending(undefined, { readyOnly: true, channelIds });
          }, this.logger)();
        }
        if (reconcileOnlyChannels.size) {
          await this.reconcilePending(undefined, {
            allowPaused: !this.ready,
            readyOnly: true,
            channelIds: reconcileOnlyChannels
          });
        }
      }).catch(error => this.logger(`Deferred ordinary handoff recovery failed: ${caughtError(error).message}`)).finally(() => {
        if (this.stopping) return;
        if (this.deferredHandoffRecoveryChannels.size || this.pendingHandoffRecoveryChannels.size) {
          const deferredChannels = [];
          for (const channelId of this.deferredHandoffRecoveryChannels) {
            deferredChannels.push(channelId);
          }
          if (deferredChannels.length) requeue(deferredChannels);
          if (this.pendingHandoffRecoveryChannels.size) requeue([...this.pendingHandoffRecoveryChannels], true);
        } else {
          this.deferredHandoffRecoveryDelayMs = DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS;
        }
      });
    }, delay, this.logger);
    timer.unref?.();
    this.deferredHandoffRecoveryTimer = timer;
    this.deferredHandoffRecoveryTimerDeadline = timerDeadline;
  }

  schedulePendingHandoffRecoveryPoll() {
    if (this.stopping || !this.started || this.pendingHandoffRecoveryPollTimer) return;
    const timer = scheduleTimeout('pending handoff recovery poll', () => {
      if (this.pendingHandoffRecoveryPollTimer === timer) this.pendingHandoffRecoveryPollTimer = null;
      if (this.stopping || !this.started) return;
      // Re-arm before the reads so a failed read does not end the poll.
      this.schedulePendingHandoffRecoveryPoll();
      const version = guardListener('recovery poll store version', () => readStoreVersion(this.state.db), this.logger)();
      if (version !== undefined) guardListener('pickup watch store change wake', () => this.wakePickupWatchOnStoreChange(), this.logger)();
      guardListener('refused thread discovery', () => this.refusedThreadRecovery.discover(version), this.logger)();
      guardListener('town hall hold discovery', () => this.townHallHoldRecovery.discover(), this.logger)();
      const pendingChannels = guardListener('pending handoff channel read',
        () => readPendingHandoffChannels(this.state, version), this.logger)();
      const pendingHandoffChannels = new Set(Array.isArray(pendingChannels) ? pendingChannels : []);
      const bindings = guardListener('pending handoff binding list', () => readBindings(this.state, version), this.logger)();
      for (const binding of Array.isArray(bindings) ? bindings : []) {
        guardListener(`thread discovery wake ${binding.channelId}`, () => this.wakeThreadDiscovery(binding), this.logger)();
        guardListener(`pending handoff binding check ${binding.channelId}`, () => {
          if (!binding.active || binding.readiness !== READINESS.PENDING) return;
          const ordinary = readOrdinaryBinding(binding, version, this.state);
          if (ordinary === true) pendingHandoffChannels.add(binding.channelId);
          return ordinary;
        }, this.logger)();
      }
      for (const channelId of pendingHandoffChannels) {
        guardListener(`deferred handoff recovery scheduling ${channelId}`,
          () => this.scheduleDeferredHandoffRecovery(channelId, { pendingGeneration: true }), this.logger)();
      }
    }, PENDING_HANDOFF_RECOVERY_POLL_MS, this.logger);
    timer.unref?.();
    this.pendingHandoffRecoveryPollTimer = timer;
  }

  // data_version moves only on another connection's commit, which may come with no folder event.
  wakePickupWatchOnStoreChange() {
    const external = lastExternalStoreVersion(this.state.db);
    if (this.pickupWatchStoreVersion !== undefined && external !== this.pickupWatchStoreVersion) {
      this.acknowledgments?.wakeBy();
    }
    this.pickupWatchStoreVersion = external;
  }

  beginLiveCheckpoint() {
    return liveCheckpointHandlers.beginLiveCheckpoint.apply(this, arguments);
  }

  scheduleLiveCheckpointRetry(deferredCounts) {
    return liveCheckpointHandlers.scheduleLiveCheckpointRetry.apply(this, arguments);
  }

  async checkpointHealthyIntake(signal, lifecycleEpoch) {
    return liveCheckpointHandlers.checkpointHealthyIntake.apply(this, arguments);
  }

  isCurrentBinding(binding) {
    return bindingIdentityMatches(binding, this.state.getBinding(binding.channelId));
  }

  handleNativeUnavailable(message, error, outcome) {
    if (message?.provider !== 'claude' || outcome?.endpointUnavailable !== true || this.stopping) return;
    const binding = this.state.getBinding(message.channelId);
    if (!binding || !binding.active || binding.provider !== 'claude' || binding.nativeId !== message.nativeId ||
      binding.generation !== message.generation || binding.workspace !== message.workspace || binding.endpoint !== message.endpoint ||
      !this.state.isOrdinaryBinding(binding)) return;
    const detail = `${CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX} ${(error ? caughtText(error) : 'unknown error').slice(0, 900)}`;
    const demoted = this.state.setBindingReadiness(binding.channelId, READINESS.UNAVAILABLE, detail, binding);
    if (!demoted || this.stopping) return;
    const lifecycleEpoch = this.lifecycleEpoch;
    const endpointReadiness = () => {
      const current = this.state.getBinding(binding.channelId);
      const matchesBinding = current?.active && current.provider === 'claude' && current.nativeId === binding.nativeId &&
        current.generation === binding.generation && current.workspace === binding.workspace && current.endpoint === binding.endpoint;
      return matchesBinding ? current.readiness : null;
    };
    const recoverAndReconcile = async () => {
      let result = await this.recoverTransport('Claude endpoint unavailable', lifecycleEpoch);
      if (!this.isCurrentLifecycle(lifecycleEpoch)) return;
      let readiness = endpointReadiness();
      if (readiness === READINESS.UNAVAILABLE) {
        result = await this.recoverTransport('Claude endpoint unavailable follow-up', lifecycleEpoch);
        if (!this.isCurrentLifecycle(lifecycleEpoch)) return;
        readiness = endpointReadiness();
      }
      if (readiness === READINESS.READY) await this.reconcilePending();
      // The hand-off reruns a failed pass. An endpoint still away is not one: its listener reopens the watermark on attach.
      if (result.error) throw result.error;
    };
    recoverAndReconcile().catch(recoveryError => {
      this.logger(`Claude endpoint recovery failed: ${caughtError(recoveryError).message}`);
      this.handOffFailedRecovery('Claude endpoint unavailable', lifecycleEpoch);
    });
  }

  async verifyOrdinaryNative(binding, options = {}) {
    if (!this.state.isOrdinaryBinding?.(binding)) return null;
    if (!this.providers[binding.provider] || typeof this.providers[binding.provider].dispatch !== 'function') {
      throw new Error(`${binding.provider} delivery provider is unavailable for ordinary binding`);
    }
    const proof = await this.ordinaryNativePreflight(binding, options);
    if (options.signal?.aborted) throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Codex native preflight was stopped');
    if (options.deadline !== undefined && Date.now() >= options.deadline) throw recoveryError(CODEX_VALIDATION_KINDS.DEADLINE, 'Codex native preflight deadline exceeded');
    if (!proof || typeof proof !== 'object') throw new Error(`${binding.provider} native preflight returned no proof`);
    if (!this.isCurrentBinding(binding)) throw recoveryError('stale', `ordinary ${binding.provider} binding changed during native preflight`);
    const recorded = this.state.recordOrdinaryPreflight(binding, proof);
    if (!recorded) throw recoveryError('stale', `ordinary ${binding.provider} binding changed before native preflight was recorded`);
    return proof;
  }

  async recoverInbound(signal, reason, lifecycleEpoch = this.lifecycleEpoch, channelIds = null, recoveryDeadline = null,
    recoveryPolicy = RECOVERY_POLICIES.FULL) {
    if (signal?.aborted || !this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
    const deadline = recoveryDeadline ?? (Date.now() + this.recoveryTimeoutMs);
    let baseReason = String(reason || '');
    let previousReason;
    do {
      previousReason = baseReason;
      baseReason = baseReason.replace(/(?: full follow-up| boundary retry| follow-up)$/, '');
    } while (baseReason !== previousReason);
    const selectedChannels = channelIds ? new Set(channelIds) : null;
    let bindings = this.state.listBindings().filter(binding => binding.active &&
      (!selectedChannels || selectedChannels.has(binding.channelId)));
    const isBeforeBindingPriority = binding => {
      if (binding.provider !== 'codex' || !this.state.isOrdinaryBinding(binding)) return false;
      const watermark = this.state.getIntakeWatermark(binding.channelId);
      return isNativeProofBeforeBindingBoundary(watermark?.state, watermark?.detail);
    };
    const prioritized = [];
    const deferred = [];
    for (const binding of bindings) {
      if (isBeforeBindingPriority(binding)) prioritized.push(binding);
      else deferred.push(binding);
    }
    if (prioritized.length) bindings = prioritized.concat(deferred);
    const hasCoveredReadyWatermark = currentBoundary => currentBoundary?.state === READINESS.READY &&
      ((currentBoundary.last_seen_id === null && currentBoundary.recovered_through_id === null) ||
        (typeof currentBoundary.last_seen_id === 'string' && currentBoundary.last_seen_id.length > 0 &&
          typeof currentBoundary.recovered_through_id === 'string' && currentBoundary.recovered_through_id.length > 0 &&
          compareDiscordIds(currentBoundary.recovered_through_id, currentBoundary.last_seen_id) >= 0));
    const classifyReadiness = (currentBinding, currentBoundary) => {
      if (currentBoundary?.state === READINESS.READY &&
          (currentBinding?.readiness === READINESS.READY ||
            (currentBinding?.readiness === READINESS.RECOVERING && hasCoveredReadyWatermark(currentBoundary)))) return READINESS.READY;
      const retryableBoundary = isRetryableIntakeBoundary(currentBoundary) || isInterruptedRetryBoundary(currentBoundary);
      if (currentBinding?.readiness === READINESS.GAP) return READINESS.GAP;
      if (currentBinding?.readiness === READINESS.UNAVAILABLE) return READINESS.UNAVAILABLE;
      if (!retryableBoundary && currentBoundary?.state === READINESS.GAP) return READINESS.GAP;
      if (currentBoundary?.state === READINESS.UNAVAILABLE &&
          !retryableBoundary) return READINESS.UNAVAILABLE;
      if (currentBinding?.readiness === READINESS.PENDING || currentBoundary?.state === READINESS.PENDING || retryableBoundary) return READINESS.PENDING;
      if (currentBinding?.readiness === READINESS.RECOVERING && currentBoundary?.state === READINESS.READY &&
          currentBoundary.last_seen_id && (!currentBoundary.recovered_through_id ||
            compareDiscordIds(currentBoundary.last_seen_id, currentBoundary.recovered_through_id) > 0)) return READINESS.PENDING;
      if (currentBoundary?.state === READINESS.UNAVAILABLE) return READINESS.UNAVAILABLE;
      return null;
    };
    const isRetryableRecoveryBoundary = boundary => boundary &&
      (isRetryableIntakeBoundary(boundary) || isInterruptedRetryBoundary(boundary) ||
        isNativeProofRetryBoundary(boundary.state, boundary.detail));
    const nativeProofHeld = channelId => {
      const boundary = this.state.getIntakeWatermark(channelId);
      return isNativeProofRetryBoundary(boundary?.state, boundary?.detail);
    };
    const scheduleRecoveryRetry = (channelId, retryDeadline) => {
      if (this.stopping || this.recoveryRetryScheduledChannels.has(channelId) || nativeProofHeld(channelId)) return;
      this.recoveryRetryScheduledChannels.add(channelId);
      scheduleMicrotask('intake boundary retry', () => {
        this.recoveryRetryScheduledChannels.delete(channelId);
        this.recoveryHandoff.attempt(`intake boundary retry ${channelId}`, () => retryChannel(channelId, retryDeadline),
          () => retryChannel(channelId, Date.now() + this.recoveryTimeoutMs));
      }, this.logger);
    };
    // A stop, a restart or a held native proof leaves the channel to the recovery that owns it.
    const retryChannel = (channelId, retryDeadline) => {
      if (this.stopping || !this.isCurrentLifecycle(lifecycleEpoch) || nativeProofHeld(channelId)) return HANDOFF_NOT_RUN;
      return recoverChannel(channelId, retryDeadline);
    };
    // Transport recovery reports a pass that threw as a result, so its error goes to the hand-off to run the retry again.
    const recoverChannel = (channelId, retryDeadline) => this.recoverTransport(reason, lifecycleEpoch, [channelId], retryDeadline, { recoveryPolicy })
      .then(recovery => { if (recovery.error) throw recovery.error; })
      .catch(error => {
        this.recoveryHandoff.retry(`intake boundary retry ${channelId}`,
          () => retryChannel(channelId, Date.now() + this.recoveryTimeoutMs), error);
      });
    let failure = null;
    for (const binding of bindings) {
      if (signal.aborted || !this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
      if (Date.now() >= deadline) {
        const watermark = this.state.getIntakeWatermark(binding.channelId);
        const nativeProofHeld = isNativeProofRetryBoundary(watermark?.state, watermark?.detail);
        const genericRetry = isRetryableIntakeBoundary(watermark) || isInterruptedRetryBoundary(watermark);
        const beforeNativeProof = binding.provider === 'codex' && this.state.isOrdinaryBinding(binding) &&
          !genericRetry && ![READINESS.GAP, READINESS.UNAVAILABLE].includes(watermark?.state);
        if (nativeProofHeld || beforeNativeProof) {
          const detail = nativeProofHeld ? watermark.detail
            : nativeProofDeadlineDetail(NATIVE_PROOF_PHASES.BEFORE_BINDING, deadline);
          const recorded = await this.recordBoundary(binding, null, READINESS.UNAVAILABLE, detail,
            watermark?.gap_from ?? watermark?.recovered_through_id, watermark?.gap_to ?? null,
            signal, deadline, watermark, binding.readiness);
          if (recorded?.watermark) failure ||= { ready: false, state: READINESS.UNAVAILABLE };
          else {
            const currentBinding = this.state.getBinding(binding.channelId);
            const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
            const currentState = classifyReadiness(currentBinding, currentBoundary);
            failure ||= { ready: false, state: currentState || READINESS.UNAVAILABLE };
          }
          continue;
        }
        const currentState = classifyReadiness(binding, watermark);
        if (currentState === READINESS.READY) {
          // The shared deadline can expire before this route is visited. A
          // persisted READY marker does not prove this startup pass fetched its
          // channel and history, so give it the same fresh scoped retry as a
          // recovering route.
          if ([READINESS.READY, READINESS.RECOVERING].includes(binding.readiness)) {
            scheduleRecoveryRetry(binding.channelId, Date.now() + this.recoveryTimeoutMs);
          }
          continue;
        }
        if (isRetryableRecoveryBoundary(watermark) ||
            [READINESS.PENDING, READINESS.GAP, READINESS.UNAVAILABLE].includes(watermark?.state)) {
          if (currentState === READINESS.PENDING || isRetryableRecoveryBoundary(watermark)) {
            scheduleRecoveryRetry(binding.channelId, Date.now() + this.recoveryTimeoutMs);
            failure ||= { ready: false, state: watermark?.state || 'unavailable' };
          } else if (watermark && [READINESS.GAP, READINESS.UNAVAILABLE].includes(watermark.state)) {
            // F13: an expired deadline on an already-terminal watermark must restore
            // the RECOVERING binding's durable readiness through the existing
            // expected-boundary/readiness guard, preserving cursor/gap bounds and
            // detail. A newer READY/PENDING or changed binding must not be overwritten.
            const recorded = await this.recordBoundary(binding, null, watermark.state,
              watermark.detail || `${reason} intake ${watermark.state}`, watermark.gap_from, watermark.gap_to,
              signal, deadline, watermark, binding.readiness);
            if (recorded?.watermark) failure ||= { ready: false, state: watermark.state };
            else {
              const currentBinding = this.state.getBinding(binding.channelId);
              const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
              const restoredState = classifyReadiness(currentBinding, currentBoundary);
              failure ||= { ready: false, state: restoredState || 'unavailable' };
            }
          } else {
            failure ||= { ready: false, state: watermark?.state || 'unavailable' };
          }
        } else {
          const classified = binding.provider === 'codex' && this.state.isOrdinaryBinding(binding)
            ? { state: READINESS.UNAVAILABLE, detail: nativeProofDeadlineDetail(NATIVE_PROOF_PHASES.BEFORE_BINDING, deadline) }
            : classifyRecoveryFailure(recoveryError(CODEX_VALIDATION_KINDS.DEADLINE,
              `${reason} recovery exceeded ${this.recoveryTimeoutMs}ms`));
          const recorded = await this.recordBoundary(binding, null, classified.state, classified.detail,
            watermark?.recovered_through_id, null, signal, deadline, watermark, binding.readiness);
          if (recorded?.watermark) failure ||= { ready: false, state: classified.state };
          else {
            const currentBinding = this.state.getBinding(binding.channelId);
            const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
            const currentState = classifyReadiness(currentBinding, currentBoundary);
            failure ||= { ready: false, state: currentState || 'unavailable' };
          }
        }
        continue;
      }
      const handoffRecovery = this.state.recoverInterruptedOrdinaryHandoffIntake?.(binding.channelId, binding);
      if (handoffRecovery?.deferred) {
        this.scheduleDeferredHandoffRecovery(binding.channelId);
        continue;
      }
      const recovering = this.state.setBindingReadiness(binding.channelId, READINESS.RECOVERING, `${reason} intake recovery in progress`, binding);
      if (!recovering) {
        const currentBinding = this.state.getBinding(binding.channelId);
        const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
        const currentState = classifyReadiness(currentBinding, currentBoundary);
        if (currentState === READINESS.READY) continue;
        if (currentState === READINESS.PENDING && !this.stopping) {
          recoverChannel(binding.channelId, deadline);
        }
        failure ||= { ready: false, state: currentState || 'unavailable' };
        continue;
      }
      let watermark = this.state.getIntakeWatermark(binding.channelId);
      let ownedBoundary = watermark;
      let ownedReadiness = recovering.readiness;
      // Capture the qualified coverage input from the owned snapshot before any
      // reconciliation write in this pass can replace the boundary detail. A cursor
      // qualifies only when it is a string of decimal digits ("0" included).
      const ownedCoverageCursor = watermark?.recovered_through_id;
      // A pass that starts from the closing-custody marker under the attempt that queued it is the one retry: it records
      // gap if custody is still ahead. A pass under another lifecycle or deadline gets its own retry.
      const closingCustodyAttempt = this.closingCustodyRetries.get(binding.channelId);
      const closingCustodyRetry = typeof watermark?.detail === 'string' && watermark.detail.endsWith(CLOSING_CUSTODY_DETAIL) &&
        closingCustodyAttempt?.lifecycleEpoch === lifecycleEpoch && closingCustodyAttempt.deadline === deadline;
      const currentRecovery = () => this.isCurrentBinding(binding) &&
        this.state.getBinding(binding.channelId)?.readiness === ownedReadiness;
      const classifyCurrentReadiness = () => {
        if (!this.isCurrentBinding(binding)) return null;
        const currentBinding = this.state.getBinding(binding.channelId);
        const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
        const state = classifyReadiness(currentBinding, currentBoundary);
        return state ? { state, binding: currentBinding, watermark: currentBoundary } : null;
      };
      const adoptCurrentReadiness = () => {
        const current = classifyCurrentReadiness();
        if (!current) return null;
        if (current.state === READINESS.READY || current.state === READINESS.PENDING) {
          ownedReadiness = current.state;
          ownedBoundary = current.watermark;
          watermark = current.watermark;
        }
        return current;
      };
      const queueRecoveryIfPending = (retryDeadline = deadline) => {
        if (this.stopping) return;
        const current = classifyCurrentReadiness();
        if (current?.state !== READINESS.PENDING) return;
        scheduleRecoveryRetry(binding.channelId, retryDeadline);
      };
      const recordOwnedBoundary = async (owner, channel, nextState, detail, gapFrom, gapTo, signal, deadline, expectedBoundary) => {
        if (nextState === READINESS.GAP || nextState === READINESS.UNAVAILABLE) {
          if (!currentRecovery()) {
            const current = adoptCurrentReadiness();
            if (current?.state === READINESS.READY) return { watermark: current.watermark, concurrentReady: true };
            if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
            return null;
          }
          const currentBoundary = this.state.getIntakeWatermark(binding.channelId);
          if (currentBoundary?.state === READINESS.GAP || currentBoundary?.state === READINESS.UNAVAILABLE) {
            // F13: a terminal watermark already owns the route. Route the refusal
            // through the existing guarded boundary writer with the ORIGINAL watermark
            // and expected RECOVERING readiness so the binding is restored to the
            // durable terminal state, not left RECOVERING. The newer watermark and a
            // changed binding/readiness are fenced by markIntakeBoundary.
            const restored = await this.recordBoundary(owner, channel, currentBoundary.state,
              currentBoundary.detail || detail, currentBoundary.gap_from, currentBoundary.gap_to,
              signal, deadline, currentBoundary, ownedReadiness);
            if (restored?.watermark) ownedReadiness = restored.watermark.state;
            if (!restored) {
              const current = adoptCurrentReadiness();
              if (current?.state === READINESS.READY) return { watermark: current.watermark, concurrentReady: true };
              if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
            }
            return restored;
          }
          if (currentBoundary) {
            expectedBoundary = currentBoundary;
            gapFrom = currentBoundary.recovered_through_id;
          }
        }
        const result = await this.recordBoundary(owner, channel, nextState, detail, gapFrom, gapTo, signal, deadline, expectedBoundary, ownedReadiness);
        if (result?.watermark) ownedReadiness = result.watermark.state;
        if (result && !currentRecovery()) queueRecoveryIfPending();
        if (!result) {
          const current = adoptCurrentReadiness();
          if (current?.state === READINESS.READY) return { watermark: current.watermark, concurrentReady: true };
          queueRecoveryIfPending();
        }
        return result;
      };
      let retryBoundary = null;
      if (isRetryableRecoveryBoundary(watermark)) {
        retryBoundary = watermark;
      }
      let nativeProofRetryDetail = retryBoundary && isNativeProofRetryBoundary(retryBoundary.state, retryBoundary.detail)
        ? retryBoundary.detail : null;
      if (watermark && ['gap', 'unavailable'].includes(watermark.state) && !retryBoundary) {
        // F13: route the pre-fetch terminal refusal through recordBoundary with the
        // original watermark and expected RECOVERING readiness so the binding is
        // restored to the durable terminal state without a raw readiness write. A
        // newer READY/PENDING or changed binding/lifecycle/generation is not overwritten.
        const recorded = await this.recordBoundary(binding, null, watermark.state,
          watermark.detail || `${reason} intake ${watermark.state}`, watermark.gap_from, watermark.gap_to,
          signal, deadline, watermark, ownedReadiness);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        else {
          const current = adoptCurrentReadiness();
          if (current?.state === READINESS.READY) continue;
          if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
        }
        failure ||= { ready: false, state: watermark.state };
        continue;
      }
      let channel;
      let recoveryAttempted = false;
      try {
        channel = await waitForRecoveryOperation(waitSignal => {
          if (retryBoundary) {
            const beforeBindingRetry = isNativeProofBeforeBindingBoundary(retryBoundary.state, retryBoundary.detail);
            const nativeProofRetry = isNativeProofRetryBoundary(retryBoundary.state, retryBoundary.detail);
            let retryDetail;
            if (beforeBindingRetry) retryDetail = nativeProofDeadlineDetail(NATIVE_PROOF_PHASES.PREFLIGHT, deadline);
            else if (nativeProofRetry) retryDetail = retryBoundary.detail;
            else retryDetail = retryPendingBoundaryDetail(reason, retryBoundary);
            if (nativeProofRetry) nativeProofRetryDetail = retryDetail;
            const retrying = this.state.markIntakeBoundary(binding.channelId, 'pending', retryDetail,
              retryBoundary.gap_from, retryBoundary.gap_to, binding, null, retryBoundary, ownedReadiness);
            if (!retrying) throw recoveryError('stale', 'Discord intake boundary changed before channel recovery');
            watermark = retrying;
            ownedBoundary = retrying;
            ownedReadiness = retrying.state;
            retryBoundary = null;
          }
          recoveryAttempted = true;
          return recoveryFetch(() => withRequestSignal(waitSignal, () => this.client.channels.fetch(binding.channelId)));
        }, signal, deadline);
        if (!channel) throw new Error('Discord channel is unavailable');
      } catch (error) {
        const read = caughtReader(error);
        const kind = recoveryKind(error, read);
        if (kind === CODEX_VALIDATION_KINDS.STOPPED) return { ready: false, state: 'stopped' };
        if (kind === CODEX_VALIDATION_KINDS.DEADLINE && retryBoundary && !recoveryAttempted) {
          const restored = this.state.markIntakeBoundary(binding.channelId, retryBoundary.state,
            retryBoundary.detail || `${reason} retry deadline expired`, retryBoundary.gap_from,
            retryBoundary.gap_to, binding, null, retryBoundary, ownedReadiness);
          if (restored) {
            scheduleRecoveryRetry(binding.channelId, Date.now() + this.recoveryTimeoutMs);
            failure ||= { ready: false, state: 'unavailable' };
          }
          else {
            const current = adoptCurrentReadiness();
            if (current?.state === READINESS.READY) continue;
            if (current?.state === READINESS.PENDING) {
              scheduleRecoveryRetry(binding.channelId, Date.now() + this.recoveryTimeoutMs);
            }
            failure ||= { ready: false, state: current?.state || 'unavailable' };
          }
          continue;
        }
        if (kind === 'stale') {
          const current = adoptCurrentReadiness();
          if (current?.state === READINESS.READY) continue;
          if (current?.state === READINESS.PENDING) {
            retryBoundary = current.watermark;
            queueRecoveryIfPending();
          }
          failure ||= { ready: false, state: current?.state || 'unavailable', error: caughtError(error, read) };
          continue;
        }
        const transientChannelLookup = error instanceof Error && isRetryableFetchBoundary(READINESS.UNAVAILABLE, read('message'));
        const nativeProofRetry = typeof nativeProofRetryDetail === 'string' &&
          (!recoveryAttempted || transientChannelLookup);
        const classified = classifyRecoveryFailure(error, read);
        const retryState = nativeProofRetry ? READINESS.UNAVAILABLE : classified.state;
        const retryDetail = nativeProofRetry ? nativeProofRetryDetail : classified.detail;
        const recorded = await recordOwnedBoundary(binding, null, retryState, retryDetail,
          ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: retryState, error: caughtError(error, read) };
        continue;
      }
      if (!currentRecovery()) {
        const current = adoptCurrentReadiness();
        if (current?.state === READINESS.READY) continue;
        if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
        failure ||= { ready: false, state: current?.state || 'unavailable' };
        continue;
      }
      const ordinary = this.state.isOrdinaryBinding?.(binding);
      if (ordinary && channel.guildId && channel.guildId !== binding.guildId) {
        const error = new Error('Discord channel is outside the configured guild');
        const recorded = await recordOwnedBoundary(binding, channel, 'unavailable', error.message, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: 'unavailable', error };
        continue;
      }
      if (ordinary) {
        const preflightController = new AbortController();
        const relayAbort = () => preflightController.abort();
        signal?.addEventListener('abort', relayAbort, { once: true });
        try {
          await waitForRecoveryOperation(
            () => this.verifyOrdinaryNative(binding, { signal: preflightController.signal, deadline }),
            signal,
            deadline,
            () => preflightController.abort()
          );
        } catch (error) {
          const kind = recoveryKind(error);
          if (kind === CODEX_VALIDATION_KINDS.STOPPED) return { ready: false, state: 'stopped' };
          if (kind === 'stale') {
            const current = adoptCurrentReadiness();
            if (current?.state === READINESS.READY) continue;
            if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
            failure ||= { ready: false, state: current?.state || 'unavailable', error: caughtError(error) };
            continue;
          }
          const preflightReason = ['Claude endpoint unavailable', 'ordinary-bind', 'reconnect', 'startup'].includes(baseReason);
          const classified = classifyRecoveryFailure(error);
          let detail = classified.detail;
          if (kind !== CODEX_VALIDATION_KINDS.DEADLINE && preflightReason && binding.provider === 'claude') {
            detail = `${CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX} ${classified.detail}`;
          } else if (kind !== CODEX_VALIDATION_KINDS.DEADLINE && preflightReason && binding.provider === 'codex') {
            detail = `Codex transcript proof unavailable before event write: ${classified.detail}`;
          }
          const nativeDeadline = binding.provider === 'codex' && kind === CODEX_VALIDATION_KINDS.DEADLINE;
          if (nativeDeadline) detail = nativeProofDeadlineDetail(NATIVE_PROOF_PHASES.PREFLIGHT, deadline);
          const heldState = nativeDeadline ? READINESS.UNAVAILABLE : classified.state;
          const recorded = await recordOwnedBoundary(binding, channel, heldState, detail, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
          if (recorded?.watermark) ownedBoundary = recorded.watermark;
          if (!recorded?.concurrentReady) failure ||= { ready: false, state: heldState, error: caughtError(error) };
          continue;
        } finally {
          signal?.removeEventListener('abort', relayAbort);
          preflightController.abort();
        }
      }
      if (!ordinary && !conductorMarkerMatchesTopic(channel.topic, binding)) {
        const error = new Error('Discord channel topic does not identify the current conductor and native generation');
        const recorded = await recordOwnedBoundary(binding, channel, 'unavailable', error.message, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: 'unavailable', error };
        continue;
      }
      if (!this.fetchHistoryInjected && typeof channel.messages?.fetch !== 'function') {
        const error = new Error('Discord history fetch is unavailable for intake recovery');
        const recorded = await recordOwnedBoundary(binding, channel, 'unavailable', error.message, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: 'unavailable', error };
        continue;
      }
      const permission = this.historyPermission(channel, { requireSend: ordinary });
      if (!permission.known || !permission.allowed) {
        let detail = 'Discord channel history permission is unknown';
        if (permission.known && ordinary) detail = 'Discord channel lacks history or reply permission';
        else if (permission.known) detail = 'Discord channel lacks ViewChannel or ReadMessageHistory';
        const error = new Error(detail);
        const recorded = await recordOwnedBoundary(binding, channel, 'unavailable', error.message, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: 'unavailable', error };
        continue;
      }
      let qualifiedEmptyBaseline = false;
      if (watermark?.state === READINESS.READY && !watermark.last_seen_id && !watermark.recovered_through_id) {
        // An upgraded empty READY watermark is verified empty coverage, not an
        // unknown baseline. Qualify it without replaying historical messages.
        const migrated = this.state.setIntakeBaseline(
          binding.channelId,
          '0',
          `${reason} verified empty history baseline`,
          binding,
          watermark
        );
        if (!migrated) {
          const current = adoptCurrentReadiness();
          if (current?.state === READINESS.READY) continue;
          if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
          failure ||= { ready: false, state: current?.state || READINESS.PENDING };
          continue;
        }
        ownedBoundary = migrated;
        watermark = migrated;
        qualifiedEmptyBaseline = true;
        const recorded = await recordOwnedBoundary(
          binding,
          channel,
          READINESS.PENDING,
          `${reason} verified empty history baseline`,
          null,
          null,
          signal,
          deadline,
          migrated
        );
        if (!recorded?.watermark || recorded.stale || recorded.blocked || (!recorded.concurrentReady && !currentRecovery())) {
          failure ||= { ready: false, state: READINESS.PENDING };
          continue;
        }
      }
      // A genuinely new parent route may only install its history boundary from a
      // permission-qualified covered cursor on the owned snapshot. A null/unknown
      // historical parent refuses visibly HERE, before any history request: no
      // cutoff is ever inferred from newest history, last_seen_id, channel id,
      // channel creation time, wall clock, or a later retry.
      if (!qualifiedEmptyBaseline && refusesUnqualifiedBaseline({ coveredCursor: ownedCoverageCursor })) {
        const refusalDetail = watermark
          ? retryPendingBoundaryDetail(`${reason} baseline refused without historical coverage`, watermark)
          : `${reason} history boundary requires qualified historical coverage`;
        const refused = await recordOwnedBoundary(binding, channel, READINESS.PENDING,
          refusalDetail, ownedBoundary?.recovered_through_id, null, signal, deadline, ownedBoundary);
        if (refused?.watermark) ownedBoundary = refused.watermark;
        if (!refused?.concurrentReady) failure ||= { ready: false, state: READINESS.PENDING };
        continue;
      }
      watermark = this.state.getIntakeWatermark(binding.channelId);
      let after = watermark?.recovered_through_id || null;
      let pages = 0;
      let total = 0;
      let complete = false;
      let attemptedId = null;
      try {
        while (pages < this.historyMaxPages && total < this.historyMaxMessages && Date.now() < deadline) {
          if (signal.aborted || !this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
          const options = { limit: this.historyPageLimit, signal };
          if (after) options.after = after;
          const page = this.historyMessages(await waitForRecoveryOperation(
            waitSignal => recoveryFetch(() => withRequestSignal(waitSignal, () => this.fetchHistory(channel, options))), signal, deadline));
          const readForwards = this.readForwardedPage(page);
          if (readForwards) await waitForRecoveryOperation(readForwards, signal, deadline);
          if (!currentRecovery()) throw recoveryError('stale', 'Discord recovery binding changed during history fetch');
          const fetchedBoundary = this.state.getIntakeWatermark(binding.channelId);
          if (fetchedBoundary?.state === READINESS.GAP || fetchedBoundary?.state === READINESS.UNAVAILABLE) {
            throw recoveryError('stale', 'Discord intake boundary changed during history fetch');
          }
          if (fetchedBoundary) ownedBoundary = fetchedBoundary;
          pages += 1;
          if (!page.length) { complete = true; break; }
          if (page.some(message => typeof message?.id !== 'string' || !message.id)) throw new Error('Discord history message has no stable ID');
          page.sort((a, b) => compareDiscordIds(a.id, b.id));
          const fresh = after ? page.filter(message => compareDiscordIds(message.id, after) > 0) : page;
          if (!fresh.length) { complete = true; break; }
          for (const message of fresh) {
            if (total >= this.historyMaxMessages) break;
            if (signal.aborted || !this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
            if (Date.now() >= deadline) throw recoveryError(CODEX_VALIDATION_KINDS.DEADLINE, 'Discord recovery deadline exceeded while admitting history');
            attemptedId = message.id;
            const admitted = await this.consumer.intakeMessage(this.normalizeFetchedMessage(message, channel), false, message.id, binding, false, signal, deadline, true);
            if (admitted?.stale) throw recoveryError('stale', 'Discord recovery binding changed during history intake');
            if (!currentRecovery()) throw recoveryError('stale', 'Discord recovery binding changed during history intake');
            const afterIntake = this.state.getIntakeWatermark(binding.channelId);
            if (afterIntake?.state === READINESS.GAP || afterIntake?.state === READINESS.UNAVAILABLE) {
              throw recoveryError('stale', 'Discord intake boundary changed during history intake');
            }
            if (afterIntake) ownedBoundary = afterIntake;
            total += 1;
            if (!after || compareDiscordIds(message.id, after) > 0) after = message.id;
          }
          if (total >= this.historyMaxMessages) break;
          if (fresh.length < page.length && page.length === this.historyPageLimit) {
            throw new Error('Discord history page overlapped the cursor without complete coverage');
          }
          if (page.length < this.historyPageLimit) { complete = true; break; }
        }
      } catch (error) {
        const kind = recoveryKind(error);
        if (kind === CODEX_VALIDATION_KINDS.STOPPED) return { ready: false, state: 'stopped' };
        if (kind === 'stale') {
          const current = adoptCurrentReadiness();
          if (current?.state === READINESS.READY) continue;
          if (current?.state === READINESS.PENDING) queueRecoveryIfPending();
          failure ||= { ready: false, state: current?.state || 'unavailable', error: caughtError(error) };
          continue;
        }
        const classified = classifyRecoveryFailure(error);
        const recorded = await recordOwnedBoundary(binding, channel, classified.state, classified.detail, ownedBoundary?.recovered_through_id, attemptedId || after, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: classified.state, error: caughtError(error) };
        continue;
      }
      if (!complete) {
        const pageBoundReached = pages >= this.historyMaxPages;
        const messageBoundReached = total >= this.historyMaxMessages;
        const classified = pageBoundReached || messageBoundReached
          ? { state: READINESS.GAP, detail: pageBoundReached
            ? `history page bound ${this.historyMaxPages} reached`
            : `history message bound ${this.historyMaxMessages} reached` }
          : classifyRecoveryFailure(recoveryError(CODEX_VALIDATION_KINDS.DEADLINE,
            `history recovery deadline ${this.recoveryTimeoutMs}ms reached`));
        const recorded = await recordOwnedBoundary(binding, channel, classified.state, classified.detail, ownedBoundary?.recovered_through_id, after, signal, deadline, ownedBoundary);
        if (recorded?.watermark) ownedBoundary = recorded.watermark;
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: classified.state };
        continue;
      }
      const boundary = await recordOwnedBoundary(binding, channel, 'ready', `${reason} watermark backfill complete`, null, null, signal, deadline, ownedBoundary);
      if (!boundary || boundary.stale || boundary.blocked || (!boundary.concurrentReady && !currentRecovery())) {
        failure ||= { ready: false, state: 'unavailable' };
        continue;
      }
      const finalWatermark = this.state.getIntakeWatermark(binding.channelId);
      const finalBinding = this.state.getBinding(binding.channelId);
      const liveCustodyAhead = finalWatermark?.last_seen_id && (!finalWatermark.recovered_through_id || compareDiscordIds(finalWatermark.last_seen_id, finalWatermark.recovered_through_id) > 0);
      if (liveCustodyAhead && !closingCustodyRetry) {
        // Custody accepted during the close still needs one bounded history reread.
        const retryDeadline = Date.now() + this.recoveryTimeoutMs;
        this.closingCustodyRetries.set(binding.channelId, { lifecycleEpoch, deadline: retryDeadline });
        const retrying = await recordOwnedBoundary(binding, channel, READINESS.PENDING, `${reason} ${CLOSING_CUSTODY_DETAIL}`,
          null, null, signal, deadline, finalWatermark);
        queueRecoveryIfPending(retryDeadline);
        if (!retrying?.concurrentReady) failure ||= { ready: false, state: classifyCurrentReadiness()?.state || READINESS.PENDING };
      } else if (liveCustodyAhead || (finalBinding?.readiness !== READINESS.READY && finalBinding?.readiness !== READINESS.UNAVAILABLE)) {
        const detail = liveCustodyAhead
          ? CLOSING_CUSTODY_DETAIL
          : 'binding readiness changed while recovery readiness was closing';
        const recorded = await recordOwnedBoundary(binding, channel, 'gap', detail, finalWatermark?.recovered_through_id, finalWatermark?.last_seen_id, signal, deadline, finalWatermark);
        if (!recorded?.concurrentReady) failure ||= { ready: false, state: 'gap' };
      }
    }
    const recordUnrecoveredEnrollment = enrollment => {
      const currentEnrollment = this.state.getThreadEnrollment(enrollment.threadId);
      if (currentEnrollment && this.threadDeadlineRetry.ownsDelivery(enrollment.threadId, currentEnrollment)) return;
      if (currentEnrollment?.active && [THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(currentEnrollment.state)) {
        this.threadDeadlineRetry.observe(currentEnrollment);
        failure ||= { ready: false, state: currentEnrollment.state };
      } else if (currentEnrollment?.active && currentEnrollment.state === THREAD_STATES.PENDING && !this.isPreAdoptionRetryableThread(enrollment.threadId)) {
        if (!isDiscoveredThreadHistoryPending(currentEnrollment)) {
          const currentCount = this.liveIntakeCounts.get(enrollment.threadId) || 0;
          this.liveIntakeCounts.set(enrollment.threadId, Math.max(currentCount, this.liveCheckpointThreshold));
        }
        retryPendingThread(this, enrollment.threadId);
      }
    };
    if (recoveryPolicy !== RECOVERY_POLICIES.THREAD_DISCOVERY) {
      for (const enrollment of this.state.listThreadEnrollments()) {
        if (!enrollment.active || (selectedChannels && !selectedChannels.has(enrollment.parentChannelId) && !selectedChannels.has(enrollment.threadId))) continue;
        const recovered = await recoverThread(this, enrollment, signal, lifecycleEpoch, waitForRecoveryOperation, false, deadline);
        if (!recovered) recordUnrecoveredEnrollment(enrollment);
      }
    }
    if (Date.now() >= deadline) return failure || { ready: true, state: 'ready' };
    const discovered = [];
    const discovery = discoverPendingThreads(this, selectedChannels, lifecycleEpoch, signal, deadline,
      waitForRecoveryOperation, discovered);
    if (discovery) {
      const error = await discovery;
      for (const enrollment of discovered) {
        const recovered = await recoverThread(this, enrollment, signal, lifecycleEpoch, waitForRecoveryOperation, false, deadline);
        if (!recovered) recordUnrecoveredEnrollment(enrollment);
      }
      if (error) return { ...(failure || { ready: true, state: 'ready' }), error };
    }
    return failure || { ready: true, state: 'ready' };
  }

  recoverTransport(reason, ...args) { return transportRecovery.recoverTransport.apply(this, arguments); }

  handOffFailedRecovery(reason, ...args) { return transportRecovery.handOffFailedRecovery.apply(this, arguments); }

  async reconcilePending(before = undefined, {
    allowPaused = false,
    readyOnly = false,
    channelIds = null,
    messageIds = null,
    onClaudeHandover,
    qualifiedThread = null,
    approvedResendsOnly = false,
    launchRelease = false
  } = {}) {
    const lifecycleEpoch = this.lifecycleEpoch;
    const connectionEpoch = this.connectionEpoch;
    while (this.recoveryPromise || this.recoveryFollowupPromise) {
      await (this.recoveryFollowupPromise || this.recoveryPromise).catch(() => {});
      if (!this.isCurrentLifecycle(lifecycleEpoch) || connectionEpoch !== this.connectionEpoch) return HANDOFF_NOT_RUN;
    }
    if (!this.isCurrentLifecycle(lifecycleEpoch)) return HANDOFF_NOT_RUN;
    if (approvedResendsOnly) {
      if (!this.transportReady || !messageIds?.length) return HANDOFF_NOT_RUN;
      const approved = new Set(this.state.undispatchedResendApprovals(messageIds).map(message => message.id));
      messageIds = messageIds.filter(id => approved.has(id));
      if (!messageIds.length) return HANDOFF_NOT_RUN;
    }
    const cutoff = before === undefined ? new Date().toISOString() : before;
    const hasReadyBinding = this.state.listBindings().some(binding => {
      return binding.active && binding.readiness === READINESS.READY;
    });
    if (!this.ready && !allowPaused && !hasReadyBinding) throw new Error('Discord gateway is not ready for recovery');
    this.recoveryController = new AbortController();
    const controller = this.recoveryController;
    this.recoveryPromise = this._reconcilePending(
      cutoff,
      controller.signal,
      readyOnly || allowPaused,
      channelIds,
      messageIds,
      onClaudeHandover,
      qualifiedThread,
      launchRelease ? new Set() : null
    );
    try { return await this.recoveryPromise; }
    finally {
      this.recoveryPromise = null;
      this.recoveryController = null;
      this.scheduleHeldLiveCheckpoints();
    }
  }

  _reconcilePending(before, signal, ...args) { return pendingReconciliation.reconcilePending.apply(this, arguments); }

  startDecisionRecovery(signal, channelIds = null, retiredOnly = false, launchRelease = null) {
    if (this.stopping || !this.decisionConsumer) return this.decisionRecoveryPromise;
    if (this.decisionRecoveryPromise) {
      // A recovery running for other channels leaves these clicks pending, so they get their own run after it.
      if (!decisionScopeCovers(this.decisionRecoveryScope, channelIds)) this.handOffDecisionRecovery(channelIds);
      // The running recovery listed its clicks when it started, so a click saved since then gets a run after it ends.
      else this.decisionRecoveryRequests.set(decisionRecoveryKey(channelIds), channelIds);
      return this.decisionRecoveryPromise;
    }
    const controller = new AbortController();
    const recoverySignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.decisionRecoveryController = controller;
    this.decisionRecoveryScope = retiredOnly ? new Set() : channelIds ? new Set(channelIds) : null;
    const work = Promise.resolve().then(() => this.decisionConsumer.recover(recoverySignal, channelIds, retiredOnly, launchRelease));
    const tracked = work.catch(error => {
      if (retiredOnly) throw error;
      this.handOffDecisionRecovery(channelIds, error);
      return [];
    }).finally(() => {
      this.answerNotices.refresh(true, recoverySignal);
    });
    this.decisionRecoveryPromise = tracked;
    this.inFlight.add(tracked);
    tracked.finally(() => {
      this.inFlight.delete(tracked);
      if (this.decisionRecoveryPromise === tracked) this.decisionRecoveryPromise = null;
      if (this.decisionRecoveryController === controller) this.decisionRecoveryController = null;
      for (const requested of this.decisionRecoveryRequests.values()) this.handOffDecisionRecovery(requested);
      this.decisionRecoveryRequests.clear();
    }).catch(() => {});
    return tracked;
  }

  // The hand-off waits for the scoped decision pass so a failed journal read keeps the request queued.
  handOffDecisionRecovery(channelIds, ...failure) {
    const scope = channelIds ? [...channelIds].sort() : null;
    this.recoveryHandoff.retry(decisionRecoveryKey(scope), async () => {
      try {
        return await this.reconcilePending(undefined, { readyOnly: true, channelIds: scope });
      } finally {
        await this.decisionRecoveryPromise;
      }
    }, ...failure);
  }

  async stop() {
    return gatewayLifecycleHandlers.stop.apply(this, arguments);
  }
}

module.exports = {
  DiscordGateway,
  RECOVERY_POLICIES,
  classifyReplyError,
  createSurfaceConsumer,
  discordIdAfter,
  eventToInput,
  fetchAgentAttachment,
  fetchDiscordChannel,
  normalizeAgentMessage,
  readSecret,
  requireInstalled,
  sendDiscordMessage,
  waitForRecoveryOperation,
};
