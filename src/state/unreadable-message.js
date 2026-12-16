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
    state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  }
  return { message };
}

function listSetAsideMessages(state) {
  return state.db.prepare('SELECT value FROM meta WHERE key GLOB ? AND json_valid(value) ORDER BY key')
    .all(PREFIX + '*').map(({ value }) => JSON.parse(value));
}

function logSetAsideMessage(result, logger) {
  const record = result?.newSetAside;
  if (!record) return;
  try {
    logger?.(`Set aside unreadable message ${record.messageId} in channel ${record.channelId}: ${record.reason.replace(/[\r\n]+/g, ' ')}`);
  } catch {}
}

module.exports = { MESSAGE_SET_ASIDE, readMessageForWork, listSetAsideMessages, logSetAsideMessage };
