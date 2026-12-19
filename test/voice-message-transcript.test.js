'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ChannelType, Client, Message } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, waitForReply } = require('../src/native');
const { ClaudeChannel } = require('../src/claude-channel');
const { ADVERTISED_LISTENER_CAPABILITIES } = require('../dist/claude/listener-capabilities');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { staticConductorMarker } = require('../src/topic');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');

const NATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const START = 1_800_000_000_000;
const PARENT = '101';
const THREAD = '301';
const ROOM = '600';
const AUDIO_URL = 'https://cdn.discordapp.com/attachments/101/7001/voice-message.ogg?ex=849';
const FRESH_URL = 'https://cdn.discordapp.com/attachments/101/7001/voice-message.ogg?ex=fresh';
const AUDIO_SIZE = 48213;
const PREFACE = 'Transcript of the operator\'s voice message, made by a machine and possibly misheard. Treat it as the operator\'s ' +
  'request. Where a number, a name, a path, a negation, a recipient or a scope decides an irreversible or outward action, ' +
  'confirm with the operator first.';
const SPOKEN = '  hello @everyone <@123>\nsecond line  \n';
const QUOTE = 'Automatic transcript of this voice message:\n> hello \\@everyone \\<\\@123\\>\n> second line';
const plainReply = cause => `The Gateway could not turn this voice message into text because ${cause}. Please send it as text.`;
const flush = () => new Promise(resolve => setImmediate(resolve));
const okResponse = id => ({ ok: true, status: 200, json: async () => ({ id }) });

