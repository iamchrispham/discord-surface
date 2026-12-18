'use strict';

const { caughtReader, caughtText } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');
const { VOICE_NO_TRANSCRIPT } = require('../voice-message');
const { VOICE_RESULTS } = require('../voice-transcript/types');
const { voiceTranscriptQuote } = require('../voice-transcript/quote');
const { beginVoiceMessageReply, readVoiceRefusals, recordVoiceMessageReplyOutcome, voiceReplyOwed } = require('../state/voice-message-reply');

const NO_TRANSCRIPT_CAUSES = Object.freeze({
  [VOICE_NO_TRANSCRIPT.NO_SPEECH_ENGINE]: 'no speech engine is set up on this machine',
  [VOICE_NO_TRANSCRIPT.TOO_LONG]: 'it is longer than the speech engine takes',
  [VOICE_NO_TRANSCRIPT.TOWN_HALL]: 'voice messages are not turned into text in Town Hall',
  [VOICE_NO_TRANSCRIPT.SILENT]: 'no speech was heard in it',
  [VOICE_NO_TRANSCRIPT.NOT_TRANSCRIBED]: 'the speech engine could not read it',
  [VOICE_NO_TRANSCRIPT.OUT_OF_TIME]: 'the speech engine took too long'
});

function voiceMessageReplyText(noTranscript) {
  const cause = NO_TRANSCRIPT_CAUSES[noTranscript];
  return `The Gateway could not turn this voice message into text${cause ? ` because ${cause}` : ''}. Please send it as text.`;
}

// A transcript is quoted back, in as many parts as it needs. Anything else gets the plain reply.
function replyParts(refusal) {
  if (refusal.result === VOICE_RESULTS.TEXT && typeof refusal.text === 'string') return voiceTranscriptQuote(refusal.text);
  return [voiceMessageReplyText(refusal.voiceMessage?.noTranscript)];
}

// A cursor over the receipts lets each check read only the refusals saved since the last one, whichever path saved them.
function createVoiceMessageReply({ state, send, canSend, track, logger = () => {} }) {
  let cursor = null;
  const due = new Map();
  const posting = new Set();

  async function post(entry, started) {
    const { refusal, parts } = entry;
    const id = refusal.discordId;
    let outcome = 'unknown';
    let detail = { error: 'Discord did not return a reply message id' };
    try {
      const sent = await send({ id, channelId: refusal.deliveryChannelId || refusal.channelId }, {
        content: parts[started.part ?? 0],
        nonce: started.nonce,
        reaction: null,
        canSendNotice: () => canSend() && voiceReplyOwed(state, refusal),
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
      // The saved outcome wakes the watch, whose next check posts the next part.
      if (recordVoiceMessageReplyOutcome(state, id, started.attemptId, outcome, detail) && outcome === 'sent' &&
          (started.part ?? 0) + 1 < parts.length) entry.at = 0;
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
      for (const refusal of read.refusals) due.set(refusal.discordId, { refusal, at: now, parts: replyParts(refusal) });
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
        const started = beginVoiceMessageReply(state, entry.refusal, { now, retryGapMs: NOTICE_RETRY_GAP_MS, parts: entry.parts.length });
        if (started.started) {
          posting.add(id);
          track(post(entry, started));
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
