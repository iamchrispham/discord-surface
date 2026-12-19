'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState, READINESS } = require('../src/state');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { noticeWait } = require('../src/state/notice-retries');
const { activeGlobalWait, storeRateLimitWait } = require('../src/state/transport-receipts');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { staticConductorMarker } = require('../src/topic');
const { codexPrompt, claudeEvent } = require('../dist/native/prompts');

const GUILD = '1';
const ROOM = '100';
const OPERATOR = '123456789012345678';
const BOT = '888888888888888888';
const ATTACHMENT = { url: 'https://example.test/note.txt', filename: 'note.txt', contentType: 'text/plain', size: 23 };
const FIXTURE = Object.freeze({ timeout: 5000 });

function fixture(t, { configured = true, realRecovery = false, ...recoveryOptions } = {}) {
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
  const nativeReplies = [];
  const reads = [];
  const dispatched = [];
  const clients = [];
  const logs = [];
  let gateway;
  let client;
  let suffix = 0n;
  let postBehavior = null;
  let historyGate = null;
  const idAt = time => (BigInt(discordIdAt(time)) + ++suffix).toString();
  const channel = id => ({ id, guildId: GUILD, type: 0, isThread: () => false,
    topic: id === ROOM ? '' : staticConductorMarker({ provider: 'codex', conductorId: `conductor-${id}`, repoKey: `owner/repo-${id}` }),
    permissionsFor: () => ({ has: () => true }),
    async send(payload) {
      nativeReplies.push({ channelId: id, payload });
      return { id: idAt(Date.now()) };
    } });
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
    if (realRecovery) state.setIntakeBaseline(channelId, '0', 'covered fixture history');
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
      return postBehavior ? postBehavior({ channelId, payload, posted, complete, signal: request.signal }) : complete();
    };
    gateway = new DiscordGateway({ state, client, logger: line => logs.push(line), interactionFetch: fetch,
      recoveryOptions: { ...recoveryOptions, ordinaryNativePreflight: async () => true },
      providers: { codex: {
        async dispatch(message) { dispatched.push(message); return { status: 'submitted' }; },
        async observe(message) {
          const { id: messageId, provider, nativeId, generation } = message;
          recordNativeAcknowledgment(state, { provider, messageId, nativeId, generation });
          return { text: 'fixture reply' };
        }
      } },
      async fetchHistory(channel, options) {
        const barrier = historyGate?.(channel, options);
        if (barrier) await barrier;
        reads.push({ channelId: channel.id, options });
        return (messages.get(channel.id) || []).filter(event => (!options.before || BigInt(event.id) < BigInt(options.before)) &&
          (!options.after || BigInt(event.id) > BigInt(options.after)))
          .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, options.limit);
      }
    });
    gateway.registerApplicationCommand = async () => {};
    gateway.sendTransportReceipt = async () => {};
    gateway.prepareReply = () => {};
    if (!realRecovery) {
      gateway.reconcilePending = async () => [];
      gateway.recoverTransport = async () => {
        for (const binding of state.listBindings()) {
          if (binding.readiness === READINESS.RECOVERING) state.markIntakeBoundary(binding.channelId, READINESS.READY);
        }
        gateway.ready = true;
        return { ready: true, state: READINESS.READY };
      };
    }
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
  return { message, idAt, history, binding, ready, idle, plan, restart, roomPosition, posts, reads, dispatched, nativeReplies, logs,
    setHistoryGate: gate => { historyGate = gate; },
    setPostBehavior: behavior => { postBehavior = behavior; },
    get state() { return state; }, get gateway() { return gateway; }, get client() { return client; } };
}

