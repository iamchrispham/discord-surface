'use strict';

const { answerNoticesChanged } = require('./decision/answer-notice-events');

const NOTICE_GAPS_MS = Object.freeze([60_000, 600_000, 3_600_000, 86_400_000]);
const FAILED_NOTICE_TRIES = NOTICE_GAPS_MS.length + 1;
const WAIT_PREFIX = 'delivery-notice-rate-limit:';
const GLOBAL_WAIT_KEY = WAIT_PREFIX + ':global';

function spentNoticeAttemptsSql(outcomeKind) {
  return `NOT EXISTS (SELECT 1 FROM receipts refund WHERE refund.discord_id=a.discord_id
    AND refund.kind=${outcomeKind} AND refund.id>a.id AND json_extract(refund.detail, '$.attemptId')=a.id
    AND json_extract(refund.detail, '$.unspent')=1)`;
}

function noticeWait(state, destination) {
  const row = state.db.prepare('SELECT MAX(CAST(value AS INTEGER)) AS value FROM meta WHERE key IN (?, ?)')
    .get(GLOBAL_WAIT_KEY, WAIT_PREFIX + destination);
  return Number(row?.value) || 0;
}

function extendNoticeWait(state, destination, dueAt, now, global) {
  state.db.prepare('DELETE FROM meta WHERE key GLOB ? AND CAST(value AS INTEGER)<=?').run(WAIT_PREFIX + '*', now);
  state.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE
    SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<CAST(excluded.value AS INTEGER)`)
    .run(global ? GLOBAL_WAIT_KEY : WAIT_PREFIX + destination, String(dueAt));
  answerNoticesChanged(state);
}

module.exports = { FAILED_NOTICE_TRIES, NOTICE_GAPS_MS, WAIT_PREFIX, GLOBAL_WAIT_KEY,
  spentNoticeAttemptsSql, noticeWait, extendNoticeWait };
