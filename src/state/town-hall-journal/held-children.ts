import { REFUSAL_MINUTE_MS, refusalDelay } from '../thread-enrollment/refusals';
import { TOWN_HALL_CHILD_REFUSALS, TOWN_HALL_CLEARABLE_REFUSALS, type SqlStatement, type TownHallChildRefusal, type TownHallJournalDatabase } from './types';

const PREFIX = 'town-hall-held-child:';
export const OPERATOR_TOWN_HALL_PREFIX = 'operator-town-hall:';
export const OPERATOR_TOWN_HALL_ORIGINAL_PREFIX = OPERATOR_TOWN_HALL_PREFIX + 'original:';
export const OPERATOR_TOWN_HALL_POST_PREFIX = OPERATOR_TOWN_HALL_PREFIX + 'post:';
export const TOWN_HALL_POSITION_KEY = OPERATOR_TOWN_HALL_PREFIX + 'position';
const FORMAT = 1;
export const TOWN_HALL_CHANNEL_HOLD_LIMIT = 20;
export const TOWN_HALL_STORE_HOLD_LIMIT = 100;
export const TOWN_HALL_RETRY_BATCH = 20;
export const TOWN_HALL_HOLD_END = {
  DELIVERED: 'delivered',
  UNBOUND: 'unbind',
  REBOUND: 'rebind',
  HANDOFF: 'handoff',
  DELETED: 'deleted-thread',
  REFUSED: 'final-refusal',
  BOUND: 'bound',
  EXPIRED: TOWN_HALL_CHILD_REFUSALS.EXPIRED,
  WITHDRAWN: TOWN_HALL_CHILD_REFUSALS.WITHDRAWN
} as const;
export const TOWN_HALL_HOLD_RECEIPT = 'town-hall-hold-ended';

type HoldEnd = typeof TOWN_HALL_HOLD_END[keyof typeof TOWN_HALL_HOLD_END];
const HOLD_BOUND = { CHANNEL: 'channel', STORE: 'store' } as const;
type HoldBound = typeof HOLD_BOUND[keyof typeof HOLD_BOUND];
type HoldCause = typeof TOWN_HALL_CLEARABLE_REFUSALS[number];
type Store = {
  db: TownHallJournalDatabase;
  receipt(discordId: string | null, kind: string, detail: Record<string, unknown>): void;
};
type HeldEvent = { id: string; channelId: string; guildId: string; authorId: string; content: string; isBot: true; attachments: [] };
type Identity = { childId: string; channelId: string; parentChannelId: string; generation: number; messageId: string };
type HoldRecord = Identity & {
  version: typeof FORMAT;
  firstRefusedAt: number;
  nextTryAt: number;
  attempts: number;
  startupTried: boolean;
  cause: HoldCause;
  event: HeldEvent;
  journalKey?: string;
  deadlineAt?: number | null;
};
type SavedHold = { key: string; value: string; record: HoldRecord };

function assertTownHallKey(key: string): void {
  if (!key.startsWith(PREFIX) && !key.startsWith(OPERATOR_TOWN_HALL_PREFIX)) {
    throw new Error('metadata key is outside the Town Hall journal');
  }
}

export function listTownHallMeta(store: Pick<Store, 'db'>, prefix: string) {
  assertTownHallKey(prefix);
  if (/[?*\[\]]/.test(prefix)) throw new Error('Town Hall metadata prefix contains a wildcard');
  return store.db.prepare('SELECT key, value FROM meta WHERE key GLOB ? ORDER BY key')
    .all<{ key: string; value: string }>(`${prefix}*`);
}

export function readTownHallMeta(store: { db: { prepare(sql: string): Pick<SqlStatement, 'all'> } }, key: string) {
  assertTownHallKey(key);
  return store.db.prepare('SELECT value FROM meta WHERE key=?').all<{ value: string }>(key)[0];
}

export function writeTownHallMeta(store: Pick<Store, 'db'>, key: string, value: unknown, expected?: string): void {
  assertTownHallKey(key);
  if (expected === undefined) {
    store.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  } else {
    store.db.prepare('UPDATE meta SET value=? WHERE key=? AND value=?').run(JSON.stringify(value), key, expected);
  }
}

