import type { SqlRow, ThreadBinding, ThreadEnrollmentState } from './contracts';

const KEY_PREFIX = 'held-thread:';
const KEY_PATTERN = `${KEY_PREFIX}*`;
const DECIMAL_ID = /^\d+$/;
export const HELD_THREAD_LIMIT = 100;

interface HeldThread {
  threadId: string;
  parentChannelId: string;
  generation: number;
  earliest: string;
  latest: string;
  value: string;
}

type Store = Pick<ThreadEnrollmentState, 'db'>;

function parseRecord(threadId: string, value: unknown): HeldThread | null {
  if (!threadId || typeof value !== 'string') return null;
  let record: Partial<HeldThread> | null;
  try { record = JSON.parse(value); }
  catch { return null; }
  if (!record || typeof record !== 'object') return null;
  const { parentChannelId, generation, earliest, latest } = record;
  if (typeof parentChannelId !== 'string' || !parentChannelId ||
      typeof generation !== 'number' || !Number.isInteger(generation) ||
      typeof earliest !== 'string' || !DECIMAL_ID.test(earliest) ||
      typeof latest !== 'string' || !DECIMAL_ID.test(latest) || BigInt(earliest) > BigInt(latest)) return null;
  return { threadId, parentChannelId, generation, earliest, latest, value };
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
    const earliest = previous && BigInt(previous.earliest) < BigInt(id) ? previous.earliest : id;
    const latest = previous && BigInt(previous.latest) > BigInt(id) ? previous.latest : id;
    if (previous?.earliest === earliest && previous.latest === latest && previous.generation === binding.generation) return null;
    const evicted = held ? null : oldestHeldThreadAtCapacity(state, threadId);
    if (evicted) forgetHeldThread(state, evicted);
    state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(KEY_PREFIX + threadId, JSON.stringify({
      parentChannelId: binding.channelId, generation: binding.generation, earliest, latest
    }));
    return evicted;
  });
}
