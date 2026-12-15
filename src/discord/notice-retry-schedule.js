'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const NOTICE_RETRY_GAP_MS = 60_000;
const MAX_DELAY_MS = 2_147_483_647;

function createNoticeRetrySchedule({ drain, logger, available }) {
  let timer = null;
  let armedAt = Infinity;
  let deliveryAt = Infinity;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    armedAt = Infinity;
  }

  function clear() {
    clearTimer();
    deliveryAt = Infinity;
  }

  function schedule() {
    const dueAt = available() ? deliveryAt : Infinity;
    if (dueAt === armedAt) return;
    clearTimer();
    if (!Number.isFinite(dueAt)) return;
    armedAt = dueAt;
    const pending = scheduleTimeout('delivery notice retry', () => {
      if (timer !== pending) return;
      clearTimer();
      const now = Date.now();
      const deliveryDue = available() && deliveryAt <= now;
      if (deliveryDue) deliveryAt = Infinity;
      schedule();
      let read = !deliveryDue;
      try {
        if (deliveryDue) drain();
        read = true;
      } finally {
        if (!read) retryRead();
      }
    }, Math.min(MAX_DELAY_MS, Math.max(0, dueAt - Date.now())), logger);
    pending.unref?.();
    timer = pending;
  }

  function arm(dueAt) {
    if (!available() || dueAt >= deliveryAt) return;
    deliveryAt = dueAt;
    schedule();
  }

  const retryRead = () => arm(Date.now() + NOTICE_RETRY_GAP_MS);

  return { arm, available, clear, retryRead };
}

module.exports = { createNoticeRetrySchedule, NOTICE_RETRY_GAP_MS };
