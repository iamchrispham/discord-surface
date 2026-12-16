import { escapeCodePoint, isHiddenCodePoint } from '../../hidden-characters';
import { caughtText } from '../../discord/recovery-fetch';
import { activeBindingMatches, bindingIdentity, parseJson, validText, type BindingIdentity } from '../interaction/origin';
import { ANSWER_NOTICE_OUTCOMES, type AnswerNoticeOutcome } from './answer-notice-outcome';
import { hasEndedAnswer, recordEndedAnswerInTransaction } from './ended-answer-notice';
import { materializedAnswerExists, questionAnswerIsRecorded, recordedQuestionAnswerExists, RECORDED_QUESTION_KINDS } from './journal-reads';
import { DECISION_RECEIPT_KINDS, type DecisionAnswerAttempt, type DecisionBinding, type DecisionClick, type DecisionRecoveryClicks, type DecisionStateStore } from './types';

const { noticeWait } = require('../../../src/state/notice-retries') as {
  noticeWait(state: DecisionStateStore, destination: string): number;
};

export const DELETED_ANSWER_FAILURE_PREFIX = 'deleted-decision-answer-failure:';
const PREFIX = DELETED_ANSWER_FAILURE_PREFIX;
const HOUR = 3_600_000;
const ERROR_LIMIT = 1000;
export const FIRST_ANSWER_NOTICE_PREFIX = 'unrecorded-decision-answer-notice:';
const NOTICE_PREFIX = FIRST_ANSWER_NOTICE_PREFIX;
export const UNRECORDED_ANSWER_NOTICE_DELAY_MS = 60_000;
export const FIRST_ANSWER_NOTICE_TRIES = 5;
const NOTICE_TRIES = FIRST_ANSWER_NOTICE_TRIES;
export const FIRST_ANSWER_NOTICE_STATE = {
  RESERVED: 'reserved', POSTED: ANSWER_NOTICE_OUTCOMES.POSTED, UNKNOWN: ANSWER_NOTICE_OUTCOMES.UNKNOWN,
  RETRYING: 'retrying', EXHAUSTED: 'exhausted'
} as const;
const NOTICE_STATE = FIRST_ANSWER_NOTICE_STATE;
type NoticeState = typeof NOTICE_STATE[keyof typeof NOTICE_STATE];
const UNREADABLE_NOTICE = 'unreadable';

interface Notice {
  binding: BindingIdentity;
  tries: number;
  attemptedAt: number;
  retryAt?: number;
  state: NoticeState;
}

type NoticeRetirementStore = DecisionStateStore & {
  getDecisionClick(id: string): DecisionClick | null;
  listOwedFailureNoticeIds(options: { messageIds: string[]; includeUnsettledParent: true }): string[];
  listDecisionRecoveryClicks(): DecisionRecoveryClicks;
};

interface Failure {
  interactionId: string;
  threadId: string;
  parentChannelId: string;
  binding?: BindingIdentity;
  threadDeletedAt: string | null;
  firstFailedAt: number;
  failedTries: number;
  lastError: string;
  hourlyAt: number;
  changedAt: number | null;
}

export interface DeletedAnswerRetirement {
  interactionId: string;
  line: string;
}

export interface DeletedAnswerFailureReport {
  owed: boolean;
  line: string | null;
  bindingEnded?: boolean;
  retirement?: DeletedAnswerRetirement | null;
  firstFailedAt?: number;
}

function failureFrom(value: unknown): Failure | null {
  if (typeof value !== 'string') return null;
  try {
    const row = JSON.parse(value);
    if (typeof row?.interactionId !== 'string' || typeof row.threadId !== 'string' ||
      typeof row.parentChannelId !== 'string' || (row.threadDeletedAt !== null && typeof row.threadDeletedAt !== 'string') ||
      (row.binding !== undefined && row.binding?.channelId !== row.parentChannelId) ||
      !Number.isFinite(row.firstFailedAt) || Math.abs(row.firstFailedAt) > 8.64e15 ||
      !Number.isSafeInteger(row.failedTries) || row.failedTries < 1 || typeof row.lastError !== 'string' ||
      !Number.isFinite(row.hourlyAt) || (row.changedAt !== null && !Number.isFinite(row.changedAt))) return null;
    return row;
  } catch { return null; }
}

