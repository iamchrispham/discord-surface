const { REACTION } = require('../acknowledgment');
const { READINESS, TRANSPORT_RECEIPT_OUTCOMES } = require('../state');
const { cancelResponseBody, readRetryAfter, sendDiscordMessage } = require('./http-transport');
const { caughtError, caughtReader, caughtText } = require('./recovery-fetch');

const isRateLimitText = text => typeof text === 'string' && /^RateLimitError(?:\[|$)/.test(text);
const isRateLimit = read => read('status') === 429 || read('code') === 429 ||
  isRateLimitText(read('name')) || isRateLimitText(read('message'));
const preRequestFailures = new WeakMap();
const RECEIPT_LOOKUP_FAILURE = Object.freeze({
  NOT_FOUND: 'not_found',
  RATE_LIMITED: 'rate_limited',
  PERMISSION_DENIED: 'permission_denied'
});
const RECEIPT_CLOSED_REASON = Object.freeze({ THREAD_ARCHIVED: 'thread_archived' });

function assertReceiptThreadOpen(channel) {
  if (channel?.archived === true) {
    throw Object.assign(new Error('Discord receipt thread is archived'), {
      outcome: 'not_sent', receiptClosedReason: RECEIPT_CLOSED_REASON.THREAD_ARCHIVED
    });
  }
}

function lookupFailureReason(read) {
  const status = read('status');
  const code = read('code');
  if ([401, 403].includes(status) || [50001, 50013].includes(code)) return RECEIPT_LOOKUP_FAILURE.PERMISSION_DENIED;
  if (status === 404 || [10003, 10008].includes(code)) return RECEIPT_LOOKUP_FAILURE.NOT_FOUND;
  if (isRateLimit(read)) return RECEIPT_LOOKUP_FAILURE.RATE_LIMITED;
  return null;
}

// A field whose getter throws says nothing about the send, so it reads as absent.
function classifyTransportReceiptError(error, read = caughtReader(error)) {
  const [outcome, status, code] = ['outcome', 'status', 'code'].map(key => read(key));
  if (outcome === 'not_sent') return 'not_sent';
  if (outcome !== 'sent' && TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) return outcome;
  if (isRateLimit(read)) return 'rate_limited';
  if ([400, 401, 403, 404].includes(status) || code === 50013) return 'rejected';
  return 'unknown';
}

function transportReceiptText(message, attempt) {
  if (attempt.readiness === 'ready') return 'Receipt: saved for this conductor.';
  return 'Receipt: saved. Delivery was paused when this receipt was prepared.';
}

async function sendGatewayTransportReceipt(gateway, message, receipt, waitForRecoveryOperation) {
  preRequestFailures.delete(receipt);
  const receiptRetry = receipt.retry === true;
  const controller = new AbortController();
  gateway.receiptControllers.add(controller);
  // A stop or deadline can land after the lookup or under the target read, and no request may start after it.
  const notStopped = () => {
    if (controller.signal.aborted) throw Object.assign(new Error('Discord receipt stopped before request'), { outcome: 'not_sent' });
  };
  // Set immediately before the first call that can change Discord: a failure before it sent nothing.
  let requested = false;
  let readingTarget = false;
  const beforeRequest = () => {
    notStopped();
    if (receiptRetry) assertReceiptThreadOpen(message.channel);
    requested = true;
  };
  try {
    let sendPromise;
    const stored = gateway.state.getMessage(message.id);
    if (receiptRetry || (stored?.deliveryChannelId && stored.deliveryChannelId !== stored.channelId)) {
      readingTarget = true;
      message = await waitForRecoveryOperation(
        () => gateway.threadDeliveryMessage(message, { receiptRetry }),
        controller.signal,
        Date.now() + gateway.recoveryTimeoutMs
      );
      readingTarget = false;
      gateway.state.assertMessageCurrent(message.id, 'transport-receipt-send');
      notStopped();
    }
    // discord.js channel.send drops the signal and uses the shared REST retry queue.
    if (gateway.discordToken && gateway.client?.rest && typeof globalThis.fetch === 'function') {
      if (receipt.reaction) {
        const channelId = message.channelId || message.channel.id;
        const targetMessageId = receipt.targetMessageId || message.id;
        const url = `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(targetMessageId)}/reactions/${encodeURIComponent(receipt.reaction)}/@me`;
        beforeRequest();
        sendPromise = globalThis.fetch(url, {
          method: 'PUT',
          headers: {
            Authorization: `Bot ${gateway.discordToken}`,
            'User-Agent': 'DiscordBot (discord-surface, 0.1.0)',
            'Content-Type': 'application/json'
          },
          signal: controller.signal
        }).then(async response => {
          if (!response?.ok) {
            const retryAfter = response?.status === 429 ? await readRetryAfter(response) : null;
            await cancelResponseBody(response);
            const error = new Error('Discord acknowledgment request rejected');
            error.status = response?.status;
            if (retryAfter) {
              error.retryAfter = retryAfter.raw;
              error.retryAfterMs = retryAfter.milliseconds;
            }
            throw error;
          }
          await cancelResponseBody(response);
          return { id: targetMessageId, targetMessageId, reaction: receipt.reaction };
        });
      } else {
        beforeRequest();
        sendPromise = sendDiscordMessage({
          token: gateway.discordToken, channelId: message.channelId || message.channel.id,
          content: receipt.content, nonce: receipt.nonce, signal: controller.signal,
          timeoutMs: gateway.recoveryTimeoutMs, allowedMentions: { parse: [], replied_user: false },
          messageReference: { message_id: receipt.reply?.messageReference ?? message.id, fail_if_not_exists: false }
        });
      }
    } else if (gateway.discordToken && gateway.client?.rest) {
      throw new Error('Discord transport receipt fetch is unavailable');
    } else {
      const react = target => {
        beforeRequest();
        return target.react(receipt.reaction);
      };
      const reactToFetchedMessage = async () => {
        const targetMessageId = receipt.targetMessageId || message.id;
        readingTarget = true;
        const source = await message.channel.messages.fetch(targetMessageId);
        readingTarget = false;
        gateway.state.assertMessageCurrent(message.id, 'native-ack-reaction');
        return react(source);
      };
      const targetMessageId = receipt.targetMessageId || message.id;
      if (!receipt.reaction) beforeRequest();
      sendPromise = receipt.reaction
        ? Promise.resolve(message.react && targetMessageId === message.id ? react(message) : reactToFetchedMessage())
          .then(() => ({ id: targetMessageId, targetMessageId, reaction: receipt.reaction }))
        : message.channel.send({
          content: receipt.content,
          nonce: receipt.nonce,
          enforceNonce: true,
          allowedMentions: receipt.allowedMentions,
          reply: receipt.reply
        });
    }
    return await waitForRecoveryOperation(
      () => sendPromise,
      controller.signal,
      Date.now() + gateway.recoveryTimeoutMs,
      () => controller.abort()
    );
  } catch (error) {
    if (requested) throw error;
    const read = caughtReader(error);
    const lookupFailure = readingTarget
      ? lookupFailureReason(read) || lookupFailureReason(caughtReader(read('cause')))
      : null;
    const closedReason = receiptRetry && read('receiptClosedReason') === RECEIPT_CLOSED_REASON.THREAD_ARCHIVED
      ? RECEIPT_CLOSED_REASON.THREAD_ARCHIVED
      : null;
    preRequestFailures.set(receipt, { lookupFailure, closedReason });
    const failure = caughtError(error, read);
    if (!failure.outcome) failure.outcome = 'not_sent';
    throw failure;
  } finally {
    gateway.receiptControllers.delete(controller);
  }
}

function createTransportReceiptDelivery({ state, sendTransportReceipt, trackReceipt }) {
  const receiptWork = new Set();

  function trackReceiptWork(work) {
    const tracked = Promise.resolve(work).catch(() => null);
    receiptWork.add(tracked);
    tracked.finally(() => receiptWork.delete(tracked)).catch(() => {});
    trackReceipt?.(tracked);
    return tracked;
  }

  async function issueTransportReceipt(message, options) {
    const started = state.beginTransportReceipt(message.id, options);
    if (!started.started) return started;
    const authorized = state.authorizeTransportReceipt(message.id, started.binding);
    if (!authorized) return state.recordTransportReceiptOutcome(message.id, 'stale', { reason: 'authorization changed before receipt send' });
    const payload = {
      ...authorized.attempt,
      content: transportReceiptText(message, authorized.attempt),
      reaction: authorized.attempt.readiness === READINESS.READY ? REACTION.SAVED : null,
      nonce: authorized.nonce,
      enforceNonce: true,
      allowedMentions: { parse: [], repliedUser: false },
      reply: { messageReference: message.id, failIfNotExists: false }
    };
    const sender = sendTransportReceipt || (async (source, receipt) => {
      if (!receipt.reaction) return source.channel?.send(receipt);
      let target = source;
      if (typeof target.react !== 'function') {
        target = await source.channel?.messages?.fetch?.(source.id);
      }
      if (typeof target?.react !== 'function') {
        throw new Error('Discord source message does not support reactions');
      }
      await target.react(receipt.reaction);
      return { messageId: source.id };
    });
    try {
      const sent = await sender(message, payload);
      const receiptMessageId = sent?.id || sent?.messageId;
      if (!receiptMessageId) throw new Error('Discord did not return a transport receipt message id');
      return state.recordTransportReceiptOutcome(message.id, 'sent', payload.reaction
        ? { reaction: payload.reaction, targetMessageId: message.id }
        : { receiptMessageId });
    } catch (error) {
      const read = caughtReader(error);
      const beforeRequest = preRequestFailures.get(payload);
      const outcome = beforeRequest ? 'not_sent' : classifyTransportReceiptError(error, read);
      const mayRetry = beforeRequest && !beforeRequest.closedReason &&
        beforeRequest.lookupFailure !== RECEIPT_LOOKUP_FAILURE.PERMISSION_DENIED;
      return state.recordTransportReceiptOutcome(message.id, outcome, {
        error: caughtText(error, read).slice(0, 200),
        ...(beforeRequest?.lookupFailure ? { lookupFailure: beforeRequest.lookupFailure } : {}),
        ...(beforeRequest?.closedReason ? { reason: beforeRequest.closedReason } : {}),
        ...(mayRetry ? { retryable: true } : {})
      });
    }
  }

  function launchTransportReceipt(message, options) {
    return trackReceiptWork(issueTransportReceipt(message, options));
  }

  async function waitForReceipts() {
    await Promise.allSettled([...receiptWork]);
  }

  return { issueTransportReceipt, launchTransportReceipt, waitForReceipts };
}

module.exports = {
  assertReceiptThreadOpen, classifyTransportReceiptError, createTransportReceiptDelivery,
  sendGatewayTransportReceipt, RECEIPT_CLOSED_REASON, RECEIPT_LOOKUP_FAILURE
};
