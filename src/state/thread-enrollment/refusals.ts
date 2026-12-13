import { randomUUID } from 'node:crypto';
import { THREAD_REFUSAL_REASONS, THREAD_RECEIPT_KINDS, THREAD_STATES } from './contracts';
import type { ThreadBinding, ThreadEnrollment, ThreadEnrollmentState, ThreadRefusalReason, SqlRow } from './contracts';

const PREFIX = 'thread-access-refused:';
const BUDGET_KEY = 'thread-refusal-budget';
export const REFUSAL_MINUTE_MS = 60_000;
export const REFUSAL_MAX_DELAY_MS = 60 * REFUSAL_MINUTE_MS;
const REFUSAL_LIMIT = 10;

type Store = Pick<ThreadEnrollmentState, 'db' | 'getBinding' | 'transaction' | 'refusalTick'> & {
  getThreadEnrollment(id: string): ThreadEnrollment | null;
  listThreadEnrollments(): ThreadEnrollment[];
  listBindings(): ThreadBinding[];
};
type Database = Pick<Store, 'db' | 'refusalTick'>;

export interface ThreadRefusal {
  threadId: string;
  parentChannelId: string;
  generation: number;
  boundaryReceiptId: number;
  detail: string | null;
  reason: ThreadRefusalReason;
  refusedAt: number;
  refusedTick: number;
  attempts: number;
  nextTryAt: number;
  lastTryAt: number | null;
  lastTryTick: number | null;
  attemptId: string | null;
}

interface Slot {
  id: string;
  threadId: string;
  until: number;
  returning?: boolean;
}

export const refusalTick = () => Number(process.hrtime.bigint() / 1_000_000n);

function put({ db }: Database, key: string, value: unknown): void {
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}

