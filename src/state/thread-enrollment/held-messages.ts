import { THREAD_RECEIPT_KINDS, type SqlRow, type ThreadBinding, type ThreadEnrollmentState } from './contracts';

const { heldBindingFence, heldMessageDisposition } = require('../../../src/state/thread-enrollment/held-message-disposition') as {
  heldBindingFence(transition: { intakeCutoff: string | null } | null): string;
  heldMessageDisposition(id: string, generation: number | null, binding: ThreadBinding | null, cutoff: string): string | null;
};
const { threadBindingTransition } = require('../../../src/state/thread-enrollment/binding-transition') as {
  threadBindingTransition(db: ThreadEnrollmentState['db'], binding: ThreadBinding): { intakeCutoff: string | null } | null;
};
const { findHeldMessageRejection, readHeldMessageRejections } = require('../../../src/state/intake-rejection') as {
  findHeldMessageRejection(rows: HeldMessageRejection[], id: string, throughId?: string): string | null;
  readHeldMessageRejections(state: Store, channelId: string, threadId: string): HeldMessageRejection[];
};

const KEY_PREFIX = 'held-thread:';
const KEY_PATTERN = `${KEY_PREFIX}*`;
const DECIMAL_ID = /^\d{1,20}(?![\s\S])/;
export const HELD_THREAD_LIMIT = 100;
export const HELD_MESSAGE_LIMIT = 100;
const HELD_RANGE_LIMIT = 100;

