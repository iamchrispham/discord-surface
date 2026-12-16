'use strict';

// What a Claude listener's refusal does to its message and to the messages behind it. The retry timer runs on a mocked
// clock, so each wait below is a tick of that clock and never a real sleep.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider } = require('../src/native');
const { MESSAGE_STATES, NATIVE_ACK_RECEIPT, READINESS, SurfaceState } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { CLAUDE_ID, fixture } = require('./surface-fixtures');

const CHANNEL = '101';
const THREAD = '102';
const START = Date.parse('2026-12-09T12:00:00.000Z');
const failureNotice = code => `This message was not delivered: Claude channel rejected event: ${code}. It will not be tried again. Send it again to retry.`;

test('a 409 from the listener ends the message at its third refusal, and any other 4xx at its second', async () => {
  const outcome = statusCode => new ClaudeProvider({ post: async () => ({ statusCode, body: '', wrote: true }) })
    .dispatch({ id: '200', nativeId: CLAUDE_ID, generation: 1, content: 'held', endpoint: '/tmp/claude.sock' });
  for (const code of [400, 404, 413, 422]) {
    const result = await outcome(code);
    assert.deepEqual([result.status, result.refusal, result.refused, result.error.message],
      ['not_submitted', { status: code, limit: 2 }, undefined, `Claude channel rejected event: ${code}`], String(code));
  }
  const conflict = await outcome(409);
  assert.deepEqual([conflict.status, conflict.refusal, conflict.refused], ['not_submitted', { status: 409, limit: 3 }, undefined]);
  assert.equal((await outcome(202)).status, 'submitted');
  assert.equal((await outcome(503)).status, 'uncertain');
});

// Real work runs on the real event loop; the mocked clock moves only when a test moves it.
async function pause(ms = 5) {
  const end = performance.now() + ms;
  while (performance.now() < end) await new Promise(resolve => setImmediate(resolve));
}

async function until(predicate, label, limitMs = 10_000) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await pause(1);
  }
}

async function advanceUntil(t, predicate, label, limitMs = 20_000) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    t.mock.timers.tick(250);
    await pause();
  }
}

// A Claude session whose listener answers each delivery of a message with the next status listed for it, then 202.
function harness(t, answers, held = ['200', '201'], noticeStatus = () => 200) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const { dir, db, state } = fixture();
  state.bind({ channelId: CHANNEL, guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir, endpoint: path.join(dir, 'claude.sock') }, { intakeCutoff: '100' });
  state.markIntakeBoundary(CHANNEL, 'ready');
  const posted = [];
  const notices = [];
  const noticeHistoryReads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method === 'GET') {
      const pathname = new URL(url).pathname;
      if (!pathname.endsWith('/messages')) {
        const target = channelFor(pathname.split('/').at(-1));
        return { ok: true, status: 200, json: async () => ({
          id: target.id, guild_id: target.guildId, parent_id: target.parentId, type: target.type
        }) };
      }
      noticeHistoryReads.push(pathname);
      return { ok: true, status: 200, json: async () => [] };
    }
    if (request.method !== 'POST') return { ok: true, status: 204 };
    notices.push({ channelId: String(url).split('/channels/')[1].split('/')[0], ...JSON.parse(request.body) });
    const status = await noticeStatus(notices.length, request);
    if (status === 'unknown') throw new Error('response lost');
    if (status === 'global') return { ok: false, status: 429, json: async () => ({ retry_after: 60, global: true }) };
    if (status === 429) return { ok: false, status, headers: { 'retry-after': '60' } };
    if (status === 403) return { ok: false, status };
    return { ok: true, status: 200, json: async () => ({ id: `notice-${notices.length}` }) };
  };
  const provider = new ClaudeProvider({
    post: async (_socketPath, body) => {
      posted.push([body.messageId, Date.now() - START]);
      return { statusCode: answers[body.messageId]?.shift() ?? 202, body: '', wrote: true };
    }
  });
  const states = [state];
  const gateways = [];
  const channelFor = id => ({
    id, guildId: 'guild-1', type: id === THREAD ? ChannelType.PublicThread : ChannelType.GuildText,
    ...(id === THREAD ? { parentId: CHANNEL, locked: false, archived: false } : {}),
    isThread: () => id === THREAD,
    permissionsFor: () => ({ has: () => true }),
    messages: { async fetch(options) { return typeof options === 'string' ? { id: options, react: async () => {} } : []; } }
  });
  const client = { user: { id: 'bot-1' }, rest: {}, channels: { fetch: async id => channelFor(id) }, on() {}, off() {},
    async login() {}, async destroy() {} };
  const h = {
    db, state, notices, noticeHistoryReads, dir,
    posted: id => posted.filter(([messageId]) => messageId === id).map(([, at]) => at),
    gateway(current = state, { started = true } = {}) {
      const gateway = new DiscordGateway({ state: current, client, providers: { claude: provider } });
      gateway.ready = true;
      gateway.started = started;
      gateway.transportReady = started;
      gateway.discordToken = 'fake-token';
      gateways.push(gateway);
      return gateway;
    },
    reopen() {
      const reopened = new SurfaceState(db);
      states.push(reopened);
      return reopened;
    },
    // The pass a start, a reconnect or a listener's attach wake runs.
    async pass(gateway) {
      await gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
      await gateway.consumer.waitForNativeWork();
      await pause(20);
    },
    failureNotices: () => notices.filter(notice => notice.content.startsWith('This message was not delivered'))
  };
  t.after(async () => {
    t.mock.timers.reset();
    globalThis.fetch = originalFetch;
    for (const gateway of gateways) await gateway.stop().catch(() => {});
    for (const opened of states) { try { opened.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const id of held) {
    state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: CHANNEL, authorId: 'operator-1', isBot: false, content: `held ${id}` }, { ready: true });
  }
  return h;
}

