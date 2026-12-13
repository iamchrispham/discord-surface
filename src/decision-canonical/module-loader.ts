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

function displayModulePath(executable: string): string {
  return JSON.stringify(executable).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
    character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

export class QuestionModuleChangedError extends CanonicalRouteError {
  readonly displayedPath: string;

  constructor(executable: string) {
    const displayedPath = displayModulePath(executable);
    super(`Question module at ${displayedPath} changed after the route was checked.`);
    this.displayedPath = displayedPath;
  }
}

export function moduleLoadError(executable: string, stderr: string): CanonicalRouteError | null {
  const lines = stderr.split(/\r?\n/);
  const reason = Object.values(FAILURE).find(value => lines.includes(FAILURE_PREFIX + value));
  if (!reason) return null;
  if (reason === FAILURE.CHANGED) return moduleChangedError(executable);
  return new CanonicalRouteError(
    `Question module unavailable at ${displayModulePath(executable)} (${reason}). Install the question module separately at ${DEFAULT_MODULE}, or pass --canonical-cli /path/to/tg-canonical.mjs to decision-present.`,
  );
}

export function moduleChangedError(executable: string): QuestionModuleChangedError {
  return new QuestionModuleChangedError(executable);
}
