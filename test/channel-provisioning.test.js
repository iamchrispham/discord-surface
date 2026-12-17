'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ChannelType, GatewayIntentBits } = require('discord.js');
const discord = require('../src/discord');
const { BindingError, SurfaceState } = require('../src/state');
const { conductorMarker } = require('../src/discord/channel-provisioning');

const CATEGORY = 'codex-category';
const GUILD = 'test-guild';
const CHANNEL = '123456789012345678';
const OTHER_CHANNEL = '222222222222222222';
const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OTHER_NATIVE = '901e0408-891d-48cc-a995-e96111b37c98';
const MARKER = conductorMarker({ provider: 'codex', nativeId: NATIVE, conductorId: 'test-conductor', repoKey: 'repo:test' });
const OTHER_OWNER = { nativeId: OTHER_NATIVE, conductorId: 'other-conductor' };

function fixture(t, initialChannels = [], { confirmTopic = true, initialBinding = null, unbind = false, townHallChannelId, priorGuild, loseCreateReply = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-787-provision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  let seededBinding;
  try {
    state.setConfig({ operatorId: 'operator', guildId: GUILD, secretFile: path.join(dir, 'unused'), codexCategoryId: CATEGORY, townHallChannelId });
    if (priorGuild) state.setIntakeCutoff(CHANNEL, priorGuild, '0', 'prior guild');
    if (initialBinding) {
      seededBinding = state.bind({
        channelId: CHANNEL, guildId: GUILD, provider: 'codex', nativeId: NATIVE, workspace: dir,
        categoryId: CATEGORY, conductorId: 'test-conductor', repoKey: 'repo:test', ...initialBinding
      }, { intakeCutoff: '0' });
      if (unbind) {
        state.unbind(seededBinding.channelId);
        seededBinding = state.getBinding(seededBinding.channelId);
      }
    }
  } finally {
    state.close();
  }

  const creates = [];
  const topicWrites = [];
  const posts = [];
  const printed = [];
  const channels = new Map();
  function channel(fields) {
    return {
      id: CHANNEL,
      parentId: CATEGORY,
      type: ChannelType.GuildText,
      name: 'release-notes',
      topic: null,
      permissionsFor: () => ({ has: () => true }),
      messages: { fetch: async () => [] },
      async send(message) { posts.push(message); },
      async setTopic(topic) {
        topicWrites.push({ id: this.id, topic });
        const updated = { ...this, topic: confirmTopic ? topic : this.topic };
        channels.set(this.id, updated);
        return updated;
      },
      ...fields
    };
  }
  for (const fields of initialChannels) {
    const existing = channel(fields);
    channels.set(existing.id, existing);
  }
  const guild = { channels: {
    cache: channels,
    async fetch(id) { return id ? channels.get(id) : new Map(channels); },
    async create(options) {
      creates.push(options);
      const created = channel({ id: '987654321098765432', parentId: options.parent, name: options.name, topic: options.topic });
      channels.set(created.id, created);
      if (loseCreateReply) throw new Error('Discord create response lost');
      return created;
    }
  } };

  class FakeClient {
    user = { id: 'test-bot' };
    guilds = { fetch: async () => guild };
    async login() {}
    async destroy() {}
  }
  const commandPath = require.resolve('../src/cli/provision-commands');
  const bindingCommandPath = require.resolve('../src/cli/binding-commands');
  const useClient = t.mock.method(discord, 'requireInstalled', () => ({ Client: FakeClient, GatewayIntentBits }));
  const readToken = t.mock.method(discord, 'readSecret', () => 'fixture-token');
  let createProvisionCommands;
  let createBindingCommands;
  try {
    ({ createProvisionCommands } = require(commandPath));
    ({ createBindingCommands } = require(bindingCommandPath));
  } finally {
    delete require.cache[commandPath];
    delete require.cache[bindingCommandPath];
    readToken.mock.restore();
    useClient.mock.restore();
  }

  const dependencies = {
    required: (args, key) => args[key],
    openState: () => ({ state: new SurfaceState(db) }),
    print: result => printed.push(result)
  };
  const { provisionInternal } = createProvisionCommands(dependencies);
  const { bind } = createBindingCommands({ ...dependencies, requestGatewayRecovery() {} });
  const flagsFor = flags => ({
    provider: 'codex', 'native-id': NATIVE, 'conductor-id': 'test-conductor', 'repo-key': 'repo:test',
    workspace: dir, 'task-name': 'Release Notes', ...flags
  });
  const provision = flags => provisionInternal(flagsFor(flags));
  const rebind = channelId => bind(flagsFor({ 'channel-id': channelId, 'guild-id': GUILD, 'category-id': CATEGORY }), true);
  function readBinding(id = CHANNEL) {
    const store = new SurfaceState(db);
    try {
      return store.getBinding(id);
    } finally {
      store.close();
    }
  }
  function provisionRecords() {
    const store = new SurfaceState(db);
    try {
      return {
        intents: store.db.prepare('SELECT * FROM provision_intents').all(),
        receipts: store.db.prepare("SELECT * FROM receipts WHERE kind = 'provision-intent'").all()
      };
    } finally {
      store.close();
    }
  }
  function acceptMessage(channelId) {
    const store = new SurfaceState(db);
    try {
      return store.acceptDiscordMessage({ id: '987654321098765499', guildId: GUILD, channelId,
        authorId: 'operator', isBot: false, content: 'fixture message' });
    } finally {
      store.close();
    }
  }
  return { creates, topicWrites, posts, printed, channels, provision, rebind, seededBinding, readBinding, provisionRecords, acceptMessage };
}

test('provision refuses a same-category name and tells the operator how to bind it', async t => {
  const { creates, topicWrites, printed, provision } = fixture(t, [{}]);
  const remedy = new RegExp(`#release-notes.*--channel-id ${CHANNEL}`);
  await assert.rejects(provision(), remedy);
  await assert.rejects(provision(), remedy);
  assert.deepEqual(creates, []);
  assert.deepEqual(topicWrites, []);
  assert.deepEqual(printed, []);
});

test('provision still creates with the same name in another category or on a voice channel', async t => {
  const { creates, printed, posts, provision } = fixture(t, [
    { parentId: 'other-category' },
    { id: '222222222222222222', type: ChannelType.GuildVoice }
  ]);
  await provision();
  assert.equal(creates.length, 1);
  assert.equal(creates[0].parent, CATEGORY);
  assert.equal(creates[0].topic, MARKER);
  assert.equal(printed[0].created, true);
  assert.equal(printed[0].bound, true);
  assert.deepEqual(posts, []);
});

test('explicit retry marks and binds an empty-topic channel without posting', async t => {
  const { creates, topicWrites, posts, printed, provision } = fixture(t, [{ topic: '' }]);
  await assert.rejects(provision(), /already exists/);
  await provision({ 'channel-id': CHANNEL });
  await provision();
  assert.deepEqual(creates, []);
  assert.deepEqual(topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.equal(printed[0].created, false);
  assert.equal(printed[0].adopted, true);
  assert.equal(printed[0].marker, MARKER);
  assert.equal(printed[0].binding.channelId, CHANNEL);
  assert.equal(printed[1].binding.channelId, CHANNEL);
  assert.deepEqual(posts, []);
});

test('explicit selection refuses an occupied topic and an empty non-text channel', async t => {
  const occupied = 'Existing release instructions';
  const other = '222222222222222222';
  const { creates, topicWrites, printed, channels, provision } = fixture(t, [
    { topic: occupied }, { id: other, type: ChannelType.GuildForum }
  ]);
  await assert.rejects(provision({ 'channel-id': CHANNEL }), /clear its topic or pick another channel/i);
  await assert.rejects(provision({ 'channel-id': other }), /must be a guild text channel/);
  assert.equal(channels.get(CHANNEL).topic, occupied);
  assert.deepEqual(creates, []);
  assert.deepEqual(topicWrites, []);
  assert.deepEqual(printed, []);
});

test('explicit selection reuses a matching marker without rewriting it', async t => {
  const { creates, topicWrites, posts, printed, provision } = fixture(t, [{ topic: MARKER }]);
  await provision({ 'channel-id': CHANNEL });
  assert.deepEqual(creates, []);
  assert.deepEqual(topicWrites, []);
  assert.equal(printed[0].binding.channelId, CHANNEL);
  assert.equal(printed[0].created, false);
  assert.equal(printed[0].adopted, false);
  assert.deepEqual(posts, []);
});

test('provision keeps the binding inactive if the topic response does not confirm the marker', async t => {
  const { printed, channels, provision, provisionRecords, readBinding } = fixture(t, [{}], { confirmTopic: false });
  await assert.rejects(provision({ 'channel-id': CHANNEL }), /did not confirm the requested channel topic/);
  assert.equal(channels.get(CHANNEL).topic, null);
  assert.deepEqual(printed, []);
  assert.equal(readBinding(), null);
  assert.equal(provisionRecords().intents[0].state, 'pending');
});

test('explicit empty-topic adoption refuses another active owner before writing', async t => {
  const { creates, topicWrites, posts, channels, provision, seededBinding, readBinding } = fixture(t, [{}], {
    initialBinding: OTHER_OWNER
  });
  await assert.rejects(provision({ 'channel-id': CHANNEL }), {
    constructor: BindingError, message: /channel already has a local binding.*cannot be bound.*pick another channel/i
  });
  assert.deepEqual(topicWrites, []);
  assert.equal(channels.get(CHANNEL).topic, null);
  assert.deepEqual(creates, []);
  assert.deepEqual(posts, []);
  assert.deepEqual(readBinding(), seededBinding);
});

test('explicit empty-topic retry by the same binding restores the marker', async t => {
  const { creates, topicWrites, posts, printed, provision, seededBinding, readBinding } = fixture(t, [{}], {
    initialBinding: { generation: 3 }
  });
  await provision({ 'channel-id': CHANNEL });
  assert.deepEqual(topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.deepEqual(creates, []);
  assert.deepEqual(posts, []);
  assert.equal(printed[0].marker, MARKER);
  assert.equal(printed[0].adopted, true);
  assert.deepEqual(printed[0].binding, seededBinding);
  assert.deepEqual(readBinding(), seededBinding);
});

test('a retained inactive channel binding refuses adoption before a Discord write', async t => {
  const f = fixture(t, [{}], { initialBinding: OTHER_OWNER, unbind: true });
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), error => {
    assert.deepEqual(f.topicWrites, []);
    assert.match(error.message, /channel already has a local binding.*cannot be bound.*pick another channel/i);
    return true;
  });
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.readBinding(), f.seededBinding);
});

