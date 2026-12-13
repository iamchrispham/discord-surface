import type { SqlRow, ThreadBinding, ThreadEnrollmentState } from './contracts';

const KEY_PREFIX = 'held-thread:';
const KEY_PATTERN = `${KEY_PREFIX}*`;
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

function decode(row: SqlRow | undefined): HeldThread | null {
  if (typeof row?.key !== 'string' || typeof row.value !== 'string') return null;
  const record = JSON.parse(row.value) as Omit<HeldThread, 'value' | 'threadId'>;
  return { ...record, threadId: row.key.slice(KEY_PREFIX.length), value: row.value };
}

export function readHeldThread({ db }: Store, threadId: string): HeldThread | null {
  return decode(db.prepare('SELECT key, value FROM meta WHERE key=?').get(KEY_PREFIX + threadId));
}

export function listHeldThreads({ db }: Store): HeldThread[] {
  return db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(KEY_PATTERN)
    .map(row => decode(row)).filter(record => record !== null);
}

export function clearHeldThread({ db }: Store, threadId: string): void {
  db.prepare('DELETE FROM meta WHERE key=?').run(KEY_PREFIX + threadId);
}

export function forgetHeldThread({ db }: Store, record: HeldThread): void {
  db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(KEY_PREFIX + record.threadId, record.value);
}

export function clearHeldThreadsForParent(state: Store, parentChannelId: string): void {
  for (const record of listHeldThreads(state)) {
    if (record.parentChannelId === parentChannelId) clearHeldThread(state, record.threadId);
  }
}

export function rememberHeldThread(state: ThreadEnrollmentState, threadId: string, binding: ThreadBinding, id: string): boolean {
  return state.transaction(() => {
    const current = state.getBinding(binding.channelId);
    if (!current?.active || current.generation !== binding.generation ||
        state.getBinding(threadId)?.active ||
        state.db.prepare('SELECT 1 FROM thread_enrollments WHERE thread_id=?').get(threadId)) return true;
    const held = readHeldThread(state, threadId);
    if (!held) {
      const { count } = state.db.prepare('SELECT COUNT(*) AS count FROM meta WHERE key GLOB ?').get(KEY_PATTERN)!;
      if (Number(count) >= HELD_THREAD_LIMIT) return false;
    }
    const previous = held?.parentChannelId === binding.channelId ? held : null;
    const earliest = previous && BigInt(previous.earliest) < BigInt(id) ? previous.earliest : id;
    const latest = previous && BigInt(previous.latest) > BigInt(id) ? previous.latest : id;
    if (previous?.earliest === earliest && previous.latest === latest && previous.generation === binding.generation) return true;
    state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(KEY_PREFIX + threadId, JSON.stringify({
      parentChannelId: binding.channelId, generation: binding.generation, earliest, latest
    }));
    return true;
  });
}