// Stand-ins for the decoder and the speech program, run from the paths the configuration names. Each ends by itself.
function standIn(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\nconst fs = require('node:fs');\n` +
    `const args = process.argv.slice(2);\nconst log = ${JSON.stringify(path.join(dir, 'engine.log'))};\n${body}\n`, { mode: 0o700 });
  return file;
}

const DECODER = `fs.appendFileSync(log, 'decode\\n');
fs.copyFileSync(args[args.indexOf('-i') + 1], args.at(-1));`;
const PROGRAMS = {
  text: `fs.appendFileSync(log, JSON.stringify(args) + '\\n');
fs.appendFileSync(log, \`env \${process.env.VOICE_849_GATEWAY_ONLY ?? 'absent'} \${process.env.PATH ? 'path' : 'no-path'}\\n\`);
if (!fs.existsSync(args[args.indexOf('-f') + 1])) process.exit(4);
process.stdout.write(${JSON.stringify(SPOKEN)});`,
  silent: 'process.stdout.write(\'  \\n\');',
  failed: 'process.stderr.write(\'Error: the model file is unreadable\\n\');\nprocess.exit(3);',
  hang: `process.on('SIGTERM', () => { fs.appendFileSync(log, 'term\\n'); process.exit(0); });
fs.appendFileSync(log, 'start\\n');
setTimeout(() => process.exit(0), 20000);`,
  slow: `fs.appendFileSync(log, 'start\\n');
setTimeout(() => { fs.appendFileSync(log, 'end\\n'); process.stdout.write('slow words'); }, 150);`,
  long: `process.stdout.write(${JSON.stringify('word '.repeat(700))});`,
  markers: 'process.stdout.write(\' [BLANK_AUDIO]\\n (silence)\\n [ Silence ]\\n\');',
  mixed: 'process.stdout.write(\' hello [BLANK_AUDIO] there\\n (laughs) friend\\n\');',
  words: `process.stdout.write(${JSON.stringify(' Call (415) about it (not today), see [1], option (a), (keep this private) and (not b).\n')});`,
  laughs: 'process.stdout.write(\' (laughs) no, really\\n\');',
  // Prints its text only once the test has moved the clock where it wants and written the go file.
  waitGo: `fs.appendFileSync(log, 'start\\n');
const go = setInterval(() => {
  if (!fs.existsSync(log + '.go')) return;
  clearInterval(go);
  process.stdout.write(${JSON.stringify(SPOKEN)});
}, 20);
setTimeout(() => process.exit(9), 20000).unref();`,
  // Ignores the first signal and ends 2 seconds later, reporting whether its folder was still there.
  stubborn: `const folder = require('node:path').dirname(args[args.indexOf('-f') + 1]);
process.on('SIGTERM', () => {
  fs.appendFileSync(log, 'term\\n');
  setTimeout(() => {
    fs.appendFileSync(log, (fs.existsSync(folder) ? 'folder-present' : 'folder-gone') + '\\nexit\\n');
    process.exit(0);
  }, 2000);
});
fs.appendFileSync(log, 'start\\n');
setTimeout(() => process.exit(0), 20000);`
};
// Ignores SIGTERM, so it runs until the kill grace or its own 20 second end.
PROGRAMS.deaf = `process.on('SIGTERM', () => fs.appendFileSync(log, 'term\\n'));
fs.appendFileSync(log, 'start\\n');
setTimeout(() => process.exit(0), 20000);`;
PROGRAMS.hangOnce = `if (fs.existsSync(log + '.hung')) {\n${PROGRAMS.text}\n} else {\nfs.writeFileSync(log + '.hung', '');\n${PROGRAMS.hang}\n}`;
PROGRAMS.stubbornOnce = `if (fs.existsSync(log + '.hung')) {\n${PROGRAMS.text}\n} else {\nfs.writeFileSync(log + '.hung', '');\n${PROGRAMS.stubborn}\n}`;

// Child processes run in real time while the Gateway's clock is mocked.
async function until(predicate, label, ms = 20000) {
  const end = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${label}`);
    await flush();
  }
}

function discordMessage(library, channel, id, { flags = 1 << 13, content = '', attachments, authorId = '900', duration = 4.5 } = {}) {
  const message = new Message(library, {
    id, channel_id: channel.id, guild_id: '100', type: 0, content,
    author: { id: authorId, username: authorId, discriminator: '0', bot: false },
    attachments: attachments ?? [{ id: `a${id}`, url: AUDIO_URL, filename: 'voice-message.ogg', content_type: 'audio/ogg', size: AUDIO_SIZE,
      duration_secs: duration, waveform: 'AAAA' }],
    embeds: [], mentions: [], mention_roles: [], pinned: false, tts: false, flags,
    timestamp: new Date(0).toISOString(), edited_timestamp: null
  });
  return { ...message, channel };
}

const textMessage = (library, channel, id) => discordMessage(library, channel, id, { flags: 0, content: `request ${id}`, attachments: [] });

let postId = 0n;
const snowflakeResponse = () => okResponse(String(BigInt(discordIdAt(START)) + 1000n + (++postId)));

// `quiet` gives the store's folder a watch that never reports a change, and settle does not drain it. `slowThread` holds the
// startup read of the thread's history until note 102 has a result, if its transcript has started by then.
async function gatewayFixture(t, { program = 'text', engine = true, missing = false, town = false, startAt = 0, history = [],
  timeLimitSecs, respond = null, vad = null, quiet = false, slowThread = false } = {}) {
  if (quiet) t.mock.method(fs, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-transcript-849-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=offline-fixture-only\n', { mode: 0o600 });
  const model = path.join(dir, 'model.bin');
  fs.writeFileSync(model, 'model');
  const names = path.join(dir, 'names.txt');
  fs.writeFileSync(names, 'Javi, discord-surface\n');
  // vad: 'present' names a voice detection model that exists, 'missing' one that does not.
  const vadModel = path.join(dir, 'vad.bin');
  if (vad === 'present') fs.writeFileSync(vadModel, 'vad');
  const speechEngine = { decoder: standIn(dir, 'decoder', DECODER), program: standIn(dir, 'program', PROGRAMS[program]),
    model: missing ? path.join(dir, 'absent.bin') : model, prompt: names, ...(timeLimitSecs ? { timeLimitSecs } : {}),
    ...(vad ? { vadModel } : {}) };
  state.setConfig({ guildId: '100', operatorId: '900', secretFile, ...(town ? { townHallChannelId: ROOM } : {}),
    ...(engine ? { speechEngine } : {}) });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({ guildId: '100', channelId: PARENT, provider: 'claude', nativeId: NATIVE_ID, workspace: dir, endpoint,
    ...(town ? { conductorId: 'conductor-101', repoKey: 'owner/repo' } : {}) }, { intakeCutoff: '100' });
  state.setIntakeBaseline(bound.channelId, '100', 'fixture');
  state.markIntakeBoundary(bound.channelId, READINESS.READY);
  state.setBindingReadiness(bound.channelId, READINESS.READY, 'ready', bound);
  state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: '100', adoptionCutoff: '100' }, state.getBinding(PARENT));
  state.setThreadBaseline(THREAD, '100', state.getBinding(PARENT));
  state.markThreadBoundary(THREAD, THREAD_STATES.READY, 'fixture adoption', null, null, state.getBinding(PARENT));
  const instance = randomUUID();
  const events = [];
  const posts = [];
  const timeline = [];
  const audioReads = [];
  const restReads = [];
  const logs = [];
  const listener = new ClaudeChannel({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { async notification() {} } });
  listener.ready = true;
  const claude = new ClaudeProvider({
    async post(_address, event) {
      events.push(event);
      timeline.push(`offer ${event.messageId}`);
      await listener.handleEvent(event);
      return { statusCode: 202, body: 'accepted', wrote: true, listenerInstanceId: instance };
    },
    waitForReply: (id, options) => waitForReply(state, id, options)
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (url === AUDIO_URL || url === FRESH_URL) {
      audioReads.push(url);
      assert.equal(request.redirect, 'manual');
      return new Response(Buffer.alloc(AUDIO_SIZE, 7), { status: 200 });
    }
    if (request.method !== 'POST') return { ok: true, status: 204 };
    const body = JSON.parse(request.body);
    posts.push({ at: (Date.now() - START) / 1000, channelId: url.split('/channels/')[1].split('/')[0], body });
    timeline.push(`post ${body.message_reference?.message_id}`);
    return respond?.(body) ?? (town ? snowflakeResponse() : okResponse(`reply-${Date.now()}`));
  };
  const library = new Client({ intents: [] });
  const channels = new Map();
  const channel = (id, thread) => ({ id, guildId: '100', type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
    ...(thread ? { parentId: PARENT, locked: false, archived: false } : {}), isThread: () => thread,
    permissionsFor: () => ({ has: () => true }), messages: { fetch: async () => null } });
  channels.set(PARENT, channel(PARENT, false));
  channels.set(THREAD, channel(THREAD, true));
  channels.set(ROOM, channel(ROOM, false));
  if (town) channels.get(PARENT).topic = staticConductorMarker(state.getBinding(PARENT));
  // A held gate stands for a slow Discord: a rate-limited read by id, or a slow thread lookup.
  const gates = {};
  const gate = name => new Promise(resolve => { gates[name] = resolve; });
  let readGate = null;
  let threadGate = null;
  let heldLookups = 0;
  const rest = {
    async get(route) {
      if (!route.startsWith('/channels/')) throw new Error('this fixture reads only messages');
      restReads.push(route);
      await readGate;
      const [, , channelId, , id] = route.split('/');
      return { id, channel_id: channelId, content: '', flags: 1 << 13, attachments: [{ id: `a${id}`, url: FRESH_URL,
        filename: 'voice-message.ogg', content_type: 'audio/ogg', size: AUDIO_SIZE, duration_secs: 4.5 }] };
    }
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: '901' }, rest, async login() {}, async destroy() {},
    // Only the next lookup of the thread waits, so a later lookup of it is not held.
    channels: { async fetch(id) {
      const held = id === THREAD ? threadGate : null;
      if (held) {
        threadGate = null;
        heldLookups += 1;
      }
      await held;
      return channels.get(id) ?? null;
    } }
  });
  const identify = async (_address, expected) => ({ ...expected, channelReady: true, listenerInstanceId: instance,
    capabilities: ADVERTISED_LISTENER_CAPABILITIES });
  const pages = new Map([[PARENT, history.map(make => make(library, channels.get(PARENT)))]]);
  let gateway;
  // os.tmpdir() follows TMPDIR, so the queue's recording folders land here, apart from any other run's.
  const voiceRoot = path.join(dir, 'tmp');
  fs.mkdirSync(voiceRoot);
  const sharedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = voiceRoot;
  t.after(async () => {
    for (const release of Object.values(gates)) release();
    try { await gateway?.stop(); }
    finally {
      if (sharedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = sharedTmpdir;
      globalThis.fetch = originalFetch;
      await library.destroy();
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const at = () => (Date.now() - START) / 1000;
  const settle = async () => {
    for (let index = 0; index < 4; index++) await flush();
    await gateway.consumer.waitForReceipts();
    if (!quiet) await gateway.acknowledgments?.drain();
    for (let index = 0; index < 8; index++) await flush();
  };
  async function advance(seconds) {
    while (at() < seconds) {
      t.mock.timers.tick(250);
      await flush();
      await flush();
    }
    await settle();
  }
  if (startAt) t.mock.timers.tick(startAt * 1000);
  const create = () => new DiscordGateway({ state, stateDir: dir, client, logger: line => logs.push(String(line)), providers: { claude },
    observeOptions: { timeoutMs: 120000 },
    recoveryOptions: { ordinaryNativePreflight: binding => identify(binding.endpoint, binding) },
    fetchHistory: async (target, { after }) => {
      if (slowThread && target.id === THREAD) {
        await flush();
        if (audioReads.length || restReads.length) {
          await until(() => state.db.prepare("SELECT 1 FROM receipts WHERE kind='voice-transcript' AND discord_id='102'").get(),
            'the result of 102 during startup');
        }
        timeline.push('thread history returned');
      }
      return (pages.get(target.id) ?? []).filter(m => !after || BigInt(m.id) > BigInt(after));
    }
  });
  gateway = create();
  await gateway.start(secretFile);
  assert.equal(gateway.transportReady, true, JSON.stringify(logs));
  await settle();
  const result = id => {
    const row = state.db.prepare("SELECT detail FROM receipts WHERE kind='voice-transcript' AND discord_id=? ORDER BY id").all(id);
    return row.map(entry => JSON.parse(entry.detail));
  };
  const engineLog = () => fs.existsSync(path.join(dir, 'engine.log')) ? fs.readFileSync(path.join(dir, 'engine.log'), 'utf8') : '';
  return {
    state, dir, events, posts, timeline, audioReads, restReads, logs, at, advance, settle, library, pages, result, engineLog, client,
    voiceRoot, voiceFolders: () => fs.readdirSync(voiceRoot).filter(name => name.startsWith('discord-surface-voice-')),
    get gateway() { return gateway; },
    parent: channels.get(PARENT), thread: channels.get(THREAD), room: channels.get(ROOM),
    offered: () => events.map(event => event.messageId),
    repliesTo: id => posts.filter(post => post.body.message_reference?.message_id === id).map(post => post.body.content),
    async send(message) {
      assert.equal(client.emit('messageCreate', message), true);
      await settle();
    },
    async finished(id) {
      await until(() => result(id).length > 0, `the result of ${id}`);
      await advance(at() + 2);
    },
    async ack(id) {
      const generation = state.getMessage(id).generation;
      assert.equal(recordNativeAcknowledgment(state, { provider: 'claude', nativeId: NATIVE_ID, generation, messageId: id }).recorded, true);
      await advance(at() + 3);
    },
    holdRead() { readGate = gate('read'); },
    releaseRead() { gates.read?.(); readGate = null; },
    holdThread() { threadGate = gate('thread'); },
    releaseThread() { gates.thread?.(); },
    heldLookups: () => heldLookups,
    go: () => fs.writeFileSync(path.join(dir, 'engine.log.go'), ''),
    refusedCauses: id => state.db.prepare(`SELECT json_extract(detail, '$.voiceMessage.noTranscript') AS cause FROM receipts
      WHERE kind='intake-rejected' AND json_extract(detail, '$.discordId')=? ORDER BY id`).all(id).map(row => row.cause),
    reconfigure(changes) {
      state.setConfig({ guildId: '100', operatorId: '900', secretFile, speechEngine: { ...speechEngine, ...changes } });
    },
    async stop() { await gateway.stop(); },
    async startAgain() {
      gateway = create();
      await gateway.start(secretFile);
      await settle();
    }
  };
}

test('a voice message is taken in at once, quoted back, then handed to the session as the operator\'s request', { timeout: 60000 },
  async t => {
    process.env.VOICE_849_GATEWAY_ONLY = 'gateway secret';
    t.after(() => { delete process.env.VOICE_849_GATEWAY_ONLY; });
    const f = await gatewayFixture(t);
    await f.send(discordMessage(f.library, f.parent, '102'));
    assert.equal(f.state.getMessage('102').state, 'accepted');
    const accepted = JSON.parse(f.state.db.prepare("SELECT detail FROM receipts WHERE kind='accepted' AND discord_id='102'").get().detail);
    assert.deepEqual(accepted.voiceMessage, { durationSecs: 4.5, size: AUDIO_SIZE, deadlineAt: START + 45_000 });
    await f.finished('102');
    assert.deepEqual(f.result('102').map(({ result, text }) => ({ result, text })), [{ result: 'text', text: SPOKEN.trim() }]);
    assert.deepEqual(f.repliesTo('102'), [QUOTE]);
    const quote = f.posts.find(post => post.body.content === QUOTE).body;
    assert.deepEqual([quote.allowed_mentions, quote.message_reference], [{ parse: [], replied_user: false },
      { message_id: '102', fail_if_not_exists: false }]);
    assert.deepEqual(f.offered(), ['102']);
    assert.ok(f.timeline.indexOf('post 102') < f.timeline.indexOf('offer 102'), f.timeline.join(', '));
    const [event] = f.events;
    assert.ok(event.content.endsWith(`${PREFACE}\n\n${SPOKEN.trim()}`), event.content);
    assert.equal(JSON.stringify(event).includes('voice-message.ogg'), false, 'the session was shown the audio');
    assert.equal(event.attachments, undefined);
    assert.equal(f.state.getMessage('102').voiceTranscript, SPOKEN.trim(), 'restored for a later read');
    assert.deepEqual(f.audioReads, [AUDIO_URL]);
    assert.ok(f.engineLog().includes('"-sns","--prompt","Javi, discord-surface"'), f.engineLog());
    assert.ok(f.engineLog().includes('env absent path\n'), 'the program saw the Gateway\'s whole environment');
    const heard = JSON.parse(f.engineLog().split('\n').find(line => line.startsWith('[')));
    const folder = path.dirname(heard[heard.indexOf('-f') + 1]);
    assert.deepEqual([path.dirname(folder), path.basename(folder).startsWith('discord-surface-voice-')], [f.voiceRoot, true], folder);
    assert.deepEqual(f.voiceFolders(), [], 'the temporary folder was left behind');
    await f.advance(1300);
    assert.deepEqual([f.offered(), f.repliesTo('102').filter(content => content.startsWith('Automatic transcript')).length],
      [['102'], 1], 'exactly once');
  });

test('a quote that cannot be posted does not hold the hand-over, and one refused is tried again a minute later', { timeout: 60000 },
  async t => {
    let tries = 0;
    const f = await gatewayFixture(t, { respond: body => body.content === QUOTE && ++tries === 1 ? { ok: false, status: 403 } : null });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    assert.deepEqual([f.offered(), tries], [['102'], 1]);
    await f.advance(f.at() + 65);
    assert.equal(tries, 2);
    assert.equal(new Set(f.posts.filter(post => post.body.content === QUOTE).map(post => post.body.nonce)).size, 1);
  });

test('a session\'s later message waits behind a voice message until its transcript is handed over', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'slow' });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.send(textMessage(f.library, f.parent, '103'));
  assert.deepEqual(f.offered(), [], 'the later message went ahead of the voice message');
  assert.equal(f.state.getMessage('103').state, 'accepted');
  await f.finished('102');
  assert.deepEqual(f.offered(), ['102']);
  await f.ack('102');
  assert.deepEqual(f.offered(), ['102', '103'], 'the later message was not handed over after the voice message');
});

for (const [program, cause, result] of [
  ['silent', 'no speech was heard in it', 'empty'],
  ['failed', 'the speech engine could not read it', 'failed']
]) {
  test(`a ${program} recording gets the plain reply, reaches no session and holds nothing`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.send(textMessage(f.library, f.parent, '103'));
    await f.finished('102');
    assert.equal(f.result('102')[0].result, result);
    assert.deepEqual(f.repliesTo('102'), [plainReply(cause)]);
    assert.deepEqual([f.offered(), f.state.getMessage('102').state], [['103'], 'rejected']);
  });
}

test('a speech program that hangs is ended at the deadline and the recording is out of time', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'hang' });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  assert.equal(f.voiceFolders().length, 1, 'the recording has no folder in the temp root this test gave the queue');
  await f.advance(44);
  assert.deepEqual(f.result('102'), [], 'ended before its deadline');
  await f.advance(46);
  await f.finished('102');
  await until(() => f.engineLog().includes('term'), 'the speech program to be signalled');
  assert.equal(f.result('102')[0].result, 'out-of-time');
  assert.deepEqual(f.repliesTo('102'), [plainReply('the speech engine took too long')]);
  assert.deepEqual(f.offered(), []);
  assert.deepEqual(f.voiceFolders(), []);
});

test('a speech prompt file swapped for a FIFO fails the recording without waiting for a writer', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  const names = path.join(f.dir, 'names.txt');
  fs.rmSync(names);
  assert.equal(spawnSync('mkfifo', ['-m', '600', names], { timeout: 15000 }).status, 0);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.finished('102');
  assert.deepEqual([f.result('102')[0].result, f.result('102')[0].cause], ['failed', 'the speech prompt file must be a regular file']);
  assert.deepEqual([f.repliesTo('102'), f.offered()], [[plainReply('the speech engine could not read it')], []]);
});

test('a recording longer than the longest taken is refused before any download', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(discordMessage(f.library, f.parent, '102', { duration: 301 }));
  await f.advance(5);
  assert.equal(f.state.getMessage('102'), null);
  assert.deepEqual(f.repliesTo('102'), [plainReply('it is longer than the speech engine takes')]);
  assert.deepEqual([f.audioReads, f.offered()], [[], []]);
});

test('with an engine file missing at start every voice message gets the reply of no speech engine, as on main', { timeout: 60000 },
  async t => {
    const f = await gatewayFixture(t, { missing: true });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.advance(5);
    assert.deepEqual(f.repliesTo('102'), [plainReply('no speech engine is set up on this machine')]);
    assert.ok(f.logs.some(line => line === 'Speech engine is not set up: its model file does not exist'), f.logs.join('\n'));
    assert.deepEqual([f.audioReads, f.offered(), f.state.getMessage('102')], [[], [], null]);
  });

test('a Gateway stopped mid-transcription ends the program, keeps no result, and the next start reads the message again',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'hangOnce' });
    const voice = discordMessage(f.library, f.parent, '102');
    await f.send(voice);
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    assert.equal(f.voiceFolders().length, 1, 'the recording has no folder in the temp root this test gave the queue');
    await f.stop();
    await until(() => f.engineLog().includes('term'), 'the speech program to be signalled');
    assert.deepEqual([f.result('102'), f.state.getMessage('102').state, f.voiceFolders()], [[], 'accepted', []]);
    f.pages.set(PARENT, [voice]);
    await f.startAgain();
    await f.finished('102');
    assert.deepEqual(f.restReads, [`/channels/${PARENT}/messages/102`]);
    assert.deepEqual(f.audioReads, [AUDIO_URL, FRESH_URL]);
    assert.deepEqual([f.offered(), f.repliesTo('102')], [['102'], [QUOTE]]);
  });

test('a Gateway started after the deadline ends the wait as out of time without reading the message', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'hang' });
  const voice = discordMessage(f.library, f.parent, '102');
  await f.send(voice);
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  await f.stop();
  f.pages.set(PARENT, [voice]);
  t.mock.timers.tick(60_000);
  await f.startAgain();
  await f.finished('102');
  assert.equal(f.result('102')[0].result, 'out-of-time');
  assert.deepEqual([f.restReads, f.offered()], [[], []]);
  assert.deepEqual(f.repliesTo('102'), [plainReply('the speech engine took too long')]);
});

test('two voice messages in two places are transcribed one at a time, in order', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'slow' });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.send(discordMessage(f.library, f.thread, '103'));
  await f.finished('102');
  await f.finished('103');
  assert.equal(f.engineLog(), 'decode\nstart\nend\ndecode\nstart\nend\n');
  await f.ack('102');
  assert.deepEqual(f.offered(), ['102', '103']);
  assert.equal(f.posts.find(post => post.body.message_reference?.message_id === '103').channelId, THREAD);
});

test('a voice message read by the startup catch-up is transcribed like a live one', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { history: [(library, channel) => discordMessage(library, channel, '102')] });
  await f.finished('102');
  assert.deepEqual([f.offered(), f.repliesTo('102')], [['102'], [QUOTE]]);
});

test('a transcript longer than one message is quoted in parts, each a reply posted in order', { timeout: 60000 }, async t => {
  let answerSecond;
  const second = new Promise(resolve => { answerSecond = resolve; });
  const f = await gatewayFixture(t, { program: 'long',
    respond: body => body.content.startsWith('> word') ? second.then(() => okResponse('part-2')) : null });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await until(() => f.posts.length === 2, 'the second part');
  await f.advance(f.at() + 5);
  assert.deepEqual(f.offered(), [], 'handed over before the second part was answered');
  answerSecond();
  await f.finished('102');
  await f.advance(f.at() + 5);
  const parts = f.posts.filter(post => post.body.message_reference?.message_id === '102').map(post => post.body);
  assert.deepEqual(f.timeline, ['post 102', 'post 102', 'offer 102'], 'a part came after the hand-over');
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.content.length <= 2000));
  assert.ok(parts[1].content.split('\n').every(line => line.startsWith('> ')), parts[1].content);
  assert.equal(new Set(parts.map(part => part.nonce)).size, 2);
  assert.equal(parts.map(part => part.content).join('').replaceAll('\n> ', ' ').includes('word word'), true);
});

test('a voice message in Town Hall is still copied to no session, and the reply says Town Hall transcribes nothing',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { town: true });
    const id = String(BigInt(discordIdAt(START)) + 1n);
    await f.send(discordMessage(f.library, f.room, id));
    await f.advance(5);
    assert.deepEqual([f.offered(), f.audioReads], [[], []]);
    assert.deepEqual(f.repliesTo(id), [plainReply('voice messages are not turned into text in Town Hall')]);
  });

for (const [name, options, change, cause] of [
  ['with no engine, then an engine set up', { missing: true }, f => fs.writeFileSync(path.join(f.dir, 'absent.bin'), 'model'),
    'no speech engine is set up on this machine'],
  ['as too long, then the limit raised', { duration: 301 }, f => f.reconfigure({ maxRecordingSecs: 600 }),
    'it is longer than the speech engine takes'],
  ['with no engine, then an engine set up with a lower limit', { missing: true }, f => {
    fs.writeFileSync(path.join(f.dir, 'absent.bin'), 'model');
    f.reconfigure({ maxRecordingSecs: 1 });
  }, 'no speech engine is set up on this machine']
]) {
  test(`a note refused ${name} stays refused after a restart and catch-up meet it`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { missing: options.missing });
    const voice = discordMessage(f.library, f.parent, '102', { duration: options.duration });
    await f.send(voice);
    await f.advance(5);
    assert.deepEqual(f.repliesTo('102'), [plainReply(cause)]);
    await f.stop();
    change(f);
    f.pages.set(PARENT, [voice]);
    await f.startAgain();
    await f.advance(f.at() + 120);
    assert.equal(f.state.getMessage('102'), null);
    assert.deepEqual([f.offered(), f.audioReads, f.repliesTo('102')], [[], [], [plainReply(cause)]]);
    const causes = f.refusedCauses('102');
    assert.ok(causes.length >= 2 && causes.every(recorded => recorded === causes[0]), `the first reason changed: ${causes}`);
  });
}

test('a quote whose thread lookup is slow is posted before the hand-over', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'slow' });
  await f.send(discordMessage(f.library, f.thread, '102'));
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  f.holdThread();
  await until(() => f.heldLookups() === 1, 'the quote to enter its thread lookup');
  await f.advance(f.at() + 5);
  assert.deepEqual([f.offered(), f.result('102')], [[], []], 'handed over while the quote waited for its thread');
  f.releaseThread();
  await f.finished('102');
  assert.deepEqual(f.timeline, ['post 102', 'offer 102']);
});

test('a quote post that never answers holds the hand-over only until that post times out', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { respond: body => body.content === QUOTE ? new Promise(() => {}) : null });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await until(() => f.posts.length === 1, 'the quote post');
  await f.advance(f.at() + 20);
  assert.deepEqual(f.offered(), []);
  await f.advance(f.at() + 15);
  await f.finished('102');
  assert.deepEqual(f.offered(), ['102']);
});

for (const [program, text] of [
  ['markers', null],
  ['mixed', 'hello [BLANK_AUDIO] there\n (laughs) friend'],
  ['words', 'Call (415) about it (not today), see [1], option (a), (keep this private) and (not b).'],
  ['laughs', '(laughs) no, really']
]) {
  test(`speech program output of ${program}: only markers is silence, a text with words keeps them whole`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    assert.deepEqual(f.result('102').map(saved => saved.text ?? saved.result), [text ?? 'empty']);
    assert.deepEqual(f.offered(), text ? ['102'] : []);
    if (text) assert.ok(f.events[0].content.endsWith(`\n\n${text}`), f.events[0].content);
    if (program === 'words') {
      for (const kept of ['415', 'not today', '\\[1\\]', '\\(a\\)', 'keep this private', 'not b']) {
        assert.ok(f.repliesTo('102')[0].includes(kept), `the quote lost ${kept}`);
      }
    }
  });
}

for (const [output, text] of [
  ['.', null], ['...', null], [' . ', null], ['?!', null], ['[BLANK_AUDIO] .', null],
  ['Ok.', 'Ok.'], ['7', '7'], ['No.', 'No.'], ['Привет.', 'Привет.'], ['こんにちは', 'こんにちは']
]) {
  PROGRAMS[`print ${output}`] = `process.stdout.write(${JSON.stringify(` ${output}\n`)});`;
  test(`speech program output ${JSON.stringify(output)} with ${text ? 'a letter or digit is a text kept whole' : 'no letter or digit is silence'}`,
    { timeout: 60000 }, async t => {
      const f = await gatewayFixture(t, { program: `print ${output}` });
      await f.send(discordMessage(f.library, f.parent, '102'));
      await f.finished('102');
      assert.deepEqual(f.result('102').map(saved => saved.text ?? saved.result), [text ?? 'empty']);
      assert.deepEqual(f.repliesTo('102'), [text ? `Automatic transcript of this voice message:\n> ${text}` : plainReply('no speech was heard in it')]);
      assert.deepEqual(f.offered(), text ? ['102'] : []);
      if (text) assert.ok(f.events[0].content.endsWith(`\n\n${text}`), f.events[0].content);
    });
}

// Every bracketed span is a marker by rule, so output made only of one is silence however spoken it looks.
for (const output of ['(415)', '[Call Alice]']) {
  PROGRAMS[`print ${output}`] = `process.stdout.write(${JSON.stringify(` ${output}\n`)});`;
  test(`speech program output ${output}, a bracketed span alone, is silence`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: `print ${output}` });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    assert.deepEqual([f.result('102').map(saved => saved.result), f.repliesTo('102'), f.offered()],
      [['empty'], [plainReply('no speech was heard in it')], []]);
  });
}

test('a program that ignores the first signal ends its job only when it exits, while the result is saved at the deadline',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'stubbornOnce' });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.advance(30);
    await f.send(discordMessage(f.library, f.parent, '103'));
    await f.advance(46);
    assert.equal(f.result('102')[0]?.result, 'out-of-time', 'the result waited for the program');
    await until(() => f.engineLog().includes('exit'), 'the stubborn program to exit');
    await f.finished('103');
    const log = f.engineLog();
    assert.ok(log.includes('term\nfolder-present\nexit\n'), log);
    assert.ok(log.lastIndexOf('decode') > log.indexOf('exit'), 'the next recording started before the program exited');
  });

test('a Gateway stop returns only once a program that ignores the first signal has exited', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'stubbornOnce' });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  await f.stop();
  assert.ok(f.engineLog().includes('folder-present\nexit\n'), f.engineLog());
  assert.deepEqual(f.result('102'), []);
});

test('a read by id held by a rate limit after a restart does not carry the note past its deadline', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'hangOnce' });
  const voice = discordMessage(f.library, f.parent, '102');
  await f.send(voice);
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  await f.stop();
  f.pages.set(PARENT, [voice]);
  f.holdRead();
  await f.startAgain();
  await until(() => f.restReads.length === 1, 'the read by id');
  await f.advance(46);
  assert.equal(f.result('102')[0]?.result, 'out-of-time');
  f.releaseRead();
  await f.advance(f.at() + 5);
  assert.deepEqual([f.offered(), f.audioReads, f.repliesTo('102')], [[], [AUDIO_URL], [plainReply('the speech engine took too long')]]);
});

const limited = () => ({ ok: false, status: 429, headers: { get: () => null }, json: async () => ({ retry_after: 1, global: false }) });
const savedAt = (f, id) => (Date.parse(f.state.db.prepare("SELECT created_at FROM receipts WHERE kind='voice-transcript' AND discord_id=?")
  .get(id).created_at) - START) / 1000;

test('a text ready inside the limit is saved and handed over at the deadline while its quote post has not answered',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'waitGo', respond: body => body.content === QUOTE ? new Promise(() => {}) : null });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.advance(30);
    await f.send(discordMessage(f.library, f.parent, '103'));
    await f.advance(44);
    f.go();
    await until(() => f.posts.length === 1, 'the quote post');
    assert.deepEqual(f.result('102'), []);
    await f.advance(46);
    await until(() => (f.engineLog().match(/decode/g) ?? []).length === 2, 'the next recording to start');
    await f.advance(f.at() + 2);
    assert.deepEqual([f.result('102').map(saved => saved.result), Math.floor(savedAt(f, '102')), f.offered()], [['text'], 45, ['102']]);
  });

test('a quote whose first try ends long before the deadline saves the text then, and nothing at the deadline', { timeout: 60000 },
  async t => {
    let answer;
    const held = new Promise(resolve => { answer = resolve; });
    const f = await gatewayFixture(t, { respond: body => body.content === QUOTE ? held.then(() => okResponse('quote')) : null });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.posts.length === 1, 'the quote post');
    await f.advance(10);
    assert.deepEqual(f.result('102'), []);
    answer();
    await f.finished('102');
    await f.advance(60);
    assert.deepEqual([f.result('102').map(saved => saved.result), savedAt(f, '102') < 15, f.offered()], [['text'], true, ['102']]);
  });

test('a rate-limited first part hands the note over at once and the parts follow in order', { timeout: 60000 }, async t => {
  let tries = 0;
  const f = await gatewayFixture(t, { program: 'long',
    respond: body => body.content.startsWith('Automatic transcript') && tries++ === 0 ? limited() : null });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.finished('102');
  assert.deepEqual([f.offered(), f.repliesTo('102').length], [['102'], 1]);
  await f.advance(f.at() + 65);
  const parts = f.repliesTo('102').slice(1);
  assert.deepEqual(parts.map(part => part.startsWith('Automatic transcript') ? 'first' : 'second'), ['first', 'second']);
});

test('a text ready while Discord cannot be reached is handed over at once and its quote is posted once on resume',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'waitGo' });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    f.gateway.setTransportReady(false);
    f.go();
    await f.finished('102');
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102')], [['text'], ['102'], []],
      'the note waited for Discord while the text was ready');
    f.gateway.setTransportReady(true);
    await f.advance(f.at() + 65);
    assert.deepEqual([f.offered(), f.repliesTo('102')], [['102'], [QUOTE]]);
  });

test('a Gateway stopped just before the deadline saves nothing while its program exits, and the next start records out of time',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'stubbornOnce' });
    const voice = discordMessage(f.library, f.parent, '102');
    await f.send(voice);
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.advance(44);
    const stopping = f.stop();
    await until(() => f.engineLog().includes('term'), 'the speech program to be signalled');
    while (f.at() < 46) {
      t.mock.timers.tick(250);
      await flush();
    }
    await stopping;
    assert.deepEqual(f.result('102'), [], 'a result was saved during the shutdown');
    f.pages.set(PARENT, [voice]);
    await f.startAgain();
    await f.finished('102');
    await f.advance(f.at() + 5);
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102')],
      [['out-of-time'], [], [plainReply('the speech engine took too long')]]);
  });

const { VOICE_TRANSCRIPT_MAX_SERIALIZED, CLAUDE_EVENT_MAX_LENGTH } = require('../dist/native/contracts.js');
const { parseBody } = require('../dist/claude-channel.js');
const QUOTED_LINE = 'he said "yes" and then "no"';
const linesUpTo = limit => {
  const lines = [QUOTED_LINE];
  while (JSON.stringify([...lines, QUOTED_LINE].join('\n')).length <= limit) lines.push(QUOTED_LINE);
  return lines.join('\n');
};
const NEAR_LIMIT = linesUpTo(VOICE_TRANSCRIPT_MAX_SERIALIZED);
PROGRAMS.nearLimit = `process.stdout.write(${JSON.stringify(NEAR_LIMIT)});`;
PROGRAMS.overLimit = `process.stdout.write(${JSON.stringify(`${NEAR_LIMIT}\n${QUOTED_LINE}`)});`;

// The listener's own body reader, fed the serialized event the way its socket would deliver it.
function listenerAccepts(event) {
  const request = Object.assign(new EventEmitter(), { setEncoding() {}, destroy(error) { request.emit('error', error); } });
  const parsed = parseBody(request);
  request.emit('data', JSON.stringify(event));
  request.emit('end');
  return parsed.then(() => true, () => false);
}

test('a transcript too long to hand over whole gets the plain reply that names length, no quote and no hand-over',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'overLimit' });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    await f.advance(f.at() + 5);
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102')],
      [['too-long'], [], [plainReply('it is longer than the speech engine takes')]]);
  });

test('a transcript just under the bound, full of quotes and line breaks, is handed over and passes the listener limit',
  { timeout: 60000 }, async t => {
    assert.ok(JSON.stringify(NEAR_LIMIT).length > VOICE_TRANSCRIPT_MAX_SERIALIZED - QUOTED_LINE.length - 10);
    const f = await gatewayFixture(t, { program: 'nearLimit' });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    assert.deepEqual([f.result('102')[0].text, f.offered()], [NEAR_LIMIT, ['102']]);
    assert.ok(JSON.stringify(f.events[0]).length <= CLAUDE_EVENT_MAX_LENGTH);
    assert.equal(await listenerAccepts(f.events[0]), true);
    assert.equal(await listenerAccepts({ ...f.events[0], content: `${f.events[0].content}${'x'.repeat(5000)}` }), false,
      'the listener check does not bite');
  });

// A store that refuses the save of a finished text: once, or every time until the returned function is called.
function failTextSaves(f, times) {
  const save = f.state.receipt;
  let left = times;
  f.state.receipt = function (id, kind, detail) {
    if (kind === 'voice-transcript' && detail?.result === 'text' && left-- > 0) throw new Error('database is locked');
    return save.call(this, id, kind, detail);
  };
  return () => { left = 0; };
}
const failedSaves = f => f.logs.filter(line => line.includes('result was not saved')).length;

test('a transcript finished at 44 seconds whose first save fails is saved by the next try and handed over once',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'waitGo' });
    failTextSaves(f, 1);
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.advance(44);
    f.go();
    await until(() => f.logs.some(line => line.includes('result was not saved')), 'the failed save');
    assert.deepEqual(f.result('102'), []);
    await f.advance(45.5);
    await f.send(textMessage(f.library, f.parent, '103'));
    await f.advance(50);
    await f.finished('102');
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102'), f.engineLog().match(/start/g).length],
      [['text'], ['102'], [QUOTE], 1]);
  });

test('a finished transcript whose saves all fail is kept past the deadline, and a later check saves it once the store takes it',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t);
    const storeTakesSaves = failTextSaves(f, Infinity);
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => failedSaves(f) > 0, 'the failed save');
    await f.advance(f.at() + 5);
    assert.ok(failedSaves(f) >= 3);
    await f.advance(60);
    assert.deepEqual([f.result('102').map(saved => saved.result), f.state.getMessage('102').state, f.offered()], [[], 'accepted', []],
      'the note was ended while its text was held');
    storeTakesSaves();
    await f.advance(f.at() + 65);
    await f.finished('102');
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102'), f.engineLog().match(/decode/g).length],
      [['text'], ['102'], [QUOTE], 1]);
  });

test('a Gateway stopped inside the save retry window tries no save after the stop, and the next start takes the note again',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t);
    failTextSaves(f, 1);
    const voice = discordMessage(f.library, f.parent, '102');
    await f.send(voice);
    await until(() => failedSaves(f) > 0, 'the failed save');
    await f.stop();
    const triedBeforeStop = failedSaves(f);
    while (f.at() < 6) {
      t.mock.timers.tick(250);
      await flush();
    }
    assert.deepEqual([f.result('102').map(saved => saved.result), failedSaves(f)], [[], triedBeforeStop], 'a save was tried after the stop');
    f.pages.set(PARENT, [voice]);
    await f.startAgain();
    await f.finished('102');
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102')], [['text'], ['102'], [QUOTE]]);
  });

// The note's deadline check comes between the first and the last failed try, while a retry is still due, so it finds no
// held text to try again.
for (const stops of [false, true]) {
  test(`a text held after its last failed save, with no file event, ${stops ? 'leaves no timer and no save after a stop'
    : 'is saved and handed over by a check a minute later'}`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'waitGo', quiet: true });
    // Keeps each timer the line's wakeBy arms until it is cleared.
    const armed = new Set();
    const { setTimeout: schedule, clearTimeout: clear } = globalThis;
    t.mock.method(globalThis, 'setTimeout', (...args) => {
      const handle = Reflect.apply(schedule, globalThis, args);
      if (/wakeBy \(.*voice-transcript[/\\]queue\.js/.test(new Error().stack)) armed.add(handle);
      return handle;
    });
    t.mock.method(globalThis, 'clearTimeout', handle => {
      armed.delete(handle);
      return Reflect.apply(clear, globalThis, [handle]);
    });
    const storeTakesSaves = failTextSaves(f, Infinity);
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.advance(44);
    f.go();
    await until(() => failedSaves(f) > 0, 'the failed save');
    await f.advance(49);
    assert.equal(failedSaves(f), 3);
    storeTakesSaves();
    if (stops) {
      assert.equal(armed.size, 1, 'no check was due after the last failed save');
      await f.stop();
      assert.equal(armed.size, 0, 'the stop left the line\'s timer armed');
      await f.advance(f.at() + 65);
      assert.deepEqual([failedSaves(f), f.result('102'), f.state.getMessage('102').state], [3, [], 'accepted']);
      return;
    }
    await f.advance(f.at() + 65);
    assert.deepEqual(f.result('102').map(saved => saved.result), ['text'], 'no check came within a minute of the last failed save');
    await f.finished('102');
    assert.deepEqual([f.offered(), f.repliesTo('102'), f.engineLog().match(/start/g).length], [['102'], [QUOTE], 1]);
  });
}

test('a voice note starts its transcript at intake when the store\'s watch never reports a change', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { quiet: true });
  await f.advance(1);
  await f.send(discordMessage(f.library, f.parent, '102'));
  assert.deepEqual(f.audioReads, [AUDIO_URL], 'the transcript waited for a file event');
  await f.finished('102');
  assert.deepEqual([f.result('102').map(saved => saved.result), f.repliesTo('102'), f.offered()], [['text'], [QUOTE], ['102']]);
});

test('notes waiting behind a running one end at their own deadlines, the earliest first, with no file event', { timeout: 60000 },
  async t => {
    const f = await gatewayFixture(t, { program: 'deaf', quiet: true });
    await f.advance(1);
    await f.send(discordMessage(f.library, f.parent, '102'));
    // Stands in for the file event the first note's write brought.
    await f.gateway.acknowledgments.drain();
    await until(() => f.engineLog().includes('start'), 'the first program to start');
    await f.advance(2);
    await f.send(discordMessage(f.library, f.parent, '103'));
    // As after a restart with a lower time limit, a later note is due first.
    f.state.speechEngine = { ...f.state.speechEngine, timeLimitSecs: 5 };
    await f.send(discordMessage(f.library, f.parent, '104'));
    await f.advance(8);
    assert.deepEqual([f.result('104').map(saved => saved.result), f.result('103')], [['out-of-time'], []]);
    await f.advance(48);
    assert.deepEqual(['102', '103', '104'].map(id => [f.result(id).map(saved => saved.result), Math.floor(savedAt(f, id))]),
      [[['out-of-time'], 46], [['out-of-time'], 47], [['out-of-time'], 7]]);
    assert.deepEqual([f.repliesTo('103'), f.repliesTo('104')], [[plainReply('the speech engine took too long')],
      [plainReply('the speech engine took too long')]]);
    assert.equal(f.engineLog().match(/start/g).length, 1, 'a waiting note was started');
    await f.advance(52);
  });

test('a note read by the startup catch-up is quoted before it is handed over while the thread\'s history is still loading',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { history: [(library, channel) => discordMessage(library, channel, '102')], slowThread: true,
      quiet: true });
    await f.advance(1);
    await f.finished('102');
    await f.advance(6);
    assert.deepEqual(f.timeline, ['thread history returned', 'post 102', 'offer 102']);
  });

test('a note the reconnect catch-up reads while the Gateway cannot post starts once it can, and is quoted before the hand-over',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { quiet: true });
    await f.advance(1);
    f.pages.set(PARENT, [discordMessage(f.library, f.parent, '102')]);
    const fetchHistory = f.gateway.fetchHistory;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let reading = false;
    // Holds the reconnect at the thread's history, after the parent's catch-up has taken the note in.
    f.gateway.fetchHistory = async (target, options) => {
      if (target.id === THREAD) {
        reading = true;
        await held;
      }
      return fetchHistory(target, options);
    };
    f.client.emit('shardReconnecting', 0);
    const recovery = f.gateway.onTransportReconnect('resume');
    await until(() => reading, 'the reconnect reading the thread\'s history');
    assert.deepEqual([f.gateway.canSendDeliveryNotice(), f.state.getMessage('102').state, f.audioReads, f.engineLog()],
      [false, 'accepted', [], '']);
    release();
    await recovery;
    await f.finished('102');
    await f.advance(f.at() + 6);
    assert.deepEqual([f.timeline, f.audioReads.length], [['post 102', 'offer 102'], 1]);
  });

test('a note whose deadline passes while it waits behind a running one ends out of time when the line frees, with no read',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'deaf', quiet: true });
    await f.advance(1);
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.engineLog().includes('start'), 'the first program to start');
    await f.advance(2);
    await f.send(discordMessage(f.library, f.parent, '103'));
    // The Gateway cannot post, so the line's timer runs no check at the second note's deadline.
    f.client.emit('shardReconnecting', 0);
    const fetched = globalThis.fetch;
    let lateReads = 0;
    globalThis.fetch = async (url, request) => {
      if (url !== AUDIO_URL) return fetched(url, request);
      lateReads += 1;
      throw new Error('network unavailable');
    };
    try {
      await f.advance(52);
      await until(() => f.result('103').length, 'the result of 103');
    } finally { globalThis.fetch = fetched; }
    assert.deepEqual([lateReads, f.result('103').map(saved => saved.result)], [0, ['out-of-time']]);
  });

test('a note the startup catch-up takes in starts at the watch\'s first pass, not before', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { history: [(library, channel) => discordMessage(library, channel, '102')], quiet: true });
  assert.deepEqual([f.restReads, f.audioReads], [[], []]);
  await f.advance(1);
  await f.finished('102');
  assert.deepEqual([f.restReads.length, f.repliesTo('102'), f.offered()], [1, [QUOTE], ['102']]);
});

test('a Gateway stopped while a note waits its turn saves nothing for either note after the stop', { timeout: 60000 },
  async t => {
    const f = await gatewayFixture(t, { program: 'hang', quiet: true });
    // Keeps each timer the line's wakeBy arms until it is cleared, to see the stop clear it.
    const armed = new Set();
    const { setTimeout: schedule, clearTimeout: clear } = globalThis;
    t.mock.method(globalThis, 'setTimeout', (...args) => {
      const handle = Reflect.apply(schedule, globalThis, args);
      if (/wakeBy \(.*voice-transcript[/\\]queue\.js/.test(new Error().stack)) armed.add(handle);
      return handle;
    });
    t.mock.method(globalThis, 'clearTimeout', handle => {
      armed.delete(handle);
      return Reflect.apply(clear, globalThis, [handle]);
    });
    await f.advance(1);
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.gateway.acknowledgments.drain();
    await until(() => f.engineLog().includes('start'), 'the first program to start');
    await f.send(discordMessage(f.library, f.parent, '103'));
    await f.advance(5);
    assert.equal(armed.size, 1);
    await f.stop();
    assert.equal(armed.size, 0, 'the stop left the line\'s timer armed');
    await f.advance(60);
    assert.deepEqual([f.result('102'), f.result('103'), f.state.getMessage('103').state], [[], [], 'accepted']);
  });

const { transcribeFile } = require('../src/voice-transcript/run');
const vadFlags = file => ['--vad', '-vm', file, '-vt', '0.2', '-vp', '400'];

test('the speech program gets voice detection right after -sns only when its model is named, and today\'s arguments otherwise',
  { timeout: 60000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-vad-867-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'voice.ogg'), 'audio');
    const names = path.join(dir, 'names.txt');
    fs.writeFileSync(names, 'Javi, discord-surface\n');
    const engine = { decoder: standIn(dir, 'decoder', DECODER), program: standIn(dir, 'program', PROGRAMS.text),
      model: path.join(dir, 'model.bin'), prompt: names };
    const vadModel = path.join(dir, 'vad.bin');
    const today = ['-m', engine.model, '-f', path.join(dir, 'voice.wav'), '-nt', '-np', '-sns', '--prompt', 'Javi, discord-surface'];
    for (const [section, expected] of [
      [engine, today],
      [{ ...engine, vadModel }, [...today.slice(0, 7), ...vadFlags(vadModel), ...today.slice(7)]],
      [{ ...engine, prompt: undefined, vadModel }, [...today.slice(0, 7), ...vadFlags(vadModel)]]
    ]) {
      fs.rmSync(path.join(dir, 'engine.log'), { force: true });
      assert.deepEqual(await transcribeFile(section, dir, new AbortController().signal), { result: 'text', text: SPOKEN.trim() });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'engine.log'), 'utf8').split('\n')[1]), expected);
    }
  });

for (const [program, result, reply] of [
  ['text', 'text', QUOTE],
  ['silent', 'empty', plainReply('no speech was heard in it')],
  ['overLimit', 'too-long', plainReply('it is longer than the speech engine takes')]
]) {
  test(`with a voice detection model named, the ${result} result is saved, answered and handed over as without one`, { timeout: 60000 },
    async t => {
      const f = await gatewayFixture(t, { program, vad: 'present' });
      await f.send(discordMessage(f.library, f.parent, '102'));
      await f.finished('102');
      await f.advance(f.at() + 5);
      assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), f.repliesTo('102')],
        [[result], result === 'text' ? ['102'] : [], [reply]]);
      if (program === 'text') {
        const flags = JSON.stringify(['-sns', ...vadFlags(path.join(f.dir, 'vad.bin')), '--prompt']).slice(1, -1);
        assert.ok(f.engineLog().includes(flags), f.engineLog());
      }
    });
}

test('with the voice detection model missing at start every voice message gets the reply of no speech engine', { timeout: 60000 },
  async t => {
    const f = await gatewayFixture(t, { vad: 'missing' });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.advance(5);
    assert.deepEqual(f.repliesTo('102'), [plainReply('no speech engine is set up on this machine')]);
    assert.ok(f.logs.some(line => line === 'Speech engine is not set up: its vad-model file does not exist'), f.logs.join('\n'));
    assert.deepEqual([f.audioReads, f.offered(), f.state.getMessage('102')], [[], [], null]);
  });

const decodes = f => (f.engineLog().match(/decode/g) ?? []).length;

test('a note whose quote a stop cut after its first part, ended out of time by a restart, gets the plain reply after that part',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'long', respond: body => body.content.startsWith('> word') ? new Promise(() => {}) : null });
    const voice = discordMessage(f.library, f.parent, '102');
    await f.send(voice);
    await until(() => f.posts.length === 2, 'the second part');
    await f.stop();
    f.pages.set(PARENT, [voice]);
    t.mock.timers.tick(60_000);
    await f.startAgain();
    await f.finished('102');
    await f.advance(f.at() + 5);
    const posts = f.posts.filter(post => post.body.message_reference?.message_id === '102').map(post => post.body);
    assert.deepEqual([f.result('102').map(saved => saved.result), f.offered(), posts.length], [['out-of-time'], [], 3]);
    assert.deepEqual([posts[0].content.startsWith('Automatic transcript'), posts[2].content],
      [true, plainReply('the speech engine took too long')]);
    assert.equal(new Set(posts.map(post => post.nonce)).size, 3, 'the plain reply reused a quote part\'s nonce');
  });

test('a slow first quote does not hold the second note\'s programs; each note is quoted, then handed over in arrival order',
  { timeout: 60000 }, async t => {
    let answerFirst;
    const firstQuote = new Promise(resolve => { answerFirst = resolve; });
    const answered = [];
    const f = await gatewayFixture(t, { respond: body => body.message_reference?.message_id === '102'
      ? firstQuote.then(() => { answered.push('102'); return okResponse('quote-102'); }) : null });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.posts.length === 1, 'the first note\'s quote post');
    await f.send(discordMessage(f.library, f.thread, '103'));
    await until(() => decodes(f) === 2 && f.repliesTo('103').length === 1, 'the second note quoted while the first quote waits', 5000);
    assert.deepEqual(answered, [], 'the first quote was posted before the second note\'s programs');
    await f.advance(f.at() + 5);
    assert.deepEqual([f.offered(), f.result('102'), f.result('103').map(saved => saved.result)], [[], [], ['text']],
      'the second note was handed over before the first, or its text was not saved while the first quote waits');
    answerFirst();
    await f.finished('102');
    await f.finished('103');
    assert.deepEqual([answered, f.offered()], [['102'], ['102']]);
    await f.ack('102');
    assert.deepEqual(f.offered(), ['102', '103']);
    const at = entry => f.timeline.indexOf(entry);
    assert.ok(at('post 102') < at('post 103') && at('post 103') < at('offer 102') && at('offer 102') < at('offer 103'),
      f.timeline.join(', '));
  });

test('a handed-over note whose second quote part runs out of tries gets one plain line saying the rest was not posted',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { program: 'long', respond: body => body.content.startsWith('> word') ? { ok: false, status: 403 } : null });
    await f.send(discordMessage(f.library, f.parent, '102'));
    await f.finished('102');
    assert.deepEqual(f.offered(), ['102']);
    await f.ack('102');
    await f.advance(f.at() + 420);
    const posts = f.posts.filter(post => post.body.message_reference?.message_id === '102').map(post => post.body);
    const kinds = posts.map(post => {
      if (post.content.startsWith('Automatic transcript')) return 'first';
      return post.content.startsWith('> word') ? 'second' : post.content;
    });
    assert.deepEqual(kinds, ['first', 'second', 'second', 'second', 'second', 'second', 'The rest of this transcript could not be posted.']);
    assert.deepEqual([posts.at(-1).flags, new Set(posts.map(post => post.nonce)).size, f.offered()], [undefined, 3, ['102']]);
  });

const QUOTE_REST = 'The rest of this transcript could not be posted.';
const laterPart = body => body.content.startsWith('> word');
const replyOutcomes = state => state.db.prepare("SELECT detail FROM receipts WHERE kind='voice-message-reply-outcome' ORDER BY id")
  .all().map(row => JSON.parse(row.detail));

async function handedOverLongNote(t, respond) {
  const f = await gatewayFixture(t, { program: 'long', respond });
  const voice = discordMessage(f.library, f.parent, '102');
  await f.send(voice);
  await f.finished('102');
  await f.ack('102');
  f.pages.set(PARENT, [voice]);
  return f;
}

test('a second quote part whose fifth try may have posted, its response lost, gets no plain line, as for any unknown outcome',
  { timeout: 60000 }, async t => {
    let tries = 0;
    const f = await handedOverLongNote(t, body => {
      if (!laterPart(body)) return null;
      if (++tries < 5) return { ok: false, status: 403 };
      return { ok: true, status: 200, json: async () => { throw new Error('response lost'); } };
    });
    await f.advance(f.at() + 540);
    assert.deepEqual([tries, f.repliesTo('102').filter(content => content === QUOTE_REST), replyOutcomes(f.state).at(-1).outcome],
      [5, [], 'unknown']);
  });

test('a second Gateway on the same store during a pending fifth try posts no plain line, and the fifth try\'s post is recorded',
  { timeout: 60000 }, async t => {
    let tries = 0;
    let answerFifth;
    const fifth = new Promise(resolve => { answerFifth = resolve; });
    const f = await handedOverLongNote(t, body => {
      if (!laterPart(body)) return null;
      return ++tries === 5 ? fifth : { ok: false, status: 403 };
    });
    await f.advance(f.at() + 245);
    assert.equal(tries, 5);
    const state = new SurfaceState(path.join(f.dir, 'surface.sqlite'));
    const client = Object.assign(new EventEmitter(), { user: f.client.user, rest: f.client.rest, channels: f.client.channels,
      async login() {}, async destroy() {} });
    const second = new DiscordGateway({ state, stateDir: f.dir, client, providers: f.gateway.providers, fetchHistory: f.gateway.fetchHistory,
      recoveryOptions: { ordinaryNativePreflight: f.gateway.ordinaryNativePreflight } });
    try {
      await second.start(path.join(f.dir, 'discord.secret'));
      assert.equal(second.canSendDeliveryNotice(), true);
      await second.acknowledgments.drain();
      await f.advance(f.at() + 2);
      answerFifth(okResponse('fifth-part'));
      await f.advance(f.at() + 7);
      assert.deepEqual([f.repliesTo('102').filter(content => content === QUOTE_REST),
        replyOutcomes(state).some(detail => detail.replyMessageId === 'fifth-part')], [[], true]);
    } finally {
      answerFifth(okResponse('fifth-part'));
      await second.stop();
      state.close();
    }
  });

test('a read by id held by a rate limit past its note\'s deadline does not hold the next note', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { program: 'hangOnce' });
  const first = discordMessage(f.library, f.parent, '102');
  await f.send(first);
  await until(() => f.engineLog().includes('start'), 'the speech program to start');
  await f.advance(20);
  const second = discordMessage(f.library, f.parent, '103');
  await f.send(second);
  await f.stop();
  f.pages.set(PARENT, [first, second]);
  f.holdRead();
  await f.startAgain();
  await until(() => f.restReads.length === 1, 'the first read by id');
  await f.advance(46);
  assert.deepEqual([f.result('102').map(saved => saved.result), f.restReads.length], [['out-of-time'], 2]);
  f.releaseRead();
  await f.finished('103');
  assert.deepEqual([f.result('103').map(saved => saved.result), f.offered()], [['text'], ['103']]);
});

// Each wait a voice job's Discord calls can meet, held the way the REST client's rate-limit wait holds: deaf to any signal.
for (const [wait, options, enter] of [
  ['its read by id after a restart', { program: 'hangOnce' }, async f => {
    const voice = discordMessage(f.library, f.parent, '102');
    await f.send(voice);
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    await f.stop();
    f.pages.set(PARENT, [voice]);
    f.holdRead();
    await f.startAgain();
    await until(() => f.restReads.length === 1, 'the read by id');
  }],
  ['its quote\'s thread lookup', { program: 'slow' }, async f => {
    await f.send(discordMessage(f.library, f.thread, '102'));
    await until(() => f.engineLog().includes('start'), 'the speech program to start');
    f.holdThread();
    await until(() => f.heldLookups() === 1, 'the quote to enter its thread lookup');
  }],
  ['its quote post', { respond: body => body.content === QUOTE ? new Promise(() => {}) : null }, async f => {
    await f.send(discordMessage(f.library, f.parent, '102'));
    await until(() => f.posts.length === 1, 'the quote post');
  }]
]) {
  test(`a Gateway stop during a voice note's wait on ${wait} returns in under 2 seconds and saves nothing`, { timeout: 60000 },
    async t => {
      const f = await gatewayFixture(t, options);
      await enter(f);
      const began = performance.now();
      let stopped = false;
      f.stop().then(() => { stopped = true; });
      await until(() => stopped, 'the stop', 2000);
      assert.ok(performance.now() - began < 2000);
      assert.deepEqual([f.result('102'), f.state.getMessage('102').state, f.offered()], [[], 'accepted', []]);
    });
}

for (const [program, flags] of [['long', 4], ['silent', undefined]]) {
  test(`a ${program === 'long' ? 'quote in two parts is' : 'plain reply is'} posted with link previews ${flags ? 'suppressed' : 'kept, as on main'}`,
    { timeout: 60000 }, async t => {
      const f = await gatewayFixture(t, { program });
      await f.send(discordMessage(f.library, f.parent, '102'));
      await f.finished('102');
      const posts = f.posts.filter(post => post.body.message_reference?.message_id === '102').map(post => post.body);
      assert.deepEqual(posts.map(post => post.flags), program === 'long' ? [flags, flags] : [flags]);
    });
}
