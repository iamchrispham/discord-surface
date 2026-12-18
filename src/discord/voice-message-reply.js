'use strict';

const { caughtReader, caughtText } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');
const { VOICE_NO_TRANSCRIPT } = require('../voice-message');
const { beginVoiceMessageReply, readVoiceRefusals, recordVoiceMessageReplyOutcome } = require('../state/voice-message-reply');

const NO_TRANSCRIPT_CAUSES = Object.freeze({
  [VOICE_NO_TRANSCRIPT.NO_SPEECH_ENGINE]: 'no speech engine is set up on this machine'
});

function voiceMessageReplyText(noTranscript) {
  const cause = NO_TRANSCRIPT_CAUSES[noTranscript];
  return `The Gateway could not turn this voice message into text${cause ? ` because ${cause}` : ''}. Please send it as text.`;
}

// A cursor over the receipts lets each check read only the refusals saved since the last one, whichever path saved them.
function createVoiceMessageReply({ state, send, canSend, track, logger = () => {} }) {
  let cursor = null;
  const due = new Map();
  const posting = new Set();

  async function post(refusal, started) {
    const id = refusal.discordId;
    let outcome = 'unknown';
    let detail = { error: 'Discord did not return a reply message id' };
    try {
      const sent = await send({ id, channelId: refusal.deliveryChannelId || refusal.channelId }, {
        content: voiceMessageReplyText(refusal.voiceMessage?.noTranscript),
        nonce: started.nonce,
        reaction: null,
        canSendNotice: () => canSend() && Boolean(state.getBinding(refusal.channelId)?.active),
        allowedMentions: { parse: [], repliedUser: false },
        reply: { messageReference: id, failIfNotExists: false }
      });
      const replyMessageId = sent?.id || sent?.messageId;
      if (replyMessageId) {
        outcome = 'sent';
        detail = { replyMessageId };
      }
    } catch (error) {
      const read = caughtReader(error);
      outcome = classifyTransportReceiptError(error, read);
      detail = { error: caughtText(error, read).slice(0, 200) };
    }
    try {
      recordVoiceMessageReplyOutcome(state, id, started.attemptId, outcome, detail);
    } catch (error) {
      logger(`Voice message reply outcome for ${id} was not saved: ${caughtText(error)}`);
    } finally {
      posting.delete(id);
    }
  }

  // Returns when the next check is due, or null when no refusal can still get the reply.
  function check(now = Date.now()) {
    try {
      const read = readVoiceRefusals(state, cursor, now);
      cursor = read.latest;
      for (const refusal of read.refusals) due.set(refusal.discordId, { refusal, at: now });
    } catch (error) {
      logger(`Voice message reply check failed: ${caughtText(error)}`);
      return now + NOTICE_RETRY_GAP_MS;
    }
    let next = Infinity;
    for (const [id, entry] of due) {
      if (now < entry.at) {
        next = Math.min(next, entry.at);
        continue;
      }
      if (!canSend() || posting.has(id)) {
        next = Math.min(next, now + NOTICE_RETRY_GAP_MS);
        continue;
      }
      try {
        const started = beginVoiceMessageReply(state, entry.refusal, { now, retryGapMs: NOTICE_RETRY_GAP_MS });
        if (started.started) {
          posting.add(id);
          track(post(entry.refusal, started));
          entry.at = now + NOTICE_RETRY_GAP_MS;
        } else if (started.dueAt) entry.at = started.dueAt;
        else {
          due.delete(id);
          continue;
        }
        next = Math.min(next, entry.at);
      } catch (error) {
        logger(`Voice message reply for ${id} failed: ${caughtText(error)}`);
        next = Math.min(next, now + NOTICE_RETRY_GAP_MS);
      }
    }
    return Number.isFinite(next) ? next : null;
  }

  return { check };
}

module.exports = { createVoiceMessageReply, voiceMessageReplyText };
