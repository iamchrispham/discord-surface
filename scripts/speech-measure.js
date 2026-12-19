'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { parseArgs } = require('node:util');
const run = require('../src/voice-transcript/run');
const { VOICE_RESULTS } = require('../src/voice-transcript/types');

const SAY = '/usr/bin/say';
const RUN_TIME_LIMIT_MS = 5 * 60 * 1000;
const OUTPUT_MAX_BYTES = 1024 * 1024;
const WAV_HEADER_BYTES = 44;
const WAV_BYTES_PER_SECOND = 16000 * 2;
const SILENCE_SECONDS = 10;
const MEDIUM = 'Good morning. Start with the open pull requests, read the review comments on each one, fix what is wrong, ' +
  'and run the tests again. When they pass, post a short summary in this channel.';
const SENTENCES = Object.freeze({
  short: 'Please check the build on the main branch and tell me when it is done.',
  medium: MEDIUM,
  long: Array(5).fill(MEDIUM).join(' ')
});
const NAMES_SENTENCE = 'names sentence';
const VERDICTS = Object.freeze({
  [VOICE_RESULTS.EMPTY]: 'no speech: it gets the plain reply',
  [VOICE_RESULTS.TEXT]: 'speech: it is quoted and handed to the session',
  [VOICE_RESULTS.TOO_LONG]: 'too long: it gets the plain reply'
});
const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 });
const USAGE = 'Usage: node scripts/speech-measure.js --speech-decoder FILE --speech-program FILE --speech-model FILE ' +
  '[--speech-prompt-file FILE] [--speech-vad-model FILE] [--clip FILE]...\n';

