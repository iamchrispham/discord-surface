'use strict';

const { MESSAGE_STATES, READINESS } = require('../state');
const { OWNER_BLOCKING_STATES, deliveryRouteId, hasCurrentNativeAcknowledgment, isDiscordId, nativeOwnerKey,
  ownerHoldScope, unreadyThreadHold } = require('./owner-hold');
const { HOLD_RELEASE } = require('./uncertain-hold-release');
const { printedCommand } = require('../cli/printed-command');

const HOLD_REASON = Object.freeze({
  UNCERTAIN: 'uncertain_delivery',
  NOT_SUBMITTED: 'not_submitted',
  SENT: 'sent_not_acknowledged',
  REPLYING: 'replying',
  THREAD: 'thread_not_ready'
});

// Why a delivery has no pickup yet, as a peer sender reads it. Never names or counts the other work.
const DELIVERY_WAIT = Object.freeze({
  WAITING_FOR_PICKUP: 'waiting_for_pickup',
  HELD_BEHIND_EARLIER_WORK: 'held_behind_earlier_work',
  NOT_WRITTEN: 'not_written',
  WRITE_UNKNOWN: 'write_unknown',
  ROUTE_NOT_READY: 'route_not_ready'
});

// A reply in progress means the session already took the message, so it waits for nothing.
const DELIVERY_WAIT_FOR_HOLD = Object.freeze({
  [HOLD_REASON.SENT]: DELIVERY_WAIT.WAITING_FOR_PICKUP,
  [HOLD_REASON.NOT_SUBMITTED]: DELIVERY_WAIT.NOT_WRITTEN,
  [HOLD_REASON.UNCERTAIN]: DELIVERY_WAIT.WRITE_UNKNOWN,
  [HOLD_REASON.THREAD]: DELIVERY_WAIT.ROUTE_NOT_READY,
  [HOLD_REASON.REPLYING]: null
});

// An uncertain row whose hold was released leaves the list, but its write is still unknown.
function unlistedDeliveryWait(message, behind) {
  if (behind) return DELIVERY_WAIT.HELD_BEHIND_EARLIER_WORK;
  return message.state === MESSAGE_STATES.UNCERTAIN ? DELIVERY_WAIT.WRITE_UNKNOWN : DELIVERY_WAIT.NOT_WRITTEN;
}

function holdDetails(state, message, notSubmitted) {
  const { id, state: phase, updatedAt } = message;
  if (phase === MESSAGE_STATES.UNCERTAIN) {
    if (!ownerHoldScope(state, message)) return null;
    return { reason: HOLD_REASON.UNCERTAIN, since: updatedAt,
      endsWith: printedCommand(`recover --message-id ${id} --resolution <submitted|not_submitted|${HOLD_RELEASE.resolution}>`) };
  }
  const routeId = deliveryRouteId(message);
  if (phase === MESSAGE_STATES.DISPATCHING || phase === MESSAGE_STATES.SUBMITTED) {
    return { reason: HOLD_REASON.SENT, since: updatedAt, endsWith: 'automatic' };
  }
  if (phase === MESSAGE_STATES.REPLYING) return { reason: HOLD_REASON.REPLYING, since: updatedAt, endsWith: 'automatic' };
  if (notSubmitted) return { reason: HOLD_REASON.NOT_SUBMITTED, since: notSubmitted.heldSince,
    endsWith: printedCommand(`recover --intake-channel-id ${routeId}`) };
  const courier = state.getCourierAttempt(id);
  if (courier) return { reason: HOLD_REASON.NOT_SUBMITTED, since: courier.attempt.createdAt,
    endsWith: printedCommand(`recover --courier-message-id ${id} --courier-attempt-id ${courier.attempt.attemptId}`) };
  const thread = unreadyThreadHold(state, message);
  if (!thread) return null;
  return { reason: HOLD_REASON.THREAD, threadState: thread.state, since: message.createdAt,
    endsWith: thread.state === READINESS.GAP || thread.state === READINESS.UNAVAILABLE
      ? printedCommand(`recover --intake-channel-id ${routeId}`) : 'automatic' };
}

// Status already loads the unresolved rows. Do not read completed history to count the queue behind a hold.
// The same pass gives each unfinished message its delivery wait, so status and a peer sender cannot disagree.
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
  const deliveryWaits = new Map();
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
      if (!hold || (hold.reason === HOLD_REASON.THREAD && threadHold)) {
        deliveryWaits.set(message.id, unlistedDeliveryWait(message, behind));
        continue;
      }
      deliveryWaits.set(message.id, DELIVERY_WAIT_FOR_HOLD[hold.reason]);
      const entry = {
        provider: message.provider, nativeId: message.nativeId, generation: message.generation,
        messageId: message.id, channelId: message.channelId, deliveryChannelId, ...hold, waiting: 0
      };
      result.push(entry);
      if (hold.reason === HOLD_REASON.THREAD) threadHolds.set(deliveryChannelId, entry);
      else sessionHold ??= entry;
    }
  }
  return { heldSessions: result, deliveryWaits };
}

function listHeldSessions(...args) {
  return walkHeldSessions(...args).heldSessions;
}

module.exports = { DELIVERY_WAIT, listHeldSessions, walkHeldSessions };
