import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode } from './errors';
import { parseFinalAnswer, type FinalAnswer } from './final-answer';
import { TRANSCRIPT_BLOCK_BYTES, readTranscriptBlock, findCodexSessionFile, sessionRoot } from '../native-transcript';
import { defaultTranscriptSearch, type TranscriptBinding, type TranscriptWatch } from './transcript-search';
import type { NativeStateExports, NativeState, PersistedObserverCursor, ObserverCursor, ObserveCodexOptions, CodexObservation, SubmittedObservation, WaitForReplyOptions, WaitForReplyResult } from './contracts';

const { MESSAGE_STATES } = require('../../src/state') as NativeStateExports;

export function sleep(ms: number, signal?: AbortSignal, onWake?: TranscriptWatch['onFileFound']): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout;
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unsubscribe?.();
      resolve();
    };
    const onAbort = () => finish();
    timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    unsubscribe = onWake?.(finish);
  });
}

function cursorTailBytes(cursor: PersistedObserverCursor | null | undefined): Buffer {
  if (typeof cursor?.tailBytes === 'string') {
    try { return Buffer.from(cursor.tailBytes, 'base64'); } catch {}
  }
  return typeof cursor?.tail === 'string' ? Buffer.from(cursor.tail, 'utf8') : Buffer.alloc(0);
}

function readTranscriptTail(fd: number, size: number): Buffer<ArrayBufferLike> {
  const parts: Buffer<ArrayBufferLike>[] = [];
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - TRANSCRIPT_BLOCK_BYTES);
    const bytes = readTranscriptBlock(fd, start, end - start);
    const newline = bytes.lastIndexOf(0x0a);
    parts.push(bytes.subarray(newline + 1));
    if (newline >= 0) break;
    end = start;
  }
  // Copy the suffix; a tiny tail must not keep the last read buffer alive.
  return Buffer.concat(parts.reverse());
}

export async function observeCodexReply(
  nativeId: string,
  cursor: PersistedObserverCursor | null | undefined,
  {
    marker,
    timeoutMs = 120000,
    root = sessionRoot(),
    resolveRoot,
    pollMs = 250,
    signal,
    onCursor,
    continueUntilFinal = false,
    isCurrent,
    readSubmitted,
    transcriptSearch = defaultTranscriptSearch,
    binding
  }: ObserveCodexOptions = {}
): Promise<CodexObservation> {
  if (!marker) throw new Error('Codex observer requires a unique response marker');
  const startedAt = Date.now();
  let offset = Number(cursor?.offset || 0);
  let tailBytes = cursorTailBytes(cursor);
  let since = Number(cursor?.since || startedAt);
  const initialSince = since;
  const normalizeRoot = (value: string | null | undefined): string | null => typeof value === 'string' && value.length > 0 ? path.resolve(value) : null;
  const staticRoot = normalizeRoot(root);
  const currentRoot = (readRoot = resolveRoot) => {
    if (typeof readRoot !== 'function') return staticRoot;
    try { return normalizeRoot(readRoot()) || staticRoot; } catch { return staticRoot; }
  };
  let activeRoot = currentRoot();
  let file = cursor?.file || null;
  if (file && activeRoot) {
    const relative = path.relative(activeRoot, path.resolve(file));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      file = null;
      offset = 0;
      tailBytes = Buffer.alloc(0);
    }
  }
  let watch: TranscriptWatch | undefined;
  const currentCursor = () => ({ file, offset, since, tail: tailBytes.toString('utf8'), tailBytes: tailBytes.toString('base64') });
  const stopped = () => signal?.aborted || (isCurrent && !isCurrent());
  let observation: SubmittedObservation | undefined;
  try {
    while (continueUntilFinal || Date.now() - startedAt < timeoutMs) {
      if (signal?.aborted || (observation ? !observation.submitted || !observation.isCurrent() : stopped())) {
        return { stopped: true, cursor: currentCursor() };
      }
      const observedRoot = observation?.resolveRoot;
      const nextRoot = currentRoot(observedRoot && (() => observedRoot() ?? resolveRoot?.()));
      if (nextRoot !== activeRoot) {
        watch?.release();
        watch = undefined;
        activeRoot = nextRoot;
        file = null;
        offset = 0;
        tailBytes = Buffer.alloc(0);
        since = initialSince;
      }
      if (!file && activeRoot) {
        watch ??= transcriptSearch.follow(nativeId, activeRoot, binding);
        file = watch.file;
      }
      if (file) {
        try {
          const fd = fs.openSync(file, 'r');
          let answer: FinalAnswer | null = null;
          try {
            const end = fs.fstatSync(fd).size;
            if (observation && end !== offset && currentRoot() !== activeRoot) {
              observation = undefined;
              continue;
            }
            const truncated = end < offset;
            const nextSince = truncated ? startedAt : since;
            let position = truncated ? 0 : offset;
            const pending = truncated ? Buffer.alloc(0) : tailBytes;
            let parts = pending.length ? [pending] : [];
            // Hold only the unfinished record; still scan to snapshot EOF after a
            // match so the returned offset and trailing bytes keep their semantics.
            while (position < end) {
              if (stopped()) return { stopped: true, cursor: currentCursor() };
              const bytes = readTranscriptBlock(fd, position, Math.min(TRANSCRIPT_BLOCK_BYTES, end - position));
              position += bytes.length;
              let start = 0;
              for (let newline = bytes.indexOf(0x0a); newline >= 0; newline = bytes.indexOf(0x0a, start)) {
                if (!answer && (parts.length || newline > start)) {
                  const piece = bytes.subarray(start, newline);
                  const line = parts.length ? Buffer.concat([...parts, piece]) : piece;
                  try {
                    const row = JSON.parse(line.toString('utf8'));
                    if (!(Date.parse(row.timestamp || '') < nextSince)) answer = parseFinalAnswer(row, marker);
                  } catch {}
                }
                parts = [];
                start = newline + 1;
              }
              // Own the suffix: do not retain a whole block via a small subarray.
              if (start < bytes.length) parts.push(Buffer.from(bytes.subarray(start)));
            }
            if ((end !== offset || !observation) && stopped()) return { stopped: true, cursor: currentCursor() };
            // Commit only a fully read snapshot. A failed read must not lose bytes.
            offset = end;
            tailBytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
            since = nextSince;
          } finally {
            fs.closeSync(fd);
          }
          if (answer !== null) return { text: answer.text, parts: answer.parts, cursor: currentCursor() };
          onCursor?.(currentCursor());
        } catch (error) {
          const code = errorCode(error);
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            watch?.fileDisappeared(file);
            file = null;
            offset = 0;
            tailBytes = Buffer.alloc(0);
          }
          onCursor?.(currentCursor());
        }
      }
      await sleep(pollMs, signal, file ? undefined : watch?.onFileFound);
      // Retire a moved search root in the same wake as native file discovery.
      observation = file && !signal?.aborted && readSubmitted && (continueUntilFinal || Date.now() - startedAt < timeoutMs)
        ? await readSubmitted() : undefined;
    }
    return { stopped: Boolean(signal?.aborted), cursor: currentCursor() };
  } finally {
    watch?.release();
  }
}