test('a retained native binding elsewhere refuses both adoption and create before Discord writes', async t => {
  const f = fixture(t, [{}], { initialBinding: { channelId: OTHER_CHANNEL, conductorId: 'other-conductor' }, unbind: true });
  for (const flags of [{ 'channel-id': CHANNEL }, { 'task-name': 'A new channel' }]) {
    await assert.rejects(f.provision(flags), error => {
      assert.deepEqual(f.topicWrites, []);
      assert.deepEqual(f.creates, []);
      assert.match(error.message, /native session.*earlier binding.*cannot be bound.*pick another native session/i);
      return true;
    });
  }
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.readBinding(OTHER_CHANNEL), f.seededBinding);
  assert.equal(f.readBinding(), null);
  await f.provision({ 'channel-id': CHANNEL, 'native-id': OTHER_NATIVE });
  assert.deepEqual(f.topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.equal(f.readBinding().nativeId, OTHER_NATIVE);
  assert.deepEqual(f.readBinding(OTHER_CHANNEL), f.seededBinding);
});

test('the town hall channel refuses adoption before a Discord write', async t => {
  const f = fixture(t, [{}], { townHallChannelId: CHANNEL });
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), error => {
    assert.deepEqual(f.topicWrites, []);
    assert.match(error.message, /town hall.*cannot be bound.*pick another channel/i);
    return true;
  });
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.posts, []);
  assert.equal(f.readBinding(), null);
});

