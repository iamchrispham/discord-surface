'use strict';

// discord-api-types MessageFlags.IsVoiceMessage
const VOICE_MESSAGE_FLAG = 1 << 13;
const VOICE_MESSAGE_INTAKE_REASON = 'voice-message';
// Why a voice message has no transcript.
const VOICE_NO_TRANSCRIPT = Object.freeze({ NO_SPEECH_ENGINE: 'no-speech-engine' });

function listOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value.values === 'function') {
    try { return [...value.values()]; } catch { return []; }
  }
  return [];
}

function flagBits(flags) {
  if (typeof flags === 'number') return flags;
  return typeof flags?.bitfield === 'number' ? flags.bitfield : 0;
}

const isAudio = contentType => typeof contentType === 'string' && contentType.startsWith('audio/');
const seconds = value => Number.isFinite(value) && value >= 0 ? value : null;

// Discord marks a voice message with a flag, exactly one audio attachment and no text. A file name never decides it.
function voiceMessageFacts(flags, content, attachments) {
  if (!(flagBits(flags) & VOICE_MESSAGE_FLAG) || content !== '' || attachments.length !== 1 || !isAudio(attachments[0].contentType)) {
    return undefined;
  }
  return { durationSecs: seconds(attachments[0].duration) };
}

function voiceMessageFromDiscordMessage(message) {
  return voiceMessageFacts(message?.flags, message?.content, listOf(message?.attachments)
    .map(attachment => ({ contentType: attachment?.contentType, duration: attachment?.duration })));
}

function voiceMessageFromRawMessage(data) {
  return voiceMessageFacts(data?.flags, data?.content, listOf(data?.attachments)
    .map(attachment => ({ contentType: attachment?.content_type, duration: attachment?.duration_secs })));
}

// What intake keeps for a voice message it does not hand over. An input that breaks the shape is taken in as before.
function voiceMessageRecord(event, attachments) {
  const voice = event?.voiceMessage;
  if (!voice || typeof voice !== 'object' || event.content !== '' || attachments?.length !== 1 ||
      !isAudio(attachments[0].contentType)) return null;
  return { durationSecs: seconds(voice.durationSecs), size: attachments[0].size, noTranscript: VOICE_NO_TRANSCRIPT.NO_SPEECH_ENGINE };
}

module.exports = {
  VOICE_MESSAGE_INTAKE_REASON, VOICE_NO_TRANSCRIPT,
  voiceMessageFromDiscordMessage, voiceMessageFromRawMessage, voiceMessageRecord
};
