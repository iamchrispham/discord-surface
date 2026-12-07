'use strict';

const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { caughtError } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');

const NOTICE_REASON_LIMIT = 300;
// Only these providers' failures get the notice and the timer. A provider is added once both texts are true for it: a
// Claude session that is not listening is demoted and waits for its listener, which neither text says.
const FOLLOW_UP_PROVIDERS = Object.freeze([PROVIDERS.CODEX]);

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

// After a real dispatch ends not submitted: one durable notice on the message, a timed retry when the app server gave
// no answer, and one more notice if a refusal ends it. The recovery hand-off owns the timer, so stop clears it and a hung
// attempt holds no other work.
function createNotSubmittedFollowUp({ state, recoveryHandoff, send, deliver, stopping, track }) {
  // One entry per message with a timed retry queued. A refusal on any path marks it, so the retry stands down, and a
  // later attempt with no answer starts a fresh entry. Memory only, as the queued retry is.
  const queuedRetries = new Map();

  function sendNotice(message, outcome, failed = false) {
    const retrying = outcome.noAnswer === true;
    const kind = failed ? { failed } : {};
    let started;
    try { started = state.beginNotSubmittedNotice(message.id, failed ? kind : { retrying }); } catch { return; }
    if (!started.started) return;
    const content = failed ? dispatchFailedNoticeText(outcome.error) : notSubmittedNoticeText(outcome.error, retrying);
    track((async () => {
      try {
        const sent = await send(message, {
          content,
          nonce: started.nonce,
          reaction: null,
          allowedMentions: { parse: [], repliedUser: false },
          reply: { messageReference: message.id, failIfNotExists: false }
        });
        const noticeMessageId = sent?.id || sent?.messageId;
        state.recordNotSubmittedNoticeOutcome(message.id, noticeMessageId ? 'sent' : 'unknown',
          { ...kind, ...(noticeMessageId ? { noticeMessageId } : { error: 'Discord did not return a notice message id' }) });
      } catch (error) {
        try { state.recordNotSubmittedNoticeOutcome(message.id, classifyTransportReceiptError(error), { ...kind, error: reasonText(error).slice(0, 200) }); } catch {}
      }
    })());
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
    const held = state.getMessage(message.id);
    if (stopping() || !FOLLOW_UP_PROVIDERS.includes(held?.provider)) return;
    if (held.state === MESSAGE_STATES.DISPATCH_FAILED) return sendNotice(message, outcome, true);
    if (held.state !== MESSAGE_STATES.ACCEPTED) return;
    sendNotice(message, outcome);
    if (outcome.noAnswer !== true) return;
    queuedRetries.set(message.id, { refused: false });
    recoveryHandoff.retry(`not-submitted ${message.id}`, () => retryHeld(message.id), outcome.error);
  }

  return { noteNotSubmitted };
}

module.exports = { createNotSubmittedFollowUp, notSubmittedNoticeText };
