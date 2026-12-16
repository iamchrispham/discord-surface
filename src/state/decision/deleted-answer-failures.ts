import { discordSnowflakeTimestamp } from '../../discord-snowflake';
import { escapeCodePoint, isHiddenCodePoint } from '../../hidden-characters';
import { caughtText } from '../../discord/recovery-fetch';
import { activeBindingMatches, bindingIdentity, parseJson, validText, type BindingIdentity } from '../interaction/origin';
import { ANSWER_NOTICE_OUTCOMES, type AnswerNoticeOutcome } from './answer-notice-outcome';
import { DECISION_ANSWER_EXPIRY_REASON, endedAnswerIds, hasEndedAnswer, recordEndedAnswerInTransaction } from './ended-answer-notice';
import { questionAnswerIsRecorded, recordedAnswerIds, recordedQuestionAnswers } from './journal-reads';
import { owesDeletedAnswer, snapshot } from './reducer';
import { DECISION_RECEIPT_KINDS, type DecisionAnswerAttempt, type DecisionBinding, type DecisionClick, type DecisionStateStore } from './types';

const { noticeWait } = require('../../../src/state/notice-retries') as {
  noticeWait(state: DecisionStateStore, destination: string): number;
};

export const DELETED_ANSWER_FAILURE_PREFIX = 'deleted-decision-answer-failure:';
const PREFIX = DELETED_ANSWER_FAILURE_PREFIX;
const HOUR = 3_600_000;
// The retry window matches how long a question is open by default.
const DECISION_ANSWER_WINDOW_MS = 24 * HOUR;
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

