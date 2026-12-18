const createMessageRecoveryHandlers = (...args) => require('./state/message-recovery').createMessageRecoveryHandlers(...args);
const createReplyLifecycleHandlers = (...args) => require('./state/reply-lifecycle').createReplyLifecycleHandlers(...args);
const createMessageIntakeHandlers = (...args) => require('./state/message-intake').createMessageIntakeHandlers(...args);
const createTopicPublicationHandlers = (...args) => require('./state/topic-publication').createTopicPublicationHandlers(...args);
const createSchemaHandlers = (...args) => require('./state/schema').createSchemaHandlers(...args);
const createBindingLifecycleHandlers = (...args) => require('./state/binding-lifecycle').createBindingLifecycleHandlers(...args);
const createConductorCustodyHandlers = (...args) => require('./state/conductor-custody').createConductorCustodyHandlers(...args);
const createMessageDispatchHandlers = (...args) => require('./state/message-dispatch').createMessageDispatchHandlers(...args);
const createTransportReceiptHandlers = (...args) => require('./state/transport-receipts').createTransportReceiptHandlers(...args);
const { createReadinessHandlers } = require('./state/readiness');
const connectionReport = () => require('./state/connection-report');
const { createStatusHistoryHandlers } = require('./state/status-history');
const { OUT_OF_RANGE_ROWS, rowsListingOutOfRange } = require('./state/out-of-range-rows');
const { createConfigurationHandlers } = require('./state/configuration');
const { PREFIX: AGENT_PREFIX } = require('./agent-message');
const legacyAgentRequestRoute = require('./state/legacy-agent-request-route');
const { WATCHER_NOTICE_PREFIX, validateWatcherNotice } = require('./watcher-notice');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { assertNoStoreMaintenance } = require('./state/maintenance-lock');
const { BUSY_TIMEOUT_MS, openStore, refuseNonRegularStoreFiles, storeRecoveryRequired } = require('./state/store-open');
const { normalizeAttachments } = require('./attachments');
const { deserializeReplyContext } = require('./reply-context');
const { ORDINARY_RECEIPT_KINDS } = require('./ordinary/constants');
const { createOrdinaryRepository } = require('./ordinary');
const { createDirectPostHandlers, queryDirectPostRows, DIRECT_POST_OUTCOMES } = require('./state/direct-post');
const { createProvisionIntentHandlers } = require('./state/provision-intents');
const {
  removeDirectPostFile
} = require('./direct-post-file');
const {
  NATIVE_REPLY_FILE_PHASES,
  NATIVE_REPLY_FILE_PREPARATION,
  assertNativeReplyFileManifest,
  createNativeReplyFileHandlers
} = require('./state/native-reply-file');
const { createAgentCompletionHandlers } = require('./state/agent-completion');
const { createAgentRequestWithdrawalHandlers, AGENT_WITHDRAWAL_RECEIPTS } = require('./state/agent-request-withdrawal');
const {
  createWatcherNoticeHandlers,
  WATCHER_NOTICE_AUTHORITY,
  WATCHER_NOTICE_JOURNAL,
  WATCHER_NOTICE_PUBLICATION_SOURCE,
  WATCHER_NOTICE_RECEIPTS
} = require('./state/watcher-notice');
const { createBoardRefreshHandlers, BOARD_OUTCOMES, BOARD_RECEIPT_KINDS } = require('./state/board-refresh');
const { classifyProcessOwner, normalizeOwnerEvidence, OWNER_EVIDENCE } = require('./state/process-owner-evidence');
const { withMessageId } = require('./state/receipt-message-id');
const { createOrdinaryBindingHandlers } = require('./state/ordinary-binding');
const { createOrdinaryClaudeBindingHandlers } = require('./state/ordinary-binding-claude');
const {
  createThreadEnrollmentHandlers,
  THREAD_DEACTIVATION_DETAILS,
  THREAD_INTAKE_REASONS,
  THREAD_STATES,
  THREAD_RECEIPT_KINDS
} = require('./state/thread-enrollment');
const { threadBindingTransition } = require('./state/thread-enrollment/binding-transition');
const { currentThreadRefusal, isReturningRefusal, refusalTick } = require('../dist/state/thread-enrollment/refusals');
const { finishRefusedMessages, hasStagedRefusedMessages } = require('./state/thread-enrollment/refused-messages');
const {
  createIntakeHandlers,
  intakeBoundaryMatches,
  pauseOrdinaryHandoffIntake,
  restoreOrdinaryHandoffIntake,
  recoverInterruptedOrdinaryHandoffIntake,
  persistenceRefusal,
  qualifiedCoverageId
} = require('./state/intake');
const { ADOPTION_REFUSAL_DETAILS, PERSISTENCE_REFUSAL_DETAILS } = require('./discord/history-access');
const { createInteractionHandlers, INTERACTION_ORIGIN, INTERACTION_TRANSPORT } = require('./state/interaction');
const { createMessageReadHandlers } = require('./state/message-read');
const { HOLD_RELEASE, releaseUncertainHold } = require('./state/uncertain-hold-release');
const {
  createDecisionHandlers,
  DecisionError,
  DECISION_JOURNAL,
  DECISION_REASONS,
  DECISION_STATES,
  DECISION_RECEIPT_KINDS,
  DECISION_TRANSPORT_OUTCOMES,
  DECISION_WINNER_SOURCES,
  DECISION_NATIVE_OUTCOMES
} = require('./state/decision');
const {
  createCourierRouteHandlers,
  COURIER_ATTEMPT_STATES,
  COURIER_DELIVERY_STATUSES,
  COURIER_OUTCOMES,
  COURIER_RECEIPT_KINDS,
  COURIER_RECOVERY_REASONS,
  COURIER_RESULT_STATUSES,
  COURIER_ROUTE_STATES,
  COURIER_SOURCE_KINDS
} = require('./state/courier-route');
const {
  createTownHallJournalHandlers,
  readOsMachineId,
  recordMachineTag,
  TOWN_HALL_JOURNAL_RECEIPTS,
  TOWN_HALL_JOURNAL_STATES
} = require('./state/town-hall-journal');
const {
  createTownHallPublicationHandlers
} = require('./state/town-hall-publication');

const SCHEMA_VERSION = '1.8';
const PROVIDERS = Object.freeze({ CODEX: 'codex', CLAUDE: 'claude' });
const READINESS = Object.freeze({
  PENDING: 'pending',
  READY: 'ready',
  UNAVAILABLE: 'unavailable',
  RECOVERING: 'recovering',
  GAP: 'gap'
});
const INTAKE_BOUNDARY_DETAILS = Object.freeze({
  ORDINARY_HANDOFF: 'ordinary handoff fence'
});
const RECOVERY_LIMITS = Object.freeze({ pageSize: 100, maxPages: 10, maxMessages: 1000, timeoutMs: 30000 });
const MESSAGE_STATES = Object.freeze({
  ACCEPTED: 'accepted',
  DISPATCHING: 'dispatching',
  UNCERTAIN: 'uncertain',
  SUBMITTED: 'submitted',
  REPLY_READY: 'reply_ready',
  REPLYING: 'replying',
  REPLIED: 'replied',
  DISPATCH_FAILED: 'dispatch_failed',
  REPLY_FAILED: 'reply_failed',
  REPLY_UNKNOWN: 'reply_unknown',
  AGENT_HANDLED_WITHOUT_POST: 'agent_handled_without_post',
  REJECTED: 'rejected'
});
const readinessHandlers = createReadinessHandlers({ parseJson, THREAD_STATES, MESSAGE_STATES, RECOVERY_LIMITS });
const AGENT_COMPLETION_RECEIPTS = Object.freeze({
  RESULT_CONSUMED: 'result-consumed',
  REQUEST_HANDLED_WITHOUT_POST: 'agent-handled-without-post'
});
const TOPIC_PUBLICATION_STATES = Object.freeze({
  IN_FLIGHT: 'in_flight',
  UNKNOWN: 'unknown',
  PUBLISHED: 'published',
  NOT_PUBLISHED: 'not_published'
});
const TRANSPORT_RECEIPT_ATTEMPT = 'transport-receipt-attempt';
const TRANSPORT_RECEIPT_OUTCOME = 'transport-receipt-outcome';
const TRANSPORT_RECEIPT_OUTCOMES = Object.freeze(['sent', 'not_sent', 'rejected', 'rate_limited', 'unknown', 'stale']);
const NOT_SUBMITTED_NOTICE_RECEIPTS = Object.freeze({ ATTEMPT: 'not-submitted-notice-attempt', OUTCOME: 'not-submitted-notice-outcome' });
const DISPATCH_FAILED_NOTICE_RECEIPTS = Object.freeze({ ATTEMPT: 'dispatch-failed-notice-attempt', OUTCOME: 'dispatch-failed-notice-outcome' });
const NATIVE_ACK_RECEIPT = 'native-ack';
const DISPATCH_CLAIM_RECEIPT = 'dispatching';
// The Claude provider's error for a listener's 4xx answer, which is all a stored refusal records.
const LISTENER_REFUSAL_PREFIX = 'Claude channel rejected event: ';
function isListenerRefusalText(text) {
  return typeof text === 'string' && text.startsWith(LISTENER_REFUSAL_PREFIX) && /^4\d\d$/.test(text.slice(LISTENER_REFUSAL_PREFIX.length));
}
const REPLY_COMPLETED_WITHOUT_POST = 'reply-completed-without-post';

const DIRECT_POST_ATTEMPT = 'direct-post-attempt';
const DIRECT_POST_OUTCOME = 'direct-post-outcome';
const DIRECT_POST_FILE_PREPARATION = 'direct-post-file-preparation';
const DISPATCH_OUTCOMES = Object.freeze({ NOT_SUBMITTED: 'not_submitted' });