test('a same-name channel with a retained binding directs the operator to a channel they can use', async t => {
  const f = fixture(t, [{ topic: 'Earlier session' }, { id: OTHER_CHANNEL, name: 'manual' }], {
    initialBinding: OTHER_OWNER, unbind: true
  });
  await assert.rejects(f.provision(), /#release-notes.*cannot be bound.*pick another channel/i);
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), /cannot be bound.*pick another channel/i);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.topicWrites, []);
  assert.deepEqual(f.posts, []);
  assert.equal(f.channels.get(CHANNEL).topic, 'Earlier session');
  await f.provision({ 'channel-id': OTHER_CHANNEL });
  assert.deepEqual(f.topicWrites, [{ id: OTHER_CHANNEL, topic: MARKER }]);
  assert.equal(f.readBinding(OTHER_CHANNEL).nativeId, NATIVE);
  assert.deepEqual(f.readBinding(), f.seededBinding);
});

test('a same-name refusal leaves no intent or receipt and a renamed retry creates and binds', async t => {
  const f = fixture(t, [{}]);
  await assert.rejects(f.provision(), /#release-notes.*--channel-id/);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.topicWrites, []);
  assert.deepEqual(f.provisionRecords(), { intents: [], receipts: [] });
  await f.provision({ 'task-name': 'Engineering Notes' });
  assert.deepEqual(f.creates.map(({ name }) => name), ['Engineering Notes']);
  assert.equal(f.printed[0].binding.nativeId, NATIVE);
  assert.equal(f.provisionRecords().intents[0].state, 'resolved');
  assert.deepEqual(f.posts, []);
});

test('clearing the topic of an eligible channel lets the same explicit selection bind', async t => {
  const f = fixture(t, [{ topic: 'Hand-written topic' }]);
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), /clear its topic or pick another channel/i);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.topicWrites, []);
  f.channels.get(CHANNEL).topic = '';
  await f.provision({ 'channel-id': CHANNEL });
  assert.deepEqual(f.topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.equal(f.readBinding().nativeId, NATIVE);
});

