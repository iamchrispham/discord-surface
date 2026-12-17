'use strict';

const { MESSAGE_STATES, READINESS } = require('../state');
const { OWNER_BLOCKING_STATES, deliveryRouteId, hasCurrentNativeAcknowledgment, isDiscordId, nativeOwnerKey,
  ownerHoldScope, unreadyThreadHold } = require('./owner-hold');
const { HOLD_RELEASE } = require('./uncertain-hold-release');
const { pickupOverdueSince } = require('./pickup-overdue');
const { printedCommand } = require('../cli/printed-command');

const HOLD_REASON = Object.freeze({
  UNCERTAIN: 'uncertain_delivery',
  NOT_SUBMITTED: 'not_submitted',
  SENT: 'sent_not_acknowledged',
  PICKUP_OVERDUE: 'pickup_overdue',
  REPLYING: 'replying',
  THREAD: 'thread_not_ready'
});
// Endings that are not recovery commands.
const HOLD_ENDINGS = Object.freeze({ AUTOMATIC: 'automatic', PICKUP_OR_REPLY: 'pickup_or_session_reply' });

function holdDetails(state, message, notSubmitted) {
  const { id, state: phase, updatedAt } = message;
  if (phase === MESSAGE_STATES.UNCERTAIN) {
    if (!ownerHoldScope(state, message)) return null;
    return { reason: HOLD_REASON.UNCERTAIN, since: updatedAt,
      endsWith: printedCommand(`recover --message-id ${id} --resolution <submitted|not_submitted|${HOLD_RELEASE.resolution}>`) };
  }
  const routeId = deliveryRouteId(message);
  if (phase === MESSAGE_STATES.DISPATCHING || phase === MESSAGE_STATES.SUBMITTED) {
    const offeredAt = pickupOverdueSince(state, message);
    if (offeredAt) return { reason: HOLD_REASON.PICKUP_OVERDUE, since: offeredAt, endsWith: HOLD_ENDINGS.PICKUP_OR_REPLY };
    return { reason: HOLD_REASON.SENT, since: updatedAt, endsWith: HOLD_ENDINGS.AUTOMATIC };
  }
  if (phase === MESSAGE_STATES.REPLYING) return { reason: HOLD_REASON.REPLYING, since: updatedAt, endsWith: HOLD_ENDINGS.AUTOMATIC };
  const courier = state.getCourierAttempt(id);
  // Only courier recovery frees a hold the courier attempt still owns, while the Gateway runs or after a restart.
  const courierHold = courier && (!state.hasRetiredCourierAttempt(id, courier.attempt.receiptId) ||
    state.awaitsExplicitCourierRecovery(message));
  if (notSubmitted && !courierHold) return { reason: HOLD_REASON.NOT_SUBMITTED, since: notSubmitted.heldSince,
    endsWith: printedCommand(`recover --intake-channel-id ${routeId}`) };
  if (courier) return { reason: HOLD_REASON.NOT_SUBMITTED, since: notSubmitted?.heldSince ?? courier.attempt.createdAt,
    endsWith: printedCommand(`recover --courier-message-id ${id} --courier-attempt-id ${courier.attempt.attemptId}`) };
  const thread = unreadyThreadHold(state, message);
  if (!thread) return null;
  return { reason: HOLD_REASON.THREAD, threadState: thread.state, since: message.createdAt,
    endsWith: thread.state === READINESS.GAP || thread.state === READINESS.UNAVAILABLE
      ? printedCommand(`recover --intake-channel-id ${routeId}`) : HOLD_ENDINGS.AUTOMATIC };
}

// Status already loads the unresolved rows. Do not read completed history to count the queue behind a hold.
// The same pass gives a peer sender the facts status shows: a hold of its own, or waiting behind another.
function walkHeldSessions(state, messages, notSubmitted, decoded, compareDiscordIds) {
  const heldByMessage = new Map(notSubmitted.map(hold => [hold.messageId, hold]));
  const sessions = new Map();
  for (const message of messages) {
    if (!OWNER_BLOCKING_STATES.includes(message.state)) continue;
    const [row] = decoded(message.id, () => {
      if (message.state === MESSAGE_STATES.SUBMITTED && hasCurrentNativeAcknowledgment(state, message)) return null;
      return { message, hold: holdDetails(state, message, heldByMessage.get(message.id)) };
    });
    if (!row) continue;
    const key = nativeOwnerKey(message);
    const rows = sessions.get(key) || [];
    rows.push(row);
    sessions.set(key, rows);
  }
  const result = [];
  const deliveryHolds = new Map();
  for (const rows of sessions.values()) {
    const precedes = (a, b) => isDiscordId(a.id) && isDiscordId(b.id)
      ? compareDiscordIds(a.id, b.id) : a.createdAt.localeCompare(b.createdAt);
    rows.sort((a, b) => precedes(a.message, b.message));
    let sessionHold;
    const threadHolds = new Map();
    for (const { message, hold } of rows) {
      const deliveryChannelId = deliveryRouteId(message);
      const threadHold = threadHolds.get(deliveryChannelId);
      const predecessor = sessionHold || threadHold;
      const behind = Boolean(predecessor) && message.state === MESSAGE_STATES.ACCEPTED;
      if (behind) predecessor.waiting++;
      const listed = Boolean(hold) && !(hold.reason === HOLD_REASON.THREAD && threadHold);
      deliveryHolds.set(message.id, { reason: listed ? hold.reason : null, behind });
      if (!listed) continue;
      const entry = {
        provider: message.provider, nativeId: message.nativeId, generation: message.generation,
        messageId: message.id, channelId: message.channelId, deliveryChannelId, ...hold, waiting: 0
      };
      result.push(entry);
      if (hold.reason === HOLD_REASON.THREAD) threadHolds.set(deliveryChannelId, entry);
      else sessionHold ??= entry;
    }
  }
  return { heldSessions: result, deliveryHolds };
}

function listHeldSessions(...args) {
  return walkHeldSessions(...args).heldSessions;
}

module.exports = { HOLD_ENDINGS, HOLD_REASON, listHeldSessions, walkHeldSessions };