const ACTIVE_STATES = new Set([
  MESSAGE_STATES.ACCEPTED,
  MESSAGE_STATES.DISPATCHING,
  MESSAGE_STATES.UNCERTAIN,
  MESSAGE_STATES.SUBMITTED,
  MESSAGE_STATES.REPLY_READY,
  MESSAGE_STATES.REPLYING,
  MESSAGE_STATES.REPLY_FAILED,
  MESSAGE_STATES.REPLY_UNKNOWN
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const { REPLY_LIMIT, splitReply } = require('./reply-text');

const { StateCorruptError } = require('./state/errors');
const statusHistoryHandlers = createStatusHistoryHandlers({
  ACTIVE_STATES, MESSAGE_STATES, DECISION_RECEIPT_KINDS, StateCorruptError, DecisionError, compareDiscordIds
});
class BindingError extends Error {}
const configurationHandlers = createConfigurationHandlers({ assertText, BindingError });
class AuthorizationError extends Error {}
class StaleGenerationError extends Error {}
class UnresolvedWorkError extends Error {}

const ordinaryBindingHandlers = createOrdinaryBindingHandlers({
  BindingError,
  StaleGenerationError,
  MESSAGE_STATES,
  PROVIDERS,
  READINESS,
  UnresolvedWorkError,
  assertText,
  assertUuid,
  compareDiscordIds,
  bindingMatchesExpected,
  now
});

const directPostHandlers = createDirectPostHandlers({
  BindingError,
  StaleGenerationError,
  StateCorruptError,
  DIRECT_POST_ATTEMPT,
  DIRECT_POST_OUTCOME,
  DIRECT_POST_FILE_PREPARATION,
  DIRECT_POST_OUTCOMES,
  assertText,
  bindingMatchesExpected,
  parseJson,
  now
});

const nativeReplyFileHandlers = createNativeReplyFileHandlers({
  BindingError,
  AuthorizationError,
  StaleGenerationError,
  StateCorruptError,
  MESSAGE_STATES,
  DIRECT_POST_FILE_PREPARATION,
  NATIVE_ACK_RECEIPT,
  REPLY_LIMIT,
  assertProvider,
  assertText,
  assertUuid,
  parseJson,
  safeDetail,
  now
});

const agentCompletionHandlers = createAgentCompletionHandlers({
  AGENT_COMPLETION_RECEIPTS,
  MESSAGE_STATES,
  DIRECT_POST_ATTEMPT,
  DIRECT_POST_OUTCOME,
  NATIVE_REPLY_FILE_PHASES,
  assertText,
  assertProvider,
  assertUuid,
  parseJson,
  now,
  AuthorizationError,
  BindingError,
  StaleGenerationError,
  StateCorruptError
});

const agentRequestWithdrawalHandlers = createAgentRequestWithdrawalHandlers({
  MESSAGE_STATES,
  assertText,
  assertProvider,
  assertUuid,
  parseJson,
  now,
  AuthorizationError,
  BindingError,
  StaleGenerationError,
  StateCorruptError
});

const watcherNoticeHandlers = createWatcherNoticeHandlers({
  BindingError,
  AuthorizationError,
  StaleGenerationError,
  StateCorruptError,
  MESSAGE_STATES,
  NATIVE_REPLY_FILE_PHASES,
  assertText,
  assertUuid,
  now
});

const boardRefreshHandlers = createBoardRefreshHandlers();

const intakeHandlers = createIntakeHandlers({
  BindingError,
  READINESS,
  assertText,
  bindingMatchesExpected,
  compareDiscordIds,
  now
});

const interactionHandlers = createInteractionHandlers();
const messageReadHandlers = createMessageReadHandlers({ parseJson, deserializeReplyContext, normalizeAttachments, StateCorruptError, WATCHER_NOTICE_RECEIPTS, WATCHER_NOTICE_JOURNAL, validateWatcherNotice, AGENT_PREFIX, legacyAgentRequestRoute, WATCHER_NOTICE_PREFIX, interactionHandlers });
const decisionHandlers = createDecisionHandlers();

const threadEnrollmentHandlers = createThreadEnrollmentHandlers({
  BindingError,
  THREAD_STATES,
  READINESS,
  assertText,
  bindingMatchesExpected,
  compareDiscordIds,
  now
});

const courierRouteHandlers = createCourierRouteHandlers({
  BindingError,
  DISPATCH_CLAIM_RECEIPT,
  MESSAGE_STATES,
  PROVIDERS,
  READINESS,
  THREAD_STATES,
  assertText,
  assertUuid,
  assertProvider,
  parseJson,
  now
});

const townHallJournalHandlers = createTownHallJournalHandlers({
  BindingError,
  StateCorruptError,
  discordNonce
});

const townHallPublicationHandlers = createTownHallPublicationHandlers({
  BindingError,
  StateCorruptError,
  discordNonce,
  probePid: pid => process.kill(pid, 0)
});

const replyLifecycleHandlers = createReplyLifecycleHandlers({ assertProvider, assertText, assertUuid, StaleGenerationError, assertNativeReplyFileManifest, BindingError, REPLY_LIMIT, AuthorizationError, NATIVE_ACK_RECEIPT, MESSAGE_STATES, now, NATIVE_REPLY_FILE_PHASES, splitReply, discordNonce, safeDetail, REPLY_COMPLETED_WITHOUT_POST, rowReplyPart });

const messageIntakeHandlers = createMessageIntakeHandlers({
  assertText, bindingMatchesExpected, INTAKE_BOUNDARY_DETAILS, threadEnrollmentHandlers,
  compareDiscordIds, watcherNoticeHandlers, townHallJournalHandlers, BindingError, MESSAGE_STATES, now
});

const messageDispatchHandlers = createMessageDispatchHandlers({ BindingError, StaleGenerationError, AuthorizationError, MESSAGE_STATES, READINESS, NATIVE_ACK_RECEIPT, DISPATCH_CLAIM_RECEIPT, LISTENER_REFUSAL_PREFIX, parseJson, safeDetail, now, legacyAgentRequestRoute,
  RECONCILED_NOT_SUBMITTED: COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED,
  townHallJournalHandlers,
  recordAnswerHandOff: decisionHandlers.recordAnswerHandOff, recordRetiredDecisionClick: decisionHandlers.recordRetiredClick });

const transportReceiptHandlers = createTransportReceiptHandlers({
  assertText, BindingError, MESSAGE_STATES, INTERACTION_TRANSPORT, READINESS, bindingMatchesExpected,
  parseJson, TRANSPORT_RECEIPT_ATTEMPT, TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_OUTCOMES, NOT_SUBMITTED_NOTICE_RECEIPTS,
  DISPATCH_FAILED_NOTICE_RECEIPTS, DISPATCH_CLAIM_RECEIPT, NATIVE_ACK_RECEIPT, RECOVERY_LIMITS, discordNonce
});

function assertText(value, name, max = 512) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new TypeError(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function assertUuid(value, name = 'nativeId') {
  assertText(value, name, 80);
  if (!UUID.test(value)) throw new BindingError(`${name} must be an exact UUID`);
  return value;
}

function assertProvider(provider) {
  if (provider !== PROVIDERS.CODEX && provider !== PROVIDERS.CLAUDE) {
    throw new BindingError(`unsupported provider: ${provider}`);
  }
  return provider;
}

function assertConductorId(value) {
  return assertText(value, 'conductorId', 256);
}

function assertRepoKey(value) {
  assertText(value, 'repoKey', 1024);
  if (path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) throw new BindingError('repoKey must be a canonical repository identity, not a local path');
  return value;
}

function assertEndpoint(value) {
  assertText(value, 'endpoint', 180);
  if (!path.isAbsolute(value) || value.length > 90) throw new BindingError('endpoint must be a short absolute Unix socket path');
  return value;
}

function safeDetail(value) {
  if (value === undefined) return '{}';
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ error: 'unserializable detail' });
  }
}

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function now() {
  return new Date().toISOString();
}

function compareDiscordIds(left, right) {
  if (!left) return 1;
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a > b ? 1 : -1;
  } catch {
    return String(left).localeCompare(String(right));
  }
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function discordNonce(messageId, partIndex = 0) {
  const digest = crypto.createHash('sha256').update(`${messageId}:${partIndex}`).digest('base64url');
  return `ds-${digest.slice(0, 21)}`;
}

function rowReplyPart(row) {
  let fileManifest = null;
  if (row.file_manifest !== null && row.file_manifest !== undefined) {
    fileManifest = parseJson(row.file_manifest, null);
    if (!fileManifest || typeof fileManifest !== 'object' || Array.isArray(fileManifest)) {
      throw new StateCorruptError('reply part file manifest is invalid');
    }
  }
  return {
    index: Number(row.part_index),
    content: row.content,
    nonce: row.nonce,
    state: row.state,
    messageId: row.message_id,
    error: row.error,
    fileManifest,
    updatedAt: row.updated_at
  };
}

function rowBinding(row) {
  if (!row) return null;
  return {
    channelId: row.channel_id,
    guildId: row.guild_id,
    provider: row.provider,
    nativeId: row.native_id,
    workspace: row.workspace,
    sessionRoot: row.session_root || null,
    endpoint: row.endpoint,
    categoryId: row.category_id || null,
    conductorId: row.conductor_id || null,
    repoKey: row.repo_key || null,
    readiness: row.readiness || READINESS.PENDING,
    generation: Number(row.generation),
    active: Number(row.active) !== 0,
    updatedAt: row.updated_at
  };
}



function bindingMatchesExpected(binding, expected) {
  if (!expected) return true;
  return Boolean(binding) && binding.active === expected.active && binding.channelId === expected.channelId &&
    binding.guildId === expected.guildId && binding.provider === expected.provider &&
    binding.nativeId === expected.nativeId && binding.generation === expected.generation &&
    (binding.sessionRoot || null) === (expected.sessionRoot || null) &&
    binding.conductorId === expected.conductorId && binding.repoKey === expected.repoKey;
}

function assertOrdinaryIdentity(provider, identity) {
  if (!identity || typeof identity.sessionId !== 'string' || typeof identity.threadId !== 'string' ||
    identity.sessionId !== identity.threadId) {
    throw new BindingError(`ordinary ${provider} identity is missing or conflicting`);
  }
  assertUuid(identity.sessionId, 'sessionId');
  assertUuid(identity.threadId, 'threadId');
  if (provider === PROVIDERS.CLAUDE && identity.harness !== 'claude-code') {
    throw new BindingError('ordinary Claude identity requires the claude-code harness');
  }
  return identity;
}

