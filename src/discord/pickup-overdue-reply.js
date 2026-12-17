'use strict';

const { REACTION } = require('../acknowledgment');
const { caughtReader, caughtText } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');
const {
  PICKUP_OVERDUE_MS, beginPickupOverdueReply, listPickupOverdueCandidates, pickupOverdueDueAt, pickupOverdueReplyDue,
  recordPickupOverdueReplyOutcome
} = require('../state/pickup-overdue');

function pickupOverdueReplyText(messageId) {
  return `The Gateway had no pickup confirmation ${PICKUP_OVERDUE_MS / 60_000} minutes after the listener accepted this message. ` +
    'Later messages wait while this delivery holds the session. Do not send it again. ' +
    `Ask the session in its terminal to look up Discord message \`${messageId}\` and pick it up only if it has not already started working on it. ` +
    `${REACTION.ACKNOWLEDGED} means pickup was confirmed.`;
}

function createPickupOverdueReply({ state, send, canSend, track, wakeBy = () => {}, logger = () => {} }) {
  // A message refused without a due time stays refused while it is a candidate, so its transaction is not opened again.
  const refused = new Set();
  const posting = new Set();

  // A hand-over only tells the pickup watch when this message's check is due. A store that cannot be read gets the full
  // five minutes from now, the latest the offer can have been made.
  function noteHandOver(messageId) {
    let dueAt;
    try {
      dueAt = pickupOverdueDueAt(state, messageId);
    } catch {
      dueAt = Date.now() + PICKUP_OVERDUE_MS;
    }
    if (dueAt !== null) wakeBy(dueAt);
  }

  async function post(messageId, started) {
    let outcome = 'unknown';
    let detail = { error: 'Discord did not return a reply message id' };
    try {
      const sent = await send(started.message, {
        content: pickupOverdueReplyText(messageId),
        nonce: started.nonce,
        reaction: null,
        // Asked again just before the request, after any thread lookup. A stopped try is saved as not sent.
        canSendNotice: () => canSend() && pickupOverdueReplyDue(state, messageId),
        allowedMentions: { parse: [], repliedUser: true },
        reply: { messageReference: messageId, failIfNotExists: false }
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
      recordPickupOverdueReplyOutcome(state, messageId, started.attemptId, outcome, detail);
    } catch (error) {
      logger(`Pickup overdue reply outcome for ${messageId} was not saved: ${caughtText(error)}`);
    } finally {
      posting.delete(messageId);
    }
  }

  // Returns when the next check is due, or null when no listener message can still become overdue.
  function check(now = Date.now()) {
    let next = Infinity;
    let candidates;
    try {
      candidates = listPickupOverdueCandidates(state, now);
    } catch (error) {
      logger(`Pickup overdue check failed: ${caughtText(error)}`);
      return now + NOTICE_RETRY_GAP_MS;
    }
    const current = new Set(candidates.map(candidate => candidate.id));
    for (const id of refused) if (!current.has(id)) refused.delete(id);
    for (const { id, clock } of candidates) {
      if (refused.has(id)) continue;
      if (now < clock.dueAt) {
        next = Math.min(next, clock.dueAt);
        continue;
      }
      // A post is checked again one gap later, when a retry its outcome allows is due, without waiting for a store write.
      if (!canSend() || posting.has(id)) {
        next = Math.min(next, now + NOTICE_RETRY_GAP_MS);
        continue;
      }
      try {
        const started = beginPickupOverdueReply(state, id, { now, retryGapMs: NOTICE_RETRY_GAP_MS });
        if (started.started) {
          posting.add(id);
          track(post(id, started));
          next = Math.min(next, now + NOTICE_RETRY_GAP_MS);
        } else if (started.dueAt) next = Math.min(next, started.dueAt);
        else refused.add(id);
      } catch (error) {
        logger(`Pickup overdue check for ${id} failed: ${caughtText(error)}`);
        next = Math.min(next, now + NOTICE_RETRY_GAP_MS);
      }
    }
    return Number.isFinite(next) ? next : null;
  }

  return { check, noteHandOver };
}

module.exports = { createPickupOverdueReply, pickupOverdueReplyText };
