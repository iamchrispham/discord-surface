'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { SurfaceState, READINESS } = require('../src/state');
const { createMonitorMcp } = require('../src/claude-monitor');
const prompts = require('../dist/native/prompts.js');
const { voiceTranscriptQuote } = require('../src/voice-transcript/quote');
const { recordVoiceTranscript, readVoiceTranscript } = require('../src/voice-transcript/store');
const { readySpeechEngine } = require('../src/voice-transcript/engine');
const { createVoiceTranscriber } = require('../src/voice-transcript/queue');

const AUDIO = { url: 'https://cdn.discordapp.com/attachments/101/7001/voice-message.ogg', filename: 'voice-message.ogg',
  contentType: 'audio/ogg', size: 48213 };

function scratchState(t, { engine = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-units-849-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = ['decoder', 'program', 'model'].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, '');
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'secret'),
    ...(engine ? { speechEngine: { decoder: files[0], program: files[1], model: files[2] } } : {}) });
  const bound = state.bind({ guildId: '100', channelId: '101', provider: 'claude', nativeId: '22222222-2222-4222-8222-222222222222',
    workspace: dir, endpoint: path.join(dir, 'listener.sock') }, { intakeCutoff: '100' });
  state.setIntakeBaseline(bound.channelId, '100', 'fixture');
  state.markIntakeBoundary(bound.channelId, READINESS.READY);
  state.setBindingReadiness(bound.channelId, READINESS.READY, 'ready', bound);
  state.speechEngine = readySpeechEngine(state.getConfig().speechEngine);
  return { state, dir };
}

const voiceEvent = id => ({ id, guildId: '100', channelId: '101', authorId: '900', isBot: false, content: '', attachments: [AUDIO],
  voiceMessage: { durationSecs: 4.5 } });

test('the quote escapes what could ping, render or leave the quote, and quotes every line of every part', () => {
  const parts = voiceTranscriptQuote(`call @here <#5> *now*\n> not a quote${String.fromCharCode(0x202e)}\n${'x'.repeat(2500)}`);
  assert.equal(parts[0].split('\n').slice(0, 3).join('\n'), 'Automatic transcript of this voice message:\n' +
    '> call \\@here \\<\\#5\\> \\*now\\*\n> \\> not a quote');
  assert.ok(parts.length > 1 && parts.every(part => part.length <= 2000));
  const lines = parts.join('').split('\n');
  assert.ok(lines.slice(1).every(line => line.startsWith('> ')), lines.join('\n'));
});

test('a voice message has exactly one final result, and a late one is discarded', t => {
  const { state } = scratchState(t);
  for (const id of ['102', '103']) assert.equal(state.acceptDiscordMessage(voiceEvent(id)).accepted, true);
  assert.equal(recordVoiceTranscript(state, '102', { result: 'out-of-time' }, 'accepted'), true);
  assert.equal(recordVoiceTranscript(state, '102', { result: 'text', text: 'late words' }, 'accepted'), false);
  assert.deepEqual([readVoiceTranscript(state, '102').result, state.getMessage('102').state], ['out-of-time', 'rejected']);
  assert.equal(state.getMessage('102').voiceTranscript, undefined);
  assert.equal(recordVoiceTranscript(state, '103', { result: 'text', text: 'first words' }, 'accepted'), true);
  assert.equal(recordVoiceTranscript(state, '103', { result: 'out-of-time' }, 'accepted'), false);
  assert.deepEqual([state.getMessage('103').state, state.getMessage('103').voiceTranscript], ['accepted', 'first words']);
});

test('a waiting voice message is never claimed for a session, and a transcribed one is', t => {
  const { state } = scratchState(t);
  state.acceptDiscordMessage(voiceEvent('102'));
  assert.deepEqual(state.claimDispatch('102'), { claimed: false, message: state.getMessage('102'), reason: 'voice-transcript-pending' });
  recordVoiceTranscript(state, '102', { result: 'text', text: 'spoken words' }, 'accepted');
  assert.equal(state.claimDispatch('102').claimed, true);
});

test('without a speech engine a voice message is refused as in stage one', t => {
  const { state } = scratchState(t, { engine: false });
  assert.equal(state.acceptDiscordMessage(voiceEvent('102')).reason, 'voice-message');
  assert.equal(state.getMessage('102'), null);
});

