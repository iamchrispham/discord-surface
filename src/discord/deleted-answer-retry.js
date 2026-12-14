'use strict';

const { scheduleTimeout } = require('../scheduled-callback');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('./recovery-handoff');

function createDeletedAnswerRetry(run, logger) {
  const waiting = new Map();
  let timer;
  let scheduledAt;
  let running = false;
  let generation = 0;

  function schedule() {
    if (running) return;
    let earliest = Infinity;
    for (const { due } of waiting.values()) earliest = Math.min(earliest, due);
    if (timer && earliest === scheduledAt) return;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!Number.isFinite(earliest)) return;
    scheduledAt = earliest;
    timer = scheduleTimeout('deleted decision answer recovery', async () => {
      timer = null;
      running = true;
      const pass = generation;
      try { await run(); }
      finally {
        if (pass === generation) {
          // An unready binding or unreadable journal must yield before the next try.
          const now = Date.now();
          for (const item of waiting.values()) {
            if (item.due <= earliest) item.due = now + item.delay;
          }
          running = false;
          schedule();
        }
      }
    }, Math.max(0, earliest - Date.now()), logger);
    timer.unref?.();
  }

  return {
    ready(id) { return !waiting.has(id) || waiting.get(id).due <= Date.now(); },
    failed(id) {
      const previous = waiting.get(id);
      const delay = previous ? Math.min(previous.delay * 2, HANDOFF_MAX_DELAY_MS) : HANDOFF_INITIAL_DELAY_MS;
      waiting.set(id, { due: Date.now() + delay, delay });
      schedule();
    },
    forget(id) {
      if (waiting.delete(id)) schedule();
    },
    retain(ids) {
      for (const id of waiting.keys()) if (!ids.has(id)) waiting.delete(id);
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
