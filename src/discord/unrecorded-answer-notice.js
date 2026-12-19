'use strict';

const { createHash } = require('node:crypto');
const { Client, Routes } = require('discord.js');
const { sendDiscordMessage } = require('./http-transport');
const { caughtField, classifyDiscordRecoveryResponse } = require('./recovery-fetch');
const { classifyTransportReceiptError, holdAtHeaders } = require('./transport-receipts');
const { NOTICE_RETRY_GAP_MS } = require('./notice-retry-schedule');
const { rateLimitWaitEnd, storeRateLimitWait } = require('../state/transport-receipts');
const { ANSWER_NOTICE_KIND } = require('../state/decision/answer-notice-schedule');
const { ANSWER_NOTICE_OUTCOMES: OUTCOME } = require('../../dist/state/decision/answer-notice-outcome');
const {
  authorizeUnrecordedAnswerNotice, decisionFailureLocation, decisionFailureText, reserveUnrecordedAnswerNotice, settleUnrecordedAnswerNotice
} = require('../../dist/state/decision/deleted-answer-failures');
const {
  DECISION_ANSWER_EXPIRY_REASON, deferUnclaimedEndedAnswerNotice, recordEndedAnswerLookupFailure,
  reserveEndedAnswerNotice, settleEndedAnswerNotice
} = require('../../dist/state/decision/ended-answer-notice');

async function fetchNoticeChannel(client, id, signal) {
  if (!(client instanceof Client)) return client.channels.fetch(id, { force: true, signal });
  // Discord.js's channel manager drops the signal before calling REST.
  const data = await client.rest.get(Routes.channel(id), { signal });
  signal.throwIfAborted();
  return client.channels._add(data);
}

function startUnrecordedAnswerNotice(gateway, _click, _now, signal, waitForRecoveryOperation) {
  gateway.answerNotices.refresh(true, signal, waitForRecoveryOperation);
}

function flushEndedAnswerNotices(gateway, waitForRecoveryOperation, { signal } = {}) {
  gateway.answerNotices.refresh(true, signal, waitForRecoveryOperation);
}

async function startAnswerNotice(gateway, target, signal, waitForRecoveryOperation, saveOutcome, readFailed) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  gateway.controllers.add(controller);
  const work = sendAnswerNotice(gateway, target, controller.signal, waitForRecoveryOperation, saveOutcome, readFailed);
  gateway.inFlight.add(work);
  try {
    await work;
  } finally {
    signal?.removeEventListener('abort', abort);
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(work);
  }
}