function assertOrdinaryNativeIdentity(provider, nativeId, identity) {
  if (identity.sessionId !== nativeId || identity.threadId !== nativeId) {
    const label = provider === PROVIDERS.CLAUDE ? 'Claude' : 'Codex';
    throw new BindingError(`ordinary ${label} identity does not match the native session`);
  }
}

const ordinaryClaudeBindingHandlers = createOrdinaryClaudeBindingHandlers({
  BindingError,
  PROVIDERS,
  READINESS,
  assertOrdinaryIdentity,
  assertOrdinaryNativeIdentity,
  bindingMatchesExpected
});



const schemaHandlers = createSchemaHandlers({ SCHEMA_VERSION, StateCorruptError, parseJson, compareDiscordIds, READINESS, now });

const topicPublicationHandlers = createTopicPublicationHandlers({ assertText, BindingError, UnresolvedWorkError, StaleGenerationError, READINESS, TOPIC_PUBLICATION_STATES, bindingMatchesExpected, now });

const conductorCustodyHandlers = createConductorCustodyHandlers({
  ACTIVE_STATES,
  MESSAGE_STATES,
  BindingError,
  StaleGenerationError,
  UnresolvedWorkError,
  now
});

const bindingLifecycleHandlers = createBindingLifecycleHandlers({
  ADOPTION_REFUSAL_DETAILS,
  BindingError,
  ORDINARY_RECEIPT_KINDS,
  PROVIDERS,
  READINESS,
  StaleGenerationError,
  UnresolvedWorkError,
  assertConductorId,
  assertEndpoint,
  assertOrdinaryIdentity,
  assertOrdinaryNativeIdentity,
  assertProvider,
  assertRepoKey,
  assertText,
  assertUuid,
  bindingMatchesExpected,
  conductorCustodyHandlers,
  now,
  ordinaryBindingHandlers,
  parseJson,
  persistenceRefusal,
  qualifiedCoverageId,
  rowBinding,
  safeDetail,
  threadEnrollmentHandlers
});

const { assertDecisionAnswerRecoverable, LATE_DECISION_ACCEPT } = require('./state/decision-failure-notice');
const { MESSAGE_RECOVERY_RESOLUTIONS } = require('./state/message-recovery-resolutions');
const { NOT_EXECUTED_RECEIPT, recordAcceptedNotExecuted } = require('./state/accepted-message-disposition');
const messageRecoveryHandlers = createMessageRecoveryHandlers({
  boardRefreshHandlers, topicPublicationHandlers, decisionHandlers, courierRouteHandlers, MESSAGE_STATES, COURIER_OUTCOMES,
  COURIER_RECEIPT_KINDS, TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_ATTEMPT, INTERACTION_TRANSPORT, INTERACTION_ORIGIN,
  DISPATCH_CLAIM_RECEIPT, isListenerRefusalText, parseJson, withMessageId, now, BindingError,
  assertDecisionAnswerRecoverable, MESSAGE_RECOVERY_RESOLUTIONS, LATE_DECISION_ACCEPT,
  holdReleaseResolution: HOLD_RELEASE.resolution, releaseUncertainHold
});
const provisionIntentHandlers = createProvisionIntentHandlers({ assertProvider, assertUuid, assertConductorId, assertRepoKey, assertText, assertEndpoint, BindingError, now });

