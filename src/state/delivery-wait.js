'use strict';

const { COURIER_DELIVERY_STATUSES, MESSAGE_STATES } = require('../state');
const { hasCurrentNativeAcknowledgment } = require('./owner-hold');
const { HOLD_REASON } = require('./held-sessions');

// Why a delivery has no pickup yet, as a peer sender reads it. Never names or counts the other work.
const DELIVERY_WAIT = Object.freeze({
  WAITING_FOR_PICKUP: 'waiting_for_pickup',
  HELD_BEHIND_EARLIER_WORK: 'held_behind_earlier_work',
  NOT_WRITTEN: 'not_written',
  WRITE_UNKNOWN: 'write_unknown',
  ROUTE_NOT_READY: 'route_not_ready'
});

const ACKNOWLEDGMENT = Object.freeze({ NONE: 'none', CURRENT: 'current', STALE: 'stale' });

const COURIER = Object.freeze({ NONE: 'none', QUEUED: 'queued', CLAIMED: 'claimed', RETIRED: 'retired' });

// A guard refusal ends the attempt before the host call, so the request was not forwarded, as with a retirement.
const COURIER_FOR_STATUS = Object.freeze({
  [COURIER_DELIVERY_STATUSES.QUEUED_UNFORWARDED]: COURIER.QUEUED,
  [COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED]: COURIER.CLAIMED,
  [COURIER_DELIVERY_STATUSES.RETIRED]: COURIER.RETIRED,
  [COURIER_DELIVERY_STATUSES.GUARD_REFUSED]: COURIER.RETIRED
});

const UNFINISHED_STATES = Object.freeze([MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING,
  MESSAGE_STATES.UNCERTAIN, MESSAGE_STATES.SUBMITTED]);

// First match wins. test/delivery-wait-table.md lists these rows and the invariants checked over every combination.
function deliveryWaitFor({ state, acknowledgment, courier, readinessRefused, notSubmitted, behind }) {
  if (!UNFINISHED_STATES.includes(state) || acknowledgment === ACKNOWLEDGMENT.CURRENT) return null;
  if (courier === COURIER.CLAIMED || state === MESSAGE_STATES.UNCERTAIN || state === MESSAGE_STATES.DISPATCHING) {
    return DELIVERY_WAIT.WRITE_UNKNOWN;
  }
  if (state === MESSAGE_STATES.SUBMITTED) {
    if (courier === COURIER.NONE) return DELIVERY_WAIT.WAITING_FOR_PICKUP;
    return acknowledgment === ACKNOWLEDGMENT.NONE ? DELIVERY_WAIT.NOT_WRITTEN : DELIVERY_WAIT.WRITE_UNKNOWN;
  }
  if (acknowledgment === ACKNOWLEDGMENT.STALE) return DELIVERY_WAIT.WRITE_UNKNOWN;
  if (readinessRefused) return DELIVERY_WAIT.ROUTE_NOT_READY;
  if (behind && !notSubmitted) return DELIVERY_WAIT.HELD_BEHIND_EARLIER_WORK;
  return DELIVERY_WAIT.NOT_WRITTEN;
}

function acknowledgmentOf(state, message) {
  if (hasCurrentNativeAcknowledgment(state, message)) return ACKNOWLEDGMENT.CURRENT;
  return state.hasNativeAcknowledgment(message) ? ACKNOWLEDGMENT.STALE : ACKNOWLEDGMENT.NONE;
}

function courierOf(state, message) {
  const latest = state.getCourierAttempt(message.id);
  if (!latest) return COURIER.NONE;
  const row = state.getCourierDeliveryStatus(message.id).find(status => status.attemptId === latest.attempt.attemptId);
  return COURIER_FOR_STATUS[row?.status] ?? COURIER.NONE;
}

// `hold` is the walk's row for this message: the hold status lists for it, and whether it waits behind another.
function deliveryWaitFacts(state, message, hold) {
  const check = state.currentMessageBinding(message);
  return {
    state: message.state,
    acknowledgment: acknowledgmentOf(state, message),
    courier: courierOf(state, message),
    readinessRefused: check.current && state.dispatchRouteNotReady(check),
    notSubmitted: hold?.reason === HOLD_REASON.NOT_SUBMITTED,
    behind: hold?.behind === true
  };
}

module.exports = { ACKNOWLEDGMENT, COURIER, COURIER_FOR_STATUS, DELIVERY_WAIT, UNFINISHED_STATES, deliveryWaitFacts,
  deliveryWaitFor };