const stateOf = (h, id, current = h.state) => current.getMessage(id).state;

test('a message the listener keeps answering 409 ends at its third refusal three seconds after the first, with one reply, and frees the session', async t => {
  const h = harness(t, { 200: [409, 409, 409, 409] });
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.equal(stateOf(h, '200'), MESSAGE_STATES.ACCEPTED);
  await advanceUntil(t, () => stateOf(h, '200') === MESSAGE_STATES.DISPATCH_FAILED, 'the third refusal');
  assert.deepEqual(h.posted('200'), [0, 1000, 3000]);
  await until(() => stateOf(h, '201') === MESSAGE_STATES.SUBMITTED, 'the next message in the session');
  await until(() => h.failureNotices().length === 1, 'the failure reply');
  assert.deepEqual(h.failureNotices().map(notice => [notice.channelId, notice.content]), [[CHANNEL, failureNotice(409)]]);
  t.mock.timers.tick(120_000);
  await pause(20);
  assert.deepEqual(h.posted('200'), [0, 1000, 3000]);
});

test('any other 4xx ends the message at its second refusal one second after the first', async t => {
  const h = harness(t, { 200: [400, 400] });
  const gateway = h.gateway();
  await h.pass(gateway);
  await advanceUntil(t, () => stateOf(h, '200') === MESSAGE_STATES.DISPATCH_FAILED, 'the second refusal');
  assert.deepEqual(h.posted('200'), [0, 1000]);
  await until(() => stateOf(h, '201') === MESSAGE_STATES.SUBMITTED, 'the next message in the session');
  await until(() => h.failureNotices().length === 1, 'the failure reply');
  assert.deepEqual(h.failureNotices().map(notice => [notice.channelId, notice.content, notice.message_reference?.message_id]),
    [[CHANNEL, failureNotice(400), '200']]);
});

test('an earlier 400 does not shorten the three tries a later 409 gets', async t => {
  const h = harness(t, { 200: [400, 409, 409, 409] });
  const gateway = h.gateway();
  await h.pass(gateway);
  await advanceUntil(t, () => stateOf(h, '200') === MESSAGE_STATES.DISPATCH_FAILED, 'the third 409');
  assert.deepEqual(h.posted('200'), [0, 1000, 3000, 7000]);
  await until(() => h.failureNotices().length === 1, 'the failure reply');
  assert.equal(h.failureNotices()[0].content, failureNotice(409));
});

