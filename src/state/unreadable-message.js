'use strict';

const { StateCorruptError } = require('./errors');

const PREFIX = 'unreadable-message:';
const REASON_LIMIT = 256;
const MESSAGE_SET_ASIDE = 'stored-message-unreadable';

function readMessageForWork(state, messageId, { offeredChannelId, logger } = {}) {
  const key = PREFIX + messageId;
  let missingSetAside = false;
  const selectRow = (db, id) => {
    const row = db.prepare(`SELECT message.*, record.key IS NOT NULL AS set_aside_record
      FROM (SELECT ? AS id) lookup
      LEFT JOIN messages message ON message.discord_id=lookup.id
      LEFT JOIN meta record ON message.discord_id IS NULL AND record.key=?
      WHERE message.discord_id IS NOT NULL OR record.key IS NOT NULL`).get(id, key);
    if (!row) return null;
    const { set_aside_record: present, ...stored } = row;
    missingSetAside = Boolean(present);
    return missingSetAside ? null : stored;
  };
  let message;
  try {
    message = state.getMessage(messageId, selectRow);
  } catch (error) {
    if (!(error instanceof StateCorruptError)) throw error;
    const row = state.db.prepare(`SELECT CAST(COALESCE(NULLIF(delivery_channel_id, ''), channel_id) AS TEXT) AS channelId
      FROM messages WHERE discord_id=?`).get(messageId);
    if (!row) throw error;
    if (offeredChannelId && row.channelId !== offeredChannelId) return { message: null, setAside: true };
    const { caughtMessage } = require('../discord/recovery-fetch');
    const record = { messageId, channelId: row.channelId, reason: caughtMessage(error).slice(0, REASON_LIMIT),
      recordedAt: new Date().toISOString() };
    const { changes } = state.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
      .run(key, JSON.stringify(record));
    const result = { message: null, setAside: true, ...(changes ? { newSetAside: record } : {}) };
    logSetAsideMessage(result, logger);
    return result;
  }
  if (missingSetAside) return { message: null, setAside: true };
  if (offeredChannelId && message?.deliveryChannelId === offeredChannelId) {
    clearSetAsideRecord(state, messageId);
  }
  return { message };
}

function setAsideRows(state, channelId = null, messageState = null) {
  const select = state.db.prepare(`SELECT record.value, message.discord_id AS messageId, message.channel_id AS channelId,
      message.provider, message.native_id AS nativeId, message.generation
    FROM meta record LEFT JOIN messages message ON message.discord_id=substr(record.key, ?)
    WHERE record.key GLOB ? AND json_valid(record.value)
      AND (? IS NULL OR message.channel_id=?) AND (? IS NULL OR message.state=?)
    ORDER BY record.key`);
  select.setReadBigInts(true);
  return select.all(PREFIX.length + 1, PREFIX + '*', channelId, channelId, messageState, messageState);
}

function listSetAsideMessages(state) {
  return setAsideRows(state).map(({ value }) => JSON.parse(value));
}

function unreadableAcceptedMessages(state, channelId, acceptedState) {
  const ids = setAsideRows(state, channelId, acceptedState).map(row => row.messageId);
  if (!ids.length) return [];
  const readable = new Set(state.readMessages(ids).map(message => message.id));
  return ids.filter(id => !readable.has(id));
}

function setAsideStatus(state) {
  const records = setAsideRows(state);
  const ids = records.flatMap(({ messageId }) => messageId === null ? [] : [messageId]);
  const readable = new Set(state.readMessages(ids).map(message => message.id));
  const rows = records.filter(({ messageId }) => !readable.has(messageId));
  const messages = rows.map(({ value }) => JSON.parse(value));
  const bindings = rows.filter(row => row.messageId !== null)
    .map(({ messageId, channelId, provider, nativeId, generation }) => ({
      messageId,
      channelId: typeof channelId === 'string' ? channelId : null,
      provider: typeof provider === 'string' ? provider : null,
      nativeId: typeof nativeId === 'string' ? nativeId : null,
      generation: typeof generation === 'bigint' && Number.isSafeInteger(Number(generation)) ? Number(generation) : null
    }));
  return { setAsideMessages: { count: messages.length, messages },
    ...(bindings.length ? { setAsideMessageBindings: bindings } : {}) };
}

function countSetAsideMessagesForBinding(state, channelId) {
  return setAsideRows(state, channelId).length;
}

function clearSetAsideRecord(state, messageId) {
  return state.db.prepare('DELETE FROM meta WHERE key=?').run(PREFIX + messageId).changes > 0;
}

function clearRepairedMessages(state, readableMessages, logger) {
  if (!readableMessages.length) return;
  const readableIds = new Set(readableMessages.map(message => message.id));
  for (const { messageId, channelId } of listSetAsideMessages(state)) {
    if (!readableIds.has(messageId)) continue;
    const cleared = state.transaction(() =>
      state.readMessages([messageId]).length > 0 && clearSetAsideRecord(state, messageId));
    if (cleared) {
      try { logger?.(`Cleared set-aside message ${messageId} in channel ${channelId}: stored row is readable`); } catch {}
    }
  }
}

function logSetAsideMessage(result, logger) {
  const record = result?.newSetAside;
  if (!record) return;
  try {
    logger?.(`Set aside unreadable message ${record.messageId} in channel ${record.channelId}: ${record.reason.replace(/[\r\n]+/g, ' ')}`);
  } catch {}
}

module.exports = { MESSAGE_SET_ASIDE, readMessageForWork, listSetAsideMessages, logSetAsideMessage,
  unreadableAcceptedMessages, setAsideStatus, countSetAsideMessagesForBinding, clearRepairedMessages };
