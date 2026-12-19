import {
  COURIER_DELIVERY_STATUSES,
  COURIER_OUTCOME_REASONS,
  COURIER_OUTCOMES,
  COURIER_RECEIPT_KINDS,
  COURIER_RECOVERY_REASONS,
  COURIER_RECOVERY_SOURCES,
  COURIER_RECOVERY_TRIGGERS,
  COURIER_RESULT_STATUSES,
  COURIER_ROUTE_STATES,
  courierAuthorizationReason
} from './constants';
import { hasCourierForwardClaim, hasRetiredCourierAttempt } from './forward';
import { isConfirmedCourierGuardRefusal } from './guard-refusal';
import { courierPredecessorRouteMatches, retiredCourierPredecessor } from './retirement';
import { getRoute } from './route';
import type {
  CourierAttemptRecord,
  CourierDeliveryStatus,
  CourierDeliveryStatusRow,
  CourierDependencies,
  CourierMessage,
  CourierRecoveryReason,
  CourierRecoveryResult,
  CourierRecoveryTrigger,
  CourierState,
  SqlRow
} from './types';

// Issue128 public courier recovery. This module owns the single authoritative
// decision for explicitly retiring a queue-admitted courier attempt and for
// projecting its delivery status. "retired" only ever means the attempt can no
// longer gain forwarding permission; it never asserts that the native tool ran.
// Nothing here reads a clock, a transcript, Discord, the Gateway, a native
// executor, or custody tables.

export interface RecoveryState extends CourierState {
  getCourierAttempt(messageId: string, id?: string | null): CourierAttemptRecord | null;
  hasNativeAcknowledgment(message: CourierMessage): boolean;
  recordAcceptedNotExecuted(messageId: string, detail: Record<string, unknown>): void;
  findAcceptedNotExecutedReceipt(receipts: SqlRow[]): SqlRow | undefined;
}

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function receiptDetail(raw: unknown): Record<string, any> | null {
  const value = (raw as SqlRow | undefined)?.detail;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return record(value) ? value : null;
}

// Every attempt persisted for the message, oldest first, de-duplicated by id.
function attemptIds(state: RecoveryState, messageId: string): string[] {
  const rows = state.db.prepare('SELECT detail FROM receipts WHERE kind=? AND discord_id=? ORDER BY id')
    .all(COURIER_RECEIPT_KINDS.ATTEMPT, messageId);
  const ids: string[] = [];
  for (const row of rows) {
    const detail = receiptDetail(row);
    if (detail && typeof detail.attemptId === 'string' && !ids.includes(detail.attemptId)) ids.push(detail.attemptId);
  }
  return ids;
}

// True only for a courier-recovery retirement of this exact attempt. A legacy
// `uncertain-reconciled-not_submitted` receipt (no source/attemptId) still fences
// late forwarding through hasRetiredCourierAttempt, but it is not an idempotent
// public recovery result.
function retiredByRecovery(state: RecoveryState, messageId: string, attemptReceiptId: number, attemptId: string, trigger: CourierRecoveryTrigger | null = null): boolean {
  if (!Number.isSafeInteger(attemptReceiptId) || !hasRetiredCourierAttempt(state, messageId, attemptReceiptId)) return false;
  const rows = state.db.prepare('SELECT detail FROM receipts WHERE kind=? AND discord_id=? AND id>? ORDER BY id')
    .all(COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, messageId, attemptReceiptId);
  return rows.some(row => {
    const detail = receiptDetail(row);
    return Boolean(detail &&
      detail.source === COURIER_RECOVERY_SOURCES.COURIER_RECOVERY &&
      detail.attemptId === attemptId && (trigger === null || detail.trigger === trigger));
  });
}

function needsRetryConfirmation(state: RecoveryState, message: CourierMessage, attempt: CourierAttemptRecord): boolean {
  return Boolean(message.watcherNotice &&
    !retiredByRecovery(state, message.id, Number(attempt.attempt.receiptId), attempt.attempt.attemptId, COURIER_RECOVERY_TRIGGERS.EXPLICIT));
}

