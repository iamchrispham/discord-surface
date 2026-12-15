'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType, Client, PermissionFlagsBits, Routes } = require('discord.js');
const { assertPublicThread } = require('../src/discord/thread-enrollment');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const SIBLING = '2001';
const GUILD = 'guild';
const BOT = 'bot';
const ROLE = '3000';
const NEW_ROLE = '3001';
const OTHER_GUILD = 'other-guild';
const OTHER_ROLE = '4000';
const MINUTE = 60_000;
const ALL = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.SendMessages;
const parentData = (overwrites = []) => ({
  id: PARENT, guild_id: GUILD, type: ChannelType.GuildText, permission_overwrites: overwrites
});
const threadData = (id = THREAD, locked = false) => ({
  id, type: ChannelType.PublicThread, guild_id: GUILD, parent_id: PARENT,
  thread_metadata: { locked, archived: false }
});
const roleData = (id, permissions) => ({ id, name: id, permissions: String(permissions) });
const bot = { id: BOT, username: 'surface', bot: true };
const deny = [{ id: BOT, type: 1, deny: String(PermissionFlagsBits.ViewChannel), allow: '0' }];
const routes = [Routes.channel(THREAD), Routes.channel(PARENT), Routes.guild(GUILD), Routes.guildMember(GUILD, BOT)];

function installSdk(f, { cachedAllowed, freshAllowed }) {
  const requests = [];
  const logs = [];
  const responses = new Map([
    [routes[0], threadData()],
    [routes[1], parentData()],
    [routes[2], { id: GUILD, owner_id: 'owner', roles: [roleData(GUILD, 0n), roleData(ROLE, freshAllowed ? ALL : 0n)] }],
    [routes[3], { user: bot, roles: [ROLE] }]
  ]);
  const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0, async makeRequest(url) {
    const route = new URL(url).pathname.replace(/^\/api\/v\d+/, '');
    requests.push(route);
    assert.ok(responses.has(route), `Unexpected Discord fixture route ${route}`);
    const reply = responses.get(route);
    const response = await (typeof reply === 'function' ? reply() : reply);
    return Response.json(response);
  } } });
  client.user = client.users._add(bot);
  const guild = client.guilds._add({
    id: GUILD, owner_id: 'owner', name: 'Bound guild',
    roles: [roleData(GUILD, 0n), {
      ...roleData(ROLE, cachedAllowed ? ALL : 0n), name: 'Surface bot', position: 3,
      managed: true, tags: { bot_id: BOT }
    }]
  });
  guild.members._add({ user: bot, roles: cachedAllowed ? [ROLE] : [], nick: 'Surface',
    joined_at: '2026-01-01T00:00:00.000Z', avatar_decoration_data: { asset: 'deco', sku_id: '9' } });
  client.channels._add({ ...parentData(cachedAllowed ? [] : deny), name: 'Bound parent', topic: 'Work' }, guild);
  client.channels._add(threadData(), guild);
  client.channels._add(threadData(SIBLING), guild);
  const otherGuild = client.guilds._add({
    id: OTHER_GUILD, owner_id: 'other-owner', roles: [roleData(OTHER_GUILD, 0n), roleData(OTHER_ROLE, 0n)]
  });
  otherGuild.members._add({ user: bot, roles: [OTHER_ROLE], nick: 'Other bot' });
  client.on('messageCreate', f.gateway.boundMessage);
  client.on('threadDelete', f.gateway.boundThreadDelete);
  f.gateway.client = client;
  f.gateway.logger = line => logs.push(line);
  return {
    client, guild, otherGuild, requests, logs, responses,
    channel: (id = THREAD) => client.channels.cache.get(id),
    packet(type, data, action) {
      client.emit('raw', { t: type, d: data });
      client.actions[action].handle(data);
    },
    post(id, thread = THREAD) {
      return client.actions.MessageCreate.handle({
        id, channel_id: thread, guild_id: GUILD, type: 0, content: 'fresh work',
        author: { id: 'operator', username: 'operator', bot: false },
        attachments: [], embeds: [], timestamp: new Date().toISOString()
      }).message;
    }
  };
}

async function begin(t, { refused = true, cachedAllowed = false, freshAllowed = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 });
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  if (refused) f.fail({ kind: 'history', id: THREAD, error: Object.assign(new Error('access denied'), { status: 403, code: 50001 }) });
  await f.gateway.start(f.secret);
  await settle(f);
  const sdk = installSdk(f, { cachedAllowed, freshAllowed });
  f.fail(null);
  return { f, sdk };
}

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

async function advance(t, f, ms) {
  t.mock.timers.tick(ms);
  await settle(f);
}

