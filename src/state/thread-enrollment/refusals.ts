import { randomUUID } from 'node:crypto';
import { THREAD_REFUSAL_REASONS, THREAD_RECEIPT_KINDS, THREAD_STATES } from './contracts';
import type { ThreadBinding, ThreadEnrollment, ThreadEnrollmentState, ThreadRefusalReason, SqlRow } from './contracts';

const PREFIX = 'thread-access-refused:';
const BUDGET_KEY = 'thread-refusal-budget';
export const REFUSED_MESSAGE_PREFIX = 'thread-refusal-message:';
export const REFUSED_MESSAGE_LIMITS = Object.freeze({ thread: 1_000, store: 5_000 });
export const REFUSAL_MINUTE_MS = 60_000;
export const REFUSAL_MAX_DELAY_MS = 60 * REFUSAL_MINUTE_MS;
export const refusalDelay = (attempts: number): number =>
  Math.min(2 ** Math.min(attempts, 6) * REFUSAL_MINUTE_MS, REFUSAL_MAX_DELAY_MS);
const REFUSAL_LIMIT = 10;
export const REFUSAL_RETURN_DEADLINE_LIMIT = 10;

export const REFUSAL_MESSAGE_DESTINATION = {
  RECOVERY: 'recovery',
  RETIRED: 'retired'
} as const;

type RefusalMessageDestination = typeof REFUSAL_MESSAGE_DESTINATION[keyof typeof REFUSAL_MESSAGE_DESTINATION];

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
  returnDeadlineAttempts?: number;
  retryNotBefore?: RefusalPause;
}

interface RefusalPause { at: number; tick: number; from: number }

interface Slot {
  id: string;
  threadId: string;
  until: number;
  returning?: boolean;
  activeUntil?: number;
}

interface RefusalBudget { asOf: number; entries: Slot[]; globalPause?: RefusalPause }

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

function validPause(pause: RefusalPause | undefined): boolean {
  return pause === undefined || Boolean(pause && timestamp(pause.at) && timestamp(pause.tick) && timestamp(pause.from));
}

function pauseUntil(pause: RefusalPause | undefined, now: number, tick: number): number {
  if (!pause) return -Infinity;
  return tick < pause.from ? pause.at : now + pause.tick - tick;
}

function readRow(store: Database, row: SqlRow | undefined): ThreadRefusal | null {
  if (typeof row?.key !== 'string') return null;
  const record = json(row.value) as ThreadRefusal | null;
  if (record && typeof record.threadId === 'string' && PREFIX + record.threadId === row.key &&
      typeof record.parentChannelId === 'string' && Number.isSafeInteger(record.generation) &&
      Number.isSafeInteger(record.boundaryReceiptId) && record.boundaryReceiptId > 0 &&
      (record.detail === null || typeof record.detail === 'string') && Object.values(THREAD_REFUSAL_REASONS).includes(record.reason) &&
      timestamp(record.attempts) && timestamp(record.refusedAt) && timestamp(record.refusedTick) && timestamp(record.nextTryAt) &&
      (record.lastTryAt === null || timestamp(record.lastTryAt)) &&
      (record.lastTryTick === null || timestamp(record.lastTryTick)) &&
      (record.attemptId === null || typeof record.attemptId === 'string') &&
      (record.returnDeadlineAttempts === undefined || timestamp(record.returnDeadlineAttempts)) &&
      validPause(record.retryNotBefore)) return record;
  let outcome = 'Discarded';
  try { endThreadRefusal(store, row.key.slice(PREFIX.length), REFUSAL_MESSAGE_DESTINATION.RETIRED, row); }
  catch { outcome = 'Could not discard'; }
  console.warn(`${outcome} unreadable thread refusal record ${row.key}`);
  return null;
}

