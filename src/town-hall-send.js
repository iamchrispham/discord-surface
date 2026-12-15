'use strict';

const { setTimeout: waitFor } = require('node:timers/promises');
const { sendDiscordMessage } = require('./discord/http-transport');
const { encodeTownHallChild } = require('./town-hall-child');
const { DIRECT_POST_OUTCOMES, DIRECT_POST_PART_STATUSES } = require('../dist/direct-post/contracts');
const { TOWN_HALL_CHILD_KINDS, TOWN_HALL_CHILD_CONTRACT } = require('../dist/town-hall-child');
const { townHallRecipientsDigest } = require('../dist/peer/town-hall-plan');
const { CHILD_POST } = require('../dist/state/town-hall-journal/child-posts');
const { isTownHallDeadlineExpired } = require('../dist/state/town-hall-journal/delivery-policy');
const { isTownHallSourceDeleted, TOWN_HALL_SOURCE_DELETED_MESSAGE } = require('../dist/state/town-hall-journal/source-access');

const RATE_LIMIT_BUDGET_MS = 60_000;
const ACTIVE_ROOM_POST = new Set([DIRECT_POST_PART_STATUSES.CLAIMED, DIRECT_POST_PART_STATUSES.IN_FLIGHT]);

function childContent(broadcast, recipient, roomMessageId, recipientsDigest, token) {
  const { plan, journalKey } = broadcast;
  return encodeTownHallChild({
    id: recipient.packetId, kind: TOWN_HALL_CHILD_KINDS.REQUEST, source: plan.source, target: recipient.target,
    replyTo: null, routingVersion: TOWN_HALL_CHILD_CONTRACT.ROUTING_VERSION, purpose: TOWN_HALL_CHILD_CONTRACT.PURPOSE,
    scope: plan.scope, broadcastId: plan.broadcastId, journalKey, planFingerprint: plan.fingerprint,
    recipientsDigest, room: plan.townHall, roomMessageId
  }, token);
}

async function attemptPost({ token, channelId, content, nonce, fetchImpl, signal }) {
  try {
    const response = await sendDiscordMessage({ token, channelId, content, nonce, fetchImpl, signal });
    if (typeof response.id === 'string' && response.id.length) return { messageId: response.id };
    return { error: { outcome: DIRECT_POST_OUTCOMES.UNKNOWN, message: 'Discord response has an invalid message id' } };
  } catch (error) {
    return { error };
  }
}

