'use strict';

const { scheduleTimeout } = require('../scheduled-callback');

const READ_RETRY_MS = 60_000;
const MAX_DELAY_MS = 2_147_483_647;

function createNoticeRetrySchedule({ drain, logger, stopping }) {
  let active = true;
  let timer = null;
  let deadline = null;
  const available = () => active && !stopping();

  function clear() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    deadline = null;
  }

  function arm(dueAt) {
    if (!available() || (deadline !== null && deadline <= dueAt)) return;
    clear();
    deadline = dueAt;
    const pending = scheduleTimeout('delivery notice retry', () => {
      if (timer !== pending) return;
      clear();
      if (!available()) return;
      if (Date.now() < dueAt) return arm(dueAt);
      let read = false;
      try {
        drain();
        read = true;
      } finally {
        if (!read) retryRead();
      }
    }, Math.min(MAX_DELAY_MS, Math.max(0, dueAt - Date.now())), logger);
    pending.unref?.();
    timer = pending;
  }

  const retryRead = () => arm(Date.now() + READ_RETRY_MS);

  return {
    arm, available, retryRead,
    pause() { active = false; clear(); },
    resume() { active = true; arm(Date.now()); }
  };
}

module.exports = { createNoticeRetrySchedule };
