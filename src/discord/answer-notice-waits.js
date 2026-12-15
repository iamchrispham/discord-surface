'use strict';

const waits = new WeakMap();

function deferAnswerNotice(gateway, key, dueAt, resume) {
  let pending = waits.get(gateway);
  if (!pending) waits.set(gateway, pending = new Map());
  pending.set(key, { dueAt, resume });
  gateway.notSubmittedFollowUp.schedule.armAnswers(dueAt);
}

function clearAnswerNoticeWait(gateway, key) {
  waits.get(gateway)?.delete(key);
}

function rearmAnswerNoticeWaits(gateway) {
  let dueAt = Infinity;
  for (const wait of waits.get(gateway)?.values() ?? []) dueAt = Math.min(dueAt, wait.dueAt);
  if (Number.isFinite(dueAt)) gateway.notSubmittedFollowUp.schedule.armAnswers(dueAt);
}

function drainAnswerNoticeWaits(gateway) {
  const pending = waits.get(gateway);
  if (!pending) return;
  const now = Date.now();
  const ready = [];
  for (const [key, wait] of pending) {
    if (wait.dueAt > now) continue;
    pending.delete(key);
    ready.push(wait.resume);
  }
  rearmAnswerNoticeWaits(gateway);
  for (const resume of ready) resume();
}

function clearAnswerNoticeWaits(gateway) {
  waits.delete(gateway);
}

module.exports = { deferAnswerNotice, clearAnswerNoticeWait, rearmAnswerNoticeWaits, drainAnswerNoticeWaits, clearAnswerNoticeWaits };