function timed(file, args, signal) {
  const start = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: OUTPUT_MAX_BYTES, timeout: RUN_TIME_LIMIT_MS, signal }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} failed: ${String(stderr).trim() || error.message}`));
      else resolve({ seconds: Number(process.hrtime.bigint() - start) / 1e9, stdout });
    });
  });
}

const namesIn = file => (file ? fs.readFileSync(file, 'utf8').split(/[,\n]/).map(name => name.trim()).filter(Boolean).slice(0, 4) : []);

// Each recording goes through the runner's own argument lists, so a change there is measured here with no copy to update.
async function measure({ engine, clips = [], say = SAY, tmpdir = os.tmpdir(), signal = new AbortController().signal }) {
  const folder = fs.mkdtempSync(path.join(tmpdir, 'speech-measure-'));
  let count = 0;
  const transcribe = async ({ label, file }, prompt = engine.prompt) => {
    const wav = path.join(folder, `run-${++count}.wav`);
    const decode = await timed(engine.decoder, run.decoderArgs(file, wav), signal);
    const audioSecs = Math.max(0, fs.statSync(wav).size - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND;
    const speech = await timed(engine.program, run.speechArgs({ ...engine, prompt }, wav), signal);
    return { clip: label, audioSecs, decodeSecs: decode.seconds, speechSecs: speech.seconds, text: speech.stdout.trim() };
  };
  const encode = (input, ogg) => timed(engine.decoder,
    ['-nostdin', '-hide_banner', '-loglevel', 'error', ...input, '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', ogg], signal);
  try {
    const generated = clips.length === 0;
    const speech = clips.map(file => ({ label: path.basename(file), file: path.resolve(file) }));
    const named = generated ? [] : speech;
    if (generated) {
      const names = namesIn(engine.prompt);
      const texts = { ...SENTENCES, ...(names.length ? { [NAMES_SENTENCE]: `Send the notes to ${names.join(', ')} before the meeting.` } : {}) };
      for (const [index, [label, text]] of Object.entries(texts).entries()) {
        const aiff = path.join(folder, `clip-${index}.aiff`);
        const ogg = path.join(folder, `clip-${index}.ogg`);
        await timed(say, ['-o', aiff, text], signal);
        await encode(['-i', aiff], ogg);
        (label === NAMES_SENTENCE ? named : speech).push({ label, file: ogg });
      }
    }
    const runs = [{ run: 'first', ...(await transcribe(speech[0])) }];
    for (const clip of speech) runs.push({ run: 'warm', ...(await transcribe(clip)) });
    let names = null;
    if (engine.prompt) {
      names = [];
      for (const clip of named) {
        names.push({ clip: clip.label, withNames: (await transcribe(clip)).text, withoutNames: (await transcribe(clip, null)).text });
      }
    }
    const runner = fs.mkdtempSync(path.join(folder, 'runner-'));
    await encode(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(SILENCE_SECONDS)], path.join(runner, 'voice.ogg'));
    // One run gives both the text and the Gateway's reading of it, since the program can answer silence differently each time.
    const { result, text } = await run.transcribeFile(engine, runner, signal);
    return { platform: `${process.platform} ${os.arch()}`, model: path.basename(engine.model),
      vad: engine.vadModel ? path.basename(engine.vadModel) : 'off',
      audio: generated ? 'generated with the system voice' : 'clips given with --clip', runs, names,
      silence: { audioSecs: SILENCE_SECONDS, text, result } };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

const seconds = value => `${value.toFixed(2)} s`;

function formatReport(report) {
  const lines = [`platform ${report.platform}, model ${report.model}, voice detection ${report.vad}, audio ${report.audio}`];
  for (const item of report.runs) {
    lines.push(`${item.run} run, ${item.clip}, ${seconds(item.audioSecs)} of audio: decoder ${seconds(item.decodeSecs)}, ` +
      `speech program ${seconds(item.speechSecs)}`);
  }
  if (!report.names) lines.push('names: not compared, since no --speech-prompt-file was given');
  else if (!report.names.length) lines.push('names: not compared, since the names file holds no names');
  for (const item of report.names ?? []) {
    lines.push(`${item.clip}, with the names file: ${JSON.stringify(item.withNames)}`,
      `${item.clip}, without the names file: ${JSON.stringify(item.withoutNames)}`);
  }
  const { silence } = report;
  const output = silence.text === undefined ? 'the output' : `the output ${JSON.stringify(silence.text)}`;
  lines.push(`silence, ${seconds(silence.audioSecs)}: the Gateway reads ${output} as ${VERDICTS[silence.result] ?? silence.result}`);
  return lines.join('\n');
}

const isExecutable = file => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

async function main(argv) {
  const flag = { type: 'string' };
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { 'speech-decoder': flag, 'speech-program': flag, 'speech-model': flag,
      'speech-prompt-file': flag, 'speech-vad-model': flag, clip: { type: 'string', multiple: true } } }));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  const given = ['speech-decoder', 'speech-program', 'speech-model', 'speech-prompt-file', 'speech-vad-model']
    .map(name => values[name] && path.resolve(values[name]));
  const [decoder, program, model, prompt, vadModel] = given;
  if (!decoder || !program || !model) {
    process.stderr.write(USAGE);
    return 2;
  }
  const clips = values.clip ?? [];
  if (!clips.length && !isExecutable(SAY)) {
    process.stderr.write(`Generating speech needs the system voice at ${SAY}, which macOS has. On this system, record a few voice ` +
      'notes, one of them saying the names in the names file, and pass each with --clip FILE.\n');
    return 2;
  }
  const controller = new AbortController();
  const handlers = Object.keys(SIGNAL_EXIT_CODES).map(name => [name, () => controller.abort(name)]);
  for (const [name, handler] of handlers) process.once(name, handler);
  try {
    process.stdout.write(`${formatReport(await measure({ engine: { decoder, program, model, prompt, vadModel }, clips, signal: controller.signal }))}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${controller.signal.aborted ? 'the measurement was stopped' : error.message}\n`);
    return SIGNAL_EXIT_CODES[controller.signal.reason] ?? 1;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { formatReport, measure };
