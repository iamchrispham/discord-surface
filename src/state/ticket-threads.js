'use strict';

// A receipt ledger: store compaction removes only binding readiness receipts, so these survive it.
const TICKET_THREAD_RECEIPT_KINDS = Object.freeze({
  OPENED: 'ticket-thread-opened',
  ARCHIVED: 'ticket-thread-archived'
});

function latestOpened(state, channelId, field, value) {
  const row = state.db.prepare(`SELECT detail FROM receipts
    WHERE json_extract(detail, '$.channelId')=? AND kind=? AND json_extract(detail, ?)=?
    ORDER BY id DESC LIMIT 1`).get(channelId, TICKET_THREAD_RECEIPT_KINDS.OPENED, `$.${field}`, value);
  return row ? JSON.parse(row.detail) : null;
}

function findTicketThread(state, channelId, ticket) {
  return latestOpened(state, channelId, 'ticket', ticket);
}

function findTicketThreadById(state, channelId, threadId) {
  return latestOpened(state, channelId, 'threadId', threadId);
}

function recordTicketThreadOpened(state, binding, { ticket, threadId, created }) {
  const detail = { channelId: binding.channelId, guildId: binding.guildId, ticket, threadId, created,
    provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation };
  state.transaction(() => state.receipt(null, TICKET_THREAD_RECEIPT_KINDS.OPENED, detail));
  return detail;
}

function recordTicketThreadArchived(state, binding, opened) {
  state.transaction(() => state.receipt(null, TICKET_THREAD_RECEIPT_KINDS.ARCHIVED, {
    channelId: binding.channelId, ticket: opened.ticket, threadId: opened.threadId,
    provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation
  }));
}

module.exports = { TICKET_THREAD_RECEIPT_KINDS, findTicketThread, findTicketThreadById, recordTicketThreadArchived, recordTicketThreadOpened };
