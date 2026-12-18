'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client, Message } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { eventToInput } = require('../src/discord');
const { voiceMessageFromDiscordMessage, voiceMessageFromRawMessage } = require('../src/voice-message');
const { createVoiceMessageReply, voiceMessageReplyText } = require('../src/discord/voice-message-reply');

const NATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VOICE_FLAG = 1 << 13;
const AUDIO = { id: '9000', url: 'https://cdn.discordapp.com/attachments/101/7001/voice-message.ogg', filename: 'voice-message.ogg',
  content_type: 'audio/ogg', size: 48213, duration_secs: 4.5, waveform: 'AAAA' };
const IMAGE = { ...AUDIO, id: '9001', filename: 'chart.png', content_type: 'image/png' };

function raw(fields = {}) {
  return {
    id: '102', channel_id: '101', guild_id: '100', type: 0, content: '', author: { id: '900', username: '900', discriminator: '0', bot: false },
    attachments: [AUDIO], embeds: [], mentions: [], mention_roles: [], pinned: false, tts: false, flags: VOICE_FLAG,
    timestamp: new Date(0).toISOString(), edited_timestamp: null, ...fields
  };
}

function library(t) {
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  return client;
}

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-message-849-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'unused') });
  const bound = state.bind({ guildId: '100', channelId: '101', provider: 'codex', nativeId: NATIVE_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline('101', '100', 'fixture');
  state.markIntakeBoundary('101', READINESS.READY);
  state.setBindingReadiness('101', READINESS.READY, 'ready', bound);
  return { state, dir };
}

const voiceInput = (id = '102') => ({
  id, guildId: '100', channelId: '101', authorId: '900', isBot: false, content: '',
  attachments: [{ url: AUDIO.url, filename: AUDIO.filename, contentType: 'audio/ogg', size: AUDIO.size }],
  voiceMessage: { durationSecs: 4.5 }
});

test('the library message and the raw payload of one voice message give the same answer', t => {
  const client = library(t);
  for (const fields of [{}, { attachments: [{ ...AUDIO, duration_secs: undefined }] }]) {
    const payload = raw(fields);
    const expected = { durationSecs: fields.attachments ? null : 4.5 };
    assert.deepEqual(voiceMessageFromRawMessage(payload), expected);
    const message = new Message(client, payload);
    assert.deepEqual(voiceMessageFromDiscordMessage(message), expected);
    assert.deepEqual(voiceMessageFromDiscordMessage({ ...message, channel: null }), expected, 'a history read spreads the message');
  }
});

test('only the flag, exactly one audio attachment and no text make a voice message, never the file name', t => {
  const client = library(t);
  for (const [name, fields] of [
    ['no flag', { flags: 0 }],
    ['another flag only', { flags: 1 << 14 }],
    ['text with it', { content: 'listen' }],
    ['two attachments', { attachments: [AUDIO, { ...AUDIO, id: '9002' }] }],
    ['no attachment', { attachments: [] }],
    ['not audio', { attachments: [IMAGE] }],
    ['a voice-message.ogg file name with no flag', { flags: 0, attachments: [{ ...AUDIO, content_type: null }] }]
  ]) {
    assert.equal(voiceMessageFromRawMessage(raw(fields)), undefined, name);
    assert.equal(voiceMessageFromDiscordMessage(new Message(client, raw(fields))), undefined, name);
  }
});

test('the intake event of a voice message carries its facts, and any other event has the keys it had', t => {
  const client = library(t);
  const voice = { ...new Message(client, raw()), channel: null };
  assert.deepEqual(eventToInput(voice).voiceMessage, { durationSecs: 4.5 });
  const uploaded = { ...new Message(client, raw({ flags: 0 })), channel: null };
  assert.deepEqual(Object.keys(eventToInput(uploaded)), ['id', 'type', 'guildId', 'channelId', 'authorId', 'isBot', 'content', 'attachments', 'nonce']);
});

test('an intake event kept as JSON and replayed later is still refused as a voice message', t => {
  const client = library(t);
  const { state } = store(t);
  const event = JSON.parse(JSON.stringify(eventToInput({ ...new Message(client, raw()), channel: null })));
  const result = state.acceptDiscordMessage(event);
  assert.deepEqual([result.accepted, result.reason], [false, 'voice-message']);
  assert.equal(state.getMessage('102'), null);
  const [detail] = state.db.prepare("SELECT detail FROM receipts WHERE kind='intake-rejected'").all().map(row => JSON.parse(row.detail));
  assert.deepEqual(detail.voiceMessage, { durationSecs: 4.5, size: AUDIO.size, noTranscript: 'no-speech-engine' });
});

test('an intake event that carries voice facts but breaks the shape is taken in as before', t => {
  const { state } = store(t);
  const image = [{ url: AUDIO.url, filename: 'chart.png', contentType: 'image/png', size: 10 }];
  for (const [id, fields] of [['102', { content: 'listen' }], ['103', { attachments: image }],
    ['104', { attachments: [...voiceInput().attachments, ...voiceInput().attachments] }]]) {
    assert.equal(state.acceptDiscordMessage({ ...voiceInput(id), ...fields }).accepted, true, id);
  }
});

test('a voice message refusal counts as intake evidence, so the checkpoint and the hand-off fence pass it', t => {
  const { state } = store(t);
  assert.equal(state.hasIntakeEvidence('102'), false);
  assert.equal(state.acceptDiscordMessage(voiceInput()).reason, 'voice-message');
  assert.equal(state.hasIntakeEvidence('102'), true);
});

test('every intake caller is inventoried, so a new one is checked for the voice message facts', () => {
  const root = path.resolve(__dirname, '../src');
  const callers = {};
  for (const relative of fs.readdirSync(root, { recursive: true })) {
    if (!/\.(?:js|ts)$/.test(relative)) continue;
    const count = (fs.readFileSync(path.join(root, relative), 'utf8').match(/\bacceptDiscordMessage\s*(?:\?\.\s*)?\(/g) || []).length;
    if (count) callers[relative.split(path.sep).join('/')] = count;
  }
  assert.deepEqual(callers, {
    // Each takes its input from eventToInput, a stored copy of one, or a bot packet.
    'discord/surface-consumer.js': 4,
    // The town hall builds its own input and is not a session channel.
    'discord/operator-town-hall.js': 1,
    'state.js': 1,
    'state/message-intake.js': 1,
    'state/thread-enrollment/refused-messages.js': 1
  });
});

const attempts = state => state.db.prepare("SELECT COUNT(*) AS count FROM receipts WHERE kind='voice-message-reply-attempt'").get().count;

function replyOwner(t, state, respond = () => ({ id: 'reply' }), beforeRequest = () => {}) {
  const sends = [];
  const logs = [];
  const work = [];
  const owner = createVoiceMessageReply({
    state,
    send: async (message, notice) => {
      beforeRequest();
      if (!notice.canSendNotice()) throw Object.assign(new Error('paused'), { outcome: 'not_sent' });
      sends.push({ message, notice });
      return respond();
    },
    canSend: () => true,
    track: promise => work.push(promise),
    logger: line => logs.push(line)
  });
  return { owner, sends, logs, settle: () => Promise.all(work.splice(0)) };
}

test('a channel unbound between the record and the post gets no reply, and one rebound to a new session still does', async t => {
  for (const [name, change, expected] of [['unbound', ({ state }) => state.unbind('101'), 0],
    ['rebound', ({ state, dir }) => state.rebind({ guildId: '100', channelId: '101', provider: 'codex',
      nativeId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', workspace: dir }, { intakeCutoff: '102' }), 1]]) {
    await t.test(name, async t => {
      const fixture = store(t);
      assert.equal(fixture.state.acceptDiscordMessage(voiceInput()).reason, 'voice-message');
      change(fixture);
      const { owner, sends, settle } = replyOwner(t, fixture.state);
      owner.check();
      await settle();
      assert.equal(sends.length, expected);
      assert.equal(attempts(fixture.state), expected, 'an unbound channel saves no attempt');
    });
  }
});

test('a channel unbound after the attempt is saved and before the request posts nothing', async t => {
  const { state } = store(t);
  assert.equal(state.acceptDiscordMessage(voiceInput()).reason, 'voice-message');
  const { owner, sends, settle } = replyOwner(t, state, undefined, () => state.unbind('101'));
  owner.check();
  await settle();
  assert.deepEqual([attempts(state), sends.length], [1, 0]);
});

test('a check that cannot post asks the watch to run it again a minute later', t => {
  const { state } = store(t);
  assert.equal(state.acceptDiscordMessage(voiceInput()).reason, 'voice-message');
  const owner = createVoiceMessageReply({ state, send: async () => assert.fail('posted while paused'), canSend: () => false,
    track: () => assert.fail('started while paused') });
  const now = Date.now();
  assert.equal(owner.check(now), now + 60_000);
  assert.equal(attempts(state), 0);
});

test('an outcome that cannot be saved is logged and the reply is not posted again', async t => {
  const { state } = store(t);
  assert.equal(state.acceptDiscordMessage(voiceInput()).reason, 'voice-message');
  const { owner, sends, logs, settle } = replyOwner(t, state, () => {
    state.db.exec("CREATE TEMP TRIGGER refuse_outcome BEFORE INSERT ON receipts WHEN NEW.kind='voice-message-reply-outcome' " +
      "BEGIN SELECT RAISE(ABORT, 'outcome refused'); END");
    return { id: 'reply' };
  });
  owner.check();
  await settle();
  owner.check(Date.now() + 5 * 60_000);
  await settle();
  assert.equal(sends.length, 1);
  assert.match(logs.join('\n'), /^Voice message reply outcome for 102 was not saved: .*outcome refused/m);
});

test('the reply names the cause it knows and still asks for text when it does not', () => {
  assert.equal(voiceMessageReplyText('no-speech-engine'),
    'The Gateway could not turn this voice message into text because no speech engine is set up on this machine. Please send it as text.');
  assert.equal(voiceMessageReplyText('a cause from a later build'),
    'The Gateway could not turn this voice message into text. Please send it as text.');
});
