import { DECISION_RECEIPT_KINDS, type DecisionCanonicalResult, type DecisionStateStore, type JournalRow } from './types';

export type DecisionJournalScope = { interactionId: string } | { presentationId: string } |
  { threadId: string; parentChannelId: string } | { occurrence: DecisionCanonicalResult };

const kinds = Object.values(DECISION_RECEIPT_KINDS);
const placeholders = kinds.map(() => '?').join(', ');

function field(name: string): string {
  return `CASE WHEN json_valid(detail) THEN json_extract(detail, '$.${name}') END`;
}

export function materializedAnswerExists(id: string): string {
  return `EXISTS (SELECT 1 FROM meta answer_by_click WHERE key='${LOOKUP.answer}' || ${id})`;
}

const LOOKUP = {
  click: 'decision-journal:click:',
  presentation: 'decision-journal:presentation:',
  occurrence: 'decision-journal:answered:',
  answer: 'decision-journal:answer:',
  retirement: 'decision-journal:retired:',
  cursor: 'decision-journal:cursor'
} as const;

const lookupKinds = new Set<string>([
  DECISION_RECEIPT_KINDS.CLICK, DECISION_RECEIPT_KINDS.PRESENTATION,
  DECISION_RECEIPT_KINDS.CANONICAL_IMPORT, DECISION_RECEIPT_KINDS.THREAD_RETIREMENT
]);

export function hasDecisionJournalLookup(kind: string): boolean {
  return lookupKinds.has(kind);
}

export function decisionJournalLookupsOwed(): string {
  const kinds = [...lookupKinds].map(kind => `'${kind}'`).join(', ');
  return `EXISTS (SELECT 1 FROM receipts WHERE kind IN (${kinds}) AND discord_id IS NULL
    AND id > COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key='${LOOKUP.cursor}'), 0))`;
}

function lookupValue(key: string, alias: string): string {
  return `(SELECT value FROM meta ${alias} WHERE key=${key})`;
}

export function writeDecisionJournalLookup(state: DecisionStateStore, kind: string, raw: string, createdAt: string): void {
  const detail = JSON.parse(raw);
  if (!detail || typeof detail !== 'object') return;
  const { interactionId, presentationId, qid, questionGeneration, target } = detail;
  const occurrence = [qid, questionGeneration, target].every(value => typeof value === 'string')
    ? JSON.stringify([qid, questionGeneration, target]) : null;
  const put = (key: string, value: string) => state.db.prepare(`INSERT INTO meta(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).all(key, value);
  switch (kind) {
    case DECISION_RECEIPT_KINDS.CLICK:
      if (typeof interactionId === 'string' && typeof presentationId === 'string') put(LOOKUP.click + interactionId, presentationId);
      break;
    case DECISION_RECEIPT_KINDS.PRESENTATION:
      if (typeof presentationId === 'string' && occurrence !== null) put(LOOKUP.presentation + presentationId, occurrence);
      break;
    case DECISION_RECEIPT_KINDS.CANONICAL_IMPORT:
      if (detail.materialized !== true && detail.materialized !== 1) break;
      if (typeof interactionId === 'string') put(LOOKUP.answer + interactionId, '1');
      if (occurrence !== null) put(LOOKUP.occurrence + occurrence, '1');
      break;
    case DECISION_RECEIPT_KINDS.THREAD_RETIREMENT:
      if (typeof interactionId === 'string') put(LOOKUP.retirement + interactionId, createdAt);
      break;
  }
}

export function catchUpDecisionJournalLookups(state: DecisionStateStore): void {
  // Old receipts have no keyed lookup fields, so the writable open projects only the journal tail.
  const [cursor] = state.db.prepare('SELECT value FROM meta WHERE key=?').all<{ value: string }>(LOOKUP.cursor);
  const [tail] = state.db.prepare('SELECT CAST(MAX(id) AS TEXT) AS id FROM receipts').all<{ id: string | null }>();
  if (!tail?.id || tail.id === cursor?.value) return;
  const rows = state.db.prepare(`SELECT kind, detail, created_at FROM receipts NOT INDEXED
    WHERE id > CAST(? AS INTEGER) AND id <= CAST(? AS INTEGER) AND kind IN (${[...lookupKinds].map(() => '?').join(', ')})
      AND json_valid(detail) ORDER BY id`).all<JournalRow>(cursor?.value ?? '0', tail.id, ...lookupKinds);
  for (const row of rows) writeDecisionJournalLookup(state, row.kind, row.detail, row.created_at);
  state.db.prepare(`INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .all(LOOKUP.cursor, tail.id);
}

export function decisionThreadRetiredAt(state: DecisionStateStore, id: string): string | null {
  const [row] = state.db.prepare('SELECT value FROM meta WHERE key=?').all<{ value: string }>(LOOKUP.retirement + id);
  return row?.value ?? null;
}

export function recordedQuestionAnswerExists(id: string): string {
  const presentation = lookupValue(`'${LOOKUP.click}' || ${id}`, 'click_lookup');
  const occurrence = lookupValue(`'${LOOKUP.presentation}' || ${presentation}`, 'presentation_lookup');
  return `(${materializedAnswerExists(id)} OR EXISTS (SELECT 1 FROM meta answer_by_question WHERE key='${LOOKUP.occurrence}' || ${occurrence}))`;
}

export function questionAnswerIsRecorded(state: DecisionStateStore, id: string): boolean {
  return state.db.prepare(`SELECT 1 WHERE ${recordedQuestionAnswerExists(':interactionId')}`)
    .all({ interactionId: id }).length > 0;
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
