'use strict';

const { caughtError, discordRateLimit, failedDeliveryLookupState, isDeletedChannelError } = require('./recovery-fetch');
const { assertReceiptThreadOpen } = require('./transport-receipts');
const { manifestFiles } = require('../direct-post-file');
const { isConfirmedThreadMismatch, threadRefusalReason } = require('./thread-enrollment');
const { needsReleasedReplyReference } = require('../state/uncertain-hold-release');

function releasedReplySource(state, message, part) {
  if (part?.index !== 0 || !needsReleasedReplyReference(state, message.id)) return null;
  return message.decisionResult?.questionMessageId ??
    (state.isInteractionMessage(message.id) ? state.interactionResponseTarget(message.id) : message.id);
}

// Fails before any send, so a converted value is not sent; an Error keeps the outcome the reply path gives it.
async function fetchReplyChannel(client, channelId) {
  try {
    return await client.channels?.fetch?.(channelId);
  } catch (error) {
    const fetchError = caughtError(error);
    if (fetchError !== error) fetchError.outcome = 'not_sent';
    throw fetchError;
  }
}

function createOutboundDeliveryHandlers({ bindingIdentityMatches, classifyRecoveryFailure, isRetryableFetchBoundary, recoveryFetch, assertPublicThread, storedChannelMatches, readDirectPostFileSnapshot, classifyReplyError, waitForAcknowledgment }) {
  return {
    markThreadDeliveryUnavailable(message, error) {
    if (discordRateLimit(error)) return;
    const stored = this.state.getMessage(message.id);
    if (!stored?.deliveryChannelId || stored.deliveryChannelId === stored.channelId) return;
    const binding = this.state.getBinding(stored.channelId);
    if (!bindingIdentityMatches(stored, binding)) return;
    const enrollment = this.state.getThreadEnrollment(stored.deliveryChannelId);
    if (!enrollment) return;
    if (isDeletedChannelError(error)) {
      this.retireDeletedThread(stored.deliveryChannelId);
      return;
    }
    if (this.state.holdsRefusedThread?.(enrollment, binding)) return;
    const { detail } = classifyRecoveryFailure(error);
    const refusal = threadRefusalReason(error);
    const retryableBoundary = isRetryableFetchBoundary(enrollment.state, enrollment.detail);
    if (['gap', 'unavailable'].includes(enrollment.state) && !retryableBoundary) return;
    const boundary = this.markThreadBoundary(stored.deliveryChannelId, refusal ? 'unavailable' : failedDeliveryLookupState(enrollment, detail),
      detail, null, null, binding, undefined, undefined, enrollment, refusal, undefined, false, isConfirmedThreadMismatch(error));
    if (!refusal && boundary?.active && isRetryableFetchBoundary(boundary.state, boundary.detail)) {
      return { boundary, binding, error: new Error(boundary.detail) };
    }
  },
    async threadDeliveryMessage(message, { receiptRetry = false, verifyThread = false, beforeLookup, receiptEpoch } = {}) {
    const stored = this.state.getMessage(message.id);
    if (!stored) return message;
    const deliveryChannelId = stored.deliveryChannelId || stored.channelId;
    const enrolledThread = deliveryChannelId !== stored.channelId;
    if (!enrolledThread && (!receiptRetry || message.channel?.isThread?.() === false)) return message;
    if (enrolledThread && !this.state.getMessageRoute(deliveryChannelId)) {
      throw Object.assign(new Error('Thread delivery has no active parent route'), { outcome: 'not_sent' });
    }
    const binding = enrolledThread ? this.state.getBinding(stored.channelId) : null;
    let channel;
    try {
      const fetchOptions = receiptRetry || verifyThread ? { force: true } : undefined;
      channel = !fetchOptions && message.channel?.id === deliveryChannelId ? message.channel :
        await recoveryFetch(() => {
          beforeLookup?.();
          return this.client.channels.fetch(deliveryChannelId, fetchOptions);
        });
      if (!enrolledThread && (channel?.id !== deliveryChannelId || !storedChannelMatches(channel, stored))) {
        throw new Error('Discord receipt channel does not match the stored message destination');
      }
      if (receiptRetry) assertReceiptThreadOpen(channel);
      if (enrolledThread) assertPublicThread(channel, binding, deliveryChannelId, this.client.user);
    }
    catch (error) {
      const deliveryError = caughtError(error);
      if (!receiptRetry && (receiptEpoch === undefined || this.isCurrentLifecycle(receiptEpoch))) {
        this.markThreadDeliveryUnavailable(stored, error);
      }
      deliveryError.outcome = 'not_sent';
      throw deliveryError;
    }
    return { ...message, channelId: deliveryChannelId, channel };
  },
    async sendReply(message, reply) {
    const stored = this.state.getMessage(message.id);
    const isThreadDelivery = Boolean(stored?.deliveryChannelId && stored.deliveryChannelId !== stored.channelId);
    message = await this.threadDeliveryMessage(message);
    this.state.assertMessageCurrent(reply.id, 'reply-send');
    if (typeof reply.replyText !== 'string' || reply.replyText.length > 2000) throw new Error('Discord reply must be at most 2000 characters per message');
    if (typeof reply.replyNonce !== 'string' || reply.replyNonce.length > 25) throw new Error('Discord reply nonce must be at most 25 characters');
    const channel = message.channel || await fetchReplyChannel(this.client, message.deliveryChannelId || message.channelId);
    if (!channel?.send) throw new Error('Discord reply channel is unavailable');
    // F12: an explicit guild/channel mismatch on the resolved destination is a
    // definitive not-sent outcome. Nothing is sent and the saved reply keeps its
    // stored tuple. Missing stored metadata stays compatible.
    if (!storedChannelMatches(channel, stored)) {
      throw Object.assign(new Error('Discord reply channel does not match the stored message destination'), { outcome: 'not_sent' });
    }
    this.state.assertMessageCurrent(reply.id, 'reply-send');
    const fileManifest = reply.replyPart?.fileManifest || null;
    const files = fileManifest
      ? manifestFiles(fileManifest).map(file => ({ attachment: readDirectPostFileSnapshot({ ...fileManifest, ...file }), name: file.filename }))
      : undefined;
    const reference = stored && releasedReplySource(this.state, stored, reply.replyPart);
    this.state.assertMessageCurrent(reply.id, 'reply-send');
    try {
      return await channel.send({
        content: reply.replyText,
        nonce: reply.replyNonce,
        enforceNonce: true,
        allowedMentions: { parse: [], ...(reference ? { repliedUser: false } : {}) },
        ...(reference ? { reply: { messageReference: reference, failIfNotExists: false } } : {}),
        ...(files ? { files } : {})
      });
    } catch (error) {
      const definitiveThreadRejection = isThreadDelivery &&
        ([403, 404].includes(Number(error?.status)) || error?.code === 50013);
      if (definitiveThreadRejection) this.markThreadDeliveryUnavailable(message, error);
      const sendError = caughtError(error);
      if (!sendError.outcome) sendError.outcome = classifyReplyError(error);
      throw sendError;
    }
  },
    prepareReply(messageId, signal) {
    if (signal?.aborted || this.stopping) return;
    return waitForAcknowledgment(this.state, messageId);
  },
    async sendAcknowledgment(message, reaction) {
    if (this.stopping) throw new Error('Discord acknowledgment stopped');
    this.state.assertMessageCurrent(message.id, 'native-ack-reaction');
    const interaction = this.state.isInteractionMessage?.(message.id);
    const targetMessageId = interaction ? this.state.interactionResponseTarget?.(message.id) : message.id;
    if (interaction && !targetMessageId) {
      throw Object.assign(new Error('interaction callback response target is unavailable'), {
        outcome: 'local_visibility_failure', visibility: 'local', targetMessageId: null
      });
    }
    let source = message;
    if (!source.channel && !(this.discordToken && this.client?.rest)) {
      const channel = await this.client.channels?.fetch?.(message.deliveryChannelId || message.channelId);
      if (!channel) throw new Error('Discord acknowledgment channel is unavailable');
      source = { ...message, channel };
    }
    this.state.assertMessageCurrent(message.id, 'native-ack-reaction');
    try {
      return await this.sendTransportReceipt(source, { reaction, targetMessageId: targetMessageId || message.id });
    } catch (error) {
      if ([400, 401, 403, 404].includes(Number(error?.status))) {
        error.visibility = 'local';
        error.targetMessageId = targetMessageId || message.id;
      }
      throw error;
    }
  }
  };
}

module.exports = { createOutboundDeliveryHandlers };