// A notice's successor must use the route its retired predecessor was signed for, so once that route moves or is revoked
// (registerRoute never reactivates a generation) only a release ends the hold. The successor also counts the empty
// retirement message recovery writes, which retiredByRecovery does not.
function signedRouteGone(deps: CourierDependencies, state: RecoveryState, message: CourierMessage, latest: CourierAttemptRecord): boolean {
  const { attemptId, receiptId } = latest.attempt;
  const retired = message.watcherNotice && (retiredByRecovery(state, message.id, Number(receiptId), attemptId) ||
    retiredCourierPredecessor(deps, state, message.id) === attemptId);
  const route = retired ? getRoute(deps, state, latest.attempt.route.routeId) : null;
  return Boolean(route && (route.status === COURIER_ROUTE_STATES.REVOKED ||
    !courierPredecessorRouteMatches(deps, state, message.id, attemptId, route)));
}

// Takes the stored message: the event a listener receives does not carry the watcher notice.
export function awaitsExplicitCourierRecovery(deps: CourierDependencies, state: RecoveryState, message: CourierMessage | null | undefined): boolean {
  const latest = message?.watcherNotice ? state.getCourierAttempt(message.id) : null;
  return Boolean(latest && message && (signedRouteGone(deps, state, message, latest) ||
    (retiredByRecovery(state, message.id, Number(latest.attempt.receiptId), latest.attempt.attemptId) &&
      needsRetryConfirmation(state, message, latest))));
}

const ROUTE_GONE_RELEASE = 'courier recovery released a retired notice whose signed courier route moved to a new generation or was revoked';

// The store's not-executed disposition keeps the notice and its receipts and ends it rejected, so nothing sends it again.
function releaseRouteGoneNotice(deps: CourierDependencies, state: RecoveryState, message: CourierMessage, latest: CourierAttemptRecord): { duplicate: boolean } | null {
  const attemptId = latest.attempt.attemptId;
  const prior = receiptDetail(state.findAcceptedNotExecutedReceipt(
    state.db.prepare('SELECT kind, detail FROM receipts WHERE discord_id=? ORDER BY id').all(message.id)));
  if (prior) return prior.source === COURIER_RECOVERY_SOURCES.COURIER_RECOVERY && prior.attemptId === attemptId ? { duplicate: true } : null;
  if (message.state !== deps.MESSAGE_STATES.ACCEPTED || state.hasNativeAcknowledgment(message) || hasCourierForwardClaim(state, message.id)) return null;
  state.recordAcceptedNotExecuted(message.id, {
    nativeId: message.nativeId, generation: message.generation, evidenceScope: ROUTE_GONE_RELEASE,
    source: COURIER_RECOVERY_SOURCES.COURIER_RECOVERY, attemptId,
    route: { routeId: latest.attempt.route.routeId, routeGeneration: latest.attempt.route.routeGeneration }
  });
  return { duplicate: false };
}

const QUEUE_BOUNDARY_REASONS: ReadonlySet<unknown> = new Set([
  COURIER_OUTCOME_REASONS.STOPPED_BEFORE_QUEUE_SUBMISSION,
  COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION,
  COURIER_OUTCOME_REASONS.QUEUE_SUBMISSION_REFUSED,
  COURIER_OUTCOME_REASONS.NO_QUEUE_BOUNDARY,
  ...[COURIER_RESULT_STATUSES.STALE, COURIER_RESULT_STATUSES.HELD, COURIER_RESULT_STATUSES.CONFLICT].map(courierAuthorizationReason)
]);

// A dispatch claimed after the attempt began may have reached the parent session.
function notSubmittedSinceAttempt(deps: CourierDependencies, state: RecoveryState, messageId: string, attempt: CourierAttemptRecord): boolean {
  return attempt.outcome?.outcome === COURIER_OUTCOMES.NOT_SUBMITTED &&
    !state.db.prepare('SELECT 1 FROM receipts WHERE kind=? AND discord_id=? AND id>? LIMIT 1')
      .get(deps.DISPATCH_CLAIM_RECEIPT, messageId, Number(attempt.attempt.receiptId));
}

