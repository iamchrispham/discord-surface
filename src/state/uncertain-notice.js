'use strict';

const { spentNoticeAttemptsSql } = require('./notice-retries');
const { HOLD_RELEASE } = require('./uncertain-hold-release');
const UNCERTAIN_NOTICE_RECEIPTS = Object.freeze({ ATTEMPT: 'uncertain-notice-attempt', OUTCOME: 'uncertain-notice-outcome' });
const TERMINAL_NOTICE_OUTCOMES = Object.freeze(['sent', 'stale']);

function readUncertainNotices(state, { messageState, claimKind, messageId }) {
  const rows = state.db.prepare(`WITH holds AS (
    SELECT m.discord_id AS messageId, m.channel_id AS channelId, m.delivery_channel_id AS deliveryChannelId,
      m.native_id AS nativeId, m.provider,
      CASE WHEN m.generation BETWEEN 1 AND 9007199254740991 THEN m.generation END AS generation,
      COALESCE((SELECT MAX(r.id) FROM receipts r WHERE r.discord_id=m.discord_id AND r.kind=?), 0) AS holdId
    FROM messages m WHERE m.state=? ${messageId === undefined ? '' : 'AND m.discord_id=?'}
  )
  SELECT h.*, r.kind AS lastKind, r.id AS lastReceiptId, json_extract(r.detail, '$.outcome') AS lastOutcome,
    (SELECT created_at FROM receipts WHERE kind=? AND discord_id=h.messageId ORDER BY id DESC LIMIT 1) AS holdReleasedAt,
    (SELECT COUNT(*) FROM receipts a WHERE a.discord_id=h.messageId AND a.kind=? AND a.id>h.holdId
      AND ${spentNoticeAttemptsSql('?')}) AS noticeAttempts,
    (SELECT json_extract(a.detail, '$.nonce') FROM receipts a WHERE a.discord_id=h.messageId AND a.kind=?
      AND a.id>h.holdId ORDER BY a.id DESC LIMIT 1) AS nonce
  FROM holds h LEFT JOIN receipts r ON r.id=(SELECT last.id FROM receipts last
    WHERE last.discord_id=h.messageId AND last.id>h.holdId AND last.kind IN (?, ?)
      AND COALESCE(json_extract(last.detail, '$.holdId'), h.holdId)=h.holdId ORDER BY last.id DESC LIMIT 1)
  ORDER BY h.holdId, h.messageId`)
    .all(claimKind, messageState, ...(messageId === undefined ? [] : [messageId]),
      HOLD_RELEASE.activeReceipt, UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT, UNCERTAIN_NOTICE_RECEIPTS.OUTCOME, UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT,
      UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT, UNCERTAIN_NOTICE_RECEIPTS.OUTCOME);
  return rows.map(({ lastKind, lastOutcome, nonce, holdReleasedAt, ...hold }) => ({
    ...hold, ...(holdReleasedAt ? { state: messageState, holdReleasedAt } : {}),
    lastKind, nonce, noticeOutcome: noticeOutcome(lastKind, lastOutcome)
  }));
}

function noticeOutcome(kind, outcome) {
  if (kind === null) return 'not_yet_tried';
  if (kind === UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT || outcome === 'unknown') return 'unknown';
  return TERMINAL_NOTICE_OUTCOMES.includes(outcome) ? outcome : 'not_sent';
}

module.exports = { readUncertainNotices, TERMINAL_NOTICE_OUTCOMES, UNCERTAIN_NOTICE_RECEIPTS };
