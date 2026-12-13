'use strict';

const { THREAD_DEACTIVATION_DETAILS, THREAD_RECEIPT_KINDS } = require('./thread-enrollment');
const { DECISION_NATIVE_OUTCOMES: HAND_OFF } = require('../../dist/state/decision/types');

const LATE_HAND_OFF = 'deleted-decision-hand-off';
const ANSWER_DELIVERY = {
  [HAND_OFF.SUBMITTED]: { outcome: 'delivered', sentence: 'The session received your recorded answer.' },
  [HAND_OFF.REJECTED]: { outcome: 'not_delivered', sentence: 'The session did not receive your recorded answer.' },
  [HAND_OFF.UNKNOWN]: { outcome: 'unknown', sentence: 'Your recorded answer may or may not have reached the session. Check the session before answering again.' }
};

function deletedOutcome(state, message) {
  return state.db.prepare(`SELECT json_extract(detail, '$.threadId') AS threadId,
      json_extract(detail, '$.previousState') AS previousState FROM receipts
    WHERE discord_id=? AND kind=? AND json_valid(detail) ORDER BY id DESC LIMIT 1`)
    .get(message.id, THREAD_RECEIPT_KINDS.DELETED_OUTCOME);
}

function acceptedBeforeDeletion(previousState, states) {
  return [states.SUBMITTED, states.REPLY_READY, states.REPLYING, states.REPLY_UNKNOWN, states.REPLIED].includes(previousState);
}

function canHaveLateEvidence(previousState, states) {
  return previousState === states.DISPATCHING || previousState === states.UNCERTAIN || acceptedBeforeDeletion(previousState, states);
}

function handOffFromDeletion(state, message, states, { previousState }) {
  const late = state.db.prepare(`SELECT json_extract(detail, '$.outcome') AS outcome FROM receipts
    WHERE discord_id=? AND kind=? AND json_valid(detail) ORDER BY id DESC LIMIT 1`).get(message.id, LATE_HAND_OFF)?.outcome;
  if (late === HAND_OFF.SUBMITTED || acceptedBeforeDeletion(previousState, states) || state.hasNativeAcknowledgment(message)) return HAND_OFF.SUBMITTED;
  if (late === HAND_OFF.REJECTED || previousState === states.ACCEPTED) return HAND_OFF.REJECTED;
  return HAND_OFF.UNKNOWN;
}

function retiredAnswerHandOff(state, message, states) {
  const deletion = deletedOutcome(state, message);
  return deletion ? handOffFromDeletion(state, message, states, deletion) : null;
}

function deletedDecisionThread(state, message, states) {
  if (!message?.decisionResult || !message.deliveryChannelId || message.deliveryChannelId === message.channelId) return null;
  if (message.state !== states.REPLY_FAILED && message.state !== states.DISPATCH_FAILED) return null;
  const thread = state.getThreadEnrollment(message.deliveryChannelId);
  if (!thread || thread.active || thread.detail !== THREAD_DEACTIVATION_DETAILS.DELETED ||
      thread.parentChannelId !== message.channelId || thread.guildId !== message.guildId) return null;
  if (message.state === states.DISPATCH_FAILED) return { threadId: thread.threadId, outcome: HAND_OFF.REJECTED };
  const deletion = deletedOutcome(state, message);
  if (!deletion || deletion.threadId !== thread.threadId) return null;
  return { ...deletion, outcome: handOffFromDeletion(state, message, states, deletion) };
}

function currentParent(state, message) {
  const route = state.currentMessageBinding({ ...message, deliveryChannelId: message.channelId });
  return route.current ? route.binding : null;
}

function parentForDeletedDecision(state, message, states) {
  return deletedDecisionThread(state, message, states) ? currentParent(state, message) : null;
}

function deletedEvidenceTarget(state, message, states) {
  const delivery = deletedDecisionThread(state, message, states);
  if (!canHaveLateEvidence(delivery?.previousState, states) || !currentParent(state, message)) return null;
  return delivery.threadId;
}

function recordLateHandOff(state, message, states, outcome, source) {
  const delivery = deletedDecisionThread(state, message, states);
  if (!canHaveLateEvidence(delivery?.previousState, states)) return null;
  const changed = delivery.outcome !== HAND_OFF.SUBMITTED && delivery.outcome !== outcome;
  if (changed) state.receipt(message.id, LATE_HAND_OFF, { outcome, source });
  return { changed, threadId: delivery.threadId, outcome: changed ? outcome : delivery.outcome };
}

function deletedAnswerReceived(threadId) {
  return `Discord thread ${threadId} was deleted. The answer was recorded as received.`;
}

function deletedDecisionStatus(state, message, states) {
  const delivery = deletedDecisionThread(state, message, states);
  if (!delivery) return null;
  const { threadId } = delivery;
  const { outcome, sentence } = ANSWER_DELIVERY[delivery.outcome];
  return { threadId, outcome, detail: `Discord thread ${threadId} was deleted. ${sentence}` };
}

function assertDecisionAnswerRecoverable(state, message, states, BindingError) {
  const status = deletedDecisionStatus(state, message, states);
  if (status) throw new BindingError(status.detail);
}

module.exports = { HAND_OFF, retiredAnswerHandOff, deletedDecisionThread, parentForDeletedDecision, deletedEvidenceTarget,
  recordLateHandOff, deletedAnswerReceived, deletedDecisionStatus, assertDecisionAnswerRecoverable };
