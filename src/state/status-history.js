'use strict';

const STATUS_WINDOW = Object.freeze({ NEWEST_MESSAGES: 50, NEWEST_RECEIPTS: 200 });

function createStatusHistoryHandlers({ ACTIVE_STATES, DECISION_RECEIPT_KINDS }) {
  function owedWork(state) {
    // Required on use: the acknowledgment build loads this state module.
    const { pendingAcknowledgments } = require('../acknowledgment');
    const clickIds = state.listDecisionPendingWork().map(click => click.interactionId);
    // Infinity: a retry scheduled for later is still owed.
    const messageIds = [...state.listOwedFailureNotices().map(message => message.id), ...pendingAcknowledgments(state, Infinity), ...clickIds];
    return { messageIds: JSON.stringify(messageIds), clickIds: JSON.stringify(clickIds) };
  }

  function statusHistory({ all = false } = {}) {
    const states = [...ACTIVE_STATES];
    const owed = all ? null : owedWork(this);
    const messages = all ? this.listMessages() : this.db.prepare(`SELECT discord_id FROM messages
      WHERE state IN (${states.map(() => '?').join(', ')})
        OR rowid IN (SELECT rowid FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?)
        OR discord_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, rowid`).all(...states, STATUS_WINDOW.NEWEST_MESSAGES, owed.messageIds).map(row => this.getMessage(row.discord_id));
    // A pending click may have no message row yet, so its decision receipts are its trace.
    const kinds = Object.values(DECISION_RECEIPT_KINDS);
    const receipts = all ? this.listReceipts()
      : this.db.prepare(`SELECT * FROM (SELECT * FROM receipts ORDER BY id DESC LIMIT ?)
        UNION SELECT * FROM receipts WHERE kind IN (${kinds.map(() => '?').join(', ')})
          AND json_extract(detail, '$.interactionId') IN (SELECT value FROM json_each(?))
        ORDER BY id`).all(STATUS_WINDOW.NEWEST_RECEIPTS, ...kinds, owed.clickIds);
    // Totals are read after the rows, so a row written in between never shows more rows than the total.
    const total = table => Number(this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
    const newest = limit => (all ? null : limit);
    return {
      window: {
        all,
        messages: { newest: newest(STATUS_WINDOW.NEWEST_MESSAGES), shown: messages.length, total: total('messages') },
        receipts: { newest: newest(STATUS_WINDOW.NEWEST_RECEIPTS), shown: receipts.length, total: total('receipts') }
      },
      messages,
      receipts
    };
  }
  return { statusHistory };
}

module.exports = { STATUS_WINDOW, createStatusHistoryHandlers };