function matches(record: ThreadRefusal, enrollment: ThreadEnrollment | null, binding: ThreadBinding | null,
  phase: ThreadEnrollment['state'] = THREAD_STATES.UNAVAILABLE): boolean {
  return Boolean(enrollment?.active && enrollment.state === phase &&
    enrollment.parentChannelId === record.parentChannelId && binding?.active &&
    binding.channelId === record.parentChannelId && binding.guildId === enrollment.guildId && binding.generation === record.generation);
}

function superseded({ db }: Database, record: ThreadRefusal): boolean {
  const kinds = [THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_RECEIPT_KINDS.RECONCILED];
  // Boundary and reconcile writers have no message ID, so the first arm can seek past the refusal.
  return Boolean(db.prepare(`
    SELECT 1 FROM receipts INDEXED BY acknowledgment_receipt_idx
    WHERE kind IN (?, ?) AND discord_id IS NULL AND id > ?
      AND CASE WHEN json_valid(detail) THEN json_extract(detail, '$.threadId') = ? END
    UNION ALL
    SELECT 1 FROM receipts INDEXED BY acknowledgment_receipt_idx
    WHERE kind IN (?, ?) AND discord_id IS NOT NULL AND id > ?
      AND CASE WHEN json_valid(detail) THEN json_extract(detail, '$.threadId') = ? END
    LIMIT 1`).get(...kinds, record.boundaryReceiptId, record.threadId, ...kinds, record.boundaryReceiptId, record.threadId));
}

export function currentThreadRefusal(store: Database, enrollment: ThreadEnrollment, binding: ThreadBinding): ThreadRefusal | null {
  const row = store.db.prepare('SELECT key, value FROM meta WHERE key=?').get(PREFIX + enrollment.threadId);
  const record = readRow(store, row);
  return record && matches(record, enrollment, binding) && !superseded(store, record) ? record : null;
}

export function recoveringThreadRefusal(store: Database, enrollment: ThreadEnrollment, binding: ThreadBinding): ThreadRefusal | null {
  if (enrollment.state !== THREAD_STATES.PENDING) return null;
  const record = readRow(store, store.db.prepare('SELECT key, value FROM meta WHERE key=?').get(PREFIX + enrollment.threadId));
  return record && matches(record, enrollment, binding, THREAD_STATES.PENDING) ? record : null;
}

export function hasRefusedReturnDeadline(store: Store, enrollment: ThreadEnrollment): boolean {
  if (enrollment.state !== THREAD_STATES.PENDING) return false;
  const binding = store.getBinding(enrollment.parentChannelId);
  return Boolean(binding && recoveringThreadRefusal(store, enrollment, binding)?.returnDeadlineAttempts);
}

export function hasStagedRefusedMessages({ db }: Database, threadId: string, generation: number): boolean {
  return Boolean(db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1')
    .get(`${REFUSED_MESSAGE_PREFIX}${threadId}:${generation}:*`));
}