test('refusals stored before the message moved to another binding generation are not counted', t => {
  const { dir, state } = fixture();
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  state.bind({ channelId: CHANNEL, guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir, endpoint: path.join(dir, 'claude.sock') }, { intakeCutoff: '100' });
  state.markIntakeBoundary(CHANNEL, 'ready');
  state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: CHANNEL, authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
  for (const code of [409, 409, 400]) {
    assert.equal(state.claimDispatch('200').claimed, true);
    state.markNotSubmitted('200', new Error(`Claude channel rejected event: ${code}`));
  }
  assert.deepEqual([state.countListenerRefusals('200', 409), state.countListenerRefusals('200', 400), state.countListenerRefusals('200', 404)], [2, 1, 1]);
  // A carried message keeps its row and its receipts, and its next claim is made under the new generation.
  state.db.prepare('UPDATE messages SET generation=2 WHERE discord_id=?').run('200');
  state.receipt('200', 'dispatching', { generation: 2 });
  assert.deepEqual([state.countListenerRefusals('200', 409), state.countListenerRefusals('200', 400)], [0, 0]);
  state.receipt('200', 'dispatch-not-submitted', { error: 'Claude channel rejected event: 409' });
  assert.equal(state.countListenerRefusals('200', 409), 1);
});

test('a momentary refusal, such as a locked store, is delivered by the retry with no reply', async t => {
  const h = harness(t, { 200: [400] });
  const gateway = h.gateway();
  await h.pass(gateway);
  await advanceUntil(t, () => stateOf(h, '200') === MESSAGE_STATES.SUBMITTED, 'the retry');
  assert.deepEqual(h.posted('200'), [0, 1000]);
  assert.deepEqual(h.notices, []);
});

test('a Gateway stopped during the wait tries nothing, and the next start resumes the stored count and tries at once', async t => {
  const h = harness(t, { 200: [409, 409, 409] });
  const first = h.gateway();
  await h.pass(first);
  await first.stop();
  t.mock.timers.tick(60_000);
  await pause(20);
  assert.deepEqual(h.posted('200'), [0]);

  const restarted = h.reopen();
  const second = h.gateway(restarted);
  await h.pass(second);
  assert.deepEqual(h.posted('200'), [0, 60_000]);
  assert.equal(restarted.countListenerRefusals('200', 409), 2);
  await advanceUntil(t, () => stateOf(h, '200', restarted) === MESSAGE_STATES.DISPATCH_FAILED, 'the third refusal after the restart');
  assert.deepEqual(h.posted('200'), [0, 60_000, 61_000]);
});

test('a retry never hands the session a message it acknowledged between tries', async t => {
  const h = harness(t, { 200: [409] });
  const gateway = h.gateway();
  await h.pass(gateway);
  h.state.receipt('200', NATIVE_ACK_RECEIPT, { provider: 'claude', nativeId: CLAUDE_ID, generation: h.state.getMessage('200').generation });
  t.mock.timers.tick(5_000);
  await pause(20);
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(h.posted('200'), [0]);
  assert.equal(stateOf(h, '200'), MESSAGE_STATES.SUBMITTED);
});

test('a recovery wake during the refusal wait cannot spend the timed retry', async t => {
  const h = harness(t, { 200: [409] });
  const gateway = h.gateway();
  await h.pass(gateway);
  t.mock.timers.tick(1);
  await h.pass(gateway);
  assert.deepEqual(h.posted('200'), [0]);
  assert.equal(stateOf(h, '200'), MESSAGE_STATES.ACCEPTED);
  assert.deepEqual(h.posted('201'), []);
  t.mock.timers.tick(999);
  await until(() => stateOf(h, '200') === MESSAGE_STATES.SUBMITTED, 'the retry');
  t.mock.timers.tick(5_000);
  await pause(20);
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(h.posted('200'), [0, 1000]);
});