export function deleteTownHallMeta(store: Pick<Store, 'db'>, key: string): void {
  assertTownHallKey(key);
  store.db.prepare('DELETE FROM meta WHERE key=?').run(key);
}

const channelPrefix = (channelId: string) => `${PREFIX}${channelId}:`;
const keyFor = ({ channelId, generation, childId }: Pick<Identity, 'channelId' | 'generation' | 'childId'>) =>
  `${channelPrefix(channelId)}${generation}:${childId}`;
const timestamp = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const snowflake = (value: string) => typeof value === 'string' && /^\d+$/.test(value);

export function isClearableTownHallRefusal(cause: TownHallChildRefusal | null): cause is HoldCause {
  return TOWN_HALL_CLEARABLE_REFUSALS.some(clearable => clearable === cause);
}

function parseHold(key: string, value: unknown): SavedHold | null {
  if (typeof value !== 'string') return null;
  let record: HoldRecord;
  try { record = JSON.parse(value); } catch { return null; }
  const event = record?.event;
  if (record?.version !== FORMAT || !event || !snowflake(record.channelId) || !snowflake(record.parentChannelId) ||
      !snowflake(record.messageId) || !Number.isSafeInteger(record.generation) || record.generation < 1 ||
      typeof record.childId !== 'string' || !record.childId || keyFor(record) !== key ||
      !isClearableTownHallRefusal(record.cause) || !timestamp(record.firstRefusedAt) || !timestamp(record.nextTryAt) ||
      !Number.isSafeInteger(record.attempts) || record.attempts < 0 || typeof record.startupTried !== 'boolean' ||
      event.channelId !== record.channelId || event.id !== record.messageId || event.isBot !== true ||
      !snowflake(event.guildId) || !snowflake(event.authorId) || typeof event.content !== 'string' ||
      !event.content || event.content.length > 10_000 || !Array.isArray(event.attachments) || event.attachments.length ||
      (record.deadlineAt != null && (!timestamp(record.deadlineAt) || !record.journalKey)) ||
      (record.journalKey !== undefined && !/^[0-9a-f]{64}$/.test(record.journalKey))) return null;
  return { key, value, record };
}

export function listTownHallHolds(store: Store, onUnreadable?: (key: string) => void): SavedHold[] {
  return listTownHallMeta(store, PREFIX).flatMap(row => {
    const key = String(row.key);
    const saved = parseHold(key, row.value);
    if (saved) return [saved];
    onUnreadable?.(key);
    return [];
  });
}

export function hasTownHallHolds(store: Store): boolean {
  return store.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').all(`${PREFIX}*`).length > 0;
}

export function getTownHallHold(store: Store, identity: Pick<Identity, 'channelId' | 'generation' | 'childId'>) {
  const key = keyFor(identity);
  const row = readTownHallMeta(store, key);
  return row ? (parseHold(key, row.value) ?? { key, record: null }) : null;
}

export function getTownHallHoldForMessage(store: Store, channelId: string, generation: number, messageId: string): SavedHold | null {
  const rows = store.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(`${channelPrefix(channelId)}${generation}:*`);
  for (const row of rows) {
    const saved = parseHold(String(row.key), row.value);
    if (saved?.record.messageId === messageId) return saved;
  }
  return null;
}

export function ownsTownHallHold(store: Store, saved: SavedHold): boolean {
  return store.db.prepare('SELECT value FROM meta WHERE key=?').all(saved.key)[0]?.value === saved.value;
}

export function townHallChildEndedWithoutIntake(store: Store, { childId, channelId, generation, messageId }: Identity): boolean {
  return store.db.prepare(`SELECT 1 FROM receipts WHERE kind=? AND json_extract(detail, '$.channelId')=?
    AND json_extract(detail, '$.generation')=? AND (
      (json_extract(detail, '$.messageId')=? AND json_extract(detail, '$.ending')<>?) OR
      (json_extract(detail, '$.childId')=? AND json_extract(detail, '$.ending') IN (?, ?)))
    UNION ALL SELECT 1 FROM receipts WHERE kind='intake-rejected' AND json_extract(detail, '$.endedTownHallChildId')=?
    LIMIT 1`)
    .all(TOWN_HALL_HOLD_RECEIPT, channelId, generation, messageId, TOWN_HALL_HOLD_END.DELIVERED,
      childId, TOWN_HALL_HOLD_END.EXPIRED, TOWN_HALL_HOLD_END.WITHDRAWN, childId).length > 0;
}