interface HeldThread {
  threadId: string;
  parentChannelId: string;
  generation: number | null;
  earliest: string;
  latest: string;
  value: string;
  entries: HeldEntry[];
  compacted: boolean;
  overflow: boolean;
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

interface HeldMessageRejection {
  first: string;
  last: string | null;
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
  if (!validId(parentChannelId) ||
      !validGeneration(generation) ||
      !validId(earliest) || !validId(latest) || BigInt(earliest) > BigInt(latest)) return null;
  const entries = record.entries ?? [{ id: earliest, generation, ...(latest === earliest ? {} : { throughId: latest }) }];
  if (!Array.isArray(entries) || !entries.length || !entries.every(validEntry)) return null;
  const exactCount = entries.filter(entry => entry.throughId === undefined).length;
  const compacted = exactCount > HELD_MESSAGE_LIMIT || entries.length - exactCount > HELD_RANGE_LIMIT;
  const bounded: HeldEntry[] = [];
  let overflow = record.overflow === true;
  if (compacted) {
    for (const entry of entries) overflow = appendHeldEntry(bounded, entry, overflow);
  }
  return { threadId, parentChannelId, generation, earliest, latest, entries: compacted ? bounded : entries, value, compacted, overflow };
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && DECIMAL_ID.test(id);
}

function validGeneration(generation: unknown): generation is number | null {
  return generation === null || (typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0);
}

function validEntry(entry: unknown): entry is HeldEntry {
  if (!entry || typeof entry !== 'object') return false;
  const { id, generation, throughId } = entry as Partial<HeldEntry>;
  return validId(id) && validGeneration(generation) &&
    (throughId === undefined || (validId(throughId) && BigInt(throughId) >= BigInt(id)));
}

function mergeHeldRange(first: HeldEntry, second: HeldEntry, generation: number | null): HeldEntry {
  const firstEnd = first.throughId ?? first.id;
  const secondEnd = second.throughId ?? second.id;
  return {
    id: BigInt(first.id) <= BigInt(second.id) ? first.id : second.id,
    generation,
    throughId: BigInt(firstEnd) >= BigInt(secondEnd) ? firstEnd : secondEnd
  };
}

function appendHeldEntry(entries: HeldEntry[], entry: HeldEntry, overflow: boolean): boolean {
  const ranges = entries.flatMap(({ throughId }, index) => throughId === undefined ? [] : [index]);
  if (!overflow && entry.throughId === undefined && entries.length - ranges.length < HELD_MESSAGE_LIMIT) {
    entries.push(entry);
    return false;
  }
  const enteredOverflow = overflow || entry.throughId === undefined;
  const sameGeneration = ranges.find(index => entries[index].generation === entry.generation);
  if (sameGeneration !== undefined) {
    entries[sameGeneration] = mergeHeldRange(entries[sameGeneration], entry, entry.generation);
    return enteredOverflow;
  }
  if (ranges.length >= HELD_RANGE_LIMIT) {
    const [oldest, next] = ranges;
    entries[oldest] = mergeHeldRange(entries[oldest], entries[next], null);
    entries.splice(next, 1);
  }
  entries.push({ ...entry, throughId: entry.throughId ?? entry.id });
  return enteredOverflow;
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

function writeHeldThread(state: Store, threadId: string, parentChannelId: string, generation: number | null,
  entries: HeldEntry[], overflow: boolean): void {
  let earliest = entries[0].id;
  let latest = earliest;
  for (const { id, throughId = id } of entries) {
    if (BigInt(id) < BigInt(earliest)) earliest = id;
    if (BigInt(throughId) > BigInt(latest)) latest = throughId;
  }
  state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(KEY_PREFIX + threadId,
    JSON.stringify({ parentChannelId, generation, earliest, latest,
      entries: entries.map(({ id, generation, throughId }) => ({ id, generation, throughId })),
      ...(overflow ? { overflow: true } : {}) }));
}

export function recordHeldDrop(state: ThreadEnrollmentState, threadId: string, channelId: string,
  binding: ThreadBinding | null, entry: HeldEntry, reason: string, rejections: HeldMessageRejection[]): HeldDrop | null {
  if (findHeldMessageRejection(rejections, entry.id, entry.throughId)) return null;
  state.receipt(null, THREAD_RECEIPT_KINDS.HELD_DROP, {
    discordId: entry.id, channelId, deliveryChannelId: threadId, reason, ready: false,
    heldGeneration: entry.generation, generation: binding?.generation ?? null,
    ...(entry.throughId ? { heldThroughId: entry.throughId } : {})
  });
  rejections.push({ first: entry.id, last: entry.throughId ?? null, reason });
  return { ...entry, threadId, reason };
}

export function settleHeldThread(state: ThreadEnrollmentState, record: HeldThread, binding: ThreadBinding | null,
  dropped: HeldDrop[], rejections?: HeldMessageRejection[]): HeldEntry[] {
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
    rejections ??= readHeldMessageRejections(state, record.parentChannelId, record.threadId);
    const drop = recordHeldDrop(state, record.threadId, record.parentChannelId, binding,
      keepTail ? { ...entry, throughId: cutoff } : entry, reason, rejections);
    if (drop) dropped.push(drop);
    if (keepTail) remaining.push({ ...entry, id: (BigInt(cutoff) + 1n).toString() });
  }
  if (!remaining.length) forgetHeldThread(state, record);
  else if (record.compacted || remaining.length !== record.entries.length ||
      remaining.some((entry, index) => entry !== record.entries[index])) {
    writeHeldThread(state, record.threadId, record.parentChannelId, record.generation, remaining, record.overflow);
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

export function rememberHeldThread(state: ThreadEnrollmentState, threadId: string, binding: ThreadBinding, id: string):
  { evicted: HeldThread | null } | null {
  if (!validId(id) || !validId(binding.channelId) || !validGeneration(binding.generation)) return null;
  return state.transaction(() => {
    const current = state.getBinding(binding.channelId);
    if (!current?.active || current.generation !== binding.generation ||
        state.getBinding(threadId)?.active ||
        state.db.prepare('SELECT 1 FROM thread_enrollments WHERE thread_id=?').get(threadId)) return null;
    const held = readHeldThread(state, threadId);
    const previous = held?.parentChannelId === binding.channelId ? held : null;
    const entries = previous?.entries ?? [];
    const duplicate = entries.some(entry => entry.id === id || (
      entry.generation === binding.generation && entry.throughId !== undefined &&
      BigInt(entry.id) <= BigInt(id) && BigInt(id) <= BigInt(entry.throughId)
    ));
    if (duplicate && !previous?.compacted) return { evicted: null };
    const wasOverflowing = previous?.overflow ?? false;
    const overflow = duplicate ? wasOverflowing : appendHeldEntry(entries, { id, generation: binding.generation }, wasOverflowing);
    const evicted = held ? null : oldestHeldThreadAtCapacity(state, threadId);
    if (evicted) forgetHeldThread(state, evicted);
    writeHeldThread(state, threadId, binding.channelId, binding.generation, entries, overflow);
    return { evicted };
  });
}
