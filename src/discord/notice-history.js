'use strict';

const { SnowflakeUtil } = require('discord.js');
const { cancelResponseBody, discordResponseError, extendRetryAfter } = require('./http-transport');
const { caughtReader, classifyDiscordRecoveryResponse } = require('./recovery-fetch');

const HISTORY_LIMIT = 500;
const PAGE_LIMIT = 100;

class NoticeRetryDeferred extends Error {}

class NoticeHistoryRateLimited extends Error {
  constructor(cause, rateLimit) {
    super('Discord notice history was rate limited', { cause });
    this.status = 429;
    this.retryAfterMs = rateLimit.retryAfterMs;
    this.globalRateLimit = rateLimit.global || caughtReader(cause)('globalRateLimit') === true;
  }
}

function matchesNotice(item, lookup, authorId) {
  if (item.author?.id !== authorId || item.content !== lookup.content) return false;
  if (item.nonce != null && item.nonce !== lookup.nonce) return false;
  if (lookup.sourceMessageId === null) return item.nonce != null;
  const replyTarget = item.message_reference?.message_id ?? item.reference?.messageId;
  return replyTarget === lookup.sourceMessageId;
}

async function fetchNoticePage(gateway, destination, options, signal, onRateLimit) {
  if (!gateway.discordToken || !gateway.client?.rest) {
    return gateway.fetchHistory(destination.channel, { ...options, cache: false, signal });
  }
  const query = new URLSearchParams(options);
  const channelId = destination.channelId || destination.channel.id;
  const response = await globalThis.fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages?${query}`, {
    method: 'GET',
    headers: { Authorization: `Bot ${gateway.discordToken}`, 'User-Agent': 'DiscordBot (discord-surface, 0.1.0)' },
    signal
  });
  if (response.ok) return response.json();
  const error = discordResponseError(response, 'Discord notice history request rejected');
  if (error.status === 429) {
    onRateLimit(error);
    await extendRetryAfter(response, error);
  }
  cancelResponseBody(response);
  throw error;
}

async function findNoticeInHistory(gateway, destination, lookup, signal, assertCurrent, onRateLimit) {
  const authorId = gateway.client?.user?.id;
  const since = Date.parse(lookup.since);
  if (!authorId || !Number.isFinite(since)) throw new Error('Discord notice history is missing its author or attempt time');
  let before;
  for (let searched = 0; searched < HISTORY_LIMIT;) {
    signal.throwIfAborted();
    assertCurrent();
    const limit = Math.min(PAGE_LIMIT, HISTORY_LIMIT - searched);
    let result;
    try {
      result = await fetchNoticePage(gateway, destination, before ? { limit, before } : { limit }, signal, onRateLimit);
    } catch (error) {
      if (classifyDiscordRecoveryResponse(error).accessRefusal) return null;
      throw error;
    }
    signal.throwIfAborted();
    assertCurrent();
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

module.exports = { findNoticeInHistory, NoticeHistoryRateLimited, NoticeRetryDeferred };
