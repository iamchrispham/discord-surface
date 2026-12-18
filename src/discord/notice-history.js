'use strict';

const { ChannelType, SnowflakeUtil } = require('discord.js');
const { deletedDecisionNoticeTexts } = require('../state/decision-failure-notice');
const { cancelResponseBody, fetchDiscordChannel } = require('./http-transport');
const { assertPublicThread, assertPublicThreadMetadata } = require('./thread-enrollment');
const { withRequestSignal } = require('./rate-limit-wait');

const HISTORY_LIMIT = 500;
const PAGE_LIMIT = 100;

function matchesNotice(item, lookup, authorId) {
  if (item.author?.id !== authorId || !lookup.contents.includes(item.content)) return false;
  const hasNonce = item.nonce != null;
  if (hasNonce && item.nonce !== lookup.nonce) return false;
  if (lookup.sourceMessageId === null) return hasNonce;
  if (lookup.requiresNonce && !hasNonce) return false;
  const replyTarget = item.message_reference?.message_id ?? item.reference?.messageId;
  return replyTarget === lookup.sourceMessageId;
}

async function fetchNoticePage(gateway, channel, options, signal, { useClientHistory = false } = {}) {
  if (useClientHistory || !gateway.discordToken || !gateway.client?.rest) {
    return withRequestSignal(signal, () => gateway.fetchHistory(channel, { ...options, cache: false, signal }));
  }
  const query = new URLSearchParams(options);
  const response = await globalThis.fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channel.id)}/messages?${query}`, {
    method: 'GET',
    headers: { Authorization: `Bot ${gateway.discordToken}`, 'User-Agent': 'DiscordBot (discord-surface, 0.1.0)' },
    signal
  });
  if (response.ok) return response.json();
  cancelResponseBody(response);
  return null;
}

async function findNoticeInHistory(gateway, channel, lookup, signal) {
  const authorId = gateway.client?.user?.id;
  const since = Date.parse(lookup.since);
  if (!authorId || !Number.isFinite(since)) throw new Error('Discord notice history is missing its author or attempt time');
  let before;
  for (let searched = 0; searched < HISTORY_LIMIT;) {
    signal.throwIfAborted();
    const limit = Math.min(PAGE_LIMIT, HISTORY_LIMIT - searched);
    const result = await fetchNoticePage(gateway, channel, before ? { limit, before } : { limit }, signal);
    signal.throwIfAborted();
    if (typeof result?.values !== 'function') throw new Error('Discord notice history response is unavailable');
    const page = [...result.values()];
    if (page.length > limit) throw new Error('Discord notice history exceeded its page limit');
    let oldest;
    let reachedAttempt = false;
    for (const item of page) {
      const id = item?.id;
      if (typeof id !== 'string' || !/^\d+$/.test(id) || (before && BigInt(id) >= BigInt(before))) {
        throw new Error('Discord notice history returned an invalid message cursor');
      }
      if (!oldest || BigInt(id) < BigInt(oldest)) oldest = id;
      if (SnowflakeUtil.timestampFrom(id) < since) {
        reachedAttempt = true;
        continue;
      }
      if (matchesNotice(item, lookup, authorId)) return item;
    }
    if (reachedAttempt || page.length < limit) return null;
    before = oldest;
    searched += page.length;
  }
  return null;
}

async function noticeHistoryChannel(gateway, stored, detail, signal, deadline) {
  const threaded = detail.destination !== stored.channelId;
  if (gateway.discordToken && gateway.client?.rest) {
    const body = await fetchDiscordChannel({ token: gateway.discordToken, channelId: detail.destination, signal,
      timeoutMs: deadline - Date.now() });
    if (body.id !== detail.destination || body.guild_id !== stored.guildId || !Number.isInteger(body.type)) return null;
    if (threaded) {
      assertPublicThreadMetadata({
        id: body.id, guildId: body.guild_id, type: body.type, parentId: body.parent_id, locked: body.thread_metadata?.locked
      }, { channelId: stored.channelId, guildId: stored.guildId }, detail.destination);
    } else if (detail.parent && [ChannelType.AnnouncementThread, ChannelType.PublicThread, ChannelType.PrivateThread].includes(body.type)) {
      return null;
    }
    return { id: body.id };
  }

  const channel = await withRequestSignal(signal, () => gateway.client.channels.fetch(detail.destination, { force: true }));
  if (channel?.id !== detail.destination || channel.guildId !== stored.guildId) return null;
  if (threaded) {
    assertPublicThread(channel, { channelId: stored.channelId, guildId: stored.guildId }, detail.destination, gateway.client.user);
  } else {
    const permission = gateway.historyPermission(channel, { requireSend: detail.parent === true });
    if ((detail.parent && channel.isThread?.() !== false) || !permission.known || !permission.allowed) return null;
  }
  return channel;
}

async function readNoticeHistory(gateway, messageId, detail, content, sourceMessageId, waitForRecoveryOperation) {
  const { lifecycleEpoch, connectionEpoch } = gateway;
  const current = () => gateway.canSendDeliveryNotice() && gateway.isCurrentLifecycle(lifecycleEpoch) &&
    gateway.connectionEpoch === connectionEpoch;
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = Date.now() + gateway.recoveryTimeoutMs;
  gateway.noticeHistoryControllers.add(controller);
  try {
    const pending = gateway.state.readUnresolvedNotice(messageId, detail);
    if (!pending) return !current();
    const { stored } = pending;
    const found = await waitForRecoveryOperation(async () => {
      signal.throwIfAborted();
      const channel = await noticeHistoryChannel(gateway, stored, detail, signal, deadline);
      signal.throwIfAborted();
      if (!channel) return null;
      const lookup = {
        since: pending.since,
        nonce: pending.nonce,
        contents: detail.parent ? deletedDecisionNoticeTexts(stored.deliveryChannelId) : [content],
        sourceMessageId: detail.parent ? null : sourceMessageId,
        requiresNonce: detail.uncertain === true
      };
      return findNoticeInHistory(gateway, channel, lookup, signal);
    }, signal, deadline, () => controller.abort());
    if (!current()) return true;
    if (!signal.aborted && Date.now() < deadline && found &&
        gateway.state.recordRecoveredNotice(messageId, { ...detail, try: pending.try }, found.id)) return true;
  } catch {
    // A failed read or save leaves the existing retry in charge.
  } finally {
    gateway.noticeHistoryControllers.delete(controller);
  }
  return !current();
}

module.exports = { fetchNoticePage, readNoticeHistory };
