import { parseJson, validText } from '../interaction/origin';
import { ANSWER_NOTICE_OUTCOMES, type AnswerNoticeOutcome } from './answer-notice-outcome';
import type { DecisionStateStore } from './types';

const PREFIX = 'ended-decision-answer:';
const REASON = 'binding replaced or removed';
const MAX_TRIES = 5;
const NOTICE = {
  PENDING: 'pending',
  RESERVED: 'reserved',
  RETRYING: 'retrying',
  POSTED: ANSWER_NOTICE_OUTCOMES.POSTED,
  UNKNOWN: ANSWER_NOTICE_OUTCOMES.UNKNOWN,
  EXHAUSTED: 'exhausted'
} as const;

interface EndingTarget {
  interactionId: string;
  threadId: string;
  parentChannelId: string;
  guildId: string;
}

interface Ending extends EndingTarget {
  endedAt: number;
  notice: typeof NOTICE[keyof typeof NOTICE];
  tries: number;
  attempt?: number;
  retryAt?: number;
}

function readEnding(interactionId: string, value: unknown): Ending | null {
  const row = parseJson(value) as Partial<Ending>;
  if (!validText(interactionId) || !validText(row.threadId) || !validText(row.parentChannelId) ||
      !validText(row.guildId) || typeof row.endedAt !== 'number' || Math.abs(row.endedAt) > 8.64e15 ||
      !Number.isFinite(row.endedAt) || !row.notice || !Object.values(NOTICE).includes(row.notice) ||
      typeof row.tries !== 'number' || !Number.isInteger(row.tries) || row.tries < 0 || row.tries > MAX_TRIES ||
      (row.attempt !== undefined && !Number.isSafeInteger(row.attempt)) ||
      (row.retryAt !== undefined && !Number.isFinite(row.retryAt))) return null;
  return { ...row, interactionId } as Ending;
}

function getEnding(state: DecisionStateStore, id: string): Ending | null {
  const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(PREFIX + id);
  return readEnding(id, row?.value);
}

function endings(state: DecisionStateStore): Ending[] {
  return state.db.prepare('SELECT key,value FROM meta WHERE key GLOB ? ORDER BY key')
    .all<{ key: string; value: unknown }>(PREFIX + '*').flatMap(({ key, value }) => {
      const row = readEnding(key.slice(PREFIX.length), value);
      return row ? [row] : [];
    });
}

export function endedAnswerIds(state: DecisionStateStore): Set<string> {
  return new Set(state.db.prepare('SELECT substr(key, ?) AS id FROM meta WHERE key GLOB ?')
    .all<{ id: string }>(PREFIX.length + 1, PREFIX + '*').map(row => row.id));
}

export function recordEndedAnswerInTransaction(state: DecisionStateStore, target: EndingTarget, now: number): boolean {
  const row: Ending = { ...target, endedAt: now, notice: NOTICE.PENDING, tries: 0 };
  return state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING RETURNING key')
    .all(PREFIX + target.interactionId, JSON.stringify(row)).length === 1;
}

export function listEndedAnswers(state: DecisionStateStore) {
  return endings(state).map(({ interactionId, threadId, parentChannelId, endedAt, notice, tries }) => ({
    interactionId, threadId, parentChannelId, endedAt: new Date(endedAt).toISOString(), reason: REASON,
    noticeStatus: notice === NOTICE.RESERVED ? NOTICE.UNKNOWN : notice, noticeTries: tries
  }));
}

function canAttempt(row: Ending, now: number, retry: boolean): boolean {
  return (row.notice === NOTICE.PENDING || (retry && row.notice === NOTICE.RETRYING)) &&
    row.tries < MAX_TRIES && now >= (row.retryAt ?? 0);
}

export function listEndedAnswerNoticeTargets(state: DecisionStateStore, now: number, retry: boolean): EndingTarget[] {
  return endings(state).filter(row => canAttempt(row, now, retry)).map(
    ({ interactionId, threadId, parentChannelId, guildId }) => ({ interactionId, threadId, parentChannelId, guildId })
  );
}

function update(state: DecisionStateStore, row: Ending): void {
  state.db.prepare('UPDATE meta SET value=? WHERE key=?').all(JSON.stringify(row), PREFIX + row.interactionId);
}

export function reserveEndedAnswerNotice(state: DecisionStateStore, id: string, now: number, retry: boolean): number | null {
  return state.transaction(() => {
    const row = getEnding(state, id);
    if (!row || !canAttempt(row, now, retry)) return null;
    const attempt = Math.max(now, (row.attempt ?? 0) + 1);
    update(state, { ...row, notice: NOTICE.RESERVED, tries: row.tries + 1, attempt });
    return attempt;
  });
}

export function authorizeEndedAnswerNotice(state: DecisionStateStore, id: string, attempt: number): boolean {
  const row = getEnding(state, id);
  return row?.notice === NOTICE.RESERVED && row.attempt === attempt;
}

export function settleEndedAnswerNotice(state: DecisionStateStore, id: string, attempt: number, outcome: AnswerNoticeOutcome): boolean {
  return state.transaction(() => {
    const row = getEnding(state, id);
    if (!row || row.notice !== NOTICE.RESERVED || row.attempt !== attempt) return false;
    if (outcome.kind === ANSWER_NOTICE_OUTCOMES.SKIPPED) {
      const tries = row.tries - 1;
      update(state, { ...row, tries, notice: tries === 0 ? NOTICE.PENDING : NOTICE.RETRYING });
      return false;
    }
    const exhausted = outcome.kind === ANSWER_NOTICE_OUTCOMES.NOT_SENT && row.tries === MAX_TRIES;
    const notice = outcome.kind === ANSWER_NOTICE_OUTCOMES.NOT_SENT
      ? { notice: exhausted ? NOTICE.EXHAUSTED : NOTICE.RETRYING, retryAt: outcome.retryAt }
      : { notice: outcome.kind };
    update(state, { ...row, ...notice });
    return exhausted;
  });
}
