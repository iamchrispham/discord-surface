import { execFile } from 'node:child_process';
import { CANONICAL_ERROR_CODES, type CanonicalProcessError, type ProcessExecution } from './contracts';

const PRINTABLE_ERROR_CODES = new Set<unknown>(Object.values(CANONICAL_ERROR_CODES));

export function processFailureReason(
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

export function executeFile(
  file: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
  input?: string,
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
