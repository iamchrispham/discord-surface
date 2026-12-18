import { THREAD_STATES, THREAD_REFUSAL_REASONS, type ThreadEnrollment, type ThreadState, type ThreadRefusalReason } from '../state/thread-enrollment/contracts';

const RETRYABLE_FETCH_DETAIL = /^Discord HTTP (5\d\d) during recovery: /;
export const RECOVERY_DNS_MARKER_PREFIX = 'Discord DNS failure during recovery: ';
export const RECOVERY_NETWORK_MARKER_PREFIX = 'Discord network failure during recovery: ';
const TRANSIENT_NETWORK_CODES: ReadonlySet<unknown> = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EAI_AGAIN'
]);
// Raw text a build without the network marker saved for those failures, worded exactly as undici and Node word it.
const LEGACY_NETWORK_DETAILS = [
  /^Connect Timeout Error(?: \(attempted address(?:es)?: .+, timeout: \d+ms\))?$/,
  /^(?:Headers|Body) Timeout Error$/,
  /^other side closed$/,
  /^Client network socket disconnected before secure TLS connection was established$/,
  /^(?:read|write|connect) (?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN)(?: [\dA-Fa-f.:]+:\d+)?$/,
  /^getaddrinfo EAI_AGAIN discord\.com$/
];
const LEGACY_DEADLINE_DETAIL_SUFFIX = ' recovery exceeded 30000ms';
const LEGACY_DEADLINE_DETAILS = {
  THREAD: 'Discord recovery deadline exceeded',
  HISTORY_ADMISSION: 'Discord recovery deadline exceeded while admitting history',
  HISTORY_BOUND: 'history recovery deadline 30000ms reached',
  CODEX_TRANSCRIPT: 'Codex transcript proof unavailable before event write: Discord recovery deadline exceeded',
  CLAUDE_ENDPOINT: 'Claude endpoint unavailable before event write: Discord recovery deadline exceeded',
  CODEX_NATIVE_PREFLIGHT: 'Codex native preflight deadline exceeded'
} as const;

export const RECOVERY_DEADLINE_MARKER_PREFIX = 'Discord recovery deadline: ';
export const RECOVERY_RETRY_PENDING_PREFIX = 'Discord recovery retry pending: ';
const RETRY_DEADLINE_SOURCE = 'recovery deadline';

interface IntakeBoundaryLike {
  state?: string;
  detail?: string | null;
  gap_from?: string | null;
  gap_to?: string | null;
  recovered_through_id?: string | null;
}

interface RetryBoundaryLike {
  state?: string;
  detail?: string | null;
}

function describeNonError(value: unknown): string {
  if (typeof value === 'string') return value || 'an empty string';
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return `${typeof value} ${String(value)}`;
  return value === null ? 'null' : typeof value;
}

// Prefixed so a thrown string never reads as one of the retry markers above.
function nonErrorFailureDetail(value: unknown): string {
  return `Recovery failed with a non-Error value: ${describeNonError(value)}`;
}

// A getter or Proxy trap that throws costs only its own field, never an answer another field gave.
export function caughtField(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
}

export type CaughtRead = (key: string) => unknown;

// Owner calls that share one reader see one answer per field, so a getter that answers once cannot split them.
export function caughtReader(value: unknown): CaughtRead {
  const answers = new Map<string, unknown>();
  return key => {
    if (!answers.has(key)) answers.set(key, caughtField(value, key));
    return answers.get(key);
  };
}

interface DiscordRecoveryResponse {
  accessRefusal: boolean;
  missingChannel: boolean;
  invalidRequest: boolean;
  refusedReason: ThreadRefusalReason | null;
  rateLimit: { retryAfterMs: number | null; global: boolean } | null;
}

function retrySeconds(value: unknown): number | null {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value * 1000 : null;
}