export function decisionAnswerWindowEnded(id: string, at: number): boolean {
  if (!Number.isFinite(at)) return false;
  const clickedAt = discordSnowflakeTimestamp(id);
  return clickedAt !== null && at - clickedAt >= DECISION_ANSWER_WINDOW_MS;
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
    if (!failure || !Number.isFinite(now) || decisionAnswerWindowEnded(id, now) ||
        now - failure.firstFailedAt < UNRECORDED_ANSWER_NOTICE_DELAY_MS ||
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
    const now = Date.now();
    return !!notice && noticeBindingCurrent(state, notice.binding) &&
      !decisionAnswerWindowEnded(id, now) && !hasEndedAnswer(state, id) && !questionAnswerIsRecorded(state, id) &&
      (liveDestination === undefined || (readFailure(state, id)?.threadDeletedAt === null) === liveDestination) &&
      noticeWait(state, notice.binding.channelId) <= now;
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

function endAnswerInTransaction(state: DecisionStateStore, click: Pick<DecisionClick, 'interactionId' | 'channelId' | 'binding'>,
  threadDeletedAt: string | null, now: number, saved?: Failure | null): DeletedAnswerRetirement | null {
  const { interactionId, channelId: threadId, binding } = click;
  const target = { interactionId, threadId, parentChannelId: binding.channelId, guildId: binding.guildId,
    ...(threadDeletedAt === null ? { threadDeletedAt } : {}) };
  const expired = decisionAnswerWindowEnded(interactionId, now);
  const failure = expired && (saved === undefined ? readFailure(state, interactionId) : saved);
  const reason = expired ? DECISION_ANSWER_EXPIRY_REASON : undefined;
  const notify = !expired || Boolean(failure && !decisionAnswerWindowEnded(interactionId, failure.firstFailedAt));
  const inserted = recordEndedAnswerInTransaction(state, { ...target, ...(reason ? { reason } : {}) }, now, notify);
  state.db.prepare('DELETE FROM meta WHERE key=?').all(PREFIX + interactionId);
  clearUnrecordedAnswerNotice(state, interactionId);
  return inserted ? { interactionId, line: `${identifies({ ...target, threadDeletedAt })}: recovery ended because ${reason ?? 'its binding was replaced or removed'}` } : null;
}

export function endExpiredDecisionAnswer(state: DecisionStateStore, click: DecisionClick, now: number): DeletedAnswerRetirement | null {
  const id = click.interactionId;
  return state.transaction(() => {
    if (!decisionAnswerWindowEnded(id, now) || hasEndedAnswer(state, id) || questionAnswerIsRecorded(state, id)) return null;
    const failure = readFailure(state, id);
    const threadDeletedAt = failure?.threadDeletedAt ?? (click.channelId === click.binding.channelId ? null : retiredAt(state, id));
    return endAnswerInTransaction(state, click, threadDeletedAt, now, failure);
  });
}

export function endDeletedAnswerRecovery(state: DecisionStateStore, click: DecisionClick, now: number): DeletedAnswerRetirement | null {
  return state.transaction(() => {
    if (activeBindingMatches(state.getBinding(click.binding.channelId), click.binding) ||
        questionAnswerIsRecorded(state, click.interactionId)) return null;
    return endAnswerInTransaction(state, click, retiredAt(state, click.interactionId), now);
  });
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

export function listOwedDecisionAnswerIds(state: DecisionStateStore, ids: string[]): Set<string> {
  return new Set(state.db.prepare(`SELECT ids.value AS id FROM json_each(?) ids
    WHERE EXISTS (SELECT 1 FROM meta WHERE key=? || ids.value)`)
    .all<{ id: string }>(JSON.stringify(ids), PREFIX).map(row => row.id));
}

export function decisionAnswerFailureWasSuperseded(state: DecisionStateStore, id: string): boolean {
  const candidates = 'SELECT :id AS id FROM meta WHERE key=:key';
  return state.db.prepare(`WITH ${recordedQuestionAnswers(candidates)} ${recordedAnswerIds}`)
    .all({ id, key: PREFIX + id }).length > 0;
}

export function ongoingDecisionAnswerIds(state: DecisionStateStore, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  const candidates = 'SELECT id FROM requested WHERE EXISTS (SELECT 1 FROM meta WHERE key=:failurePrefix || id)';
  const rows = state.db.prepare(`WITH requested AS MATERIALIZED (SELECT DISTINCT value AS id FROM json_each(:ids)),
    ${recordedQuestionAnswers(candidates)} SELECT id FROM requested WHERE id NOT IN (${recordedAnswerIds})`)
    .all<{ id: string }>({ failurePrefix: PREFIX, ids: JSON.stringify(ids) });
  return new Set(rows.map(row => row.id));
}

export function recordDeletedAnswerFailure(state: DecisionStateStore, answer: DecisionAnswerAttempt, error: unknown,
  now: number): DeletedAnswerFailureReport {
  const { click } = answer;
  const { interactionId, channelId: threadId } = click;
  const parentChannelId = click.binding.channelId;
  const key = PREFIX + interactionId;
  const lastError = decisionFailureText(error);
  const expired = decisionAnswerWindowEnded(interactionId, now);
  return state.transaction(() => {
    if (hasEndedAnswer(state, interactionId) || questionAnswerIsRecorded(state, interactionId)) {
      return { owed: false, line: null };
    }
    const saved = readFailure(state, interactionId);
    const threadDeletedAt = answer.threadDeletedAt ?? saved?.threadDeletedAt ??
      (threadId !== parentChannelId ? retiredAt(state, interactionId) : null);
    const binding = state.getBinding(parentChannelId);
    if (!activeBindingMatches(binding, click.binding)) {
      const retirement = endAnswerInTransaction(state, click, threadDeletedAt, now, saved);
      return { owed: false, line: null, bindingEnded: true, retirement };
    }
    const old = activeBindingMatches(binding, saved?.binding) ? saved : null;
    if (expired) {
      const retirement = endAnswerInTransaction(state, click, threadDeletedAt, now, saved);
      return { owed: false, line: null, retirement };
    }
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

const failureQuery = { failureOffset: PREFIX.length + 1, failures: PREFIX + '*' };

export function listDeletedAnswerFailures(state: DecisionStateStore, bindings: DecisionBinding[]) {
  const byChannel = new Map(bindings.map(binding => [binding.channelId, binding]));
  return state.db.prepare(`WITH failures AS MATERIALIZED (
      SELECT substr(key, :failureOffset) AS id, value FROM meta WHERE key GLOB :failures
    ), ${recordedQuestionAnswers('SELECT id FROM failures')}
    SELECT value FROM failures WHERE id NOT IN (${recordedAnswerIds}) ORDER BY id`)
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
  const rows = state.db.prepare(`WITH notices AS MATERIALIZED (
      SELECT substr(key, :noticeOffset) AS id, value,
        EXISTS (SELECT 1 FROM meta f WHERE f.key=:failurePrefix || substr(n.key, :noticeOffset)) AS hasFailure
      FROM meta n WHERE key GLOB :notices
    ), ${recordedQuestionAnswers('SELECT id FROM notices WHERE hasFailure')}
    SELECT id, value, hasFailure AND id NOT IN (${recordedAnswerIds}) AS owed FROM notices`)
    .all<{ id: string; value: unknown; owed: number }>({
      noticeOffset: NOTICE_PREFIX.length + 1, failurePrefix: PREFIX, notices: NOTICE_PREFIX + '*'
    });
  const candidates: string[] = [];
  let unreadable = false;
  for (const { id, value, owed } of rows) {
    const notice = noticeFrom(value);
    if (notice === UNREADABLE_NOTICE) unreadable = true;
    else {
      if (channelId !== undefined && notice.binding.channelId !== channelId) continue;
      if (!activeBindingMatches(state.getBinding(notice.binding.channelId), notice.binding)) {
        clearUnrecordedAnswerNotice(state, id);
        continue;
      }
    }
    if (!owed) candidates.push(id);
  }
  if (unreadable) onUnreadable?.();
  if (!candidates.length) return;
  const owed = new Set(state.listOwedFailureNoticeIds({ messageIds: candidates, includeUnsettledParent: true }));
  for (const id of candidates) if (!owed.has(id)) clearUnrecordedAnswerNotice(state, id);
}

export function retireDeletedAnswerFailures(state: NoticeRetirementStore, channelId?: string,
  onUnreadableNotice?: () => void, inFlight?: (id: string) => boolean): DeletedAnswerRetirement[] {
  const hasFailures = state.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').all(PREFIX + '*').length > 0;
  const retired = hasFailures || channelId !== undefined ? state.transaction(() => {
    const parent = `CASE WHEN json_valid(value) THEN json_extract(value,'$.parentChannelId') END`;
    const now = Date.now();
    const rows = state.db.prepare(`SELECT key, value, ${parent} AS parent FROM meta
      WHERE key GLOB ?`).all<{ key: string; value: unknown; parent: unknown }>(PREFIX + '*');
    const hasRetired = state.db.prepare('SELECT 1 FROM receipts WHERE kind=? LIMIT 1')
      .all(DECISION_RECEIPT_KINDS.THREAD_RETIREMENT).length > 0;
    const failureIds = new Set(rows.map(row => row.key.slice(PREFIX.length)));
    const retiredClicks = hasRetired ? [...snapshot(state).retired].filter(([click]) =>
      owesDeletedAnswer(click) && (channelId === undefined ? failureIds.has(click.interactionId) :
        channelId === click.binding.channelId)) : [];
    const retiredIds = new Set(retiredClicks.map(([click]) => click.interactionId));
    const ended = retiredIds.size ? endedAnswerIds(state, retiredIds) : new Set<string>();
    const ids = new Set(failureIds);
    for (const { value } of rows) {
      const failure = failureFrom(value);
      if (failure) ids.add(failure.interactionId);
    }
    for (const id of retiredIds) if (!ended.has(id)) ids.add(id);
    const answers = ids.size ? state.db.prepare(`WITH ${recordedQuestionAnswers('SELECT value AS id FROM json_each(?)')}
      SELECT id, own FROM recorded_answers WHERE own OR sibling`)
      .all<{ id: string; own: number }>(JSON.stringify([...ids])) : [];
    // A sibling's winner ends debt, but the failure row still distinguishes a retry from a click's first attempt.
    const ownKeys = answers.filter(answer => answer.own && failureIds.has(answer.id))
      .map(answer => PREFIX + answer.id);
    if (ownKeys.length) {
      state.db.prepare('DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))').all(JSON.stringify(ownKeys));
    }
    const answered = new Set(answers.map(answer => answer.id));
    const retired: DeletedAnswerRetirement[] = [];
    const failures = new Map(rows.filter(row => !answered.has(row.key.slice(PREFIX.length)) &&
      (channelId === undefined || row.parent === channelId)).map(row => [row.key, row]));
    for (const [click, threadDeletedAt] of retiredClicks) {
      const { interactionId, binding } = click;
      if (ended.has(interactionId) || answered.has(interactionId) ||
          activeBindingMatches(state.getBinding(binding.channelId), binding)) continue;
      const retirement = endAnswerInTransaction(state, click, threadDeletedAt, now);
      if (retirement) {
        retired.push(retirement);
        failures.delete(PREFIX + interactionId);
      }
    }
    for (const { key, value, parent } of failures.values()) {
      const binding = typeof parent === 'string' ? state.getBinding(parent) : null;
      const failure = failureFrom(value);
      const id = key.slice(PREFIX.length);
      // Clicks with a readable journal must go through the Gateway's final store read.
      if (failure?.interactionId === id && binding && activeBindingMatches(binding, failure.binding) &&
          decisionAnswerWindowEnded(id, now) && !inFlight?.(id) && !state.getDecisionClick(id)) {
        const retirement = endAnswerInTransaction(state, { interactionId: id, channelId: failure.threadId, binding },
          failure.threadDeletedAt, now, failure);
        if (retirement) retired.push(retirement);
        continue;
      }
      if (failure?.threadDeletedAt === null && !activeBindingMatches(binding, failure.binding)) {
        const click = state.getDecisionClick(failure.interactionId);
        const retirement = click && !answered.has(click.interactionId) &&
          !activeBindingMatches(state.getBinding(click.binding.channelId), click.binding) &&
          endAnswerInTransaction(state, click, null, now);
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