test('a 503 posts one hold notice and recovery keeps the uncertain message and its successor in custody', async t => {
  const h = harness(t, { 200: [503] });
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.equal(stateOf(h, '200'), MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual(h.notices.map(notice => [notice.channelId, notice.message_reference?.message_id]), [[CHANNEL, '200']]);
  assert.match(h.notices[0].content, /may or may not have reached the session/);
  assert.match(h.notices[0].content, /`discord-surface recover --message-id 200 --resolution submitted` if the session shows it received/);
  assert.match(h.notices[0].content, /`discord-surface recover --message-id 200 --resolution not_submitted` to resend only if you can confirm/);
  assert.match(h.notices[0].content, /wrong choice can deliver it twice/);
  assert.doesNotMatch(h.notices[0].content, /held 200/);
  await gateway.stop();
  const restarted = h.gateway(h.reopen());
  for (let pass = 0; pass < 4; pass++) await h.pass(restarted);
  assert.deepEqual(h.posted('200'), [0]);
  assert.deepEqual(h.posted('201'), []);
  assert.equal(h.notices.length, 1);
});

test('recovery posts a hold notice for an interrupted dispatch before attempting later work', async t => {
  const h = harness(t, {});
  assert.equal(h.state.claimDispatch('200').claimed, true);
  const restarted = h.reopen();
  restarted.recoverAfterRestart();
  const gateway = h.gateway(restarted);
  await h.pass(gateway);
  assert.deepEqual(h.notices.map(notice => notice.message_reference?.message_id), ['200']);
  assert.deepEqual([h.posted('200'), h.posted('201')], [[], []]);
  assert.equal(stateOf(h, '200', restarted), MESSAGE_STATES.UNCERTAIN);
});

test('each hold after manual retry gets its own notice and nonce', async t => {
  const h = harness(t, { 200: [503, 503] });
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.equal(h.notices.length, 1);
  h.state.reconcileUncertain('200', 'not_submitted');
  await h.pass(gateway);
  await h.pass(gateway);
  assert.equal(stateOf(h, '200'), MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual(h.notices.map(notice => notice.message_reference?.message_id), ['200', '200']);
  assert.notEqual(h.notices[0].nonce, h.notices[1].nonce);
  assert.deepEqual(h.posted('201'), []);
});

async function settleNotices(gateway) {
  while (gateway.inFlight.size) await Promise.allSettled([...gateway.inFlight]);
}

function makeNotice(state, id, failed = false) {
  assert.equal(state.claimDispatch(id).claimed, true);
  const error = new Error('test delivery error');
  if (failed) state.markDispatchFailed(id, error);
  else state.markUncertain(id, error);
}

test('rapid recovery wakes spend one hold try and the idle timer posts the next try with the same nonce', async t => {
  const failures = [403, 'unknown', 403, 403, 403];
  let healthy = false;
  const h = harness(t, { 200: [503] }, ['200', '201'], attempt => healthy ? 200 : failures[attempt - 1]);
  const gateway = h.gateway();
  for (let pass = 0; pass < failures.length; pass++) await h.pass(gateway);
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 1);
  healthy = true;
  t.mock.timers.tick(59_999);
  assert.equal(h.notices.length, 1);
  t.mock.timers.tick(1);
  await settleNotices(gateway);
  assert.deepEqual(h.notices.map(notice => notice.nonce), [h.notices[0].nonce, h.notices[0].nonce]);
  assert.deepEqual([h.posted('200'), h.posted('201')], [[0], []]);
});

test('rapid recovery wakes preserve ordinary failure notice tries', async t => {
  const h = harness(t, {}, ['200'], () => 403);
  makeNotice(h.state, '200', true);
  const gateway = h.gateway();
  for (let pass = 0; pass < 6; pass++) await h.pass(gateway);
  assert.equal(h.failureNotices().length, 1);
  assert.deepEqual(h.state.listOwedFailureNoticeIds(), ['200']);
});

test('a 60-second rate limit spends no try and prevents early posts', async t => {
  const h = harness(t, {}, ['200'], attempt => attempt === 1 ? 429 : 200);
  makeNotice(h.state, '200');
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 0);
  t.mock.timers.tick(59_999);
  await h.pass(gateway);
  assert.equal(h.notices.length, 1);
  t.mock.timers.tick(1);
  await settleNotices(gateway);
  assert.deepEqual(h.notices.map(notice => notice.nonce), Array(2).fill(h.notices[0].nonce));
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 1);
});

