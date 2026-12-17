'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { ChannelType } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, waitForReply } = require('../src/native');
const { ClaudeChannel } = require('../src/claude-channel');
const { ADVERTISED_LISTENER_CAPABILITIES } = require('../dist/claude/listener-capabilities');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { main, openState } = require('../src/cli');
const { REOFFER_RECEIPT_KINDS } = require('../src/cli/claude-submitted-reoffer');
const { createPeerService } = require('../src/peer/service');
const { createPickupOverdueReply } = require('../src/discord/pickup-overdue-reply');
const { beginPickupOverdueReply, recordPickupOverdueReplyOutcome } = require('../src/state/pickup-overdue');

const NATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CODEX_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LISTENER = '11111111-1111-4111-8111-111111111111';
const RETRY_GAP = 60_000;
const START = 1_800_000_000_000;
const FIRST = '102';
const SECOND = '103';
const flush = () => new Promise(resolve => setImmediate(resolve));

const replyText = id => 'The Gateway had no pickup confirmation 5 minutes after the listener accepted this message. ' +
  'Later messages wait while this delivery holds the session. Do not send it again. ' +
  `Ask the session in its terminal to look up Discord message \`${id}\` and pick it up only if it has not already started working on it. ` +
  '👀 means pickup was confirmed.';

const okResponse = id => ({ ok: true, status: 200, json: async () => ({ id }) });