export function classifyDiscordRecoveryResponse(error: unknown, read: CaughtRead = caughtReader(error)): DiscordRecoveryResponse {
  let accessRefusal = false;
  let invalidRequest = false;
  let refusedReason: ThreadRefusalReason | null = null;
  let limited = false;
  let global = false;
  let deleted = false;
  let notFound = false;
  let retryAfterMs: number | null = null;
  const cause = caughtReader(read('cause'));
  for (const fields of [read, cause, caughtReader(cause('cause'))]) {
    const raw = caughtReader(fields('rawError') ?? fields('body'));
    const response = caughtReader(fields('response'));
    const code = fields('code') ?? raw('code');
    const status = fields('status') ?? fields('statusCode') ?? response('status');
    deleted ||= code === DISCORD_UNKNOWN_CHANNEL;
    notFound ||= status === 404;
    const missingAccess = code === 50001;
    const missingPermissions = code === 50013;
    accessRefusal ||= status === 403 || missingAccess || missingPermissions;
    invalidRequest ||= status === 401 || status === 403 || missingAccess || missingPermissions;
    if (!refusedReason && (status === 403 || status == null)) {
      if (missingAccess) refusedReason = THREAD_REFUSAL_REASONS.MISSING_ACCESS;
      if (missingPermissions) refusedReason = THREAD_REFUSAL_REASONS.MISSING_PERMISSIONS;
    }
    const sdkError = [fields('name'), fields('message')].some(value =>
      typeof value === 'string' && /^RateLimitError(?:\[|$)/.test(value));
    if (!sdkError && status !== 429 && code !== 429 && fields('outcome') !== 'rate_limited') continue;
    limited = true;
    const headers = fields('headers') ?? response('headers');
    const header = (name: string) => {
      try { if (headers instanceof Headers) return headers.get(name); } catch {}
      return caughtField(headers, name) ?? caughtField(headers, name.replace(/\b[a-z]/g, letter => letter.toUpperCase()));
    };
    global ||= fields('global') === true || raw('global') === true || header('x-ratelimit-global') === 'true' ||
      header('x-ratelimit-scope') === 'global';
    const delays = [
      fields('retryAfterMs'), retrySeconds(fields('retry_after') ?? raw('retry_after')), retrySeconds(header('retry-after')),
      ...(sdkError ? [fields('retryAfter'), fields('timeToReset'), fields('sublimitTimeout')] : [])
    ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
    if (delays.length) retryAfterMs = Math.ceil(Math.max(retryAfterMs ?? 0, ...delays));
  }
  const rateLimit = limited && !deleted && !accessRefusal ? { retryAfterMs, global } : null;
  return { accessRefusal, missingChannel: deleted || notFound, invalidRequest: invalidRequest || limited, refusedReason, rateLimit };
}

export function discordRateLimit(error: unknown, read: CaughtRead = caughtReader(error)): { retryAfterMs: number | null } | null {
  const limit = classifyDiscordRecoveryResponse(error, read).rateLimit;
  return limit && { retryAfterMs: limit.retryAfterMs };
}

function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

const ERROR_WITHOUT_TEXT = 'Error thrown without a text message';

function nonErrorMessage(value: unknown): string {
  return `Non-Error value thrown: ${describeNonError(value)}`;
}

// Keeps the string message an error-like object carries, as canonical command failures do, so that message can
// carry a retry marker: a recorded detail that could be read back as one comes from classifyRecoveryFailure.
export function caughtError(value: unknown, read: CaughtRead = caughtReader(value)): Error {
  const message = read('message');
  if (typeof message === 'string') return isError(value) ? value : new Error(message, { cause: value });
  return new Error(isError(value) ? ERROR_WITHOUT_TEXT : nonErrorMessage(value), { cause: value });
}

// The message caughtError(value) carries, reading `message` once.
export function caughtMessage(value: unknown, read: CaughtRead = caughtReader(value)): string {
  const message = read('message');
  if (typeof message === 'string') return message;
  return isError(value) ? ERROR_WITHOUT_TEXT : nonErrorMessage(value);
}

// The text `String(caughtError(value).message || caughtError(value))` gives, reading `message` and `name` once each.
export function caughtText(value: unknown, read: CaughtRead = caughtReader(value)): string {
  const message = caughtMessage(value, read);
  if (message || !isError(value)) return message || 'Error';
  const name = read('name');
  try {
    return name === undefined ? 'Error' : String(name);
  } catch {
    return 'Error';
  }
}

export function recoveryKind(error: unknown, read: CaughtRead = caughtReader(error)): unknown {
  return read('recoveryKind') || null;
}

export function classifyRecoveryFailure(error: unknown, read: CaughtRead = caughtReader(error)): { state: 'unavailable'; detail: string } {
  const detail = isError(error) ? caughtMessage(error, read) : nonErrorFailureDetail(error);
  return {
    state: 'unavailable',
    detail: recoveryKind(error, read) === 'deadline' && !detail.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX)
      ? `${RECOVERY_DEADLINE_MARKER_PREFIX}${detail}`
      : detail
  };
}

const DISCORD_UNKNOWN_CHANNEL = 10003;

export function isDeletedChannelError(error: unknown, read: CaughtRead = caughtReader(error)): boolean {
  return read('code') === DISCORD_UNKNOWN_CHANNEL;
}

export function isRetryableFetchBoundary(state: string, detail: unknown): boolean {
  return state === 'unavailable' && typeof detail === 'string' && (
    isRetryableHttp503Boundary(state, detail) ||
    detail.startsWith(RECOVERY_DNS_MARKER_PREFIX) ||
    detail.startsWith(RECOVERY_NETWORK_MARKER_PREFIX) ||
    detail.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX)
  );
}