test('the session is shown the transcript with its warning and never the audio, in both prompts', () => {
  const message = { id: '102', channelId: '101', guildId: '100', provider: 'codex', nativeId: '22222222-2222-4222-8222-222222222222',
    generation: 1, workspace: '/tmp/work', content: '', attachments: [AUDIO], state: 'dispatching',
    voiceMessage: { durationSecs: 4.5, size: 48213, deadlineAt: 1 }, voiceTranscript: 'spoken words' };
  const codex = prompts.codexPrompt(message);
  const claude = prompts.claudeEvent({ ...message, provider: 'claude' });
  for (const shown of [codex, JSON.stringify(claude)]) {
    assert.equal(shown.includes('voice-message.ogg'), false, shown);
    assert.ok(shown.includes('made by a machine and possibly misheard'), shown);
  }
  assert.ok(codex.endsWith('confirm with the operator first.\n\nspoken words'), codex);
  assert.equal(claude.attachments, undefined);
  const ordinary = { ...message, voiceMessage: undefined, voiceTranscript: undefined, content: 'text' };
  assert.ok(prompts.codexPrompt(ordinary).includes('voice-message.ogg'), 'an ordinary attachment is still shown');
});

test('a Monitor payload shows a transcribed voice note with no recording, and an ordinary message its attachments as before',
  async t => {
    const { state, dir } = scratchState(t);
    state.acceptDiscordMessage(voiceEvent('102'));
    recordVoiceTranscript(state, '102', { result: 'text', text: 'spoken words' }, 'accepted');
    state.acceptDiscordMessage({ ...voiceEvent('103'), voiceMessage: undefined, content: 'see the file' });
    const out = new PassThrough();
    const lines = [];
    out.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean)));
    const mcp = createMonitorMcp({ state, stateDir: dir, stdout: out });
    t.after(() => mcp.close());
    const payloads = {};
    for (const id of ['102', '103']) {
      const { nativeId, generation } = state.getMessage(id);
      await mcp.notification({ method: 'notifications/claude/channel',
        params: { content: 'x', meta: { messageId: id, nativeId, generation: String(generation) } } });
      payloads[id] = fs.readFileSync(JSON.parse(lines.at(-1)).payloadPath, 'utf8');
    }
    for (const recording of ['voice-message.ogg', 'cdn.discordapp.com']) assert.equal(payloads['102'].includes(recording), false);
    assert.equal(JSON.parse(payloads['102']).attachments, undefined);
    assert.ok(payloads['102'].includes('spoken words'));
    assert.deepEqual(JSON.parse(payloads['103']).attachments, state.getMessage('103').attachments);
  });

test('a first configure that names a speech engine leaves the research button off, as any first configure does', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-units-849-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'secret'),
    speechEngine: { decoder: '/d', program: '/p', model: '/m' } }, { initializeDecisionResearchButton: true });
  assert.deepEqual([state.getConfig().decisionResearchButton, JSON.parse(state.getConfig().speechEngine).decoder], ['off', '/d']);
});

test('the speech engine section is checked, saved with its defaults, shown by status and removed with none', t => {
  const { state, dir } = scratchState(t);
  assert.deepEqual(JSON.parse(state.getConfig().speechEngine), { timeLimitSecs: 45, maxRecordingSecs: 300,
    decoder: path.join(dir, 'decoder'), program: path.join(dir, 'program'), model: path.join(dir, 'model') });
  const base = { guildId: '100', operatorId: '900', secretFile: path.join(dir, 'secret') };
  assert.throws(() => state.setConfig({ ...base, speechEngine: { decoder: 'ffmpeg', program: '/p', model: '/m' } }), /absolute path/);
  assert.throws(() => state.setConfig({ ...base, speechEngine: { decoder: '/d', program: '/p', model: '/m', timeLimitSecs: 0 } }),
    /whole number of seconds/);
  assert.ok(state.statusHistory({}).config.speechEngine);
  state.setConfig({ ...base, speechEngine: 'none' });
  assert.equal(state.getConfig().speechEngine, undefined);
  const lines = [];
  assert.equal(readySpeechEngine(JSON.stringify({ decoder: '/d', program: '/p', model: '/m' }), line => lines.push(line)), null);
  assert.deepEqual(lines, ['Speech engine is not set up: its decoder file does not exist']);
});