test('reopening the store halfway through a wait keeps the deadline and nonce', async t => {
  const h = harness(t, {}, ['200'], attempt => attempt === 1 ? 403 : 200);
  makeNotice(h.state, '200');
  const first = h.gateway();
  await h.pass(first);
  t.mock.timers.tick(30_000);
  await first.stop();
  const restarted = h.gateway(h.reopen());
  const secret = path.join(h.dir, 'discord.secret');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  restarted.registerApplicationCommand = async () => {};
  restarted.recoverTransport = async () => ({ ready: true, state: 'ready' });
  await restarted.start(secret);
  t.mock.timers.tick(0);
  await settleNotices(restarted);
  assert.equal(h.notices.length, 1);
  t.mock.timers.tick(29_999);
  assert.equal(h.notices.length, 1);
  t.mock.timers.tick(1);
  await settleNotices(restarted);
  assert.deepEqual(h.notices.map(notice => notice.nonce), Array(2).fill(h.notices[0].nonce));
});

test('a failed notice read leaves its own retry scheduled while the other notice can post', async t => {
  const h = harness(t, {}, ['200', '201'], () => Date.now() === START ? 403 : 200);
  makeNotice(h.state, '200', true);
  makeNotice(h.state, '201');
  const gateway = h.gateway();
  const lines = [];
  gateway.logger = line => lines.push(line);
  await h.pass(gateway);
  assert.deepEqual([h.notices.length, h.failureNotices().length], [2, 1]);
  const read = h.state.listOwedFailureNotices;
  h.state.listOwedFailureNotices = () => { throw new Error('fixture store read failed'); };
  t.mock.timers.tick(60_000);
  await settleNotices(gateway);
  assert.match(lines.join('\n'), /fixture store read failed/);
  assert.deepEqual([h.notices.length, h.failureNotices().length], [3, 1]);
  h.state.listOwedFailureNotices = read;
  t.mock.timers.tick(60_000);
  await settleNotices(gateway);
  assert.deepEqual([h.notices.length, h.failureNotices().length], [4, 2]);
});

test('stop cancels a due notice and does not spend another try', async t => {
  const h = harness(t, {}, ['200'], () => 403);
  makeNotice(h.state, '200');
  const gateway = h.gateway();
  await h.pass(gateway);
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const set = t.mock.method(globalThis, 'setTimeout');
  gateway.notSubmittedFollowUp.schedule.arm(Date.now() + 42_001);
  const timer = set.mock.calls.find(call => call.arguments[1] === 42_001)?.result;
  assert.ok(timer, 'the notice timer was armed');
  const stop = gateway.stop();
  assert.equal(clear.mock.calls.filter(call => call.arguments[0] === timer).length, 1, 'stop clears the armed notice timer');
  t.mock.timers.tick(60_000);
  await stop;
  assert.equal(h.notices.length, 1);
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 1);
});

const connectionEvents = {
  reconnecting: gateway => gateway.boundReconnecting(0),
  ready: gateway => gateway.boundShardReady(0),
  resume: gateway => gateway.boundResume()
};

