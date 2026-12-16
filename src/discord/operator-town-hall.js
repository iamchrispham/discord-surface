'use strict';

const { createHash } = require('node:crypto');
const { normalizeAttachments } = require('../attachments');
const { TOWN_HALL_POSITION_KEY } = require('../state/configuration');
const { discordIdAt } = require('./thread-enrollment');

const HOUR_MS = 60 * 60 * 1000;
const RECORD_PREFIX = 'operator-town-hall:original:';
const STAGE = Object.freeze({
  PLANNED: 'planned',
  SENDING: 'sending',
  POSTED: 'posted',
  ADMITTED: 'admitted',
  NOT_READY: 'not ready',
  REFUSED: 'channel refused the post',
  UNKNOWN: 'outcome unknown',
  RETIRED: 'town hall changed',
  SENT: 'sent'
});
const PENDING = new Set([STAGE.PLANNED, STAGE.SENDING, STAGE.POSTED]);
const SNOWFLAKE = /^\d{1,20}$/;

function read(state, key) {
  const row = state.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return row ? JSON.parse(row.value) : null;
}

function write(state, key, value) {
  state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

function nonce(id, destination) {
  return createHash('sha256').update(`operator-town-hall:${id}:${destination}`).digest('hex').slice(0, 25);
}

function position(state, config = state.getConfig()) {
  if (!config.townHallChannelId) return null;
  const saved = read(state, TOWN_HALL_POSITION_KEY);
  return saved?.channelId === config.townHallChannelId && saved.guildId === config.guildId &&
    saved.operatorId === config.operatorId ? saved : null;
}

function originalInput(message, active, eventToInput) {
  if (!SNOWFLAKE.test(message?.id ?? '') || message.channelId !== active.channelId || message.guildId !== active.guildId ||
      message.author?.id !== active.operatorId || message.author.bot || message.webhookId != null ||
      message.channel?.isThread?.() || message.editedTimestamp != null || message.reference?.type === 1 ||
      message.messageSnapshots?.size || message.messageSnapshots?.length ||
      (message.type != null && message.type !== 0 && message.type !== 19)) return null;
  const createdAt = Number((BigInt(message.id) >> 22n) + 1420070400000n);
  if (createdAt < active.startedAt) return null;
  const event = eventToInput(message);
  let attachments;
  try { attachments = normalizeAttachments(event.attachments); } catch { return null; }
  if (typeof event.content !== 'string' || event.content.length > 10000 || (!event.content && !attachments.length)) return null;
  return { id: event.id, authorId: event.authorId, guildId: event.guildId, channelId: event.channelId,
    content: event.content, attachments, createdAt };
}

function reserve(state, input, activation, now) {
  return state.transaction(() => {
    if (position(state)?.activation !== activation) return null;
    const key = RECORD_PREFIX + input.id;
    if (read(state, key)) return key;
    const expired = now - input.createdAt >= HOUR_MS;
    const recipients = expired ? [] : state.listBindings()
      .filter(binding => binding.active && binding.conductorId && binding.guildId === input.guildId)
      .map(binding => ({
        channelId: binding.channelId, provider: binding.provider, nativeId: binding.nativeId,
        conductorId: binding.conductorId, generation: binding.generation,
        nonce: nonce(input.id, binding.channelId),
        stage: binding.readiness === 'ready' ? STAGE.PLANNED : STAGE.NOT_READY
      }));
    write(state, key, {
      ...input, activation, expired, recipients,
      reply: { channelId: input.channelId, nonce: nonce(input.id, 'reply'), stage: STAGE.PLANNED }
    });
    return key;
  });
}

function createOperatorTownHall(gateway, eventToInput) {
  const { state } = gateway;

  function accept(message) {
    const active = position(state, state.getConfig?.() || {});
    if (!active || message?.channelId !== active.channelId) return false;
    const input = originalInput(message, active, eventToInput);
    if (input && gateway.canSendDeliveryNotice()) reserve(state, input, active.activation, Date.now());
    return true;
  }

  return { accept };
}

module.exports = { createOperatorTownHall };
