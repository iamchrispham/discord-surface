'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { ChannelType, Client, Message } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, waitForReply } = require('../src/native');
const { ClaudeChannel } = require('../src/claude-channel');
const { ADVERTISED_LISTENER_CAPABILITIES } = require('../dist/claude/listener-capabilities');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { staticConductorMarker } = require('../src/topic');

const NATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const START = 1_800_000_000_000;
const PARENT = '101';
const THREAD = '301';
const ROOM = '600';
const AUDIO_URL = 'https://cdn.discordapp.com/attachments/101/7001/voice-message.ogg?ex=849';
const REPLY_TEXT = 'The Gateway could not turn this voice message into text because no speech engine is set up on this machine. ' +
  'Please send it as text.';
const flush = () => new Promise(resolve => setImmediate(resolve));

const okResponse = id => ({ ok: true, status: 200, json: async () => ({ id }) });

// What the library builds from a Gateway payload, spread with its channel the way the history reads pass it on.
function discordMessage(library, channel, id, { flags = 1 << 13, content = '', attachments, authorId = '900', bot = false } = {}) {
  const message = new Message(library, {
    id, channel_id: channel.id, guild_id: '100', type: 0, content,
    author: { id: authorId, username: authorId, discriminator: '0', bot },
    attachments: attachments ?? [{ id: `a${id}`, url: AUDIO_URL, filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 48213,
      duration_secs: 4.5, waveform: 'AAAA' }],
    embeds: [], mentions: [], mention_roles: [], pinned: false, tts: false, flags,
    timestamp: new Date(0).toISOString(), edited_timestamp: null
  });
  return { ...message, channel };
}

function textMessage(library, channel, id) {
  return discordMessage(library, channel, id, { flags: 0, content: `request ${id}`, attachments: [] });
}

// A listener that takes every event in memory, a stubbed Discord REST transport and a scratch store.
// Town Hall copies need Discord ids for the posts the stubbed transport answers.
let postId = 0n;
const snowflakeResponse = () => okResponse(String(BigInt(discordIdAt(START)) + 1000n + (++postId)));

