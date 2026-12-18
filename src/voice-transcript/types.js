'use strict';

const { VOICE_NO_TRANSCRIPT } = require('../voice-message');

const VOICE_TRANSCRIPT_RECEIPT = 'voice-transcript';
// Why a hand-over is refused while a voice message waits for its final result.
const VOICE_TRANSCRIPT_PENDING = 'voice-transcript-pending';
const VOICE_RESULTS = Object.freeze({ TEXT: 'text', EMPTY: 'empty', FAILED: 'failed', OUT_OF_TIME: 'out-of-time', TOO_LONG: 'too-long' });
const NO_TRANSCRIPT_BY_RESULT = Object.freeze({
  [VOICE_RESULTS.TOO_LONG]: VOICE_NO_TRANSCRIPT.TOO_LONG,
  [VOICE_RESULTS.EMPTY]: VOICE_NO_TRANSCRIPT.SILENT,
  [VOICE_RESULTS.FAILED]: VOICE_NO_TRANSCRIPT.NOT_TRANSCRIBED,
  [VOICE_RESULTS.OUT_OF_TIME]: VOICE_NO_TRANSCRIPT.OUT_OF_TIME
});

const noTranscriptOf = result => NO_TRANSCRIPT_BY_RESULT[result] ?? null;

module.exports = { VOICE_RESULTS, VOICE_TRANSCRIPT_PENDING, VOICE_TRANSCRIPT_RECEIPT, noTranscriptOf };
