'use strict';

const { THREAD_DEACTIVATION_DETAILS, THREAD_RECEIPT_KINDS } = require('./thread-enrollment');
const { DECISION_NATIVE_OUTCOMES: HAND_OFF } = require('../../dist/state/decision/types');

const LATE_HAND_OFF = 'deleted-decision-hand-off';
const LATE_DECISION_ACCEPT = 'decision-answer-late-accepted';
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

function hasClaimedDecisionDispatch(state, message) {
  return Boolean(message?.decisionResult && state.hasMessageDispatchClaim(message.id));
}

function hasLateDecisionAccept(state, message) {
  return Boolean(state.db.prepare(`SELECT 1 FROM receipts
    WHERE kind=? AND discord_id=? AND CASE WHEN json_valid(detail) THEN
      json_type(detail, '$.provider')='text' AND json_extract(detail, '$.provider')=?
      AND json_type(detail, '$.nativeId')='text' AND json_extract(detail, '$.nativeId')=?
      AND json_type(detail, '$.generation')='integer' AND json_extract(detail, '$.generation')=?
    END LIMIT 1`)
    .get(LATE_DECISION_ACCEPT, message.id, message.provider, message.nativeId, message.generation));
}

function recordLateDecisionAccept(state, message) {
  if (!hasClaimedDecisionDispatch(state, message) || hasLateDecisionAccept(state, message)) return;
  const { provider, nativeId, generation } = message;
  state.receipt(message.id, LATE_DECISION_ACCEPT, { provider, nativeId, generation });
}

function hasDispatchUncertainty(state, messageId) {
  return Boolean(state.db.prepare("SELECT 1 FROM receipts WHERE discord_id=? AND kind LIKE 'dispatch-uncertain%' LIMIT 1").get(messageId));
}

function handOffFromDeletion(state, message, states, { previousState }, proposed = null) {
  if (proposed === HAND_OFF.SUBMITTED) return HAND_OFF.SUBMITTED;
  const late = state.db.prepare(`SELECT json_extract(detail, '$.outcome') AS outcome FROM receipts
    WHERE discord_id=? AND kind=? AND json_valid(detail) ORDER BY id DESC LIMIT 1`).get(message.id, LATE_HAND_OFF)?.outcome;
  if (late === HAND_OFF.SUBMITTED || acceptedBeforeDeletion(previousState, states) ||
      state.hasNativeAcknowledgment(message) || hasLateDecisionAccept(state, message)) return HAND_OFF.SUBMITTED;
  if (previousState === states.UNCERTAIN || hasDispatchUncertainty(state, message.id)) return HAND_OFF.UNKNOWN;
  if (proposed === HAND_OFF.REJECTED || late === HAND_OFF.REJECTED ||
      [states.ACCEPTED, states.DISPATCH_FAILED, states.REJECTED].includes(previousState)) return HAND_OFF.REJECTED;
  return HAND_OFF.UNKNOWN;
}

function retiredAnswerHandOff(state, message, states) {
  const deletion = deletedOutcome(state, message);
  return deletion ? handOffFromDeletion(state, message, states, deletion) : null;
}

function deletedDecisionThread(state, message, states) {
  if (!message?.decisionResult || !message.deliveryChannelId || message.deliveryChannelId === message.channelId) return null;
  if (![states.REPLY_FAILED, states.DISPATCH_FAILED, states.REPLIED, states.REJECTED].includes(message.state)) return null;
  const thread = state.getThreadEnrollment(message.deliveryChannelId);
  if (!thread || thread.active || thread.detail !== THREAD_DEACTIVATION_DETAILS.DELETED ||
      thread.parentChannelId !== message.channelId || thread.guildId !== message.guildId) return null;
  const recorded = message.state === states.REPLY_FAILED ? deletedOutcome(state, message) : null;
  if (recorded && recorded.threadId !== thread.threadId) return null;
  if (!recorded && message.state !== states.DISPATCH_FAILED && !hasClaimedDecisionDispatch(state, message)) return null;
  const deletion = recorded ?? { threadId: thread.threadId, previousState: message.state };
  return { ...deletion, outcome: handOffFromDeletion(state, message, states, deletion) };
}

function currentParent(state, message) {
  const route = state.currentMessageBinding({ ...message, deliveryChannelId: message.channelId });
  return route.current ? route.binding : null;
}

function parentForDeletedDecision(state, message, states) {
  return deletedDecisionThread(state, message, states) ? currentParent(state, message) : null;
}

function deletedEvidence(state, message, states) {
  return hasClaimedDecisionDispatch(state, message) ? deletedDecisionThread(state, message, states) : null;
}

function deletedEvidenceTarget(state, message, states) {
  const delivery = deletedEvidence(state, message, states);
  if (!delivery || !currentParent(state, message)) return null;
  return delivery.threadId;
}

function recordLateHandOff(state, message, states, outcome, source) {
  const delivery = deletedEvidence(state, message, states);
  if (!delivery) return null;
  const next = handOffFromDeletion(state, message, states, delivery, outcome);
  const changed = delivery.outcome !== next;
  if (changed) state.receipt(message.id, LATE_HAND_OFF, { outcome: next, source });
  return { changed, threadId: delivery.threadId, outcome: next };
}

function deletedAnswerReceived(threadId) {
  return `Discord thread ${threadId} was deleted. The answer was recorded as received.`;
}

function deletedDecisionNoticeText(threadId, delivery) {
  return `Discord thread ${threadId} was deleted. ${delivery.sentence}`;
}

function deletedDecisionNoticeTexts(threadId) {
  return Object.values(ANSWER_DELIVERY).map(delivery => deletedDecisionNoticeText(threadId, delivery));
}

function deletedDecisionStatus(state, message, states) {
  const delivery = deletedDecisionThread(state, message, states);
  if (!delivery) return null;
  const { threadId } = delivery;
  const result = ANSWER_DELIVERY[delivery.outcome];
  return { threadId, outcome: result.outcome, detail: deletedDecisionNoticeText(threadId, result) };
}

function assertDecisionAnswerRecoverable(state, message, states, BindingError) {
  const status = deletedDecisionStatus(state, message, states);
  if (status) throw new BindingError(status.detail);
}

module.exports = { HAND_OFF, LATE_DECISION_ACCEPT, retiredAnswerHandOff, deletedDecisionThread, parentForDeletedDecision,
  deletedEvidenceTarget, recordLateHandOff, recordLateDecisionAccept, deletedAnswerReceived, deletedDecisionStatus,
  assertDecisionAnswerRecoverable, hasDispatchUncertainty, deletedDecisionNoticeTexts };
