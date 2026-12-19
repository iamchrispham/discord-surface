const { REACTION } = require('../acknowledgment');
const { MESSAGE_STATES, READINESS, TRANSPORT_RECEIPT_OUTCOMES } = require('../state');
const { deletedDecisionStatus, parentForDeletedDecision } = require('../state/decision-failure-notice');
const { noticeWait } = require('../state/notice-retries');
const { activeGlobalWait, reactionHold, receiptDestination, RECEIPT_WAIT_MAX_MS, storeRateLimitWait } = require('../state/transport-receipts');
const { cancelResponseBody, discordResponseError, extendRetryAfter, sendDiscordMessage } = require('./http-transport');
const { caughtError, caughtReader, caughtText, classifyDiscordRecoveryResponse, discordRateLimit,
  isDeletedChannelError } = require('./recovery-fetch');
const { withRequestSignal } = require('./rate-limit-wait');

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

function lookupFailureReason(read, rateLimit) {
  const status = read('status');
  const code = read('code');
  if ([401, 403].includes(status) || [50001, 50013].includes(code)) return RECEIPT_LOOKUP_FAILURE.PERMISSION_DENIED;
  if (status === 404 || [10003, 10008].includes(code)) return RECEIPT_LOOKUP_FAILURE.NOT_FOUND;
  if (rateLimit) return RECEIPT_LOOKUP_FAILURE.RATE_LIMITED;
  return null;
}

function recordPreRequestFailure(receipt, error, { readingTarget, receiptRetry = false, requestStarted = true }) {
  const read = caughtReader(error);
  const rateLimit = discordRateLimit(error, read);
  const lookupFailure = readingTarget
    ? lookupFailureReason(read, rateLimit) || lookupFailureReason(caughtReader(read('cause')), rateLimit)
    : null;
  const closedReason = receiptRetry && read('receiptClosedReason') === RECEIPT_CLOSED_REASON.THREAD_ARCHIVED
    ? RECEIPT_CLOSED_REASON.THREAD_ARCHIVED
    : null;
  preRequestFailures.set(receipt, { lookupFailure, closedReason, rateLimit, requestStarted });
  return caughtError(error, read);
}

// A field whose getter throws says nothing about the send, so it reads as absent.
function classifyTransportReceiptError(error, read = caughtReader(error)) {
  const [outcome, status, code] = ['outcome', 'status', 'code'].map(key => read(key));
  if (outcome === 'not_sent') return 'not_sent';
  if (outcome !== 'sent' && TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) return outcome;
  if (discordRateLimit(error, read)) return 'rate_limited';
  if ([400, 401, 403, 404].includes(status) || code === 50013) return 'rejected';
  return 'unknown';
}

// Counted from when the 429's headers arrived, so a body read later can only lengthen the hold, never restart it.
// `waits` names the waits the sender's own outcome stores for a 429 that is not global.
function holdAfterRateLimit(state, waits, error) {
  const read = caughtReader(error);
  const limit = classifyDiscordRecoveryResponse(error, read).rateLimit;
  if (!limit) return;
  try {
    const global = limit.global || read('globalRateLimit') === true;
    for (const wait of global ? [{ global }] : waits) {
      storeRateLimitWait(state, wait, { ...rateLimitFields(read), retryAfterMs: limit.retryAfterMs }, { capMs: RECEIPT_WAIT_MAX_MS });
    }
  } catch {} // A hold the store cannot save leaves each sender its own record of the 429.
}

// Gateway senders call this as a 429's headers arrive, so each wait is stored before anything awaits its body.
function holdAtHeaders(state, waits, error, headers) {
  holdAfterRateLimit(state, waits, Object.assign(error, { headers }));
}

function rateLimitFields(read) {
  const resetAfterMs = Math.ceil(Number(read('headers')?.get?.('x-ratelimit-reset-after') || NaN) * 1000);
  return { resetAfterMs, at: read('rateLimitedAt') };
}

function transportReceiptText(message, attempt) {
  if (attempt.readiness === 'ready') return 'Receipt: saved for this conductor.';
  return 'Receipt: saved. Delivery was paused when this receipt was prepared.';
}

