import { execFile, type ChildProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { stripHiddenCharacters } from '../hidden-characters';
import { CANONICAL_ERROR_CODES, type CanonicalProcessError, type ProcessExecution } from './contracts';

const PRINTABLE_ERROR_CODES = new Set<unknown>(Object.values(CANONICAL_ERROR_CODES));
const ABORT_KILL_GRACE_MS = 5_000;

export function processFailureReason(
  operation: string,
  status: string,
  execution: Pick<ProcessExecution, 'exitCode' | 'signal' | 'error' | 'stderr'>,
): string {
  const reason = exitReason(operation, status, execution);
  const detail = redactedErrorLine(execution.stderr);
  return detail ? `${reason}: ${detail}` : reason;
}

function exitReason(
  operation: string,
  status: string,
  { exitCode, signal, error }: Pick<ProcessExecution, 'exitCode' | 'signal' | 'error'>,
): string {
  // Other process errors may be Node's "Command failed: <command line>", which carries the arguments, paths and stderr.
  if (error && PRINTABLE_ERROR_CODES.has(error.code)) return error.message;
  if (signal) return `${operation} ended by signal ${signal}`;
  if (exitCode !== null) return `${operation} exited with status ${exitCode}`;
  return error?.code ? `${operation} ${status}: ${error.code}` : `${operation} ${status}`;
}

const ERROR_LINE = /^(?:[A-Z]\w*)?Error(?: \[[A-Z0-9_]+\])?: \S/;
const PATH_START = /[\\/]/;
const ERROR_LINE_LIMIT = 160;

function redactedErrorLine(stderr: string): string | null {
  const line = stderr.split(/\r?\n/).find(candidate => ERROR_LINE.test(candidate));
  if (!line) return null;
  // Spaces and quotes inside a path hide where it ends, so nothing from the first slash on is printed.
  const start = line.search(PATH_START);
  const redacted = stripHiddenCharacters(start === -1 ? line : `${line.slice(0, start)}<path>`);
  if (redacted.length <= ERROR_LINE_LIMIT) return redacted;
  // A cut between the two halves of a surrogate pair would leave an unpaired half.
  return `${redacted.slice(0, ERROR_LINE_LIMIT - 3).replace(/[\uD800-\uDBFF]$/, '')}...`;
}

export function processError(error: unknown): CanonicalProcessError | null {
  if (!error) {
    return null;
  }

  const candidate = error as NodeJS.ErrnoException;
  const code = typeof candidate.code === 'string' || typeof candidate.code === 'number'
    ? candidate.code
    : null;
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

function retireAbortedChild(child: ChildProcess, signal: AbortSignal, graceMs: number): void {
  if (child.pid === undefined) return;
  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, graceMs).unref();
  };
  const subscription = signal.aborted ? undefined : addAbortListener(signal, onAbort);
  // execFile can report abort before the OS child exits.
  child.once('exit', () => {
    subscription?.[Symbol.dispose]();
    clearTimeout(timer);
  });
  if (signal.aborted) onAbort();
}

export function executeFile(
  file: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
  input?: string,
  abortKillGraceMs = ABORT_KILL_GRACE_MS,
): Promise<ProcessExecution> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        file,
        [...args],
        {
          env: environment,
          encoding: 'utf8',
          maxBuffer: maxOutputBytes,
          signal,
        },
        (error, stdout, stderr) => {
          const candidate = error as (NodeJS.ErrnoException & {
            signal?: string | null;
          }) | null;
          const numericExitCode = candidate && typeof candidate.code === 'number'
            ? candidate.code
            : error
              ? null
              : 0;

          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            exitCode: numericExitCode,
            signal: candidate?.signal ?? null,
            error: processError(error),
          });
        },
      );
      if (signal) retireAbortedChild(child, signal, abortKillGraceMs);
      if (input !== undefined) {
        // A child that exits before reading closes the pipe; its exit status, not EPIPE, is the outcome.
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }
    } catch (error) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        error: processError(error),
      });
    }
  });
}
