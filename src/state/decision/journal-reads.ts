import { DECISION_RECEIPT_KINDS, type DecisionCanonicalResult, type DecisionStateStore, type JournalRow } from './types';

export type DecisionJournalScope = { interactionId: string } | { presentationId: string } |
  { threadId: string; parentChannelId: string } | { occurrence: DecisionCanonicalResult };

const kinds = Object.values(DECISION_RECEIPT_KINDS);
const placeholders = kinds.map(() => '?').join(', ');

function field(name: string): string {
  return fieldOf('', name);
}

function fieldOf(alias: string, name: string): string {
  const detail = alias ? `${alias}.detail` : 'detail';
  return `CASE WHEN json_valid(${detail}) THEN json_extract(${detail}, '$.${name}') END`;
}

export function materializedAnswerExists(id: string, kind = '?'): string {
  return `EXISTS (SELECT 1 FROM receipts WHERE kind=${kind} AND CASE WHEN json_valid(detail)
    THEN json_extract(detail,'$.materialized')=1 AND json_extract(detail,'$.interactionId')=${id} END)`;
}

export function answerIsRecorded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`SELECT 1 WHERE ${materializedAnswerExists('?')}`)
    .all(DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, id).length > 0;
}

export const RECORDED_QUESTION_KINDS = {
  canonicalKind: DECISION_RECEIPT_KINDS.CANONICAL_IMPORT,
  clickKind: DECISION_RECEIPT_KINDS.CLICK,
  presentationKind: DECISION_RECEIPT_KINDS.PRESENTATION
};

export function recordedQuestionAnswerExists(id: string): string {
  return `(${materializedAnswerExists(id, ':canonicalKind')} OR EXISTS (
    SELECT 1 FROM receipts click
    JOIN receipts question ON question.kind=:presentationKind
      AND ${fieldOf('question', 'presentationId')}=${fieldOf('click', 'presentationId')}
    JOIN receipts answer ON answer.kind=:canonicalKind AND ${fieldOf('answer', 'materialized')}=1
      AND ${fieldOf('answer', 'qid')}=${fieldOf('question', 'qid')}
      AND ${fieldOf('answer', 'questionGeneration')}=${fieldOf('question', 'questionGeneration')}
      AND ${fieldOf('answer', 'target')}=${fieldOf('question', 'target')}
    WHERE click.kind=:clickKind AND ${fieldOf('click', 'interactionId')}=${id}
  ))`;
}

export function questionAnswerIsRecorded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`SELECT 1 WHERE ${recordedQuestionAnswerExists(':interactionId')}`)
    .all({ ...RECORDED_QUESTION_KINDS, interactionId: id }).length > 0;
}

export function unansweredQuestionClickIds(state: DecisionStateStore, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  const rows = state.db.prepare(`SELECT ids.value AS id FROM json_each(:ids) ids
    WHERE NOT ${recordedQuestionAnswerExists('ids.value')}`)
    .all<{ id: string }>({ ...RECORDED_QUESTION_KINDS, ids: JSON.stringify(ids) });
  return new Set(rows.map(row => row.id));
}

function selectClicks(scope: Exclude<DecisionJournalScope, { presentationId: string }>): [string, string[]] {
  const { CLICK, CANONICAL_IMPORT, NATIVE_RETURN } = DECISION_RECEIPT_KINDS;
  if ('interactionId' in scope) return [`SELECT ?`, [scope.interactionId]];
  if ('threadId' in scope) return [
    `SELECT ${field('interactionId')} FROM receipts WHERE kind=? AND ${field('channelId')}=? AND ${field('binding.channelId')}=?`,
    [CLICK, scope.threadId, scope.parentChannelId]
  ];
  const { qid, questionGeneration, target } = scope.occurrence;
  return [
    `SELECT ${field('interactionId')} FROM receipts WHERE kind IN (?, ?) AND ${field('qid')}=? AND
       ${field('questionGeneration')}=? AND ${field('target')}=?`,
    [CANONICAL_IMPORT, NATIVE_RETURN, qid, questionGeneration, target]
  ];
}

export function journalRows(state: DecisionStateStore, scope?: DecisionJournalScope): JournalRow[] {
  const columns = 'id, kind, detail, created_at';
  if (!scope) return state.db.prepare(`SELECT ${columns} FROM receipts WHERE kind IN (${placeholders}) ORDER BY id`)
    .all<JournalRow>(...kinds);

  const presentation = field('presentationId');
  const interaction = field('interactionId');
  const clickKind = DECISION_RECEIPT_KINDS.CLICK;
  if ('presentationId' in scope) {
    return state.db.prepare(`SELECT ${columns} FROM receipts WHERE kind IN (${placeholders}) AND ${presentation}=? ORDER BY id`)
      .all<JournalRow>(...kinds, scope.presentationId);
  }

  const [selectIds, params] = selectClicks(scope);
  return state.db.prepare(`WITH clicks(id) AS (${selectIds}), presentations(id) AS (
      SELECT ${presentation} FROM receipts WHERE kind=? AND ${interaction} IN clicks
    ) SELECT ${columns} FROM receipts WHERE kind IN (${placeholders})
    AND (${interaction} IN clicks OR (${interaction} IS NULL AND ${presentation} IN presentations)) ORDER BY id`)
    .all<JournalRow>(...params, clickKind, ...kinds);
}