async function sendGatewayTransportReceipt(gateway, message, receipt, waitForRecoveryOperation) {
  preRequestFailures.delete(receipt);
  const receiptRetry = receipt.retry === true;
  const receiptEpoch = gateway.lifecycleEpoch;
  const connectionEpoch = gateway.connectionEpoch;
  const controller = new AbortController();
  gateway.receiptControllers.add(controller);
  // A stop or deadline can land after the lookup or under the target read, and no request may start after it.
  const notStopped = () => {
    if (receipt.canSendNotice && (!receipt.canSendNotice() || connectionEpoch !== gateway.connectionEpoch)) {
      throw Object.assign(new Error('Discord notice paused before request'), { outcome: 'not_sent', noticeSkipped: true });
    }
    if (controller.signal.aborted || !gateway.isCurrentLifecycle(receiptEpoch)) {
      throw Object.assign(new Error('Discord receipt stopped before request'), { outcome: 'not_sent' });
    }
  };
  // Set immediately before the first call that can change Discord: a failure before it sent nothing.
  let writeStarted = false;
  let requestStarted = false;
  let readingTarget = false;
  let rateLimitError;
  let reactionChannelId;
  let held = false;
  let content = receipt.content;
  const waits = () => [receipt.reaction && { reaction: reactionChannelId }, receipt.wait].filter(Boolean);
  const holdFromHeaders = (error, headers) => holdAtHeaders(gateway.state, waits(), error, headers);
  const beforeLookup = () => {
    notStopped();
    requestStarted = true;
  };
  const beforeRequest = () => {
    notStopped();
    let heldUntil = 0;
    if (receipt.reaction) {
      reactionChannelId = message.channelId || message.channel?.id;
      heldUntil = reactionHold(gateway.state, reactionChannelId);
    } else if (receipt.savedReceipt) {
      heldUntil = activeGlobalWait(gateway.state) ?? 0;
    }
    held = heldUntil > Date.now();
    if (held) throw Object.assign(new Error('Discord request waits out a rate limit'), { outcome: 'not_sent', heldUntil });
    if (receipt.uncertain) {
      const [hold] = gateway.state.listUncertainHolds(message.id);
      if (!hold || hold.holdId !== receipt.holdId) {
        throw Object.assign(new Error('The uncertain delivery has settled'), { outcome: 'stale' });
      }
      if (!gateway.state.currentMessageBinding(gateway.state.getMessage(message.id)).current) {
        throw Object.assign(new Error('The original binding changed before the hold notice was posted'), { outcome: 'stale' });
      }
    }
    if (receipt.decisionParent) {
      const stored = gateway.state.getMessage(message.id);
      if (!parentForDeletedDecision(gateway.state, stored, MESSAGE_STATES)) {
        throw Object.assign(new Error('The deleted decision thread no longer has its original parent binding'), { outcome: 'stale' });
      }
      content = deletedDecisionStatus(gateway.state, stored, MESSAGE_STATES).detail;
    }
    if (receipt.canSendNotice) {
      const until = noticeWait(gateway.state, message.channelId || message.channel?.id);
      if (until > Date.now()) {
        throw Object.assign(new Error('Discord notice destination is rate limited'), {
          outcome: 'not_sent', noticeSkipped: true, noticeDeferredUntil: until
        });
      }
    }
    if (receiptRetry) assertReceiptThreadOpen(message.channel);
    writeStarted = true;
  };
  try {
    let sendPromise;
    const stored = gateway.state.getMessage(message.id);
    if (receiptRetry || (stored?.deliveryChannelId && stored.deliveryChannelId !== stored.channelId)) {
      const lookupDeadline = Date.now() + gateway.recoveryTimeoutMs;
      readingTarget = true;
      if (receipt.decisionParent) {
        const parent = parentForDeletedDecision(gateway.state, stored, MESSAGE_STATES);
        if (!parent) throw Object.assign(new Error('The original parent binding changed before lookup'), { outcome: 'stale' });
        beforeLookup();
        const channel = await waitForRecoveryOperation(
          waitSignal => withRequestSignal(waitSignal, () => gateway.client.channels.fetch(parent.channelId, { force: true })),
          controller.signal, lookupDeadline, () => controller.abort());
        const permission = gateway.historyPermission(channel, { requireSend: true });
        if (channel?.id !== parent.channelId || channel.guildId !== parent.guildId || channel.isThread?.() !== false ||
            !permission.known || !permission.allowed) throw new Error('The original parent channel is not available for a decision notice');
        message = { ...message, channelId: parent.channelId, channel };
      } else {
        message = await waitForRecoveryOperation(
          () => gateway.threadDeliveryMessage(message, { receiptRetry, verifyThread: receipt.decisionFailure, beforeLookup, receiptEpoch }),
          controller.signal,
          lookupDeadline,
          () => controller.abort()
        );
        gateway.state.assertMessageCurrent(message.id, 'transport-receipt-send');
      }
      readingTarget = false;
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
            const error = discordResponseError(response, 'Discord acknowledgment request rejected');
            if (error.status === 429) {
              rateLimitError = error;
              holdFromHeaders(error, response.headers);
              await extendRetryAfter(response, error);
            }
            await cancelResponseBody(response);
            throw error;
          }
          await cancelResponseBody(response);
          return { id: targetMessageId, targetMessageId, reaction: receipt.reaction };
        });
      } else {
        beforeRequest();
        return await sendDiscordMessage({
          token: gateway.discordToken, channelId: message.channelId || message.channel.id,
          content, nonce: receipt.nonce, flags: receipt.flags, signal: controller.signal,
          timeoutMs: gateway.recoveryTimeoutMs, allowedMentions: { parse: [], replied_user: receipt.allowedMentions?.repliedUser === true },
          readErrorCode: receipt.decisionFailure && !receipt.decisionParent,
          messageReference: receipt.decisionParent ? null : { message_id: receipt.reply?.messageReference ?? message.id, fail_if_not_exists: false },
          onRateLimit: (error, response) => holdFromHeaders(error, response?.headers)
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
        beforeLookup();
        const source = await withRequestSignal(controller.signal, () => message.channel.messages.fetch(targetMessageId));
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
          content,
          nonce: receipt.nonce,
          enforceNonce: true,
          allowedMentions: receipt.allowedMentions,
          ...(receipt.flags ? { flags: receipt.flags } : {}),
          ...(receipt.decisionParent ? {} : { reply: receipt.reply })
        });
    }
    return await waitForRecoveryOperation(
      () => sendPromise,
      controller.signal,
      Date.now() + gateway.recoveryTimeoutMs,
      () => controller.abort()
    );
  } catch (error) {
    if (writeStarted && receipt.decisionFailure && !receipt.decisionParent &&
        gateway.isCurrentLifecycle(receiptEpoch) && isDeletedChannelError(error)) {
      gateway.markThreadDeliveryUnavailable(message, error);
    }
    if (writeStarted) {
      holdAfterRateLimit(gateway.state, waits(), rateLimitError ?? error);
      throw rateLimitError ?? error;
    }
    if (receipt.canSendNotice && (!receipt.canSendNotice() || connectionEpoch !== gateway.connectionEpoch)) {
      throw Object.assign(new Error('Discord notice paused before request'), { outcome: 'not_sent', noticeSkipped: true });
    }
    if (receipt.decisionParent && readingTarget && isDeletedChannelError(error)) {
      throw Object.assign(new Error(caughtText(error), { cause: error }), { outcome: 'stale' });
    }
    const failure = recordPreRequestFailure(receipt, error, { readingTarget, receiptRetry, requestStarted: requestStarted && !held });
    if (!failure.outcome) failure.outcome = 'not_sent';
    throw failure;
  } finally {
    gateway.receiptControllers.delete(controller);
  }
}

