import { escapeCodePoint, isHiddenCodePoint } from '../../hidden-characters';
import { caughtText } from '../../discord/recovery-fetch';
import { activeBindingMatches, bindingIdentity, type BindingIdentity } from '../interaction/origin';
import { DECISION_RECEIPT_KINDS, type DecisionBinding, type DecisionStateStore, type RetiredDecisionAnswer } from './types';

const PREFIX = 'deleted-decision-answer-failure:';
const HOUR = 3_600_000;
const ERROR_LIMIT = 1000;

interface Failure {
  interactionId: string;
  threadId: string;
  parentChannelId: string;
  binding?: BindingIdentity;
  threadDeletedAt: string;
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
}

const unbindRetirements = new WeakMap<object, Set<string>>();

export function takeUnbindRetirements(state: object): Set<string> | undefined {
  const retired = unbindRetirements.get(state);
  unbindRetirements.delete(state);
  return retired;
}

function failureFrom(value: unknown): Failure | null {
  if (typeof value !== 'string') return null;
  try {
    const row = JSON.parse(value);
    if (typeof row?.interactionId !== 'string' || typeof row.threadId !== 'string' ||
      typeof row.parentChannelId !== 'string' || typeof row.threadDeletedAt !== 'string' ||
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

function identifies(failure: Pick<Failure, 'interactionId' | 'threadId'>): string {
  return `Decision click ${failure.interactionId} in deleted thread ${failure.threadId}`;
}

export function deletedAnswerRetirement(interactionId: string, threadId: string): DeletedAnswerRetirement {
  return { interactionId, line: `${identifies({ interactionId, threadId })}: recovery ended because its binding was replaced or removed` };
}

function duration(failure: Failure, now: number): string {
  const seconds = Math.max(0, Math.floor((now - failure.firstFailedAt) / 1000));
  return `${seconds} seconds, ${failure.failedTries} failed ${failure.failedTries === 1 ? 'try' : 'tries'}`;
}

const answered = (id: string) => `EXISTS (SELECT 1 FROM receipts WHERE kind=? AND CASE WHEN json_valid(detail)
  THEN json_extract(detail,'$.materialized')=1 AND json_extract(detail,'$.interactionId')=${id} END)`;

function retireIfBindingChanged(state: DecisionStateStore, key: string, failure: Failure | null,
  binding: DecisionBinding | null): { retirement: DeletedAnswerRetirement | null } | null {
  if (activeBindingMatches(binding, failure?.binding)) return null;
  const removed = state.db.prepare('DELETE FROM meta WHERE key=? RETURNING 1').all(key).length > 0;
  if (!removed) return null;
  return { retirement: failure?.binding ? deletedAnswerRetirement(failure.interactionId, failure.threadId) : null };
}

export function recordDeletedAnswerFailure(state: DecisionStateStore, answer: RetiredDecisionAnswer, error: unknown,
  now: number): DeletedAnswerFailureReport {
  const { click, threadDeletedAt } = answer;
  const { interactionId, channelId: threadId } = click;
  const parentChannelId = click.binding.channelId;
  const key = PREFIX + interactionId;
  const lastError = decisionFailureText(error);
  return state.transaction(() => {
    if (state.db.prepare(`SELECT 1 WHERE ${answered('?')}`).all(DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, interactionId).length) {
      return { owed: false, line: null };
    }
    const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all(key);
    const saved = failureFrom(row?.value);
    const binding = state.getBinding(parentChannelId);
    const removal = row ? retireIfBindingChanged(state, key, saved, binding) : null;
    const retirement = removal?.retirement ?? null;
    if (!activeBindingMatches(binding, click.binding)) {
      return { owed: false, line: null, bindingEnded: true, retirement };
    }
    const old = removal ? null : saved;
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
    const event = old ? `still failing after ${duration(failure, now)}` : 'answer not recorded';
    return { owed: true, line: log ? `${identifies(failure)}: ${event}: ${lastError}` : null, retirement };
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

const answerRecorded = answered('substr(meta.key, ?)');

export function listDeletedAnswerFailures(state: DecisionStateStore, bindings: DecisionBinding[]) {
  const byChannel = new Map(bindings.map(binding => [binding.channelId, binding]));
  return state.db.prepare(`SELECT value FROM meta WHERE key GLOB ? AND NOT ${answerRecorded} ORDER BY key`)
    .all(PREFIX + '*', DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, PREFIX.length + 1).flatMap(row => {
      const failure = failureFrom(row.value);
      if (!failure || !activeBindingMatches(byChannel.get(failure.parentChannelId) ?? null, failure.binding)) return [];
      const { interactionId, threadId, parentChannelId, threadDeletedAt, firstFailedAt, failedTries, lastError } = failure;
      return [{ interactionId, threadId, parentChannelId, threadDeletedAt,
        firstFailedAt: new Date(firstFailedAt).toISOString(), failedTries, lastError }];
    });
}

export function retireDeletedAnswerFailures(state: DecisionStateStore, channelId?: string): DeletedAnswerRetirement[] {
  if (!state.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').all(PREFIX + '*').length) return [];
  const retired = state.transaction(() => {
    state.db.prepare(`DELETE FROM meta WHERE key GLOB ? AND ${answerRecorded}`)
      .all(PREFIX + '*', DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, PREFIX.length + 1);
    const parent = `CASE WHEN json_valid(value) THEN json_extract(value,'$.parentChannelId') END`;
    const channel = channelId === undefined ? '' : `AND ${parent}=?`;
    return state.db.prepare(`SELECT key, value, ${parent} AS parent FROM meta WHERE key GLOB ? ${channel}`)
      .all<{ key: string; value: unknown; parent: unknown }>(PREFIX + '*', ...(channelId === undefined ? [] : [channelId])).flatMap(row => {
        const binding = typeof row.parent === 'string' ? state.getBinding(row.parent) : null;
        const retirement = retireIfBindingChanged(state, row.key, failureFrom(row.value), binding)?.retirement;
        return retirement ? [retirement] : [];
      });
  });
  if (channelId !== undefined && retired.length) {
    const logged = unbindRetirements.get(state) ?? new Set<string>();
    for (const { interactionId } of retired) logged.add(interactionId);
    unbindRetirements.set(state, logged);
  }
  return retired;
}
