'use strict';

const { VOICE_RESULTS, VOICE_TRANSCRIPT_RECEIPT, noTranscriptOf } = require('./types');

function parsed(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// The final result of a voice message. The first one saved is the only one.
function readVoiceTranscript(state, messageId) {
  const row = state.db.prepare('SELECT detail FROM receipts WHERE kind=? AND discord_id=? ORDER BY id LIMIT 1')
    .get(VOICE_TRANSCRIPT_RECEIPT, messageId);
  return row ? parsed(row.detail) : null;
}

// A note refused before stays refused with its first cause: the operator was told to send it as text.
function earlierVoiceRefusal(state, channelId, discordId) {
  return state.db.prepare(`SELECT json_extract(detail, '$.voiceMessage.noTranscript') AS cause FROM receipts
    WHERE json_extract(detail, '$.channelId')=? AND kind='intake-rejected' AND json_valid(detail)
      AND json_extract(detail, '$.discordId')=? AND json_extract(detail, '$.reason')='voice-message' ORDER BY id LIMIT 1`)
    .get(channelId, discordId)?.cause ?? null;
}

// A voice message taken in for transcription is handed to a session only once its final result is a text.
function awaitsVoiceTranscript(message) {
  return Boolean(message?.voiceMessage) && typeof message.voiceTranscript !== 'string';
}

// Restores what the session is shown, from the first accepted receipt's voice facts and the final result.
function hydrateVoiceMessage(state, message, voice) {
  if (!Number.isFinite(voice?.deadlineAt)) return;
  message.voiceMessage = voice;
  const transcript = readVoiceTranscript(state, message.id);
  if (transcript?.result === VOICE_RESULTS.TEXT && typeof transcript.text === 'string') message.voiceTranscript = transcript.text;
}

// Voice messages still taken in and waiting for their final result, oldest first.
function pendingVoiceMessages(state, acceptedState) {
  return state.db.prepare(`SELECT m.discord_id AS id, m.channel_id AS channelId, m.delivery_channel_id AS deliveryChannelId,
      m.attachments, json_extract(r.detail, '$.voiceMessage.deadlineAt') AS deadlineAt
    FROM messages m JOIN receipts r ON r.id=(SELECT MIN(id) FROM receipts WHERE kind='accepted' AND discord_id=m.discord_id)
    WHERE m.state=? AND json_valid(r.detail) AND json_type(r.detail, '$.voiceMessage.deadlineAt') IN ('integer', 'real')
      AND NOT EXISTS (SELECT 1 FROM receipts f WHERE f.kind=? AND f.discord_id=m.discord_id)
    ORDER BY m.created_at, m.rowid`).all(acceptedState, VOICE_TRANSCRIPT_RECEIPT)
    .map(row => ({ id: row.id, channelId: row.channelId, deliveryChannelId: row.deliveryChannelId || row.channelId,
      deadlineAt: Number(row.deadlineAt), audio: parsed(row.attachments)?.[0] ?? null }));
}

// Saves the one final result of a waiting voice message. A result with no text ends the message without a hand-over,
// so it holds nothing, and the plain reply reads its reason here. Returns false when a result was already saved.
function recordVoiceTranscript(state, messageId, result, acceptedState) {
  return state.transaction(() => {
    const row = state.db.prepare('SELECT state, channel_id, delivery_channel_id FROM messages WHERE discord_id=?').get(messageId);
    if (row?.state !== acceptedState || readVoiceTranscript(state, messageId)) return false;
    const noTranscript = noTranscriptOf(result.result);
    const thread = row.delivery_channel_id && row.delivery_channel_id !== row.channel_id ? row.delivery_channel_id : null;
    state.receipt(messageId, VOICE_TRANSCRIPT_RECEIPT, {
      ...result, discordId: messageId, channelId: row.channel_id, ...(thread ? { deliveryChannelId: thread } : {}),
      ...(noTranscript ? { voiceMessage: { noTranscript } } : {})
    });
    if (noTranscript) state.recordAcceptedNotExecuted(messageId, { voiceTranscript: result.result });
    return true;
  });
}

module.exports = { awaitsVoiceTranscript, earlierVoiceRefusal, hydrateVoiceMessage, pendingVoiceMessages, readVoiceTranscript, recordVoiceTranscript };