test('later live messages are durable while a copy is planned or its echo and answer are pending', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  f.binding('202');
  f.binding('203', { conductor: false });
  await f.ready();
  const firstStarted = Promise.withResolvers();
  const firstResponse = Promise.withResolvers();
  const answerStarted = Promise.withResolvers();
  const answerResponse = Promise.withResolvers();
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId === '201') {
      firstStarted.resolve(complete);
      return firstResponse.promise;
    }
    if (channelId === ROOM) {
      answerStarted.resolve(complete);
      return answerResponse.promise;
    }
    return complete();
  });
  const original = f.message({ content: 'earlier Town Hall message' });
  f.client.emit('messageCreate', original);
  const finishCopy = await firstStarted.promise;
  const later = ['201', '202', '202', '203'].map(channelId => f.message({ channelId }));
  for (const message of later) f.client.emit('messageCreate', message);
  let beforeCopy;
  try {
    await new Promise(resolve => setImmediate(resolve));
    for (const message of later) assert.ok(f.state.getMessage(message.id), `durable ${message.id}`);
    beforeCopy = f.dispatched.map(row => row.id);
  } finally {
    firstResponse.resolve(finishCopy());
  }
  const finishAnswer = await answerStarted.promise;
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(beforeCopy, [later[3].id]);
    for (const channelId of ['201', '202']) {
      const copy = f.posts.find(post => post.channelId === channelId).posted;
      assert.deepEqual(f.dispatched.filter(row => row.channelId === channelId).map(row => row.id),
        [copy.id, ...later.filter(message => message.channelId === channelId).map(message => message.id)]);
    }
  } finally {
    answerResponse.resolve(finishAnswer());
  }
  await f.idle();
});

test('reconnect history keeps a direct message behind an earlier copy without a row', FIXTURE, async t => {
  const f = fixture(t, { realRecovery: true });
  f.binding('201');
  await f.ready();
  await f.idle();
  assert.equal(f.state.getBinding('201').readiness, READINESS.READY);
  const copyAccepted = Promise.withResolvers();
  f.setPostBehavior(({ channelId, posted, complete, signal }) => {
    if (channelId === ROOM) return complete();
    complete({ echo: false });
    copyAccepted.resolve(posted);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const original = f.history(f.message());
  f.client.emit('messageCreate', original);
  const copy = await copyAccepted.promise;
  f.client.emit('shardReconnecting', 0);
  await f.idle();
  assert.equal(f.plan(original.id).recipients[0].stage, 'sending');
  const later = f.history(f.message({ channelId: '201' }));
  f.setPostBehavior(null);
  const roomHistory = Promise.withResolvers();
  const roomRead = Promise.withResolvers();
  f.setHistoryGate(channel => {
    if (channel.id !== ROOM) return;
    roomRead.resolve();
    return roomHistory.promise;
  });
  let beforeCopy;
  try {
    f.client.emit('shardResume', 0);
    await roomRead.promise;
    beforeCopy = f.dispatched.map(row => row.id);
  } finally {
    roomHistory.resolve();
  }
  await f.gateway.reconnectPromise;
  await f.idle();
  assert.ok(f.state.getMessage(later.id));
  assert.deepEqual(beforeCopy, []);
  assert.deepEqual(f.dispatched.map(row => row.id), [copy.id, later.id]);
});

for (const reconnect of [false, true]) {
  test(`${reconnect ? 'reconnect' : 'startup'} reserves unseen Town Hall history before conductor catch-up`, FIXTURE, async t => {
    const f = fixture(t, { realRecovery: true });
    f.binding('201');
    if (reconnect) {
      await f.ready();
      await f.idle();
      f.reads.length = 0;
      f.client.emit('shardReconnecting', 0);
    }
    const older = f.history(f.message({ content: 'older Town Hall' }));
    const later = f.history(f.message({ channelId: '201', content: 'later direct' }));
    if (reconnect) {
      f.client.emit('shardResume', 0);
      await f.gateway.reconnectPromise;
    } else {
      await f.ready();
      await f.gateway.reconcilePending();
    }
    await f.idle();
    assert.deepEqual({ firstRead: f.reads[0].channelId, delivered: f.dispatched.map(row => row.operatorTownHall?.messageId || row.id) },
      { firstRead: ROOM, delivered: [older.id, later.id] });
  });
}

test('a one-message budget never publishes the newest page of Town Hall history early', FIXTURE, async t => {
  const f = fixture(t, { maxMessages: 1 });
  f.binding('201');
  const older = f.history(f.message({ content: 'older Town Hall' }));
  const newer = f.history(f.message({ content: 'newer Town Hall' }));
  const postsBeforeFloor = [];
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId === '201' && f.roomPosition().after !== newer.id) postsBeforeFloor.push(channelId);
    return complete();
  });
  await f.ready();
  await f.idle();
  assert.deepEqual({ postsBeforeFloor, delivered: f.dispatched.map(row => row.operatorTownHall.messageId) },
    { postsBeforeFloor: [], delivered: [older.id, newer.id] });
  assert.deepEqual(f.reads.filter(read => read.channelId === ROOM).map(read => read.options.before), [undefined, newer.id, older.id]);
});