// Guard evidence is judged by the guard classifier alone, so a boundary reason beside it is malformed.
function endedAtQueueBoundary(deps: CourierDependencies, state: RecoveryState, messageId: string, attempt: CourierAttemptRecord): boolean {
  return QUEUE_BOUNDARY_REASONS.has(attempt.outcome?.reason) && attempt.outcome?.guardReason == null &&
    notSubmittedSinceAttempt(deps, state, messageId, attempt);
}

// Outcomes recorded before reasons were stored. Only explicit recovery frees them.
function unreasonedNotSubmitted(deps: CourierDependencies, state: RecoveryState, messageId: string, attempt: CourierAttemptRecord): boolean {
  return attempt.outcome?.reason == null && attempt.outcome?.guardReason == null &&
    notSubmittedSinceAttempt(deps, state, messageId, attempt);
}

function parentIdentityMatches(message: CourierMessage, attempt: CourierAttemptRecord): boolean {
  return attempt.attempt.parent?.guildId === message.guildId &&
    attempt.attempt.parent?.channelId === message.channelId &&
    attempt.attempt.parent?.provider === message.provider &&
    attempt.attempt.parent?.nativeId === message.nativeId &&
    attempt.attempt.parent?.generation === message.generation;
}

// The shared fresh-eligibility decision. recoverCourierAttempt executes it and
// getCourierDeliveryStatus reports it without writing. Order: current binding,
// exact latest attempt, attempt envelope identity, existing retirement, native
// acknowledgment, any forward claim, then the custody requirement. The latest
// attempt is passed in so a missing or superseded attempt refuses as
// stale_attempt, never as a fabricated identity or eligibility result.
function recoveryReason(
  deps: CourierDependencies,
  state: RecoveryState,
  message: CourierMessage,
  attempt: CourierAttemptRecord | null,
  latestAttemptId: string | null
): CourierRecoveryReason {
  const check = state.currentMessageBinding(message);
  if (!check?.current) return COURIER_RECOVERY_REASONS.STALE_BINDING;
  if (!attempt || latestAttemptId !== attempt.attempt.attemptId) return COURIER_RECOVERY_REASONS.STALE_ATTEMPT;
  if (!parentIdentityMatches(message, attempt)) return COURIER_RECOVERY_REASONS.ATTEMPT_IDENTITY_MISMATCH;
  const deliveryChannelId = message.deliveryChannelId || check.deliveryChannelId;
  if (attempt.attempt.deliveryChannelId !== deliveryChannelId) return COURIER_RECOVERY_REASONS.STALE_BINDING;
  if (retiredByRecovery(state, message.id, Number(attempt.attempt.receiptId), attempt.attempt.attemptId) ||
      signedRouteGone(deps, state, message, attempt)) {
    return COURIER_RECOVERY_REASONS.RETIRED;
  }
  if (state.hasNativeAcknowledgment(message)) return COURIER_RECOVERY_REASONS.NATIVE_ACKNOWLEDGED;
  if (hasCourierForwardClaim(state, message.id)) return COURIER_RECOVERY_REASONS.FORWARD_CLAIMED;
  // Issue196: a submitted message with a submitted outcome is the original
  // eligible case. A guard-refused attempt already left accepted custody, so the
  // accepted message plus confirmed pre-host guard evidence is an added eligible
  // case, and so is an accepted message whose attempt ended at the queue boundary
  // or carries no reason at all. Malformed guard evidence stays refused.
  const submittedCustody = attempt.outcome?.outcome === COURIER_OUTCOMES.SUBMITTED &&
    message.state === deps.MESSAGE_STATES.SUBMITTED;
  const acceptedCustody = message.state === deps.MESSAGE_STATES.ACCEPTED;
  const guardRefusedCustody = acceptedCustody && isConfirmedCourierGuardRefusal(attempt.outcome);
  const notSubmittedCustody = acceptedCustody && (endedAtQueueBoundary(deps, state, message.id, attempt) ||
    unreasonedNotSubmitted(deps, state, message.id, attempt));
  if (!submittedCustody && !guardRefusedCustody && !notSubmittedCustody) return COURIER_RECOVERY_REASONS.NOT_SUBMITTED;
  return COURIER_RECOVERY_REASONS.ELIGIBLE;
}

