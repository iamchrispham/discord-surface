'use strict';

const { Collection, Routes, makeURLSearchParams } = require('discord.js');
const { captureForwarded, forwardedFromRawMessage } = require('../forwarded-message');

const RAW_FORWARD_LIMIT = 100;

// The library keeps the last of several snapshots, so a forward's gateway packet is read for the first one before
// the library handles it. A packet the library never turns into a message ages out.
function createRawForwards() {
  const kept = new Map();
  return {
    keep(packet) {
      const data = packet?.t === 'MESSAGE_CREATE' ? packet.d : null;
      const copy = forwardedFromRawMessage(data);
      if (!copy || typeof data.id !== 'string') return;
      kept.set(data.id, copy);
      if (kept.size > RAW_FORWARD_LIMIT) kept.delete(kept.keys().next().value);
    },
    take(id) {
      const copy = kept.get(id);
      kept.delete(id);
      return copy;
    }
  };
}

function captureHistoryPage(page) {
  let messages = [];
  if (Array.isArray(page)) messages = page;
  else if (typeof page?.values === 'function') messages = page.values();
  else if (typeof page?.[Symbol.iterator] === 'function') messages = page;
  for (const message of messages) captureForwarded(message);
  return page;
}

// The library request, read here so each forward is copied from Discord's answer before the library merges a
// snapshot with a cached source message, which a source row in the same page rewrites.
async function readHistoryPage(channel, options, libraryRead) {
  const messages = channel?.messages;
  const rest = channel?.client?.rest;
  if (typeof messages?._add !== 'function' || typeof rest?.get !== 'function') return captureHistoryPage(await libraryRead());
  const { cache, ...apiOptions } = options;
  const rows = await rest.get(Routes.channelMessages(channel.id), { query: makeURLSearchParams(apiOptions) });
  return rows.reduce((page, row) => {
    const message = messages._add(row, cache);
    captureForwarded(message, forwardedFromRawMessage(row));
    return page.set(message.id, message);
  }, new Collection());
}

module.exports = { captureHistoryPage, createRawForwards, readHistoryPage };