export function decisionFailureText(error: unknown): string {
  const text = typeof error === 'string' ? error : caughtText(error);
  let displayed = '';
  for (const char of text) {
    const segment = isHiddenCodePoint(char) ? escapeCodePoint(char) : char;
    if (displayed.length + segment.length >= ERROR_LIMIT) return displayed + '…';
    displayed += segment;
  }
  return displayed || 'Unknown error';
}

export function decisionFailureLocation(failure: Pick<Failure, 'threadId' | 'parentChannelId'> & { threadDeletedAt?: string | null }): string {
  if (failure.threadDeletedAt !== null) return `deleted thread ${failure.threadId}`;
  return failure.threadId === failure.parentChannelId ? `channel ${failure.threadId}` : `thread ${failure.threadId}`;
}

function identifies(failure: Pick<Failure, 'interactionId' | 'threadId' | 'parentChannelId' | 'threadDeletedAt'>): string {
  return `Decision click ${failure.interactionId} in ${decisionFailureLocation(failure)}`;
}

function duration(failure: Failure, now: number): string {
  const seconds = Math.max(0, Math.floor((now - failure.firstFailedAt) / 1000));
  return `${seconds} seconds, ${failure.failedTries} failed ${failure.failedTries === 1 ? 'try' : 'tries'}`;
}

function noticeFrom(value: unknown): Notice | typeof UNREADABLE_NOTICE {
  const { binding, tries, attemptedAt, retryAt, state } = parseJson(value) as Partial<Notice>;
  const optionalText = (text: unknown, max: number) => text == null || validText(text, max);
  if (binding?.active !== true || !validText(binding.channelId) || !validText(binding.guildId) ||
      !validText(binding.provider, 64) || !validText(binding.nativeId, 256) ||
      !Number.isSafeInteger(binding.generation) || binding.generation < 1 ||
      !optionalText(binding.sessionRoot, 4096) || !optionalText(binding.conductorId, 512) ||
      !optionalText(binding.repoKey, 2048) || state === undefined || !Object.values(NOTICE_STATE).includes(state) ||
      typeof tries !== 'number' || !Number.isInteger(tries) || tries < 0 || tries > NOTICE_TRIES ||
      (tries === 0 && state !== NOTICE_STATE.RETRYING) ||
      typeof attemptedAt !== 'number' || !Number.isFinite(attemptedAt) ||
      (retryAt !== undefined && !Number.isFinite(retryAt))) return UNREADABLE_NOTICE;
  return { binding, tries, attemptedAt, retryAt, state };
}

export function isReadableFirstAnswerNotice(failure: unknown, hasPrevious: boolean, previous: unknown): boolean {
  return failureFrom(failure) !== null && (!hasPrevious || noticeFrom(previous) !== UNREADABLE_NOTICE);
}

function readNotice(state: DecisionStateStore, id: string): Notice | typeof UNREADABLE_NOTICE | null {
  const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(NOTICE_PREFIX + id);
  return row ? noticeFrom(row.value) : null;
}

function writeNotice(state: DecisionStateStore, id: string, notice: Notice): void {
  state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .all(NOTICE_PREFIX + id, JSON.stringify(notice));
}

function noticeBindingCurrent(state: DecisionStateStore, expected: BindingIdentity): boolean {
  const binding = state.getBinding(expected.channelId);
  return binding?.readiness === 'ready' && activeBindingMatches(binding, expected);
}

