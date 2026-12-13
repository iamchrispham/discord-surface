import { CanonicalRouteError } from './contracts';

const DEFAULT_MODULE = '~/.claude/skills/phone-notify/scripts/tg-canonical.mjs';
const FAILURE_PREFIX = 'DISCORD_SURFACE_QUESTION_MODULE:';
const FAILURE = {
  MISSING: 'file not found',
  NOT_FILE: 'expected a regular file',
  UNREADABLE: 'file could not be read',
  IMPORT: 'module could not be loaded',
  STATE_ROOT: 'missing the resolveStateRoot function',
  PATHS: 'missing the canonicalPathsFor function',
  CHANGED: 'file changed after the route was checked',
} as const;

export const MODULE_LOADER_SCRIPT = `
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const failure = ${JSON.stringify(FAILURE)};
function moduleFailure(reason) {
  process.stderr.write(${JSON.stringify(FAILURE_PREFIX)} + reason + '\\n');
  process.exit(1);
}

function inspectEntry(executable) {
  try {
    const entry = realpathSync(executable);
    const file = statSync(entry, { bigint: true });
    if (!file.isFile()) moduleFailure(failure.NOT_FILE);
    accessSync(entry, constants.R_OK);
    const identity = JSON.stringify([entry, file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size].map(String));
    return { entry, identity };
  } catch (error) {
    moduleFailure(['ENOENT', 'ENOTDIR'].includes(error?.code) ? failure.MISSING : failure.UNREADABLE);
  }
}

function verifyEntry(executable, expected) {
  const current = inspectEntry(executable);
  if (current.identity !== expected) moduleFailure(failure.CHANGED);
  return current.entry;
}

async function loadOwner(url) {
  try {
    return await import(url);
  } catch {
    moduleFailure(failure.IMPORT);
  }
}
`;

function unavailable(executable: string, reason: string): CanonicalRouteError {
  const displayedPath = JSON.stringify(executable).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
    character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
  if (reason === FAILURE.CHANGED) {
    return new CanonicalRouteError(
      `Question module at ${displayedPath} changed while the question was being prepared. Run the command again.`,
    );
  }
  return new CanonicalRouteError(
    `Question module unavailable at ${displayedPath} (${reason}). Install the question module separately at ${DEFAULT_MODULE}, or pass --canonical-cli /path/to/tg-canonical.mjs to decision-present.`,
  );
}

export function moduleLoadError(executable: string, stderr: string): CanonicalRouteError | null {
  const lines = stderr.split(/\r?\n/);
  const reason = Object.values(FAILURE).find(value => lines.includes(FAILURE_PREFIX + value));
  return reason ? unavailable(executable, reason) : null;
}

export function moduleChangedError(executable: string): CanonicalRouteError {
  return unavailable(executable, FAILURE.CHANGED);
}
