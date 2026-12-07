'use strict';

const STATUS_WINDOW = Object.freeze({ NEWEST_MESSAGES: 50, NEWEST_RECEIPTS: 200 });

function createStatusHistoryHandlers({ ACTIVE_STATES }) {
  function statusHistory({ all = false } = {}) {
    const states = [...ACTIVE_STATES];
    const messages = all ? this.listMessages() : this.db.prepare(`SELECT discord_id FROM messages
      WHERE state IN (${states.map(() => '?').join(', ')})
        OR rowid IN (SELECT rowid FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?)
      ORDER BY created_at, rowid`).all(...states, STATUS_WINDOW.NEWEST_MESSAGES).map(row => this.getMessage(row.discord_id));
    const receipts = all ? this.listReceipts()
      : this.db.prepare('SELECT * FROM (SELECT * FROM receipts ORDER BY id DESC LIMIT ?) ORDER BY id').all(STATUS_WINDOW.NEWEST_RECEIPTS);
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
