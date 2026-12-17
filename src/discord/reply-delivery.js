const { caughtError } = require('./recovery-fetch');
const { deliveryRouteId } = require('../state/owner-hold');

function createReplyDelivery({ state, sendReply, prepareReply, ACK_WAITING, MESSAGE_STATES, classifyReplyError, onUnrecordedReply,
  stopping = () => false }) {
  const replyTurns = new Map();
  const replyOwners = new Map();

  // Replies on one route post one at a time, in the order they asked, so none lands between another's parts. A wait
  // lasts only as long as the deliveries ahead, which end within their own deadlines. A reply belongs to the delivery
  // holding or waiting for its turn until that delivery is stopped, so every other start leaves it alone.
  function takeReplyTurn(message, signal) {
    const owner = replyOwners.get(message.id);
    if (owner && !owner.signal?.aborted) return { owned: true, release() {} };
    const routeId = deliveryRouteId(message);
    const ahead = replyTurns.get(routeId);
    const done = Promise.withResolvers();
    const last = ahead ? ahead.then(() => done.promise) : done.promise;
    const self = { signal };
    replyTurns.set(routeId, last);
    replyOwners.set(message.id, self);
    last.then(() => { if (replyTurns.get(routeId) === last) replyTurns.delete(routeId); });
    return {
      ahead,
      release() {
        if (replyOwners.get(message.id) === self) replyOwners.delete(message.id);
        done.resolve();
      }
    };
  }

  async function deliverReply(message, result, signal) {
    if (result.message?.state !== 'reply_ready') return result;
    if (prepareReply) {
      try {
        const preparation = prepareReply(result.message.id, signal);
        const prepared = preparation ? await preparation : preparation;
        if (prepared === ACK_WAITING) return { ...result, message: state.getMessage(result.message.id) };
      }
      catch (error) { return { ...result, message: state.getMessage(result.message.id), error: caughtError(error) }; }
    }
    const turn = takeReplyTurn(result.message, signal);
    try {
      if (turn.ahead) await turn.ahead;
      // An owned reply is its owner's to post. Once the gateway is stopping, or when this delivery was stopped during
      // preparation or the wait, a reply that has not begun posts nothing and stays ready for the next start.
      if (turn.owned || stopping() || signal?.aborted && (prepareReply || turn.ahead)) {
        return { ...result, message: state.getMessage(result.message.id) };
      }
      return await postReply(message, result, signal);
    } finally {
      turn.release();
    }
  }
  async function postReply(message, result, signal) {
    let ready;
    try {
      ready = state.beginReply(result.message.id);
    } catch (error) {
      return { ...result, message: state.getMessage(result.message.id), error: caughtError(error) };
    }
    if (ready.sent) return { ...result, message: ready.message };
    try {
      return await sendParts(message, result, ready, signal);
    } catch (error) {
      // A write that records the outcome failed, so the row stays replying and holds the owner's later messages.
      onUnrecordedReply?.(ready.message.id);
      throw error;
    }
  }
  async function sendParts(message, result, ready, signal) {
    const parts = ready.message.replyParts?.length ? ready.message.replyParts : [{ index: 0, content: ready.message.replyText, nonce: ready.message.replyNonce, state: 'sending' }];
    for (const part of parts) {
      if (part.state === 'sent') continue;
      if (signal?.aborted) return { ...result, message: state.markReplyFailure(ready.message.id, new Error('reply delivery stopped'), true, part.index) };
      try {
        state.assertMessageCurrent(ready.message.id, 'reply-send');
        if (!part.content.trim() && !part.fileManifest) {
          const skipped = state.markReplyPartSkipped(ready.message.id, part.index);
          if (skipped.state === 'replied') return { ...result, message: skipped };
          continue;
        }
        if (part.content.length > 2000) throw new Error('Discord reply part exceeds 2000 characters');
        const sent = await sendReply(message, { ...ready.message, replyText: part.content, replyNonce: part.nonce, replyPart: part });
        const replyId = sent?.id || sent?.messageId;
        if (!replyId) throw new Error('Discord did not return a message id');
        let saved;
        try {
          saved = state.markReplyPartSent(ready.message.id, part.index, replyId);
        } catch (error) {
          const current = state.getMessage(ready.message.id);
          if (current?.state !== MESSAGE_STATES.REPLY_UNKNOWN || typeof state.reconcileReplyDelivery !== 'function') throw error;
          saved = state.reconcileReplyDelivery(ready.message.id, 'sent', {
            partIndex: part.index,
            replyMessageId: replyId
          });
        }
        if (saved.state === 'replied') return { ...result, message: saved };
      } catch (caught) {
        const unknown = classifyReplyError(caught) === 'unknown';
        const error = caughtError(caught);
        return { ...result, message: state.markReplyFailure(ready.message.id, error, unknown, part.index), error };
      }
    }
    return { ...result, message: state.getMessage(ready.message.id) };
  }
  deliverReply.routeBusy = message => replyTurns.has(deliveryRouteId(message));
  return deliverReply;
}

module.exports = { createReplyDelivery };