function createTransportReceiptDelivery({ state, sendTransportReceipt, trackReceipt, stopping = () => false }) {
  const receiptWork = new Set();
  const destinationWork = new Map();

  function trackReceiptWork(work) {
    const tracked = Promise.resolve(work).catch(() => null);
    receiptWork.add(tracked);
    tracked.finally(() => receiptWork.delete(tracked)).catch(() => {});
    trackReceipt?.(tracked);
    return tracked;
  }

  async function issueTransportReceipt(message, started) {
    if (!started.started) return started;
    const authorized = state.authorizeTransportReceipt(message.id, started.binding);
    if (!authorized) return state.recordTransportReceiptOutcome(message.id, 'stale', { reason: 'authorization changed before receipt send' });
    if (stopping()) return state.recordTransportReceiptOutcome(message.id, 'not_sent', {
      reason: 'Gateway stopped before receipt send', requestSkipped: true, retryable: Boolean(sendTransportReceipt)
    });
    if (authorized.rateLimitedUntil) return state.recordTransportReceiptOutcome(message.id, 'not_sent', {
      lookupFailure: RECEIPT_LOOKUP_FAILURE.RATE_LIMITED, requestSkipped: true, retryable: Boolean(sendTransportReceipt)
    });
    const payload = {
      ...authorized.attempt,
      content: transportReceiptText(message, authorized.attempt),
      reaction: authorized.attempt.readiness === READINESS.READY ? REACTION.SAVED : null,
      nonce: authorized.nonce,
      enforceNonce: true,
      allowedMentions: { parse: [], repliedUser: false },
      reply: { messageReference: message.id, failIfNotExists: false },
      savedReceipt: true,
      wait: { receipt: receiptDestination(authorized.message) }
    };
    const sender = sendTransportReceipt || (async (source, receipt) => {
      if (!receipt.reaction) return source.channel?.send(receipt);
      let target = source;
      if (typeof target.react !== 'function') {
        try {
          target = await source.channel?.messages?.fetch?.(source.id);
        } catch (error) {
          throw recordPreRequestFailure(receipt, error, { readingTarget: true });
        }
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
      const rateLimit = beforeRequest ? beforeRequest.rateLimit : discordRateLimit(error, read);
      const mayRetry = sendTransportReceipt && beforeRequest && !beforeRequest.closedReason &&
        beforeRequest.lookupFailure !== RECEIPT_LOOKUP_FAILURE.PERMISSION_DENIED;
      return state.recordTransportReceiptOutcome(message.id, outcome, {
        error: caughtText(error, read).slice(0, 200),
        ...(beforeRequest?.lookupFailure ? { lookupFailure: beforeRequest.lookupFailure } : {}),
        ...(beforeRequest?.closedReason ? { reason: beforeRequest.closedReason } : {}),
        ...(beforeRequest?.requestStarted === false ? { requestSkipped: true } : {}),
        ...(rateLimit ? { rateLimit: { ...rateLimitFields(read), retryAfterMs: rateLimit.retryAfterMs } } : {}),
        ...(mayRetry ? { retryable: true } : {})
      });
    }
  }

  async function queueTransportReceipt(message, options) {
    if (stopping()) return { started: false, reason: 'receipt-stopped' };
    const stored = state.getMessage(message.id);
    const destination = stored?.deliveryChannelId || stored?.channelId;
    const previous = destinationWork.get(destination);
    const started = state.beginTransportReceipt(message.id, previous ? { ...options, deferRetry: true } : options);
    if (!started.started && started.reason !== 'retry-deferred') return started;
    const deliver = () => {
      if (started.started) return issueTransportReceipt(message, started);
      if (stopping()) return { started: false, reason: 'receipt-stopped' };
      return issueTransportReceipt(message, state.beginTransportReceipt(message.id, options));
    };
    const work = previous ? previous.then(deliver, deliver) : deliver();
    destinationWork.set(destination, work);
    try {
      return await work;
    } finally {
      if (destinationWork.get(destination) === work) destinationWork.delete(destination);
    }
  }

  function launchTransportReceipt(message, options) {
    return trackReceiptWork(queueTransportReceipt(message, options));
  }

  async function waitForReceipts() {
    await Promise.allSettled([...receiptWork]);
  }

  return { issueTransportReceipt: queueTransportReceipt, launchTransportReceipt, waitForReceipts };
}

module.exports = {
  assertReceiptThreadOpen, classifyTransportReceiptError, createTransportReceiptDelivery, holdAtHeaders,
  rateLimitFields, sendGatewayTransportReceipt, RECEIPT_CLOSED_REASON, RECEIPT_LOOKUP_FAILURE
};