test('a history refusal leaves an empty-topic channel eligible for retry after access is restored', async t => {
  const f = fixture(t, [{ permissionsFor: () => ({ has: () => false }) }]);
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), /requires view and history permissions/);
  assert.deepEqual(f.topicWrites, []);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.provisionRecords(), { intents: [], receipts: [] });
  f.channels.get(CHANNEL).permissionsFor = () => ({ has: () => true });
  await f.provision({ 'channel-id': CHANNEL });
  assert.equal(f.readBinding().nativeId, NATIVE);
});

test('a refused topic write leaves the same adoption retryable after permission is restored', async t => {
  const f = fixture(t, [{}]);
  const channel = f.channels.get(CHANNEL);
  const setTopic = channel.setTopic;
  const denied = Object.assign(new Error('Missing Permissions'), { status: 403, code: 50013 });
  channel.setTopic = async () => { throw denied; };
  const flags = { 'channel-id': CHANNEL };
  await assert.rejects(f.provision(flags), error => error === denied);
  assert.equal(channel.topic, null);
  assert.equal(f.readBinding(), null);
  assert.deepEqual(f.printed, []);
  const afterRefusal = f.provisionRecords().intents;

  channel.setTopic = setTopic;
  await f.provision(flags);
  assert.deepEqual(afterRefusal, []);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.deepEqual(f.posts, []);
  assert.equal(f.provisionRecords().intents[0].state, 'resolved');
  assert.equal(f.acceptMessage(CHANNEL).accepted, true);
});