function isLegacyNetworkBoundary(boundary: RetryBoundaryLike): boolean {
  const { detail } = boundary;
  return boundary.state === 'unavailable' && typeof detail === 'string' && LEGACY_NETWORK_DETAILS.some(pattern => pattern.test(detail));
}

export function isRetryableHttp503Boundary(state: string, detail: unknown): boolean {
  return state === 'unavailable' && typeof detail === 'string' && RETRYABLE_FETCH_DETAIL.test(detail);
}

function isLegacyDeadlineDetail(detail: string | null | undefined): boolean {
  return Object.values(LEGACY_DEADLINE_DETAILS).includes(detail as typeof LEGACY_DEADLINE_DETAILS[keyof typeof LEGACY_DEADLINE_DETAILS]) ||
    (typeof detail === 'string' && detail.length > LEGACY_DEADLINE_DETAIL_SUFFIX.length &&
      detail.endsWith(LEGACY_DEADLINE_DETAIL_SUFFIX));
}

function isLegacyHistoryDeadlineDetail(detail: string | null | undefined): boolean {
  return typeof detail === 'string' && (
    detail.endsWith(LEGACY_DEADLINE_DETAIL_SUFFIX) ||
    [LEGACY_DEADLINE_DETAILS.THREAD, LEGACY_DEADLINE_DETAILS.HISTORY_ADMISSION, LEGACY_DEADLINE_DETAILS.HISTORY_BOUND]
      .includes(detail as typeof LEGACY_DEADLINE_DETAILS.THREAD | typeof LEGACY_DEADLINE_DETAILS.HISTORY_ADMISSION | typeof LEGACY_DEADLINE_DETAILS.HISTORY_BOUND)
  );
}

function hasConfirmedLegacyCursor(boundary: IntakeBoundaryLike): boolean {
  return typeof boundary.recovered_through_id === 'string' && boundary.recovered_through_id.length > 0;
}

function hasLegacyCursorBounds(boundary: IntakeBoundaryLike): boolean {
  return typeof boundary.gap_from === 'string' && boundary.gap_from === boundary.recovered_through_id &&
    typeof boundary.gap_to === 'string' && boundary.gap_to.length > 0;
}

export function isRetryableIntakeBoundary(boundary: IntakeBoundaryLike | null | undefined): boolean {
  if (!boundary) return false;
  if (isRetryableFetchBoundary(boundary.state || '', boundary.detail) || isLegacyNetworkBoundary(boundary)) return true;
  if (boundary.state !== 'gap' || !isLegacyDeadlineDetail(boundary.detail)) return false;
  const hasConfirmedCursor = hasConfirmedLegacyCursor(boundary);
  const hasEmptyBounds = boundary.gap_from == null && boundary.gap_to == null;
  const hasPreBaselineHistoryDeadline = hasEmptyBounds && boundary.recovered_through_id == null &&
    isLegacyHistoryDeadlineDetail(boundary.detail);
  return hasPreBaselineHistoryDeadline ||
    (hasEmptyBounds && hasConfirmedCursor) ||
    (hasConfirmedCursor && hasLegacyCursorBounds(boundary));
}

