'use strict';

const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('./recovery-handoff');

function createDeletedAnswerRetry(run, logger, attempts, canSendNotice) {
  const waiting = new Map();
  const notices = new Map();
  let timer;
  let scheduledAt;
  let running = false;
  let generation = 0;

  function schedule() {
    let earliest = Infinity;
    if (!running) {
      for (const [id, { due }] of waiting) {
        if (!attempts.blocked(id)) earliest = Math.min(earliest, due);
      }
    }
    if (canSendNotice()) {
      for (const [id, { due }] of notices) {
        if (attempts.signalFor(id)) earliest = Math.min(earliest, due);
      }
    }
    if (timer && earliest === scheduledAt) return;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!Number.isFinite(earliest)) return;
    scheduledAt = earliest;
    timer = scheduleTimeout('deleted decision answer recovery', async () => {
      timer = null;
      const pass = generation;
      const now = Date.now();
      const ready = running ? [] : [...waiting].filter(([id, item]) => item.due <= now && !attempts.blocked(id));
      if (ready.length) running = true;
      try {
        for (const [id, notice] of notices) {
          const signal = attempts.signalFor(id);
          if (!signal || notice.due > now || !canSendNotice()) continue;
          notices.delete(id);
          // A notice on the recovered connection can outlive the old attempt's abort.
          notice.send(now, signal.aborted ? undefined : signal);
        }
        if (ready.length) {
          schedule();
          await run();
        }
      }
      finally {
        if (pass === generation) {
          for (const [id, item] of ready) {
            deferUnattempted(id, item);
          }
          if (ready.length) running = false;
          schedule();
        }
      }
    }, Math.max(0, earliest - Date.now()), logger);
    timer.unref?.();
  }

  function deferUnattempted(id, item) {
    if (item && waiting.get(id) === item && !attempts.blocked(id)) {
      waiting.set(id, { ...item, due: Date.now() + (item.delay || HANDOFF_INITIAL_DELAY_MS) });
    }
  }

  return {
    transportChanged: schedule,
    ready(id) { return !waiting.has(id) || waiting.get(id).due <= Date.now(); },
    defer(id) {
      if (!waiting.has(id)) waiting.set(id, { due: Date.now(), delay: 0 });
      schedule();
    },
    begin(id) {
      const item = waiting.get(id);
      schedule();
      return recheck => {
        if (recheck) waiting.set(id, { due: Date.now(), delay: waiting.get(id)?.delay ?? 0 });
        else deferUnattempted(id, item);
        schedule();
      };
    },
    failed(id) {
      const previous = waiting.get(id);
      const delay = previous?.delay ? Math.min(previous.delay * 2, HANDOFF_MAX_DELAY_MS) : HANDOFF_INITIAL_DELAY_MS;
      waiting.set(id, { due: Date.now() + delay, delay });
      schedule();
    },
    noticeAt(id, due, send) {
      notices.set(id, { due, send });
      schedule();
    },
    forgetNotice(id) {
      if (notices.delete(id)) schedule();
    },
    forget(id) {
      waiting.delete(id);
      notices.delete(id);
      schedule();
    },
    retain(ids) {
      for (const id of waiting.keys()) if (!ids.has(id) && !attempts.signalFor(id)) waiting.delete(id);
      for (const id of notices.keys()) if (!ids.has(id)) notices.delete(id);
      schedule();
    },
    clear() {
      generation += 1;
      waiting.clear();
      notices.clear();
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}

module.exports = { createDeletedAnswerRetry };
