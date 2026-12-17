'use strict';

const { MESSAGE_STATES, NATIVE_ACK_RECEIPT, PROVIDERS, discordNonce } = require('../state');
const { REOFFER_OUTCOMES, REOFFER_RECEIPT_KINDS } = require('../cli/claude-submitted-reoffer');

const PICKUP_OVERDUE_MS = 5 * 60_000;
// Ten minutes after an offer with no pickup and no reply posted ends the reply for good, whatever is offered later: it
// covers rows from before the reply existed, a Gateway stopped for a while and a run of failed posts.
const PICKUP_REPLY_WINDOW_MS = 10 * 60_000;
// The window holds five tries a minute apart, and an offer inside it does not add more.
const PICKUP_REPLY_TRIES = 5;
const PICKUP_OVERDUE_RECEIPTS = Object.freeze({
  ATTEMPT: 'pickup-overdue-reply-attempt',
  OUTCOME: 'pickup-overdue-reply-outcome'
});
// Only these outcomes prove the reply was not posted, so only they allow another try.
const NOT_POSTED_OUTCOMES = Object.freeze(['not_sent', 'rejected', 'rate_limited']);
const OFFER_KINDS = Object.freeze(['submitted', REOFFER_RECEIPT_KINDS.ATTEMPT, REOFFER_RECEIPT_KINDS.OUTCOME]);

function detailOf(receipt) {
  try { return JSON.parse(receipt.detail); } catch { return null; }
}

// An offer is the accepted dispatch, or an offer to a new listener that may have reached it: every one but those whose
// saved outcome says nothing was written, including one whose outcome was never saved.
function offerTimes(state, messageId) {
  const times = [];
  let attemptAt = null;
  const receipts = state.db.prepare('SELECT kind, detail, created_at FROM receipts WHERE discord_id=? AND kind IN (?, ?, ?) ORDER BY id')
    .all(messageId, ...OFFER_KINDS);
  for (const receipt of receipts) {
    const at = Date.parse(receipt.created_at);
    if (receipt.kind === REOFFER_RECEIPT_KINDS.ATTEMPT) {
      if (attemptAt !== null) times.push(attemptAt);
      attemptAt = at;
    } else if (receipt.kind === REOFFER_RECEIPT_KINDS.OUTCOME) {
      if (detailOf(receipt)?.outcome !== REOFFER_OUTCOMES.NO_WRITE) times.push(attemptAt ?? at);
      attemptAt = null;
    } else {
      times.push(at);
    }
  }
  if (attemptAt !== null) times.push(attemptAt);
  return times.filter(Number.isFinite).sort((a, b) => a - b);
}

// Whether the message can still get the reply, and when its five minutes from the latest offer end.
function offerClock(state, messageId, now) {
  const times = offerTimes(state, messageId);
  if (!times.length) return null;
  const offeredAt = times.at(-1);
  const ended = times.some((at, index) => (times[index + 1] ?? now) - at >= PICKUP_REPLY_WINDOW_MS);
  return { offeredAt, ended, dueAt: offeredAt + PICKUP_OVERDUE_MS };
}

function pickedUp(state, messageId) {
  return Boolean(state.db.prepare('SELECT 1 FROM receipts WHERE kind=? AND discord_id=? LIMIT 1').get(NATIVE_ACK_RECEIPT, messageId));
}

const listenerHold = message => message?.state === MESSAGE_STATES.SUBMITTED && message.provider === PROVIDERS.CLAUDE;

// A click, another session's message and a watcher notice are not the operator's own writing. A read that fails throws, so
// the check tries the message again later.
function writtenByOperator(state, message) {
  if (message.authorId !== state.requireConfig().operatorId || message.decisionResult != null) return false;
  return !state.isInteractionMessage(message.id) && !state.getAgentMessage(message.id) && !state.getWatcherNotice(message.id);
}

// When the check is next due for a message just handed over, or null when it cannot get the reply. Reads only.
function pickupOverdueDueAt(state, messageId, now = Date.now()) {
  const row = state.db.prepare('SELECT state, provider FROM messages WHERE discord_id=?').get(messageId);
  if (!listenerHold(row) || pickedUp(state, messageId)) return null;
  const clock = offerClock(state, messageId, now);
  return clock && !clock.ended ? clock.dueAt : null;
}