test('a same-name channel with an occupied topic gives an adoption prerequisite', async t => {
  const topic = 'Existing release instructions';
  const f = fixture(t, [{ topic }, { id: OTHER_CHANNEL }]);
  await assert.rejects(f.provision(), error => {
    assert.match(error.message, new RegExp(`#release-notes \\(${CHANNEL}\\)`));
    assert.doesNotMatch(error.message, new RegExp(`--channel-id ${CHANNEL}`));
    assert.match(error.message, /clear its topic or choose another name/i);
    assert.match(error.message, new RegExp(`--channel-id ${OTHER_CHANNEL}`));
    return true;
  });
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.topicWrites, []);
  assert.deepEqual(f.printed, []);
  assert.deepEqual(f.provisionRecords(), { intents: [], receipts: [] });
  assert.equal(f.channels.get(CHANNEL).topic, topic);

  f.channels.get(CHANNEL).topic = '';
  await f.provision({ 'channel-id': CHANNEL });
  assert.deepEqual(f.topicWrites, [{ id: CHANNEL, topic: MARKER }]);
  assert.deepEqual(f.posts, []);
  assert.equal(f.acceptMessage(CHANNEL).accepted, true);
});

test('a channel with an intake record from another guild refuses adoption before writing', async t => {
  const f = fixture(t, [{}], { priorGuild: 'prior-guild' });
  await assert.rejects(f.provision({ 'channel-id': CHANNEL }), error => {
    assert.deepEqual(f.topicWrites, []);
    assert.match(error.message, /intake channel belongs to another guild.*pick another channel/i);
    return true;
  });
  assert.deepEqual(f.creates, []);
  assert.equal(f.readBinding(), null);
});

test('a lost Discord create response preserves the intent and explicit recovery binds the created channel', async t => {
  const f = fixture(t, [], { loseCreateReply: true });
  await assert.rejects(f.provision(), /Discord create response lost/);
  assert.equal(f.provisionRecords().intents[0].state, 'pending');
  await assert.rejects(f.provision({ 'task-name': 'Try another name' }), /rerun with --channel-id 987654321098765432/i);
  const [channelId] = f.channels.keys();
  await f.provision({ 'channel-id': channelId });
  assert.equal(f.readBinding(channelId).nativeId, NATIVE);
  assert.equal(f.provisionRecords().intents[0].state, 'resolved');
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.topicWrites, []);
});

test('a pending create refuses an unrelated empty channel and directs recovery to the created channel', async t => {
  const f = fixture(t, [{ id: OTHER_CHANNEL, name: 'manual' }, { name: 'earlier' }], {
    loseCreateReply: true, initialBinding: OTHER_OWNER
  });
  await assert.rejects(f.provision(), /Discord create response lost/);
  const before = f.provisionRecords();
  assert.equal(before.intents[0].state, 'pending');

  for (const channelId of [OTHER_CHANNEL, CHANNEL]) {
    const refusal = await f.provision({ 'channel-id': channelId }).then(() => null, error => error);
    assert.deepEqual(f.topicWrites, []);
    assert.deepEqual(f.posts, []);
    assert.equal(f.creates.length, 1);
    assert.deepEqual(f.provisionRecords(), before);
    assert.equal(f.readBinding(OTHER_CHANNEL), null);
    assert.deepEqual(f.readBinding(), f.seededBinding);
    assert.deepEqual(f.printed, []);
    assert.match(refusal?.message, /unresolved.*rerun without --channel-id/i);
  }

  let recoveryId;
  await assert.rejects(f.provision(), error => {
    recoveryId = /Rerun with --channel-id (\d+)/.exec(error.message)?.[1];
    return Boolean(recoveryId);
  });
  assert.equal(f.channels.get(recoveryId)?.topic, MARKER);
  await f.provision({ 'channel-id': recoveryId });
  assert.equal(f.provisionRecords().intents[0].channel_id, recoveryId);
  assert.equal(f.provisionRecords().intents[0].state, 'resolved');
  assert.equal(f.acceptMessage(recoveryId).accepted, true);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.topicWrites, []);
});