test('a timed-out Town Hall scan releases conductor catch-up and leaves partial history unposted', FIXTURE, async t => {
  const f = fixture(t, { realRecovery: true, pageLimit: 1, timeoutMs: 100 });
  f.binding('201');
  await f.ready();
  await f.idle();
  f.client.emit('shardReconnecting', 0);
  f.history(f.message({ content: 'unseen older Town Hall' }));
  const newer = f.history(f.message({ content: 'seen newer Town Hall' }));
  const later = f.history(f.message({ channelId: '201', content: 'later direct' }));
  const blocked = Promise.withResolvers();
  f.setHistoryGate((channel, options) => channel.id === ROOM && options.before ? blocked.promise : undefined);
  try {
    f.client.emit('shardResume', 0);
    await f.gateway.reconnectPromise;
    await f.idle();
    assert.deepEqual({ dispatched: f.dispatched.map(row => row.id), posted: f.posts.map(post => post.channelId),
      checkpoint: f.roomPosition().scan?.before }, { dispatched: [later.id], posted: [], checkpoint: newer.id });
  } finally {
    blocked.resolve();
  }
});

test('a saved copy row releases the channel even if its journal still says posted', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  const original = f.history(f.message());
  f.client.emit('messageCreate', original);
  await f.idle();
  const plan = f.plan(original.id);
  const copyId = plan.recipients[0].messageId;
  assert.ok(f.state.getMessage(copyId));
  plan.recipients[0].stage = 'posted';
  f.state.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(plan), `operator-town-hall:original:${original.id}`);

  const later = f.message({ channelId: '201' });
  f.client.emit('messageCreate', original);
  assert.equal(f.gateway.operatorTownHall.holdsDispatch({ id: later.id, channelId: later.channelId,
    generation: f.state.getBinding('201').generation }), false);
  f.client.emit('messageCreate', later);
  await f.idle();
  assert.deepEqual(f.dispatched.map(row => row.id), [copyId, later.id]);
});

test('a channel hold expires after one hour and wakes the owner queue once', FIXTURE, async t => {
  const f = fixture(t);
  const { channelId, generation } = f.binding('201');
  await f.ready();
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  f.setPostBehavior(({ channelId: destination, complete }) => {
    if (destination === ROOM) return complete();
    started.resolve();
    return response.promise;
  });
  const createdAt = Date.now();
  const original = f.message({ id: f.idAt(createdAt) });
  f.client.emit('messageCreate', original);
  try {
    await started.promise;
    const later = { id: f.idAt(createdAt), channelId, generation };
    const recheck = t.mock.method(f.gateway.consumer, 'recheckOwnerHolds');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: createdAt + 60 * 60 * 1000 - 1 });
    assert.equal(f.gateway.operatorTownHall.holdsDispatch(later), true);
    assert.equal(recheck.mock.callCount(), 0);

    t.mock.timers.tick(1);
    assert.equal(f.plan(original.id).recipients[0].stage, 'sending');
    assert.equal(f.gateway.operatorTownHall.holdsDispatch(later), false, 'hold at the one-hour deadline');
    assert.equal(recheck.mock.callCount(), 1);
    t.mock.timers.tick(60 * 60 * 1000);
    assert.equal(recheck.mock.callCount(), 1);
  } finally {
    t.mock.timers.reset();
    response.resolve({ ok: false, status: 403 });
  }
  await f.idle();
});

test('a channel hold does not apply to another binding generation', FIXTURE, async t => {
  const f = fixture(t);
  const { channelId, generation } = f.binding('201');
  await f.ready();
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  f.setPostBehavior(({ channelId: destination, complete }) => {
    if (destination === ROOM) return complete();
    started.resolve();
    return response.promise;
  });
  const original = f.message();
  f.client.emit('messageCreate', original);
  try {
    await started.promise;
    const later = { id: f.idAt(Date.now()), channelId, generation };
    assert.equal(f.gateway.operatorTownHall.holdsDispatch(later), true);
    assert.equal(f.gateway.operatorTownHall.holdsDispatch({ ...later, generation: generation + 1 }), false,
      'hold for a different generation of the same channel');
  } finally {
    response.resolve({ ok: false, status: 403 });
  }
  await f.idle();
});