function recordEnding(store: Store, { childId, channelId, parentChannelId, generation, messageId }: Identity,
  ending: HoldEnd, cause: string, bound?: HoldBound) {
  store.receipt(null, TOWN_HALL_HOLD_RECEIPT, { childId, channelId, parentChannelId, generation, messageId, ending, cause,
    ...(bound === undefined ? {} : { bound }) });
}

function nextHoldTry(now: number, delay: number, deadlineAt: number | null, first: boolean): number {
  const scheduled = now + delay;
  if (deadlineAt === null || scheduled < deadlineAt) return scheduled;
  const early = deadlineAt - REFUSAL_MINUTE_MS;
  if (early > now || first) return Math.max(now, early);
  return deadlineAt;
}

export function keepTownHallChild(store: Store, identity: Identity, cause: HoldCause, event: HeldEvent, now: number,
  journalKey: string, deadlineAt: number | null) {
  const key = keyFor(identity);
  if (store.db.prepare('SELECT 1 FROM meta WHERE key=?').all(key).length) return 'duplicate';
  const counts = store.db.prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN key GLOB ? THEN 1 END) AS channel FROM meta WHERE key GLOB ?')
    .all(`${channelPrefix(identity.channelId)}*`, `${PREFIX}*`)[0];
  const storeFull = Number(counts.total) >= TOWN_HALL_STORE_HOLD_LIMIT;
  const channelFull = Number(counts.channel) >= TOWN_HALL_CHANNEL_HOLD_LIMIT;
  if (storeFull || channelFull) {
    recordEnding(store, identity, TOWN_HALL_HOLD_END.BOUND, cause, storeFull ? HOLD_BOUND.STORE : HOLD_BOUND.CHANNEL);
    return TOWN_HALL_HOLD_END.BOUND;
  }
  const record: HoldRecord = { ...identity, version: FORMAT, cause, firstRefusedAt: now,
    nextTryAt: nextHoldTry(now, refusalDelay(0), deadlineAt, true), attempts: 0, startupTried: false, event, journalKey, deadlineAt };
  writeTownHallMeta(store, key, record);
  return 'held';
}

export function postponeTownHallHold(store: Store, saved: SavedHold, now: number, cause = saved.record.cause) {
  const { record } = saved;
  const next: HoldRecord = now < record.nextTryAt
    ? { ...record, cause, startupTried: true }
    : { ...record, cause, attempts: record.attempts + 1, startupTried: false,
      nextTryAt: nextHoldTry(now, refusalDelay(record.attempts + 1), record.deadlineAt ?? null, false) };
  writeTownHallMeta(store, saved.key, next, saved.value);
}

export function endTownHallHold(store: Store, saved: SavedHold, ending: HoldEnd, cause: string = saved.record.cause) {
  if (!ownsTownHallHold(store, saved)) return;
  deleteTownHallMeta(store, saved.key);
  recordEnding(store, saved.record, ending, cause);
}

export function endTownHallHoldsForBinding(store: Store, binding: { channelId: string; generation: number }, ending: HoldEnd) {
  for (const saved of listTownHallHolds(store)) {
    if (saved.record.parentChannelId === binding.channelId && saved.record.generation === binding.generation) endTownHallHold(store, saved, ending);
  }
}

export function endTownHallHoldsForThread(store: Store, threadId: string) {
  for (const saved of listTownHallHolds(store)) {
    if (saved.record.channelId === threadId) endTownHallHold(store, saved, TOWN_HALL_HOLD_END.DELETED);
  }
}

export function townHallHoldStatus(store: Store, now: number, onUnreadable: (key: string) => void) {
  return listTownHallHolds(store, onUnreadable).map(({ record }) => ({
    childId: record.childId, channelId: record.channelId, parentChannelId: record.parentChannelId, generation: record.generation,
    messageId: record.messageId, cause: record.cause, ageMs: Math.max(0, now - record.firstRefusedAt),
    firstRefusedAt: new Date(record.firstRefusedAt).toISOString(), nextTryAt: new Date(record.nextTryAt).toISOString()
  }));
}