export function readInitialCursor(nativeId: string, root = sessionRoot()): ObserverCursor {
  return cursorForFile(findCodexSessionFile(nativeId, root));
}

export async function readInitialCursorAsync(nativeId: string, root = sessionRoot(), {
  transcriptSearch = defaultTranscriptSearch, signal, binding
}: { transcriptSearch?: typeof defaultTranscriptSearch; signal?: AbortSignal; binding?: TranscriptBinding } = {}): Promise<ObserverCursor | null> {
  const file = await transcriptSearch.probe(nativeId, root, signal, binding);
  return file === undefined ? null : cursorForFile(file);
}

function cursorForFile(file: string | null): ObserverCursor {
  if (!file) return { file: null, offset: 0, since: Date.now(), tail: '' };
  let offset = 0;
  let tailBytes: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      tailBytes = readTranscriptTail(fd, size);
      offset = size;
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return { file, offset, since: Date.now(), tail: tailBytes.toString('utf8'), tailBytes: tailBytes.toString('base64') };
}

export async function waitForReply(state: NativeState, messageId: string, { timeoutMs = 120000, pollMs = 250, signal, continueUntilFinal = false, isCurrent, readSubmitted }: WaitForReplyOptions = {}): Promise<WaitForReplyResult | null> {
  const startedAt = Date.now();
  let observation: SubmittedObservation | undefined;
  while (continueUntilFinal || Date.now() - startedAt < timeoutMs) {
    if (signal?.aborted) return { stopped: true };
    const snapshot = observation?.submitted ? observation : undefined;
    const message = snapshot ? snapshot.readMessage() : state.getMessage(messageId);
    if (!message) return null;
    if (message.state === MESSAGE_STATES.REPLY_READY || message.state === MESSAGE_STATES.REPLIED) return { text: message.replyText };
    if (message.state === MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST) return { stopped: true };
    const current = snapshot?.isCurrent || isCurrent;
    if (current && !current()) return { stopped: true };
    if (message.state === MESSAGE_STATES.UNCERTAIN || message.state === MESSAGE_STATES.REPLY_UNKNOWN) return null;
    await sleep(pollMs, signal);
    if (!signal?.aborted && readSubmitted && (continueUntilFinal || Date.now() - startedAt < timeoutMs)) {
      observation = await readSubmitted();
    }
  }
  return null;
}

