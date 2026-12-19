'use strict';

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

module.exports = { FAILED_NOTICE_TRIES, NOTICE_GAPS_MS, WAIT_PREFIX, GLOBAL_WAIT_KEY, spentNoticeAttemptsSql, noticeWait };
