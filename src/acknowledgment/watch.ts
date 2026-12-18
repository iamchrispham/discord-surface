import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AcknowledgmentWatchOptions, AcknowledgmentWatch } from './contracts';
import { ACK_OUTCOMES, MESSAGE_STATES, REPLY_READY_RECEIPTS, StateCorruptError } from './constants';
import {
  currentReplyReadyMessages,
  hasAcknowledgmentReceipt,
  isAcknowledgmentPending,
  isRecord,
  latestAcknowledgmentOutcome,
  latestAcknowledgmentOutcomes,
  latestReceiptId,
  parseReceiptDetail,
  pendingAcknowledgments,
  property,
  receiptRowsAfter,
  retryableUnknown
} from './receipts';
import { createAcknowledgmentDelivery, expireUnwindowedRetry } from './delivery';

const { safeLogger } = require('../../src/scheduled-callback') as {
  safeLogger: (logger: (line: string) => void) => (line: string) => void;
};

// Node runs a setTimeout longer than this after 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;
const ACK_WATCH_SETTLE_MS = 50;
const ACK_DRAIN_MAX_BACKOFF_MS = 60_000;

export function watchAcknowledgments({ state, send, deliver = createAcknowledgmentDelivery({ state, send }), onAcknowledged = null,
  receiptObserver, checkOverdue = null, logger: log = () => {}, watchFactory = fs.watch, rearmMs = 1000 }: AcknowledgmentWatchOptions): AcknowledgmentWatch {
  const logger = safeLogger(log);
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let timerDueAt: number | null = null;
  let overdueAt: number | null = null;
  let running: Promise<void> | null = null;
  let dirty = false;
  let receiptCursor: number | null = null;
  let drainFailures = 0;
  let backoffUntil = 0;
  const retryAtByMessage = new Map<string, number>();
  // The cursor is already past these, so a failed drain holds them here for the next one. Value: wake only.
  const unfinished = new Map<string, boolean>();
  const notified = new Set<string>();
  function notifyAcknowledged(messageId: string): void {
    if (!onAcknowledged || notified.has(messageId) || !hasAcknowledgmentReceipt(state, messageId)) return;
    notified.add(messageId);
    Promise.resolve().then(() => onAcknowledged(messageId))
      .then(() => {})
      .catch(error => logger(`native acknowledgment resume failed: ${String(property(error, 'message'))}`))
      .finally(() => {
        if (closed || !state.db) return;
        try {
          const detail = latestAcknowledgmentOutcome(state, messageId);
          if (isRecord(detail) && (detail.outcome !== ACK_OUTCOMES.UNKNOWN || detail.terminal)) notified.delete(messageId);
        } catch (error: unknown) {
          logger(`native acknowledgment resume failed: ${String(property(error, 'message'))}`);
        }
      });
  }

  function rememberRetryAt(messageId: string): void {
    trackRetry(messageId, latestAcknowledgmentOutcome(state, messageId));
  }

  function trackRetry(messageId: string, detail: unknown): void {
    if (retryableUnknown(detail) && !expireUnwindowedRetry(state, messageId, detail)) retryAtByMessage.set(messageId, detail.retryAt);
    else retryAtByMessage.delete(messageId);
  }

  function nextRetryAt(): number | null {
    let next: number | null = null;
    for (const retryAt of retryAtByMessage.values()) {
      if (next === null || retryAt < next) next = retryAt;
    }
    return next;
  }

  function initialPending(now: number): { ids: string[]; wakeOnly: Set<string> } {
    const watermark = latestReceiptId(state);
    const ids = pendingAcknowledgments(state, now, watermark);
    const wakeOnly = new Set<string>();
    for (const messageId of currentReplyReadyMessages(state, watermark)) {
      notified.delete(messageId);
      if (ids.includes(messageId)) continue;
      ids.push(messageId);
      wakeOnly.add(messageId);
    }
    for (const row of latestAcknowledgmentOutcomes(state)) trackRetry(row.discord_id, parseReceiptDetail(row.detail));
    receiptObserver?.notify(null);
    receiptCursor = watermark;
    return { ids, wakeOnly };
  }

  function incrementalPending(now: number): { ids: string[]; wakeOnly: Set<string> } {
    const watermark = latestReceiptId(state);
    const rows = receiptRowsAfter(state, receiptCursor as number, watermark, receiptObserver?.kind);
    const ids = [];
    const wakeOnly = new Set<string>();
    const queued = new Set<string>();
    const seen = new Set();
    const ready = new Set<string>();
    const observed = new Set<string>();
    for (const row of rows) {
      if (!row.discord_id) continue;
      if (row.kind === receiptObserver?.kind) {
        observed.add(row.discord_id);
        continue;
      }
      if (row.kind === REPLY_READY_RECEIPTS.REPLY || row.kind === REPLY_READY_RECEIPTS.BEFORE_SUBMIT) {
        ready.add(row.discord_id);
      }
      if (!seen.has(row.discord_id)) {
        seen.add(row.discord_id);
        rememberRetryAt(row.discord_id);
        if (isAcknowledgmentPending(state, row.discord_id, now)) {
          ids.push(row.discord_id);
          queued.add(row.discord_id);
        }
      }
    }
    for (const messageId of ready) {
      let message;
      try { message = state.getMessage(messageId); }
      catch (error: unknown) {
        // Retrying cannot repair a corrupt row. Any other error keeps the cursor so the drain retries it.
        if (!(error instanceof StateCorruptError)) throw error;
        logger(`native acknowledgment drain skipped message ${messageId}: ${error.message}`);
        continue;
      }
      if (message?.state !== MESSAGE_STATES.REPLY_READY) continue;
      notified.delete(messageId);
      if (queued.has(messageId)) continue;
      ids.push(messageId);
      wakeOnly.add(messageId);
      queued.add(messageId);
    }
    for (const [messageId, retryAt] of retryAtByMessage) {
      if (retryAt > now || seen.has(messageId)) continue;
      rememberRetryAt(messageId);
      if (isAcknowledgmentPending(state, messageId, now) && !queued.has(messageId)) {
        ids.push(messageId);
        queued.add(messageId);
      }
    }
    receiptObserver?.notify([...observed]);
    receiptCursor = watermark;
    return { ids, wakeOnly };
  }

  async function drain(): Promise<void> {
    if (closed) return;
    if (running) { dirty = true; return running; }
    let failed = false;
    running = (async () => {
      const now = Date.now();
      if (checkOverdue) overdueAt = checkOverdue(now);
      const pending = receiptCursor === null ? initialPending(now) : incrementalPending(now);
      const batch = new Map(pending.ids.map(id => [id, pending.wakeOnly.has(id)]));
      for (const [id, wakeOnly] of unfinished) {
        const merged = (batch.get(id) ?? true) && wakeOnly;
        // set alone keeps a key where the fresh list put it, which would put the failed message back in front.
        batch.delete(id);
        batch.set(id, merged);
      }
      unfinished.clear();
      for (const [id, wakeOnly] of batch) {
        if (closed) return;
        try {
          notifyAcknowledged(id);
          if (!wakeOnly) await deliver(id);
          const detail = latestAcknowledgmentOutcome(state, id);
          if (isRecord(detail) && (detail.outcome !== ACK_OUTCOMES.UNKNOWN || detail.terminal)) notified.delete(id);
          rememberRetryAt(id);
          batch.delete(id);
        } catch (error: unknown) {
          // The failed message goes last so one that always fails cannot hold the others back.
          batch.delete(id);
          for (const [rest, restWakeOnly] of batch) unfinished.set(rest, restWakeOnly);
          unfinished.set(id, wakeOnly);
          throw error;
        }
      }
      if (receiptCursor !== null && latestReceiptId(state) > receiptCursor) dirty = true;
    })().then(() => {
      if (drainFailures > 0 && !closed) logger(`native acknowledgment drain recovered after ${drainFailures} failed attempts`);
      drainFailures = 0;
      backoffUntil = 0;
    }, error => {
      failed = true;
      drainFailures += 1;
      backoffUntil = Date.now() + Math.min(rearmMs * 2 ** (drainFailures - 1), ACK_DRAIN_MAX_BACKOFF_MS);
      logger(`native acknowledgment drain failed: ${String(property(error, 'message'))}`);
    });
    try { await running; }
    finally {
      running = null;
      if (dirty || failed) { dirty = false; schedule(); }
      else {
        const due = [nextRetryAt(), overdueAt].filter((at): at is number => at !== null);
        if (due.length) schedule(Math.max(0, Math.min(...due) - Date.now()));
      }
    }
  }
  function schedule(delay = ACK_WATCH_SETTLE_MS) {
    if (closed) return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, delay, backoffUntil - Date.now()));
    const dueAt = Date.now() + wait;
    if (timer !== null && timerDueAt !== null && timerDueAt <= dueAt) return;
    if (timer !== null) clearTimeout(timer);
    timerDueAt = dueAt;
    timer = setTimeout(() => {
      timer = null;
      timerDueAt = null;
      if (Date.now() < backoffUntil) schedule();
      else drain();
    }, wait);
  }
  const basename = path.basename(state.dbPath);
  let watcher: fs.FSWatcher | null = null;
  let retry: NodeJS.Timeout | null = null;
  let retryDelay = rearmMs;
  function arm(): void {
    if (closed) return;
    try {
      let next: fs.FSWatcher;
      next = watchFactory(path.dirname(state.dbPath), (_event, name) => {
        if (watcher === next) retryDelay = rearmMs;
        if (!name || String(name).startsWith(basename)) schedule();
      });
      watcher = next;
      next.on('error', error => {
        if (watcher !== next) return;
        watcher = null;
        try { next.close(); } catch {}
        logger(`native acknowledgment watch failed: ${error.message}`);
        if (!closed && !retry) {
          retry = setTimeout(() => { retry = null; arm(); }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 60000);
        }
      });
      schedule();
    } catch (error: unknown) {
      logger(`native acknowledgment watch failed: ${String(property(error, 'message'))}`);
      if (!closed && !retry) {
        schedule(retryDelay);
        retry = setTimeout(() => { retry = null; arm(); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 60000);
      }
    }
  }
  arm();
  schedule();
  return {
    drain,
    wakeBy(at: number = Date.now() + ACK_WATCH_SETTLE_MS) {
      if (Number.isFinite(at)) schedule(Math.max(0, at - Date.now()));
    },
    async stop() {
      closed = true;
      watcher?.close();
      watcher = null;
      if (retry) clearTimeout(retry);
      retry = null;
      if (timer) clearTimeout(timer);
      timer = null;
      timerDueAt = null;
      notified.clear();
      await running;
    }
  };
}
