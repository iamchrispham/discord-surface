'use strict';

const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('./recovery-handoff');

function createDeletedAnswerRetry(run, logger, attempts) {
  const waiting = new Map();
  let timer;
  let scheduledAt;
  let running = false;
  let generation = 0;

  function schedule() {
    if (running) return;
    let earliest = Infinity;
    for (const [id, { due }] of waiting) {
      if (!attempts.blocked(id)) earliest = Math.min(earliest, due);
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
      const ready = [...waiting].filter(([id, item]) => item.due <= now && !attempts.blocked(id));
      running = true;
      try {
        if (ready.length) await run();
      }
      finally {
        if (pass === generation) {
          for (const [id, item] of ready) {
            deferUnattempted(id, item);
          }
          running = false;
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
    has(id) { return waiting.has(id); },
    ready(id) { return !waiting.has(id) || waiting.get(id).due <= Date.now(); },
    defer(id) {
      if (!waiting.has(id)) waiting.set(id, { due: Date.now(), delay: 0 });
      schedule();
    },
    begin(id) {
      const item = waiting.get(id);
      schedule();
      return recheck => {
        if (recheck) {
          const { delay = 0, pauseDelay } = waiting.get(id) ?? {};
          waiting.set(id, { due: Date.now(), delay, pauseDelay });
        } else deferUnattempted(id, item);
        schedule();
      };
    },
    paused(id) {
      const previous = waiting.get(id) ?? { delay: 0 };
      const pauseDelay = previous.pauseDelay
        ? Math.min(previous.pauseDelay * 2, HANDOFF_MAX_DELAY_MS)
        : HANDOFF_INITIAL_DELAY_MS;
      waiting.set(id, { ...previous, due: Date.now() + pauseDelay, pauseDelay });
      schedule();
    },
    bindingReady(id) {
      const item = waiting.get(id);
      if (!item?.pauseDelay) return false;
      delete item.pauseDelay;
      item.due = Math.min(item.due, Date.now());
      return true;
    },
    failed(id, live) {
      const previous = waiting.get(id);
      const repeatsInitialDelay = live && previous?.firstLiveRetry;
      const delay = previous?.delay && !repeatsInitialDelay
        ? Math.min(previous.delay * 2, HANDOFF_MAX_DELAY_MS)
        : HANDOFF_INITIAL_DELAY_MS;
      // The live interaction and its first recovery on the old hand-off each waited one second.
      waiting.set(id, { due: Date.now() + delay, delay, firstLiveRetry: live && !previous?.delay });
      schedule();
    },
    forget(id) {
      waiting.delete(id);
      schedule();
    },
    retain(ids) {
      for (const id of waiting.keys()) if (!ids.has(id) && !attempts.inFlight(id)) waiting.delete(id);
      schedule();
    },
    clear() {
      generation += 1;
      waiting.clear();
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}

module.exports = { createDeletedAnswerRetry };
