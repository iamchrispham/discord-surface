import { DECISION_RECEIPT_KINDS, type DecisionCanonicalResult, type DecisionStateStore, type JournalRow } from './types';

export type DecisionJournalScope = { interactionId: string } | { presentationId: string } |
  { threadId: string; parentChannelId: string } | { occurrence: DecisionCanonicalResult };

const kinds = Object.values(DECISION_RECEIPT_KINDS);
const placeholders = kinds.map(() => '?').join(', ');

function field(name: string): string {
  return `CASE WHEN json_valid(detail) THEN json_extract(detail, '$.${name}') END`;
}

export function materializedAnswerExists(id: string, kind = '?'): string {
  return `EXISTS (SELECT 1 FROM receipts WHERE kind=${kind} AND CASE WHEN json_valid(detail)
    THEN json_extract(detail,'$.materialized')=1 AND json_extract(detail,'$.interactionId')=${id} END)`;
}

export function answerIsRecorded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`SELECT 1 WHERE ${materializedAnswerExists('?')}`)
    .all(DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, id).length > 0;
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