function snapshot(f, sdk, before, messageIds = ['101']) {
  return {
    requests: sdk.requests.slice(),
    history: f.calls.slice(before).filter(call => call.id === THREAD).map(({ kind, after }) => [kind, after ?? null]),
    enrollment: f.boundary(THREAD).state,
    rows: messageIds.map(id => f.state.getMessage(id)?.state ?? null),
    order: f.dispatched.map(({ id }) => id),
    logs: sdk.logs.slice()
  };
}

test('a refused return refreshes the SDK cache before the next three live messages', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  assert.throws(() => assertPublicThread(sdk.channel(), f.state.getBinding(PARENT), THREAD, sdk.client.user), /requires view/);
  await advance(t, f, MINUTE);
  assert.deepEqual(sdk.requests, routes);
  assert.equal(f.boundary(THREAD).state, 'ready');

  for (const id of ['101', '102', '103']) {
    const message = sdk.post(id);
    assert.equal(message.channel, sdk.channel());
    await settle(f);
  }
  const immediate = f.dispatched.map(({ id }) => id);
  if (!immediate.length) {
    await advance(t, f, MINUTE - 1);
    assert.deepEqual(f.dispatched, []);
    assert.deepEqual(sdk.requests, routes);
    await advance(t, f, 1);
    t.diagnostic(`next return after 60000 ms delivered ${f.dispatched.map(({ id }) => id).join(',')}`);
  }
  assert.deepEqual(immediate, ['101', '102', '103']);
  assert.deepEqual(sdk.requests, routes);
});

for (const [type, action, cached] of [
  ['THREAD_LIST_SYNC', 'ThreadListSync', false],
  ['THREAD_CREATE', 'ThreadCreate', false],
  ['THREAD_UPDATE', 'ChannelUpdate', true],
  ['THREAD_DELETE', 'ThreadDelete', false]
]) {
  test(`a ${type} during lookup keeps the return's REST thread`, { timeout: 10000 }, async t => {
    const { f, sdk } = await begin(t, { cachedAllowed: true });
    const entered = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    sdk.responses.set(routes[0], () => {
      entered.resolve();
      return lookup.promise;
    });
    const fresh = { ...threadData(), thread_metadata: { locked: false, archived: true } };
    const freshRole = sdk.responses.get(routes[2]).roles.find(role => role.id === ROLE);
    freshRole.permissions = String(ALL | PermissionFlagsBits.ManageMessages);
    if (!cached) sdk.client.channels._remove(THREAD);
    const before = f.calls.length;

    t.mock.timers.tick(MINUTE);
    await entered.promise;
    const data = type === 'THREAD_LIST_SYNC'
      ? { guild_id: GUILD, channel_ids: [PARENT], threads: [], members: [] }
      : threadData(THREAD, true);
    sdk.packet(type, data, action);
    lookup.resolve(fresh);
    await settle(f);
    sdk.post('101');
    await settle(f);

    const actual = snapshot(f, sdk, before);
    t.diagnostic(JSON.stringify(actual));
    assert.deepEqual(actual, {
      requests: ['/channels/2000', '/channels/1000', '/guilds/guild', '/guilds/guild/members/bot'],
      history: [['history', '100']], enrollment: 'ready', rows: ['reply_unknown'], order: ['101'], logs: []
    });
    assert.equal(sdk.channel().archived, true);
    assert.equal(sdk.channel().locked, false);
    assert.equal(sdk.guild.roles.cache.get(ROLE).permissions.bitfield, ALL);
    assert.equal(sdk.client.listenerCount('raw'), 0);
  });
}

for (const { name, options, returnAt, post, expected } of [
  {
    name: 'cached permission already agrees',
    options: { cachedAllowed: true }, returnAt: MINUTE, post: true,
    expected: { requests: routes, history: [['history', '100']], enrollment: 'ready', rows: ['reply_unknown'], order: ['101'], logs: [] }
  },
  {
    name: 'fresh read refuses',
    options: { cachedAllowed: true, freshAllowed: false }, returnAt: MINUTE, post: false,
    expected: { requests: routes, history: [], enrollment: 'unavailable', rows: [null], order: [], logs: [] }
  },
  {
    name: 'thread was never refused',
    options: { refused: false, cachedAllowed: true }, returnAt: 0, post: true,
    expected: { requests: [], history: [], enrollment: 'ready', rows: ['reply_unknown'], order: ['101'], logs: [] }
  }
]) {
  test(`keeps the base requests, rows, delivery and logs when ${name}`, { timeout: 10000 }, async t => {
    const { f, sdk } = await begin(t, options);
    const before = f.calls.length;
    if (returnAt) await advance(t, f, returnAt);
    if (post) {
      sdk.post('101');
      await settle(f);
    }
    const actual = snapshot(f, sdk, before);
    t.diagnostic(JSON.stringify(actual));
    assert.deepEqual(actual, expected);
    if (options.freshAllowed === false) canRead(f, sdk);
  });
}