export function reserveUnrecordedAnswerNotice(state: DecisionStateStore, click: Pick<DecisionClick, 'interactionId' | 'binding'>, now: number): number | null {
  const id = click.interactionId;
  return state.transaction(() => {
    const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(PREFIX + id);
    const failure = failureFrom(row?.value);
    if (!failure || !Number.isFinite(now) || now - failure.firstFailedAt < UNRECORDED_ANSWER_NOTICE_DELAY_MS ||
        !noticeBindingCurrent(state, click.binding) || questionAnswerIsRecorded(state, id)) return null;
    const previous = readNotice(state, id);
    if (previous === UNREADABLE_NOTICE) return null;
    if (previous && (previous.state !== NOTICE_STATE.RETRYING || previous.tries >= NOTICE_TRIES ||
        now <= previous.attemptedAt || now < (previous.retryAt ?? 0))) return null;
    const tries = (previous?.tries ?? 0) + 1;
    // A crash after reservation leaves the outcome unknown, so recovery must not send a duplicate.
    writeNotice(state, id, { binding: bindingIdentity(click.binding), tries, attemptedAt: now, state: NOTICE_STATE.RESERVED });
    return now;
  });
}

function activeNoticeAttempt(state: DecisionStateStore, id: string, attempt: number): Notice | null {
  const notice = readNotice(state, id);
  return notice && notice !== UNREADABLE_NOTICE && notice.attemptedAt === attempt &&
    notice.state === NOTICE_STATE.RESERVED ? notice : null;
}

export function authorizeUnrecordedAnswerNotice(state: DecisionStateStore, id: string, attempt: number, liveDestination?: boolean): boolean {
  return state.transaction(() => {
    const notice = activeNoticeAttempt(state, id, attempt);
    return !!notice && noticeBindingCurrent(state, notice.binding) &&
      !hasEndedAnswer(state, id) && !questionAnswerIsRecorded(state, id) &&
      (liveDestination === undefined || (readFailure(state, id)?.threadDeletedAt === null) === liveDestination) &&
      noticeWait(state, notice.binding.channelId) <= Date.now();
  });
}

export function settleUnrecordedAnswerNotice(state: DecisionStateStore, id: string, attempt: number,
  outcome: AnswerNoticeOutcome, skippedRetryAt?: number): boolean {
  return state.transaction(() => {
    const notice = activeNoticeAttempt(state, id, attempt);
    if (!notice) return false;
    if (outcome.kind === ANSWER_NOTICE_OUTCOMES.SKIPPED) {
      writeNotice(state, id, { ...notice, tries: notice.tries - 1, state: NOTICE_STATE.RETRYING, retryAt: skippedRetryAt });
      return false;
    }
    const exhausted = outcome.kind === ANSWER_NOTICE_OUTCOMES.NOT_SENT && notice.tries === NOTICE_TRIES;
    const next = outcome.kind === ANSWER_NOTICE_OUTCOMES.NOT_SENT
      ? { state: exhausted ? NOTICE_STATE.EXHAUSTED : NOTICE_STATE.RETRYING, retryAt: outcome.retryAt }
      : { state: outcome.kind };
    writeNotice(state, id, { ...notice, ...next });
    return exhausted;
  });
}

export function clearUnrecordedAnswerNotice(state: DecisionStateStore, id: string): void {
  state.db.prepare('DELETE FROM meta WHERE key=?').all(NOTICE_PREFIX + id);
}

export function clearSettledUnrecordedAnswerNotice(state: NoticeRetirementStore, id: string): void {
  try {
    if (state.db.prepare('SELECT 1 FROM meta WHERE key=?').all(NOTICE_PREFIX + id).length &&
        !state.listOwedFailureNoticeIds({ messageIds: [id], includeUnsettledParent: true }).length) clearUnrecordedAnswerNotice(state, id);
  } catch {
    // The retirement sweep retries a missed cleanup after the notice receipt commits.
  }
}

function clearStaleFailure(state: DecisionStateStore, key: string, failure: Failure | null,
  binding: DecisionBinding | null): void {
  if (!activeBindingMatches(binding, failure?.binding)) {
    state.db.prepare('DELETE FROM meta WHERE key=?').all(key);
  }
}

