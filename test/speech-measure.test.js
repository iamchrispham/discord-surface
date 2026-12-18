'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const run = require('../src/voice-transcript/run');
const { formatReport, measure } = require('../scripts/speech-measure');

const SENTINEL = '--from-the-runner-builder';
const realDecoderArgs = run.decoderArgs;
const realSpeechArgs = run.speechArgs;

// Stand-ins for the system voice, the decoder and the speech program, run from configured paths. Each ends by itself.
const STAND_INS = {
  say: `fs.writeFileSync(args[args.indexOf('-o') + 1], args.at(-1));`,
  decoder: `if (args.includes('lavfi')) fs.writeFileSync(args.at(-1), 'SILENCE');
else fs.copyFileSync(args[args.indexOf('-i') + 1], args.at(-1));`,
  program: `const heard = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8');
process.stdout.write(heard === 'SILENCE' ? ' [BLANK_AUDIO]\\n' : \` \${heard}\${args.includes('--prompt') ? ' (with names)' : ''}\\n\`);`
};

function fixture(t, { prompt = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-measure-872-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const standIn = name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\n` +
      `setTimeout(() => process.exit(9), 10000).unref();\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([${JSON.stringify(name)}, args]) + '\\n');\n` +
      `${STAND_INS[name]}\n`, { mode: 0o700 });
    return file;
  };
  const model = path.join(dir, 'ggml-large-v3-turbo.bin');
  fs.writeFileSync(model, 'model');
  const names = path.join(dir, 'names.txt');
  fs.writeFileSync(names, 'Ada, Grace\nLinus\n');
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  return {
    dir, work, say: standIn('say'),
    engine: { decoder: standIn('decoder'), program: standIn('program'), model, ...(prompt ? { prompt: names } : {}) },
    calls: name => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(([tool]) => tool === name).map(([, args]) => args)
  };
}

// Marks every list the script takes from the builders, so a list it built itself would show up without the mark.
function markBuilders(t) {
  run.decoderArgs = (...args) => [SENTINEL, ...realDecoderArgs(...args)];
  run.speechArgs = (...args) => [SENTINEL, ...realSpeechArgs(...args)];
  t.after(() => {
    run.decoderArgs = realDecoderArgs;
    run.speechArgs = realSpeechArgs;
  });
}

test('generated speech runs through the runner\'s own argument lists and reports timing, names and silence', async t => {
  const f = fixture(t);
  markBuilders(t);
  const report = await measure({ engine: f.engine, say: f.say, tmpdir: f.work });
  assert.deepEqual(fs.readdirSync(f.work), []);
  assert.deepEqual(f.calls('say').map(args => args.at(-1)).slice(-1), ['Send the notes to Ada, Grace, Linus before the meeting.']);
  assert.deepEqual(report.runs.map(item => `${item.run} ${item.clip}`), ['first short', 'warm short', 'warm medium', 'warm long']);
  for (const item of report.runs) {
    for (const key of ['audioSecs', 'decodeSecs', 'speechSecs']) assert.ok(Number.isFinite(item[key]) && item[key] >= 0, `${key} ${item[key]}`);
  }
  assert.deepEqual(report.names, [{ clip: 'names sentence', withNames: 'Send the notes to Ada, Grace, Linus before the meeting. (with names)',
    withoutNames: 'Send the notes to Ada, Grace, Linus before the meeting.' }]);
  assert.deepEqual([report.silence.text, report.silence.result], ['[BLANK_AUDIO]', 'empty']);
  assert.equal(report.model, 'ggml-large-v3-turbo.bin');

  const decoded = f.calls('decoder').filter(args => !args.includes('libopus'));
  const measured = decoded.filter(args => args[0] === SENTINEL);
  const runner = decoded.filter(args => args[0] !== SENTINEL);
  assert.equal(measured.length, 7, 'four timed runs, two names runs and the silence run');
  for (const args of measured) assert.deepEqual(args.slice(1), realDecoderArgs(args[args.indexOf('-i') + 1], args.at(-1)));
  assert.equal(runner.length, 1, 'the runner itself decodes the silence once');
  assert.equal(path.basename(runner[0][runner[0].indexOf('-i') + 1]), 'voice.ogg');

  const spoken = f.calls('program').filter(args => args[0] === SENTINEL);
  assert.equal(spoken.length, 7);
  for (const args of spoken) {
    const wav = args[args.indexOf('-f') + 1];
    const prompt = args.includes('--prompt') ? f.engine.prompt : null;
    assert.deepEqual(args.slice(1), realSpeechArgs({ ...f.engine, prompt }, wav));
  }
  assert.equal(spoken.filter(args => !args.includes('--prompt')).length, 1, 'only the comparison runs without the names file');

  const lines = formatReport(report).split('\n');
  assert.equal(lines.length, 1 + 4 + 2 + 1);
  assert.match(lines[1], /^first run, short, \d+\.\d\d s of audio: decoder \d+\.\d\d s, speech program \d+\.\d\d s$/);
  assert.match(lines.at(-1), /^silence, \d+\.\d\d s: the speech program printed "\[BLANK_AUDIO\]", which the Gateway reads as no speech/);
});

test('clips given by the user are measured instead of generated speech, and names are compared only with a names file', async t => {
  const f = fixture(t, { prompt: false });
  const clips = ['first.ogg', 'second.ogg'].map(name => path.join(f.dir, name));
  for (const clip of clips) fs.writeFileSync(clip, `spoken in ${path.basename(clip)}`);
  const report = await measure({ engine: f.engine, clips, say: path.join(f.dir, 'no-system-voice'), tmpdir: f.work });
  assert.deepEqual(report.runs.map(item => `${item.run} ${item.clip} ${item.text}`),
    ['first first.ogg spoken in first.ogg', 'warm first.ogg spoken in first.ogg', 'warm second.ogg spoken in second.ogg']);
  assert.equal(report.names, null);
  assert.equal(report.audio, 'clips given with --clip');
  assert.match(formatReport(report), /\nnames: not compared, since no --speech-prompt-file was given\n/);
  assert.deepEqual(fs.readdirSync(f.work), []);
});