for (const { during, after, intakeInterrupted = false } of [
  { during: [] },
  { during: ['reconnecting', 'ready'] },
  { during: ['reconnecting', 'resume'] },
  { during: ['reconnecting', 'ready'], intakeInterrupted: true },
  { during: ['reconnecting', 'resume'], intakeInterrupted: true },
  { during: ['ready', 'reconnecting'], after: 'resume' },
  { during: ['resume', 'reconnecting'], after: 'ready' }
]) {
  const timing = intakeInterrupted ? ' during intake' : '';
  test(`startup notice readiness: ${during.join(', ') || 'no shard events'}${timing}${after ? `, then ${after} after start` : ''}`, async t => {
    const h = harness(t, {}, ['200']);
    makeNotice(h.state, '200');
    const gateway = h.gateway(h.state, { started: false });
    const counts = () => [h.notices.length, h.state.listUncertainHolds('200')[0].noticeAttempts];
    const wake = async () => {
      gateway.notSubmittedFollowUp.noteUncertain(h.state.getMessage('200'));
      t.mock.timers.tick(0);
      await settleNotices(gateway);
    };
    const secret = path.join(h.dir, 'discord.secret');
    fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    const deliverEvents = async () => {
      for (const event of during) await connectionEvents[event](gateway);
      await wake();
    };
    gateway.registerApplicationCommand = intakeInterrupted ? async () => {} : deliverEvents;
    const connected = { ready: true, state: 'ready' };
    const reconnect = Promise.withResolvers();
    let reconnectEntered = false;
    gateway.recoverTransport = async reason => {
      if (reason === 'reconnect') {
        reconnectEntered = true;
        return reconnect.promise;
      }
      if (!intakeInterrupted) return connected;
      await deliverEvents();
      return { ready: false, state: 'stopped' };
    };

    try {
      await gateway.start(secret);
      assert.deepEqual(counts(), [0, 0], 'startup must finish before spending a try');
      const needsReconnect = Boolean(after) || intakeInterrupted;
      assert.equal(gateway.transportReady, !needsReconnect);
      if (after) {
        await wake();
        assert.deepEqual(counts(), [0, 0], 'the Gateway is still disconnected');
        connectionEvents[after](gateway);
      }
      if (needsReconnect) {
        const recovery = gateway.reconnectPromise;
        await until(() => reconnectEntered, 'reconnect recovery to start');
        await wake();
        assert.deepEqual(counts(), [0, 0], 'reconnect recovery must finish before spending a try');
        reconnect.resolve(connected);
        await recovery;
      }
      t.mock.timers.tick(0);
      await settleNotices(gateway);
      assert.deepEqual(counts(), [1, 1], 'the ready Gateway must post exactly one notice without another shard event');
    } finally {
      reconnect.resolve(connected);
    }
  });
}

test('a disconnected Gateway parks its notice, then sends after reconnect', async t => {
  const h = harness(t, {}, ['200'], attempt => attempt === 1 ? 403 : 200);
  makeNotice(h.state, '200');
  const gateway = h.gateway();
  await h.pass(gateway);
  t.mock.timers.tick(30_000);
  gateway.pauseConnection('fixture disconnect');
  t.mock.timers.tick(30_000);
  await settleNotices(gateway);
  assert.equal(h.notices.length, 1);
  gateway.recoverTransport = async () => ({ ready: false, state: 'gap' });
  await gateway.beginReconnectRecovery('fixture reconnect');
  await settleNotices(gateway);
  assert.equal(h.notices.length, 2);
});

test('stopping during a due route lookup refunds its reservation and makes no post', async t => {
  const h = harness(t, {}, []);
  h.state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: 'guild-1', adoptionCutoff: '100' }, h.state.getBinding(CHANNEL));
  h.state.markThreadBoundary(THREAD, THREAD_STATES.READY);
  assert.equal(h.state.acceptDiscordMessage({ id: '200', channelId: THREAD, guildId: 'guild-1', authorId: 'operator-1',
    isBot: false, content: 'held' }, { ready: true }).accepted, true);
  makeNotice(h.state, '200');
  const gateway = h.gateway();
  const fetch = gateway.client.channels.fetch;
  let release;
  const loading = new Promise(resolve => { release = resolve; });
  gateway.client.channels.fetch = async id => { await loading; return fetch(id); };
  gateway.notSubmittedFollowUp.noteUncertain(h.state.getMessage('200'));
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 1);
  const stop = gateway.stop();
  release();
  await stop;
  assert.deepEqual(h.notices, []);
  assert.equal(h.state.listUncertainHolds('200')[0].noticeAttempts, 0);
});