function holdHistory(t, f) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const history = f.gateway.fetchHistory;
  t.mock.method(f.gateway, 'fetchHistory', async (channel, options) => {
    if (channel.id === THREAD) {
      entered.resolve();
      await release.promise;
    }
    return history(channel, options);
  });
  t.after(() => release.resolve());
  return { entered: entered.promise, release: release.resolve };
}

function canRead(f, sdk, channel = sdk.channel()) {
  assert.doesNotThrow(() => assertPublicThread(channel, f.state.getBinding(PARENT), channel.id, sdk.client.user));
}

function ownFields(value, ...excluded) {
  const fields = Object.getOwnPropertyDescriptors(value);
  for (const key of excluded) delete fields[key];
  return fields;
}

test('a refresh preserves cached metadata and adds a new role from the full read', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  const { guild } = sdk;
  const role = guild.roles.cache.get(ROLE);
  const everyone = guild.roles.everyone;
  const member = guild.members.me;
  const parent = sdk.channel(PARENT);
  const cachedRole = ownFields(role, 'permissions');
  const cachedEveryone = ownFields(everyone, 'permissions');
  const cachedMember = ownFields(member, '_roles');
  const cachedGuild = ownFields(guild, 'ownerId');
  const cachedParent = ownFields(parent, 'permissionOverwrites');
  const newRoleData = { ...roleData(NEW_ROLE, PermissionFlagsBits.ManageMessages),
    name: 'Extra role', position: 4, tags: { integration_id: '5000' } };
  const expectedNewRole = ownFields(guild.roles._add(newRoleData, false), 'permissions');
  const guildRead = sdk.responses.get(routes[2]);
  guildRead.roles.push(newRoleData);
  guildRead.owner_id = 'fresh-owner';
  sdk.responses.get(routes[3]).roles.push(NEW_ROLE);
  assert.equal(guild.roles.cache.has(NEW_ROLE), false);

  await advance(t, f, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(role.tags, { botId: BOT });
  assert.equal(guild.roles.botRoleFor(BOT), role);
  assert.deepEqual(member.avatarDecorationData, { asset: 'deco', skuId: '9' });
  assert.deepEqual(ownFields(role, 'permissions'), cachedRole);
  assert.deepEqual(ownFields(everyone, 'permissions'), cachedEveryone);
  assert.deepEqual(ownFields(member, '_roles'), cachedMember);
  assert.deepEqual(ownFields(guild, 'ownerId'), cachedGuild);
  assert.deepEqual(ownFields(parent, 'permissionOverwrites'), cachedParent);
  assert.equal(role.permissions.bitfield, ALL);
  assert.deepEqual(member._roles, [ROLE, NEW_ROLE]);
  assert.equal(guild.ownerId, 'fresh-owner');
  assert.equal(parent.permissionOverwrites.cache.size, 0);
  const newRole = guild.roles.cache.get(NEW_ROLE);
  assert.equal(newRole.permissions.bitfield, PermissionFlagsBits.ManageMessages);
  assert.deepEqual(ownFields(newRole, 'permissions'), expectedNewRole);
});

test('a refresh adds absent member and parent entries from the full reads', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  sdk.guild.members.cache.delete(BOT);
  sdk.client.channels._remove(PARENT);
  const parentRead = sdk.responses.get(routes[1]);
  Object.assign(parentRead, { name: 'Fresh parent', topic: 'Fresh topic' });
  const memberRead = sdk.responses.get(routes[3]);
  Object.assign(memberRead, { nick: 'Fresh bot', avatar_decoration_data: { asset: 'deco', sku_id: '9' } });

  await advance(t, f, MINUTE);

  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(sdk.guild.members.me._roles, [ROLE]);
  assert.equal(sdk.guild.members.me.nickname, 'Fresh bot');
  assert.deepEqual(sdk.guild.members.me.avatarDecorationData, { asset: 'deco', skuId: '9' });
  assert.equal(sdk.channel(PARENT).name, 'Fresh parent');
  assert.equal(sdk.channel(PARENT).topic, 'Fresh topic');
});

