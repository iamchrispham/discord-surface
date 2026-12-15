'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const READ_RETRY_MS = 60_000;
const MAX_DELAY_MS = 2_147_483_647;

function createNoticeRetrySchedule({ drain, drainAnswers, logger, available }) {
  let timer = null;
  let armedAt = Infinity;
  let deliveryAt = Infinity;
  let answersAt = Infinity;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    armedAt = Infinity;
  }

  function clear() {
    clearTimer();
    deliveryAt = Infinity;
    answersAt = Infinity;
  }

  function schedule() {
    const dueAt = Math.min(deliveryAt, answersAt);
    if (!available() || dueAt === armedAt) return;
    clearTimer();
    if (!Number.isFinite(dueAt)) return;
    armedAt = dueAt;
    const pending = scheduleTimeout('delivery notice retry', () => {
      if (timer !== pending) return;
      clearTimer();
      if (!available()) return;
      const now = Date.now();
      const deliveryDue = deliveryAt <= now;
      const answersDue = answersAt <= now;
      if (deliveryDue) deliveryAt = Infinity;
      if (answersDue) answersAt = Infinity;
      schedule();
      let read = !deliveryDue;
      try {
        if (deliveryDue) drain();
        read = true;
      } finally {
        if (!read) retryRead();
        if (answersDue) drainAnswers?.();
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

  function armAnswers(dueAt) {
    if (!available() || dueAt >= answersAt) return;
    answersAt = dueAt;
    schedule();
  }

  const retryRead = () => arm(Date.now() + READ_RETRY_MS);

  return { arm, armAnswers, available, clear, retryRead };
}

module.exports = { createNoticeRetrySchedule };