async function gatewayFixture(t, { seed, startAt = 0, quiet = false, town = false, roomHistory = [],
  respond = town ? snowflakeResponse : () => okResponse(`reply-${Date.now()}`), history = [] } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-message-849-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=offline-fixture-only\n', { mode: 0o600 });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile, ...(town ? { townHallChannelId: ROOM } : {}) });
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
  const logs = [];
  const listener = new ClaudeChannel({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { async notification() {} } });
  listener.ready = true;
  const claude = new ClaudeProvider({
    async post(_address, event) {
      events.push(event);
      await listener.handleEvent(event);
      return { statusCode: 202, body: 'accepted', wrote: true, listenerInstanceId: instance };
    },
    waitForReply: (id, options) => waitForReply(state, id, options)
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    const body = JSON.parse(request.body);
    posts.push({ at: (Date.now() - START) / 1000, channelId: url.split('/channels/')[1].split('/')[0], body });
    return respond(body);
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
  const client = Object.assign(new EventEmitter(), {
    user: { id: '901' }, rest: {}, channels: { fetch: async id => channels.get(id) ?? null }, async login() {}, async destroy() {}
  });
  const identify = async (_address, expected) => ({ ...expected, channelReady: true, listenerInstanceId: instance,
    capabilities: ADVERTISED_LISTENER_CAPABILITIES });
  const pages = new Map([[PARENT, history.map(make => make(library, channels.get(PARENT)))],
    [ROOM, roomHistory.map(make => make(library, channels.get(ROOM)))]]);
  let gateway;
  t.after(async () => {
    try { await gateway?.stop(); }
    finally {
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
  seed?.({ state, library, channel: channels.get(PARENT) });
  if (startAt) t.mock.timers.tick(startAt * 1000);
  const create = () => new DiscordGateway({ state, stateDir: dir, client, logger: line => logs.push(String(line)), providers: { claude },
    observeOptions: { timeoutMs: 120000 },
    recoveryOptions: { ordinaryNativePreflight: binding => identify(binding.endpoint, binding) },
    fetchHistory: async (target, { after }) => (pages.get(target.id) ?? []).filter(m => !after || BigInt(m.id) > BigInt(after))
  });
  gateway = create();
  await gateway.start(secretFile);
  assert.equal(gateway.transportReady, true, JSON.stringify(logs));
  await settle();
  return {
    state, events, posts, logs, at, advance, settle, library, pages, get gateway() { return gateway; },
    parent: channels.get(PARENT), thread: channels.get(THREAD), room: channels.get(ROOM),
    voiceReplies: () => posts.filter(post => post.body.content === REPLY_TEXT),
    offered: () => events.map(event => event.messageId),
    async send(message) {
      assert.equal(client.emit('messageCreate', message), true);
      await settle();
    },
    async restart() {
      await gateway.stop();
      gateway = create();
      await gateway.start(secretFile);
      await settle();
    },
    refusals: id => state.db.prepare(`SELECT detail FROM receipts WHERE kind='intake-rejected'
      AND json_extract(detail, '$.discordId')=? ORDER BY id`).all(id).map(row => JSON.parse(row.detail))
  };
}

function assertReplyTo(reply, id, channelId) {
  assert.deepEqual({ channelId: reply.channelId, body: reply.body }, { channelId, body: {
    content: REPLY_TEXT, nonce: reply.body.nonce, enforce_nonce: true,
    allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: id, fail_if_not_exists: false }
  } });
}

test('a voice message the operator sends is not handed to a session and gets one plain reply on it', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.advance(5);
  const offered = f.events.filter(event => event.messageId === '102');
  assert.deepEqual(offered.map(event => JSON.stringify(event).includes(AUDIO_URL)), [], 'the session was handed the audio link');
  assert.equal(f.state.getMessage('102'), null);
  assert.equal(f.voiceReplies().length, 1);
  assertReplyTo(f.voiceReplies()[0], '102', PARENT);
  assert.deepEqual(f.refusals('102'), [{ discordId: '102', channelId: PARENT, reason: 'voice-message', ready: true,
    voiceMessage: { durationSecs: 4.5, size: 48213, noTranscript: 'no-speech-engine' } }]);
  await f.advance(1300);
  assert.equal(f.voiceReplies().length, 1, 'once');
});

test('a voice message read by the startup catch-up gets one reply once the Gateway can post', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { history: [(library, channel) => discordMessage(library, channel, '102')] });
  await f.advance(5);
  assert.deepEqual(f.offered(), []);
  assert.equal(f.state.getMessage('102'), null);
  assert.equal(f.voiceReplies().length, 1);
  assertReplyTo(f.voiceReplies()[0], '102', PARENT);
});

test('a voice message met again by a catch-up and by a restart still gets one reply', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  const voice = discordMessage(f.library, f.parent, '102');
  await f.send(voice);
  await f.advance(5);
  f.pages.set(PARENT, [voice]);
  await f.gateway.recoverTransport('voice catch-up', f.gateway.lifecycleEpoch, [PARENT]);
  await f.advance(10);
  assert.equal(f.refusals('102').length, 2, 'the catch-up read the message again');
  await f.restart();
  await f.advance(1300);
  assert.equal(f.voiceReplies().length, 1);
  assert.deepEqual(f.offered(), []);
});

test('a session\'s later message after a voice message is handed over with no wait', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.send(textMessage(f.library, f.parent, '103'));
  await f.advance(2);
  assert.deepEqual(f.offered(), ['103']);
  assert.equal(f.state.getMessage('103').state, 'submitted');
});

test('a voice message sent in a thread gets its reply in that thread', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(discordMessage(f.library, f.thread, '102'));
  await f.advance(5);
  assert.deepEqual(f.offered(), []);
  assert.equal(f.voiceReplies().length, 1);
  assertReplyTo(f.voiceReplies()[0], '102', THREAD);
  assert.equal(f.refusals('102')[0].deliveryChannelId, THREAD);
});

test('two voice messages one after the other get one reply each, in order', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.send(discordMessage(f.library, f.parent, '103'));
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies().map(reply => reply.body.message_reference.message_id), ['102', '103']);
  assert.equal(new Set(f.voiceReplies().map(reply => reply.body.nonce)).size, 2);
});

test('the reply needs no drain of its own: the refusal\'s store write wakes the watch', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { quiet: true });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.advance(3);
  assert.equal(f.voiceReplies().length, 1);
});

test('an unknown post outcome is never retried, and a post that was not made is retried each minute, five times at most',
  { timeout: 60000 }, async t => {
    for (const [status, expected] of [[500, [0]], [403, [0, 60, 120, 180, 240]]]) {
      await t.test(String(status), async t => {
        const f = await gatewayFixture(t, { respond: body => body.content === REPLY_TEXT ? { ok: false, status } : okResponse('other') });
        await f.send(discordMessage(f.library, f.parent, '102'));
        await f.advance(1300);
        assert.deepEqual(f.voiceReplies().map(post => Math.floor(post.at)), expected);
        assert.equal(new Set(f.voiceReplies().map(post => post.body.nonce)).size, 1, 'every try carries one nonce');
      });
    }
  });

