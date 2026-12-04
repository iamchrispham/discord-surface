import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TownHallJournalDependencies, TownHallJournalStateStore } from './types';

const TAG_DOMAIN = 'discord-surface/town-hall-machine/v1';
const TAG_KEY = 'town-hall-machine-tag';
const UNREADABLE_MESSAGE = 'town-hall machine identity is unavailable';
const MISMATCH_MESSAGE = 'town-hall store belongs to another machine';

let cachedMachineId: string | null = null;

function readPlatformMachineId(): string | null {
  if (process.platform === 'darwin') {
    const output = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 });
    return /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(output)?.[1] ?? null;
  }
  if (process.platform === 'linux') {
    const id = readFileSync('/etc/machine-id', 'utf8').trim();
    return /^[0-9a-f]{32}$/.test(id) ? id : null;
  }
  return null;
}

// Only a successful read is cached, so a transient failure is retried on the next call.
export function readOsMachineId(): string | null {
  if (cachedMachineId !== null) return cachedMachineId;
  try {
    cachedMachineId = readPlatformMachineId();
  } catch {
    return null;
  }
  return cachedMachineId;
}

function currentTag(state: TownHallJournalStateStore): string | null {
  let id: unknown;
  try {
    id = state.readMachineId();
  } catch {
    return null;
  }
  if (typeof id !== 'string' || id.length === 0) return null;
  return createHash('sha256').update(JSON.stringify([TAG_DOMAIN, id])).digest('hex');
}

function storedTag(state: TownHallJournalStateStore): string | null {
  const value = state.db.prepare('SELECT value FROM meta WHERE key=?').all(TAG_KEY)[0]?.value;
  return typeof value === 'string' ? value : null;
}

export function machineTagMatches(state: TownHallJournalStateStore): boolean {
  const stored = storedTag(state);
  return stored !== null && stored === currentTag(state);
}

// A store records its machine when it is opened, and a tag already present is never replaced.
export function recordMachineTag(state: TownHallJournalStateStore): void {
  if (storedTag(state) !== null) return;
  const current = currentTag(state);
  if (current === null) return;
  state.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run(TAG_KEY, current);
}

// Runs inside the caller's transaction; records the tag only when the open could not.
export function adoptMachineTag(deps: TownHallJournalDependencies, state: TownHallJournalStateStore): void {
  const current = currentTag(state);
  if (current === null) throw new deps.BindingError(UNREADABLE_MESSAGE);
  const stored = storedTag(state);
  if (stored === null) {
    state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(TAG_KEY, current);
    return;
  }
  if (stored !== current) throw new deps.BindingError(MISMATCH_MESSAGE);
}