function endAnswerInTransaction(state: DecisionStateStore, click: DecisionClick, threadDeletedAt: string | null,
  now: number): DeletedAnswerRetirement | null {
  const { interactionId, channelId: threadId, binding } = click;
  const target = { interactionId, threadId, parentChannelId: binding.channelId, guildId: binding.guildId,
    ...(threadDeletedAt === null ? { threadDeletedAt } : {}) };
  const inserted = recordEndedAnswerInTransaction(state,
    target, now);
  state.db.prepare('DELETE FROM meta WHERE key=?').all(PREFIX + interactionId);
  clearUnrecordedAnswerNotice(state, interactionId);
  return inserted ? { interactionId, line: `${identifies({ ...target, threadDeletedAt })}: recovery ended because its binding was replaced or removed` } : null;
}

function endStaleClickInTransaction(state: DecisionStateStore, click: DecisionClick, now: number,
  threadDeletedAt = retiredAt(state, click.interactionId)): DeletedAnswerRetirement | null {
  if (activeBindingMatches(state.getBinding(click.binding.channelId), click.binding) ||
      questionAnswerIsRecorded(state, click.interactionId)) return null;
  return endAnswerInTransaction(state, click, threadDeletedAt, now);
}

export function endDeletedAnswerRecovery(state: DecisionStateStore, click: DecisionClick, now: number): DeletedAnswerRetirement | null {
  return state.transaction(() => endStaleClickInTransaction(state, click, now));
}

function retiredAt(state: DecisionStateStore, id: string): string | null {
  const [row] = state.db.prepare(`SELECT created_at FROM receipts WHERE kind=?
    AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.interactionId')=? END
    ORDER BY id DESC LIMIT 1`).all<{ created_at: string }>(DECISION_RECEIPT_KINDS.THREAD_RETIREMENT, id);
  return row?.created_at ?? null;
}

function readFailure(state: DecisionStateStore, id: string): Failure | null {
  const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(PREFIX + id);
  return failureFrom(row?.value);
}

export function markDecisionFailureThreadDeleted(state: DecisionStateStore, id: string): void {
  const failure = readFailure(state, id);
  if (failure?.threadDeletedAt !== null) return;
  state.db.prepare('UPDATE meta SET value=? WHERE key=?')
    .all(JSON.stringify({ ...failure, threadDeletedAt: retiredAt(state, id) }), PREFIX + id);
}

export function listOwedDecisionAnswerIds(state: DecisionStateStore): Set<string> {
  return new Set(state.db.prepare('SELECT substr(key, ?) AS id FROM meta WHERE key GLOB ?')
    .all<{ id: string }>(PREFIX.length + 1, PREFIX + '*').map(row => row.id));
}

function supersededFailure(id: string): string {
  return `(EXISTS (SELECT 1 FROM meta WHERE key=:failurePrefix || ${id}) AND ${recordedQuestionAnswerExists(id)})`;
}

const supersededQuery = { ...RECORDED_QUESTION_KINDS, failurePrefix: PREFIX };

export function decisionAnswerFailureWasSuperseded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`SELECT 1 WHERE ${supersededFailure(':interactionId')}`)
    .all({ ...supersededQuery, interactionId: id }).length > 0;
}

export function ongoingDecisionAnswerIds(state: DecisionStateStore, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  const rows = state.db.prepare(`SELECT ids.value AS id FROM json_each(:ids) ids WHERE NOT ${supersededFailure('ids.value')}`)
    .all<{ id: string }>({ ...supersededQuery, ids: JSON.stringify(ids) });
  return new Set(rows.map(row => row.id));
}