test('a rate-limited reply is posted on the next minute\'s try', { timeout: 60000 }, async t => {
  let tries = 0;
  const limited = { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ retry_after: 1, global: false }) };
  const f = await gatewayFixture(t, { respond: body => body.content === REPLY_TEXT && tries++ === 0 ? limited : okResponse(`reply-${tries}`) });
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies().map(post => Math.floor(post.at)), [0, 60]);
  const outcomes = f.state.db.prepare(`SELECT json_extract(detail, '$.outcome') AS outcome FROM receipts
    WHERE kind='voice-message-reply-outcome' ORDER BY id`).all().map(row => row.outcome);
  assert.deepEqual(outcomes, ['rate_limited', 'sent']);
});

const SEEDED_INPUT = {
  id: '102', guildId: '100', channelId: PARENT, authorId: '900', isBot: false, content: '',
  attachments: [{ url: AUDIO_URL, filename: 'voice-message.ogg', contentType: 'audio/ogg', size: 48213 }],
  voiceMessage: { durationSecs: 4.5 }
};

for (const [startAt, replies] of [[0, 1], [300, 1], [700, 0]]) {
  test(`a Gateway stopped between the record and the post and started ${startAt} seconds later posts ${replies} reply`,
    { timeout: 60000 }, async t => {
      const f = await gatewayFixture(t, { startAt, seed: ({ state }) => state.acceptDiscordMessage(SEEDED_INPUT) });
      await f.advance(startAt + 1300);
      assert.equal(f.refusals('102').length, 1);
      assert.equal(f.voiceReplies().length, replies);
      assert.deepEqual(f.offered(), []);
    });
}

test('a Gateway started 10 seconds after a post that was not made tries again a full minute after that post', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { startAt: 10, seed: ({ state }) => {
    state.acceptDiscordMessage(SEEDED_INPUT);
    state.receipt(null, 'voice-message-reply-attempt', { discordId: '102', channelId: PARENT, nonce: 'ds-seeded' });
    const attemptId = Number(state.db.prepare('SELECT MAX(id) AS id FROM receipts').get().id);
    state.receipt(null, 'voice-message-reply-outcome', { discordId: '102', attemptId, outcome: 'rejected' });
  } });
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies().map(post => Math.floor(post.at)), [60]);
});

test('a Gateway stopped after the attempt record and before its outcome never posts the reply again', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { seed: ({ state }) => {
    state.acceptDiscordMessage(SEEDED_INPUT);
    state.receipt(null, 'voice-message-reply-attempt', { discordId: '102', channelId: PARENT, nonce: 'ds-seeded' });
  } });
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies(), []);
});

test('a reply held while the transport is paused is posted once it can be', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  f.gateway.setTransportReady(false);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.advance(30);
  assert.deepEqual(f.voiceReplies(), []);
  f.gateway.setTransportReady(true);
  await f.advance(100);
  assert.equal(f.voiceReplies().length, 1);
});

test('a reply that cannot be posted within 10 minutes of the refusal is dropped', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  f.gateway.setTransportReady(false);
  await f.send(discordMessage(f.library, f.parent, '102'));
  await f.advance(610);
  f.gateway.setTransportReady(true);
  await f.advance(1300);
  assert.equal(f.refusals('102').length, 1);
  assert.deepEqual(f.voiceReplies(), []);
});

test('messages that are not a voice message the operator sent are handled as on main, with no voice reply', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  const audio = { id: 'a', url: AUDIO_URL, filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 48213, duration_secs: 4.5 };
  const image = { id: 'b', url: 'https://cdn.discordapp.com/attachments/101/7002/chart.png', filename: 'chart.png', content_type: 'image/png', size: 10 };
  await f.send(discordMessage(f.library, f.parent, '102', { flags: 0 }));
  await f.send(discordMessage(f.library, f.parent, '103', { content: 'with a caption' }));
  await f.send(discordMessage(f.library, f.parent, '104', { attachments: [audio, { ...audio, id: 'c' }] }));
  await f.send(discordMessage(f.library, f.parent, '105', { attachments: [image] }));
  await f.send(discordMessage(f.library, f.parent, '106', { authorId: 'intruder' }));
  await f.send(discordMessage(f.library, f.parent, '107', { authorId: 'helper-bot', bot: true }));
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies(), []);
  for (const id of ['102', '103', '104', '105']) {
    assert.notEqual(f.state.getMessage(id), null, `message ${id} was not taken in`);
  }
  assert.ok(f.offered().includes('102'), 'an uploaded audio file reaches the session');
  assert.ok(JSON.stringify(f.events.find(event => event.messageId === '102')).includes(AUDIO_URL));
  assert.deepEqual([f.refusals('106')[0]?.reason, f.refusals('107')[0]?.reason], ['unauthorized-sender', 'bot-source']);
});