function json(value: unknown): unknown {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function readRow({ db }: Database, row: SqlRow | undefined): ThreadRefusal | null {
  if (typeof row?.key !== 'string') return null;
  const record = json(row.value) as ThreadRefusal | null;
  if (record && typeof record.threadId === 'string' && PREFIX + record.threadId === row.key &&
      typeof record.parentChannelId === 'string' && Number.isSafeInteger(record.generation) &&
      Number.isSafeInteger(record.boundaryReceiptId) && record.boundaryReceiptId > 0 &&
      (record.detail === null || typeof record.detail === 'string') && Object.values(THREAD_REFUSAL_REASONS).includes(record.reason) &&
      timestamp(record.attempts) && timestamp(record.refusedAt) && timestamp(record.refusedTick) && timestamp(record.nextTryAt) &&
      (record.lastTryAt === null || timestamp(record.lastTryAt)) &&
      (record.lastTryTick === null || timestamp(record.lastTryTick)) &&
      (record.attemptId === null || typeof record.attemptId === 'string')) return record;
  let outcome = 'Discarded';
  try { db.prepare('DELETE FROM meta WHERE key=? AND value IS ?').run(row.key, row.value); }
  catch { outcome = 'Could not discard'; }
  console.warn(`${outcome} unreadable thread refusal record ${row.key}`);
  return null;
}

function matches(record: ThreadRefusal, enrollment: ThreadEnrollment | null, binding: ThreadBinding | null): boolean {
  return Boolean(enrollment?.active && enrollment.state === THREAD_STATES.UNAVAILABLE && enrollment.detail === record.detail &&
    enrollment.parentChannelId === record.parentChannelId && binding?.active &&
    binding.channelId === record.parentChannelId && binding.guildId === enrollment.guildId && binding.generation === record.generation);
}

function superseded({ db }: Database, record: ThreadRefusal): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM receipts NOT INDEXED WHERE id > ? AND kind IN (?, ?)
    AND json_valid(detail) AND json_extract(detail, '$.threadId') = ? LIMIT 1`).get(
    record.boundaryReceiptId, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_RECEIPT_KINDS.RECONCILED, record.threadId
  ));
}

export function currentThreadRefusal(store: Database, enrollment: ThreadEnrollment, binding: ThreadBinding): ThreadRefusal | null {
  const row = store.db.prepare('SELECT key, value FROM meta WHERE key=?').get(PREFIX + enrollment.threadId);
  const record = readRow(store, row);
  return record && matches(record, enrollment, binding) && !superseded(store, record) ? record : null;
}

export function hasThreadRefusals({ db }: Database): boolean {
  return Boolean(db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').get(`${PREFIX}*`));
}

export function listThreadRefusals(store: Store, options: {
  checkReceipts?: boolean;
  enrollments?: ThreadEnrollment[];
  bindings?: ThreadBinding[];
} = {}): ThreadRefusal[] {
  const rows = store.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(`${PREFIX}*`);
  if (!rows.length) return [];
  const enrollments = new Map((options.enrollments ?? store.listThreadEnrollments()).map(enrollment => [enrollment.threadId, enrollment]));
  const bindings = new Map((options.bindings ?? store.listBindings()).map(binding => [binding.channelId, binding]));
  const records = rows.map(row => readRow(store, row)).filter(record => record &&
    matches(record, enrollments.get(record.threadId) ?? null, bindings.get(record.parentChannelId) ?? null));
  const current = records.filter(record => record !== null);
  if (options.checkReceipts === false || !current.length) return current;
  const oldest = current.reduce((id, record) => Math.min(id, record.boundaryReceiptId), Infinity);
  const receipts = store.db.prepare(`SELECT CAST(id AS TEXT) AS receipt_id, json_extract(detail, '$.threadId') AS thread_id
    FROM receipts NOT INDEXED WHERE id > ? AND kind IN (?, ?) AND json_valid(detail) ORDER BY id`).all<{ receipt_id: string; thread_id: string }>(
    oldest, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_RECEIPT_KINDS.RECONCILED
  );
  const latest = new Map(receipts.map(receipt => [receipt.thread_id, BigInt(receipt.receipt_id)]));
  return current.filter(record => (latest.get(record.threadId) ?? 0n) <= BigInt(record.boundaryReceiptId));
}

export function clearThreadRefusal({ db }: Database, threadId: string): void {
  db.prepare('DELETE FROM meta WHERE key=?').run(PREFIX + threadId);
}

export function writeThreadRefusal(store: Database, threadId: string, binding: ThreadBinding, detail: string | null,
  reason: ThreadRefusalReason, now: number, previous: ThreadRefusal | null): void {
  const receipt = store.db.prepare('SELECT last_insert_rowid() AS id').get();
  put(store, PREFIX + threadId, {
    threadId, parentChannelId: binding.channelId, generation: binding.generation,
    detail, reason, boundaryReceiptId: Number(receipt?.id),
    refusedAt: previous?.refusedAt ?? now, refusedTick: previous?.refusedTick ?? (store.refusalTick?.() ?? refusalTick()),
    nextTryAt: previous?.nextTryAt ?? (now + REFUSAL_MINUTE_MS),
    attempts: previous?.attempts ?? 0, lastTryAt: previous?.lastTryAt ?? null,
    lastTryTick: previous?.lastTryTick ?? null, attemptId: previous?.attemptId ?? null
  } satisfies ThreadRefusal);
}

function slots(store: Database, tick: number): Slot[] {
  const row = store.db.prepare('SELECT value FROM meta WHERE key=?').get(BUDGET_KEY);
  if (!row) return [];
  const saved = json(row.value) as { asOf: number; entries: Slot[] } | null;
  if (!saved || !timestamp(saved.asOf) || !Array.isArray(saved.entries) || saved.entries.length > REFUSAL_LIMIT ||
      !saved.entries.every(slot => slot && typeof slot.id === 'string' && typeof slot.threadId === 'string' && timestamp(slot.until))) {
    throw new Error('Thread refusal request budget is unreadable');
  }
  // The monotonic origin can reset after reboot. Preserve the unused window before admitting another request.
  if (tick < saved.asOf) return saved.entries.map(slot => ({ ...slot, returning: false, until: tick + Math.max(0, slot.until - saved.asOf) }));
  return saved.entries.filter(slot => slot.until > tick);
}

function writeSlots(store: Database, tick: number, entries: Slot[]): void {
  put(store, BUDGET_KEY, { asOf: tick, entries });
}

export function nextRefusalTry(record: ThreadRefusal, now: number, triggered: boolean, tick: number): number {
  const remainingAtLastTry = (record.lastTryAt ?? record.refusedAt) + REFUSAL_MAX_DELAY_MS;
  if (record.lastTryAt === null || record.lastTryTick === null) {
    if (triggered) return now;
    if (tick >= record.refusedTick) return now + Math.max(0, record.refusedTick + REFUSAL_MINUTE_MS - tick);
    return Math.min(record.nextTryAt, record.refusedAt + REFUSAL_MINUTE_MS, now + REFUSAL_MINUTE_MS);
  }
  const delay = record.nextTryAt <= remainingAtLastTry ? record.nextTryAt - record.lastTryAt : REFUSAL_MINUTE_MS;
  const interval = triggered ? REFUSAL_MINUTE_MS : Math.max(REFUSAL_MINUTE_MS, delay);
  if (tick >= record.lastTryTick) return now + Math.max(0, record.lastTryTick + interval - tick);
  return Math.min(record.nextTryAt, now + interval);
}

export function claimThreadRefusal(store: Store, threadId: string, now: number, triggered: boolean, timeout: number, tick: number) {
  return store.transaction(() => {
    const enrollment = store.getThreadEnrollment(threadId);
    const binding = enrollment && store.getBinding(enrollment.parentChannelId);
    if (!enrollment || !binding || binding.readiness !== THREAD_STATES.READY) return null;
    const record = currentThreadRefusal(store, enrollment, binding);
    if (!record) return null;
    const next = nextRefusalTry(record, now, triggered, tick);
    if (next > now) return { next };
    const used = slots(store, tick);
    writeSlots(store, tick, used);
    const own = used.filter(slot => slot.threadId === threadId);
    if (own.length) return { next: now + own[0].until - tick };
    if (used.length === REFUSAL_LIMIT) return { next: now + Math.min(...used.map(slot => slot.until)) - tick, limited: true };
    const id = randomUUID();
    const delay = Math.min(2 ** Math.min(record.attempts + 1, 6) * REFUSAL_MINUTE_MS, REFUSAL_MAX_DELAY_MS);
    const until = tick + timeout + REFUSAL_MINUTE_MS;
    writeSlots(store, tick, [...used, { id, threadId, until }]);
    put(store, PREFIX + threadId, {
      ...record, attempts: record.attempts + 1, lastTryAt: now, lastTryTick: tick, nextTryAt: now + delay, attemptId: id
    } satisfies ThreadRefusal);
    return { id, enrollment, binding, deadlineTick: tick + timeout };
  });
}

export function startRefusalReturn(store: Database, id: string): boolean {
  const tick = store.refusalTick?.() ?? refusalTick();
  const used = slots(store, tick);
  if (!used.some(slot => slot.id === id)) return false;
  writeSlots(store, tick, used.map(slot => slot.id === id ? { ...slot, returning: true } : slot));
  return true;
}

export function isReturningRefusal(store: Database, threadId: string): boolean {
  return slots(store, store.refusalTick?.() ?? refusalTick()).some(slot => slot.threadId === threadId && slot.returning);
}

export function finishThreadRefusal(store: Store, id: string, tick: number, refused: boolean): void {
  store.transaction(() => {
    const used = slots(store, tick);
    writeSlots(store, tick, refused ? used.map(slot => slot.id === id ? { ...slot, returning: false, until: tick + REFUSAL_MINUTE_MS } : slot) :
      used.filter(slot => slot.id !== id));
  });
}
