import * as path from 'node:path';
import { findCodexSessionFileAsync, matchesTranscriptFile } from '../native-transcript';
import { TranscriptSearchCapacity } from './transcript-search-capacity';

const { scheduleTimeout, guardListener } = require('../../src/scheduled-callback') as {
  scheduleTimeout: (label: string, callback: () => void, delay: number, logger?: (line: string) => void) => NodeJS.Timeout;
  guardListener: <T, R>(label: string, callback: (value: T) => R, logger?: (line: string) => void) => (value: T) => R | undefined;
};

const FIRST_RETRY_MS = 250;
const MAX_RETRY_MS = 60_000;
const REPORT_AFTER_MS = 60_000;

export interface MissingTranscript {
  provider: 'codex';
  nativeId: string;
  root: string;
  since: number;
  searches: number;
  nextSearchAt: number;
  heldBack?: true;
}

export interface TranscriptBinding {
  channelId: string;
  generation: number;
}

interface Entry {
  nativeId: string;
  root: string;
  watchers: number;
  bindings: Map<string, number>;
  onFound: Set<() => void>;
  file: string | null;
  since: number;
  searches: number;
  delay: number;
  nextSearchAt: number;
  reported: boolean;
  heldBack?: true;
  timer?: NodeJS.Timeout;
  controller?: AbortController;
  searching?: Promise<void>;
}

export interface TranscriptWatch {
  readonly file: string | null;
  readonly firstSearch?: Promise<void>;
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

  private attach(nativeId: string, root: string, binding?: TranscriptBinding): { key: string; entry: Entry; lease: TranscriptWatch } {
    root = path.resolve(root);
    const key = JSON.stringify(['codex', nativeId, root]);
    let existing = this.entries.get(key);
    if (!existing) {
      existing = {
        nativeId, root, watchers: 0, bindings: new Map(), onFound: new Set(), file: null, since: Date.now(), searches: 0,
        delay: FIRST_RETRY_MS, nextSearchAt: 0, reported: false
      };
      if (!this.closed) this.entries.set(key, existing);
    }
    const entry = existing;
    if (binding) {
      const prior = entry.bindings.get(binding.channelId);
      if (prior !== undefined && binding.generation > prior) this.reset(key, entry);
      if (prior === undefined || binding.generation > prior) entry.bindings.set(binding.channelId, binding.generation);
    }
    entry.watchers++;
    if (!this.closed) this.advance(key, entry);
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
    return this.attach(nativeId, root, binding).lease;
  }

  async probe(nativeId: string, root: string, signal?: AbortSignal, binding?: TranscriptBinding): Promise<string | null | undefined> {
    if (signal?.aborted || this.closed) return null;
    root = path.resolve(root);
    if (this.capacity.hasPending(root)) return undefined;
    let hint: DispatchFile | undefined;
    if (binding) {
      hint = this.dispatchFiles.get(binding.channelId);
      if (!hint || hint.generation !== binding.generation || hint.nativeId !== nativeId || hint.root !== root) {
        hint = { nativeId, root, generation: binding.generation, file: null };
        this.dispatchFiles.set(binding.channelId, hint);
      }
      if (hint.file && matchesTranscriptFile(hint.file, nativeId)) return hint.file;
      hint.file = null;
    }
    if (!this.capacity.available(root)) return undefined;
    const { key, entry, lease } = this.attach(nativeId, root, binding);
    if (entry.file && !matchesTranscriptFile(entry.file, nativeId)) lease.fileDisappeared(entry.file);
    if (!entry.file && !entry.searching && entry.timer) this.startSearch(key, entry, false);
    const { controller, searching } = entry;
    const stop = signal && controller ? AbortSignal.any([signal, controller.signal]) : controller?.signal || signal;
    let removeAbortListener: (() => void) | undefined;
    try {
      if (searching && stop && !stop.aborted) {
        const aborted = new Promise<void>(resolve => {
          const onAbort = guardListener('transcript probe abort', () => resolve());
          stop.addEventListener('abort', onAbort, { once: true });
          removeAbortListener = () => stop.removeEventListener('abort', onAbort);
        });
        await Promise.race([searching, aborted]);
      }
      if (stop?.aborted || this.closed) return null;
      const file = lease.file;
      if (hint) hint.file = file;
      return file;
    } finally {
      removeAbortListener?.();
      lease.release();
    }
  }