// A listener that accepts every event in memory and a session that never picks it up unless the test acknowledges it.
// `quiet` leaves the pickup watch to its own timer and store events: no test step drains it.
async function gatewayFixture(t, { seed, startAt = 0, quiet = false, respond = () => okResponse(`reply-${Date.now()}`) } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pickup-overdue-99-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=offline-fixture-only\n', { mode: 0o600 });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({ guildId: '100', channelId: '101', provider: 'claude', nativeId: NATIVE_ID, workspace: dir, endpoint },
    { intakeCutoff: '100' });
  state.setIntakeBaseline(bound.channelId, '100', 'fixture');
  state.markIntakeBoundary(bound.channelId, READINESS.READY);
  state.setBindingReadiness(bound.channelId, READINESS.READY, 'ready', bound);
  const instance = randomUUID();
  const events = [];
  const posts = [];
  const logs = [];
  const listener = new ClaudeChannel({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { async notification() {} } });
  listener.ready = true;
  const claude = new ClaudeProvider({
    async post(_address, event) {
      events.push(event.messageId);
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
  const history = new Map();
  const channel = { id: '101', guildId: '100', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => ({ has: () => true }), messages: { fetch: async id => history.get(id) } };
  const client = Object.assign(new EventEmitter(), {
    user: { id: '901' }, rest: {}, channels: { fetch: async () => channel }, async login() {}, async destroy() {}
  });
  const identify = async (_address, expected) => ({ ...expected, channelReady: true, listenerInstanceId: instance,
    capabilities: ADVERTISED_LISTENER_CAPABILITIES });
  let gateway;
  t.after(async () => {
    try { await gateway?.stop(); }
    finally {
      globalThis.fetch = originalFetch;
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const at = () => (Date.now() - START) / 1000;
  const settle = async () => {
    for (let index = 0; index < 4; index++) await flush();
    await gateway.consumer.waitForReceipts();
    if (!quiet) await gateway.acknowledgments?.drain();
    for (let index = 0; index < 4; index++) await flush();
  };
  async function advance(seconds) {
    while (at() < seconds) {
      t.mock.timers.tick(250);
      await flush();
      await flush();
    }
    await settle();
  }
  function submitDirect(id) {
    assert.equal(state.acceptDiscordMessage({ id, guildId: '100', channelId: '101', authorId: '900', isBot: false,
      content: `request ${id}`, attachments: [] }).accepted, true);
    assert.equal(state.claimDispatch(id).claimed, true);
    state.markSubmitted(id, null, null, instance);
  }
  seed?.({ state, submitDirect });
  if (startAt) t.mock.timers.tick(startAt * 1000);
  gateway = new DiscordGateway({ state, stateDir: dir, client, logger: line => logs.push(String(line)), providers: { claude },
    observeOptions: { timeoutMs: 120000 },
    recoveryOptions: { ordinaryNativePreflight: binding => identify(binding.endpoint, binding) },
    fetchHistory: async (_channel, { after }) => [...history.values()].filter(m => !after || BigInt(m.id) > BigInt(after))
  });
  await gateway.start(secretFile);
  assert.equal(gateway.transportReady && (gateway.ready || Boolean(seed)), true, JSON.stringify(logs));
  await settle();
  return {
    state, gateway, events, posts, logs, at, advance, settle,
    replies: () => posts.filter(post => post.body.content !== undefined && post.body.content.startsWith('The Gateway had no pickup')),
    hold: id => state.statusHistory().heldSessions.find(entry => entry.messageId === id),
    async send(id, authorId = '900') {
      const item = { id, guildId: '100', channelId: '101', channel, author: { id: authorId, bot: false },
        content: `request ${id}`, attachments: [], async react() { return { id }; } };
      history.set(id, item);
      assert.equal(client.emit('messageCreate', item), true);
      await settle();
      assert.ok(state.getMessage(id), JSON.stringify(logs));
    },
    pickUp(id) {
      const { generation } = state.getMessage(id);
      assert.equal(recordNativeAcknowledgment(state, { provider: 'claude', nativeId: NATIVE_ID, generation, messageId: id }).recorded, true);
    }
  };
}

test('a listener session with no pickup 300 seconds after the offer gets one reply that mentions the sender, and status shows it overdue',
  { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t);
    await f.send(FIRST);
    assert.equal(f.state.getMessage(FIRST).state, 'submitted');
    const offeredAt = f.state.listReceiptsOfKind('submitted', undefined, FIRST).at(-1).created_at;
    await f.advance(15);
    await f.send(SECOND);
    await f.advance(299);
    assert.deepEqual(f.replies(), [], 'no reply before 300 seconds');
    assert.equal(f.hold(FIRST).reason, 'sent_not_acknowledged');
    await f.advance(301);
    const hold = f.hold(FIRST);
    assert.deepEqual({ replies: f.replies().length, reason: hold.reason, since: hold.since, endsWith: hold.endsWith, waiting: hold.waiting },
      { replies: 1, reason: 'pickup_overdue', since: offeredAt, endsWith: 'pickup_or_session_reply', waiting: 1 });
    const [reply] = f.replies();
    assert.deepEqual([reply.at >= 300 && reply.at < 302, reply.channelId, reply.body], [true, '101', {
      content: replyText(FIRST), nonce: reply.body.nonce, enforce_nonce: true,
      allowed_mentions: { parse: [], replied_user: true },
      message_reference: { message_id: FIRST, fail_if_not_exists: false }
    }]);
    await f.advance(1200);
    assert.equal(f.replies().length, 1, 'once');
    assert.deepEqual(f.events, [FIRST], 'no second offer of the event and the later message still waits');
    assert.deepEqual([f.state.getMessage(FIRST).state, f.state.getMessage(SECOND).state], ['submitted', 'accepted']);
    assert.equal(f.state.currentMessageBinding(f.state.getMessage(FIRST)).ready, true, 'readiness unchanged');
  });

test('a message the Gateway hands to the listener gets the reply at 300 s with nothing else happening', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t, { quiet: true });
  await f.advance(3);
  await f.send(FIRST);
  await f.advance(302);
  assert.deepEqual(f.replies(), []);
  await f.advance(320);
  assert.deepEqual({ events: f.events, at: f.replies().map(reply => Math.floor(reply.at)) }, { events: [FIRST], at: [303] });
});

test('a pickup within 300 seconds gets no reply and the later message is dispatched as before', { timeout: 60000 }, async t => {
  const f = await gatewayFixture(t);
  await f.send(FIRST);
  await f.advance(15);
  await f.send(SECOND);
  await f.advance(30);
  f.pickUp(FIRST);
  await f.settle();
  assert.deepEqual(f.events, [FIRST, SECOND]);
  f.pickUp(SECOND);
  await f.advance(700);
  assert.deepEqual(f.replies(), []);
  assert.deepEqual(f.events, [FIRST, SECOND]);
  assert.deepEqual(f.state.statusHistory().heldSessions, []);
});

for (const [startAt, replies, reason] of [[100, 1, 'pickup_overdue'], [400, 1, 'pickup_overdue'], [700, 0, 'pickup_overdue']]) {
  test(`a Gateway started ${startAt} seconds after the offer posts ${replies} reply`, { timeout: 60000 }, async t => {
    const f = await gatewayFixture(t, { startAt, seed: ({ submitDirect }) => submitDirect(FIRST) });
    await f.advance(Math.max(startAt, 300) + 1);
    await f.advance(1300);
    assert.deepEqual({ replies: f.replies().length, reason: f.hold(FIRST)?.reason }, { replies, reason });
    if (replies) assert.ok(f.replies()[0].at >= 300 && f.replies()[0].at < Math.max(startAt, 300) + 2, String(f.replies()[0].at));
  });
}

test('an unknown post outcome is never retried, and a post that was not sent is retried each minute until the offer is 600 seconds old',
  { timeout: 60000 }, async t => {
    for (const [status, expected] of [[500, [300]], [403, [300, 360, 420, 480, 540]]]) {
      await t.test(String(status), async t => {
        const f = await gatewayFixture(t, { respond: () => ({ ok: false, status }) });
        await f.send(FIRST);
        await f.advance(1300);
        assert.deepEqual(f.replies().map(post => Math.floor(post.at)), expected);
        assert.equal(f.hold(FIRST).reason, 'pickup_overdue');
        assert.equal(new Set(f.replies().map(post => post.body.nonce)).size, 1, 'every try carries one nonce');
      });
    }
  });

function storeFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pickup-overdue-99-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'unused') });
  for (const [channelId, provider, nativeId] of [['101', 'claude', NATIVE_ID], ['201', 'codex', CODEX_ID]]) {
    const bound = state.bind({ guildId: '100', channelId, provider, nativeId, workspace: dir,
      ...(provider === 'claude' ? { endpoint: path.join(dir, 'listener.sock') } : {}) }, { intakeCutoff: '100' });
    state.setIntakeBaseline(channelId, '100', 'fixture');
    state.markIntakeBoundary(channelId, READINESS.READY);
    state.setBindingReadiness(channelId, READINESS.READY, 'ready', bound);
  }
  const submit = id => {
    assert.equal(state.claimDispatch(id).claimed, true);
    state.markSubmitted(id, null, null, LISTENER);
  };
  return {
    dir, state,
    elapse: seconds => t.mock.timers.tick(seconds * 1000),
    begin: id => beginPickupOverdueReply(state, id, { now: Date.now(), retryGapMs: RETRY_GAP }),
    submitted(id, channelId = '101') {
      assert.equal(state.acceptDiscordMessage({ id, guildId: '100', channelId, authorId: '900', isBot: false,
        content: `request ${id}`, attachments: [] }).accepted, true);
      submit(id);
    },
    interaction(id) {
      assert.equal(state.acceptInteraction({ id, guildId: '100', channelId: '101', userId: '900', content: '/cs', full: false },
        state.getBinding('101')).accepted, true);
      submit(id);
    },
    // Another session's message and a watcher notice are posted by the bot, so the store keeps them with the bot as author.
    botAuthored(id, kind) {
      state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, provider,
        native_id, workspace, generation, state, created_at, updated_at) VALUES(?, '100', '101', '101', '901', ?, 'claude', ?, ?, 1,
        'submitted', ?, ?)`).run(id, `${kind} ${id}`, NATIVE_ID, dir, new Date().toISOString(), new Date().toISOString());
      state.receipt(id, kind, { authorId: '901', packet: { id } });
      state.receipt(id, 'submitted', { listenerInstanceId: LISTENER, nativeId: NATIVE_ID, generation: 1 });
    }
  };
}

test('only a message the operator wrote to a listener session gets the reply', t => {
  const f = storeFixture(t);
  f.submitted('301');
  f.interaction('302');
  f.botAuthored('303', 'agent-message');
  f.botAuthored('304', 'watcher-notice');
  f.submitted('305', '201');
  f.elapse(300);
  const started = id => {
    try { return f.begin(id).started; } catch (error) { return error.message; }
  };
  assert.deepEqual(['301', '302', '303', '304', '305'].map(started), [true, false, false, false, false]);
});

test('the clock starts at the latest offer, and an offer that wrote nothing does not restart it', t => {
  const f = storeFixture(t);
  f.submitted('301');
  f.elapse(200);
  f.state.receipt('301', REOFFER_RECEIPT_KINDS.OUTCOME, { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: LISTENER, outcome: 'submitted' });
  f.elapse(50);
  f.state.receipt('301', REOFFER_RECEIPT_KINDS.OUTCOME, { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: LISTENER, outcome: 'not_submitted' });
  f.elapse(100);
  assert.deepEqual(f.begin('301'), { started: false, dueAt: START + 500_000 });
  f.elapse(150);
  assert.equal(f.begin('301').started, true);
});

test('a message picked up, answered by the session, or already attempted is never replied to again', t => {
  const f = storeFixture(t);
  for (const id of ['301', '302', '303', '304']) f.submitted(id);
  f.elapse(300);
  recordNativeAcknowledgment(f.state, { provider: 'claude', nativeId: NATIVE_ID, generation: 1, messageId: '301' });
  f.state.recordNativeReply({ provider: 'claude', messageId: '302', nativeId: NATIVE_ID, generation: 1, text: 'native answer' });
  const first = f.begin('303');
  const racing = f.begin('303');
  const reply = f.begin('304');
  assert.equal(recordPickupOverdueReplyOutcome(f.state, '304', reply.attemptId, 'unknown', {}), true);
  assert.equal(recordPickupOverdueReplyOutcome(f.state, '304', reply.attemptId, 'not_sent', {}), false, 'one outcome per try');
  f.elapse(RETRY_GAP / 1000);
  assert.deepEqual([f.begin('301'), f.begin('302'), first.started, racing, f.begin('303'), f.begin('304')],
    [{ started: false }, { started: false }, true, { started: false }, { started: false }, { started: false }]);
});

test('a pickup that lands before the request stops the post at the send gate', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  f.elapse(300);
  const posted = [];
  const work = [];
  const owner = createPickupOverdueReply({
    state: f.state, canSend: () => true, track: promise => work.push(promise),
    async send(message, notice) {
      recordNativeAcknowledgment(f.state, { provider: 'claude', nativeId: NATIVE_ID, generation: 1, messageId: message.id });
      if (!notice.canSendNotice()) throw Object.assign(new Error('Discord notice paused before request'), { outcome: 'not_sent' });
      posted.push(message.id);
      return { id: 'reply' };
    }
  });
  owner.check();
  await Promise.all(work);
  f.elapse(RETRY_GAP / 1000);
  assert.equal(owner.check(), null);
  assert.deepEqual({ posted, tries: work.length }, { posted: [], tries: 1 });
});

const NEW_LISTENER = '22222222-2222-4222-8222-222222222222';
const refused = () => { throw Object.assign(new Error('Missing Access'), { outcome: 'not_sent' }); };

// The reply owner over one store, with the clock set per check. `restart` drops everything the owner holds in memory.
function replyOwner(t, state, respond = () => ({ id: 'reply' })) {
  const posts = [];
  const work = [];
  const logs = [];
  const create = () => createPickupOverdueReply({ state, canSend: () => true, track: promise => work.push(promise),
    logger: line => logs.push(line),
    async send(message) {
      posts.push([message.id, (Date.now() - START) / 1000]);
      return respond();
    } });
  let owner = create();
  return {
    posts, logs,
    restart() { owner = create(); },
    async checkAt(seconds) {
      t.mock.timers.setTime(START + seconds * 1000);
      const due = owner.check();
      await Promise.all(work);
      return due === null ? null : (due - START) / 1000;
    }
  };
}

function offerToNewListener(state, id, outcome) {
  const detail = { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: NEW_LISTENER };
  state.receipt(id, REOFFER_RECEIPT_KINDS.ATTEMPT, detail);
  if (outcome) state.receipt(id, REOFFER_RECEIPT_KINDS.OUTCOME, { ...detail, outcome, recipientListenerInstanceId: NEW_LISTENER });
}

for (const [label, age] of [['an hour', 3600], ['a day', 86400], ['90 days', 90 * 86400]]) {
  test(`a message offered ${label} ago gets no reply after an offer to a new listener, also after a restart`, async t => {
    const f = storeFixture(t);
    const ids = ['301', '302', '303'];
    for (const id of ids) f.submitted(id);
    const owner = replyOwner(t, f.state);
    assert.equal(await owner.checkAt(age), null);
    t.mock.timers.setTime(START + (age + 5) * 1000);
    offerToNewListener(f.state, '301', 'submitted');
    offerToNewListener(f.state, '302', 'uncertain');
    offerToNewListener(f.state, '303', null);
    for (const after of [300, 600, 1200]) await owner.checkAt(age + 5 + after);
    owner.restart();
    await owner.checkAt(age + 5 + 1500);
    const holds = f.state.statusHistory().heldSessions.map(hold => [hold.messageId, hold.reason]);
    assert.deepEqual({ posts: owner.posts, holds }, { posts: [], holds: ids.map(id => [id, 'pickup_overdue']) });
  });
}

test('a fresh message whose listener is replaced at 120 s gets one reply at 420 s', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  const owner = replyOwner(t, f.state);
  assert.equal(await owner.checkAt(0), 300);
  t.mock.timers.setTime(START + 120_000);
  offerToNewListener(f.state, '301', 'submitted');
  assert.equal(await owner.checkAt(300), 420);
  for (const seconds of [420, 480, 1200]) await owner.checkAt(seconds);
  assert.deepEqual(owner.posts, [['301', 420]]);
});

test('a message whose Gateway was down from 60 s to 1,200 s gets no reply after an offer to a new listener', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  const owner = replyOwner(t, f.state);
  assert.equal(await owner.checkAt(60), 300);
  t.mock.timers.setTime(START + 1_200_000);
  offerToNewListener(f.state, '301', 'submitted');
  owner.restart();
  for (const seconds of [1200, 1500, 1800]) await owner.checkAt(seconds);
  assert.deepEqual(owner.posts, []);
});

for (const replacedAt of [550, 700]) {
  test(`five refused posts and a new listener at ${replacedAt} s start no further try`, async t => {
    const f = storeFixture(t);
    f.submitted('301');
    const owner = replyOwner(t, f.state, refused);
    for (const seconds of [300, 360, 420, 480, 540]) await owner.checkAt(seconds);
    t.mock.timers.setTime(START + replacedAt * 1000);
    offerToNewListener(f.state, '301', 'submitted');
    for (const seconds of [replacedAt + 300, replacedAt + 360, replacedAt + 600]) await owner.checkAt(seconds);
    assert.deepEqual(owner.posts.map(([, at]) => at), [300, 360, 420, 480, 540]);
  });
}

test('an offer to a new listener whose outcome was never saved restarts the clock', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  t.mock.timers.setTime(START + 290_000);
  offerToNewListener(f.state, '301', null);
  const owner = replyOwner(t, f.state);
  assert.equal(await owner.checkAt(300), 590);
  await owner.checkAt(590);
  assert.deepEqual(owner.posts, [['301', 590]]);
});

// A message in an enrolled thread, posted through the Gateway's own transport, whose thread lookup the test holds open.
function slowThreadLookup(t) {
  const f = storeFixture(t);
  const { state } = f;
  const binding = state.getBinding('101');
  state.enrollThread({ threadId: '202', parentChannelId: '101', guildId: '100', adoptionCutoff: '100' }, binding);
  state.setThreadBaseline('202', '100', binding);
  state.markThreadBoundary('202', 'ready', 'ready', null, null, binding);
  assert.equal(state.acceptDiscordMessage({ id: '301', guildId: '100', channelId: '202', authorId: '900', isBot: false,
    content: 'in a thread' }).accepted, true);
  assert.equal(state.claimDispatch('301').claimed, true);
  state.markSubmitted('301', null, null, LISTENER);
  const thread = { id: '202', type: ChannelType.PublicThread, guildId: '100', parentId: '101', isThread: () => true,
    permissionsFor: () => ({ has: () => true }) };
  let lookup = async () => thread;
  const client = { on() {}, off() {}, async destroy() {}, user: { id: '901' }, rest: {}, channels: { fetch: () => lookup() } };
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    posts.push([(Date.now() - START) / 1000, JSON.parse(request.body).message_reference.message_id]);
    return okResponse('880');
  });
  const gateway = new DiscordGateway({ state, stateDir: f.dir, client, providers: {}, logger: () => {} });
  gateway.discordToken = 'offline-fixture-only';
  gateway.started = gateway.ready = gateway.transportReady = true;
  t.after(() => gateway.stop());
  const check = async () => {
    gateway.pickupOverdueReply.check();
    await Promise.all([...gateway.inFlight]);
  };
  return {
    state, posts, check,
    at: seconds => t.mock.timers.setTime(START + seconds * 1000),
    // Starts a check whose thread lookup waits until `release`, after `during` ran.
    async checkWithSlowLookup(during) {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      lookup = () => {
        started.resolve();
        return release.promise;
      };
      const pending = check();
      await started.promise;
      during();
      release.resolve(thread);
      await pending;
      lookup = async () => thread;
    }
  };
}

test('an offer to a new listener during a slow thread lookup posts nothing then, and one reply 300 s after that offer', async t => {
  const f = slowThreadLookup(t);
  f.at(300);
  await f.checkWithSlowLookup(() => {
    f.at(301);
    offerToNewListener(f.state, '301', 'submitted');
  });
  assert.deepEqual(f.posts, []);
  for (const seconds of [360, 600, 601, 660, 1200]) {
    f.at(seconds);
    await f.check();
  }
  assert.deepEqual(f.posts, [[601, '301']]);
});

test('a try that starts at 599 s and waits 3 s for its thread lookup posts nothing', async t => {
  const f = slowThreadLookup(t);
  f.at(599);
  await f.checkWithSlowLookup(() => f.at(602));
  for (const seconds of [660, 1200]) {
    f.at(seconds);
    await f.check();
  }
  assert.deepEqual(f.posts, []);
});

test('a pickup during a slow thread lookup still stops the post', async t => {
  const f = slowThreadLookup(t);
  f.at(300);
  await f.checkWithSlowLookup(() => {
    recordNativeAcknowledgment(f.state, { provider: 'claude', nativeId: NATIVE_ID, generation: 1, messageId: '301' });
  });
  f.at(360);
  await f.check();
  assert.deepEqual(f.posts, []);
});

test('a hand-over gives a listener message its deadline and a queue or picked-up message none', t => {
  const f = storeFixture(t);
  f.submitted('301');
  f.submitted('302', '201');
  f.submitted('303');
  recordNativeAcknowledgment(f.state, { provider: 'claude', nativeId: NATIVE_ID, generation: 1, messageId: '303' });
  const deadlines = [];
  const owner = createPickupOverdueReply({ state: f.state, canSend: () => true, track: () => {}, send: assert.fail,
    wakeBy: at => deadlines.push([(at - START) / 1000]) });
  for (const id of ['301', '302', '303']) owner.noteHandOver(id);
  assert.deepEqual(deadlines, [[300]]);
});

test('a read that fails while the author is checked is tried again at the next check', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  const read = f.state.isInteractionMessage.bind(f.state);
  let failures = 1;
  t.mock.method(f.state, 'isInteractionMessage', id => {
    if (failures-- > 0) throw new Error('database is locked');
    return read(id);
  });
  const owner = replyOwner(t, f.state);
  assert.equal(await owner.checkAt(300), 360);
  await owner.checkAt(360);
  assert.deepEqual({ posts: owner.posts, logged: owner.logs.length }, { posts: [['301', 360]], logged: 1 });
});

test('status prints the overdue ending without store flags', async t => {
  const f = storeFixture(t);
  f.submitted('301');
  f.elapse(300);
  const chunks = [];
  const original = process.stdout.write;
  const argv = process.argv;
  t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (typeof chunk === 'string' && chunk.startsWith('{\n  "config":')) return chunks.push(chunk) > 0;
    return original.call(this, chunk, ...args);
  });
  try {
    process.argv = [process.execPath, 'src/cli.js', 'status', '--state-dir', f.dir, '--db', f.state.dbPath];
    await main();
  } finally {
    process.argv = argv;
  }
  const [hold] = JSON.parse(chunks[0]).heldSessions;
  assert.deepEqual([hold.reason, hold.endsWith], ['pickup_overdue', 'pickup_or_session_reply']);
});

const PEER_SOURCE = '33333333-3333-4333-8333-333333333333';
const PEER_KEY = 'pickup-overdue-99';
const REQUEST = '30301';
const EARLIER = '30300';
const TOKEN = 'scratch-signing-key';

function bindWithThread(state, dir, provider, nativeId, channelId, threadId) {
  state.bind({ guildId: '100', channelId, provider, nativeId, workspace: dir,
    ...(provider === 'claude' ? { endpoint: path.join(dir, 'unused.sock') } : { sessionRoot: path.join(dir, 'sessions') }),
    conductorId: `${provider}-conductor`, repoKey: `github.com/example/${provider}` }, { intakeCutoff: '100' });
  state.markIntakeBoundary(channelId, 'ready', 'history covered');
  const binding = state.setBindingReadiness(channelId, 'ready', 'ready', state.getBinding(channelId));
  state.enrollThread({ threadId, parentChannelId: channelId, guildId: '100', adoptionCutoff: '100' }, binding);
  state.setThreadBaseline(threadId, '100', binding);
  state.markThreadBoundary(threadId, 'ready', 'ready', null, null, binding);
}

// A request another session sent with peer_send to a listener session's thread, and the reply owner checking that store.
async function peerFixture(t, { earlier = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pickup-overdue-99-peer-'));
  const { state } = openState({ 'state-dir': dir, db: path.join(dir, 'state.sqlite') }, { machineIdReader: () => 'pickup-overdue-99' });
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'unused') });
  bindWithThread(state, dir, 'codex', PEER_SOURCE, '101', '102');
  bindWithThread(state, dir, 'claude', NATIVE_ID, '201', '202');
  const submit = id => {
    assert.equal(state.claimDispatch(id).claimed, true);
    state.markSubmitted(id, null, null, LISTENER);
  };
  if (earlier) {
    assert.equal(state.acceptDiscordMessage({ id: EARLIER, guildId: '100', channelId: '201', authorId: '900', isBot: false,
      content: 'earlier operator request' }, { ready: true }).accepted, true);
    submit(EARLIER);
  }
  let wire;
  const fetchImpl = async (_url, init) => {
    if (init.method === 'GET') return Response.json({ id: '202', guild_id: '100' });
    wire = await init.body.get('files[0]').text();
    return Response.json({ id: REQUEST });
  };
  const peer = createPeerService({ state, stateDir: dir, provider: 'codex', token: TOKEN, fetchImpl,
    callerDependencies: { environment: { CODEX_THREAD_ID: PEER_SOURCE } } });
  assert.equal((await peer.send({ peer: { conductorId: 'claude-conductor' }, dedupe_key: PEER_KEY,
    text: 'Which release contains the change?' })).status, 'sent');
  const accepted = state.acceptDiscordMessage({ id: REQUEST, guildId: '100', channelId: '202', authorId: '901', isBot: true,
    content: wire }, { agentToken: TOKEN });
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  if (!earlier) submit(REQUEST);
  const posted = [];
  const work = [];
  const owner = createPickupOverdueReply({ state, canSend: () => true, track: promise => work.push(promise),
    async send(message) { posted.push(message.id); return { id: `reply-${message.id}` }; } });
  const hold = id => state.statusHistory().heldSessions.find(row => row.messageId === id)?.reason ?? null;
  return {
    posted,
    async at(seconds) {
      t.mock.timers.setTime(START + seconds * 1000);
      owner.check();
      await Promise.all(work);
      const [delivery] = (await peer.result(PEER_KEY)).deliveries;
      const earlierWait = earlier ? state.deliveryWait(state.getMessage(EARLIER)) : undefined;
      return { age: delivery.ageSeconds, word: delivery.waitReason, hold: hold(REQUEST),
        ...(earlier ? { earlierWord: earlierWait, earlierHold: hold(EARLIER) } : {}) };
    }
  };
}

test('a peer request to a listener session reads waiting_for_pickup with its age past 300 s, and never gets the reply', async t => {
  const f = await peerFixture(t);
  const seen = [];
  for (const seconds of [299, 301, 450, 599, 1800]) seen.push(await f.at(seconds));
  assert.deepEqual(seen, [
    { age: 299, word: 'waiting_for_pickup', hold: 'sent_not_acknowledged' },
    { age: 301, word: 'waiting_for_pickup', hold: 'pickup_overdue' },
    { age: 450, word: 'waiting_for_pickup', hold: 'pickup_overdue' },
    { age: 599, word: 'waiting_for_pickup', hold: 'pickup_overdue' },
    { age: 1800, word: 'waiting_for_pickup', hold: 'pickup_overdue' }
  ]);
  assert.deepEqual(f.posted, [], 'a request from another session never gets the reply');
});

test('a peer request behind an overdue operator message reads held_behind_earlier_work before and after its reply', async t => {
  const f = await peerFixture(t, { earlier: true });
  const seen = [];
  for (const seconds of [299, 301, 1800]) seen.push({ ...await f.at(seconds), posted: [...f.posted] });
  const waiting = { word: 'held_behind_earlier_work', hold: null, earlierWord: 'waiting_for_pickup' };
  assert.deepEqual(seen, [
    { age: 299, ...waiting, earlierHold: 'sent_not_acknowledged', posted: [] },
    { age: 301, ...waiting, earlierHold: 'pickup_overdue', posted: [EARLIER] },
    { age: 1800, ...waiting, earlierHold: 'pickup_overdue', posted: [EARLIER] }
  ]);
});
