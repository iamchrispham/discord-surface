'use strict';

const crypto = require('node:crypto');
const { OWNER_EVIDENCE } = require('./process-owner-evidence');

// A receipt ledger: store compaction removes only binding readiness receipts, so these survive it.
const TICKET_THREAD_RECEIPT_KINDS = Object.freeze({
  OPENED: 'ticket-thread-opened',
  ARCHIVED: 'ticket-thread-archived',
  OPEN_CLAIMED: 'ticket-thread-open-claimed',
  OPEN_RELEASED: 'ticket-thread-open-released'
});

function latest(state, kind, channelId, field, value) {
  const row = state.db.prepare(`SELECT detail FROM receipts
    WHERE json_extract(detail, '$.channelId')=? AND kind=? AND json_extract(detail, ?)=?
    ORDER BY id DESC LIMIT 1`).get(channelId, kind, `$.${field}`, value);
  return row ? JSON.parse(row.detail) : null;
}

function findTicketThread(state, channelId, ticket) {
  return latest(state, TICKET_THREAD_RECEIPT_KINDS.OPENED, channelId, 'ticket', ticket);
}

function findTicketThreadById(state, channelId, threadId) {
  return latest(state, TICKET_THREAD_RECEIPT_KINDS.OPENED, channelId, 'threadId', threadId);
}

// One open per ticket at a time across processes. A claim is void once released or once its owner is proven gone,
// and an owner that cannot be proven gone keeps it, since a second open could create a second thread.
function claimTicketOpen(state, channelId, ticket) {
  return state.transaction(() => {
    const previous = latest(state, TICKET_THREAD_RECEIPT_KINDS.OPEN_CLAIMED, channelId, 'ticket', ticket);
    if (previous && !latest(state, TICKET_THREAD_RECEIPT_KINDS.OPEN_RELEASED, channelId, 'claimId', previous.claimId) &&
        state.directPostOwnerEvidence(previous.ownerPid, previous).status !== OWNER_EVIDENCE.ABSENT) {
      throw new Error(`Another thread-open for ticket ${ticket} may still be running in process ${previous.ownerPid}`);
    }
    const claim = { channelId, ticket, claimId: crypto.randomUUID(), ...state.directPostOwnerIdentity(process.pid) };
    state.receipt(null, TICKET_THREAD_RECEIPT_KINDS.OPEN_CLAIMED, claim);
    return claim;
  });
}

function releaseTicketOpen(state, claim) {
  state.transaction(() => state.receipt(null, TICKET_THREAD_RECEIPT_KINDS.OPEN_RELEASED,
    { channelId: claim.channelId, ticket: claim.ticket, claimId: claim.claimId }));
}

function assertTicketThreadBindingCurrent(state, binding) {
  if (!state.directPostBindingCurrent(binding, null)) throw new Error('The binding changed while the command waited on Discord');
}

function recordTicketThreadReceipt(state, binding, kind, detail) {
  state.transaction(() => {
    assertTicketThreadBindingCurrent(state, binding);
    state.receipt(null, kind, detail);
  });
}

function recordTicketThreadOpened(state, binding, { ticket, threadId, created }) {
  const detail = { channelId: binding.channelId, guildId: binding.guildId, ticket, threadId, created,
    provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation };
  recordTicketThreadReceipt(state, binding, TICKET_THREAD_RECEIPT_KINDS.OPENED, detail);
  return detail;
}

function recordTicketThreadArchived(state, binding, opened) {
  recordTicketThreadReceipt(state, binding, TICKET_THREAD_RECEIPT_KINDS.ARCHIVED, {
    channelId: binding.channelId, ticket: opened.ticket, threadId: opened.threadId,
    provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation
  });
}

function readTicketThreadDelivery(state, binding, threadId) {
  const { MESSAGE_STATES } = require('../state');
  return state.transaction(() => {
    const replies = state.db.prepare(`SELECT discord_id AS messageId, state FROM messages
      WHERE channel_id=? AND guild_id=? AND delivery_channel_id=? AND state IN (?, ?, ?) ORDER BY rowid`)
      .all(binding.channelId, binding.guildId, threadId, MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLYING, MESSAGE_STATES.REPLY_UNKNOWN)
      .map(({ messageId, state }) => ({ messageId, state }));
    const lastReplyReceipt = state.db.prepare(`SELECT MAX(receipts.id) AS id FROM receipts JOIN messages USING (discord_id)
      WHERE messages.channel_id=? AND messages.guild_id=? AND messages.delivery_channel_id=?
      AND receipts.kind IN ('reply-sent', 'reply-part-sent', 'reply-reconciled-sent', 'reply-part-reconciled-sent')`)
      .get(binding.channelId, binding.guildId, threadId).id;
    // Publication custody follows the thread destination even when the post was issued by its parent binding.
    const postPending = state.hasUnresolvedBindingPost(threadId);
    const lastPostReceipt = state.directPostRows(null, null, [threadId]).at(-1)?.id ?? null;
    return { replies, postPending, lastReplyReceipt, lastPostReceipt };
  });
}

module.exports = {
  TICKET_THREAD_RECEIPT_KINDS, assertTicketThreadBindingCurrent, claimTicketOpen, findTicketThread, findTicketThreadById,
  readTicketThreadDelivery, recordTicketThreadArchived,
  recordTicketThreadOpened, releaseTicketOpen
};
