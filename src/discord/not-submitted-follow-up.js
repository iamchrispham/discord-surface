'use strict';

const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { caughtError } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');

const NOTICE_REASON_LIMIT = 300;
const DELETED_DECISION_NOTICE_BATCH = 20;
// Only these providers' not-submitted attempts get the notice and the timer. A provider is added once both texts are true
// for it: a Claude session that is not listening is demoted and waits for its listener, which neither text says.
const FOLLOW_UP_PROVIDERS = Object.freeze([PROVIDERS.CODEX]);
// The failure text says only that the message was not delivered and will not be tried again, which holds for every provider.
const FAILURE_NOTICE_PROVIDERS = Object.freeze([PROVIDERS.CODEX, PROVIDERS.CLAUDE]);

function reasonText(error) {
  try {
    return String(caughtError(error).message || 'unknown error').slice(0, NOTICE_REASON_LIMIT).replace(/[\s.]+$/, '');
  } catch {
    return 'an error that cannot be printed';
  }
}

// Copy that stays true however the later attempts end and names no cause beyond the error itself.
function notSubmittedNoticeText(error, retrying) {
  const reason = reasonText(error);
  return retrying
    ? `A delivery attempt for this message got no answer: ${reason}. The Gateway will retry it on its own.`
    : `A delivery attempt for this message did not go through: ${reason}. It will be tried again when the Gateway restarts or its connection recovers.`;
}

function dispatchFailedNoticeText(error) {
  return `This message was not delivered: ${reasonText(error)}. It will not be tried again. Send it again to retry.`;
}

// A button answer stays on record when it is not delivered, so its reply says so instead of asking for it again.
function decisionFailedNoticeText(decision, error, provider) {
  const text = `Your answer "${decision.answer}" is recorded, but the session did not receive it: ${reasonText(error)}. ` +
    'It will not be sent again, and you do not need to click or type it again: the session can read the recorded answer.';
  return provider === PROVIDERS.CLAUDE
    ? `${text} If the session's listener is older than the Gateway, relaunch the session on the current release so later answers reach it.`
    : text;
}

// A read that throws falls back to the row the outcome's own transition wrote, and the timer re-reads before it delivers.
function notSubmittedRow(state, messageId, outcome) {
  try {
    return state.getMessage(messageId);
  } catch {
    return outcome.message;
  }
}