test('a hung copy releases later live messages in order when the attempt ends', FIXTURE, async t => {
  const f = fixture(t, { timeoutMs: 80 });
  f.binding('201');
  await f.ready();
  const started = Promise.withResolvers();
  f.setPostBehavior(({ channelId, complete, signal }) => {
    if (channelId === ROOM) return complete();
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const original = f.message();
  f.client.emit('messageCreate', original);
  await started.promise;
  const later = [f.message({ channelId: '201' }), f.message({ channelId: '201' })];
  for (const message of later) f.client.emit('messageCreate', message);
  await new Promise(resolve => setImmediate(resolve));
  const beforeEnd = f.dispatched.map(row => row.id);
  assert.ok(later.every(message => f.state.getMessage(message.id)));
  await f.idle();
  assert.equal(f.plan(original.id).recipients[0].stage, 'outcome unknown');
  assert.deepEqual(beforeEnd, []);
  assert.deepEqual(f.dispatched.map(row => row.id), later.map(message => message.id));
});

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
  assert.deepEqual(f.nativeReplies.map(reply => reply.channelId).sort(), ['201', '202']);
  assert.equal(f.state.listReceiptsOfKind('intake-rejected').length, 0);
  assert.deepEqual(f.plan(original.id).recipients.map(copy => [copy.channelId, copy.stage]).sort(),
    [['201', 'admitted'], ['202', 'admitted'], ['203', 'not ready']]);
});

for (const echo of ['before REST', 'after REST', 'absent']) {
  test(`a copy is admitted once in channel order with an echo ${echo}`, FIXTURE, async t => {
    const f = fixture(t);
    f.binding('201');
    await f.ready();
    let direct;
    f.setPostBehavior(({ channelId, complete }) => {
      if (channelId !== '201') return complete();
      const response = complete({ echo: echo === 'before REST' });
      if (echo === 'before REST') {
        direct = f.message({ channelId, content: 'later direct message' });
        f.client.emit('messageCreate', direct);
        return new Promise(resolve => setImmediate(() => resolve(response)));
      }
      return response;
    });
    f.client.emit('messageCreate', f.message({ content: 'town hall copy' }));
    await f.idle();
    const copy = f.posts.find(post => post.channelId === '201').posted;
    if (echo === 'after REST') f.client.emit('messageCreate', copy);
    await f.idle();
    assert.deepEqual(f.dispatched.map(row => row.id), direct ? [copy.id, direct.id] : [copy.id]);
    assert.ok(f.state.getMessage(copy.id).operatorTownHall);
  });
}

test('foreign and system messages stay silent in the town hall', FIXTURE, async t => {
  const f = fixture(t);
  await f.ready();
  const invalid = [
    f.message({ author: { id: '999', bot: false } }),
    f.message({ author: { id: OPERATOR, bot: true } }),
    f.message({ guildId: '2' }),
    f.message({ webhookId: '300' }),
    f.message({ channel: { isThread: () => true } }),
    f.message({ type: 7 })
  ];
  for (const event of invalid) f.client.emit('messageCreate', event);
  const updated = f.message();
  f.client.emit('messageUpdate', updated, updated);
  await f.idle();
  for (const event of [...invalid, updated]) assert.equal(f.plan(event.id), null);
  assert.deepEqual(f.posts, []);
  assert.equal(f.state.listReceiptsOfKind('intake-rejected').length, 0);
});

test('authorized messages that cannot be copied get one reason under each original', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  const failures = [
    [f.message({ reference: { type: 1 }, messageSnapshots: [{}] }), /forwarded/i],
    [f.message({ editedTimestamp: Date.now() }), /edited/i],
    [f.message({ attachments: [{ ...ATTACHMENT, url: '' }] }), /attachment/i],
    [f.message({ content: 'a'.repeat(10001) }), /too long/i]
  ];
  for (const [message] of failures) {
    f.history(message);
    f.client.emit('messageCreate', message);
    f.client.emit('messageCreate', message);
  }
  const edited = f.message({ editedTimestamp: Date.now() });
  failures.push([edited, /edited/i]);
  f.history(edited);
  f.client.emit('messageUpdate', null, edited);
  await f.idle();
  for (const [message, reason] of failures) {
    const replies = f.posts.filter(post => post.payload.message_reference?.message_id === message.id);
    assert.equal(replies.length, 1, `expected a reply for ${reason}`);
    assert.match(replies[0].payload.content, reason);
    assert.equal(replies[0].channelId, ROOM);
  }
  assert.deepEqual(f.dispatched, []);
  await f.restart();
  await f.idle();
  assert.equal(f.posts.length, failures.length);
});