// Status projection priority is intentionally separate from eligibility: a
// forward claim or native acknowledgment is visible evidence about the message
// regardless of which attempt is latest. "retired" is attributed only to the
// exact latest attempt named by the courier-recovery receipt. guard_refused is
// the additive issue196 status: confirmed pre-host guard evidence on accepted
// custody, never a queue admission or native-completion claim.
function projectedStatus(
  deps: CourierDependencies,
  state: RecoveryState,
  message: CourierMessage,
  attempt: CourierAttemptRecord,
  latestAttemptId: string | null
): CourierDeliveryStatus {
  if (state.hasNativeAcknowledgment(message)) return COURIER_DELIVERY_STATUSES.NATIVE_ACKNOWLEDGED;
  if (hasCourierForwardClaim(state, message.id)) return COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED;
  if (latestAttemptId === attempt.attempt.attemptId &&
      retiredByRecovery(state, message.id, Number(attempt.attempt.receiptId), attempt.attempt.attemptId)) {
    return COURIER_DELIVERY_STATUSES.RETIRED;
  }
  if (message.state === deps.MESSAGE_STATES.ACCEPTED && isConfirmedCourierGuardRefusal(attempt.outcome)) {
    return COURIER_DELIVERY_STATUSES.GUARD_REFUSED;
  }
  if (attempt.outcome?.outcome === COURIER_OUTCOMES.SUBMITTED) return COURIER_DELIVERY_STATUSES.QUEUED_UNFORWARDED;
  return COURIER_DELIVERY_STATUSES.NOT_APPLICABLE;
}

function refusal(reason: CourierRecoveryReason): string {
  return `courier recovery refused: ${reason}`;
}

export function recoverCourierAttempt(
  deps: CourierDependencies,
  state: RecoveryState,
  messageId: string,
  attemptId: string,
  trigger: CourierRecoveryTrigger = COURIER_RECOVERY_TRIGGERS.EXPLICIT
): CourierRecoveryResult {
  deps.assertText(messageId, 'messageId', 128);
  deps.assertText(attemptId, 'attemptId', 128);
  if (!Object.values(COURIER_RECOVERY_TRIGGERS).includes(trigger)) throw new deps.BindingError('invalid courier recovery trigger');
  return state.transaction(() => {
    const message = state.getMessage(messageId);
    if (!message) throw new deps.BindingError(refusal(COURIER_RECOVERY_REASONS.UNKNOWN_MESSAGE));
    // One eligibility decision for both the mutation and the projection. The
    // requested attempt must be the persisted latest attempt; anything missing,
    // superseded, or otherwise ineligible refuses before any write.
    const latest = state.getCourierAttempt(messageId);
    const reason = recoveryReason(deps, state, message, latest, attemptId);
    // Idempotence comes before every later refusal and before any write, so a
    // repeat of the same retirement stays retired even after later native
    // acknowledgment. It never retires a newer attempt.
    if (reason === COURIER_RECOVERY_REASONS.RETIRED) {
      const release = trigger === COURIER_RECOVERY_TRIGGERS.EXPLICIT && latest && signedRouteGone(deps, state, message, latest)
        ? releaseRouteGoneNotice(deps, state, message, latest) : null;
      const confirmRetry = !release && trigger === COURIER_RECOVERY_TRIGGERS.EXPLICIT && latest && needsRetryConfirmation(state, message, latest);
      if (confirmRetry) {
        if (state.hasNativeAcknowledgment(message)) throw new deps.BindingError(refusal(COURIER_RECOVERY_REASONS.NATIVE_ACKNOWLEDGED));
        if (hasCourierForwardClaim(state, messageId)) throw new deps.BindingError(refusal(COURIER_RECOVERY_REASONS.FORWARD_CLAIMED));
        if (message.state !== deps.MESSAGE_STATES.ACCEPTED) throw new deps.BindingError(refusal(COURIER_RECOVERY_REASONS.NOT_SUBMITTED));
        state.receipt(messageId, COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, {
          attemptId, source: COURIER_RECOVERY_SOURCES.COURIER_RECOVERY, trigger,
          route: latest.attempt.route, generation: message.generation
        });
        return { message: state.getMessage(messageId), attemptId, retired: true, duplicate: false };
      }
      return { message: state.getMessage(messageId), attemptId, retired: true, duplicate: release?.duplicate ?? true,
        ...(release ? { released: true } : {}) };
    }
    if (reason !== COURIER_RECOVERY_REASONS.ELIGIBLE || !latest) {
      throw new deps.BindingError(refusal(reason));
    }
    state.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
      .run(deps.MESSAGE_STATES.ACCEPTED, deps.now(), messageId, message.state);
    writeRetirement(state, message, latest, trigger);
    return { message: state.getMessage(messageId), attemptId, retired: true, duplicate: false };
  });
}