test('the start check treats the voice detection model as it treats the prompt file: optional, and checked when named', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-units-867-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = Object.fromEntries(['decoder', 'program', 'model', 'prompt', 'vadModel'].map(name => [name, path.join(dir, name)]));
  for (const file of Object.values(files)) fs.writeFileSync(file, '');
  const { prompt, vadModel, ...required } = files;
  const lines = [];
  const ready = section => readySpeechEngine(JSON.stringify(section), line => lines.push(line));
  assert.deepEqual([ready(required), ready(files), ready({ ...required, vadModel })], [required, files, { ...required, vadModel }]);
  assert.deepEqual([ready({ ...files, prompt: `${prompt}-absent` }), ready({ ...files, vadModel: `${vadModel}-absent` })], [null, null]);
  assert.deepEqual(lines, ['Speech engine is not set up: its prompt-file file does not exist',
    'Speech engine is not set up: its vad-model file does not exist']);
});

test('configure saves the voice detection model in the speech section, a configure without speech flags keeps it, and none removes it',
  async t => {
    const { main } = require('../src/cli');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-units-867-'));
    const argv = process.argv;
    const write = process.stdout.write;
    t.after(() => {
      process.argv = argv;
      process.stdout.write = write;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let output;
    const run = async (command, ...flags) => {
      output = '';
      process.argv = [...argv.slice(0, 2), command, '--state-dir', dir, ...flags];
      process.stdout.write = chunk => { output += chunk; return true; };
      try { await main(); } finally { process.stdout.write = write; }
      return JSON.parse(output);
    };
    const section = config => config.speechEngine === undefined ? undefined : JSON.parse(config.speechEngine);
    const base = ['--operator-id', '123456789012345678', '--guild-id', '1', '--secret-file', path.join(dir, 'secret')];
    const engine = ['--speech-decoder', '/d', '--speech-program', '/p', '--speech-model', '/m'];
    const optional = ['--speech-prompt-file', '/names.txt', '--speech-vad-model', '/vad.bin'];
    const saved = { timeLimitSecs: 45, maxRecordingSecs: 300, decoder: '/d', program: '/p', model: '/m', prompt: '/names.txt',
      vadModel: '/vad.bin' };
    assert.deepEqual(section(await run('configure', ...base, ...engine, ...optional)), saved);
    assert.deepEqual(section((await run('status')).config), saved);
    await run('configure', ...base);
    assert.deepEqual(section((await run('status')).config), saved, 'a configure without speech flags changed the section');
    const { prompt, vadModel, ...named } = saved;
    assert.deepEqual(section(await run('configure', ...base, ...engine)), named, 'naming the engine again keeps only what it names');
    await run('configure', ...base, ...engine, ...optional);
    assert.equal(section(await run('configure', ...base, '--speech-engine', 'none')), undefined);
    assert.equal((await run('status')).config.speechEngine, undefined);
  });

// The configure command run as a separate process on a scratch state folder, and the speech section it leaves saved.
function configureCli(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-units-874-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = ['--operator-id', '123456789012345678', '--guild-id', '1', '--secret-file', path.join(dir, 'secret')];
  const configure = (...flags) => require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, '..', 'src', 'cli.js'), 'configure', '--state-dir', dir, ...base, ...flags],
    { cwd: dir, encoding: 'utf8', timeout: 20000 });
  const saved = () => {
    const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
    try { return state.getConfig().speechEngine; } finally { state.close(); }
  };
  return { dir, configure, saved };
}

const SPEECH_FLAGS = { 'speech-decoder': '/d', 'speech-program': '/p', 'speech-model': '/m', 'speech-prompt-file': '/names.txt',
  'speech-vad-model': '/vad.bin' };
const speechFlags = (values = SPEECH_FLAGS) => Object.entries(values).flatMap(([flag, value]) => [`--${flag}`, value]);

