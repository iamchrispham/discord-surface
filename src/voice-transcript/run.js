'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { processError, processFailureReason } = require('../../dist/decision-canonical/process');
const { readRegularFile } = require('../direct-post-file');
const { scheduleTimeout } = require('../scheduled-callback');
const { VOICE_TRANSCRIPT_MAX_SERIALIZED } = require('../../dist/native/contracts');
const { VOICE_RESULTS } = require('./types');

const OUTPUT_MAX_BYTES = 1024 * 1024;
const PROMPT_MAX_BYTES = 4096;
const KILL_GRACE_MS = 5000;
const ENVIRONMENT_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES'];
// Output with no letter or digit in any script, once markers such as [BLANK_AUDIO] or (silence) are taken out, is
// silence. A text with words keeps them all. Every bracketed span is a marker, not a fixed list: the program writes many
// (sounds, music, applause, foreign speech), a missed one would hand a noisy note over as text, and it writes speech
// without brackets.
const NON_SPEECH = /\[[^\]\n]*\]|\([^)\n]*\)/g;
const SPEECH = /[\p{L}\p{N}]/u;
// Chosen by a sweep of 12 settings on 112 clips. The threshold is how sure the detector must be that a part is speech (the
// program's default is 0.5): 0.2 keeps more quiet speech while silence and noise still give no text. The padding widens each
// detected part (default 30 ms): 400 ms keeps more quiet first words.
const VAD_THRESHOLD = '0.2';
const VAD_PADDING_MS = '400';

const vadArgs = file => file ? ['--vad', '-vm', file, '-vt', VAD_THRESHOLD, '-vp', VAD_PADDING_MS] : [];

function promptArgs(file) {
  if (!file) return [];
  const prompt = readRegularFile(file, 'the speech prompt file', PROMPT_MAX_BYTES).subarray(0, PROMPT_MAX_BYTES).toString('utf8').trim();
  return prompt ? ['--prompt', prompt] : [];
}

const programEnvironment = () => Object.fromEntries(ENVIRONMENT_KEYS.filter(key => process.env[key] !== undefined)
  .map(key => [key, process.env[key]]));

// Settles only once the child has exited and closed its output. The job's signal stops it through the handle this code
// spawned, which Node clears when it reaps the child, and SIGKILL follows the grace period while it has not exited.
function runChild(name, file, args, signal) {
  return new Promise((resolve, reject) => {
    let grace = null;
    const child = execFile(file, args, { env: programEnvironment(), encoding: 'utf8', maxBuffer: OUTPUT_MAX_BYTES },
      (error, stdout, stderr) => {
        clearTimeout(grace);
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(new Error(`${name} was ended`));
        else if (!error) resolve(stdout);
        else {
          reject(new Error(processFailureReason(name, 'failed', { exitCode: typeof error.code === 'number' ? error.code : null,
            signal: error.signal ?? null, error: processError(error), stderr: String(stderr ?? '') })));
        }
      });
    const running = () => child.exitCode === null && child.signalCode === null;
    function stop() {
      if (running()) child.kill('SIGTERM');
      grace = scheduleTimeout('voice program kill grace', () => { if (running()) child.kill('SIGKILL'); }, KILL_GRACE_MS);
    }
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

const decoderArgs = (audio, wav) => ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', audio, '-ar', '16000', '-ac', '1',
  '-c:a', 'pcm_s16le', wav];
const speechArgs = (engine, wav) => ['-m', engine.model, '-f', wav, '-nt', '-np', '-sns', ...vadArgs(engine.vadModel),
  ...promptArgs(engine.prompt)];

// Decodes the recording to 16 kHz mono WAV, then hands it to the speech program, each started from its configured path.
async function transcribeFile(engine, folder, signal) {
  const audio = path.join(folder, 'voice.ogg');
  const wav = path.join(folder, 'voice.wav');
  await runChild('the decoder', engine.decoder, decoderArgs(audio, wav), signal);
  const text = (await runChild('the speech program', engine.program, speechArgs(engine, wav), signal)).trim();
  if (!SPEECH.test(text.replace(NON_SPEECH, ''))) return { result: VOICE_RESULTS.EMPTY };
  // A request cut short can lose its last condition, so a text the session cannot be handed whole is not handed over.
  return JSON.stringify(text).length > VOICE_TRANSCRIPT_MAX_SERIALIZED ? { result: VOICE_RESULTS.TOO_LONG } : { result: VOICE_RESULTS.TEXT, text };
}

module.exports = { decoderArgs, speechArgs, transcribeFile };