test('a forwarded voice message stays quoted material and gets no voice reply', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  const forward = new Message(f.library, {
    id: '102', channel_id: PARENT, guild_id: '100', type: 0, content: '', author: { id: '900', username: '900', discriminator: '0', bot: false },
    attachments: [], embeds: [], mentions: [], mention_roles: [], pinned: false, tts: false, flags: 1 << 14,
    timestamp: new Date(0).toISOString(), edited_timestamp: null,
    message_reference: { type: 1, message_id: '7001', channel_id: '7000', guild_id: '8000' },
    message_snapshots: [{ message: { type: 0, content: '', embeds: [], mentions: [], mention_roles: [], flags: 1 << 13,
      timestamp: new Date(0).toISOString(), edited_timestamp: null,
      attachments: [{ id: '9000', url: AUDIO_URL, filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 48213, duration_secs: 4.5 }] } }]
  });
  await f.send({ ...forward, channel: f.parent });
  await f.advance(1300);
  assert.deepEqual(f.voiceReplies(), []);
  assert.equal(f.state.getMessage('102').forwarded.attachments[0].url, AUDIO_URL);
  assert.deepEqual(f.offered(), ['102']);
});

const roomId = n => String(BigInt(discordIdAt(START)) + BigInt(n));
const roomPosts = (f, id) => f.posts.filter(post => post.channelId === ROOM && post.body.message_reference?.message_id === id);
const copies = f => f.posts.filter(post => post.channelId === PARENT);

test('a voice message the operator sends in Town Hall reaches no session and gets the one plain reply there', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { town: true });
  const id = roomId(1);
  await f.send(discordMessage(f.library, f.room, id));
  await f.advance(5);
  assert.deepEqual([f.offered(), copies(f).length], [[], 0], 'the voice note was copied to a session');
  assert.deepEqual(roomPosts(f, id).map(post => post.body.content), [REPLY_TEXT], 'Town Hall reported the voice note as delivered');
  assertReplyTo(f.voiceReplies()[0], id, ROOM);
  await f.advance(1300);
  assert.equal(f.voiceReplies().length, 1);
});

test('a Town Hall voice message read from history and then seen live and after a restart gets one reply', { timeout: 60000 }, async t => {
  const id = roomId(1);
  const f = await gatewayFixture(t, { town: true, roomHistory: [(library, channel) => discordMessage(library, channel, id)] });
  await f.advance(5);
  await f.send(discordMessage(f.library, f.room, id));
  await f.restart();
  await f.advance(1300);
  assert.deepEqual([f.offered(), copies(f).length], [[], 0], 'the voice note was copied to a session');
  assert.deepEqual(roomPosts(f, id).map(post => post.body.content), [REPLY_TEXT]);
  const records = f.state.db.prepare(`SELECT COUNT(*) AS count FROM receipts WHERE kind='voice-message-town-hall'
    AND json_extract(detail, '$.discordId')=?`).get(id).count;
  assert.ok(records >= 2, 'history and the live event each recorded the voice note');
});

test('a text message and an uploaded audio file in Town Hall are copied and reported as on main', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { town: true });
  const audio = [{ id: 'a', url: AUDIO_URL, filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 48213, duration_secs: 4.5 }];
  await f.send(discordMessage(f.library, f.room, roomId(1), { flags: 0, content: 'plan for today', attachments: [] }));
  await f.send(discordMessage(f.library, f.room, roomId(2), { flags: 0, attachments: audio }));
  await f.advance(5);
  assert.deepEqual(f.voiceReplies(), []);
  for (const id of [roomId(1), roomId(2)]) {
    assert.match(roomPosts(f, id).map(post => post.body.content).join('\n'), /^Delivered to 1 of 1 conductors' inboxes\./);
  }
  assert.equal(copies(f).length, 2);
  const admitted = f.state.db.prepare('SELECT attachments FROM messages ORDER BY discord_id').all().map(row => JSON.parse(row.attachments));
  assert.deepEqual(admitted.map(list => list.map(attachment => attachment.url)), [[], [AUDIO_URL]],
    'the uploaded audio file is handed over with its link');
});