test("the refresh leaves another guild's roles and bot membership alone", { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  const { otherGuild } = sdk;
  const roleFields = () => [...otherGuild.roles.cache].map(([id, role]) => [id, ownFields(role)]);
  const roles = roleFields();
  const member = otherGuild.members.me;
  const cachedMember = ownFields(member);

  await advance(t, f, MINUTE);

  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.equal(sdk.guild.roles.cache.get(ROLE).permissions.bitfield, ALL);
  assert.deepEqual(sdk.guild.members.me._roles, [ROLE]);
  assert.deepEqual(roleFields(), roles);
  assert.equal(otherGuild.members.me, member);
  assert.deepEqual(ownFields(member), cachedMember);
});

test('a relevant permission event during history takes precedence over the REST allow', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t, { cachedAllowed: true });
  const history = holdHistory(t, f);
  t.mock.timers.tick(MINUTE);
  await history.entered;
  sdk.packet('CHANNEL_UPDATE', parentData(deny), 'ChannelUpdate');
  history.release();
  await settle(f);
  sdk.post('101');
  await settle(f);
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(sdk.requests, routes);
  assert.equal(sdk.client.listenerCount('raw'), 0);
});

test('an event after a published allow still causes the next live message to be held', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  await advance(t, f, MINUTE);
  canRead(f, sdk);
  sdk.packet('CHANNEL_UPDATE', parentData(deny), 'ChannelUpdate');
  sdk.post('101');
  await settle(f);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(f.dispatched, []);
  assert.deepEqual(sdk.requests, routes);
});

test('a newer forced parent lookup is not overwritten by the return', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t, { cachedAllowed: true });
  const history = holdHistory(t, f);
  t.mock.timers.tick(MINUTE);
  await history.entered;
  sdk.responses.set(routes[1], parentData(deny));
  sdk.client.rest.setToken('disposable-test-token');
  await sdk.client.channels.fetch(PARENT, { force: true });
  history.release();
  await settle(f);
  sdk.post('101');
  await settle(f);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(f.dispatched, []);
  assert.deepEqual(sdk.requests, [...routes, routes[1]]);
});

test('an expired return discards the REST allow, and a new Gateway can refresh its own cache', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  const history = holdHistory(t, f);
  t.mock.timers.tick(MINUTE);
  await history.entered;
  await advance(t, f, f.gateway.recoveryTimeoutMs);
  history.release();
  await settle(f);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(sdk.client.listenerCount('raw'), 0);
  assert.throws(() => canRead(f, sdk), { code: 'ERR_ASSERTION' });

  await f.reopen();
  await f.gateway.start(f.secret);
  const next = installSdk(f, { cachedAllowed: false, freshAllowed: true });
  await advance(t, f, 2 * MINUTE);
  assert.deepEqual(next.requests, routes);
  next.post('101');
  await settle(f);
  assert.deepEqual(f.dispatched.map(({ id }) => id), ['101']);
});

test('deleting a thread during history prevents publication and keeps the thread deleted', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  const history = holdHistory(t, f);
  t.mock.timers.tick(MINUTE);
  await history.entered;
  sdk.packet('THREAD_DELETE', threadData(), 'ThreadDelete');
  history.release();
  await settle(f);
  assert.equal(sdk.channel(), undefined);
  assert.equal(f.boundary(THREAD).active, false);
  assert.equal(sdk.client.listenerCount('raw'), 0);
  assert.throws(() => canRead(f, sdk, sdk.channel(SIBLING)), { code: 'ERR_ASSERTION' });
});

test('siblings and a held thread reference resolve the shared permission inputs after publication', { timeout: 10000 }, async t => {
  const { f, sdk } = await begin(t);
  const binding = f.state.getBinding(PARENT);
  f.state.enrollThread({ threadId: SIBLING, parentChannelId: PARENT, guildId: GUILD, adoptionCutoff: '100' }, binding);
  f.state.setThreadBaseline(SIBLING, '100', binding);
  f.state.markThreadBoundary(SIBLING, 'ready');

  const held = sdk.channel();
  const sibling = sdk.channel(SIBLING);
  const history = holdHistory(t, f);
  t.mock.timers.tick(MINUTE);
  await history.entered;
  sdk.client.channels._remove(THREAD);
  sdk.client.channels._add(threadData(), sdk.guild);
  assert.notEqual(sdk.channel(), held);
  history.release();
  await settle(f);
  canRead(f, sdk, held);
  assert.equal(sdk.channel(SIBLING), sibling);
  canRead(f, sdk, sibling);
  sdk.post('101', SIBLING);
  await settle(f);
  sdk.post('102');
  await settle(f);
  assert.deepEqual(f.dispatched.map(({ id, deliveryChannelId }) => [id, deliveryChannelId]), [['101', SIBLING], ['102', THREAD]]);
  assert.deepEqual(sdk.requests, routes);
});