for (const transition of ['binding changes', 'hold ends']) {
  test(`a waiting notice ends stale when the ${transition}`, async t => {
    const h = harness(t, {}, ['200'], () => 403);
    makeNotice(h.state, '200');
    const gateway = h.gateway();
    await h.pass(gateway);
    if (transition === 'hold ends') h.state.reconcileUncertain('200', 'submitted');
    else h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run(CHANNEL);
    t.mock.timers.tick(60_000);
    await settleNotices(gateway);
    assert.equal(h.notices.length, 1);
    const latest = h.state.db.prepare("SELECT detail FROM receipts WHERE discord_id='200' AND kind='uncertain-notice-outcome' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(latest.detail).outcome, 'stale');
  });
}

test('all 50 notices reach one destination after its rate limit', async t => {
  const arrival = [];
  const h = harness(t, {}, Array.from({ length: 50 }, (_, index) => String(200 + index)), attempt => {
    arrival.push(Date.now() - START);
    return attempt === 1 ? 429 : Date.now() < START + 60_000 ? 429 : 200;
  });
  for (let id = 200; id < 250; id++) makeNotice(h.state, String(id));
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.deepEqual(arrival, [0]);
  t.mock.timers.tick(60_000);
  await settleNotices(gateway);
  assert.equal(arrival.length, 51);
  assert.ok(arrival.slice(1).every(at => at === 60_000));
  assert.equal(h.state.listUncertainHolds().filter(hold => hold.noticeOutcome === 'sent' && hold.noticeAttempts === 1).length, 50);
});

test('a global rate limit also holds an owed notice for another channel', async t => {
  const h = harness(t, {}, ['200'], attempt => attempt === 1 ? 'global' : 200);
  const gateway = h.gateway();
  makeNotice(h.state, '200');
  await h.pass(gateway);
  h.state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: 'guild-1', adoptionCutoff: '100' }, h.state.getBinding(CHANNEL));
  h.state.markThreadBoundary(THREAD, THREAD_STATES.READY);
  assert.equal(h.state.acceptDiscordMessage({ id: '201', channelId: THREAD, guildId: 'guild-1', authorId: 'operator-1',
    isBot: false, content: 'held' }, { ready: true }).accepted, true);
  makeNotice(h.state, '201');
  await h.pass(gateway);
  assert.deepEqual(h.notices.map(notice => notice.channelId), [CHANNEL]);
  t.mock.timers.tick(60_000);
  await settleNotices(gateway);
  assert.deepEqual(h.notices.map(notice => notice.channelId).sort(), [CHANNEL, CHANNEL, THREAD]);
});

test('restart retries a hold notice reserved before the previous Gateway stopped', async t => {
  const h = harness(t, {});
  assert.equal(h.state.claimDispatch('200').claimed, true);
  h.state.markUncertain('200', new Error('delivery interrupted'));
  h.state.receipt('200', 'uncertain-notice-attempt', { uncertain: true, nonce: 'previous-release-nonce' });
  const gateway = h.gateway(h.reopen());
  await h.pass(gateway);
  await h.pass(gateway);
  assert.deepEqual(h.notices.map(notice => notice.nonce), ['previous-release-nonce']);
  assert.deepEqual(h.noticeHistoryReads, [`/api/v10/channels/${CHANNEL}/messages`]);
  assert.deepEqual([h.posted('200'), h.posted('201')], [[], []]);
});

test('five refused notice attempts leave the message held and visible in status', async t => {
  const h = harness(t, { 200: [503] }, ['200', '201'], () => 403);
  const gateway = h.gateway();
  await h.pass(gateway);
  for (const wait of [60_000, 600_000, 3_600_000, 86_400_000]) {
    t.mock.timers.tick(wait - 1);
    const previous = h.notices.length;
    await h.pass(gateway);
    assert.equal(h.notices.length, previous);
    t.mock.timers.tick(1);
    await settleNotices(gateway);
    assert.equal(h.notices.length, previous + 1);
  }
  t.mock.timers.tick(86_400_000);
  await h.pass(gateway);
  assert.deepEqual(h.notices.map(notice => notice.nonce), Array(5).fill(h.notices[0].nonce));
  assert.deepEqual([h.posted('200'), h.posted('201')], [[0], []]);
  assert.deepEqual(h.state.listUncertainHolds().map(({ messageId, noticeAttempts, noticeOutcome }) => [messageId, noticeAttempts, noticeOutcome]),
    [['200', 5, 'not_sent']]);
});