// The send gate asks this right before the request: a pickup, a newer offer or the end of the ten minutes stops the post.
function pickupOverdueReplyDue(state, messageId, now = Date.now()) {
  if (pickedUp(state, messageId)) return false;
  const clock = offerClock(state, messageId, now);
  return Boolean(clock && !clock.ended && now >= clock.dueAt);
}

function pickupOverdueSince(state, message, now = Date.now()) {
  if (!listenerHold(message) || pickedUp(state, message.id)) return null;
  const clock = offerClock(state, message.id, now);
  return clock && (clock.ended || now >= clock.dueAt) ? new Date(clock.offeredAt).toISOString() : null;
}

// A message with no offer in the last ten minutes has ended, so the store skips it before its offers are read.
function listPickupOverdueCandidates(state, now = Date.now()) {
  return state.db.prepare(`SELECT m.discord_id AS id FROM messages m WHERE m.state=? AND m.provider=?
    AND NOT EXISTS (SELECT 1 FROM receipts ack WHERE ack.kind=? AND ack.discord_id=m.discord_id)
    AND EXISTS (SELECT 1 FROM receipts offer WHERE offer.discord_id=m.discord_id AND offer.kind IN (?, ?, ?) AND offer.created_at>?)`)
    .all(MESSAGE_STATES.SUBMITTED, PROVIDERS.CLAUDE, NATIVE_ACK_RECEIPT, ...OFFER_KINDS, new Date(now - PICKUP_REPLY_WINDOW_MS).toISOString())
    .map(row => ({ id: row.id, clock: offerClock(state, row.id, now) }))
    .filter(candidate => candidate.clock && !candidate.clock.ended);
}

function replyReceipts(state, messageId) {
  return state.db.prepare('SELECT id, kind, detail, created_at FROM receipts WHERE discord_id=? AND kind IN (?, ?) ORDER BY id')
    .all(messageId, PICKUP_OVERDUE_RECEIPTS.ATTEMPT, PICKUP_OVERDUE_RECEIPTS.OUTCOME);
}

function notPosted(receipt) {
  return receipt.kind === PICKUP_OVERDUE_RECEIPTS.OUTCOME && NOT_POSTED_OUTCOMES.includes(detailOf(receipt)?.outcome);
}

// The pickup is read in the transaction that records the attempt, and the attempt is saved before any post.
function beginPickupOverdueReply(state, messageId, { now = Date.now(), retryGapMs }) {
  return state.transaction(() => {
    const message = state.getMessage(messageId);
    if (!listenerHold(message) || pickedUp(state, messageId) || !writtenByOperator(state, message) ||
        !state.currentMessageBinding(message).current) return { started: false };
    const clock = offerClock(state, messageId, now);
    if (!clock || clock.ended) return { started: false };
    if (now < clock.dueAt) return { started: false, dueAt: clock.dueAt };
    const replies = replyReceipts(state, messageId);
    const previous = replies.at(-1);
    if (previous && !notPosted(previous)) return { started: false };
    if (replies.filter(receipt => receipt.kind === PICKUP_OVERDUE_RECEIPTS.ATTEMPT).length >= PICKUP_REPLY_TRIES) return { started: false };
    const retryAt = previous ? Date.parse(previous.created_at) + retryGapMs : now;
    if (now < retryAt) return { started: false, dueAt: retryAt };
    const nonce = discordNonce(`pickup-overdue:${messageId}`);
    state.receipt(messageId, PICKUP_OVERDUE_RECEIPTS.ATTEMPT, { offeredAt: new Date(clock.offeredAt).toISOString(), nonce });
    const attemptId = Number(state.db.prepare('SELECT last_insert_rowid() AS id').get().id);
    return { started: true, message, attemptId, nonce };
  });
}

function recordPickupOverdueReplyOutcome(state, messageId, attemptId, outcome, detail = {}) {
  return state.transaction(() => {
    if (Number(replyReceipts(state, messageId).at(-1)?.id) !== attemptId) return false;
    state.receipt(messageId, PICKUP_OVERDUE_RECEIPTS.OUTCOME, { ...detail, attemptId, outcome });
    return true;
  });
}

module.exports = {
  PICKUP_OVERDUE_MS, PICKUP_OVERDUE_RECEIPTS,
  beginPickupOverdueReply, listPickupOverdueCandidates, pickupOverdueDueAt, pickupOverdueReplyDue, pickupOverdueSince,
  recordPickupOverdueReplyOutcome
};