// A release that did not recognise voice messages handled this note as an uploaded audio file with the same id.
const unrecognised = (f, id) => discordMessage(f.library, f.room, id, { flags: 0 });
const townHallRecords = f => f.state.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'operator-town-hall:original:%' ORDER BY key").all();
const messageRows = f => f.state.db.prepare('SELECT discord_id, attachments FROM messages ORDER BY discord_id').all();
const townHallVoiceRecords = f => f.state.db.prepare("SELECT COUNT(*) AS count FROM receipts WHERE kind='voice-message-town-hall'").get().count;

async function restartWithRoomHistory(f, id) {
  f.pages.set(ROOM, [discordMessage(f.library, f.room, id)]);
  await f.restart();
  // Short of the five minutes after which the pickup overdue reply would post under the copy.
  await f.advance(f.at() + 60);
}

test('a Town Hall message delivered before this release gets nothing more when the history scan meets it as a voice note',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { town: true });
    const id = roomId(1);
    await f.send(unrecognised(f, id));
    await f.advance(5);
    assert.match(roomPosts(f, id).map(post => post.body.content).join('\n'), /^Delivered to 1 of 1 conductors' inboxes\./);
    const before = { posts: f.posts.length, rows: messageRows(f), records: townHallRecords(f) };
    await restartWithRoomHistory(f, id);
    assert.deepEqual(f.posts.slice(before.posts).map(post => [post.channelId, post.body.content]), []);
    assert.deepEqual({ rows: messageRows(f), records: townHallRecords(f) }, { rows: before.rows, records: before.records });
    assert.equal(townHallVoiceRecords(f), 0);
  });

test('a Town Hall plan saved before this release is finished as on main when the history scan meets it as a voice note',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { town: true });
    const id = roomId(1);
    f.gateway.setTransportReady(false);
    await f.send(unrecognised(f, id));
    assert.deepEqual(JSON.parse(townHallRecords(f)[0].value).recipients.map(copy => copy.stage), ['planned']);
    await restartWithRoomHistory(f, id);
    assert.equal(copies(f).length, 1);
    assert.match(roomPosts(f, id).map(post => post.body.content).join('\n'), /^Delivered to 1 of 1 conductors' inboxes\./);
    assert.deepEqual(messageRows(f).map(row => JSON.parse(row.attachments).map(attachment => attachment.url)), [[AUDIO_URL]]);
    assert.deepEqual([f.voiceReplies(), townHallVoiceRecords(f)], [[], 0]);
  });

test('a fresh Town Hall voice message seen live and then by the history scan after a restart gets one reply', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { town: true });
  const id = roomId(1);
  await f.send(discordMessage(f.library, f.room, id));
  await f.advance(5);
  await restartWithRoomHistory(f, id);
  assert.deepEqual([f.offered(), copies(f).length, townHallRecords(f).length], [[], 0, 0]);
  assert.deepEqual(roomPosts(f, id).map(post => post.body.content), [REPLY_TEXT]);
  assert.ok(townHallVoiceRecords(f) >= 2, 'the history scan met the voice note again');
});

const replyTo = (message, get) => ({ ...message, type: 19, reference: { channelId: PARENT, guildId: '100', messageId: '101', type: 0 },
  client: { rest: { get } } });

test('a voice reply to an uncached message is refused at once, with no context read, and the next message does not wait',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t);
    let reads = 0;
    await f.send(replyTo(discordMessage(f.library, f.parent, '102'), () => {
      reads += 1;
      return new Promise(() => {});
    }));
    await f.send(textMessage(f.library, f.parent, '103'));
    assert.deepEqual([reads, f.state.getMessage('103')?.state, f.offered()], [0, 'submitted', ['103']]);
    await f.advance(5);
    assert.equal(f.voiceReplies().length, 1);
  });

test('an ordinary reply to an uncached message gets its context from one read, as on main', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  const routes = [];
  await f.send(replyTo(textMessage(f.library, f.parent, '102'), async route => {
    routes.push(route);
    return { id: '101', channel_id: PARENT, guild_id: '100', content: 'original text', author: { id: '900', bot: false } };
  }));
  assert.deepEqual(routes, [`/channels/${PARENT}/messages/101`]);
  assert.equal(f.state.getMessage('102').replyContext.excerpt, 'original text');
  assert.deepEqual(f.offered(), ['102']);
});
