'use strict';

const { THREAD_DEACTIVATION_DETAILS, THREAD_RECEIPT_KINDS } = require('./thread-enrollment');

function deletedBeforeDecisionHandOff(state, message, states) {
  if (state.hasNativeAcknowledgment(message)) return false;
  return Boolean(state.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=?
    AND json_extract(detail, '$.previousState') IN (?, ?, ?) LIMIT 1`)
    .get(message.id, THREAD_RECEIPT_KINDS.DELETED_OUTCOME, states.ACCEPTED, states.DISPATCHING, states.UNCERTAIN));
}

function deletedDecisionThread(state, message, states) {
  if (!message?.decisionResult || !message.deliveryChannelId || message.deliveryChannelId === message.channelId) return false;
  const thread = state.getThreadEnrollment(message.deliveryChannelId);
  if (!thread || thread.active || thread.detail !== THREAD_DEACTIVATION_DETAILS.DELETED ||
      thread.parentChannelId !== message.channelId || thread.guildId !== message.guildId) return false;
  if (message.state === states.DISPATCH_FAILED) return true;
  return message.state === states.REPLY_FAILED && deletedBeforeDecisionHandOff(state, message, states);
}

function parentForDeletedDecision(state, message, states) {
  if (!deletedDecisionThread(state, message, states)) return null;
  const route = state.currentMessageBinding({ ...message, deliveryChannelId: message.channelId });
  return route.current ? route.binding : null;
}

module.exports = { deletedBeforeDecisionHandOff, deletedDecisionThread, parentForDeletedDecision };
