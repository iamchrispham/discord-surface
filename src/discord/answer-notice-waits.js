'use strict';

const { guardListener } = require('../scheduled-callback');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');

const waits = new WeakMap();

function deferAnswerNotice(gateway, key, dueAt, resume) {
  if (gateway.stopping) return;
  let pending = waits.get(gateway);
  if (!pending) waits.set(gateway, pending = new Map());
  const previous = pending.get(key);
  if (previous && previous.dueAt > Date.now()) dueAt = Math.min(dueAt, previous.dueAt);
  pending.set(key, { dueAt, resume });
  rearmAnswerNoticeWaits(gateway);
}

function clearAnswerNoticeWait(gateway, key) {
  if (waits.get(gateway)?.delete(key)) rearmAnswerNoticeWaits(gateway);
}

function rearmAnswerNoticeWaits(gateway) {
  let dueAt = Infinity;
  for (const wait of waits.get(gateway)?.values() ?? []) dueAt = Math.min(dueAt, wait.dueAt);
  gateway.notSubmittedFollowUp.schedule.armAnswers(dueAt);
}

function drainAnswerNoticeWaits(gateway) {
  const pending = waits.get(gateway);
  if (!pending) return;
  const now = Date.now();
  for (const [key, wait] of [...pending]) {
    if (wait.dueAt > now || pending.get(key) !== wait) continue;
    // Keep a fallback armed while the resume reads and claims the owed notice.
    deferAnswerNotice(gateway, key, now + NOTICE_RETRY_GAP_MS, wait.resume);
    guardListener('answer notice retry', wait.resume, gateway.logger)();
  }
  rearmAnswerNoticeWaits(gateway);
}

function clearAnswerNoticeWaits(gateway) {
  waits.delete(gateway);
}

module.exports = { deferAnswerNotice, clearAnswerNoticeWait, rearmAnswerNoticeWaits, drainAnswerNoticeWaits, clearAnswerNoticeWaits };