export function recordDeletedAnswerFailure(state: DecisionStateStore, answer: DecisionAnswerAttempt, error: unknown,
  now: number): DeletedAnswerFailureReport {
  const { click } = answer;
  const { interactionId, channelId: threadId } = click;
  const parentChannelId = click.binding.channelId;
  const key = PREFIX + interactionId;
  const lastError = decisionFailureText(error);
  return state.transaction(() => {
    if (questionAnswerIsRecorded(state, interactionId)) {
      return { owed: false, line: null };
    }
    const saved = readFailure(state, interactionId);
    const threadDeletedAt = answer.threadDeletedAt ?? saved?.threadDeletedAt ??
      (threadId !== parentChannelId ? retiredAt(state, interactionId) : null);
    const binding = state.getBinding(parentChannelId);
    if (!activeBindingMatches(binding, click.binding)) {
      const retirement = endAnswerInTransaction(state, click, threadDeletedAt, now);
      return { owed: false, line: null, bindingEnded: true, retirement };
    }
    const old = activeBindingMatches(binding, saved?.binding) ? saved : null;
    const hourly = old !== null && now - old.hourlyAt >= HOUR;
    const changed = old !== null && lastError !== old.lastError && (old.changedAt === null || now - old.changedAt >= HOUR);
    const log = !old || hourly || changed;
    const failure: Failure = {
      interactionId, threadId, parentChannelId, threadDeletedAt, binding: bindingIdentity(click.binding),
      firstFailedAt: old?.firstFailedAt ?? now,
      failedTries: Math.min((old?.failedTries ?? 0) + 1, Number.MAX_SAFE_INTEGER),
      lastError,
      hourlyAt: !old || hourly ? now : old.hourlyAt,
      changedAt: changed ? now : old?.changedAt ?? null
    };
    state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .all(key, JSON.stringify(failure));
    if (old) {
      const notice = readNotice(state, interactionId);
      if (notice && notice !== UNREADABLE_NOTICE && notice.state === NOTICE_STATE.RETRYING && (notice.retryAt ?? 0) > now) {
        // A later answer recovery can prompt a notice sooner. The shared rate limit still applies.
        writeNotice(state, interactionId, { ...notice, retryAt: now });
      }
    }
    const event = old ? `still failing after ${duration(failure, now)}` : 'answer not recorded';
    return { owed: true, line: log ? `${identifies(failure)}: ${event}: ${lastError}` : null,
      firstFailedAt: failure.firstFailedAt };
  });
}

export function clearRecordedDecisionFailure(state: DecisionStateStore, interactionId: string): string | null {
  try {
    const [row] = state.db.prepare('DELETE FROM meta WHERE key=? RETURNING value').all(PREFIX + interactionId);
    const failure = failureFrom(row?.value);
    return failure ? `${identifies(failure)}: answer recorded after ${duration(failure, Date.now())}` : null;
  } catch (error) {
    return `Decision click ${interactionId}: answer recorded but its failure record could not be removed: ${decisionFailureText(error)}`;
  }
}

const answerRecorded = recordedQuestionAnswerExists('substr(meta.key, :failureOffset)');
const failureQuery = { ...RECORDED_QUESTION_KINDS, failureOffset: PREFIX.length + 1, failures: PREFIX + '*' };

export function listDeletedAnswerFailures(state: DecisionStateStore, bindings: DecisionBinding[]) {
  const byChannel = new Map(bindings.map(binding => [binding.channelId, binding]));
  return state.db.prepare(`SELECT value FROM meta WHERE key GLOB :failures AND NOT ${answerRecorded} ORDER BY key`)
    .all(failureQuery).flatMap(row => {
      const failure = failureFrom(row.value);
      if (!failure || !activeBindingMatches(byChannel.get(failure.parentChannelId) ?? null, failure.binding)) return [];
      const { interactionId, threadId, parentChannelId, threadDeletedAt, firstFailedAt, failedTries, lastError } = failure;
      const notice = readNotice(state, interactionId);
      let noticeStatus = notice === UNREADABLE_NOTICE ? notice : notice?.state;
      if (noticeStatus === NOTICE_STATE.RESERVED) noticeStatus = NOTICE_STATE.UNKNOWN;
      return [{ interactionId, threadId, parentChannelId, threadDeletedAt,
        firstFailedAt: new Date(firstFailedAt).toISOString(), failedTries, lastError, ...(noticeStatus ? { noticeStatus } : {}) }];
    });
}