for (const unbind of [false, true]) {
  test(`an earlier ${unbind ? 'inactive' : 'active'} binding refuses a different explicit channel`, async t => {
    const f = fixture(t, [{ topic: MARKER }, { id: OTHER_CHANNEL, name: 'manual' }], { initialBinding: {}, unbind });
    const refusal = await f.provision({ 'channel-id': OTHER_CHANNEL }).then(() => null, error => error);
    assert.deepEqual(f.topicWrites, []);
    assert.deepEqual(f.creates, []);
    assert.deepEqual(f.posts, []);
    assert.deepEqual(f.printed, []);
    assert.deepEqual(f.provisionRecords(), { intents: [], receipts: [] });
    assert.deepEqual(f.readBinding(), f.seededBinding);
    assert.equal(f.readBinding(OTHER_CHANNEL), null);
    assert.match(refusal?.message, /earlier binding/i);
    const recoveryId = /--channel-id (\d+)/.exec(refusal.message)?.[1];
    assert.equal(recoveryId, CHANNEL);

    if (unbind) {
      assert.match(refusal.message, /\brebind\b/i);
      f.channels.get(recoveryId).send = async () => ({ id: '123456789012345699', async delete() {} });
      await f.rebind(recoveryId);
    }
    await f.provision({ 'channel-id': recoveryId });
    assert.equal(f.printed.at(-1).channelId, recoveryId);
    assert.equal(f.readBinding(recoveryId).active, true);
    assert.equal(f.acceptMessage(recoveryId).accepted, true);
    assert.equal(f.readBinding(OTHER_CHANNEL), null);
    assert.deepEqual(f.topicWrites, []);
  });
}

test('provision points a changed conductor identity to the handoff command', async t => {
  const f = fixture(t, [{ topic: MARKER }], { initialBinding: {} });
  await assert.rejects(f.provision({ 'native-id': OTHER_NATIVE }), {
    message: 'existing conductor binding does not match requested identity; use explicit discord-surface handoff for a successor'
  });
  assert.deepEqual(f.readBinding(), f.seededBinding);
  assert.deepEqual([...f.creates, ...f.topicWrites, ...f.posts, ...f.printed], []);
});

for (const explicit of [false, true]) {
  test(`an inactive binding refuses ${explicit ? 'its own explicit ID' : 'bare provision'} with a working rebind step`, async t => {
    const f = fixture(t, [{ topic: MARKER }], { initialBinding: {}, unbind: true });
    const flags = explicit ? { 'channel-id': CHANNEL } : {};
    const refusal = await f.provision(flags).then(() => null, error => error);
    assert.deepEqual(f.printed, []);
    assert.deepEqual(f.creates, []);
    assert.deepEqual(f.topicWrites, []);
    assert.deepEqual(f.posts, []);
    assert.deepEqual(f.provisionRecords(), { intents: [], receipts: [] });
    assert.deepEqual(f.readBinding(), f.seededBinding);
    const recoveryId = /Run discord-surface rebind with --channel-id (\d+).*retry discord-surface provision/i.exec(refusal?.message)?.[1];
    assert.equal(recoveryId, CHANNEL);

    f.channels.get(recoveryId).send = async () => ({ id: '123456789012345699', async delete() {} });
    await f.rebind(recoveryId);
    await f.provision({ 'channel-id': recoveryId });
    assert.equal(f.printed.at(-1).binding.active, true);
    assert.equal(f.acceptMessage(recoveryId).accepted, true);
  });
}