test('restart reconciles a refused original’s accepted answer without sending it twice', FIXTURE, async t => {
  const f = fixture(t);
  await f.ready();
  let requestStarted;
  const started = new Promise(resolve => { requestStarted = resolve; });
  f.setPostBehavior(({ complete, signal }) => {
    complete({ echo: false });
    requestStarted();
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const forwarded = f.history(f.message({ reference: { type: 1 } }));
  f.client.emit('messageCreate', forwarded);
  assert.equal(await Promise.race([started.then(() => true), f.idle().then(() => false)]), true);
  await f.gateway.stop();
  f.setPostBehavior(null);
  await f.restart();
  await f.idle();
  assert.equal(f.posts.length, 1);
  assert.equal(f.plan(forwarded.id).reply.stage, 'sent');
});

test('reconnect indexes a late answer seen only in Town Hall history', FIXTURE, async t => {
  const f = fixture(t);
  await f.ready();
  f.setPostBehavior(() => { throw new Error('answer response lost'); });
  const original = f.history(f.message());
  f.client.emit('messageCreate', original);
  await f.idle();
  const answer = f.posts[0].posted;
  const observed = () => Boolean(f.state.db.prepare('SELECT 1 FROM meta WHERE key=?')
    .get(`operator-town-hall:post:${answer.id}`));
  assert.equal(f.plan(original.id).reply.stage, 'outcome unknown');
  f.client.emit('messageCreate', { ...answer, author: { id: '999', bot: true } });
  assert.equal(observed(), false);

  f.client.emit('shardReconnecting', 0);
  f.history(answer);
  f.client.emit('shardResume', 0);
  await f.gateway.reconnectPromise;
  await f.idle();
  assert.deepEqual({ observed: observed(), stage: f.plan(original.id).reply.stage, posts: f.posts.length },
    { observed: true, stage: 'outcome unknown', posts: 1 });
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

for (const mode of ['live', 'reconnect history', 'replacement binding']) {
  test(`an unknown copy's late echo respects its original custody (${mode})`, FIXTURE, async t => {
    const f = fixture(t, { realRecovery: mode === 'reconnect history' });
    const binding = f.binding('201');
    await f.ready();
    await f.idle();
    f.setPostBehavior(({ channelId, complete }) => {
      if (channelId === ROOM) return complete();
      throw new Error('response lost after the copy was posted');
    });
    const original = f.history(f.message({ content: 'original text', attachments: [ATTACHMENT] }));
    f.client.emit('messageCreate', original);
    await f.idle();
    const [copy, answer] = f.posts;
    assert.equal(f.plan(original.id).recipients[0].stage, 'outcome unknown');
    assert.match(answer.payload.content, /outcome unknown/);
    assert.equal(f.state.getMessage(copy.posted.id), null);
    if (mode === 'replacement binding') {
      f.state.rebind({ ...binding, nativeId: '12345678-1234-4234-8234-999999999999' });
      f.state.markIntakeBoundary('201', READINESS.READY);
    }
    if (mode === 'reconnect history') {
      f.client.emit('shardReconnecting', 0);
      f.history(copy.posted);
      f.client.emit('shardResume', 0);
      await f.gateway.reconnectPromise;
    } else {
      f.client.emit('messageCreate', copy.posted);
      f.client.emit('messageCreate', copy.posted);
    }
    await f.idle();
    assert.deepEqual(f.posts, [copy, answer]);
    const row = f.state.getMessage(copy.posted.id);
    if (mode === 'replacement binding') {
      assert.equal(row, null);
      assert.deepEqual(f.dispatched, []);
      assert.equal(f.plan(original.id).recipients[0].stage, 'outcome unknown');
    } else {
      assert.equal(row?.operatorTownHall?.messageId, original.id);
      assert.deepEqual(row.attachments, [ATTACHMENT]);
      assert.deepEqual(f.dispatched.map(message => message.id), [copy.posted.id]);
      assert.equal(f.plan(original.id).recipients[0].stage, 'admitted');
    }
  });
}

test('a 429 on a copy and its answer waits and retries each with the same nonce', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  const attempts = new Map();
  const retryMs = 25;
  f.setPostBehavior(({ channelId, complete }) => {
    const previous = attempts.get(channelId);
    if (!previous) {
      attempts.set(channelId, [Date.now()]);
      return { ok: false, status: 429, json: async () => ({ retry_after: retryMs / 1000 }) };
    }
    previous.push(Date.now());
    return complete();
  });
  const original = f.message();
  f.client.emit('messageCreate', original);
  await f.idle();
  assert.deepEqual(f.posts.map(post => post.channelId), ['201', '201', ROOM, ROOM]);
  for (const channelId of ['201', ROOM]) {
    const [first, second] = f.posts.filter(post => post.channelId === channelId);
    assert.equal(first.payload.nonce, second.payload.nonce);
    const [limitedAt, retriedAt] = attempts.get(channelId);
    assert.ok(retriedAt >= limitedAt + retryMs);
  }
  assert.deepEqual(f.dispatched.map(row => row.id), [f.posts[1].posted.id]);
  assert.equal(f.plan(original.id).reply.messageId, f.posts[3].posted.id);
  assert.match(f.posts[3].payload.content, /Delivered to 1 of 1/);
});

test('a saved 429 retry survives stop and restart', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  let sawRateLimit;
  const rateLimited = new Promise(resolve => { sawRateLimit = resolve; });
  let retriedAt;
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId !== '201') return complete();
    if (f.posts.length === 1) {
      return { ok: false, status: 429, json: async () => {
        setImmediate(sawRateLimit);
        return { retry_after: 0.25 };
      } };
    }
    retriedAt = Date.now();
    return complete();
  });
  const original = f.message();
  f.client.emit('messageCreate', original);
  await rateLimited;
  const held = f.plan(original.id).recipients[0];
  assert.equal(held.stage, 'planned');
  const retryAt = noticeWait(f.state, '201');
  assert.ok(retryAt > Date.now());
  await f.gateway.stop();
  assert.equal(f.posts.length, 1);
  await f.restart();
  await f.idle();
  assert.ok(retriedAt >= retryAt);
  assert.equal(f.posts[1].payload.nonce, held.nonce);
  assert.equal(f.plan(original.id).recipients[0].stage, 'admitted');
  assert.equal(f.plan(original.id).reply.stage, 'sent');
});