  private clearFact(key: string, entry: Entry): void {
    if (!entry.reported) return;
    entry.reported = false;
    this.removeFact(key);
  }

  private publishFact(key: string, entry: Entry): void {
    this.forgetFactRemoval(key);
    entry.reported = true;
    const { nativeId, root, since, searches, nextSearchAt, heldBack } = entry;
    this.report({
      key,
      fact: { provider: 'codex', nativeId, root, since, searches, nextSearchAt, ...(heldBack && { heldBack }) }
    });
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
    const controller = entry.controller;
    entry.controller = undefined;
    entry.searching = undefined;
    controller?.abort();
    entry.file = null;
    entry.since = Date.now();
    entry.searches = 0;
    entry.delay = FIRST_RETRY_MS;
    entry.nextSearchAt = 0;
    entry.heldBack = undefined;
    this.clearFact(key, entry);
  }

  private retire(key: string, entry: Entry): void {
    this.reset(key, entry);
    entry.bindings.clear();
    entry.onFound.clear();
    this.entries.delete(key);
  }

  private startSearch(key: string, entry: Entry, updateSchedule: boolean): void {
    const controller = new AbortController();
    const { nativeId, root } = entry;
    const pending = this.capacity.start(root, nativeId, () => {
      if (controller.signal.aborted) return Promise.resolve(null);
      entry.searches++;
      if (entry.heldBack) {
        entry.heldBack = undefined;
        this.publishFact(key, entry);
      }
      return this.find(nativeId, root, controller.signal);
    });
    if (!pending) {
      if (updateSchedule) this.scheduleRetry(entry);
      entry.heldBack = true;
      this.publishFact(key, entry);
      this.advance(key, entry);
      return;
    }
    if (this.pendingFactRemovals.has(key)) this.removeFact(key);
    entry.controller = controller;
    let abort: () => void;
    const result = new Promise<string | null>(resolve => {
      abort = () => resolve(null);
      controller.signal.addEventListener('abort', abort, { once: true });
      pending.then(resolve, abort);
    });
    entry.searching = result
      .then(file => {
        controller.signal.removeEventListener('abort', abort);
        if (entry.controller !== controller) return;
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
        this.advance(key, entry, true);
      });
  }

  private scheduleRetry(entry: Entry): void {
    entry.nextSearchAt = Date.now() + entry.delay;
    entry.delay = Math.min(entry.delay * 2, MAX_RETRY_MS);
  }

  private advance(key: string, entry: Entry, updateFact = false): void {
    if (entry.timer || entry.searching || entry.file) return;
    const now = Date.now();
    const reportAt = entry.since + REPORT_AFTER_MS + 1;
    if (now >= reportAt && (!entry.reported || updateFact)) this.publishFact(key, entry);
    if (now >= entry.nextSearchAt) {
      this.startSearch(key, entry, true);
      return;
    }
    const due = entry.reported ? entry.nextSearchAt : Math.min(reportAt, entry.nextSearchAt);
    entry.timer = scheduleTimeout('transcript search', () => {
      entry.timer = undefined;
      this.advance(key, entry);
    }, due - now);
    entry.timer.unref();
  }

  close(): void {
    this.closed = true;
    this.dispatchFiles.clear();
    if (this.factRemovalTimer) clearTimeout(this.factRemovalTimer);
    this.factRemovalTimer = undefined;
    for (const [key, entry] of this.entries) this.retire(key, entry);
    for (const key of this.pendingFactRemovals) this.removeFact(key);
    this.pendingFactRemovals.clear();
  }
}

export const defaultTranscriptSearch = new TranscriptSearch();