test('a notice cannot post for an earlier hold after a new hold starts during thread lookup', async t => {
  const h = harness(t, {}, []);
  const binding = h.state.getBinding(CHANNEL);
  h.state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: 'guild-1', adoptionCutoff: '100' }, binding);
  h.state.setThreadBaseline(THREAD, '1000', binding);
  h.state.markThreadBoundary(THREAD, THREAD_STATES.READY, 'fixture adopted', null, null, binding);
  const id = '300';
  assert.equal(h.state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: THREAD, authorId: 'operator-1', isBot: false, content: 'in a thread' }, { ready: true }).accepted, true);
  const hold = () => {
    assert.equal(h.state.claimDispatch(id).claimed, true);
    h.state.markUncertain(id, new Error('listener receipt unknown'));
  };
  hold();
  const first = h.state.beginNotSubmittedNotice(id, { uncertain: true });
  const gateway = h.gateway();
  const fetchChannel = gateway.client.channels.fetch;
  gateway.client.channels.fetch = async channelId => {
    assert.equal(channelId, THREAD);
    h.state.reconcileUncertain(id, 'not_submitted');
    hold();
    return fetchChannel(channelId);
  };
  await assert.rejects(gateway.sendTransportReceipt(h.state.getMessage(id), {
    uncertain: true, holdId: first.holdId, nonce: first.nonce, content: 'old hold', reply: { messageReference: id }
  }), /uncertain delivery has settled/);
  assert.deepEqual(h.notices, []);
  gateway.client.channels.fetch = fetchChannel;
  await h.pass(gateway);
  assert.deepEqual(h.notices.map(notice => notice.message_reference?.message_id), [id]);
  assert.notEqual(h.notices[0].nonce, first.nonce);
});

test('the parent cannot be unbound or rebound while the message waits, and the retry still runs', async t => {
  const h = harness(t, { 200: [400] });
  const gateway = h.gateway();
  await h.pass(gateway);
  const binding = h.state.getBinding(CHANNEL);
  assert.throws(() => h.state.unbind(CHANNEL), /cannot unbind while work is unresolved/);
  assert.throws(() => h.state.rebind({ ...binding, generation: binding.generation + 1 }), /cannot rebind while work drains/);
  await advanceUntil(t, () => stateOf(h, '200') === MESSAGE_STATES.SUBMITTED, 'the retry');
  assert.deepEqual(h.posted('200'), [0, 1000]);
});

test('a thread deleted during the wait settles its message, and the timer sends nothing', async t => {
  const h = harness(t, { 300: [409] }, []);
  const binding = h.state.setBindingReadiness(CHANNEL, READINESS.READY, 'fixture ready', h.state.getBinding(CHANNEL));
  h.state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: 'guild-1', adoptionCutoff: '100' }, binding);
  h.state.setThreadBaseline(THREAD, '1000', binding);
  h.state.markThreadBoundary(THREAD, THREAD_STATES.READY, 'fixture adopted', null, null, binding);
  assert.equal(h.state.acceptDiscordMessage({ id: '300', guildId: 'guild-1', channelId: THREAD, authorId: 'operator-1', isBot: false, content: 'in the thread' }, { ready: true }).accepted, true);
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.deepEqual(h.posted('300'), [0]);
  h.state.retireDeletedThread(THREAD);
  assert.equal(stateOf(h, '300'), MESSAGE_STATES.REPLY_FAILED);
  t.mock.timers.tick(5_000);
  await pause(20);
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(h.posted('300'), [0]);
});