for (const restart of [false, true]) {
  test(`one global 429 holds eight copies and replies ${restart ? 'across restart' : 'on the live Gateway'}`, FIXTURE, async t => {
    const f = fixture(t);
    for (let channel = 201; channel <= 208; channel++) f.binding(String(channel));
    await f.ready();
    const limited = Promise.withResolvers();
    const calls = [];
    f.setPostBehavior(({ channelId, payload, complete }) => {
      calls.push({ channelId, nonce: payload.nonce, at: Date.now() });
      if (calls.length !== 1) return complete();
      return { ok: false, status: 429, json: async () => {
        setImmediate(limited.resolve);
        return { retry_after: 0.25, global: true };
      } };
    });
    const original = f.history(f.message());
    const refused = f.history(f.message({ reference: { type: 1 } }));
    f.client.emit('messageCreate', original);
    f.client.emit('messageCreate', refused);
    await limited.promise;
    const earliest = calls[0].at + 250;
    const beforeRestart = calls.length;
    const saved = noticeWait(f.state, ROOM);
    if (restart) {
      assert.ok(Date.now() < earliest, 'restart begins during the reported 250 ms wait');
      await f.restart();
    }
    await f.idle();
    assert.equal(beforeRestart, 1, JSON.stringify(calls));
    assert.ok(saved >= earliest, `expected shared wait >= ${earliest}, received ${saved}`);
    assert.equal(calls.length, 11);
    assert.ok(calls.slice(1).every(call => call.at >= saved), JSON.stringify({ saved, calls }));
    assert.equal(calls.filter(call => call.nonce === calls[0].nonce).length, 2);
    assert.equal(f.dispatched.length, 8);
    for (const id of [original.id, refused.id]) {
      assert.equal(f.posts.filter(post => post.payload.message_reference?.message_id === id).length, 1);
    }
  });
}

