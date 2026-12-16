import { parseJson, validText } from '../interaction/origin';
import { ANSWER_NOTICE_OUTCOMES, type AnswerNoticeOutcome } from './answer-notice-outcome';
import { questionAnswerIsRecorded } from './journal-reads';
import type { DecisionStateStore } from './types';

const { noticeWait } = require('../../../src/state/notice-retries') as {
  noticeWait(state: DecisionStateStore, destination: string): number;
};

export const ENDING_ANSWER_NOTICE_PREFIX = 'ended-decision-answer:';
const PREFIX = ENDING_ANSWER_NOTICE_PREFIX;
const REASON = 'binding replaced or removed';
export const DECISION_ANSWER_EXPIRY_REASON = 'click reached 24 hours without a recorded answer';
export const ENDING_ANSWER_NOTICE_TRIES = 5;
const MAX_TRIES = ENDING_ANSWER_NOTICE_TRIES;
export const ENDING_ANSWER_NOTICE_STATE = {
  PENDING: 'pending',
  RESERVED: 'reserved',
  RETRYING: 'retrying',
  POSTED: ANSWER_NOTICE_OUTCOMES.POSTED,
  UNKNOWN: ANSWER_NOTICE_OUTCOMES.UNKNOWN,
  SUPPRESSED: 'suppressed',
  EXHAUSTED: 'exhausted'
} as const;
const NOTICE = ENDING_ANSWER_NOTICE_STATE;

interface EndingTarget {
  interactionId: string;
  threadId: string;
  parentChannelId: string;
  guildId: string;
  threadDeletedAt?: null;
  reason?: typeof DECISION_ANSWER_EXPIRY_REASON;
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

export function isReadableEndingAnswerNotice(id: string, value: unknown): boolean {
  return readEnding(id, value) !== null;
}

function getEnding(state: DecisionStateStore, id: string): Ending | null {
  const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(PREFIX + id);
  return readEnding(id, row?.value);
}

export function hasEndedAnswer(state: DecisionStateStore, id: string): boolean {
  return getEnding(state, id) !== null;
}

function endings(state: DecisionStateStore): Ending[] {
  return state.db.prepare('SELECT key,value FROM meta WHERE key GLOB ? ORDER BY key')
    .all<{ key: string; value: unknown }>(PREFIX + '*').flatMap(({ key, value }) => {
      const row = readEnding(key.slice(PREFIX.length), value);
      return row ? [row] : [];
    });
}

export function endedAnswerIds(state: DecisionStateStore, ids: Set<string>): Set<string> {
  return new Set(state.db.prepare(`SELECT ids.value AS id FROM json_each(?) ids
    WHERE EXISTS (SELECT 1 FROM meta WHERE key=? || ids.value)`)
    .all<{ id: string }>(JSON.stringify([...ids]), PREFIX).map(row => row.id));
}

export function recordEndedAnswerInTransaction(state: DecisionStateStore, target: EndingTarget, now: number, notify = true): boolean {
  const row: Ending = { ...target, endedAt: now, notice: notify ? NOTICE.PENDING : NOTICE.SUPPRESSED, tries: 0 };
  return state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING RETURNING key')
    .all(PREFIX + target.interactionId, JSON.stringify(row)).length === 1;
}

export function listEndedAnswers(state: DecisionStateStore, limit?: number) {
  const rows = endings(state).sort((left, right) => left.endedAt - right.endedAt);
  const visible = limit === undefined ? rows : rows.slice(Math.max(0, rows.length - limit));
  return visible.map(({ interactionId, threadId, parentChannelId, endedAt, notice, tries, reason }) => ({
    interactionId, threadId, parentChannelId, endedAt: new Date(endedAt).toISOString(),
    reason: reason === DECISION_ANSWER_EXPIRY_REASON ? reason : REASON,
    noticeStatus: notice === NOTICE.RESERVED ? NOTICE.UNKNOWN : notice, noticeTries: tries
  }));
}

function noticeOwed(row: Ending, retry: boolean): boolean {
  return (row.notice === NOTICE.PENDING || (retry && row.notice === NOTICE.RETRYING)) && row.tries < MAX_TRIES;
}

function update(state: DecisionStateStore, row: Ending): void {
  state.db.prepare('UPDATE meta SET value=? WHERE key=?').all(JSON.stringify(row), PREFIX + row.interactionId);
}

function getDueEnding(state: DecisionStateStore, id: string, now: number, retry: boolean): Ending | null {
  const row = getEnding(state, id);
  return row && noticeOwed(row, retry) && now >= (row.retryAt ?? 0) && !questionAnswerIsRecorded(state, id) ? row : null;
}

export function reserveEndedAnswerNotice(state: DecisionStateStore, id: string, now: number, retry: boolean): number | null {
  return state.transaction(() => {
    const row = getDueEnding(state, id, now, retry);
    if (!row || noticeWait(state, row.parentChannelId) > now) return null;
    const attempt = Math.max(now, (row.attempt ?? 0) + 1);
    update(state, { ...row, notice: NOTICE.RESERVED, tries: row.tries + 1, attempt });
    return attempt;
  });
}

function recordEndingFailure(state: DecisionStateStore, row: Ending, retryAt?: number): boolean {
  const exhausted = row.tries === MAX_TRIES;
  update(state, { ...row, notice: exhausted ? NOTICE.EXHAUSTED : NOTICE.RETRYING, retryAt });
  return exhausted;
}

export function recordEndedAnswerLookupFailure(state: DecisionStateStore, id: string, now: number,
  retry: boolean, retryAt?: number): boolean | null {
  return state.transaction(() => {
    const row = getDueEnding(state, id, now, retry);
    return row ? recordEndingFailure(state, { ...row, tries: row.tries + 1 }, retryAt) : null;
  });
}

export function deferUnclaimedEndedAnswerNotice(state: DecisionStateStore, id: string, now: number, retryAt: number): void {
  state.transaction(() => {
    const row = getDueEnding(state, id, now, true);
    if (row) update(state, { ...row, retryAt });
  });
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
    if (outcome.kind === ANSWER_NOTICE_OUTCOMES.NOT_SENT) return recordEndingFailure(state, row, outcome.retryAt);
    update(state, { ...row, notice: outcome.kind });
    return false;
  });
}
