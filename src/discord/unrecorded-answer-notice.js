'use strict';

const { createHash } = require('node:crypto');
const { Client, Routes } = require('discord.js');
const { sendDiscordMessage } = require('./http-transport');
const { discordRateLimit } = require('./recovery-fetch');
const { classifyTransportReceiptError } = require('./transport-receipts');
const {
  authorizeUnrecordedAnswerNotice, decisionFailureText, reserveUnrecordedAnswerNotice, settleUnrecordedAnswerNotice
} = require('../../dist/state/decision/deleted-answer-failures');

async function fetchNoticeParent(client, id, signal) {
  if (!(client instanceof Client)) return client.channels.fetch(id, { force: true, signal });
  // Discord.js's channel manager drops the signal before calling REST.
  const data = await client.rest.get(Routes.channel(id), { signal });
  signal.throwIfAborted();
  return client.channels._add(data);
}

function startUnrecordedAnswerNotice(gateway, click, now, signal, waitForRecoveryOperation) {
  if (signal?.aborted || !gateway.canSendDeliveryNotice()) return;
  const describeFailure = error => `${click.interactionId} in deleted thread ${click.channelId}: could not save its unrecorded answer notice: ${decisionFailureText(error)}`;
  let attempt;
  try {
    attempt = reserveUnrecordedAnswerNotice(gateway.state, click, now);
  } catch (error) {
    gateway.logger(`Decision click ${describeFailure(error)}`);
    return;
  }
  if (attempt === null) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  gateway.controllers.add(controller);
  const work = sendUnrecordedAnswerNotice(gateway, click, attempt, controller.signal, waitForRecoveryOperation);
  gateway.inFlight.add(work);
  const finished = () => {
    signal?.removeEventListener('abort', abort);
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(work);
  };
  work.then(finished, error => {
    finished();
    gateway.logger(`Decision click ${describeFailure(error)}`);
  }).catch(() => {});
}

async function sendUnrecordedAnswerNotice(gateway, click, attempt, signal, waitForRecoveryOperation) {
  const { state, recoveryTimeoutMs, connectionEpoch } = gateway;
  const { interactionId, channelId: threadId, binding } = click;
  const available = () => !signal?.aborted && gateway.canSendDeliveryNotice() && gateway.connectionEpoch === connectionEpoch;
  const deadline = () => Date.now() + recoveryTimeoutMs;
  let requestStarted = false;
  let outcome = { kind: 'skipped' };
  try {
    const lookupTimeout = new AbortController();
    const lookupSignal = AbortSignal.any([signal, lookupTimeout.signal]);
    let lookup;
    const parent = await waitForRecoveryOperation(() => {
      if (!available()) return null;
      lookup = fetchNoticeParent(gateway.client, binding.channelId, lookupSignal);
      return lookup;
    }, signal, deadline(), () => lookupTimeout.abort()).finally(async () => {
      if (lookupSignal.aborted) await Promise.allSettled([lookup]);
    });
    if (available()) {
      const permission = gateway.historyPermission(parent, { requireSend: true });
      if (parent?.id !== binding.channelId || parent.guildId !== binding.guildId || parent.isThread?.() !== false ||
          !permission.known || !permission.allowed) {
        throw new Error('The original parent channel is not available for a decision notice');
      }
      const content = `Discord thread ${threadId} was deleted. Your answer has not been recorded yet. ` +
        'The Gateway will keep trying. The question stays open until your answer is recorded.';
      const nonce = 'ds-' + createHash('sha256').update(`unrecorded-answer:${interactionId}`).digest('base64url').slice(0, 21);
      const direct = gateway.discordToken && gateway.client?.rest;
      const post = async () => {
        if (!available() || !authorizeUnrecordedAnswerNotice(state, interactionId, attempt)) return { kind: 'skipped' };
        requestStarted = true;
        const sent = direct
          ? await sendDiscordMessage({ token: gateway.discordToken, channelId: binding.channelId, content, nonce, signal,
            timeoutMs: recoveryTimeoutMs, allowedMentions: { parse: [], replied_user: false } })
          : await parent.send({ content, nonce, enforceNonce: true, allowedMentions: { parse: [], repliedUser: false } });
        return { kind: sent?.id || sent?.messageId ? 'posted' : 'unknown' };
      };
      outcome = await (direct ? post() : waitForRecoveryOperation(post, signal, deadline()));
    }
  } catch (error) {
    const classified = classifyTransportReceiptError(error);
    if (!requestStarted && !available()) outcome = { kind: 'skipped' };
    else if (!requestStarted || ['not_sent', 'rejected', 'rate_limited'].includes(classified)) {
      const delay = discordRateLimit(error)?.retryAfterMs;
      outcome = { kind: 'not_sent', ...(delay ? { retryAt: Date.now() + delay } : {}) };
    } else outcome = { kind: 'unknown' };
  }
  if (settleUnrecordedAnswerNotice(state, interactionId, attempt, outcome)) {
    gateway.logger(`Decision click ${interactionId} in deleted thread ${threadId}: could not post the unrecorded answer notice after five tries`);
  }
}

module.exports = { startUnrecordedAnswerNotice };
