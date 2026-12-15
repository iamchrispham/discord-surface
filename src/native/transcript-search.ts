import * as path from 'node:path';
import { findCodexSessionFileAsync, matchesTranscriptFile } from '../native-transcript';
import { TranscriptSearchCapacity, type TranscriptSearchBlock } from './transcript-search-capacity';

const { scheduleTimeout, guardListener } = require('../../src/scheduled-callback') as {
  scheduleTimeout: (label: string, callback: () => void, delay: number, logger?: (line: string) => void) => NodeJS.Timeout;
  guardListener: <T, R>(label: string, callback: (value: T) => R, logger?: (line: string) => void) => (value: T) => R | undefined;
};

const FIRST_RETRY_MS = 250;
const MAX_RETRY_MS = 60_000;
const REPORT_AFTER_MS = 60_000;
const REFRESH_PENDING_AFTER_MS = 5_000;
const DISPATCH_SEARCH_TIMEOUT_MS = 5_000;

export class TranscriptSearchTimeout extends Error {
  constructor() {
    super('Transcript search did not finish within five seconds');
  }
}

export interface MissingTranscript {
  provider: 'codex';
  nativeId: string;
  root: string;
  since: number;
  searches: number;
  nextSearchAt: number | null;
  blockedBy?: TranscriptSearchBlock;
}

export interface TranscriptBinding {
  channelId: string;
  generation: number;
}

interface Entry {
  nativeId: string;
  root: string;
  watchers: number;
  observers: number;
  bindings: Map<string, number>;
  onFound: Set<() => void>;
  file: string | null;
  since: number;
  searches: number;
  delay: number;
  nextSearchAt: number;
  reported: boolean;
  generationLifetime: AbortController;
  leaveLine?: () => void;
  timer?: NodeJS.Timeout;
  reportTimer?: NodeJS.Timeout;
  pendingReportTimer?: NodeJS.Timeout;
  controller?: AbortController;
  searching?: Promise<string | null>;
}

export interface TranscriptWatch {
  readonly file: string | null;
  readonly firstSearch?: Promise<string | null>;
  onFileFound(wake: () => void): () => void;
  release(): void;
  fileDisappeared(file: string): void;
}

interface DispatchFile {
  nativeId: string;
  root: string;
  generation: number;
  file: string | null;
}

export class TranscriptSearch {
  private readonly entries = new Map<string, Entry>();
  private readonly dispatchFiles = new Map<string, DispatchFile>();
  private readonly pendingFactRemovals = new Set<string>();
  private readonly capacity = new TranscriptSearchCapacity();
  private readonly lifetime = new AbortController();
  private factRemovalTimer?: NodeJS.Timeout;
  private closed = false;
  private readonly report: (value: { key: string; fact: MissingTranscript | null }) => boolean | undefined;

  constructor({
    find = findCodexSessionFileAsync,
    onMissing = () => {},
    logger
  }: {
    find?: typeof findCodexSessionFileAsync;
    onMissing?: (key: string, fact: MissingTranscript | null) => void;
    logger?: (line: string) => void;
  } = {}) {
    this.find = find;
    this.report = guardListener('missing transcript status', ({ key, fact }) => {
      onMissing(key, fact);
      return true;
    }, logger);
  }

  private readonly find: typeof findCodexSessionFileAsync;

  private attach(nativeId: string, root: string, binding: TranscriptBinding | undefined, observing: boolean): { key: string; entry: Entry; lease: TranscriptWatch } {
    root = path.resolve(root);
    const key = JSON.stringify(['codex', nativeId, root]);
    let existing = this.entries.get(key);
    if (!existing) {
      existing = {
        nativeId, root, watchers: 0, observers: 0, bindings: new Map(), onFound: new Set(), file: null,
        since: Date.now(), searches: 0, delay: FIRST_RETRY_MS, nextSearchAt: 0, reported: false,
        generationLifetime: new AbortController()
      };
      if (!this.closed) this.entries.set(key, existing);
    }
    const entry = existing;
    if (binding) {
      const prior = entry.bindings.get(binding.channelId);
      if (prior !== undefined && binding.generation > prior) {
        entry.generationLifetime.abort();
        entry.generationLifetime = new AbortController();
        this.reset(key, entry);
      }
      if (prior === undefined || binding.generation > prior) entry.bindings.set(binding.channelId, binding.generation);
    }
    entry.watchers++;
    if (observing && ++entry.observers === 1) entry.since = Date.now();
    if (observing && !this.closed) this.advance(key, entry);
    let released = false;
    return {
      key,
      entry,
      lease: {
        get file() { return entry.file; },
        firstSearch: entry.searching,
        onFileFound: wake => {
          entry.onFound.add(wake);
          return () => { entry.onFound.delete(wake); };
        },
        release: () => {
          if (released) return;
          released = true;
          if (observing && --entry.observers === 0) {
            entry.leaveLine?.();
            entry.leaveLine = undefined;
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = undefined;
            this.clearFact(key, entry);
          }
          if (--entry.watchers === 0 && this.entries.get(key) === entry) this.retire(key, entry);
        },
        fileDisappeared: file => {
          if (!released && !this.closed && entry.file === file) {
            this.reset(key, entry);
            this.advance(key, entry);
          }
        }
      }
    };
  }

