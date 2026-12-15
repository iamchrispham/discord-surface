import type { SqlRow, ThreadBinding, ThreadEnrollmentState } from './contracts';

const { heldBindingFence, heldMessageDisposition } = require('../../../src/state/thread-enrollment/held-message-disposition') as {
  heldBindingFence(transition: { intakeCutoff: string | null } | null): string;
  heldMessageDisposition(id: string, generation: number | null, binding: ThreadBinding | null, cutoff: string): string | null;
};
const { threadBindingTransition } = require('../../../src/state/thread-enrollment/binding-transition') as {
  threadBindingTransition(db: ThreadEnrollmentState['db'], binding: ThreadBinding): { intakeCutoff: string | null } | null;
};
const { heldMessageRejection, recordIntakeRejection } = require('../../../src/state/intake-rejection') as {
  heldMessageRejection(state: Store, channelId: string, threadId: string, id: string): string | null;
  recordIntakeRejection(state: ThreadEnrollmentState, input: Record<string, unknown>): void;
};

const KEY_PREFIX = 'held-thread:';
const KEY_PATTERN = `${KEY_PREFIX}*`;
const DECIMAL_ID = /^\d+$/;
export const HELD_THREAD_LIMIT = 100;

interface HeldThread {
  threadId: string;
  parentChannelId: string;
  generation: number | null;
  earliest: string;
  latest: string;
  value: string;
  entries: HeldEntry[];
}

interface HeldEntry {
  id: string;
  generation: number | null;
  throughId?: string;
}

export interface HeldDrop extends HeldEntry {
  threadId: string;
  reason: string;
}

type Store = Pick<ThreadEnrollmentState, 'db'>;

function parseRecord(threadId: string, value: unknown): HeldThread | null {
  if (!threadId || typeof value !== 'string') return null;
  let record: Partial<HeldThread> | null;
  try { record = JSON.parse(value); }
  catch { return null; }
  if (!record || typeof record !== 'object') return null;
  const { parentChannelId, generation = null, earliest, latest } = record;
  if (typeof parentChannelId !== 'string' || !parentChannelId ||
      !validGeneration(generation) ||
      typeof earliest !== 'string' || !DECIMAL_ID.test(earliest) ||
      typeof latest !== 'string' || !DECIMAL_ID.test(latest) || BigInt(earliest) > BigInt(latest)) return null;
  const entries = record.entries ?? [{ id: earliest, generation, ...(latest === earliest ? {} : { throughId: latest }) }];
  if (!Array.isArray(entries) || !entries.length || !entries.every(validEntry)) return null;
  return { threadId, parentChannelId, generation, earliest, latest, entries, value };
}

function validGeneration(generation: unknown): generation is number | null {
  return generation === null || (typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0);
}

function validEntry(entry: unknown): entry is HeldEntry {
  if (!entry || typeof entry !== 'object') return false;
  const { id, generation, throughId } = entry as Partial<HeldEntry>;
  return typeof id === 'string' && DECIMAL_ID.test(id) && validGeneration(generation) &&
    (throughId === undefined || (typeof throughId === 'string' && DECIMAL_ID.test(throughId) && BigInt(throughId) >= BigInt(id)));
}

function decode({ db }: Store, row: SqlRow | undefined): HeldThread | null {
  if (typeof row?.key !== 'string') return null;
  const record = parseRecord(row.key.slice(KEY_PREFIX.length), row.value);
  if (record) return record;
  let outcome = 'Discarded';
  try { db.prepare('DELETE FROM meta WHERE key=? AND value IS ?').run(row.key, row.value); }
  catch { outcome = 'Could not discard'; }
  console.warn(`${outcome} unreadable held message record ${row.key}`);
  return null;
}

export function readHeldThread(state: Store, threadId: string): HeldThread | null {
  return decode(state, state.db.prepare('SELECT key, value FROM meta WHERE key=?').get(KEY_PREFIX + threadId));
}

export function listHeldThreads(state: Store, exceptThreadId: string | null = null): HeldThread[] {
  const exceptKey = exceptThreadId === null ? null : KEY_PREFIX + exceptThreadId;
  return state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ? AND key IS NOT ?').all(KEY_PATTERN, exceptKey)
    .map(row => decode(state, row)).filter(record => record !== null);
}

export function clearHeldThread(state: Store, threadId: string): void {
  const record = readHeldThread(state, threadId);
  if (record) forgetHeldThread(state, record);
}

export function forgetHeldThread({ db }: Store, record: HeldThread): void {
  db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(KEY_PREFIX + record.threadId, record.value);
}