function retireUnrecordedAnswerNotices(state: NoticeRetirementStore, channelId?: string, onUnreadable?: () => void): void {
  const rows = state.db.prepare('SELECT key,value FROM meta WHERE key GLOB ?')
    .all<{ key: string; value: unknown }>(NOTICE_PREFIX + '*');
  const failure = state.db.prepare(`SELECT 1 FROM meta WHERE key=:key AND NOT ${recordedQuestionAnswerExists(':interactionId')}`);
  const candidates: string[] = [];
  let unreadable = false;
  for (const { key, value } of rows) {
    const id = key.slice(NOTICE_PREFIX.length);
    const notice = noticeFrom(value);
    if (notice === UNREADABLE_NOTICE) unreadable = true;
    else {
      if (channelId !== undefined && notice.binding.channelId !== channelId) continue;
      if (!activeBindingMatches(state.getBinding(notice.binding.channelId), notice.binding)) {
        clearUnrecordedAnswerNotice(state, id);
        continue;
      }
    }
    if (!failure.all({ ...RECORDED_QUESTION_KINDS, key: PREFIX + id, interactionId: id }).length) candidates.push(id);
  }
  if (unreadable) onUnreadable?.();
  if (!candidates.length) return;
  const owed = new Set(state.listOwedFailureNoticeIds({ messageIds: candidates, includeUnsettledParent: true }));
  for (const id of candidates) if (!owed.has(id)) clearUnrecordedAnswerNotice(state, id);
}

export function retireDeletedAnswerFailures(state: NoticeRetirementStore, channelId?: string,
  onUnreadableNotice?: () => void): DeletedAnswerRetirement[] {
  const hasFailures = state.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').all(PREFIX + '*').length > 0;
  const retired = hasFailures || channelId !== undefined ? state.transaction(() => {
    // A sibling's winner ends debt, but the failure row still distinguishes a retry from a click's first attempt.
    const ownAnswer = materializedAnswerExists('substr(meta.key, :failureOffset)', ':canonicalKind');
    const { failures: failurePattern, failureOffset, canonicalKind } = failureQuery;
    state.db.prepare(`DELETE FROM meta WHERE key GLOB :failures AND ${ownAnswer}`).all({ failures: failurePattern, failureOffset, canonicalKind });
    const parent = `CASE WHEN json_valid(value) THEN json_extract(value,'$.parentChannelId') END`;
    const channel = channelId === undefined ? '' : `AND ${parent}=:channelId`;
    const now = Date.now();
    const rows = state.db.prepare(`SELECT key, value, ${parent} AS parent FROM meta
      WHERE key GLOB :failures AND NOT ${answerRecorded} ${channel}`)
      .all<{ key: string; value: unknown; parent: unknown }>({ ...failureQuery, ...(channelId === undefined ? {} : { channelId }) });
    const retired: DeletedAnswerRetirement[] = [];
    const failures = new Map(rows.map(row => [row.key, row]));
    if (state.db.prepare('SELECT 1 FROM receipts WHERE kind=? LIMIT 1')
      .all(DECISION_RECEIPT_KINDS.THREAD_RETIREMENT).length) {
      for (const { click, threadDeletedAt } of state.listDecisionRecoveryClicks().retired) {
        const key = PREFIX + click.interactionId;
        if (channelId === undefined ? !failures.has(key) : click.binding.channelId !== channelId) continue;
        const retirement = endStaleClickInTransaction(state, click, now, threadDeletedAt);
        if (retirement) {
          retired.push(retirement);
          failures.delete(key);
        }
      }
    }
    for (const { key, value, parent } of failures.values()) {
      const binding = typeof parent === 'string' ? state.getBinding(parent) : null;
      const failure = failureFrom(value);
      if (failure?.threadDeletedAt === null && !activeBindingMatches(binding, failure.binding)) {
        const click = state.getDecisionClick(failure.interactionId);
        const retirement = click && endStaleClickInTransaction(state, click, now, null);
        if (retirement) {
          retired.push(retirement);
          continue;
        }
      }
      clearStaleFailure(state, key, failure, binding);
    }
    return retired;
  }) : [];
  retireUnrecordedAnswerNotices(state, channelId, onUnreadableNotice);
  return retired;
}