  follow(nativeId: string, root: string, binding?: TranscriptBinding): TranscriptWatch {
    return this.attach(nativeId, root, binding, true).lease;
  }

  async probe(nativeId: string, root: string, signal?: AbortSignal, binding?: TranscriptBinding): Promise<string | null | undefined> {
    if (this.closed) return undefined;
    if (signal?.aborted) return null;
    root = path.resolve(root);
    const waited = !this.capacity.available(root);
    let hint: DispatchFile | undefined;
    if (binding) {
      hint = this.dispatchFiles.get(binding.channelId);
      if (!hint || hint.generation !== binding.generation || hint.nativeId !== nativeId || hint.root !== root) {
        hint = { nativeId, root, generation: binding.generation, file: null };
        this.dispatchFiles.set(binding.channelId, hint);
      }
      if (!this.capacity.isFolderBusy(root) && hint.file && matchesTranscriptFile(hint.file, nativeId)) return hint.file;
      hint.file = null;
    }
    const { key, entry, lease } = this.attach(nativeId, root, binding, false);
    const deadline = new AbortController();
    const timer = scheduleTimeout('dispatch transcript deadline', () => {
      deadline.abort(new TranscriptSearchTimeout());
    }, DISPATCH_SEARCH_TIMEOUT_MS);
    timer.unref();
    const signals = [this.lifetime.signal, entry.generationLifetime.signal, deadline.signal];
    if (signal) signals.push(signal);
    const stop = AbortSignal.any(signals);
    let removeAbortListener: (() => void) | undefined;
    try {
      const file = await new Promise<string | null | undefined>((resolve, reject) => {
        if (stop.aborted) return resolve(undefined);
        let leaveLine: (() => void) | undefined;
        const onAbort = guardListener('transcript probe abort', () => {
          leaveLine?.();
          if (deadline.signal.aborted) return reject(deadline.signal.reason);
          resolve(!leaveLine && signal?.aborted && !this.closed ? null : undefined);
        });
        stop.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => stop.removeEventListener('abort', onAbort);
        leaveLine = this.capacity.whenAvailable(root, () => {
          leaveLine = undefined;
          if (entry.file && !waited) {
            if (matchesTranscriptFile(entry.file, nativeId)) return resolve(entry.file);
            this.reset(key, entry);
          }
          entry.leaveLine?.();
          entry.leaveLine = undefined;
          this.startSearch(key, entry, !entry.timer && Date.now() >= entry.nextSearchAt).then(resolve, reject);
        });
      });
      if (this.closed) return undefined;
      if (stop.aborted) return signal?.aborted && file !== undefined ? null : undefined;
      if (hint && file !== undefined) hint.file = file;
      return file;
    } finally {
      clearTimeout(timer);
      removeAbortListener?.();
      lease.release();
    }
  }

  private clearFact(key: string, entry: Entry): void {
    if (entry.reportTimer) clearTimeout(entry.reportTimer);
    entry.reportTimer = undefined;
    this.cancelPendingReport(entry);
    if (!entry.reported) return;
    entry.reported = false;
    this.removeFact(key);
  }

  private publishFact(key: string, entry: Entry): void {
    this.forgetFactRemoval(key);
    entry.reported = true;
    const { nativeId, root, since, searches, nextSearchAt, searching, leaveLine } = entry;
    const waiting = searching || leaveLine;
    const blockedBy = waiting ? this.capacity.blockage(root) : undefined;
    this.report({
      key,
      fact: { provider: 'codex', nativeId, root, since, searches, nextSearchAt: waiting ? null : nextSearchAt,
        ...(blockedBy && { blockedBy }) }
    });
  }

  private scheduleReport(key: string, entry: Entry): void {
    if (!entry.observers || entry.file || entry.reported || entry.reportTimer) return;
    entry.reportTimer = scheduleTimeout('missing transcript report', () => {
      entry.reportTimer = undefined;
      this.publishFact(key, entry);
    }, Math.max(0, entry.since + REPORT_AFTER_MS - Date.now()));
    entry.reportTimer.unref();
  }

  private cancelPendingReport(entry: Entry): void {
    if (entry.pendingReportTimer) clearTimeout(entry.pendingReportTimer);
    entry.pendingReportTimer = undefined;
  }