function writeRetirement(state: RecoveryState, message: CourierMessage, latest: CourierAttemptRecord, trigger: CourierRecoveryTrigger): void {
  state.receipt(message.id, COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, {
    attemptId: latest.attempt.attemptId,
    route: {
      routeId: latest.attempt.route.routeId,
      routeGeneration: latest.attempt.route.routeGeneration
    },
    generation: message.generation,
    source: COURIER_RECOVERY_SOURCES.COURIER_RECOVERY,
    trigger
  });
}

// Runs in the caller's transaction once the message is back in accepted: a retired dispatching message turns uncertain at
// the next start.
export function retireStoppedCourierAttempt(deps: CourierDependencies, state: RecoveryState, messageId: string): void {
  const message = state.getMessage(messageId);
  const latest = state.getCourierAttempt(messageId);
  if (!message || !latest || !endedAtQueueBoundary(deps, state, messageId, latest) ||
      recoveryReason(deps, state, message, latest, latest.attempt.attemptId) !== COURIER_RECOVERY_REASONS.ELIGIBLE) return;
  const stopped = latest.outcome?.reason === COURIER_OUTCOME_REASONS.STOPPED_BEFORE_QUEUE_SUBMISSION;
  writeRetirement(state, message, latest, stopped
    ? COURIER_RECOVERY_TRIGGERS.STOPPED_BEFORE_QUEUE_SUBMISSION
    : COURIER_RECOVERY_TRIGGERS.NOT_SUBMITTED_AT_QUEUE_BOUNDARY);
}

export function getCourierDeliveryStatus(
  deps: CourierDependencies,
  state: RecoveryState,
  messageId: string
): CourierDeliveryStatusRow[] {
  deps.assertText(messageId, 'messageId', 128);
  const message = state.getMessage(messageId);
  if (!message) return [];
  const latest = state.getCourierAttempt(messageId);
  const rows: CourierDeliveryStatusRow[] = [];
  for (const id of attemptIds(state, messageId)) {
    const attempt = state.getCourierAttempt(messageId, id);
    if (!attempt || attempt.attempt.attemptId !== id) continue;
    const reason = recoveryReason(deps, state, message, attempt, latest?.attempt.attemptId ?? null);
    const awaiting = reason === COURIER_RECOVERY_REASONS.RETIRED && message.state === deps.MESSAGE_STATES.ACCEPTED &&
      !state.hasNativeAcknowledgment(message) && !hasCourierForwardClaim(state, messageId);
    const confirmation = awaiting && needsRetryConfirmation(state, message, attempt);
    const release = awaiting && signedRouteGone(deps, state, message, attempt);
    let projectedReason: CourierRecoveryReason = reason;
    if (confirmation) projectedReason = COURIER_RECOVERY_REASONS.RETRY_CONFIRMATION_REQUIRED;
    if (release) projectedReason = COURIER_RECOVERY_REASONS.RELEASE_REQUIRED;
    rows.push({
      messageId,
      attemptId: id,
      status: projectedStatus(deps, state, message, attempt, latest?.attempt.attemptId ?? null),
      recoveryEligible: reason === COURIER_RECOVERY_REASONS.ELIGIBLE || confirmation || release,
      recoveryReason: projectedReason
    });
  }
  return rows;
}
