import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { asNativeError, errorCode } from './errors';
import { DISPATCH_STATUSES } from './contracts';
import type { CodexQueueSubmission, CodexRunOptions, CodexRunResult } from './contracts';

// The message travels on stdin, so the argv stays fixed and nothing secret reaches the process list.
const APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://'] as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 2_000;
const MAX_LINE_CHARS = 1024 * 1024;
const INITIALIZE_ID = 1;
const QUEUE_ID = 2;

interface RpcError {
  code?: unknown;
  message?: unknown;
}

interface RpcMessage {
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: RpcError;
}

// `noAnswer` marks an app server that failed to start, exited or timed out before replying, as opposed to one that refused.
function notSubmitted(error: unknown, noAnswer = false): CodexRunResult {
  return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error), ...(noAnswer ? { noAnswer } : {}) };
}

function lastingSpawnFailure(error: unknown): CodexRunResult | undefined {
  const code = errorCode(error);
  let fix;
  switch (code) {
    case 'ENOENT':
      fix = 'Make the executable available on the Gateway PATH and check that its interpreter and the session workspace exist';
      break;
    case 'EACCES':
      fix = 'Give the Gateway permission to run the executable and access the session workspace';
      break;
    case 'ENOTDIR':
      fix = 'Correct the executable or workspace path so its parent components are directories';
      break;
    default:
      return;
  }
  const cause = asNativeError(error);
  const detail = Object.assign(new Error(`${cause.message}. ${fix}.`, { cause }), { code });
  return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: detail, noAnswer: true, appServerStartFailed: true };
}

function stoppedBeforeWrite(message: string): CodexRunResult {
  return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error(message), stopped: true };
}

// A parsed error reply to our own request id: the server answered and queued nothing.
function refused(method: 'initialize' | 'thread/queue/add', error: RpcError): CodexRunResult {
  return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error(`Codex ${method} failed (${String(error.code)}): ${String(error.message)}`),
    refused: true, ...(method === 'initialize' ? { beforeWrite: true } : {}) };
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch {}
}

export function runCodex(command: string, submission: CodexQueueSubmission, options: CodexRunOptions = {}): Promise<CodexRunResult> {
  return new Promise<CodexRunResult>((resolve, reject) => {
    if (options.signal?.aborted) return resolve(stoppedBeforeWrite('Codex queue stopped before the app server started'));
    // A launch that fails before a child exists is a result only for a caller that reports lasting failures, and an error for any other.
    const launchFailed = (error: unknown) => options.reportLastingSpawnFailure
      ? resolve(lastingSpawnFailure(error) || notSubmitted(error, true))
      : reject(error);
    let child;
    try {
      child = spawn(command, APP_SERVER_ARGS, { cwd: options.cwd, env: options.env || process.env, detached: true });
    } catch (error) {
      // Some launch errors are thrown before spawn returns a child.
      return launchFailed(error);
    }
    // Out of descriptors, Node returns a child with no pipes and reports the error on the next tick.
    if (!child.stdin) {
      child.once('error', launchFailed);
      return;
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // Once the queue request is on stdin, only a reply can say whether it was queued.
    let written = false;
    let outcome: CodexRunResult | null = null;
    let buffer = '';
    let lastStderrLine = '';
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;

    const settle = (result: CodexRunResult, stop: NodeJS.Signals | null) => {
      if (outcome) return;
      outcome = result;
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', onAbort);
      child.stdin.end();
      if (!closed && child.pid !== undefined) {
        if (stop) signalGroup(child.pid, stop);
        killTimer = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), EXIT_GRACE_MS);
        killTimer.unref();
      }
      resolve(result);
    };
    const fail = (error: unknown, noAnswer = false) => settle(
      written ? { status: DISPATCH_STATUSES.UNCERTAIN, error: asNativeError(error) } : notSubmitted(error, noAnswer),
      'SIGTERM'
    );
    const onAbort = () => written ? fail(new Error('Codex queue stopped')) : settle(stoppedBeforeWrite('Codex queue stopped'), 'SIGTERM');
    const deadline = setTimeout(() => fail(new Error(`Codex app server did not reply within ${timeoutMs} ms`), true), timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const onMessage = (message: RpcMessage) => {
      if (outcome || message.method !== undefined) return;
      if (message.id === INITIALIZE_ID && !written) {
        if (message.error) return settle(refused('initialize', message.error), 'SIGTERM');
        send({ method: 'initialized' });
        send({
          id: QUEUE_ID,
          method: 'thread/queue/add',
          params: {
            threadId: submission.threadId,
            input: [{ type: 'text', text: submission.text, text_elements: [] }],
            clientUserMessageId: randomUUID()
          }
        });
        written = true;
      } else if (message.id === QUEUE_ID && written) {
        // An error reply is definite: the server refused before anything was queued.
        settle(message.error ? refused('thread/queue/add', message.error) : { status: DISPATCH_STATUSES.SUBMITTED }, null);
      }
    };

    child.once('error', error => {
      const result = options.reportLastingSpawnFailure && child.pid === undefined && lastingSpawnFailure(error);
      if (result) settle(result, null);
      else fail(error, true);
    });
    // After close the group id may be reused, so no signal goes out after it.
    child.once('close', () => { closed = true; clearTimeout(killTimer); });
    child.stdin.on('error', error => fail(error, true));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const line = chunk.trim().split('\n').pop();
      if (line) lastStderrLine = line.slice(0, 200);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: unknown;
        try { message = JSON.parse(line); } catch { continue; }
        if (message && typeof message === 'object') onMessage(message as RpcMessage);
      }
      if (buffer.length > MAX_LINE_CHARS) fail(new Error('Codex app server sent an oversized line'));
    });
    child.stdout.once('end', () => fail(new Error(`Codex app server closed before replying${lastStderrLine ? `: ${lastStderrLine}` : ''}`), true));
    send({
      id: INITIALIZE_ID,
      method: 'initialize',
      params: { clientInfo: { name: 'discord-surface', version: '1' }, capabilities: { experimentalApi: true } }
    });
  });
}