class SurfaceState {
  constructor(dbPath, options = {}) {
    if (!path.isAbsolute(dbPath)) throw new TypeError('dbPath must be absolute');
    // Before the missing-store check, which would report a FIFO at the store path as a missing store.
    refuseNonRegularStoreFiles(dbPath);
    const existed = fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0;
    const readOnly = options.readOnly === true;
    this.refusalTick = options.refusalTick || refusalTick;
    const existingOnly = options.existingOnly === true;
    const requireCurrentSchema = existingOnly || options.requireCurrentSchema;
    // Only the Gateway's own open and verify-store ask: the scan holds off every writer for a time that grows with the store.
    const fullCheck = options.fullCheck === true;
    const initializeFile = !readOnly && !existingOnly;
    if ((requireCurrentSchema || readOnly) && !existed) throw new StateCorruptError('state database is missing');
    if (initializeFile) ensurePrivateDir(path.dirname(dbPath));
    try {
      // A deadline covers only the open and its first read: a full check after it reads the whole store, and its time grows with the store.
      this.db = openStore(dbPath, { readOnly, existingOnly, readDeadline: options.readDeadline });
      // Checked after the open so compaction's open-file scan sees any opener that passed this check.
      assertNoStoreMaintenance(dbPath);
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON; PRAGMA cell_size_check = ON;`);
      if (existed) {
        // Before the migration step, which can write a delivery backfill with no schema change to make.
        if (fullCheck) this.assertStoreIntegrity();
        // A current-schema open writes only its caller's rows beside a live Gateway, so it skips the index check: a rebuild would hold the write lock and a refusal would block the recovery or courier write it exists for.
        if (!readOnly && !requireCurrentSchema) this.migrateSchema(0, fullCheck);
        this.assertSchema();
      } else {
        this.createSchema();
        this.assertSchema();
      }
      if (initializeFile) fs.chmodSync(dbPath, 0o600);
    } catch (error) {
      try { this.db?.close(); } catch {}
      // A read-only open without a deadline makes its first read here, after the maintenance check.
      const recovery = readOnly && storeRecoveryRequired(error, dbPath);
      if (recovery) throw recovery;
      throw new StateCorruptError(`state database is not usable: ${error.message}`, { cause: error });
    }
    this.dbPath = dbPath;
    this.readMachineId = typeof options.machineIdReader === 'function' ? options.machineIdReader : readOsMachineId;
    if (!readOnly && !requireCurrentSchema) {
      // A busy store or an unreadable id leaves the tag absent: town-hall intake refuses until the first broadcast records it.
      try { recordMachineTag(this); } catch {}
    }
    this.failNextIntakeFlag = Boolean(options.failNextIntake);
    this.interactionVocabulary = Object.freeze({
      acceptedMessageState: MESSAGE_STATES.ACCEPTED,
      readyReadiness: READINESS.READY
    });
    this.ordinary = createOrdinaryRepository({ state: this, assertOrdinaryIdentity, assertOrdinaryNativeIdentity });
    this.ordinaryHandoffPauses = new Set();
    this.ordinaryHandoffPauseSnapshots = new Map();
    this.threadBoundaryObserver = null;
  }

  bindOrdinary(...args) { return this._bindOrdinary(...args); }
  bindOrdinaryClaude(...args) { return this._bindOrdinaryClaude(...args); }
  rebindOrdinary(...args) { return this._rebindOrdinary(...args); }
  rebindOrdinaryClaude(...args) { return this._rebindOrdinaryClaude(...args); }
  isOrdinaryBindingRecord(...args) { return this._isOrdinaryBindingRecord(...args); }
  isOrdinaryBinding(...args) { return this._isOrdinaryBinding(...args); }
  hasOrdinaryPreflight(...args) { return this._hasOrdinaryPreflight(...args); }
  recordOrdinaryPreflight(...args) { return this._recordOrdinaryPreflight(...args); }
  findOrdinaryHandoff(...args) { return this._findOrdinaryHandoff(...args); }
  handoffOrdinary(...args) { return this._handoffOrdinary(...args); }

  createSchema() { return schemaHandlers.createSchema.apply(this, arguments); }

  tableColumns(table) { return schemaHandlers.tableColumns.apply(this, arguments); }

  ensureThreadEnrollmentSchema() { return schemaHandlers.ensureThreadEnrollmentSchema.apply(this, arguments); }

  ensureNativeReplyFileSchema() { return schemaHandlers.ensureNativeReplyFileSchema.apply(this, arguments); }

  ensureDirectPostIndexes() { return schemaHandlers.ensureDirectPostIndexes.apply(this, arguments); }

  migrateSchema() { return schemaHandlers.migrateSchema.apply(this, arguments); }

  assertColumns(table, required) { return schemaHandlers.assertColumns.apply(this, arguments); }

  assertForeignKey(table, from, target, to) { return schemaHandlers.assertForeignKey.apply(this, arguments); }

  assertSchema() { return schemaHandlers.assertSchema.apply(this, arguments); }

  assertStoreIntegrity() { return schemaHandlers.assertStoreIntegrity.apply(this, arguments); }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    let value;
    try {
      value = fn();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    for (const observe of this.commitObservers || []) {
      try { observe(); } catch {}
    }
    return value;
  }

  observeCommits(observe) {
    this.commitObservers ??= new Set();
    this.commitObservers.add(observe);
    return () => this.commitObservers.delete(observe);
  }

  listTopicPublications(channelId = null) { return topicPublicationHandlers.listTopicPublications.apply(this, arguments); }

  getTopicPublication(requestId) { return topicPublicationHandlers.getTopicPublication.apply(this, arguments); }

  hasUnresolvedTopicPublication(channelId) { return topicPublicationHandlers.hasUnresolvedTopicPublication.apply(this, arguments); }

  assertTopicPublicationSettled(channelId) { return topicPublicationHandlers.assertTopicPublicationSettled.apply(this, arguments); }

  assertLegacyMigrationSafe(channelId) { return topicPublicationHandlers.assertLegacyMigrationSafe.apply(this, arguments); }

  beginTopicPublication(channelId, publication, expectedBinding) { return topicPublicationHandlers.beginTopicPublication.apply(this, arguments); }

  setConfig(values) { return configurationHandlers.setConfig.apply(this, arguments); }

  getConfig() { return configurationHandlers.getConfig.apply(this, arguments); }

  requireConfig() { return configurationHandlers.requireConfig.apply(this, arguments); }

  bindingInput(binding, existing = null) {
    return bindingLifecycleHandlers.bindingInput.call(this, binding, existing);
  }

  assertBindEligible(binding, options) {
    return bindingLifecycleHandlers.assertBindEligible.call(this, binding, options);
  }

  bind(binding, options = {}) {
    return bindingLifecycleHandlers.bind.call(this, binding, options);
  }

  _bindOrdinary(binding, identity, adoptionCutoff = null, options = {}) {
    return ordinaryBindingHandlers.bindOrdinary(this, binding, identity, adoptionCutoff, options);
  }

  _bindOrdinaryClaude(binding, identity, adoptionCutoff = null, options = {}) {
    return ordinaryClaudeBindingHandlers.bindOrdinaryClaude(this, binding, identity, adoptionCutoff, options);
  }

  _rebindOrdinary(binding, identity, nativeProof = null, intakeCutoff = null, options = {}) {
    return ordinaryBindingHandlers.rebindOrdinary(this, binding, identity, nativeProof, intakeCutoff, options);
  }

  _rebindOrdinaryClaude(binding, identity, intakeCutoff = null, options = {}) {
    return ordinaryClaudeBindingHandlers.rebindOrdinaryClaude(this, binding, identity, intakeCutoff, options);
  }

  _isOrdinaryBindingRecord(binding) {
    if (binding?.provider === PROVIDERS.CODEX) return ordinaryBindingHandlers.isOrdinaryBindingRecord(this, binding);
    if (binding?.provider === PROVIDERS.CLAUDE) return ordinaryClaudeBindingHandlers.isOrdinaryBindingRecord(this, binding);
    return false;
  }

  _isOrdinaryBinding(binding) {
    if (binding?.provider === PROVIDERS.CODEX) return ordinaryBindingHandlers.isOrdinaryBinding(this, binding);
    if (binding?.provider === PROVIDERS.CLAUDE) return ordinaryClaudeBindingHandlers.isOrdinaryBinding(this, binding);
    return false;
  }

  _hasOrdinaryPreflight(binding) {
    if (binding?.provider === PROVIDERS.CODEX) return ordinaryBindingHandlers.hasOrdinaryPreflight(this, binding);
    if (binding?.provider === PROVIDERS.CLAUDE) return ordinaryClaudeBindingHandlers.hasOrdinaryPreflight(this, binding);
    return false;
  }

  _recordOrdinaryPreflight(binding, detail = {}) {
    if (binding?.provider === PROVIDERS.CODEX) return ordinaryBindingHandlers.recordOrdinaryPreflight(this, binding, detail);
    if (binding?.provider === PROVIDERS.CLAUDE) return ordinaryClaudeBindingHandlers.recordOrdinaryPreflight(this, binding, detail);
    return this.transaction(() => {
      const current = this.getBinding(binding?.channelId);
      if (!bindingMatchesExpected(current, binding)) return null;
      if (!this._isOrdinaryBinding(current)) throw new BindingError(`binding is not an ordinary ${current?.provider || 'native'} binding`);
      return null;
    });
  }

  rebind(binding, options) {
    return bindingLifecycleHandlers.rebind.call(this, binding, options);
  }

  unbind(channelId, options) {
    return this.unbindWithReport(channelId, options).unbound;
  }

  unbindWithReport(channelId, options) {
    const report = bindingLifecycleHandlers.unbind.call(this, channelId, options);
    try {
      for (const { line } of this.retireDeletedAnswerFailures(channelId)) process.stderr.write(`discord-surface: ${line}\n`);
    } catch {
      process.stderr.write(`discord-surface: could not clear retired decision answer failures for ${channelId}\n`);
    }
    return report;
  }

  getBinding(channelId) {
    return bindingLifecycleHandlers.getBinding.call(this, channelId);
  }

  listBindings(unreadable) {
    return bindingLifecycleHandlers.listBindings.call(this, unreadable);
  }

  getMessageRoute(deliveryChannelId) {
    return threadEnrollmentHandlers.getMessageRoute(this, deliveryChannelId);
  }

  enrollThread(input, expectedBinding = null) {
    return threadEnrollmentHandlers.enrollThread(this, input, expectedBinding);
  }

  getThreadEnrollment(threadId) {
    return threadEnrollmentHandlers.getThreadEnrollment(this, threadId);
  }

  listThreadEnrollments(parentChannelId = null) {
    return threadEnrollmentHandlers.listThreadEnrollments(this, parentChannelId);
  }

  setThreadBoundaryObserver(observer) {
    this.threadBoundaryObserver = typeof observer === 'function' ? observer : null;
  }

  assertThreadEnrollmentCoverage(parentChannelId, proof) {
    return threadEnrollmentHandlers.assertEnrollmentCoverage(this, parentChannelId, proof);
  }

  _notifyThreadBoundaryTransition(previous, updated) {
    if (previous && updated && (previous.state !== updated.state ||
      (updated.state === THREAD_STATES.UNAVAILABLE && previous.detail !== updated.detail))) {
      try { this.threadBoundaryObserver?.(previous, updated); } catch {}
    }
  }

  deactivateThreadEnrollments(parentChannelId, expectedBinding = null) {
    return threadEnrollmentHandlers.deactivateThreadEnrollments(this, parentChannelId, expectedBinding);
  }

  retireDeletedThread(threadId) {
    const previous = threadEnrollmentHandlers.getThreadEnrollment(this, threadId);
    const retired = this.transaction(() => {
      const updated = threadEnrollmentHandlers.retireDeletedThread(this, threadId);
      if (updated) this.settleDeletedThreadMessages(updated);
      return updated;
    });
    this._notifyThreadBoundaryTransition(previous, retired);
    return retired;
  }

  settleDeletedThreadMessages(thread) {
    return replyLifecycleHandlers.settleDeletedThreadMessages.call(this, thread);
  }

  ensureAutoEnrollmentMarker(channelId, sinceId) {
    return this.transaction(() => threadEnrollmentHandlers.ensureAutoEnrollmentMarker(this, channelId, sinceId));
  }

  getThreadBindingTransition(binding) {
    return threadBindingTransition(this.db, binding);
  }

  _hasActiveThreadEnrollments(parentChannelId) {
    return Boolean(this.db.prepare('SELECT 1 FROM thread_enrollments WHERE parent_channel_id=? AND active=1 LIMIT 1').get(parentChannelId));
  }

  setThreadBaseline(threadId, latestId, expectedBinding = null, expectedEnrollment = undefined) {
    return threadEnrollmentHandlers.setThreadBaseline(this, threadId, latestId, expectedBinding, expectedEnrollment);
  }

  markThreadBoundary(threadId, state, detail = null, gapFrom = null, gapTo = null, expectedBinding = null, coverageId = undefined, lastSeenBaselineId = undefined, expectedEnrollment = undefined, refusalReason = null, refusalAttemptId = undefined, inTransaction = false, confirmedMismatch = false) {
    const previous = this.getThreadEnrollment(threadId);
    const updated = threadEnrollmentHandlers.markThreadBoundary(this, threadId, state, detail, gapFrom, gapTo, expectedBinding, coverageId, lastSeenBaselineId, expectedEnrollment, refusalReason, refusalAttemptId, inTransaction, confirmedMismatch);
    if (!inTransaction) this._notifyThreadBoundaryTransition(previous, updated);
    return updated;
  }

  noteThreadMessage(threadId, messageId, accepted = false, coverageId = null) {
    const previous = this.getThreadEnrollment(threadId);
    const updated = threadEnrollmentHandlers.noteThreadMessage(this, threadId, messageId, accepted, coverageId);
    this._notifyThreadBoundaryTransition(previous, updated);
    return updated;
  }

  checkpointThread(threadId, coverageId, expectedBinding = null, expectedEnrollment = undefined) {
    return threadEnrollmentHandlers.checkpointThread(this, threadId, coverageId, expectedBinding, expectedEnrollment);
  }

  registerCourierRoute(...args) {
    return courierRouteHandlers.registerCourierRoute(this, ...args);
  }

  revokeCourierRoute(...args) {
    return courierRouteHandlers.revokeCourierRoute(this, ...args);
  }

  listCourierRoutes(...args) {
    return courierRouteHandlers.listCourierRoutes(this, ...args);
  }

  getCourierRoute(...args) {
    return courierRouteHandlers.getCourierRoute(this, ...args);
  }

  getCourierAttempt(...args) {
    return courierRouteHandlers.getCourierAttempt(this, ...args);
  }

  beginCourierAttempt(...args) {
    return courierRouteHandlers.beginCourierAttempt(this, ...args);
  }

  authorizeCourierAttempt(...args) {
    return courierRouteHandlers.authorizeCourierAttempt(this, ...args);
  }

  claimCourierForward(...args) {
    return courierRouteHandlers.claimCourierForward(this, ...args);
  }

  readCourierInput(...args) {
    return courierRouteHandlers.readCourierInput(this, ...args);
  }

  hasCourierForwardClaim(...args) {
    return courierRouteHandlers.hasCourierForwardClaim(this, ...args);
  }

  hasRetiredCourierAttempt(...args) {
    return courierRouteHandlers.hasRetiredCourierAttempt(this, ...args);
  }

  recordCourierOutcome(...args) {
    return courierRouteHandlers.recordCourierOutcome(this, ...args);
  }

  recoverCourierAttempt(...args) {
    return courierRouteHandlers.recoverCourierAttempt(this, ...args);
  }

  retireStoppedCourierAttempt(...args) {
    return courierRouteHandlers.retireStoppedCourierAttempt(this, ...args);
  }

  awaitsExplicitCourierRecovery(message) {
    return courierRouteHandlers.awaitsExplicitCourierRecovery(this, message);
  }

  getCourierDeliveryStatus(...args) {
    return courierRouteHandlers.getCourierDeliveryStatus(this, ...args);
  }

  createTownHallBroadcast(...args) {
    return townHallJournalHandlers.createTownHallBroadcast(this, ...args);
  }

  getTownHallBroadcast(...args) {
    return townHallJournalHandlers.getTownHallBroadcast(this, ...args);
  }

  listTownHallBroadcasts(...args) {
    return townHallJournalHandlers.listTownHallBroadcasts(this, ...args);
  }

  checkTownHallDelivery(journalKey) {
    return townHallJournalHandlers.checkTownHallDelivery(this, journalKey);
  }

  expireTownHallHolds(holds) {
    return townHallJournalHandlers.expireTownHallHolds(this, holds);
  }

  withdrawTownHallBroadcast(source, broadcastId, parentChannelId) {
    return townHallJournalHandlers.withdrawTownHallBroadcast(this, MESSAGE_STATES, source, broadcastId, parentChannelId);
  }

  reserveTownHallPublication(...args) {
    return townHallPublicationHandlers.reserveTownHallPublication(this, ...args);
  }

  getTownHallPublication(...args) {
    return townHallPublicationHandlers.getTownHallPublication(this, ...args);
  }

  getTownHallPublicationSet(...args) {
    return townHallPublicationHandlers.getTownHallPublicationSet(this, ...args);
  }

  markTownHallPublicationInFlight(...args) {
    return townHallPublicationHandlers.markTownHallPublicationInFlight(this, ...args);
  }

  recordTownHallPublicationOutcome(...args) {
    return townHallPublicationHandlers.recordTownHallPublicationOutcome(this, ...args);
  }

  recoverTownHallPublication(...args) {
    return townHallPublicationHandlers.recoverTownHallPublication(this, ...args);
  }

  confirmTownHallPublication(...args) {
    return townHallPublicationHandlers.confirmTownHallPublication(this, ...args);
  }

  findNativeBinding(nativeId, provider = null) { return bindingLifecycleHandlers.findNativeBinding.apply(this, arguments); }

  findConductorBinding(conductorId, provider) { return bindingLifecycleHandlers.findConductorBinding.apply(this, arguments); }

  setBindingReadiness(channelId, readiness, detail = null, expectedBinding = null) { return bindingLifecycleHandlers.setBindingReadiness.apply(this, arguments); }

  findConductorHandoff(handoffId) { return bindingLifecycleHandlers.findConductorHandoff.apply(this, arguments); }

  _findOrdinaryHandoff(handoffId) {
    assertText(handoffId, 'handoffId', 256);
    const rows = this.db.prepare('SELECT detail FROM receipts WHERE kind=? ORDER BY id DESC').all(ORDINARY_RECEIPT_KINDS.HANDOFF);
    for (const row of rows) {
      const detail = parseJson(row.detail, {});
      if (detail.handoffId === handoffId) return detail;
    }
    return null;
  }

  hasUnboundReceipt(channelId, generation) { return bindingLifecycleHandlers.hasUnboundReceipt.apply(this, arguments); }

  _handoffOrdinary(input) {
    return ordinaryBindingHandlers.handoffOrdinary(this, input);
  }

  handoffConductor(input) { return bindingLifecycleHandlers.handoffConductor.apply(this, arguments); }

  assertNativeOwnerFree(provider, nativeId, channelId = null) { return bindingLifecycleHandlers.assertNativeOwnerFree.apply(this, arguments); }

  assertConductorOwnerFree(provider, conductorId, channelId = null) { return bindingLifecycleHandlers.assertConductorOwnerFree.apply(this, arguments); }

  unreadableAcceptedMessageIds(channelId) {
    return require('./state/unreadable-message').unreadableAcceptedMessages(this, channelId, MESSAGE_STATES.ACCEPTED);
  }

  hasUnresolved(channelId, setAsideMessageIds = []) {
    const states = [...ACTIVE_STATES];
    const exception = setAsideMessageIds.length ? 'AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=messages.discord_id)' : '';
    const row = this.db.prepare(`SELECT 1 FROM messages WHERE channel_id=? AND state IN (${states.map(() => '?').join(',')}) ${exception} LIMIT 1`)
      .get(channelId, ...states, ...(setAsideMessageIds.length ? [JSON.stringify(setAsideMessageIds)] : []));
    if (row) return true;
    return this.hasPendingDecisionClick(channelId);
  }

  endSetAsideMessagesForBinding(binding, messageIds) {
    return require('./state/unreadable-message').endSetAsideMessagesForBinding(this, binding, messageIds);
  }

  hasPendingDecisionClick(channelId) {
    const pending = this.listDecisionPendingWork().filter(click => click.binding.channelId === channelId);
    if (!pending.length) return false;
    const { listOwedDecisionAnswerIds } = require('../dist/state/decision/deleted-answer-failures');
    const owed = listOwedDecisionAnswerIds(this, pending.map(click => click.interactionId));
    return pending.some(click => !owed.has(click.interactionId) && !this.getMessage(click.interactionId)?.decisionResult);
  }

  hasDispatching(channelId) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE channel_id=? AND state=? LIMIT 1')
      .get(channelId, MESSAGE_STATES.DISPATCHING));
  }

  hasSubmitted(channelId) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE channel_id=? AND state=? LIMIT 1')
      .get(channelId, MESSAGE_STATES.SUBMITTED));
  }

  hasUncertain(channelId) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE channel_id=? AND state=? LIMIT 1')
      .get(channelId, MESSAGE_STATES.UNCERTAIN));
  }

  hasUnresolvedBindingPost(channelId) {
    return directPostHandlers.hasUnresolvedBindingPost(this, channelId) ||
      boardRefreshHandlers.hasUnresolvedBindingPost(this, channelId);
  }

  hasUnresolvedOrdinaryPost(channelId) {
    return this.hasUnresolvedBindingPost(channelId);
  }

  reject(reason) {
    return { accepted: false, reason };
  }

  upsertIntakeWatermark(event, ready, coverageId = null) {
    return intakeHandlers.upsertIntakeWatermark(this, event, ready, coverageId);
  }

  getIntakeWatermark(channelId) {
    return intakeHandlers.getIntakeWatermark(this, channelId);
  }

  hasIntakeEvidence(discordId) {
    return intakeHandlers.hasIntakeEvidence(this, discordId);
  }

  checkpointIntake(channelId, coverageId, expectedBinding = null) {
    return intakeHandlers.checkpointIntake(this, channelId, coverageId, expectedBinding);
  }

  setIntakeBaseline(channelId, lastSeenId, detail, expectedBinding = null, expectedBoundary = undefined, expectedReadiness = undefined) {
    return intakeHandlers.setIntakeBaseline(this, channelId, lastSeenId, detail, expectedBinding, expectedBoundary, expectedReadiness);
  }

  setIntakeCutoff(channelId, guildId, lastSeenId, detail, expectedBinding = undefined) {
    return intakeHandlers.setIntakeCutoff(this, channelId, guildId, lastSeenId, detail, expectedBinding);
  }

  setIntakeCutoffInTransaction(channelId, guildId, lastSeenId, detail, expectedBinding = undefined) {
    return intakeHandlers.setIntakeCutoffInTransaction(this, channelId, guildId, lastSeenId, detail, expectedBinding);
  }

  listIntakeWatermarks() {
    return this.db.prepare('SELECT * FROM intake_watermarks ORDER BY channel_id').all();
  }

  listPendingOrdinaryHandoffChannels() {
    return intakeHandlers.listPendingOrdinaryHandoffChannels(this);
  }

  markIntakeBoundary(channelId, state, detail = null, gapFrom = null, gapTo = null, expectedBinding = null, pauseMetadata = null, expectedBoundary = undefined, expectedReadiness = undefined, guardedRecovery = null) {
    return intakeHandlers.markIntakeBoundary(this, channelId, state, detail, gapFrom, gapTo, expectedBinding, pauseMetadata, expectedBoundary, expectedReadiness, guardedRecovery);
  }

  pauseOrdinaryHandoffIntake(channelId, expectedBinding = null) {
    return pauseOrdinaryHandoffIntake(
      this,
      channelId,
      expectedBinding,
      READINESS.PENDING,
      INTAKE_BOUNDARY_DETAILS.ORDINARY_HANDOFF
    );
  }

  restoreOrdinaryHandoffIntake(channelId, expectedBinding = null) {
    return restoreOrdinaryHandoffIntake(this, channelId, expectedBinding);
  }

  recoverInterruptedOrdinaryHandoffIntake(channelId, expectedBinding = null) {
    return recoverInterruptedOrdinaryHandoffIntake(
      this,
      channelId,
      expectedBinding,
      READINESS.READY,
      INTAKE_BOUNDARY_DETAILS.ORDINARY_HANDOFF
    );
  }

  recordTopicPublication(channelId, publication, expectedBinding = null) { return topicPublicationHandlers.recordTopicPublication.apply(this, arguments); }

  reconcileTopicPublication(channelId, requestId, resolution, evidenceScope, readback = null) { return topicPublicationHandlers.reconcileTopicPublication.apply(this, arguments); }

  reconcileIntake(channelId, expectedBinding = null, expectedBoundary = null) {
    const childEnrollment = typeof channelId === 'string' && channelId.length > 0 && channelId.length <= 128
      ? this.db.prepare('SELECT 1 FROM thread_enrollments WHERE thread_id=? AND active=1').get(channelId)
      : null;
    if (childEnrollment) {
      return threadEnrollmentHandlers.reconcileThread(this, channelId, expectedBinding);
    }
    return intakeHandlers.reconcileIntake(this, channelId, expectedBinding, expectedBoundary);
  }

  reconcileRefusedThread(threadId, binding, attemptId) {
    return threadEnrollmentHandlers.reconcileThread(this, threadId, binding, attemptId);
  }

  holdsRefusedThread(enrollment, binding) {
    if (!binding?.active) return false;
    if (enrollment.state === THREAD_STATES.UNAVAILABLE) return Boolean(currentThreadRefusal(this, enrollment, binding));
    return enrollment.state === THREAD_STATES.PENDING && isReturningRefusal(this, enrollment.threadId);
  }

  hasStagedRefusedMessages(threadId, generation) {
    return hasStagedRefusedMessages(this, threadId, generation);
  }

  finishRefusedMessages(threadId, binding, agentToken, through, finish, logger) {
    let transition;
    const ready = finishRefusedMessages(this, threadId, binding, agentToken, through, coverage => {
      const previous = this.getThreadEnrollment(threadId);
      const result = finish(coverage);
      transition = [previous, this.getThreadEnrollment(threadId)];
      return result;
    }, logger);
    if (transition) this._notifyThreadBoundaryTransition(...transition);
    return ready;
  }

  acceptDiscordMessage(event, options = {}) {
    const result = messageIntakeHandlers.acceptDiscordMessage.call(this, event, options);
    if (!result?.accepted || options.ready === false) return result;
    const deliveryChannelId = result.message?.deliveryChannelId || result.message?.delivery_channel_id ||
      event?.deliveryChannelId || event?.delivery_channel_id || event?.channelId;
    const route = deliveryChannelId ? this.getMessageRoute(deliveryChannelId) : null;
    return route?.ready ? result : { ...result, held: true };
  }

  acceptInteraction(input, expectedBinding = null, options = {}) {
    return interactionHandlers.acceptInteraction(this, input, expectedBinding, options);
  }

  acceptDecisionInteraction(input, { inTransaction = false } = {}) {
    const operation = () => interactionHandlers.acceptDecisionInteraction(this, input);
    return inTransaction ? operation() : this.transaction(operation);
  }

  isInteractionMessage(messageId) {
    assertText(messageId, 'messageId', 128);
    return interactionHandlers.isInteractionMessage(this, messageId);
  }

  beginInteractionCallback(messageId) {
    return interactionHandlers.beginCallback(this, messageId);
  }

  recordInteractionCallbackOutcome(messageId, outcome, detail = {}) {
    return interactionHandlers.recordCallbackOutcome(this, messageId, outcome, detail);
  }

  interactionResponseTarget(messageId) {
    return interactionHandlers.responseTarget(this, messageId);
  }

  recoverInteractionCallbacksInTransaction(ownerAlive = null) {
    return interactionHandlers.recoverCallbacksInTransaction(this, ownerAlive || undefined);
  }

  registerDecisionPresentation(input) {
    return decisionHandlers.registerPresentation(this, input);
  }

  findDecisionPresentation(input) {
    return decisionHandlers.findPresentation(this, input);
  }

  recordDecisionPresentationOutcome(presentationId, outcome, messageId = null, reason = null) {
    return decisionHandlers.recordPresentationOutcome(this, presentationId, outcome, messageId, reason);
  }

  markDecisionPresentationStale(presentationId, reason) {
    return decisionHandlers.markPresentationStale(this, presentationId, reason);
  }

  getDecisionPresentation(presentationId) {
    return decisionHandlers.getPresentation(this, presentationId);
  }

  admitDecisionClick(input) {
    return decisionHandlers.admitClick(this, input);
  }

  admitDecisionClickAndBeginCallback(input) {
    return decisionHandlers.admitClickAndBeginCallback(this, input);
  }

  getDecisionClick(interactionId) {
    return decisionHandlers.getClick(this, interactionId);
  }

  hasEndedDecisionAnswer(interactionId) {
    return require('../dist/state/decision/ended-answer-notice').hasEndedAnswer(this, interactionId);
  }

  decisionAnswerFailureWasSuperseded(interactionId) {
    return require('../dist/state/decision/deleted-answer-failures').decisionAnswerFailureWasSuperseded(this, interactionId);
  }

  beginDecisionCallback(interactionId) {
    return decisionHandlers.beginCallback(this, interactionId);
  }

  recordDecisionCallbackOutcome(interactionId, outcome) {
    return decisionHandlers.recordCallbackOutcome(this, interactionId, outcome);
  }

  importDecisionWinner(interactionId, result) {
    return decisionHandlers.importWinner(this, interactionId, result);
  }

  recordDecisionProjectionOutcome(interactionId, outcome, reason = null) {
    return decisionHandlers.recordProjectionOutcome(this, interactionId, outcome, reason);
  }

  queueDecisionNativeReturn(interactionId) {
    return decisionHandlers.queueNativeReturn(this, interactionId);
  }

  recordDecisionNativeReturnOutcome(interactionId, outcome) {
    return decisionHandlers.recordNativeReturnOutcome(this, interactionId, outcome);
  }

  listDecisionPendingWork() {
    return decisionHandlers.pendingWork(this);
  }

  decisionClicksForThreadRetirement(threadId, parentChannelId) {
    return decisionHandlers.threadRetirementClicks(this, threadId, parentChannelId);
  }

  listDecisionAnswersFromRetiredThreads() {
    return decisionHandlers.retiredThreadAnswers(this);
  }

  listDecisionRecoveryClicks() {
    return decisionHandlers.recoveryClicks(this);
  }

  recordDeletedAnswerFailure(answer, error, now) {
    const result = require('../dist/state/decision/deleted-answer-failures').recordDeletedAnswerFailure(this, answer, error, now);
    if (result.owed || result.retirement) require('./state/decision/answer-notice-events').answerNoticesChanged(this);
    return result;
  }

  endDeletedAnswerRecovery(click, now) {
    const retirement = require('../dist/state/decision/deleted-answer-failures').endDeletedAnswerRecovery(this, click, now);
    if (retirement) require('./state/decision/answer-notice-events').answerNoticesChanged(this);
    return retirement;
  }

  endExpiredDecisionAnswer(click, now) {
    const retirement = require('../dist/state/decision/deleted-answer-failures').endExpiredDecisionAnswer(this, click, now);
    if (retirement) require('./state/decision/answer-notice-events').answerNoticesChanged(this);
    return retirement;
  }

  retireDeletedAnswerFailures(channelId, onUnreadableNotice, inFlight) {
    const retirements = require('../dist/state/decision/deleted-answer-failures').retireDeletedAnswerFailures(this, channelId, onUnreadableNotice, inFlight);
    if (retirements.length) require('./state/decision/answer-notice-events').answerNoticesChanged(this);
    return retirements;
  }

  getTransportReceipt(messageId, transport = null) { return transportReceiptHandlers.getTransportReceipt.apply(this, arguments); }

  beginTransportReceipt(messageId, options = {}) { return transportReceiptHandlers.beginTransportReceipt.apply(this, arguments); }

  authorizeTransportReceipt(messageId, expectedBinding) { return transportReceiptHandlers.authorizeTransportReceipt.apply(this, arguments); }

  recordTransportReceiptOutcome(messageId, outcome, detail = {}, transport = null) { return transportReceiptHandlers.recordTransportReceiptOutcome.apply(this, arguments); }

  pruneExpiredTransportReceiptWaits() { return transportReceiptHandlers.pruneExpiredTransportReceiptWaits.call(this); }

  startFailureNoticeRun() { return transportReceiptHandlers.startFailureNoticeRun.call(this); }

  beginNotSubmittedNotice(messageId, detail) { return transportReceiptHandlers.beginNotSubmittedNotice.apply(this, arguments); }

  readFailureNoticeTarget(messageId) { return transportReceiptHandlers.readFailureNoticeTarget.apply(this, arguments); }

  readUnresolvedNotice(messageId, detail) { return transportReceiptHandlers.readUnresolvedNotice.apply(this, arguments); }

  recordRecoveredNotice(messageId, detail, noticeMessageId) {
    const recorded = transportReceiptHandlers.recordRecoveredNotice.apply(this, arguments);
    if (recorded && detail.failed === true && detail.parent === true) {
      require('../dist/state/decision/deleted-answer-failures').clearSettledUnrecordedAnswerNotice(this, messageId);
    }
    return recorded;
  }

  recordNotSubmittedNoticeOutcome(messageId, outcome, detail = {}) {
    const recorded = transportReceiptHandlers.recordNotSubmittedNoticeOutcome.apply(this, arguments);
    if (recorded && detail.failed === true && detail.parent === true) {
      require('../dist/state/decision/deleted-answer-failures').clearSettledUnrecordedAnswerNotice(this, messageId);
    }
    return recorded;
  }

  listHeldNotSubmitted() { return transportReceiptHandlers.listHeldNotSubmitted.apply(this, arguments); }

  listOwedFailureNoticeIds() { return transportReceiptHandlers.listOwedFailureNoticeIds.apply(this, arguments); }

  listOwedFailureNotices() { return transportReceiptHandlers.listOwedFailureNotices.apply(this, arguments); }

  listOwedUncertainNotices() { return transportReceiptHandlers.listOwedUncertainNotices.apply(this, arguments); }

  closeSettledNoticeRetries() { return transportReceiptHandlers.closeSettledNoticeRetries.apply(this, arguments); }

  listUncertainHolds(messageId) { return transportReceiptHandlers.listUncertainHolds.apply(this, arguments); }

  listEndedFailureNotices() { return transportReceiptHandlers.listEndedFailureNotices.apply(this, arguments); }

  currentMessageBinding(message) { return messageDispatchHandlers.currentMessageBinding.apply(this, arguments); }

  hasNativeAcknowledgment(message) { return messageDispatchHandlers.hasNativeAcknowledgment.apply(this, arguments); }

  latestAcknowledgedDispatchRefusal(message) { return messageDispatchHandlers.latestAcknowledgedDispatchRefusal.apply(this, arguments); }

  approveRefusedDispatchResend(messageId, dispatchNumber) { return messageDispatchHandlers.approveRefusedDispatchResend.apply(this, arguments); }

  dispatchRouteNotReady(check) { return messageDispatchHandlers.dispatchRouteNotReady(check); }

  hasMessageDispatchClaim(messageId) {
    return Boolean(this.db.prepare('SELECT 1 FROM receipts WHERE kind=? AND discord_id=? LIMIT 1')
      .get(DISPATCH_CLAIM_RECEIPT, messageId));
  }

  // A listener's refusal is certain the session did not get the message, so attempts that all ended refused leave it unexecuted.
  listenerRefusals(receipts) {
    const refusals = receipts.filter(receipt => receipt.kind === 'dispatch-not-submitted' && isListenerRefusalText(parseJson(receipt.detail, {})?.error));
    const claims = receipts.filter(receipt => receipt.kind === DISPATCH_CLAIM_RECEIPT);
    return refusals.length > 0 && claims.length === refusals.length ? { claims, refusals } : null;
  }

  recoverNativeReplyAcknowledgment(messageId) { return messageDispatchHandlers.recoverNativeReplyAcknowledgment.apply(this, arguments); }

  assertMessageCurrent(messageId, phase) { return messageDispatchHandlers.assertMessageCurrent.apply(this, arguments); }

  claimDispatch(messageId, logger) { return messageDispatchHandlers.claimDispatch.call(this, messageId, logger); }

  markSubmitted(messageId, cursor = null, marker = null, listenerInstanceId) { return messageDispatchHandlers.markSubmitted.apply(this, arguments); }

  submittedListenerInstanceId(message) { return messageDispatchHandlers.submittedListenerInstanceId.apply(this, arguments); }

  setObserverCursor(messageId, cursor, marker = null) { return messageDispatchHandlers.setObserverCursor.apply(this, arguments); }

  markObservationUnavailable(messageId, detail) { return messageDispatchHandlers.markObservationUnavailable.apply(this, arguments); }

  markUncertain(messageId, error) { return messageDispatchHandlers.markUncertain.apply(this, arguments); }

  markNotSubmitted(messageId, error) { return messageDispatchHandlers.markNotSubmitted.apply(this, arguments); }

  markDispatchFailed(messageId, error) { return messageDispatchHandlers.markDispatchFailed.apply(this, arguments); }

  settleDecisionAnswerInTransaction(message, reached, click) { return messageDispatchHandlers.settleAnswerHandOffInTransaction.call(this, message, reached, click); }
  settleDeletedDecisionEvidenceInTransaction(message, outcome, source) { return messageDispatchHandlers.settleDeletedDecisionEvidenceInTransaction.call(this, message, outcome, source); }
  deletedDecisionEvidenceTarget(message) { return require('./state/decision-failure-notice').deletedEvidenceTarget(this, message, MESSAGE_STATES); }

  decisionRecoveryWork(channelIds, retiredOnly, retryHas) { return messageDispatchHandlers.decisionRecoveryWork.call(this, channelIds, retiredOnly, retryHas); }

  countListenerRefusals(messageId, status) { return messageDispatchHandlers.countListenerRefusals.apply(this, arguments); }

  transition(messageId, expected, next, kind, error) { return messageDispatchHandlers.transition.apply(this, arguments); }

  nativeReplyFilePreparation(messageId) {
    return nativeReplyFileHandlers.nativeReplyFilePreparation(this, messageId);
  }

  activeFilePreparationCount() {
    return nativeReplyFileHandlers.activeFilePreparationCount(this);
  }

  releaseSentFilePreparations() {
    return nativeReplyFileHandlers.releaseSentFilePreparations(this);
  }

  prepareNativeReplyFile(input) {
    return nativeReplyFileHandlers.prepareNativeReplyFile(this, input);
  }

  releaseNativeReplyFilePreparation(messageId, preparationId, partIndex = 0) {
    return nativeReplyFileHandlers.releaseNativeReplyFilePreparation(this, messageId, preparationId, partIndex);
  }

  recordNativeReply(input) { return replyLifecycleHandlers.recordNativeReply.call(this, input); }

  listReplyParts(messageId) { return replyLifecycleHandlers.listReplyParts.apply(this, arguments); }

  beginReply(messageId) { return replyLifecycleHandlers.beginReply.apply(this, arguments); }

  markReplyPartSent(messageId, partIndex, replyMessageId) { return replyLifecycleHandlers.markReplyPartSent.apply(this, arguments); }

  markReplyPartSkipped(messageId, partIndex) { return replyLifecycleHandlers.markReplyPartSkipped.apply(this, arguments); }

  markReplySent(messageId, replyMessageId) { return replyLifecycleHandlers.markReplySent.apply(this, arguments); }

  markReplyFailure(messageId, error, unknown = false, partIndex = null) { return replyLifecycleHandlers.markReplyFailure.apply(this, arguments); }

  reconcileReplyDelivery(messageId, resolution, options = {}) { return replyLifecycleHandlers.reconcileReplyDelivery.call(this, messageId, resolution, options); }
  recoverAfterRestart(ownerAlive = null) { return messageRecoveryHandlers.recoverAfterRestart.apply(this, arguments); }

  directPostRows(requestId = null, channelId = null, relatedChannelIds = []) {
    return queryDirectPostRows({
      db: this.db,
      assertText,
      parseJson,
      StateCorruptError,
      attemptKind: DIRECT_POST_ATTEMPT,
      outcomeKind: DIRECT_POST_OUTCOME
    }, requestId, channelId, relatedChannelIds);
  }

  getBindingReadinessReceipt(channelId) {
    assertText(channelId, 'channelId', 128);
    const row = this.db.prepare(`SELECT detail FROM receipts WHERE kind='binding-readiness'
      AND json_extract(detail, '$.channelId')=? ORDER BY id DESC LIMIT 1`).get(channelId);
    return row ? parseJson(row.detail, null) : null;
  }

  listAgentCompletionReceipts(messageId, kind) {
    assertText(messageId, 'messageId', 128);
    assertText(kind, 'kind', 128);
    return this.db.prepare('SELECT id, detail FROM receipts WHERE discord_id=? AND kind=? ORDER BY id')
      .all(messageId, kind)
      .map(row => ({ id: Number(row.id), detail: parseJson(row.detail, null) }));
  }

  listAgentMessageReceiptIds(packetId) {
    assertText(packetId, 'packetId', 128);
    return this.db.prepare(`SELECT discord_id FROM receipts WHERE kind='agent-message' AND
      (json_extract(detail, '$.packet.id')=? OR json_extract(detail, '$.packet.replyTo')=?) ORDER BY id`)
      .all(packetId, packetId)
      .map(row => row.discord_id);
  }

  directPostFilePreparation(requestId) {
    return directPostHandlers.findDirectPostFilePreparation(this, requestId);
  }

  beginDirectPostFilePreparation(seed) {
    return directPostHandlers.beginDirectPostFilePreparation(this, seed);
  }

  admitDirectPostFilePreparation(preparationId, manifest) {
    return directPostHandlers.admitDirectPostFilePreparation(this, preparationId, manifest);
  }

  releaseDirectPostFilePreparation(preparationId, callerOwns = false) {
    return directPostHandlers.releaseDirectPostFilePreparation(this, preparationId, preparation => {
      const stateDir = typeof preparation.custodyRoot === 'string'
        ? preparation.custodyRoot
        : path.dirname(path.dirname(preparation.stagedPath));
      removeDirectPostFile({ stateDir, preparationId, stagedPath: preparation.stagedPath });
    }, callerOwns);
  }

  directPostOwnerIdentity(pid) {
    if (!Number.isInteger(Number(pid)) || Number(pid) < 1) return null;
    const normalizedPid = Number(pid);
    let ownerStartTime = null;
    let ownerCommand = null;
    try {
      const stat = require('node:fs').readFileSync(`/proc/${normalizedPid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close > 0) ownerStartTime = stat.slice(close + 2).trim().split(/\s+/)[19] || null;
      const command = require('node:fs').readFileSync(`/proc/${normalizedPid}/cmdline`, 'utf8');
      ownerCommand = command.split('\0').filter(Boolean).join('\0') || null;
    } catch (error) {
      try {
        ownerStartTime = require('node:child_process').execFileSync('ps', ['-p', String(normalizedPid), '-o', 'lstart='], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
        }).trim().replace(/\s+/g, ' ') || null;
        ownerCommand = require('node:child_process').execFileSync('ps', ['-p', String(normalizedPid), '-o', 'command='], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
        }).trim() || null;
      } catch (fallbackError) {
        return null;
      }
    }
    if (!ownerStartTime && !ownerCommand) return null;
    return { ownerPid: normalizedPid, ownerStartTime, ownerCommand };
  }

  directPostOwnerEvidence(pid, expectedIdentity = null) {
    return normalizeOwnerEvidence(classifyProcessOwner(pid, expectedIdentity, {
      probePid: processPid => process.kill(processPid, 0),
      captureIdentity: processPid => this.directPostOwnerIdentity(processPid)
    }));
  }

  directPostOwnerAlive(pid, expectedIdentity = null) {
    return this.directPostOwnerEvidence(pid, expectedIdentity).status === OWNER_EVIDENCE.MATCHING_LIVE;
  }

  recoverDirectPostReceipts(ownerAlive = undefined) {
    return directPostHandlers.recoverDirectPostReceipts(this, ownerAlive);
  }

  recoverDirectPostReceiptsInternal(ownerAlive = undefined) {
    return directPostHandlers.recoverDirectPostReceiptsInternal(this, ownerAlive);
  }

  directPostBindingCurrent(binding, operatorId = null, deliveryChannelId = null, allowUnreadyDelivery = false) {
    const config = this.requireConfig();
    const current = this.getBinding(binding?.channelId);
    const parentCurrent = Boolean(binding && current && bindingMatchesExpected(current, binding) && current.guildId === config.guildId &&
      (operatorId === null || config.operatorId === operatorId));
    if (!parentCurrent) return false;
    if (deliveryChannelId === null || deliveryChannelId === binding.channelId) return true;
    const route = this.getMessageRoute(deliveryChannelId);
    return Boolean(route?.enrollment?.active && route.enrollment.threadId === deliveryChannelId &&
      route.enrollment.parentChannelId === current.channelId && route.enrollment.guildId === config.guildId &&
      route.binding.channelId === current.channelId && (route.ready || allowUnreadyDelivery));
  }

  captureBoardRevision(target) {
    return boardRefreshHandlers.captureBoardRevision(this, target);
  }

  inspectBoardRequest(requestId, target) {
    return boardRefreshHandlers.inspectBoardRequest(this, requestId, target);
  }

  boardMessageProvenance(target) {
    return boardRefreshHandlers.boardMessageProvenance(this, target);
  }

  recoverBoardRefreshReceipts(ownerAlive = (pid, identity) => this.directPostOwnerEvidence(pid, identity)) {
    return boardRefreshHandlers.recoverBoardRefreshReceipts(this, ownerAlive);
  }

  recoverBoardRefreshAttempt(target, attemptId, ownerAlive = (pid, identity) => this.directPostOwnerEvidence(pid, identity)) {
    return boardRefreshHandlers.recoverBoardRefreshAttempt(this, target, attemptId, ownerAlive);
  }

  beginBoardRefresh(meta, capturedRevision) {
    return boardRefreshHandlers.beginBoardRefresh(this, meta, capturedRevision);
  }

  recordBoardRefreshOutcome(target, attemptId, outcome, detail = {}) {
    return boardRefreshHandlers.recordBoardRefreshOutcome(this, target, attemptId, outcome, detail);
  }

  reconcileBoardRefresh(target, attemptId, resolution, evidence) {
    return boardRefreshHandlers.reconcileBoardRefresh(this, target, attemptId, resolution, evidence);
  }

  beginDirectPostPart(meta) {
    return directPostHandlers.beginDirectPostPart(this, meta);
  }

  inspectDirectPostPart(meta) {
    return directPostHandlers.inspectDirectPostPart(this, meta);
  }

  recordDirectPostPreflight(meta, outcome, detail = {}) {
    return directPostHandlers.recordDirectPostPreflight(this, meta, outcome, detail);
  }

  recordDirectPostOutcome(requestId, attemptId, outcome, detail = {}) {
    return directPostHandlers.recordDirectPostOutcome(this, requestId, attemptId, outcome, detail);
  }

  completeAgentHandledWithoutPost(args) {
    return agentCompletionHandlers.completeAgentHandledWithoutPost(this, args);
  }

  withdrawAgentRequest(args) {
    return agentRequestWithdrawalHandlers.withdrawAgentRequest(this, args);
  }

  agentWithdrawalRequesterSessionRoot(messageId, packetId) {
    return agentRequestWithdrawalHandlers.requesterSessionRoot(this, messageId, packetId);
  }

  isAgentResultForWithdrawnRequest(packet) {
    return agentRequestWithdrawalHandlers.isAgentResultForWithdrawnRequest(this, packet);
  }

  isAgentRequestWithdrawn(packet) {
    return agentRequestWithdrawalHandlers.isAgentRequestWithdrawn(this, packet);
  }

  armWatcherNotice(input) {
    return watcherNoticeHandlers.armWatcherNotice(this, input);
  }

  getWatcherNoticeArm(armKey) {
    return watcherNoticeHandlers.getWatcherNoticeArm(this, armKey);
  }

  authorizeWatcherNoticeSend(packet) {
    return watcherNoticeHandlers.authorizeWatcherNoticeSend(this, packet);
  }

  recordWatcherNoticeTrigger(packet) {
    return watcherNoticeHandlers.recordWatcherNoticeTrigger(this, packet);
  }

  authorizeWatcherNoticePublication(packet, event) {
    return watcherNoticeHandlers.authorizeWatcherNoticePublication(this, packet, event);
  }

  consumeWatcherNotice(args) {
    return watcherNoticeHandlers.consumeWatcherNotice(this, args);
  }

  findWatcherNotice(armKey, triggerKey) {
    return watcherNoticeHandlers.findWatcherNotice(this, armKey, triggerKey);
  }

  reconcileDirectPostOutcome(requestId, attemptId, resolution, evidence = {}) {
    return directPostHandlers.reconcileDirectPostOutcome(this, requestId, attemptId, resolution, evidence);
  }

  directPostOutcomeMatches(event, key, value) {
    return directPostHandlers.directPostOutcomeMatches(this, event, key, value);
  }

  excludeDirectPost(event) {
    return directPostHandlers.excludeDirectPost(this, event);
  }
  recoveryCandidates(before = null) { return messageRecoveryHandlers.recoveryCandidates.apply(this, arguments); }

  undispatchedResendApprovals(messageIds) { return messageRecoveryHandlers.undispatchedResendApprovals.apply(this, arguments); }
  reconcileAcceptedNotExecuted(input) { return messageRecoveryHandlers.reconcileAcceptedNotExecuted.apply(this, arguments); }

  findAcceptedNotExecutedReceipt(receipts) { return receipts.find(row => row.kind === NOT_EXECUTED_RECEIPT); }

  recordAcceptedNotExecuted(messageId, detail) {
    recordAcceptedNotExecuted(this, messageId, detail, { MESSAGE_STATES, now });
  }

  reconcileUncertain(messageId, resolution) { return messageRecoveryHandlers.reconcileUncertain.apply(this, arguments); }

  readProvisionIntent(identity) {
    return provisionIntentHandlers.readProvisionIntent(this, identity);
  }

  beginProvisionIntent(intent) {
    return provisionIntentHandlers.beginProvisionIntent(this, ...arguments);
  }

  clearRefusedProvisionIntent(intent) {
    return provisionIntentHandlers.clearRefusedProvisionIntent(this, intent);
  }

  completeProvisionIntent(provider, nativeId, channelId, conductorId = null) {
    return provisionIntentHandlers.completeProvisionIntent(this, ...arguments);
  }

  getAgentMessage(messageId) {
    return messageReadHandlers.getAgentMessage.apply(this, arguments);
  }

  getWatcherNotice(messageId) {
    return messageReadHandlers.getWatcherNotice.apply(this, arguments);
  }

  getMessage(messageId) {
    return messageReadHandlers.getMessage.apply(this, arguments);
  }

  readMessages(ids, unreadable) {
    return messageReadHandlers.readMessages.apply(this, arguments);
  }

  getMessageRowId(messageId) {
    return messageReadHandlers.getMessageRowId.apply(this, arguments);
  }

  listMessagesInStates(states, includeMessageId) {
    return messageReadHandlers.listMessagesInStates.apply(this, arguments);
  }

  listMessageIds() {
    return messageReadHandlers.listMessageIds.apply(this, arguments);
  }

  listMessages() {
    return messageReadHandlers.listMessages.apply(this, arguments);
  }

  countMessagesByState() {
    return messageReadHandlers.countMessagesByState.apply(this, arguments);
  }

  statusHistory() {
    return statusHistoryHandlers.statusHistory.apply(this, arguments);
  }

  deliveryWait(message) {
    return statusHistoryHandlers.deliveryWait.call(this, message);
  }

  readConnectionReportValue() { return connectionReport().readConnectionReportValue.call(this); }

  saveConnectionReport(report, writer, options) { return connectionReport().saveConnectionReport.call(this, report, writer, options); }

  removeConnectionReport(value) { return connectionReport().removeConnectionReport.call(this, value); }

  gatewayStatusWithConnectionReport(runtime) { return connectionReport().gatewayStatusWithConnectionReport.call(this, runtime); }

  saveGatewayBotUserId(userId) {
    require('../dist/state/gateway-bot-user-id').saveGatewayBotUserId(this.db, userId);
  }

  listReceipts(unreadable) {
    return rowsListingOutOfRange(this.db, 'SELECT * FROM receipts ORDER BY id', [], unreadable, OUT_OF_RANGE_ROWS.RECEIPT);
  }

  listReceiptsOfKind(kind, unreadable, messageId) {
    const sql = messageId === undefined
      ? 'SELECT * FROM receipts WHERE kind=? ORDER BY id'
      : 'SELECT * FROM receipts WHERE kind=? AND discord_id=? ORDER BY id';
    const params = messageId === undefined ? [kind] : [kind, messageId];
    return rowsListingOutOfRange(this.db, sql, params, unreadable, OUT_OF_RANGE_ROWS.RECEIPT);
  }

  agentMessageReceiptsFor(id) {
    // UNION, not OR: SQLite serves the OR form from the kind index alone and reads every agent-message row.
    return this.db.prepare(`SELECT * FROM receipts WHERE kind='agent-message' AND discord_id=?
      UNION SELECT * FROM receipts WHERE kind='agent-message' AND json_extract(detail, '$.packet.id')=?
      ORDER BY id`).all(id, id);
  }

  getReadiness() {
    return readinessHandlers.getReadiness.apply(this, arguments);
  }

  receipt(discordId, kind, detail) {
    this.db.prepare('INSERT INTO receipts(discord_id, kind, detail, created_at) VALUES(?, ?, ?, ?)').run(discordId, kind, safeDetail(detail), now());
  }

  auditReceipt(discordId, kind, detail) {
    try { this.transaction(() => this.receipt(discordId, kind, detail)); } catch {}
  }

  failNextIntake() {
    this.failNextIntakeFlag = true;
  }

  close() {
    if (!this.db) return;
    for (const channelId of this.ordinaryHandoffPauses) {
      try { this.restoreOrdinaryHandoffIntake(channelId); } catch (error) {
        this.auditReceipt(null, 'ordinary-handoff-intake-restore-failed', {
          channelId, error: error.message
        });
      }
    }
    this.ordinaryHandoffPauses.clear();
    this.ordinaryHandoffPauseSnapshots.clear();
    this.db.close();
    this.db = null;
  }
}