async function runTownHallSend({ state, broadcast, posts, token, fetchImpl, signal,
  now = Date.now, wait = (ms, abortSignal) => waitFor(ms, undefined, { signal: abortSignal }) }) {
  const { journalKey, plan } = broadcast;
  const request = { token, fetchImpl, signal };
  const previouslyUnknown = new Map();
  for (const { packetId } of broadcast.recipients) {
    const post = posts.get(packetId);
    if (post?.state === CHILD_POST.UNKNOWN) previouslyUnknown.set(packetId, post.attemptId);
  }
  let waited = 0;
  function deliveryStop() {
    if (isTownHallSourceDeleted(state, plan.source)) return TOWN_HALL_SOURCE_DELETED_MESSAGE;
    return state.checkTownHallDelivery(journalKey) ||
      (isTownHallDeadlineExpired(plan.deadlineAt, now()) ? 'expired' : null) ||
      (signal?.aborted ? 'interrupted' : null);
  }

  async function rateLimitStop(error) {
    if (error.globalRateLimit) return 'global-rate-limit';
    const delay = error.retryAfterMs;
    if (!Number.isSafeInteger(delay) || delay < 0 || waited + delay > RATE_LIMIT_BUDGET_MS) return 'rate-limit-wait-exceeded';
    const stopped = deliveryStop();
    if (stopped) return stopped;
    const started = now();
    try { await wait(delay, signal); }
    catch (error) { if (signal?.aborted) return 'interrupted'; throw error; }
    waited += Math.max(delay, now() - started);
    return deliveryStop();
  }

  for (const part of state.getTownHallPublicationSet(journalKey).parts) {
    const { partId, content } = part;
    while (true) {
      const current = state.recoverTownHallPublication(journalKey, partId);
      if (current.status === DIRECT_POST_OUTCOMES.SENT) break;
      if (current.status === DIRECT_POST_OUTCOMES.UNKNOWN) return 'room-outcome-unknown';
      if (ACTIVE_ROOM_POST.has(current.status)) return 'room-post-in-progress';
      const stopped = deliveryStop();
      if (stopped) return stopped;
      const { claimed, publication } = state.reserveTownHallPublication(journalKey, partId);
      if (!claimed) continue;
      const { attemptId, nonce } = publication;
      const beforeRequest = deliveryStop();
      if (beforeRequest) {
        state.recordTownHallPublicationOutcome(journalKey, attemptId, DIRECT_POST_OUTCOMES.NOT_SENT, undefined, partId);
        return beforeRequest;
      }
      state.markTownHallPublicationInFlight(journalKey, attemptId, partId);
      const result = await attemptPost({ ...request, channelId: plan.townHall.channelId, content, nonce });
      if (!result.error) {
        state.recordTownHallPublicationOutcome(journalKey, attemptId, DIRECT_POST_OUTCOMES.SENT, { messageId: result.messageId }, partId);
        break;
      }
      const { error } = result;
      if (error.outcome === DIRECT_POST_OUTCOMES.RATE_LIMITED) {
        state.recordTownHallPublicationOutcome(journalKey, attemptId, DIRECT_POST_OUTCOMES.RATE_LIMITED, undefined, partId);
        const stopped = await rateLimitStop(error);
        if (stopped) return stopped;
        continue;
      }
      const notSent = error.outcome === DIRECT_POST_OUTCOMES.NOT_SENT;
      state.recordTownHallPublicationOutcome(journalKey, attemptId,
        notSent ? DIRECT_POST_OUTCOMES.NOT_SENT : DIRECT_POST_OUTCOMES.UNKNOWN, undefined, partId);
      if (!notSent) return 'room-outcome-unknown';
      return error.status === 401 ? 'credential-refused' : 'room-post-refused';
    }
  }

  const room = state.getTownHallPublicationSet(journalKey);
  if (!room.complete) return 'room-incomplete';
  const recipientsDigest = townHallRecipientsDigest(plan.recipients.map(entry => entry.target));
  for (const recipient of broadcast.recipients) {
    const { packetId, target } = recipient;
    while (true) {
      const stopped = deliveryStop();
      if (stopped) return stopped;
      const saved = posts.get(packetId);
      if (saved?.state === CHILD_POST.SENT || saved?.state === CHILD_POST.RECIPIENT_CHANGED) break;
      if (saved?.state === CHILD_POST.UNKNOWN) {
        if (previouslyUnknown.get(packetId) !== saved.attemptId) return 'child-outcome-unknown';
        break;
      }
      const content = childContent(broadcast, recipient, room.anchorMessageId, recipientsDigest, token);
      const { claimed, post } = posts.reserve(packetId);
      if (!claimed) {
        if (post.state === CHILD_POST.SENT || post.state === CHILD_POST.RECIPIENT_CHANGED) break;
        return post.state === CHILD_POST.UNKNOWN ? 'child-outcome-unknown' : 'child-post-in-progress';
      }
      const { attemptId, nonce } = post;
      const started = posts.start(packetId, attemptId, now);
      if (started.stopped) return started.stopped;
      if (started.post.state !== CHILD_POST.IN_FLIGHT) break;
      const result = await attemptPost({ ...request, channelId: target.channelId, content, nonce });
      if (!result.error) {
        posts.record(packetId, attemptId, { state: CHILD_POST.SENT, messageId: result.messageId });
        break;
      }
      const { error } = result;
      const notSent = [DIRECT_POST_OUTCOMES.NOT_SENT, DIRECT_POST_OUTCOMES.RATE_LIMITED].includes(error.outcome);
      posts.record(packetId, attemptId, {
        state: notSent ? CHILD_POST.NOT_SENT : CHILD_POST.UNKNOWN, reason: error.message,
        ...(typeof error.status === 'number' ? { status: error.status } : {})
      });
      if (!notSent) return 'child-outcome-unknown';
      if (error.status === 401) return 'credential-refused';
      if (error.outcome !== DIRECT_POST_OUTCOMES.RATE_LIMITED) {
        if (signal?.aborted) return 'interrupted';
        break;
      }
      const rateStop = await rateLimitStop(error);
      if (rateStop) return rateStop;
    }
  }
  for (const packetId of previouslyUnknown.keys()) {
    if (posts.get(packetId)?.state === CHILD_POST.UNKNOWN) return 'child-recovery-required';
  }
  return null;
}

module.exports = { runTownHallSend };
