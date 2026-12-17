'use strict';

const { MESSAGE_STATES, NATIVE_ACK_RECEIPT, PROVIDERS, discordNonce } = require('../state');
const { REOFFER_OUTCOMES, REOFFER_RECEIPT_KINDS } = require('../cli/claude-submitted-reoffer');

const PICKUP_OVERDUE_MS = 5 * 60_000;
// An offer older than this gets no reply: it covers rows from before the reply existed and a Gateway stopped for a while.
const PICKUP_REPLY_WINDOW_MS = 10 * 60_000;
const PICKUP_OVERDUE_RECEIPTS = Object.freeze({
  ATTEMPT: 'pickup-overdue-reply-attempt',
  OUTCOME: 'pickup-overdue-reply-outcome'
});
// Only these outcomes prove the reply was not posted, so only they allow another try.
const NOT_POSTED_OUTCOMES = Object.freeze(['not_sent', 'rejected', 'rate_limited']);

// An offer is the accepted dispatch or a later offer to a new listener instance that may have reached it.
const LATEST_OFFER_SQL = `SELECT MAX(offer.created_at) FROM receipts offer WHERE offer.discord_id=m.discord_id
  AND (offer.kind=? OR (offer.kind=? AND json_extract(offer.detail, '$.outcome')<>?))`;
const offerParams = ['submitted', REOFFER_RECEIPT_KINDS.OUTCOME, REOFFER_OUTCOMES.NO_WRITE];

function latestOfferAt(state, messageId) {
  const row = state.db.prepare(`SELECT (${LATEST_OFFER_SQL}) AS offeredAt FROM messages m WHERE m.discord_id=?`)
    .get(...offerParams, messageId);
  return Date.parse(row?.offeredAt ?? '');
}

function pickedUp(state, messageId) {
  return Boolean(state.db.prepare('SELECT 1 FROM receipts WHERE kind=? AND discord_id=? LIMIT 1').get(NATIVE_ACK_RECEIPT, messageId));
}

const listenerHold = message => message?.state === MESSAGE_STATES.SUBMITTED && message.provider === PROVIDERS.CLAUDE;

// A click, another session's message and a watcher notice are not the operator's own writing.
function writtenByOperator(state, message) {
  if (message.authorId !== state.requireConfig().operatorId || message.decisionResult != null) return false;
  try {
    return !state.isInteractionMessage(message.id) && !state.getAgentMessage(message.id) && !state.getWatcherNotice(message.id);
  } catch {
    return false;
  }
}

function pickupOverdueSince(state, message, now = Date.now()) {
  if (!listenerHold(message) || pickedUp(state, message.id)) return null;
  const offeredAt = latestOfferAt(state, message.id);
  return now - offeredAt >= PICKUP_OVERDUE_MS ? new Date(offeredAt).toISOString() : null;
}

function listPickupOverdueCandidates(state) {
  return state.db.prepare(`SELECT m.discord_id AS id, (${LATEST_OFFER_SQL}) AS offeredAt FROM messages m
    WHERE m.state=? AND m.provider=? AND NOT EXISTS (SELECT 1 FROM receipts ack WHERE ack.kind=? AND ack.discord_id=m.discord_id)`)
    .all(...offerParams, MESSAGE_STATES.SUBMITTED, PROVIDERS.CLAUDE, NATIVE_ACK_RECEIPT)
    .map(row => ({ id: row.id, offeredAt: Date.parse(row.offeredAt ?? '') }));
}

function latestReplyReceipt(state, messageId) {
  return state.db.prepare('SELECT id, kind, detail, created_at FROM receipts WHERE discord_id=? AND kind IN (?, ?) ORDER BY id DESC LIMIT 1')
    .get(messageId, PICKUP_OVERDUE_RECEIPTS.ATTEMPT, PICKUP_OVERDUE_RECEIPTS.OUTCOME);
}

function notPosted(receipt) {
  try {
    return receipt.kind === PICKUP_OVERDUE_RECEIPTS.OUTCOME && NOT_POSTED_OUTCOMES.includes(JSON.parse(receipt.detail).outcome);
  } catch {
    return false;
  }
}

// The pickup is read in the transaction that records the attempt, and the attempt is saved before any post.
function beginPickupOverdueReply(state, messageId, { now = Date.now(), retryGapMs }) {
  return state.transaction(() => {
    const message = state.getMessage(messageId);
    if (!listenerHold(message) || pickedUp(state, messageId) || !writtenByOperator(state, message) ||
        !state.currentMessageBinding(message).current) return { started: false };
    const offeredAt = latestOfferAt(state, messageId);
    if (!(now - offeredAt < PICKUP_REPLY_WINDOW_MS)) return { started: false };
    if (now < offeredAt + PICKUP_OVERDUE_MS) return { started: false, dueAt: offeredAt + PICKUP_OVERDUE_MS };
    const previous = latestReplyReceipt(state, messageId);
    if (previous && !notPosted(previous)) return { started: false };
    const retryAt = previous ? Date.parse(previous.created_at) + retryGapMs : now;
    if (now < retryAt) return { started: false, dueAt: retryAt };
    const nonce = discordNonce(`pickup-overdue:${messageId}`);
    state.receipt(messageId, PICKUP_OVERDUE_RECEIPTS.ATTEMPT, { offeredAt: new Date(offeredAt).toISOString(), nonce });
    const attemptId = Number(state.db.prepare('SELECT last_insert_rowid() AS id').get().id);
    return { started: true, message, attemptId, nonce };
  });
}

function recordPickupOverdueReplyOutcome(state, messageId, attemptId, outcome, detail = {}) {
  return state.transaction(() => {
    if (Number(latestReplyReceipt(state, messageId)?.id) !== attemptId) return false;
    state.receipt(messageId, PICKUP_OVERDUE_RECEIPTS.OUTCOME, { ...detail, attemptId, outcome });
    return true;
  });
}

module.exports = {
  PICKUP_OVERDUE_MS, PICKUP_OVERDUE_RECEIPTS, PICKUP_REPLY_WINDOW_MS,
  beginPickupOverdueReply, listPickupOverdueCandidates, pickedUp, pickupOverdueSince, recordPickupOverdueReplyOutcome
};
