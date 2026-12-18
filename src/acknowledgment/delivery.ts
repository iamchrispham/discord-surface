import type { AcknowledgmentState, AcknowledgmentSend, AcknowledgmentDelivery } from './contracts';
import {
  ACK,
  ACK_OUTCOMES,
  ACK_WAITING,
  AuthorizationError,
  REACTION,
  StaleGenerationError,
  StateCorruptError
} from './constants';
import type { AcknowledgmentOutcome } from './constants';
import {
  acknowledgedMessage,
  hasAcknowledgmentReceipt,
  isAcknowledgmentPending,
  isRecord,
  latestAcknowledgmentOutcome,
  latestAcknowledgmentOutcomes,
  parseReceiptDetail,
  pendingAcknowledgments,
  property,
  retryableUnknown,
  unknownAcknowledgmentAttempts
} from './receipts';

const ACK_RETRY = Object.freeze({ BASE_MS: 250, MAX_MS: 60000, MAX_ATTEMPTS: 8, WINDOW_MS: 60000 } as const);
const ACK_EXPIRED = Object.freeze({
  RATE_LIMITED: 'retry window expired under a rate limit',
  FAILING: 'retry window expired'
} as const);

function expired(rateLimited: boolean): { terminal: true; reason: string } {
  return { terminal: true, reason: rateLimited ? ACK_EXPIRED.RATE_LIMITED : ACK_EXPIRED.FAILING };
}

function pastRetryWindow(firstAttemptAt: number, startAt: number): boolean {
  return startAt - firstAttemptAt > ACK_RETRY.WINDOW_MS;
}

// Owed means the drain can still send it: a retry due later counts until it could only start past its window.
export function owedAcknowledgments(state: AcknowledgmentState, now = Date.now()): string[] {
  const latest = new Map(latestAcknowledgmentOutcomes(state).map(row => [row.discord_id, parseReceiptDetail(row.detail)]));
  return pendingAcknowledgments(state, Infinity).filter(id => {
    const detail = latest.get(id);
    if (!isRecord(detail) || !Number.isFinite(detail.firstAttemptAt)) return true;
    const startAt = Number.isFinite(detail.retryAt) ? Math.max(now, Number(detail.retryAt)) : now;
    return !pastRetryWindow(Number(detail.firstAttemptAt), startAt);
  });
}

// A retry row with no firstAttemptAt has no window of its own, so a wait longer than one ends it.
export function expireUnwindowedRetry(state: AcknowledgmentState, messageId: string, detail: unknown, now = Date.now()): boolean {
  if (!retryableUnknown(detail) || Number.isFinite(detail.firstAttemptAt) || detail.retryAt - now <= ACK_RETRY.WINDOW_MS) return false;
  state.transaction(() => state.receipt(messageId, ACK.OUTCOME, {
    outcome: ACK_OUTCOMES.UNKNOWN,
    attempt: detail.attempt,
    ...expired('retryAfterMs' in detail)
  }));
  return true;
}

export function acknowledgmentFailureStatus(error: unknown): number | null {
  const response = property(error, 'response');
  const candidates = [property(error, 'status'), property(error, 'statusCode'), property(response, 'status'), property(error, 'code')];
  for (const candidate of candidates) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  const match = failureText(error).match(/\b(4\d{2})\b/);
  return match ? Number(match[1]) : null;
}

// String() throws for a revoked Proxy and for a Proxy whose get trap throws.
function failureText(error: unknown): string {
  try {
    return String(property(error, 'message') || error);
  } catch {
    return `Non-Error value thrown: ${typeof error}`;
  }
}

// instanceof throws for a revoked Proxy.
function isStaleFailure(error: unknown): boolean {
  try {
    return error instanceof StaleGenerationError || error instanceof AuthorizationError;
  } catch {
    return false;
  }
}

