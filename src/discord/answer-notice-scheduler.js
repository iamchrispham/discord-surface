'use strict';

const { guardListener, scheduleMicrotask, scheduleTimeout } = require('../scheduled-callback');
const { nextAnswerNoticeTry, noticeKey } = require('../state/decision/answer-notice-schedule');
const { observeAnswerNoticeChanges } = require('../state/decision/answer-notice-events');
const { decisionFailureText } = require('../../dist/state/decision/deleted-answer-failures');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');

const MAX_DELAY_MS = 2_147_483_647;
const IMMEDIATE_WAKE_GAP_MS = 1_000;
const unsavedByStore = new WeakMap();

function createAnswerNoticeScheduler(gateway, send, waitForRecoveryOperation) {
  const active = new Map();
  let timer;
  let armedAt = Infinity;
  let lastImmediateWakeAt = -Infinity;
  let storeRetryAt = 0;
  let readRetryAt = 0;
  let unsubscribe;
  let refreshQueued = false;
  let hasDebt = false;

  function arm(dueAt) {
    const now = Date.now();
    const immediate = dueAt <= now;
    if (immediate) dueAt = Math.max(dueAt, lastImmediateWakeAt + IMMEDIATE_WAKE_GAP_MS);
    if (dueAt === armedAt) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    armedAt = dueAt;
    if (!Number.isFinite(dueAt)) return;
    const wake = scheduleTimeout('answer notice retry', () => {
      if (timer !== wake) return;
      timer = undefined;
      armedAt = Infinity;
      if (immediate) lastImmediateWakeAt = Date.now();
      refresh(true);
    }, Math.min(MAX_DELAY_MS, Math.max(0, dueAt - now)), gateway.logger);
    timer = wake;
    wake.unref?.();
  }

  function saveKnownOutcomes() {
    const pending = unsavedByStore.get(gateway.state);
    let retryAt = Infinity;
    for (const [key, { save, describe, deadline }] of pending || []) {
      try {
        save();
        pending.delete(key);
      } catch (error) {
        const now = Date.now();
        const gap = now + NOTICE_RETRY_GAP_MS;
        retryAt = Math.min(retryAt, deadline > now ? Math.min(gap, deadline) : gap);
        guardListener(`answer notice retry save ${key}`, () => {
          gateway.logger(`Decision click ${describe}: ${decisionFailureText(error)}`);
        }, gateway.logger)();
      }
    }
    storeRetryAt = Number.isFinite(retryAt) ? retryAt : 0;
  }

  function saveOutcome(key, save, describe, deadline) {
    let pending = unsavedByStore.get(gateway.state);
    if (!pending) unsavedByStore.set(gateway.state, pending = new Map());
    pending.set(key, { save, describe, deadline });
    saveKnownOutcomes();
  }

  function changed() {
    if (refreshQueued || gateway.stopping) return;
    refreshQueued = true;
    scheduleMicrotask('answer notice change', () => {
      refreshQueued = false;
      refresh();
    }, gateway.logger);
  }

  function refresh(runDue = false, signal, wait = waitForRecoveryOperation) {
    if (gateway.stopping || !gateway.started) {
      unsubscribe?.();
      unsubscribe = undefined;
      lastImmediateWakeAt = -Infinity;
      arm(Infinity);
      return;
    }
    if (!unsubscribe) {
      const commits = gateway.state.observeCommits?.(() => { if (hasDebt) changed(); });
      const notices = observeAnswerNoticeChanges(gateway.state, changed);
      unsubscribe = () => { commits?.(); notices(); };
    }
    const now = Date.now();
    const pending = unsavedByStore.get(gateway.state);
    if (pending?.size && storeRetryAt <= now) saveKnownOutcomes();
    const epoch = gateway.connectionEpoch;
    const activeKeys = [...active].filter(([, workEpoch]) => workEpoch === epoch).map(([key]) => key);
    if (pending?.size) activeKeys.push(...pending.keys());
    const available = gateway.canSendDeliveryNotice();
    let schedule;
    try {
      const checkHeldAt = armedAt > now ? Math.min(armedAt, now + NOTICE_RETRY_GAP_MS) : now + NOTICE_RETRY_GAP_MS;
      schedule = nextAnswerNoticeTry(gateway.state, now, available, checkHeldAt, activeKeys);
    } catch (error) {
      guardListener('answer notice retry read diagnostic', () => {
        gateway.logger(`Answer notice schedule could not be read: ${decisionFailureText(error)}`);
      }, gateway.logger)();
      arm(now + NOTICE_RETRY_GAP_MS);
      return;
    }
    hasDebt = schedule.owed || active.size > 0 || Boolean(pending?.size);
    let { dueAt } = schedule;
    if (runDue && now >= readRetryAt && !signal?.aborted && schedule.targets.length) {
      dueAt = schedule.nextFutureAt;
      for (const target of schedule.targets) {
        const key = noticeKey(target.kind, target.interactionId);
        active.set(key, epoch);
        const work = send(gateway, target, signal, wait, (save, describe, deadline) => saveOutcome(key, save, describe, deadline),
          () => { readRetryAt = Date.now() + NOTICE_RETRY_GAP_MS; });
        work.finally(() => {
          if (active.get(key) === epoch) active.delete(key);
          refresh();
        }).catch(error => gateway.logger(`Answer notice try failed: ${decisionFailureText(error)}`));
      }
    }
    if (available && dueAt <= now && readRetryAt > now) dueAt = readRetryAt;
    if (pending?.size) dueAt = Math.min(dueAt, storeRetryAt);
    arm(dueAt);
  }

  return { changed, refresh, saveKnownOutcomes };
}

module.exports = { createAnswerNoticeScheduler };
