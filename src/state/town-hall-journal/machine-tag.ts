import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { TOWN_HALL_CHILD_REFUSALS, type TownHallJournalDependencies, type TownHallJournalStateStore } from './types';

const TAG_DOMAIN = 'discord-surface/town-hall-machine/v1';
const TAG_KEY = 'town-hall-machine-tag';
const UNREADABLE_MESSAGE = 'town-hall machine identity is unavailable';
const MISMATCH_MESSAGE = 'town-hall store belongs to another machine';
const IOREG = '/usr/sbin/ioreg';
const IOREG_ARGS = ['-rd1', '-c', 'IOPlatformExpertDevice'];
const IOREG_OPTIONS = { encoding: 'utf8', timeout: 5000 } as const;
const MACHINE_ID_FILE = '/etc/machine-id';
const execFileAsync = promisify(execFile);

let cachedMachineId: string | null = null;

const parseMacId = (output: string) => /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(output)?.[1] ?? null;
const parseLinuxId = (output: string) => /^[0-9a-f]{32}$/.test(output.trim()) ? output.trim() : null;

function readPlatformMachineId(): string | null {
  if (process.platform === 'darwin') {
    return parseMacId(execFileSync(IOREG, IOREG_ARGS, IOREG_OPTIONS));
  }
  if (process.platform === 'linux') {
    return parseLinuxId(readFileSync(MACHINE_ID_FILE, 'utf8'));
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

export async function readRetryMachineId(state: TownHallJournalStateStore): Promise<string | null> {
  if (state.readMachineId !== readOsMachineId) {
    try { return await state.readMachineId(); } catch { return null; }
  }
  if (cachedMachineId !== null) return cachedMachineId;
  let id = null;
  try {
    if (process.platform === 'darwin') id = parseMacId((await execFileAsync(IOREG, IOREG_ARGS, IOREG_OPTIONS)).stdout);
    if (process.platform === 'linux') id = parseLinuxId(await readFile(MACHINE_ID_FILE, 'utf8'));
  } catch { return null; }
  if (id !== null) cachedMachineId = id;
  return id;
}

function currentTag(state: TownHallJournalStateStore, machineId?: string | null): string | null {
  let id: unknown = machineId;
  try {
    if (id === undefined) id = state.readMachineId();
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

export function machineTagRefusal(state: TownHallJournalStateStore, machineId?: string | null) {
  const stored = storedTag(state);
  if (stored === null) return TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH;
  const current = currentTag(state, machineId);
  if (current === null) return TOWN_HALL_CHILD_REFUSALS.MACHINE_ID_UNREADABLE;
  return stored === current ? null : TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH;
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