export function isLegacyPreBaselineDeadlineBoundary(boundary: IntakeBoundaryLike | null | undefined): boolean {
  return Boolean(boundary && boundary.state === 'gap' && boundary.recovered_through_id == null &&
    boundary.gap_from == null && boundary.gap_to == null && isLegacyHistoryDeadlineDetail(boundary.detail));
}

export function retryPendingBoundaryDetail(reason: string, boundary: RetryBoundaryLike): string {
  if (typeof boundary.detail === 'string' && boundary.detail.startsWith(RECOVERY_RETRY_PENDING_PREFIX)) return boundary.detail;
  let source = `HTTP ${boundary.detail?.match(RETRYABLE_FETCH_DETAIL)?.[1] ?? 503}`;
  if (boundary.detail?.startsWith(RECOVERY_DNS_MARKER_PREFIX)) source = 'DNS failure';
  else if (boundary.detail?.startsWith(RECOVERY_NETWORK_MARKER_PREFIX) || isLegacyNetworkBoundary(boundary)) source = 'network failure';
  else if (boundary.state === 'gap' && isLegacyDeadlineDetail(boundary.detail)) source = 'legacy recovery timeout';
  else if (boundary.detail?.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX)) source = RETRY_DEADLINE_SOURCE;
  return `${RECOVERY_RETRY_PENDING_PREFIX}${reason} after ${source}`;
}

export function isInterruptedRetryBoundary(boundary: RetryBoundaryLike | null | undefined): boolean {
  return boundary?.state === THREAD_STATES.PENDING &&
    boundary.detail?.startsWith(RECOVERY_RETRY_PENDING_PREFIX) === true;
}

export function isInterruptedDeadlineRetryBoundary(boundary: RetryBoundaryLike): boolean {
  return isInterruptedRetryBoundary(boundary) && boundary.detail?.endsWith(` after ${RETRY_DEADLINE_SOURCE}`) === true;
}

// DNS failures stay unavailable at both lookup sites; the deadline split between them is deliberate.
export function failedThreadLookupState(enrollment: Pick<ThreadEnrollment, 'adoptedAt'>, detail: unknown): ThreadState {
  return !enrollment.adoptedAt && isRetryableHttp503Boundary(THREAD_STATES.UNAVAILABLE, detail)
    ? THREAD_STATES.PENDING
    : THREAD_STATES.UNAVAILABLE;
}

export function failedDeliveryLookupState(enrollment: Pick<ThreadEnrollment, 'adoptedAt'>, detail: unknown): ThreadState {
  return !enrollment.adoptedAt && typeof detail === 'string' && detail.startsWith(RECOVERY_DEADLINE_MARKER_PREFIX)
    ? THREAD_STATES.PENDING
    : failedThreadLookupState(enrollment, detail);
}

export function isPreAdoptionRetryableThread(enrollment: ThreadEnrollment | null | undefined): boolean {
  return Boolean(enrollment?.active && !enrollment.adoptedAt &&
    (enrollment.state === THREAD_STATES.PENDING || enrollment.state === THREAD_STATES.UNAVAILABLE) &&
    (isRetryableFetchBoundary(THREAD_STATES.UNAVAILABLE, enrollment.detail) || isInterruptedRetryBoundary(enrollment)));
}

export function isRetryableThreadBoundary(enrollment: ThreadEnrollment | null | undefined): boolean {
  if (!enrollment?.active) return false;
  return isPreAdoptionRetryableThread(enrollment) || isRetryableIntakeBoundary({
    state: enrollment.state,
    detail: enrollment.detail,
    gap_from: enrollment.gapFrom,
    gap_to: enrollment.gapTo,
    recovered_through_id: enrollment.recoveredThroughId
  });
}