function validateNativeId(value) {
  return assertUuid(value);
}

module.exports = {
  ACTIVE_STATES,
  AGENT_COMPLETION_RECEIPTS,
  AGENT_WITHDRAWAL_RECEIPTS,
  AuthorizationError,
  BindingError,
  DecisionError,
  DECISION_JOURNAL,
  DECISION_REASONS,
  DECISION_STATES,
  DECISION_RECEIPT_KINDS,
  DECISION_TRANSPORT_OUTCOMES,
  DECISION_WINNER_SOURCES,
  DECISION_NATIVE_OUTCOMES,
  MESSAGE_STATES,
  PROVIDERS,
  READINESS,
  RECOVERY_LIMITS,
  REPLY_LIMIT,
  StaleGenerationError,
  StateCorruptError,
  SurfaceState,
  TRANSPORT_RECEIPT_ATTEMPT,
  TRANSPORT_RECEIPT_OUTCOME,
  TRANSPORT_RECEIPT_OUTCOMES,
  NOT_SUBMITTED_NOTICE_RECEIPTS,
  DISPATCH_FAILED_NOTICE_RECEIPTS,
  LISTENER_REFUSAL_PREFIX,
  INTERACTION_ORIGIN,
  INTERACTION_TRANSPORT,
  DISPATCH_CLAIM_RECEIPT,
  NATIVE_ACK_RECEIPT,
  REPLY_COMPLETED_WITHOUT_POST,
  DIRECT_POST_ATTEMPT,
  DIRECT_POST_OUTCOME,
  DIRECT_POST_OUTCOMES,
  BOARD_OUTCOMES,
  BOARD_RECEIPT_KINDS,
  COURIER_ATTEMPT_STATES,
  COURIER_DELIVERY_STATUSES,
  COURIER_OUTCOMES,
  COURIER_RECEIPT_KINDS,
  COURIER_RECOVERY_REASONS,
  COURIER_RESULT_STATUSES,
  COURIER_ROUTE_STATES,
  COURIER_SOURCE_KINDS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  TOWN_HALL_JOURNAL_STATES,
  DISPATCH_OUTCOMES,
  TOPIC_PUBLICATION_STATES,
  THREAD_STATES,
  THREAD_RECEIPT_KINDS,
  THREAD_INTAKE_REASONS,
  UnresolvedWorkError,
  UUID,
  discordNonce,
  normalizeAttachments,
  splitReply,
  validateNativeId
};
