'use strict';

const { MESSAGE_STATES, READINESS } = require('../state');
const { uncertainHoldReleasedAt } = require('./uncertain-hold-release');

const OWNER_BLOCKING_STATES = Object.freeze([MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING,
  MESSAGE_STATES.UNCERTAIN, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLYING]);

const nativeOwnerKey = message => `${message.provider}:${message.nativeId}`;
const deliveryRouteId = message => message.deliveryChannelId || message.channelId;
const ownerRouteKey = message => `${nativeOwnerKey(message)}:${deliveryRouteId(message)}`;
const isDiscordId = value => typeof value === 'string' && /^\d+$/.test(value);

function hasCurrentNativeAcknowledgment(state, message) {
  return Boolean(message && state.hasNativeAcknowledgment(message) && state.currentMessageBinding(message).current);
}

function unreadyThreadHold(state, message) {
  const threadId = deliveryRouteId(message);
  if (message.state !== MESSAGE_STATES.ACCEPTED || threadId === message.channelId) return null;
  const enrollment = state.getMessageRoute(threadId)?.enrollment;
  if (!enrollment || enrollment.state === READINESS.READY) return null;
  if (state.hasMessageDispatchClaim?.(message.id) || state.getCourierAttempt?.(message.id)) return null;
  return { threadId, state: enrollment.state, adopted: Boolean(enrollment.adoptedAt) };
}

function ownerHoldScope(state, message) {
  if (message.state === MESSAGE_STATES.UNCERTAIN && uncertainHoldReleasedAt(state, message.id)) return null;
  return { ownerKey: nativeOwnerKey(message), threadId: unreadyThreadHold(state, message)?.threadId };
}

function ownerHoldCovers(scope, message) {
  return Boolean(scope && scope.ownerKey === nativeOwnerKey(message) && (!scope.threadId || scope.threadId === deliveryRouteId(message)));
}

function ownerHoldKey(scope) {
  return scope.threadId ? `${scope.ownerKey}:${scope.threadId}` : scope.ownerKey;
}

module.exports = { OWNER_BLOCKING_STATES, deliveryRouteId, hasCurrentNativeAcknowledgment, isDiscordId,
  nativeOwnerKey, ownerHoldCovers, ownerHoldKey, ownerHoldScope, ownerRouteKey, unreadyThreadHold };