test('a channel 429 leaves other copy destinations eligible during its wait', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  f.binding('202');
  await f.ready();
  const calls = [];
  f.setPostBehavior(({ channelId, complete }) => {
    calls.push({ channelId, at: Date.now() });
    if (calls.length === 1) return { ok: false, status: 429, json: async () => ({ retry_after: 0.25 }) };
    return complete();
  });
  f.client.emit('messageCreate', f.message());
  await f.idle();
  assert.deepEqual(calls.map(call => call.channelId), ['201', '202', '201', ROOM]);
  const saved = noticeWait(f.state, '201');
  assert.ok(calls[1].at < saved && calls[2].at >= saved, JSON.stringify({ saved, calls }));
  assert.equal(noticeWait(f.state, '202'), 0);
});

test('a first expiry answer waits for a shared limit and gets one attempt', FIXTURE, async t => {
  const f = fixture(t);
  const now = Date.now();
  const dueAt = now + 150;
  const active = { ...f.roomPosition(), startedAt: now - 2 * 60 * 60 * 1000 };
  f.state.db.prepare("UPDATE meta SET value=? WHERE key='operator-town-hall:position'").run(JSON.stringify(active));
  const originals = [f.history(f.message({ id: f.idAt(now - 70 * 60 * 1000) })),
    f.history(f.message({ id: f.idAt(now - 65 * 60 * 1000) }))];
  storeRateLimitWait(f.state, { global: true }, { retryAfterMs: dueAt - now, at: now });
  const calls = [];
  f.setPostBehavior(({ payload, complete }) => {
    calls.push(Date.now());
    return payload.message_reference.message_id === originals[0].id
      ? complete()
      : { ok: false, status: 429, json: async () => ({ retry_after: 0.25 }) };
  });
  await f.ready();
  await f.idle();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(at => at >= dueAt));
  const answer = f.posts.find(post => post.payload.message_reference.message_id === originals[0].id);
  assert.match(answer.payload.content, /at least one hour old/);
  assert.deepEqual(originals.map(original => f.plan(original.id).reply.stage),
    ['sent', 'Discord rate limit exceeded the delivery window']);
});

for (const late of [false, true]) test(`${late ? '' : 'as on main: '}a copy 429 whose body comes ${late ? '100 ms late' : 'at once'} stores its wait from the headers`, FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const handled = Promise.withResolvers();
  let limitedAt;
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId !== '201' || limitedAt) return complete();
    limitedAt = Date.now();
    return { ok: false, status: 429, headers: new Headers({ 'retry-after': '2' }), json: async () => {
      if (late) t.mock.timers.tick(100);
      setImmediate(handled.resolve);
      return { retry_after: 2 };
    } };
  });
  f.client.emit('messageCreate', f.message());
  await handled.promise;
  assert.equal(noticeWait(f.state, '201'), limitedAt + 2000);
  await f.gateway.stop();
});

for (const [name, value] of [['x-ratelimit-global', 'true'], ['x-ratelimit-scope', 'global'], ['x-ratelimit-scope', 'user']]) test(`a copy 429 with ${name} ${value} stores its waits before its body arrives`, FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const bodyRead = Promise.withResolvers();
  const bodyGate = Promise.withResolvers();
  const handled = Promise.withResolvers();
  let limitedAt;
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId !== '201' || limitedAt) return complete();
    limitedAt = Date.now();
    return { ok: false, status: 429, headers: new Headers({ 'retry-after': '2', [name]: value }), json: async () => {
      bodyRead.resolve();
      await bodyGate.promise;
      setImmediate(handled.resolve);
      return { retry_after: 2 };
    } };
  });
  f.client.emit('messageCreate', f.message());
  await bodyRead.promise;
  const held = () => [activeGlobalWait(f.state), noticeWait(f.state, '201')];
  const heldBeforeBody = held();
  bodyGate.resolve();
  await handled.promise;
  const expected = [value === 'user' ? null : limitedAt + 2000, limitedAt + 2000];
  assert.deepEqual([heldBeforeBody, held()], [expected, expected]);
  await f.gateway.stop();
});

test('a retry beyond the hour is reported as rate limited and never sent early', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  await f.ready();
  f.setPostBehavior(({ channelId, complete }) => channelId === ROOM ? complete() :
    { ok: false, status: 429, json: async () => ({ retry_after: 3600 }) });
  f.client.emit('messageCreate', f.message());
  await f.idle();
  assert.deepEqual(f.posts.map(post => post.channelId), ['201', ROOM]);
  assert.match(f.posts[1].payload.content, /rate limit/i);
  assert.doesNotMatch(f.posts[1].payload.content, /channel refused/);
  assert.deepEqual(f.dispatched, []);
});

