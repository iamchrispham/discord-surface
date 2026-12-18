'use strict';

const { Routes } = require('discord.js');
const { captureForwarded, forwardedFromDiscordMessage, forwardedFromRawMessage, uncopiedForwards } = require('../forwarded-message');
const { recoveryFetch } = require('./recovery-fetch');

// The library merges every forward of one cached source message into a single snapshot while it builds a history page,
// so each forward of the page is read once from Discord. A read that fails or answers for another message fails the
// page, which the catch-up handles as any failed history read. A page with nothing to read returns null at once, so
// it keeps the history read's own timing.
function readForwardedPage(page, signal) {
  const reads = [];
  for (const message of uncopiedForwards(page)) {
    const rest = message.client?.rest;
    // A message with no client is a plain object from an injected history read.
    if (typeof rest?.get === 'function') reads.push({ message, rest });
    else captureForwarded(message);
  }
  if (!reads.length) return null;
  const reading = readEach(reads, signal);
  // A wait that refuses at once, stopped or out of time, never takes this promise, so its rejection is held here.
  reading.catch(() => {});
  return reading;
}

async function readEach(reads, signal) {
  for (const { message, rest } of reads) {
    let answer;
    try {
      answer = await recoveryFetch(() => rest.get(Routes.channelMessage(message.channelId, message.id), { signal }));
    } catch (error) {
      if (error?.status !== 404) throw error;
      // Deleted since the page was read: nothing left to pass on, so intake refuses it as empty and the page goes on.
      captureForwarded(message, { ...forwardedFromDiscordMessage(message), content: '', attachments: [], omittedSnapshots: 0 });
      continue;
    }
    const copy = answer?.id === message.id && answer?.channel_id === message.channelId ? forwardedFromRawMessage(answer) : undefined;
    if (!copy) throw new Error(`Discord did not return forwarded message ${message.id} of channel ${message.channelId}`);
    captureForwarded(message, copy);
  }
}

module.exports = { readForwardedPage };