// After a real dispatch ends not submitted: one durable notice on the message, a timed retry when the app server gave
// no answer, and one more notice if a refusal ends it, which recovery passes post again until one is sent. The recovery
// hand-off owns the timer, so stop clears it and a hung attempt holds no other work.
function createNotSubmittedFollowUp({ state, recoveryHandoff, send, deliver, stopping, track }) {
  // One entry per message with a timed retry queued. A refusal on any path marks it, so the retry stands down, and a
  // later attempt with no answer starts a fresh entry. Memory only, as the queued retry is.
  const queuedRetries = new Map();
  const retryKey = messageId => `not-submitted ${messageId}`;
  const noticesInFlight = new Set();

  function sendNotice(message, outcome, { failed = false, uncertain = false, decision = null, parentOnly = false } = {}) {
    const retrying = outcome.noAnswer === true;
    let attempt = { retrying };
    if (failed) attempt = { failed, ...(parentOnly ? { parentOnly } : {}) };
    let started;
    let noticeKey;
    try {
      if (uncertain) {
        const [hold] = state.listUncertainHolds(message.id);
        if (!hold) return;
        attempt = { uncertain, holdId: hold.holdId };
        noticeKey = `hold:${message.id}:${hold.holdId}`;
      } else if (failed) {
        noticeKey = `failed:${message.id}`;
      }
      if (noticesInFlight.has(noticeKey)) return;
      started = state.beginNotSubmittedNotice(message.id, attempt);
    } catch { return; }
    if (!started.started) return;
    let kind = {};
    if (failed) kind = { failed, try: started.try, ...(started.parent ? { parent: true } : {}) };
    if (uncertain) kind = { uncertain, holdId: started.holdId, try: started.try };
    let content = notSubmittedNoticeText(outcome.error, retrying);
    if (failed) content = decision ? decisionFailedNoticeText(decision, outcome.error, message.provider) : dispatchFailedNoticeText(outcome.error);
    if (uncertain) content = 'This message may or may not have reached the session. Later messages for this session wait until delivery is settled.\n' +
      `\`discord-surface recover --message-id ${message.id} --resolution submitted\` if the session shows it received the message.\n` +
      `\`discord-surface recover --message-id ${message.id} --resolution not_submitted\` to resend only if you can confirm it never reached the session. ` +
      'A wrong choice can deliver it twice.';
    if (noticeKey) noticesInFlight.add(noticeKey);
    const work = (async () => {
      let sentToDiscord = false;
      try {
        const sent = await send(message, {
          content,
          nonce: started.nonce,
          reaction: null,
          ...(failed && decision ? { decisionFailure: true, decisionParent: started.parent === true } : {}),
          ...(uncertain ? { uncertain: true, holdId: started.holdId } : {}),
          allowedMentions: { parse: [], repliedUser: false },
          // An answer's id is the click's, which is no message, so its reply goes under the question.
          reply: { messageReference: decision?.questionMessageId ?? message.id, failIfNotExists: false }
        });
        const noticeMessageId = sent?.id || sent?.messageId;
        sentToDiscord = Boolean(noticeMessageId);
        state.recordNotSubmittedNoticeOutcome(message.id, sentToDiscord ? 'sent' : 'unknown',
          { ...kind, ...(noticeMessageId ? { noticeMessageId } : { error: 'Discord did not return a notice message id' }) });
      } catch (error) {
        try { state.recordNotSubmittedNoticeOutcome(message.id, classifyTransportReceiptError(error), { ...kind, error: reasonText(error).slice(0, 200) }); } catch {}
      } finally {
        noticesInFlight.delete(noticeKey);
      }
      if (failed && decision && !started.parent && !parentOnly && !sentToDiscord && !stopping()) {
        await sendNotice(message, outcome, { failed, decision, parentOnly: true });
      }
    })();
    track(work);
    return work;
  }

  // The stored reason gives the same text as the first try, so with the same nonce a post that already landed shows once.
  function resendFailureNotice(message) {
    if (stopping() || !FAILURE_NOTICE_PROVIDERS.includes(message?.provider)) return;
    sendNotice(message, { error: new Error(message.error || 'unknown error') }, { failed: true, decision: message.decisionResult });
  }

  function noteUncertain(message) {
    if (stopping()) return;
    sendNotice(message, {}, { uncertain: true });
  }

  async function deliverHeld(messageId) {
    const held = state.getMessage(messageId);
    if (held?.state !== MESSAGE_STATES.ACCEPTED) return HANDOFF_NOT_RUN;
    const binding = state.currentMessageBinding(held);
    if (!binding.current || !binding.ready) return HANDOFF_NOT_RUN;
    const outcome = await deliver(held);
    // Any real dispatch of the message that again gets no answer, this one or work already in flight, queues this key
    // from its own outcome, so only a submission counts as recovered.
    return outcome?.status === 'submitted' ? outcome : HANDOFF_NOT_RUN;
  }

  // A thrown run keeps its entry for the requeued run, and an entry written since is not this run's to remove.
  async function retryHeld(messageId) {
    const queued = queuedRetries.get(messageId);
    const result = queued?.refused ? HANDOFF_NOT_RUN : await deliverHeld(messageId);
    if (queuedRetries.get(messageId) === queued) queuedRetries.delete(messageId);
    return result;
  }

  function noteNotSubmitted(message, outcome) {
    // Marked before any store read, so a read that throws cannot lose the refusal.
    const queued = outcome.noAnswer !== true && queuedRetries.get(message.id);
    if (queued) queued.refused = true;
    const held = notSubmittedRow(state, message.id, outcome);
    if (stopping()) return;
    if (held?.state === MESSAGE_STATES.DISPATCH_FAILED) {
      if (FAILURE_NOTICE_PROVIDERS.includes(held.provider)) sendNotice(message, outcome, { failed: true, decision: held.decisionResult });
      return;
    }
    if (held?.state !== MESSAGE_STATES.ACCEPTED) return;
    // A listener refusal below its limit is tried again on the timer, with no notice until it ends the message.
    if (outcome.retryRefusal === true) return queueRetry(message, outcome);
    if (!FOLLOW_UP_PROVIDERS.includes(held.provider)) return;
    sendNotice(message, outcome);
    if (outcome.noAnswer === true) queueRetry(message, outcome);
  }

  function queueRetry(message, outcome) {
    queuedRetries.set(message.id, { refused: false, refusalWait: outcome.retryRefusal === true });
    recoveryHandoff.retry(retryKey(message.id), () => retryHeld(message.id), outcome.error);
  }

  const waitingForRefusalRetry = messageId => queuedRetries.get(messageId)?.refusalWait === true &&
    recoveryHandoff.isPending(retryKey(messageId));

  return { noteNotSubmitted, noteUncertain, resendFailureNotice, waitingForRefusalRetry };
}

module.exports = { createNotSubmittedFollowUp, DELETED_DECISION_NOTICE_BATCH, FAILURE_NOTICE_PROVIDERS, FOLLOW_UP_PROVIDERS, notSubmittedNoticeText, notSubmittedRow };
