'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { executeFile, processFailureReason } = require('../../dist/decision-canonical/process');
const { VOICE_RESULTS } = require('./types');

const OUTPUT_MAX_BYTES = 1024 * 1024;
const PROMPT_MAX_BYTES = 4096;

function promptArgs(file) {
  if (!file) return [];
  const buffer = Buffer.alloc(PROMPT_MAX_BYTES);
  const descriptor = fs.openSync(file, 'r');
  try {
    const prompt = buffer.subarray(0, fs.readSync(descriptor, buffer, 0, PROMPT_MAX_BYTES, 0)).toString('utf8').trim();
    return prompt ? ['--prompt', prompt] : [];
  } finally { fs.closeSync(descriptor); }
}

// The job's signal is the only thing that ends a child early. It reaches the child through the handle this code spawned,
// which Node clears once the child is reaped, so a pid the system has given to another process is never signalled.
async function runChild(name, file, args, signal) {
  const execution = await executeFile(file, args, process.env, signal, OUTPUT_MAX_BYTES);
  if (signal.aborted) throw new Error(`${name} was ended`);
  if (execution.exitCode !== 0) throw new Error(processFailureReason(name, 'failed', execution));
  return execution.stdout;
}

// Decodes the recording to 16 kHz mono WAV, then hands it to the speech program, each started from its configured path.
async function transcribeFile(engine, folder, signal) {
  const audio = path.join(folder, 'voice.ogg');
  const wav = path.join(folder, 'voice.wav');
  await runChild('the decoder', engine.decoder,
    ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', audio, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], signal);
  const args = ['-m', engine.model, '-f', wav, '-nt', '-np', ...promptArgs(engine.prompt)];
  const text = (await runChild('the speech program', engine.program, args, signal)).trim();
  return text ? { result: VOICE_RESULTS.TEXT, text } : { result: VOICE_RESULTS.EMPTY };
}

module.exports = { transcribeFile };