export interface BaselineRefusalInput {
  /**
   * Historical starting bound proved by the owned snapshot (`recovered_through_id`
   * for parents, `recoveredThroughId` for children). `last_seen_id` alone is NOT
   * coverage and must never be passed here.
   *
   * A cursor qualifies only when it is a string of decimal digits, including the
   * literal "0". Every missing, null, empty, or malformed input is unqualified and
   * refuses.
   */
  coveredCursor?: string | null;
}

/**
 * Pure pre-activation decision: a route may only install its history boundary when
 * the owned snapshot carries a qualified covered cursor.
 *
 * Returns true when `coveredCursor` is not a non-empty string of decimal digits.
 * Every no-cursor state -- including the typed BEFORE_BINDING/PREFLIGHT held
 * states and an unknown historical boundary -- is covered by this same rule; there
 * is no caller-side OR exception. This gates the boundary COMMIT, not just retry
 * eligibility.
 */
export function refusesUnqualifiedBaseline(input: BaselineRefusalInput): boolean {
  return !(typeof input.coveredCursor === 'string' && /^\d+$/.test(input.coveredCursor));
}

export async function recoveryFetch<T>(fetch: () => Promise<T>): Promise<T> {
  try {
    return await fetch();
  } catch (error) {
    throw recoveryFetchFailure(error);
  }
}

// A getter or a revoked Proxy can throw on these reads; such a value is wrapped, because every caller reads it next.
function recoveryFetchFailure(error: unknown): unknown {
  try {
    const status = !hasRecoveryControlMetadata(error) && error && typeof error === 'object' && 'status' in error ? error.status : null;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 500 && status < 600) {
      const fallback = status === 503 ? 'Service Unavailable' : 'Server Error';
      return new Error(`Discord HTTP ${status} during recovery: ${error instanceof Error ? error.message : fallback}`, { cause: error });
    }
    const dnsCause = supportedTransportCause(error, isStructuredDnsError);
    if (dnsCause) {
      const detail = typeof dnsCause.message === 'string' && dnsCause.message
        ? dnsCause.message
        : `${dnsCause.syscall} ${dnsCause.code} ${dnsCause.hostname}`;
      return new Error(`${RECOVERY_DNS_MARKER_PREFIX}${detail}`, { cause: error });
    }
    const networkCause = supportedTransportCause(error, isTransientNetworkError);
    if (!networkCause) return error;
    return new Error(`${RECOVERY_NETWORK_MARKER_PREFIX}${networkCause.message || networkCause.code}`, { cause: error });
  } catch {
    return new Error(nonErrorFailureDetail(error), { cause: error });
  }
}

interface StructuredDnsError extends Error {
  code: 'ENOTFOUND';
  syscall: 'getaddrinfo';
  hostname: 'discord.com';
}

function hasTransportControlMetadata(error: unknown): boolean {
  return hasRecoveryControlMetadata(error) || error instanceof Error && ('status' in error || 'statusCode' in error);
}

function hasRecoveryControlMetadata(error: unknown): boolean {
  return error instanceof Error && 'recoveryKind' in error;
}

function isStructuredDnsError(error: unknown): error is StructuredDnsError {
  if (!(error instanceof Error) || hasTransportControlMetadata(error)) return false;
  const candidate = error as Partial<StructuredDnsError>;
  return candidate.code === 'ENOTFOUND' && candidate.syscall === 'getaddrinfo' && candidate.hostname === 'discord.com';
}

interface TransientNetworkError extends Error {
  code: string;
}

function isTransientNetworkError(error: unknown): error is TransientNetworkError {
  return error instanceof Error && !hasTransportControlMetadata(error) && TRANSIENT_NETWORK_CODES.has((error as Partial<TransientNetworkError>).code);
}

export function isDiscordTransportFailure(error: unknown): boolean {
  try {
    return Boolean(supportedTransportCause(error, isStructuredDnsError) ?? supportedTransportCause(error, isTransientNetworkError));
  } catch {
    return false;
  }
}

function supportedTransportCause<T extends Error>(error: unknown, matches: (value: unknown) => value is T): T | null {
  if (hasTransportControlMetadata(error)) return null;
  if (matches(error)) return error;
  if (error instanceof TypeError && error.message === 'fetch failed' && matches(error.cause)) {
    return error.cause;
  }
  return null;
}