export function clearHeldThreadsForParent(state: Store, parentChannelId: string): void {
  for (const record of listHeldThreads(state)) {
    if (record.parentChannelId === parentChannelId) forgetHeldThread(state, record);
  }
}

function writeHeldThread(state: Store, threadId: string, parentChannelId: string, generation: number | null, entries: HeldEntry[]): void {
  let earliest = entries[0].id;
  let latest = earliest;
  for (const { id, throughId = id } of entries) {
    if (BigInt(id) < BigInt(earliest)) earliest = id;
    if (BigInt(throughId) > BigInt(latest)) latest = throughId;
  }
  state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(KEY_PREFIX + threadId,
    JSON.stringify({ parentChannelId, generation, earliest, latest, entries }));
}

export function recordHeldDrop(state: ThreadEnrollmentState, threadId: string, channelId: string,
  binding: ThreadBinding | null, entry: HeldEntry, reason: string): HeldDrop | null {
  if (heldMessageRejection(state, channelId, threadId, entry.id)) return null;
  recordIntakeRejection(state, {
    id: entry.id, channelId, deliveryChannelId: threadId, reason, ready: false,
    held: { heldGeneration: entry.generation, generation: binding?.generation ?? null,
      ...(entry.throughId ? { heldThroughId: entry.throughId } : {}) }
  });
  return { ...entry, threadId, reason };
}

export function settleHeldThread(state: ThreadEnrollmentState, record: HeldThread, binding: ThreadBinding | null,
  dropped: HeldDrop[]): HeldEntry[] {
  const cutoff = heldBindingFence(binding?.active ? threadBindingTransition(state.db, binding) : null);
  const remaining: HeldEntry[] = [];
  for (const entry of record.entries) {
    const reason = heldMessageDisposition(entry.id, entry.generation, binding, cutoff);
    if (!reason) {
      remaining.push(entry);
      continue;
    }
    const last = entry.throughId;
    const keepTail = last && !heldMessageDisposition(last, entry.generation, binding, cutoff);
    const drop = recordHeldDrop(state, record.threadId, record.parentChannelId, binding,
      keepTail ? { ...entry, throughId: cutoff } : entry, reason);
    if (drop) dropped.push(drop);
    if (keepTail) remaining.push({ ...entry, id: (BigInt(cutoff) + 1n).toString() });
  }
  if (!remaining.length) forgetHeldThread(state, record);
  else if (remaining.some((entry, index) => entry !== record.entries[index]) || remaining.length !== record.entries.length) {
    writeHeldThread(state, record.threadId, record.parentChannelId, record.generation, remaining);
  }
  return remaining;
}

export function transferHeldThread(state: ThreadEnrollmentState, threadId: string, binding: ThreadBinding, dropped: HeldDrop[]): void {
  const held = readHeldThread(state, threadId);
  if (!held) return;
  if (held.parentChannelId !== binding.channelId || settleHeldThread(state, held, binding, dropped).length) {
    clearHeldThread(state, threadId);
  }
}

function oldestHeldThreadAtCapacity(state: Store, threadId: string): HeldThread | null {
  const { count } = state.db.prepare('SELECT COUNT(*) AS count FROM meta WHERE key GLOB ?').get(KEY_PATTERN)!;
  if (Number(count) < HELD_THREAD_LIMIT) return null;
  const records = listHeldThreads(state, threadId);
  if (records.length < HELD_THREAD_LIMIT) return null;
  return records.reduce((oldest, record) => BigInt(record.latest) < BigInt(oldest.latest) ? record : oldest);
}

export function rememberHeldThread(state: ThreadEnrollmentState, threadId: string, binding: ThreadBinding, id: string): HeldThread | null {
  return state.transaction(() => {
    const current = state.getBinding(binding.channelId);
    if (!current?.active || current.generation !== binding.generation ||
        state.getBinding(threadId)?.active ||
        state.db.prepare('SELECT 1 FROM thread_enrollments WHERE thread_id=?').get(threadId)) return null;
    const held = readHeldThread(state, threadId);
    const previous = held?.parentChannelId === binding.channelId ? held : null;
    if (previous?.entries.some(entry => entry.id === id)) return null;
    const evicted = held ? null : oldestHeldThreadAtCapacity(state, threadId);
    if (evicted) forgetHeldThread(state, evicted);
    writeHeldThread(state, threadId, binding.channelId, binding.generation,
      [...(previous?.entries ?? []), { id, generation: binding.generation }]);
    return evicted;
  });
}