async function sendAnswerNotice(gateway, target, signal, waitForRecoveryOperation, saveOutcome, readFailed) {
  const { state, recoveryTimeoutMs, connectionEpoch } = gateway;
  const { kind, interactionId, threadId, parentChannelId, guildId, threadDeletedAt } = target;
  const first = kind === ANSWER_NOTICE_KIND.FIRST;
  let live = threadDeletedAt === null;
  let channelId = live ? threadId : parentChannelId;
  const location = decisionFailureLocation(target);
  const describeFailure = `${interactionId} in ${location}: could not save its ${kind} answer notice`;
  const available = () => !signal.aborted && gateway.canSendDeliveryNotice() && gateway.connectionEpoch === connectionEpoch;
  const deadline = () => Date.now() + recoveryTimeoutMs;
  let attempt;
  let requestStarted = false;
  let chargeUnclaimedEnding = false;
  let rateLimit;
  let skippedRetryAt;
  let outcome = { kind: OUTCOME.SKIPPED };

  const readClaim = claim => {
    try {
      return claim();
    } catch (error) {
      readFailed();
      gateway.logger(`Decision click ${describeFailure}: ${decisionFailureText(error)}`);
      return null;
    }
  };
  if (!available()) return;
  if (first) {
    attempt = readClaim(() => reserveUnrecordedAnswerNotice(state, target, Date.now()));
    if (attempt === null) return;
  }
  try {
    const lookupTimeout = new AbortController();
    const lookupSignal = AbortSignal.any([signal, lookupTimeout.signal]);
    let lookup;
    const channel = await waitForRecoveryOperation(() => {
      if (!available()) return null;
      lookup = fetchNoticeChannel(gateway.client, channelId, lookupSignal).catch(error => {
        const { missingChannel, accessRefusal, rateLimit } = classifyDiscordRecoveryResponse(error);
        if (first || !live || channelId === parentChannelId || !missingChannel || accessRefusal || rateLimit) throw error;
        if (lookupSignal.aborted || !available()) return null;
        live = false;
        channelId = parentChannelId;
        return fetchNoticeChannel(gateway.client, channelId, lookupSignal);
      });
      return lookup;
    }, signal, deadline(), () => lookupTimeout.abort()).finally(async () => {
      if (lookupSignal.aborted) await Promise.allSettled([lookup]);
    });
    if (!available()) return;
    const thread = live && channelId !== parentChannelId;
    const permission = gateway.historyPermission(channel, { requireSend: true });
    const originalChannel = channel?.id === channelId && channel.guildId === guildId &&
      channel.isThread?.() === thread && (!thread || channel.parentId === parentChannelId);
    chargeUnclaimedEnding = channel != null && (!originalChannel || permission.known);
    if (!originalChannel || !permission.known || !permission.allowed) {
      throw new Error(live ? 'The original question channel is not available for a decision notice'
        : 'The original parent channel is not available for a decision notice');
    }
    let detail = 'Your answer could not be recorded and was dropped because the session that asked no longer holds this channel.';
    if (first) detail = 'Your answer has not been recorded yet. The Gateway will keep trying. The question stays open until your answer is recorded.';
    if (target.reason === DECISION_ANSWER_EXPIRY_REASON) detail = 'Your answer could not be recorded. Ask the question again to submit a new answer.';
    const content = live ? detail : `Discord thread ${threadId} was deleted. ${detail}`;
    const nonce = 'ds-' + createHash('sha256').update(`${kind}-answer:${interactionId}`).digest('base64url').slice(0, 21);
    const direct = gateway.discordToken && gateway.client?.rest;
    const post = async () => {
      if (!available()) return { kind: OUTCOME.SKIPPED };
      const authorized = readClaim(() => {
        if (first) return authorizeUnrecordedAnswerNotice(state, interactionId, attempt, live);
        attempt = reserveEndedAnswerNotice(state, interactionId, Date.now(), true);
        return attempt !== null;
      });
      if (!authorized) return { kind: OUTCOME.SKIPPED };
      requestStarted = true;
      const sent = direct
        ? await sendDiscordMessage({ token: gateway.discordToken, channelId, content, nonce, signal,
          timeoutMs: recoveryTimeoutMs, allowedMentions: { parse: [], replied_user: false },
          onRateLimit: (error, response) => holdAtHeaders(state, [{ notice: parentChannelId }], error, response?.headers) })
        : await channel.send({ content, nonce, enforceNonce: true, allowedMentions: { parse: [], repliedUser: false } });
      return { kind: sent?.id || sent?.messageId ? OUTCOME.POSTED : OUTCOME.UNKNOWN };
    };
    outcome = await (direct ? post() : waitForRecoveryOperation(post, signal, deadline()));
  } catch (error) {
    const classified = classifyTransportReceiptError(error);
    const { accessRefusal, missingChannel, rateLimit: limit } = classifyDiscordRecoveryResponse(error);
    chargeUnclaimedEnding ||= accessRefusal || missingChannel;
    if (limit) {
      rateLimit = { retryAfterMs: limit.retryAfterMs, at: caughtField(error, 'rateLimitedAt') ?? Date.now(),
        global: limit.global || caughtField(error, 'globalRateLimit') === true };
    }
    const retryAt = rateLimit ? rateLimitWaitEnd(rateLimit) : Date.now() + NOTICE_RETRY_GAP_MS;
    if (!requestStarted && !available() && !limit) outcome = { kind: OUTCOME.SKIPPED };
    else if (limit || !requestStarted || [OUTCOME.NOT_SENT, 'rejected', 'rate_limited'].includes(classified)) {
      outcome = { kind: OUTCOME.NOT_SENT, retryAt };
    } else outcome = { kind: OUTCOME.UNKNOWN };
  } finally {
    if (outcome.kind === OUTCOME.SKIPPED && !gateway.stopping && gateway.canSendDeliveryNotice() &&
        (signal.aborted || (gateway.connectionEpoch !== connectionEpoch && gateway.readyConnection !== gateway.connectionEpoch))) {
      skippedRetryAt = Date.now() + NOTICE_RETRY_GAP_MS;
    }
    if (attempt != null || outcome.kind === OUTCOME.NOT_SENT || (!first && skippedRetryAt !== undefined)) {
      saveOutcome(() => {
        if (rateLimit) storeRateLimitWait(state, rateLimit.global ? { global: true } : { notice: parentChannelId }, rateLimit);
        let exhausted;
        if (first) exhausted = settleUnrecordedAnswerNotice(state, interactionId, attempt, outcome, skippedRetryAt);
        else if (attempt != null) exhausted = settleEndedAnswerNotice(state, interactionId, attempt, outcome);
        else if (skippedRetryAt !== undefined || !chargeUnclaimedEnding) {
          deferUnclaimedEndedAnswerNotice(state, interactionId, Date.now(), skippedRetryAt ?? outcome.retryAt);
        }
        else exhausted = recordEndedAnswerLookupFailure(state, interactionId, Date.now(), true, outcome.retryAt);
        if (exhausted) gateway.logger(`Decision click ${interactionId} in ${location}: could not post the ${kind} answer notice after five tries`);
      }, describeFailure, outcome.retryAt);
    }
  }
}

module.exports = { startAnswerNotice, startUnrecordedAnswerNotice, flushEndedAnswerNotices };