export function createAcknowledgmentDelivery({ state, send }: { state: AcknowledgmentState; send: AcknowledgmentSend }): AcknowledgmentDelivery {
  const inFlight = new Map<string, Promise<void>>();
  const outcome = (id: string, result: AcknowledgmentOutcome, detail: Record<string, unknown> = {}) => state.transaction(() => state.receipt(id, ACK.OUTCOME, { outcome: result, ...detail }));
  return function deliver(id: string): Promise<void> | null {
    if (inFlight.has(id)) return inFlight.get(id) || null;
    if (!isAcknowledgmentPending(state, id)) return null;
    const work = (async () => {
      let message;
      try { message = acknowledgedMessage(state, id); }
      catch (error: unknown) {
        // Any other error, a busy or locked database included, rejects so the drain retries the message.
        if (!(error instanceof StateCorruptError || error instanceof StaleGenerationError)) throw error;
        outcome(id, ACK_OUTCOMES.STALE);
        return;
      }
      const startedAt = Date.now();
      const previous = latestAcknowledgmentOutcome(state, id);
      const firstAttemptAt = isRecord(previous) && Number.isFinite(previous.firstAttemptAt) ? Number(previous.firstAttemptAt) : startedAt;
      // A restart or a slow drain can start a retry later than the one scheduled.
      if (pastRetryWindow(firstAttemptAt, startedAt)) {
        outcome(id, ACK_OUTCOMES.UNKNOWN, { firstAttemptAt, ...expired(isRecord(previous) && 'retryAfterMs' in previous) });
        return;
      }
      try {
        const sent = await send(message, REACTION.ACKNOWLEDGED);
        const targetMessageId = property(sent, 'targetMessageId');
        outcome(id, ACK_OUTCOMES.SENT, {
          reaction: REACTION.ACKNOWLEDGED,
          targetMessageId: typeof targetMessageId === 'string' && targetMessageId.length > 0 ? targetMessageId : id
        });
      } catch (error: unknown) {
        const visibility = property(error, 'visibility');
        if (visibility === 'local' || property(error, 'outcome') === 'local_visibility_failure') {
          const targetMessageId = property(error, 'targetMessageId');
          outcome(id, ACK_OUTCOMES.FAILED, {
            error: failureText(error).slice(0, 200),
            ...(typeof targetMessageId === 'string' ? { targetMessageId } : {}),
            visibility: 'local',
            terminal: true
          });
          return;
        }
        if (isStaleFailure(error)) {
          outcome(id, ACK_OUTCOMES.STALE, { error: failureText(error).slice(0, 200) });
          return;
        }
        const heldUntil = property(error, 'heldUntil');
        if (typeof heldUntil === 'number') {
          const held = { error: failureText(error).slice(0, 200), held: true, firstAttemptAt, retryAfterMs: Math.max(0, heldUntil - Date.now()) };
          outcome(id, ACK_OUTCOMES.UNKNOWN, pastRetryWindow(firstAttemptAt, heldUntil) ? { ...held, ...expired(true) } : { ...held, retryAt: heldUntil });
          return;
        }
        const status = acknowledgmentFailureStatus(error);
        const detail: Record<string, unknown> = { error: failureText(error).slice(0, 200) };
        if (status !== null) detail.status = status;
        if (status !== null && status >= 400 && status < 500 && status !== 429) {
          outcome(id, ACK_OUTCOMES.FAILED, detail);
          return;
        }
        const attempt = unknownAcknowledgmentAttempts(state, id) + 1;
        const retry = {
          ...detail,
          attempt,
          firstAttemptAt
        };
        if (attempt >= ACK_RETRY.MAX_ATTEMPTS) {
          outcome(id, ACK_OUTCOMES.UNKNOWN, { ...retry, terminal: true });
          return;
        }
        const retryAfterMs = status === 429 ? acknowledgmentRetryAfterMs(error) : null;
        const retryDelay = retryAfterMs === null
          ? Math.min(ACK_RETRY.BASE_MS * (2 ** (attempt - 1)), ACK_RETRY.MAX_MS)
          : retryAfterMs;
        const rateLimit = retryAfterMs === null ? {} : { retryAfterMs };
        const retryAt = Date.now() + retryDelay;
        if (pastRetryWindow(firstAttemptAt, retryAt)) {
          outcome(id, ACK_OUTCOMES.UNKNOWN, { ...retry, ...rateLimit, ...expired(retryAfterMs !== null) });
          return;
        }
        outcome(id, ACK_OUTCOMES.UNKNOWN, { ...retry, ...rateLimit, retryAt });
      }
    })().finally(() => inFlight.delete(id));
    inFlight.set(id, work);
    return work;
  };
}

// A reply waits for the native pickup to be recorded, never for the reaction: the watcher retries that on its own.
export function waitForAcknowledgment(state: AcknowledgmentState, messageId: string): typeof ACK_WAITING | null {
  return hasAcknowledgmentReceipt(state, messageId) ? null : ACK_WAITING;
}

export function acknowledgmentRetryAfterMs(error: unknown): number | null {
  const milliseconds = Number(property(error, 'retryAfterMs'));
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return Math.ceil(milliseconds);
  const seconds = Number(property(error, 'retry_after'));
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  return null;
}