test('a speech path flag given an empty value or none is refused by its name and the saved section stays as it was',
  { timeout: 60000 }, t => {
    const { configure, saved } = configureCli(t);
    assert.equal(configure(...speechFlags()).status, 0);
    const before = saved();
    for (const flag of ['speech-vad-model', 'speech-prompt-file', 'speech-model']) {
      const { [flag]: _dropped, ...others } = SPEECH_FLAGS;
      for (const form of [[`--${flag}`, ''], [`--${flag}`], [`--${flag}=`]]) {
        const result = configure(...speechFlags(others), ...form);
        assert.notEqual(result.status, 0, `${JSON.stringify(form)} was accepted`);
        assert.match(result.stderr, new RegExp(`--${flag} must name a file`), `${JSON.stringify(form)}: ${result.stderr}`);
        assert.equal(saved(), before, `${JSON.stringify(form)} changed the saved section`);
      }
    }
  });

test('a speech path flag given a path saves it, a relative one from the working folder, and one left out is not set',
  { timeout: 60000 }, t => {
    const { dir, configure, saved } = configureCli(t);
    assert.equal(configure(...speechFlags()).status, 0);
    assert.equal(JSON.parse(saved()).vadModel, '/vad.bin');
    assert.equal(configure(...speechFlags({ ...SPEECH_FLAGS, 'speech-vad-model': 'vad.bin', 'speech-prompt-file': 'names.txt' })).status, 0);
    const relative = JSON.parse(saved());
    assert.deepEqual([relative.vadModel, relative.prompt], ['vad.bin', 'names.txt'].map(name => path.join(fs.realpathSync(dir), name)));
    const { 'speech-vad-model': _vad, ...withoutVad } = SPEECH_FLAGS;
    assert.equal(configure(...speechFlags(withoutVad)).status, 0);
    assert.deepEqual(Object.keys(JSON.parse(saved())), ['timeLimitSecs', 'maxRecordingSecs', 'decoder', 'program', 'model', 'prompt']);
  });

test('--speech-engine with any value but none is refused by naming none, alone or beside other speech flags, and the section stays',
  { timeout: 60000 }, t => {
    const { configure, saved } = configureCli(t);
    assert.equal(configure(...speechFlags()).status, 0);
    const before = saved();
    const other = speechFlags({ ...SPEECH_FLAGS, 'speech-model': '/other.bin' });
    for (const form of [['--speech-engine', 'whisper'], ['--speech-engine', 'whisper', ...other], ['--speech-engine', 'NONE'],
      ['--speech-engine', ''], ['--speech-engine']]) {
      const result = configure(...form);
      assert.notEqual(result.status, 0, `${JSON.stringify(form)} was accepted`);
      assert.match(result.stderr, /--speech-engine accepts only none/, `${JSON.stringify(form)}: ${result.stderr}`);
      assert.equal(saved(), before, `${JSON.stringify(form)} changed the saved section`);
    }
    assert.equal(configure('--speech-engine', 'none').status, 0);
    assert.equal(saved(), undefined);
  });

test('a waiting note due more than 24.8 days out gets a timer Node can hold, not one that fires at once and repeats', async t => {
  const overflows = [];
  const onWarning = warning => { if (warning.name === 'TimeoutOverflowWarning') overflows.push(warning.message); };
  process.on('warning', onWarning);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const now = Date.now();
  const note = (id, dueIn) => ({ id, channelId: '101', attachments: '[]', deadlineAt: now + dueIn });
  let rows = [note('102', 45_000)];
  const controllers = new Set();
  const jobs = [];
  let stopped = false;
  // The first note's read by id never answers, so it holds the line while the second waits its turn.
  const queue = createVoiceTranscriber({ state: { speechEngine: {}, db: { prepare: () => ({ all: () => rows }) } }, controllers,
    rest: () => ({ get: async () => { await held; throw new Error('offline'); } }), track: work => jobs.push(work),
    stopping: () => stopped, watching: () => true, canPost: () => true, quote: () => assert.fail('quoted'),
    onResult: () => assert.fail('saved') });
  t.after(async () => {
    stopped = true;
    queue.stop();
    for (const controller of controllers) controller.abort();
    release();
    await Promise.all(jobs);
    process.off('warning', onWarning);
  });
  queue.check();
  queue.stop();
  rows = [...rows, note('103', 25 * 86_400_000)];
  assert.equal(queue.check(), now + 25 * 86_400_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(overflows, []);
});