export function hasThreadRefusals({ db }: Database): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM meta JOIN thread_enrollments AS thread
    ON thread.thread_id=substr(meta.key, ?)
    WHERE meta.key GLOB ? AND thread.active=1 AND (
      thread.state=? OR (thread.state=? AND json_valid(meta.value) AND
        json_extract(meta.value, '$.returnDeadlineAttempts') BETWEEN 1 AND ?)
    ) LIMIT 1`).get(PREFIX.length + 1, `${PREFIX}*`, THREAD_STATES.UNAVAILABLE, THREAD_STATES.PENDING,
    REFUSAL_RETURN_DEADLINE_LIMIT - 1));
}

export function listThreadRefusals(store: Store, options: {
  checkReceipts?: boolean;
  enrollments?: ThreadEnrollment[];
  bindings?: ThreadBinding[];
} = {}): (ThreadRefusal & { pendingReturn: boolean })[] {
  const rows = store.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(`${PREFIX}*`);
  if (!rows.length) return [];
  const enrollments = new Map((options.enrollments ?? store.listThreadEnrollments()).map(enrollment => [enrollment.threadId, enrollment]));
  const bindings = new Map((options.bindings ?? store.listBindings()).map(binding => [binding.channelId, binding]));
  const current = rows.flatMap(row => {
    const record = readRow(store, row);
    if (!record) return [];
    const enrollment = enrollments.get(record.threadId) ?? null;
    const binding = bindings.get(record.parentChannelId) ?? null;
    const pendingReturn = Boolean(record.returnDeadlineAttempts) && matches(record, enrollment, binding, THREAD_STATES.PENDING);
    return pendingReturn || matches(record, enrollment, binding) ? [{ ...record, pendingReturn }] : [];
  });
  if (options.checkReceipts === false) return current;
  const oldest = current.reduce((id, record) => record.pendingReturn ? id : Math.min(id, record.boundaryReceiptId), Infinity);
  if (oldest === Infinity) return current;
  const receipts = store.db.prepare(`SELECT CAST(id AS TEXT) AS receipt_id, json_extract(detail, '$.threadId') AS thread_id
    FROM receipts NOT INDEXED WHERE id > ? AND kind IN (?, ?) AND json_valid(detail) ORDER BY id`).all<{ receipt_id: string; thread_id: string }>(
    oldest, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_RECEIPT_KINDS.RECONCILED
  );
  const latest = new Map(receipts.map(receipt => [receipt.thread_id, BigInt(receipt.receipt_id)]));
  return current.filter(record => record.pendingReturn || (latest.get(record.threadId) ?? 0n) <= BigInt(record.boundaryReceiptId));
}

export function endThreadRefusal({ db }: Database, threadId: string, destination: RefusalMessageDestination,
  unreadable?: SqlRow): number {
  const refusalKey = PREFIX + threadId;
  const messagePrefix = `${REFUSED_MESSAGE_PREFIX}${threadId}`;
  // Bound the exact prefix even when an unreadable key contains glob syntax.
  const firstMessageKey = `${messagePrefix}:`;
  const pastMessageKeys = `${messagePrefix};`;
  if (unreadable) {
    // A read may race a replacement refusal or a recovery that already owns the copies.
    db.prepare(`WITH invalid AS MATERIALIZED (SELECT key FROM meta WHERE key=? AND value IS ?)
      DELETE FROM meta WHERE key IN (
        SELECT key FROM invalid
        UNION ALL
        SELECT key FROM meta WHERE key >= ? AND key < ? AND EXISTS(SELECT 1 FROM invalid)
          AND NOT EXISTS(SELECT 1 FROM thread_enrollments WHERE thread_id=? AND active=1 AND state IN (?, ?))
      )`).run(refusalKey, unreadable.value, firstMessageKey, pastMessageKeys, threadId, THREAD_STATES.PENDING, THREAD_STATES.GAP);
    return 0;
  }
  db.prepare('DELETE FROM meta WHERE key=?').run(refusalKey);
  if (destination === REFUSAL_MESSAGE_DESTINATION.RECOVERY) return 0;
  const { changes } = db.prepare('DELETE FROM meta WHERE key >= ? AND key < ?')
    .run(firstMessageKey, pastMessageKeys) as { changes: number | bigint };
  return Number(changes);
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
    lastTryTick: previous?.lastTryTick ?? null, attemptId: previous?.attemptId ?? null,
    returnDeadlineAttempts: previous?.returnDeadlineAttempts, retryNotBefore: previous?.retryNotBefore
  } satisfies ThreadRefusal);
}

function budget(store: Database, tick: number): RefusalBudget {
  const row = store.db.prepare('SELECT value FROM meta WHERE key=?').get(BUDGET_KEY);
  if (!row) return { asOf: tick, entries: [] };
  const saved = json(row.value) as RefusalBudget | null;
  if (!saved || !timestamp(saved.asOf) || !Array.isArray(saved.entries) || saved.entries.length > REFUSAL_LIMIT ||
      !validPause(saved.globalPause) ||
      !saved.entries.every(slot => slot && typeof slot.id === 'string' && typeof slot.threadId === 'string' && timestamp(slot.until))) {
    throw new Error('Thread refusal request budget is unreadable');
  }
  // A caller's tick can predate another Gateway's write without a reboot.
  if (tick >= saved.asOf || (store.refusalTick?.() ?? tick) >= saved.asOf) {
    return { ...saved, entries: saved.entries.filter(slot => slot.until > tick) };
  }
  const rebased: RefusalBudget = {
    ...saved,
    asOf: tick,
    entries: saved.entries.filter(slot => slot.until > saved.asOf)
      .map(slot => ({ ...slot, returning: false, activeUntil: undefined, until: tick + slot.until - saved.asOf }))
  };
  const { changes } = store.db.prepare('UPDATE meta SET value=? WHERE key=? AND value=?')
    .run(JSON.stringify(rebased), BUDGET_KEY, row.value) as { changes: number | bigint };
  return Number(changes) ? rebased : budget(store, tick);
}

function writeBudget(store: Database, value: RefusalBudget, tick: number, entries: Slot[]): void {
  put(store, BUDGET_KEY, { ...value, asOf: tick, entries });
}

export function globalRefusalPause(store: Database, now: number, tick: number): number {
  return pauseUntil(budget(store, tick).globalPause, now, tick);
}

export function nextRefusalTry(record: ThreadRefusal, now: number, triggered: boolean | number, tick: number): number {
  const nudgedAt = triggered === true ? tick : triggered === false ? null : triggered;
  const scheduled = scheduledRefusalTry(record, now, nudgedAt, tick);
  return Math.max(scheduled, pauseUntil(record.retryNotBefore, now, tick));
}

function scheduledRefusalTry(record: ThreadRefusal, now: number, nudgedAt: number | null, tick: number): number {
  const remainingAtLastTry = (record.lastTryAt ?? record.refusedAt) + REFUSAL_MAX_DELAY_MS;
  if (record.lastTryAt === null || record.lastTryTick === null) {
    if (tick >= record.refusedTick) {
      const scheduled = record.refusedTick + REFUSAL_MINUTE_MS;
      return now + Math.min(scheduled, nudgedAt ?? scheduled) - tick;
    }
    if (nudgedAt !== null) return now;
    return Math.min(record.nextTryAt, record.refusedAt + REFUSAL_MINUTE_MS, now + REFUSAL_MINUTE_MS);
  }
  const delay = record.nextTryAt <= remainingAtLastTry ? record.nextTryAt - record.lastTryAt : REFUSAL_MINUTE_MS;
  const interval = Math.max(REFUSAL_MINUTE_MS, delay);
  if (tick >= record.lastTryTick) {
    const scheduled = record.lastTryTick + interval;
    const accelerated = nudgedAt === null ? scheduled : Math.max(record.lastTryTick + REFUSAL_MINUTE_MS, nudgedAt);
    return now + Math.min(scheduled, accelerated) - tick;
  }
  return Math.min(record.nextTryAt, now + interval);
}

export function claimThreadRefusal(store: Store, threadId: string, now: number, triggered: boolean | number, timeout: number, tick: number) {
  return store.transaction(() => {
    const enrollment = store.getThreadEnrollment(threadId);
    const binding = enrollment && store.getBinding(enrollment.parentChannelId);
    if (!enrollment || !binding || binding.readiness !== THREAD_STATES.READY) return null;
    const pending = recoveringThreadRefusal(store, enrollment, binding);
    const pendingAttempts = pending?.returnDeadlineAttempts ?? 0;
    const record = pendingAttempts > 0 && pendingAttempts < REFUSAL_RETURN_DEADLINE_LIMIT
      ? pending : currentThreadRefusal(store, enrollment, binding);
    if (!record) return null;
    const next = nextRefusalTry(record, now, triggered, tick);
    if (next > now) return { next };
    const currentBudget = budget(store, tick);
    const globalNext = pauseUntil(currentBudget.globalPause, now, tick);
    if (globalNext > now) return { next: globalNext, limited: true };
    const used = currentBudget.entries;
    const own = used.filter(slot => slot.threadId === threadId);
    if (own.length) return { next: now + own[0].until - tick };
    if (used.length === REFUSAL_LIMIT) return { next: now + Math.min(...used.map(slot => slot.until)) - tick, limited: true };
    const id = randomUUID();
    const delay = refusalDelay(record.attempts + 1);
    const until = tick + timeout + REFUSAL_MINUTE_MS;
    writeBudget(store, currentBudget, tick, [...used, { id, threadId, until, activeUntil: tick + timeout }]);
    put(store, PREFIX + threadId, {
      ...record, attempts: record.attempts + 1, lastTryAt: now, lastTryTick: tick, nextTryAt: now + delay, attemptId: id
    } satisfies ThreadRefusal);
    return { id, enrollment, binding, previous: record, deadlineTick: tick + timeout };
  });
}

export function recordRefusedReturnDeadline(store: Store, threadId: string, attemptId: string): ThreadRefusal | null {
  return store.transaction(() => {
    const enrollment = store.getThreadEnrollment(threadId);
    const binding = enrollment && store.getBinding(enrollment.parentChannelId);
    const record = enrollment && binding && recoveringThreadRefusal(store, enrollment, binding);
    if (!record || record.attemptId !== attemptId) return null;
    const attempts = record.returnDeadlineAttempts ?? 0;
    if (attempts >= REFUSAL_RETURN_DEADLINE_LIMIT) return null;
    const updated = { ...record, attemptId: null, returnDeadlineAttempts: attempts + 1 };
    put(store, PREFIX + threadId, updated);
    return updated;
  });
}

export function startRefusalReturn(store: Database, id: string): boolean {
  const tick = store.refusalTick?.() ?? refusalTick();
  const currentBudget = budget(store, tick);
  const used = currentBudget.entries;
  if (!used.some(slot => slot.id === id && (slot.activeUntil ?? slot.until) > tick)) return false;
  writeBudget(store, currentBudget, tick, used.map(slot => slot.id === id ? { ...slot, returning: true } : slot));
  return true;
}

export function isReturningRefusal(store: Database, threadId: string, attemptId?: string): boolean {
  const tick = store.refusalTick?.() ?? refusalTick();
  return budget(store, tick).entries.some(slot => slot.threadId === threadId &&
    (attemptId === undefined || attemptId === slot.id) &&
    (slot.activeUntil ?? (slot.returning ? slot.until : 0)) > tick);
}

export function finishThreadRefusal(store: Store, id: string, tick: number, refused: boolean,
  rateLimit?: { previous: ThreadRefusal; retryAfterMs: number; global: boolean; now: number }): void {
  store.transaction(() => {
    const currentBudget = budget(store, tick);
    const used = currentBudget.entries;
    if (rateLimit) {
      const { previous, now, global } = rateLimit;
      const delay = Math.min(rateLimit.retryAfterMs, 8.64e15 - Math.max(now, tick));
      const pause = { at: now + delay, tick: tick + delay, from: tick };
      const enrollment = store.getThreadEnrollment(previous.threadId);
      const binding = enrollment && store.getBinding(previous.parentChannelId);
      const record = enrollment && binding &&
        (recoveringThreadRefusal(store, enrollment, binding) ?? currentThreadRefusal(store, enrollment, binding));
      if (record && record.attemptId === id) {
        put(store, PREFIX + previous.threadId, { ...previous, retryNotBefore: pause });
      }
      if (global && pause.at > pauseUntil(currentBudget.globalPause, now, tick)) currentBudget.globalPause = pause;
    }
    writeBudget(store, currentBudget, tick, refused ? used.map(slot => slot.id === id ? { ...slot, returning: false, activeUntil: undefined, until: tick + REFUSAL_MINUTE_MS } : slot) :
      used.filter(slot => slot.id !== id));
  });
}
