'use strict';

const { createHash } = require('node:crypto');
const { Client, Routes } = require('discord.js');
const { sendDiscordMessage } = require('./http-transport');
const { caughtField, classifyDiscordRecoveryResponse } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');
const { deferAnswerNotice, clearAnswerNoticeWait } = require('./answer-notice-waits');
const { noticeWait, extendNoticeWait } = require('../state/notice-retries');
const { ANSWER_NOTICE_OUTCOMES: OUTCOME } = require('../../dist/state/decision/answer-notice-outcome');
const {
  authorizeUnrecordedAnswerNotice, decisionFailureText, reserveUnrecordedAnswerNotice, settleUnrecordedAnswerNotice
} = require('../../dist/state/decision/deleted-answer-failures');
const {
  listEndedAnswerNoticeTargets, recordEndedAnswerLookupFailure, reserveEndedAnswerNotice, settleEndedAnswerNotice
} = require('../../dist/state/decision/ended-answer-notice');

const BARE_RATE_LIMIT_WAIT_MS = 1_000;
const endingNoticesInFlight = new WeakMap();

async function fetchNoticeParent(client, id, signal) {
  if (!(client instanceof Client)) return client.channels.fetch(id, { force: true, signal });
  // Discord.js's channel manager drops the signal before calling REST.
  const data = await client.rest.get(Routes.channel(id), { signal });
  signal.throwIfAborted();
  return client.channels._add(data);
}

function readOrSaveNotice(gateway, describeFailure, operation) {
  try {
    return operation();
  } catch (error) {
    gateway.logger(`Decision click ${describeFailure}: ${decisionFailureText(error)}`);
    return null;
  }
}

function startUnrecordedAnswerNotice(gateway, click, now, signal, waitForRecoveryOperation) {
  const { interactionId, channelId: threadId, binding: { channelId: parentChannelId, guildId } } = click;
  startAnswerNotice(gateway, { interactionId, threadId, parentChannelId, guildId }, signal, waitForRecoveryOperation, {
    kind: 'unrecorded',
    resume: () => startUnrecordedAnswerNotice(gateway, click, Date.now(), undefined, waitForRecoveryOperation),
    reserve: () => reserveUnrecordedAnswerNotice(gateway.state, click, now),
    authorize: authorizeUnrecordedAnswerNotice,
    settle: settleUnrecordedAnswerNotice
  });
}

function flushEndedAnswerNotices(gateway, waitForRecoveryOperation, { retry = false, signal } = {}) {
  if (signal?.aborted || !gateway.canSendDeliveryNotice()) return;
  const targets = readOrSaveNotice(gateway, 'ending notices could not be read', () =>
    listEndedAnswerNoticeTargets(gateway.state, retry));
  for (const target of targets ?? []) startEndedAnswerNotice(gateway, target, signal, waitForRecoveryOperation, retry);
}

function startEndedAnswerNotice(gateway, target, signal, waitForRecoveryOperation, retry) {
  let inFlight = endingNoticesInFlight.get(gateway);
  if (!inFlight) endingNoticesInFlight.set(gateway, inFlight = new Map());
  const id = target.interactionId;
  const epoch = gateway.connectionEpoch;
  if (inFlight.get(id) === epoch) return;
  inFlight.set(id, epoch);
  const work = startAnswerNotice(gateway, target, signal, waitForRecoveryOperation, {
    kind: 'ended',
    resume: () => startEndedAnswerNotice(gateway, target, undefined, waitForRecoveryOperation, true),
    reserve: () => reserveEndedAnswerNotice(gateway.state, id, Date.now(), retry),
    lookupFailed: retryAt => recordEndedAnswerLookupFailure(gateway.state, id, Date.now(), retry, retryAt),
    settle: settleEndedAnswerNotice
  });
  const finished = () => {
    if (inFlight.get(id) === epoch) inFlight.delete(id);
  };
  if (work) work.then(finished, finished);
  else finished();
}

function startAnswerNotice(gateway, target, signal, waitForRecoveryOperation, notice) {
  if (signal?.aborted || !gateway.canSendDeliveryNotice()) return;
  const { interactionId, threadId, parentChannelId } = target;
  const describeFailure = `${interactionId} in deleted thread ${threadId}: could not save its ${notice.kind} answer notice`;
  const waitKey = `${notice.kind}:${interactionId}`;
  const defer = (retryAt = 0) => {
    const dueAt = Math.max(target.retryAt ?? 0, retryAt, noticeWait(gateway.state, parentChannelId));
    if (dueAt <= Date.now()) return false;
    deferAnswerNotice(gateway, waitKey, dueAt, notice.resume);
    return true;
  };
  const attempt = readOrSaveNotice(gateway, describeFailure, () => {
    if (defer()) return null;
    clearAnswerNoticeWait(gateway, waitKey);
    if (notice.kind === 'unrecorded') return notice.reserve();
  });
  if (attempt === null) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  gateway.controllers.add(controller);
  const work = sendAnswerNotice(gateway, target, attempt, controller.signal, waitForRecoveryOperation, notice, describeFailure, defer);
  gateway.inFlight.add(work);
  const finished = () => {
    signal?.removeEventListener('abort', abort);
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(work);
  };
  work.then(finished, error => {
    finished();
    gateway.logger(`Decision click ${describeFailure}: ${decisionFailureText(error)}`);
  }).catch(() => {});
  return work;
}