  private schedulePendingReport(key: string, entry: Entry): void {
    if (!entry.reported || entry.pendingReportTimer) return;
    entry.pendingReportTimer = scheduleTimeout('pending transcript report', () => {
      entry.pendingReportTimer = undefined;
      this.publishFact(key, entry);
    }, REFRESH_PENDING_AFTER_MS);
    entry.pendingReportTimer.unref();
  }

  private removeFact(key: string): void {
    if (this.report({ key, fact: null })) {
      this.forgetFactRemoval(key);
    } else {
      this.pendingFactRemovals.add(key);
      if (!this.closed && !this.factRemovalTimer) {
        this.factRemovalTimer = scheduleTimeout('missing transcript cleanup', () => {
          this.factRemovalTimer = undefined;
          for (const pending of this.pendingFactRemovals) this.removeFact(pending);
        }, MAX_RETRY_MS);
        this.factRemovalTimer.unref();
      }
    }
  }

  private forgetFactRemoval(key: string): void {
    this.pendingFactRemovals.delete(key);
    if (this.pendingFactRemovals.size || !this.factRemovalTimer) return;
    clearTimeout(this.factRemovalTimer);
    this.factRemovalTimer = undefined;
  }

  private reset(key: string, entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.leaveLine?.();
    entry.leaveLine = undefined;
    const controller = entry.controller;
    entry.controller = undefined;
    entry.searching = undefined;
    controller?.abort();
    entry.file = null;
    entry.since = Date.now();
    entry.searches = 0;
    entry.delay = FIRST_RETRY_MS;
    entry.nextSearchAt = 0;
    this.clearFact(key, entry);
  }

  private retire(key: string, entry: Entry): void {
    this.reset(key, entry);
    entry.bindings.clear();
    entry.onFound.clear();
    this.entries.delete(key);
  }

  private startSearch(key: string, entry: Entry, updateSchedule: boolean): Promise<string | null> {
    const controller = new AbortController();
    const { nativeId, root } = entry;
    let resolve!: (file: string | null) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<string | null>((done, failed) => { resolve = done; reject = failed; });
    const abort = guardListener('transcript search abort', () => resolve(null));
    this.capacity.start(root, nativeId, () => {
      if (controller.signal.aborted) return Promise.resolve(null);
      entry.searches++;
      return this.find(nativeId, root, controller.signal);
    }, file => {
      controller.signal.removeEventListener('abort', abort);
      try {
        if (entry.controller === controller) this.settleSearch(key, entry, file, updateSchedule);
        resolve(file);
      } catch (error) {
        reject(error);
      }
    });
    if (this.pendingFactRemovals.has(key)) this.removeFact(key);
    entry.controller = controller;
    entry.searching = promise;
    controller.signal.addEventListener('abort', abort, { once: true });
    this.schedulePendingReport(key, entry);
    return promise;
  }

  private settleSearch(key: string, entry: Entry, file: string | null, updateSchedule: boolean): void {
    this.cancelPendingReport(entry);
    entry.controller = undefined;
    entry.searching = undefined;
    entry.file = file;
    if (file) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      this.clearFact(key, entry);
      for (const wake of entry.onFound) wake();
      return;
    }
    if (updateSchedule) this.scheduleRetry(entry);
    if (entry.reported) this.publishFact(key, entry);
    this.advance(key, entry);
  }

  private scheduleRetry(entry: Entry): void {
    entry.nextSearchAt = Date.now() + entry.delay;
    entry.delay = Math.min(entry.delay * 2, MAX_RETRY_MS);
  }

  private advance(key: string, entry: Entry): void {
    if (!entry.observers) return;
    this.scheduleReport(key, entry);
    if (entry.timer || entry.searching || entry.file || entry.leaveLine) return;
    const now = Date.now();
    if (now >= entry.nextSearchAt) {
      entry.leaveLine = this.capacity.whenAvailable(entry.root, () => {
        entry.leaveLine = undefined;
        this.startSearch(key, entry, true);
      });
      if (entry.leaveLine) this.schedulePendingReport(key, entry);
      return;
    }
    entry.timer = scheduleTimeout('transcript search', () => {
      entry.timer = undefined;
      this.advance(key, entry);
    }, entry.nextSearchAt - now);
    entry.timer.unref();
  }

  close(): void {
    this.closed = true;
    this.lifetime.abort();
    this.dispatchFiles.clear();
    if (this.factRemovalTimer) clearTimeout(this.factRemovalTimer);
    this.factRemovalTimer = undefined;
    for (const [key, entry] of this.entries) this.retire(key, entry);
    for (const key of this.pendingFactRemovals) this.removeFact(key);
    this.pendingFactRemovals.clear();
  }
}

export const defaultTranscriptSearch = new TranscriptSearch();
