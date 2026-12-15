'use strict';

const observersByStore = new WeakMap();

function observeAnswerNoticeChanges(state, observe) {
  let observers = observersByStore.get(state);
  if (!observers) observersByStore.set(state, observers = new Set());
  observers.add(observe);
  return () => observers.delete(observe);
}

function answerNoticesChanged(state) {
  for (const observe of observersByStore.get(state) ?? []) observe();
}

module.exports = { observeAnswerNoticeChanges, answerNoticesChanged };