async function sendAnswerNotice(gateway, target, attempt, signal, waitForRecoveryOperation, notice, describeFailure, defer) {
  const { state, recoveryTimeoutMs, connectionEpoch } = gateway;
  const { interactionId, threadId, parentChannelId, guildId } = target;
  const available = () => !signal?.aborted && gateway.canSendDeliveryNotice() && gateway.connectionEpoch === connectionEpoch;
  const deadline = () => Date.now() + recoveryTimeoutMs;
  let requestStarted = false;
  let outcome = { kind: OUTCOME.SKIPPED };
  try {
    const lookupTimeout = new AbortController();
    const lookupSignal = AbortSignal.any([signal, lookupTimeout.signal]);
    let lookup;
    const parent = await waitForRecoveryOperation(() => {
      if (!available()) return null;
      lookup = fetchNoticeParent(gateway.client, parentChannelId, lookupSignal);
      return lookup;
    }, signal, deadline(), () => lookupTimeout.abort()).finally(async () => {
      if (lookupSignal.aborted) await Promise.allSettled([lookup]);
    });
    if (available()) {
      const permission = gateway.historyPermission(parent, { requireSend: true });
      if (parent?.id !== parentChannelId || parent.guildId !== guildId || parent.isThread?.() !== false ||
          !permission.known || !permission.allowed) {
        throw new Error('The original parent channel is not available for a decision notice');
      }
      const detail = notice.kind === 'ended'
        ? 'Your answer could not be recorded and was dropped because the session that asked no longer holds this channel.'
        : 'Your answer has not been recorded yet. The Gateway will keep trying. The question stays open until your answer is recorded.';
      const content = `Discord thread ${threadId} was deleted. ${detail}`;
      const nonce = 'ds-' + createHash('sha256').update(`${notice.kind}-answer:${interactionId}`).digest('base64url').slice(0, 21);
      const direct = gateway.discordToken && gateway.client?.rest;
      const post = async () => {
        if (!available() || defer() || !available()) return { kind: OUTCOME.SKIPPED };
        if (notice.kind === 'ended') {
          attempt = readOrSaveNotice(gateway, describeFailure, notice.reserve);
          if (attempt === null) return { kind: OUTCOME.SKIPPED };
        } else if (!notice.authorize(state, interactionId, attempt)) {
          return { kind: OUTCOME.SKIPPED };
        }
        requestStarted = true;
        const sent = direct
          ? await sendDiscordMessage({ token: gateway.discordToken, channelId: parentChannelId, content, nonce, signal,
            timeoutMs: recoveryTimeoutMs, allowedMentions: { parse: [], replied_user: false } })
          : await parent.send({ content, nonce, enforceNonce: true, allowedMentions: { parse: [], repliedUser: false } });
        return { kind: sent?.id || sent?.messageId ? OUTCOME.POSTED : OUTCOME.UNKNOWN };
      };
      outcome = await (direct ? post() : waitForRecoveryOperation(post, signal, deadline()));
    }
  } catch (error) {
    const classified = classifyTransportReceiptError(error);
    const limit = classifyDiscordRecoveryResponse(error).rateLimit;
    const now = Date.now();
    const retryAt = limit ? Math.min(Number.MAX_SAFE_INTEGER, now + (limit.retryAfterMs ?? BARE_RATE_LIMIT_WAIT_MS)) : undefined;
    if (limit && retryAt !== undefined) {
      const description = `${interactionId} in deleted thread ${threadId}: could not save its answer notice rate limit`;
      readOrSaveNotice(gateway, description, () =>
        extendNoticeWait(state, parentChannelId, retryAt, now, limit.global || caughtField(error, 'globalRateLimit') === true));
    }
    if (!requestStarted && !available()) outcome = { kind: OUTCOME.SKIPPED };
    else if (limit || !requestStarted || [OUTCOME.NOT_SENT, 'rejected', 'rate_limited'].includes(classified)) {
      outcome = { kind: OUTCOME.NOT_SENT, retryAt };
    } else outcome = { kind: OUTCOME.UNKNOWN };
  }
  let exhausted;
  if (attempt === undefined && outcome.kind === OUTCOME.NOT_SENT) {
    exhausted = readOrSaveNotice(gateway, describeFailure, () => notice.lookupFailed(outcome.retryAt));
  } else if (attempt != null) exhausted = notice.settle(state, interactionId, attempt, outcome);
  if (exhausted == null) return;
  if (exhausted) {
    gateway.logger(`Decision click ${interactionId} in deleted thread ${threadId}: could not post the ${notice.kind} answer notice after five tries`);
  } else if (outcome.kind === OUTCOME.NOT_SENT && outcome.retryAt !== undefined && available()) {
    readOrSaveNotice(gateway, describeFailure, () => defer(outcome.retryAt));
  }
}

module.exports = { startUnrecordedAnswerNotice, flushEndedAnswerNotices };