for (const echo of [false, true]) {
  test(`restart keeps a stopped copy ${echo ? 'admitted from its echo' : 'by matching its nonce'} and posts the remaining copy`, FIXTURE, async t => {
    const f = fixture(t);
    f.binding('201');
    f.binding('202');
    await f.ready();
    let started;
    const atRequest = new Promise(resolve => { started = resolve; });
    f.setPostBehavior(({ channelId, complete, signal }) => {
      if (channelId !== '201') return complete();
      complete({ echo });
      started();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const original = f.message();
    f.client.emit('messageCreate', original);
    await atRequest;
    await f.gateway.stop();
    assert.deepEqual(f.plan(original.id).recipients.map(copy => copy.stage), [echo ? 'admitted' : 'sending', 'planned']);
    f.setPostBehavior(null);
    await f.restart();
    await f.idle();
    assert.deepEqual(f.posts.map(post => post.channelId), ['201', '202', ROOM]);
    assert.deepEqual(f.plan(original.id).recipients.map(copy => copy.stage), ['admitted', 'admitted']);
    assert.equal(f.reads.filter(read => read.channelId === '201').length, echo ? 0 : 1);
  });
}

test('startup and reconnect scan forward from the room activation, preserve the cursor, and report expired messages once', FIXTURE, async t => {
  const f = fixture(t);
  f.binding('201');
  const startedAt = Date.now() - 3 * 60 * 60 * 1000;
  const active = { ...f.roomPosition(), startedAt };
  f.state.db.prepare("UPDATE meta SET value=? WHERE key='operator-town-hall:position'").run(JSON.stringify(active));
  const beforeSetup = f.history(f.message({ id: f.idAt(startedAt - 1000) }));
  const expired = f.history(f.message({ id: f.idAt(startedAt + 1000) }));
  const recent = f.history(f.message({ id: f.idAt(Date.now() - 5000) }));
  await f.ready();
  await f.idle();
  assert.equal(f.plan(beforeSetup.id), null);
  assert.equal(f.roomPosition().after, recent.id);
  assert.equal(f.plan(expired.id).expired, true);
  assert.equal(f.plan(recent.id).recipients[0].stage, 'admitted');
  assert.match(f.posts.find(post => post.payload.message_reference?.message_id === expired.id).payload.content, /at least one hour old/);
  f.client.emit('shardReconnecting', 0);
  const duringGap = f.history(f.message());
  f.client.emit('messageCreate', duringGap);
  assert.equal(f.plan(duringGap.id), null);
  f.client.emit('shardResume', 0);
  await f.gateway.reconnectPromise;
  await f.idle();
  assert.equal(f.roomPosition().after, duringGap.id);
  assert.equal(f.plan(duringGap.id).recipients[0].stage, 'admitted');
  assert.equal(f.posts.filter(post => post.payload.message_reference?.message_id === expired.id).length, 1);
  assert.equal(f.reads.filter(read => read.channelId === ROOM).length, 2);
});

test('an unset town hall has no room history read and leaves direct operator intake in place', FIXTURE, async t => {
  const f = fixture(t, { configured: false });
  f.binding('201');
  await f.ready();
  const direct = f.message({ channelId: '201', content: 'direct' });
  f.client.emit('messageCreate', direct);
  await f.idle();
  assert.equal(f.state.getMessage(direct.id).content, 'direct');
  assert.equal(f.plan(direct.id), null);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.posts, []);
});

test('an in-flight copy cannot move to a replacement binding generation', FIXTURE, async t => {
  const f = fixture(t);
  const originalBinding = f.binding('201');
  await f.ready();
  f.setPostBehavior(({ channelId, complete }) => {
    if (channelId === '201') {
      f.state.rebind({ ...originalBinding, nativeId: '12345678-1234-4234-8234-999999999999' });
      f.state.markIntakeBoundary('201', READINESS.READY);
    }
    return complete();
  });
  f.client.emit('messageCreate', f.message());
  await f.idle();
  assert.equal(f.state.getBinding('201').generation, originalBinding.generation + 1);
  const copy = f.posts.find(post => post.channelId === '201');
  assert.equal(f.state.getMessage(copy.posted.id), null);
  assert.deepEqual(f.dispatched, []);
  assert.match(f.posts.find(post => post.channelId === ROOM).payload.content, /<#201>: not ready/);
});
