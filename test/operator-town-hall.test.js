'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState, READINESS } = require('../src/state');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { codexPrompt, claudeEvent } = require('../dist/native/prompts');

const GUILD = '1';
const ROOM = '100';
const OPERATOR = '123456789012345678';
const BOT = '888888888888888888';
const ATTACHMENT = { url: 'https://example.test/note.txt', filename: 'note.txt', contentType: 'text/plain', size: 23 };
const FIXTURE = Object.freeze({ timeout: 5000 });

function fixture(t, { configured = true } = {}) {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('live transport is disabled'));
  const dir = mkdtempSync(path.join(tmpdir(), 'discord-804-gateway-'));
  const secretFile = path.join(dir, 'secret');
  writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const db = path.join(dir, 'surface.sqlite');
  let state = new SurfaceState(db);
  const config = { operatorId: OPERATOR, guildId: GUILD, secretFile };
  state.setConfig(configured ? { ...config, townHallChannelId: ROOM } : config);
  const roomPosition = () => JSON.parse(state.db.prepare("SELECT value FROM meta WHERE key='operator-town-hall:position'").get()?.value || 'null');
  const messages = new Map();
  const posts = [];
  const reads = [];
  const dispatched = [];
  const clients = [];
  const logs = [];
  let gateway;
  let client;
  let suffix = 0n;
  let postBehavior = null;
  const idAt = time => (BigInt(discordIdAt(time)) + ++suffix).toString();
  const channel = id => ({ id, guildId: GUILD, type: 0, isThread: () => false,
    permissionsFor: () => ({ has: () => true }) });
  function message(overrides = {}) {
    return { id: idAt(Date.now()), channelId: ROOM, guildId: GUILD, author: { id: OPERATOR, bot: false },
      type: 0, content: 'plan', channel: channel(ROOM), ...overrides };
  }
  function history(event) {
    const list = messages.get(event.channelId) || [];
    list.push(event);
    messages.set(event.channelId, list);
    return event;
  }
  function binding(channelId, { state: readiness = READINESS.READY, conductor = true } = {}) {
    const created = state.bind({ channelId, guildId: GUILD, provider: 'codex',
      nativeId: `12345678-1234-4234-8234-${channelId.padStart(12, '0')}`, workspace: dir,
      ...(conductor ? { conductorId: `conductor-${channelId}`, repoKey: `owner/repo-${channelId}` } : {}) },
    { intakeCutoff: '0' });
    state.markIntakeBoundary(channelId, readiness);
    return created;
  }
  function open() {
    client = new EventEmitter();
    client.user = { id: BOT };
    client.channels = { fetch: async id => channel(id) };
    client.login = async () => {};
    client.destroy = async () => {};
    const fetch = async (url, request) => {
      const channelId = new URL(url).pathname.split('/').at(-2);
      const payload = JSON.parse(request.body);
      const posted = message({ channelId, author: { id: BOT, bot: true }, nonce: payload.nonce, content: payload.content });
      posts.push({ channelId, payload, posted });
      const complete = ({ echo = true } = {}) => {
        history(posted);
        if (echo) client.emit('messageCreate', posted);
        return { ok: true, status: 200, json: async () => ({ id: posted.id }) };
      };
      return postBehavior ? postBehavior({ channelId, payload, posted, complete }) : complete();
    };
    gateway = new DiscordGateway({ state, client, logger: line => logs.push(line), interactionFetch: fetch,
      providers: { codex: {
        async dispatch(message) { dispatched.push(message); return { status: 'not_submitted', beforeWrite: true }; }
      } },
      async fetchHistory(channel, options) {
        reads.push({ channelId: channel.id, options });
        return (messages.get(channel.id) || []).filter(event => (!options.before || BigInt(event.id) < BigInt(options.before)) &&
          (!options.after || BigInt(event.id) > BigInt(options.after)))
          .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, options.limit);
      }
    });
    gateway.registerApplicationCommand = async () => {};
    gateway.sendTransportReceipt = async () => {};
    gateway.recoverTransport = async () => ({ ready: true, state: READINESS.READY });
    clients.push(gateway);
    return gateway;
  }
  function plan(id) {
    return JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?').get(`operator-town-hall:original:${id}`)?.value || 'null');
  }
  async function idle() {
    while (gateway.inFlight.size) await Promise.all([...gateway.inFlight]);
  }
  async function ready() {
    open();
    await gateway.start(secretFile);
  }
  async function restart() {
    await gateway.stop();
    state.close();
    state = new SurfaceState(db);
    await ready();
  }
  t.after(async () => {
    try {
      for (const instance of clients) await instance.stop();
    } finally {
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { message, idAt, history, binding, ready, idle, plan, restart, roomPosition, posts, reads, dispatched, logs,
    setPostBehavior: behavior => { postBehavior = behavior; },
    get state() { return state; }, get gateway() { return gateway; }, get client() { return client; } };
}

test('live operator fan-out admits full content once under each posted copy ID', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  f.binding('202');
  f.binding('203', { state: READINESS.PENDING });
  f.binding('204', { conductor: false });
  await f.ready();
  const content = 'Operator instructions '.repeat(150);
  const original = f.message({ content, attachments: [ATTACHMENT] });
  f.client.emit('messageCreate', original);
  f.client.emit('messageCreate', original);
  await f.idle();
  const copies = f.posts.filter(post => post.channelId !== ROOM);
  assert.deepEqual(copies.map(copy => copy.channelId).sort(), ['201', '202']);
  assert.equal(f.state.getMessage(original.id), null);
  for (const copy of copies) {
    assert.equal(copy.payload.enforce_nonce, true);
    assert.equal(copy.payload.content.length, 2000);
    assert.ok(copy.payload.content.includes(`/channels/${GUILD}/${ROOM}/${original.id}`));
    const row = f.state.getMessage(copy.posted.id);
    assert.equal(row.channelId, copy.channelId);
    assert.equal(row.authorId, OPERATOR);
    assert.equal(row.content, content);
    assert.deepEqual(row.attachments, [ATTACHMENT]);
    assert.equal(row.agentMessage, undefined);
    assert.equal(row.operatorTownHall.messageId, original.id);
    assert.match(codexPrompt(row), /Reply in this conductor's channel/);
    assert.match(claudeEvent(row).content, /Reply in this conductor's channel/);
  }
  assert.deepEqual(f.dispatched.map(row => row.id).sort(), copies.map(copy => copy.posted.id).sort());
  assert.equal(f.state.listReceiptsOfKind('intake-rejected').length, 0);
  assert.deepEqual(f.plan(original.id).recipients.map(copy => [copy.channelId, copy.stage]).sort(),
    [['201', 'admitted'], ['202', 'admitted'], ['203', 'not ready']]);
});

test('only original messages by the configured operator enter the town hall journal', FIXTURE, async t => {
  const f = fixture(t);
  await f.ready();
  const invalid = [
    f.message({ author: { id: '999', bot: false } }),
    f.message({ author: { id: OPERATOR, bot: true } }),
    f.message({ guildId: '2' }),
    f.message({ webhookId: '300' }),
    f.message({ reference: { type: 1 } }),
    f.message({ channel: { isThread: () => true } }),
    f.message({ type: 7 })
  ];
  for (const event of invalid) f.client.emit('messageCreate', event);
  const edit = f.message({ editedTimestamp: Date.now() });
  f.client.emit('messageCreate', edit);
  const updated = f.message();
  f.client.emit('messageUpdate', updated, updated);
  await f.idle();
  for (const event of [...invalid, edit, updated]) assert.equal(f.plan(event.id), null);
  assert.deepEqual(f.posts, []);
  assert.equal(f.state.listReceiptsOfKind('intake-rejected').length, 0);
});

test('one outcome reply lists admissions, unavailable conductors, refused posts, and unknown outcomes', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  f.binding('202', { state: READINESS.PENDING });
  f.binding('203');
  f.binding('204');
  await f.ready();
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId === '203') return { ok: false, status: 403 };
    if (channelId === '204') throw new Error('connection failed after send');
    return complete();
  });
  const original = f.message();
  f.client.emit('messageCreate', original);
  f.client.emit('messageCreate', original);
  await f.idle();
  const replies = f.posts.filter(post => post.channelId === ROOM);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].payload.message_reference.message_id, original.id);
  assert.equal(replies[0].payload.message_reference.fail_if_not_exists, true);
  const summary = replies[0].payload.content;
  assert.match(summary, /Delivered to 1 of 4 conductors/);
  assert.match(summary, /Delivered: <#201>/);
  assert.match(summary, /<#202>: not ready/);
  assert.match(summary, /<#203>: channel refused the post/);
  assert.match(summary, /<#204>: outcome unknown/);
  f.client.emit('messageCreate', original);
  await f.idle();
  assert.equal(f.posts.filter(post => post.channelId === ROOM).length, 1);
  assert.equal(f.posts.filter(post => post.channelId === '204').length, 1);
});
