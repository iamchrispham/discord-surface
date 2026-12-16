import { DECISION_RECEIPT_KINDS, type DecisionCanonicalResult, type DecisionStateStore, type JournalRow } from './types';

export type DecisionJournalScope = { interactionId: string } | { presentationId: string } |
  { threadId: string; parentChannelId: string } | { occurrence: DecisionCanonicalResult };

const kinds = Object.values(DECISION_RECEIPT_KINDS);
const placeholders = kinds.map(() => '?').join(', ');

function field(name: string): string {
  return `CASE WHEN json_valid(detail) THEN json_extract(detail, '$.${name}') END`;
}

function textField(name: string): string {
  return `CASE WHEN json_valid(detail) THEN
    CASE WHEN json_type(detail, '$.${name}')='text' THEN json_extract(detail, '$.${name}') END END`;
}

const interaction = textField('interactionId');
const presentation = textField('presentationId');
const questionFields = ['$.qid', '$.questionGeneration', '$.target'];
const occurrence = `CASE WHEN json_valid(detail) THEN
  json_array(${questionFields.map(path => `json_extract(detail, '${path}')`).join(', ')}) END`;
const isQuestion = `CASE WHEN json_valid(detail) THEN
  ${questionFields.map(path => `json_type(detail, '${path}')='text'`).join(' AND ')} END`;
const materialized = `${field('materialized')}=1`;

export function recordedQuestionAnswers(candidateIds: string): string {
  const { CLICK, PRESENTATION, CANONICAL_IMPORT } = DECISION_RECEIPT_KINDS;
  return `answer_candidates AS MATERIALIZED (${candidateIds}),
    answer_clicks AS MATERIALIZED (
      SELECT ${interaction} AS interactionId, ${presentation} AS presentationId
      FROM receipts WHERE kind='${CLICK}'
        AND EXISTS (SELECT 1 FROM answer_candidates)
        AND ${interaction} IN (SELECT id FROM answer_candidates)
        AND ${presentation} IS NOT NULL
      GROUP BY interactionId HAVING MAX(receipts.id) IS NOT NULL
    ), answer_questions AS MATERIALIZED (
      SELECT ${presentation} AS presentationId, ${occurrence} AS occurrence
      FROM receipts WHERE kind='${PRESENTATION}'
        AND EXISTS (SELECT 1 FROM answer_clicks)
        AND ${presentation} IN (SELECT presentationId FROM answer_clicks)
        AND ${isQuestion}
      GROUP BY presentationId HAVING MAX(receipts.id) IS NOT NULL
    ), matching_answers AS MATERIALIZED (
      SELECT ${interaction} AS interactionId, ${occurrence} AS occurrence
      FROM receipts WHERE kind='${CANONICAL_IMPORT}'
        AND EXISTS (SELECT 1 FROM answer_candidates)
        AND ${materialized}
        AND (${interaction} IN (SELECT id FROM answer_candidates)
          OR ${occurrence} IN (SELECT occurrence FROM answer_questions))
    ), recorded_answers AS (
      SELECT c.id, COALESCE(c.id IN (SELECT interactionId FROM matching_answers), 0) AS own,
        COALESCE(q.occurrence IN (SELECT occurrence FROM matching_answers), 0) AS sibling
      FROM answer_candidates c
      LEFT JOIN answer_clicks k ON k.interactionId=c.id
      LEFT JOIN answer_questions q ON q.presentationId=k.presentationId
    )`;
}

export const recordedAnswerIds = 'SELECT id FROM recorded_answers WHERE own OR sibling';

export function questionAnswerIsRecorded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`WITH ${recordedQuestionAnswers('SELECT ? AS id')} ${recordedAnswerIds}`)
    .all(id).length > 0;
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
