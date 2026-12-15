'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { CodexProvider, dispatchAndObserve } = require('../src/native');
const { AuthorizationError, BindingError, COURIER_RECEIPT_KINDS, DISPATCH_FAILED_NOTICE_RECEIPTS, MESSAGE_STATES, NATIVE_ACK_RECEIPT, NOT_SUBMITTED_NOTICE_RECEIPTS,
  READINESS, StaleGenerationError, StateCorruptError, SurfaceState } = require('../src/state');
const { FAILED_NOTICE_TRIES } = require('../src/state/transport-receipts');
const { CLAUDE_ID, CLI_PATH, CODEX_ID, fixture } = require('./surface-fixtures');
const { createWatcherFixture } = require('./helpers/watcher-retired-recovery.cjs');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { consumerFor, fixture: courierFixture, humanMessage } = require('./courier-route-fixture');

const SECOND_ID = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
const THIRD_ID = '7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d';
const START = Date.parse('2026-12-04T12:00:00.000Z');
const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');
const KEY = 'not-submitted 200';
const NO_ANSWER = 'Codex app server did not reply within 30000 ms';
const OVERSIZED = 'Codex app server sent an oversized line';
const RETRY_NOTICE = `A delivery attempt for this message got no answer: ${NO_ANSWER}. The Gateway will retry it on its own.`;
const OVERSIZED_NOTICE = `A delivery attempt for this message did not go through: ${OVERSIZED}. It will be tried again when the Gateway restarts or its connection recovers.`;

const QUEUE_REFUSED = 'Codex thread/queue/add failed (-32600): thread/queue/add requires experimentalApi capability';
const FAILED_NOTICE = `This message was not delivered: ${QUEUE_REFUSED}. It will not be tried again. Send it again to retry.`;
const noAnswer = () => ({ status: 'not_submitted', error: new Error(NO_ANSWER), noAnswer: true });
const oversized = () => ({ status: 'not_submitted', error: new Error(OVERSIZED) });
const refusal = () => ({ status: 'not_submitted', error: new Error(QUEUE_REFUSED), refused: true });
const uncertain = () => ({ status: 'uncertain', error: new Error('Codex app server closed before replying') });
const submitted = () => ({ status: 'submitted' });
const isFailureNotice = entry => entry.content.startsWith('This message was not delivered');
const failedNotices = h => h.sends.filter(isFailureNotice);
const failureOutcomes = (h, id = '200') => h.state.listReceiptsOfKind(DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME)
  .filter(row => row.discord_id === id).map(row => JSON.parse(row.detail));

// Notices go out through the bot token send, which a stored row needs. `answer(try)` decides each failure notice post:
// 'ok', 503, or 'hang' until the post is aborted.
function restNotices(t, answer = () => 'ok') {
  const posts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    const post = JSON.parse(request.body);
    posts.push(post);
    const result = isFailureNotice(post) ? answer(posts.filter(isFailureNotice).length) : 'ok';
    if (result === 503) return { ok: false, status: 503 };
    if (result === 'hang') {
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
    return { ok: true, status: 200, json: async () => ({ id: `post-${posts.length}` }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return posts;
}

function withToken(gateway) {
  gateway.discordToken = 'fake-token';
  gateway.client.rest = {};
  return gateway;
}

function failedHeld(h, id = '200') {
  h.state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
  assert.equal(h.state.claimDispatch(id).claimed, true);
  assert.equal(h.state.markDispatchFailed(id, new Error(QUEUE_REFUSED)).state, MESSAGE_STATES.DISPATCH_FAILED);
}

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
    t.mock.timers.tick(1000);
    await pause();
  }
}

async function advanceMinutes(t, minutes) {
  for (let minute = 0; minute < minutes; minute += 1) {
    t.mock.timers.tick(60_000);
    await pause(20);
  }
}

function appServerPids(home) {
  const logPath = path.join(home, 'fake-codex.jsonl');
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).pid).filter(Boolean);
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function submittedOrder(state) {
  return state.listReceiptsOfKind('submitted').map(row => row.discord_id);
}

function harness(t, { run = null, realCodex = false, claudeOutcome = null, rootOutsideSessions = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const { dir, db, state } = fixture();
  const home = path.join(dir, '.codex');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  for (const [channelId, nativeId] of [['channel-codex', CODEX_ID], ['channel-second', SECOND_ID]]) {
    state.bind({ channelId, guildId: 'guild-1', provider: 'codex', nativeId, workspace: dir }, { intakeCutoff: '100' });
    state.markIntakeBoundary(channelId, 'ready');
  }
  if (claudeOutcome) {
    state.bind({ channelId: 'channel-claude', guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir, endpoint: path.join(dir, 'claude.sock') }, { intakeCutoff: '100' });
    state.markIntakeBoundary('channel-claude', 'ready');
  }
  const command = path.join(dir, 'codex');
  if (realCodex) fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  const sends = [];
  const channels = new Map();
  const channelFor = id => {
    if (!channels.has(id)) {
      channels.set(id, {
        id,
        guildId: 'guild-1',
        async send(payload) {
          sends.push({ channelId: id, ...payload });
          if (h.failNotice && payload.content.startsWith('A delivery attempt')) throw h.failNotice;
          return { id: `sent-${sends.length}` };
        }
      });
    }
    return channels.get(id);
  };
  const client = { user: { id: 'bot-1' }, channels: { fetch: async id => channelFor(id) }, on() {}, off() {}, async destroy() {} };
  const calls = [];
  const provider = new CodexProvider({
    command,
    root: rootOutsideSessions ? dir : path.join(home, 'sessions'),
    ...(run ? { run: (_command, submission) => { calls.push(submission.threadId); return run(calls.length, submission); } } : {})
  });
  const gateways = [];
  const states = [state];
  const makeGateway = (currentState = state) => {
    const gateway = new DiscordGateway({
      state: currentState,
      client,
      providers: {
        codex: { dispatch: (message, options) => provider.dispatch(message, options), observe: async () => ({ text: 'answer' }) },
        ...(claudeOutcome ? { claude: { dispatch: async () => { calls.push('claude'); return claudeOutcome(); }, observe: async () => ({ text: 'answer' }) } } : {})
      }
    });
    gateway.ready = true;
    gateway.started = true;
    gateway.transportReady = true;
    gateways.push(gateway);
    return gateway;
  };
  t.after(async () => {
    // A child that closes later clears its kill timer on the next test's mocked clock, removing an unrelated timer there.
    if (realCodex) {
      await until(() => !appServerPids(home).some(running), 'the app servers to exit', 20_000);
      await pause(50);
    }
    t.mock.timers.reset();
    for (const gateway of gateways) await gateway.stop().catch(() => {});
    for (const opened of states) { try { opened.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const h = {
    dir, db, home, state, calls, sends, makeGateway, failNotice: null,
    live: (id, channelId = 'channel-codex') => ({
      id, guildId: 'guild-1', channelId, content: `message ${id}`, author: { id: 'operator-1', bot: false },
      channel: channelFor(channelId), react: async () => {}
    }),
    reopen: () => {
      const reopened = new SurfaceState(db);
      states.push(reopened);
      return reopened;
    },
    notices: () => sends.filter(entry => entry.content.startsWith('A delivery attempt')),
    noticeRows: (current, kind) => current.listReceiptsOfKind(kind).filter(row => row.discord_id === '200')
  };
  h.gateway = makeGateway();
  return h;
}

async function failOnce(h, id = '200') {
  const result = await h.gateway.consumer.handleMessage(h.live(id));
  assert.equal(result.status, 'not_submitted');
  await pause(20);
  return result;
}

async function standsDown(t, h) {
  let idle = false;
  h.gateway.recoveryHandoff.idle().then(() => { idle = true; });
  await advanceUntil(t, () => idle, 'the timer to stand down');
  await advanceMinutes(t, 10);
}

for (const phase of ['running', 'starting', 'stopping']) {
  test(`one-off retry reply while the Gateway is ${phase}`, async t => {
    const first = Promise.withResolvers();
    const h = harness(t, { run: async attempt => attempt === 1 ? first.promise : submitted() });
    const { gateway, state } = h;
    const source = h.live('200');
    const posts = restNotices(t);
    const retryReplies = () => posts.filter(post => post.message_reference?.message_id === source.id);
    gateway.client.rest = {};
    gateway.client.login = async () => {};
    gateway.providers.codex.observe = async () => ({ stopped: true });
    const restoreRoutes = async () => {
      for (const binding of state.listBindings()) state.markIntakeBoundary(binding.channelId, READINESS.READY);
      return { ready: true, state: READINESS.READY };
    };
    gateway.recoverInbound = restoreRoutes;
    const secret = path.join(h.dir, 'discord.env');
    fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });

    if (phase === 'starting') {
      gateway.registerApplicationCommand = async () => {
        gateway.boundReconnecting(0);
        await restoreRoutes();
        state.acceptDiscordMessage({ id: source.id, channelId: source.channelId, guildId: source.guildId,
          authorId: source.author.id, isBot: false, content: source.content }, { ready: true });
        await gateway.consumer.processAccepted(source, null, { awaitDispatchOutcome: true });
      };
    } else {
      gateway.registerApplicationCommand = async () => {};
      await gateway.start(secret);
      gateway.boundMessage(source);
    }
    const start = phase === 'starting' ? gateway.start(secret) : null;
    let stop;
    try {
      await until(() => h.calls.length === 1, 'native dispatch to reach the provider');
      if (phase !== 'starting') gateway.boundDisconnect({}, 1006);
      assert.equal(gateway.transportReady, false);
      if (phase === 'starting') assert.equal(gateway.starting, true);
      if (phase === 'stopping') stop = gateway.stop();
    } finally {
      first.resolve(noAnswer());
    }
    await start;
    await stop;
    if (phase === 'starting') assert.equal(state.getBinding(source.channelId).readiness, READINESS.RECOVERING);
    await gateway.consumer.waitForNativeWork();
    await Promise.all([...gateway.inFlight]);
    const attempts = () => h.noticeRows(state, NOT_SUBMITTED_NOTICE_RECEIPTS.ATTEMPT).length;
    if (phase === 'stopping') {
      assert.deepEqual([retryReplies().length, attempts()], [0, 0]);
      return;
    }

    assert.deepEqual(retryReplies().map(post => post.content), [RETRY_NOTICE]);
    assert.equal(attempts(), 1);
    t.mock.timers.tick(1_000);
    await gateway.boundShardReady(0);
    await gateway.reconnectPromise;
    await gateway.consumer.waitForNativeWork();
    await Promise.all([...gateway.inFlight]);
    assert.equal(state.getMessage(source.id).state, MESSAGE_STATES.SUBMITTED);
    assert.equal(h.calls.length, 2);
    assert.deepEqual([retryReplies().length, attempts()], [1, 1]);
  });
}

test('a no-answer delivery to a real app server posts one notice and is delivered by the timer alone', async t => {
  const h = harness(t, { realCodex: true });
  fs.writeFileSync(path.join(h.home, 'fake-codex-mode'), 'hang-before-init');
  const logPath = path.join(h.home, 'fake-codex.jsonl');
  const entries = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const launches = () => entries().filter(entry => entry.argv).length;
  const queued = () => entries().filter(entry => entry.request?.method === 'thread/queue/add').length;
  const handled = h.gateway.consumer.handleMessage(h.live('200'));
  await until(() => launches() === 1, 'the first app server launch');
  t.mock.timers.tick(30_000);
  assert.equal((await handled).status, 'not_submitted');
  await until(() => h.notices().length === 1, 'the notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.state.getBinding('channel-codex').readiness, READINESS.READY);
  const [notice] = h.notices();
  assert.equal(notice.content, RETRY_NOTICE);
  assert.deepEqual(notice.allowedMentions, { parse: [], repliedUser: false });
  assert.deepEqual(notice.reply, { messageReference: '200', failIfNotExists: false });
  fs.writeFileSync(path.join(h.home, 'fake-codex-mode'), 'ok');
  t.mock.timers.tick(1000);
  await until(() => queued() === 1, 'the timed retry queue request');
  await until(() => h.state.getMessage('200').state !== MESSAGE_STATES.DISPATCHING, 'the retry outcome');
  assert.notEqual(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(launches(), 2);
  assert.equal(h.notices().length, 1);
});

test('one notice per message across repeated failures and a restart', async t => {
  const h = harness(t, { run: async () => noAnswer() });
  await failOnce(h);
  await until(() => h.notices().length === 1, 'the notice');
  await advanceUntil(t, () => h.calls.length >= 4, 'timed retries');
  await h.gateway.stop();
  const restarted = h.makeGateway(h.reopen());
  await restarted.reconcilePending(new Date(Date.now() + 1000).toISOString());
  // The pass returns at its dispatch outcome; a real clock cannot fire the next one second gap before its work settles.
  await restarted.consumer.waitForNativeWork();
  const afterRestart = h.calls.length;
  await advanceUntil(t, () => h.calls.length >= afterRestart + 2, 'timed retries after the restart');
  await pause(20);
  assert.equal(h.notices().length, 1);
  assert.equal(h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.ATTEMPT).length, 1);
  assert.equal(h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME).length, 1);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
});

test('a notice that fails to send is not posted again and does not hold the retry', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => (++attempt < 3 ? noAnswer() : submitted()) });
  h.failNotice = Object.assign(new Error('Discord rejected the notice'), { status: 403 });
  await failOnce(h);
  await until(() => h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME).length === 1, 'the notice outcome');
  assert.equal(JSON.parse(h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME)[0].detail).outcome, 'rejected');
  await advanceUntil(t, () => submittedOrder(h.state).includes('200'), 'the delivering retry');
  assert.equal(h.calls.length, 3);
  assert.equal(h.notices().length, 1);
});

test('an oversized line gets the restart notice and no timed retry', async t => {
  const h = harness(t, { run: async () => oversized() });
  await failOnce(h);
  await until(() => h.notices().length === 1, 'the notice');
  assert.equal(h.notices()[0].content, OVERSIZED_NOTICE);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), false);
  await advanceMinutes(t, 10);
  assert.equal(h.calls.length, 1);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
});

test('a message the app server refuses ends failed with one notice, and the next message in its session is delivered', async t => {
  const h = harness(t, { realCodex: true });
  const setMode = mode => fs.writeFileSync(path.join(h.home, 'fake-codex-mode'), mode);
  const logPath = path.join(h.home, 'fake-codex.jsonl');
  const queued = () => fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
    .filter(line => JSON.parse(line).request?.method === 'thread/queue/add').length;
  setMode('error-32600');
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  setMode('ok');
  const next = h.gateway.consumer.handleMessage(h.live('201'));
  await until(() => submittedOrder(h.state).includes('201'), 'the next message in the session to be delivered');
  await next;
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await h.gateway.consumer.waitForNativeWork();
  await until(() => failedNotices(h).length === 1, 'the failure notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), false);
  assert.equal(queued(), 2);
  assert.deepEqual(submittedOrder(h.state), ['201']);
  const [notice] = failedNotices(h);
  assert.equal(notice.content, FAILED_NOTICE);
  assert.deepEqual(notice.reply, { messageReference: '200', failIfNotExists: false });
  assert.equal(h.notices().length, 0);
});

// A timed retry sends from the stored row, which has no channel object, so only the bot token send reaches Discord.
test('a timed retry the app server refuses ends the message with its own notice and releases the session', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [noAnswer, refusal][attempt++]?.() || submitted() });
  const posts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    posts.push(JSON.parse(request.body));
    return { ok: true, status: 200, json: async () => ({ id: `post-${posts.length}` }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  h.gateway.discordToken = 'fake-token';
  h.gateway.client.rest = {};
  await failOnce(h);
  const next = h.gateway.consumer.handleMessage(h.live('201'));
  await advanceUntil(t, () => submittedOrder(h.state).includes('201'), 'the next message in the session to be delivered');
  await next;
  await standsDown(t, h);
  await until(() => posts.some(post => post.content === FAILED_NOTICE), 'the failure notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.calls.length, 3);
  const notices = posts.filter(post => post.message_reference?.message_id === '200');
  assert.deepEqual(notices.map(post => post.content), [RETRY_NOTICE, FAILED_NOTICE]);
  assert.notEqual(notices[0].nonce, notices[1].nonce);
});

test('a recovery pass that meets a refusal goes on to deliver the next message in that session', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [refusal][attempt++]?.() || submitted() });
  for (const id of ['200', '201']) {
    h.state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: `held ${id}` }, { ready: true });
  }
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await h.gateway.consumer.waitForNativeWork();
  await until(() => failedNotices(h).length === 1, 'the failure notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.deepEqual(submittedOrder(h.state), ['201']);
  assert.equal(h.calls.length, 2);
  // A later pass, as a restart or reconnect runs, does not try the refused message again.
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await h.gateway.consumer.waitForNativeWork();
  assert.equal(h.calls.length, 2);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
});

test('a refusal while the Gateway stops leaves the message for the next start, which fails it with its notice', async t => {
  let attempt = 0;
  const h = harness(t, {
    run: async () => {
      attempt += 1;
      if (attempt === 1) h.gateway.stopping = true;
      return refusal();
    }
  });
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await pause(20);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(failedNotices(h).length, 0);
  const restarted = h.makeGateway(h.reopen());
  await restarted.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await restarted.consumer.waitForNativeWork();
  await until(() => failedNotices(h).length === 1, 'the failure notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.calls.length, 2);
});

const nextPass = gateway => gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());

test('a failure notice whose post fails is posted at its deadline with the same text and nonce', async t => {
  const h = harness(t, { run: async () => refusal() });
  const posts = restNotices(t, tried => (tried === 1 ? 503 : 'ok'));
  withToken(h.gateway);
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await until(() => failureOutcomes(h).length === 1, 'the first try to be recorded');
  assert.equal(failureOutcomes(h)[0].outcome, 'unknown');
  await nextPass(h.gateway);
  assert.equal(posts.filter(isFailureNotice).length, 1);
  t.mock.timers.tick(60_000);
  await until(() => failureOutcomes(h).length === 2, 'the second try to be recorded');
  const notices = posts.filter(isFailureNotice);
  assert.deepEqual(notices.map(post => post.content), [FAILED_NOTICE, FAILED_NOTICE]);
  assert.equal(notices[1].nonce, notices[0].nonce);
  assert.equal(failureOutcomes(h)[1].outcome, 'sent');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.calls.length, 1);
});

test('a stop during the failure notice post leaves its deadline for the next start', async t => {
  const h = harness(t, { run: async () => refusal() });
  const posts = restNotices(t, tried => (tried === 1 ? 'hang' : 'ok'));
  withToken(h.gateway);
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await until(() => posts.some(isFailureNotice), 'the notice post to start');
  await nextPass(h.gateway);
  assert.equal(posts.filter(isFailureNotice).length, 1);
  await h.gateway.stop();
  assert.deepEqual(failureOutcomes(h).map(outcome => outcome.outcome), ['unknown']);
  const restarted = withToken(h.makeGateway(h.reopen()));
  await nextPass(restarted);
  assert.equal(posts.filter(isFailureNotice).length, 1);
  t.mock.timers.tick(60_000);
  await until(() => failureOutcomes(h).length === 2, 'the notice from the next start');
  assert.equal(failureOutcomes(h)[1].outcome, 'sent');
  const notices = posts.filter(isFailureNotice);
  assert.equal(notices.length, 2);
  assert.equal(notices[1].nonce, notices[0].nonce);
  assert.equal(h.calls.length, 1);
});

test('a refusal written just before a crash gets its notice from the next start and is not dispatched again', async t => {
  const h = harness(t, { run: async () => submitted() });
  failedHeld(h);
  const posts = restNotices(t);
  const restarted = withToken(h.makeGateway(h.reopen()));
  await nextPass(restarted);
  await until(() => failureOutcomes(h).length === 1, 'the notice from the next start');
  assert.deepEqual(posts.filter(isFailureNotice).map(post => post.content), [FAILED_NOTICE]);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.calls.length, 0);
});

test('a failure notice recorded sent is not posted again by later passes', async t => {
  const h = harness(t, { run: async () => refusal() });
  const posts = restNotices(t);
  withToken(h.gateway);
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await until(() => failureOutcomes(h).length === 1, 'the notice');
  await nextPass(h.gateway);
  await nextPass(withToken(h.makeGateway(h.reopen())));
  await pause(20);
  assert.equal(posts.filter(isFailureNotice).length, 1);
  assert.equal(h.calls.length, 1);
});

test('a failure notice gets a bounded number of tries, then none, and its message stays failed', t => {
  const h = harness(t);
  failedHeld(h);
  for (let tried = 1; tried <= FAILED_NOTICE_TRIES; tried += 1) {
    assert.deepEqual(h.state.listOwedFailureNotices().map(message => message.id), ['200']);
    const started = h.state.beginNotSubmittedNotice('200', { failed: true });
    assert.equal(started.try, tried);
    assert.deepEqual(h.state.recordNotSubmittedNoticeOutcome('200', 'unknown', {
      failed: true, try: tried, attemptId: started.attemptId
    }), { dueAt: started.dueAt });
    if (started.dueAt) t.mock.timers.tick(started.dueAt - Date.now());
  }
  assert.deepEqual(h.state.listOwedFailureNotices(), []);
  assert.equal(h.state.beginNotSubmittedNotice('200', { failed: true }).started, false);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
});

test('a session root the Gateway rejects before it starts the app server ends the message failed with its notice', async t => {
  const h = harness(t, { rootOutsideSessions: true });
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await until(() => failedNotices(h).length === 1, 'the failure notice');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.notices().length, 0);
  assert.equal(fs.existsSync(path.join(h.home, 'fake-codex.jsonl')), false);
});

// The same guards a not-submitted mark has: a forward claim or a native acknowledgment means the message may have arrived.
for (const [label, prepare, expected] of [
  ['a courier forward claim leaves it uncertain', state => { state.hasCourierForwardClaim = () => true; }, MESSAGE_STATES.UNCERTAIN],
  ['a native acknowledgment marks it submitted', state => state.receipt('200', NATIVE_ACK_RECEIPT,
    { provider: 'codex', nativeId: CODEX_ID, generation: state.getMessage('200').generation }), MESSAGE_STATES.SUBMITTED]
]) {
  test(`a refusal after ${label}`, t => {
    const h = harness(t);
    h.state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
    assert.equal(h.state.claimDispatch('200').claimed, true);
    prepare(h.state);
    assert.equal(h.state.markDispatchFailed('200', new Error(QUEUE_REFUSED)).state, expected);
  });
}

test('a refusal after an attempt that may have queued the message leaves it uncertain and sends no failure notice', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [uncertain, refusal][attempt++]?.() || submitted() });
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'uncertain');
  h.state.reconcileUncertain('200', 'not_submitted');
  await reconnectAttempt(h, 2);
  await pause(20);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  assert.equal(failedNotices(h).length, 0);
});

const recoverMessage = (h, resolution) => spawnSync(process.execPath, [CLI_PATH, 'recover', '--state-dir', h.dir, '--db', h.db,
  '--message-id', '200', '--resolution', resolution], { encoding: 'utf8', timeout: 20_000 });

test('manual failure refuses a delivered notification before the session writes a transcript or acknowledgment', async t => {
  let received = false;
  const h = harness(t, { claudeOutcome: async () => {
    received = true;
    return uncertain();
  } });
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200', 'channel-claude'))).status, 'uncertain');
  assert.equal(received, true);
  assert.equal(h.state.hasNativeAcknowledgment(h.state.getMessage('200')), false);
  const result = recoverMessage(h, 'failed');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /delivery is still uncertain/);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
});

test('a later refusal does not permit manual failure after an uncertain attempt', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [uncertain, refusal][attempt++]?.() || submitted() });
  const posts = restNotices(t);
  withToken(h.gateway);
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'uncertain');
  h.state.reconcileUncertain('200', 'not_submitted');
  await reconnectAttempt(h, 2);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  const result = recoverMessage(h, 'failed');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /delivery is still uncertain/);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual(posts.filter(isFailureNotice), []);
  assert.equal(h.calls.length, 2);
});

// A message whose attempt is still running, that its session acknowledged, or that a courier forwarded may have arrived.
for (const [label, prepare, refusalPattern, kept] of [
  ['a message whose attempt is still running', () => {}, /message is not uncertain/, MESSAGE_STATES.DISPATCHING],
  ['a natively acknowledged message', state => state.receipt('200', NATIVE_ACK_RECEIPT,
    { provider: 'codex', nativeId: CODEX_ID, generation: state.getMessage('200').generation }), /native acknowledgment/, MESSAGE_STATES.UNCERTAIN],
  ['a courier-forwarded message', state => state.receipt('200', COURIER_RECEIPT_KINDS.FORWARD_CLAIM, { attemptId: 'attempt-1' }),
    /courier forwarding claim/, MESSAGE_STATES.UNCERTAIN]
]) {
  test(`the failed resolution refuses ${label}`, t => {
    const h = harness(t);
    h.state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
    assert.equal(h.state.claimDispatch('200').claimed, true);
    if (kept === MESSAGE_STATES.UNCERTAIN) h.state.markUncertain('200', new Error('Codex app server closed before replying'));
    prepare(h.state);
    assert.throws(() => h.state.reconcileUncertain('200', 'failed'), refusalPattern);
    assert.equal(h.state.getMessage('200').state, kept);
    assert.deepEqual(h.state.listOwedFailureNotices(), []);
  });
}

const BINDING_CHANGED = 'the binding changed before the notice was posted';
const cli = (h, ...args) => spawnSync(process.execPath, [CLI_PATH, ...args, '--state-dir', h.dir, '--db', h.db], { encoding: 'utf8', timeout: 20_000 });
const failureAttempts = h => h.noticeRows(h.state, DISPATCH_FAILED_NOTICE_RECEIPTS.ATTEMPT);

test('unbinding a channel before its failure notice posts leaves the notice unsent and status names why', async t => {
  const h = harness(t);
  const posts = restNotices(t);
  withToken(h.gateway);
  failedHeld(h);
  const unbind = cli(h, 'unbind', '--channel-id', 'channel-codex');
  assert.equal(unbind.status, 0, unbind.stderr);
  for (let pass = 0; pass < 3; pass += 1) await nextPass(h.gateway);
  await nextPass(withToken(h.makeGateway(h.reopen())));
  await pause(20);
  assert.deepEqual(posts.filter(isFailureNotice), []);
  assert.deepEqual(h.state.listOwedFailureNotices(), []);
  assert.deepEqual(failureAttempts(h), []);
  assert.deepEqual(failureOutcomes(h), [{ failed: true, outcome: 'stale', reason: BINDING_CHANGED }]);
  const printed = cli(h, 'status');
  assert.equal(printed.status, 0, printed.stderr);
  const [ended] = h.noticeRows(h.state, DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME);
  assert.deepEqual(JSON.parse(printed.stdout).endedFailureNotices, [{ messageId: '200', channelId: 'channel-codex',
    error: h.state.getMessage('200').error, reason: BINDING_CHANGED, endedAt: ended.created_at }]);
});

// Unbind, rebind and handoff each leave the failed message's binding not current, and a recovery pass then owes it nothing.
for (const [change, act] of [
  ['unbound', h => h.state.unbind('channel-codex')],
  ['rebound to another session', h => h.state.rebind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: THIRD_ID, workspace: h.dir })],
  ['handed to a new generation', h => h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('channel-codex')]
]) {
  test(`a failure notice with tries left ends once when its channel is ${change}, counts no try, and is never posted`, async t => {
    const h = harness(t);
    const posts = restNotices(t);
    failedHeld(h);
    for (let tried = 1; tried <= 2; tried += 1) {
      const started = h.state.beginNotSubmittedNotice('200', { failed: true });
      assert.equal(started.started, true);
      assert.deepEqual(h.state.recordNotSubmittedNoticeOutcome('200', 'unknown', {
        failed: true, try: tried, attemptId: started.attemptId
      }), { dueAt: started.dueAt });
      if (tried === 1) t.mock.timers.tick(started.dueAt - Date.now());
    }
    act(h);
    withToken(h.gateway);
    for (let pass = 0; pass < 3; pass += 1) await nextPass(h.gateway);
    await pause(20);
    assert.deepEqual(posts.filter(isFailureNotice), []);
    assert.deepEqual(h.state.listOwedFailureNotices(), []);
    assert.equal(failureAttempts(h).length, 2);
    assert.deepEqual(failureOutcomes(h).map(outcome => outcome.outcome), ['unknown', 'unknown', 'stale']);
    assert.equal(h.state.recordNotSubmittedNoticeOutcome('200', 'sent', { failed: true }), false);
  });
}

test('a failure notice still posting when its channel is unbound keeps its try, and the next start ends it unposted', async t => {
  const h = harness(t, { run: async () => refusal() });
  const posts = restNotices(t, () => 'hang');
  withToken(h.gateway);
  assert.equal((await h.gateway.consumer.handleMessage(h.live('200'))).status, 'not_submitted');
  await until(() => posts.some(isFailureNotice), 'the notice post to start');
  h.state.unbind('channel-codex');
  await nextPass(h.gateway);
  assert.deepEqual(failureOutcomes(h), []);
  await h.gateway.stop();
  await nextPass(withToken(h.makeGateway(h.reopen())));
  await pause(20);
  assert.equal(posts.filter(isFailureNotice).length, 1);
  assert.equal(failureAttempts(h).length, 1);
  assert.deepEqual(failureOutcomes(h).map(outcome => outcome.outcome), ['unknown', 'stale']);
  assert.deepEqual(h.state.listOwedFailureNotices(), []);
});

test('uncertain resolution wakes a running Gateway only after settlement commits', t => {
  const h = harness(t);
  const { GATEWAY_CAPABILITIES, requestGatewayRecovery } = require('../src/cli');
  for (const id of ['200', '201', '202']) {
    h.state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
    assert.equal(h.state.claimDispatch(id).claimed, true);
    h.state.markUncertain(id, new Error('Codex app server closed before replying'));
  }
  const paths = { stateDir: h.dir };
  const wakes = [];
  const printed = [];
  const gatewayProcessStatus = () => ({ state: 'running', pid: 123,
    capabilities: [GATEWAY_CAPABILITIES.messageSettlementWake] });
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key], openState: () => ({ paths, state: h.reopen() }), print: value => printed.push(value),
    gatewayProcessStatus, GATEWAY_CAPABILITIES,
    requestGatewayRecovery: (wakePaths, options) => requestGatewayRecovery(wakePaths, {
      ...options, status: gatewayProcessStatus, kill: (pid, signal) => {
        wakes.push([pid, signal, ...['201', '202'].map(id => h.state.getMessage(id).state)]);
      }
    })
  });
  assert.throws(() => recover({ 'message-id': '200', resolution: 'failed' }), /delivery is still uncertain/);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual([wakes, printed], [[], []]);
  recover({ 'message-id': '201', resolution: 'not_submitted' });
  recover({ 'message-id': '202', resolution: 'submitted' });
  assert.deepEqual(wakes, [
    [123, 'SIGUSR2', MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.UNCERTAIN],
    [123, 'SIGUSR2', MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.SUBMITTED]
  ]);
  assert.deepEqual(printed.map(message => [message.id, message.state]), [['201', MESSAGE_STATES.ACCEPTED], ['202', MESSAGE_STATES.SUBMITTED]]);
  assert.deepEqual(printed.map(message => message.gatewayWake?.requested), [true, true]);
});

test('a retry cut short by an oversized line stands the timer down, and a reconnect pass delivers the message', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [noAnswer, oversized][attempt++]?.() || submitted() });
  await failOnce(h);
  await advanceUntil(t, () => h.calls.length === 2, 'the retry cut short');
  await standsDown(t, h);
  const binding = h.state.currentMessageBinding(h.state.getMessage('200'));
  assert.equal(h.calls.length, 2);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(binding.current && binding.ready, true);
  assert.deepEqual(h.notices().map(notice => notice.content), [RETRY_NOTICE]);
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => submittedOrder(h.state).includes('200'), 'the reconnect pass delivery');
  assert.equal(h.calls.length, 3);
});

test('an oversized line on another path ends the queued timed retry', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [noAnswer, oversized][attempt++]?.() || submitted() });
  await failOnce(h);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), true);
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => h.calls.length === 2, 'the reconnect attempt cut short');
  await h.gateway.consumer.waitForNativeWork();
  await standsDown(t, h);
  assert.equal(h.calls.length, 2);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
});

test('after an oversized line, a later attempt with no answer starts the timed retry again', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => [oversized, noAnswer][attempt++]?.() || submitted() });
  await failOnce(h);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), false);
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => h.calls.length === 2, 'the reconnect attempt with no answer');
  await h.gateway.consumer.waitForNativeWork();
  await advanceUntil(t, () => submittedOrder(h.state).includes('200'), 'the timed retry');
  assert.equal(h.calls.length, 3);
});

const CALLS_BEFORE_DISPATCH = [
  ['the message read', h => h.state, 'getMessage'],
  ['the binding read', h => h.state, 'currentMessageBinding'],
  ['the delivery', h => h.gateway.consumer, 'processAccepted']
];

// The next `count` calls throw, each stamped with the mocked clock so a test can show the timer made them.
function throwNext(owner, method, count = 1) {
  const original = owner[method];
  const thrown = [];
  owner[method] = function (...args) {
    if (thrown.length >= count) return original.apply(this, args);
    thrown.push(Date.now());
    throw new Error(`${method} failed`);
  };
  return thrown;
}

async function noticeSettled(h) {
  await until(() => h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME).length === 1, 'the notice outcome');
}

async function reconnectAttempt(h, calls) {
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => h.calls.length === calls, 'the reconnect attempt');
  await h.gateway.consumer.waitForNativeWork();
}

async function timerIdle(t, h) {
  let idle = false;
  h.gateway.recoveryHandoff.idle().then(() => { idle = true; });
  await advanceUntil(t, () => idle, 'the timer to go idle');
}

for (const [step, ownerOf, method] of CALLS_BEFORE_DISPATCH) {
  test(`an oversized line after a timed run throws at ${step} ends the timed retry`, async t => {
    let attempt = 0;
    const h = harness(t, { run: async () => [noAnswer, oversized][attempt++]?.() || submitted() });
    await failOnce(h);
    await noticeSettled(h);
    const thrown = throwNext(ownerOf(h), method);
    await advanceUntil(t, () => thrown.length === 1, 'the timed run to throw');
    assert.deepEqual(thrown, [START + 1000]);
    await reconnectAttempt(h, 2);
    await standsDown(t, h);
    assert.equal(h.calls.length, 2);
    assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  });

  test(`a timed run that throws at ${step} is run again with growing gaps`, async t => {
    const times = [];
    const h = harness(t, { run: async () => { times.push(Date.now()); return times.length === 1 ? noAnswer() : submitted(); } });
    await failOnce(h);
    await noticeSettled(h);
    const thrown = throwNext(ownerOf(h), method, 2);
    for (const [index, gap] of [1000, 2000].entries()) {
      t.mock.timers.tick(gap);
      await until(() => thrown.length === index + 1 && h.gateway.recoveryHandoff.isPending(KEY), 'the failed retry to rearm');
    }
    t.mock.timers.tick(3999);
    assert.equal(h.gateway.recoveryHandoff.isPending(KEY), true);
    t.mock.timers.tick(1);
    await until(() => submittedOrder(h.state).length === 1, 'the retry to submit without advancing the clock');
    assert.deepEqual([...thrown, ...times].map(at => at - START), [1000, 3000, 0, 7000]);
    assert.deepEqual(submittedOrder(h.state), ['200']);
  });

  test(`after a timed run throws at ${step} and an oversized line, an attempt with no answer starts the timed retry again`, async t => {
    let attempt = 0;
    const h = harness(t, { run: async () => [noAnswer, oversized, noAnswer][attempt++]?.() || submitted() });
    await failOnce(h);
    await noticeSettled(h);
    const thrown = throwNext(ownerOf(h), method);
    await advanceUntil(t, () => thrown.length === 1, 'the timed run to throw');
    assert.deepEqual(thrown, [START + 1000]);
    await reconnectAttempt(h, 2);
    await reconnectAttempt(h, 3);
    await timerIdle(t, h);
    assert.equal(h.calls.length, 4);
    assert.deepEqual(submittedOrder(h.state), ['200']);
  });
}

// Counted from the next not-submitted mark, the `nth` call of `method` about message 200 throws once. Each entry names
// the caller it hit.
function throwAtReadAfterMark(state, method, nth) {
  const original = state[method];
  const { markNotSubmitted } = state;
  const thrown = [];
  let reads = null;
  state.markNotSubmitted = function (...args) {
    const marked = markNotSubmitted.apply(this, args);
    if (reads === null) reads = 0;
    return marked;
  };
  state[method] = function (...args) {
    const id = typeof args[0] === 'string' ? args[0] : args[0]?.id;
    if (reads === null || id !== '200' || ++reads !== nth) return original.apply(this, args);
    thrown.push(new Error().stack.split('\n')[2].trim());
    throw new Error(`${method} failed`);
  };
  return thrown;
}

const READS_AFTER_REFUSAL = [['getMessage', 1], ['getMessage', 2], ['hasNativeAcknowledgment', 1], ['getMessage', 3]];

for (const [method, nth] of READS_AFTER_REFUSAL) {
  test(`an oversized line on another path ends the queued timed retry when ${method} call ${nth} after it throws`, async t => {
    let attempt = 0;
    const h = harness(t, { run: async () => [noAnswer, oversized][attempt++]?.() || submitted() });
    await failOnce(h);
    await noticeSettled(h);
    assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), true);
    const thrown = throwAtReadAfterMark(h.state, method, nth);
    await reconnectAttempt(h, 2);
    assert.equal(thrown.length, 1);
    await standsDown(t, h);
    assert.equal(h.calls.length, 2, `the timer dispatched again after a throw ${thrown[0]}`);
    assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  });

  test(`an attempt with no answer on another path keeps the timed retry when ${method} call ${nth} after it throws`, async t => {
    let attempt = 0;
    const h = harness(t, { run: async () => [noAnswer, noAnswer][attempt++]?.() || submitted() });
    await failOnce(h);
    await noticeSettled(h);
    const thrown = throwAtReadAfterMark(h.state, method, nth);
    await reconnectAttempt(h, 2);
    assert.equal(thrown.length, 1);
    await timerIdle(t, h);
    assert.equal(h.calls.length, 3);
    assert.deepEqual(submittedOrder(h.state), ['200']);
  });
}

// The reads after these belong to the notice's own attempt record and post, so a throw there costs only that notice.
const READS_AFTER_FIRST_NO_ANSWER = [['getMessage', 1], ['hasNativeAcknowledgment', 1], ['getMessage', 2]];

for (const [method, nth] of READS_AFTER_FIRST_NO_ANSWER) {
  test(`a first attempt with no answer keeps its notice, timed retry and session hold when ${method} call ${nth} after it throws`, async t => {
    const times = [];
    let answer;
    const h = harness(t, {
      run: async () => {
        times.push(Date.now());
        return times.length === 1 ? new Promise(resolve => { answer = () => resolve(noAnswer()); }) : submitted();
      }
    });
    const thrown = throwAtReadAfterMark(h.state, method, nth);
    const first = h.gateway.consumer.handleMessage(h.live('200'));
    await until(() => times.length === 1, 'the first attempt');
    h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
    await pause(50);
    answer();
    assert.equal((await first).status, 'not_submitted');
    await pause(50);
    assert.equal(thrown.length, 1);
    assert.equal(times.length, 1, `the later message went ahead of the held one after a throw ${thrown[0]}`);
    t.mock.timers.tick(1000);
    await until(() => times.length >= 2, 'the retry scheduled at one second');
    assert.equal(times[1] - START, 1000);
    await advanceUntil(t, () => submittedOrder(h.state).length === 2, 'both deliveries');
    assert.deepEqual(submittedOrder(h.state), ['200', '201']);
    assert.deepEqual(h.notices().map(notice => notice.content), [RETRY_NOTICE]);
  });
}

test('a timed retry queued after the follow-up read throws stands down once the stored row is no longer accepted', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => (++attempt === 1 ? noAnswer() : submitted()) });
  throwAtReadAfterMark(h.state, 'getMessage', 2);
  await failOnce(h);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), true);
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => h.calls.length === 2, 'the recovery pass attempt');
  await h.gateway.consumer.waitForNativeWork();
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.REPLIED);
  await standsDown(t, h);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(submittedOrder(h.state), ['200']);
});

// The `nth` call of `method` about message 200 made from inside `caller` throws, once.
function throwOnceIn(state, method, caller, nth = 1) {
  const original = state[method];
  const thrown = [];
  let calls = 0;
  state[method] = function (...args) {
    const id = typeof args[0] === 'string' ? args[0] : args[0]?.id;
    if (id !== '200' || !new Error().stack.includes(`at ${caller} (`) || ++calls !== nth) return original.apply(this, args);
    thrown.push(Date.now());
    throw new Error(`${method} failed`);
  };
  return thrown;
}

async function heldBehindTimedRetry(t) {
  const times = [];
  const h = harness(t, { run: async () => { times.push(Date.now()); return times.length === 1 ? noAnswer() : submitted(); } });
  await failOnce(h);
  await noticeSettled(h);
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await pause(50);
  assert.equal(times.length, 1);
  return h;
}

// The starter's check, then the one just before the dispatch.
for (const [method, nth] of [['getMessage', 1], ['hasNativeAcknowledgment', 1], ['getMessage', 2]]) {
  test(`a custody check whose ${method} call ${nth} throws during the held message's timed retry keeps the session's order`, async t => {
    const h = await heldBehindTimedRetry(t);
    const thrown = throwOnceIn(h.state, method, 'courierCustodyRequiresOwnerHold', nth);
    await advanceUntil(t, () => submittedOrder(h.state).length === 2, 'both deliveries');
    assert.deepEqual(thrown, [START + 1000]);
    assert.deepEqual(submittedOrder(h.state), ['200', '201']);
  });
}

test('a read that throws as the timed retry settles leaves the session to the next message, not to a restart', async t => {
  const h = await heldBehindTimedRetry(t);
  const thrown = throwOnceIn(h.state, 'getMessage', 'settleNative');
  await advanceUntil(t, () => thrown.length === 1, 'the settle read to throw');
  await h.gateway.consumer.waitForNativeWork();
  h.gateway.consumer.handleMessage(h.live('202')).catch(() => {});
  await advanceUntil(t, () => submittedOrder(h.state).length === 3, 'all three deliveries');
  assert.deepEqual(submittedOrder(h.state), ['200', '201', '202']);
});

test('a settle read that throws after an attempt with no answer releases the session once reads succeed again', async t => {
  const times = [];
  let answer;
  const h = harness(t, {
    run: async () => {
      times.push(Date.now());
      return times.length === 1 ? new Promise(resolve => { answer = () => resolve(noAnswer()); }) : submitted();
    }
  });
  const first = h.gateway.consumer.handleMessage(h.live('200')).catch(error => error);
  await until(() => times.length === 1, 'the first attempt');
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await pause(50);
  const thrown = throwOnceIn(h.state, 'getMessage', 'finishOwner');
  answer();
  await first;
  await pause(50);
  assert.equal(thrown.length, 1);
  assert.equal(times.length, 1);
  await advanceUntil(t, () => submittedOrder(h.state).length === 2, 'both deliveries');
  assert.deepEqual(submittedOrder(h.state), ['200', '201']);
});

// The first call of `method` about message `id` made directly from `caller` throws.
function throwOnceFrom(state, method, caller, id = '200') {
  const original = state[method];
  const thrown = [];
  state[method] = function (...args) {
    const about = typeof args[0] === 'string' ? args[0] : args[0]?.id;
    if (thrown.length || about !== id || !new Error().stack.split('\n')[2].includes(`at ${caller} (`)) return original.apply(this, args);
    thrown.push(Date.now());
    throw new Error(`${method} failed`);
  };
  return thrown;
}

async function advanceSeconds(t, seconds) {
  for (let second = 0; second < seconds; second += 1) {
    t.mock.timers.tick(1000);
    await pause();
  }
}

test('a dispatch claim that throws during the held message\'s timed retry keeps the session held and retries the message', async t => {
  const h = await heldBehindTimedRetry(t);
  const thrown = throwOnceIn(h.state, 'claimDispatch', 'dispatchAndObserve');
  await advanceSeconds(t, 180);
  assert.deepEqual(thrown, [START + 1000]);
  assert.deepEqual(submittedOrder(h.state), ['200', '201']);
});

test('a read that throws as the next message starts neither skips the earlier reply nor leaves the later message unsettled', async t => {
  let answer;
  const h = harness(t, {
    run: attempt => attempt === 1 ? new Promise(resolve => { answer = () => resolve(submitted()); }) : submitted()
  });
  h.gateway.boundMessage(h.live('200'));
  await until(() => h.calls.length === 1, 'the first attempt');
  h.gateway.boundMessage(h.live('201'));
  await pause(50);
  const thrown = throwOnceFrom(h.state, 'getMessage', 'startOwnerEntry', '201');
  answer();
  await until(() => ['200', '201'].every(id => h.state.getMessage(id).state === MESSAGE_STATES.REPLIED), 'both replies');
  assert.equal(thrown.length, 1);
  let stopped = false;
  h.gateway.stop().then(() => { stopped = true; });
  await until(() => stopped, 'the Gateway to stop', 5_000);
});

for (const [write, firstOutcome] of [['markNotSubmitted', noAnswer], ['markSubmitted', submitted]]) {
  test(`a ${write} write that throws leaves both messages to be delivered without a restart`, async t => {
    let answer;
    const h = harness(t, {
      run: attempt => attempt === 1 ? new Promise(resolve => { answer = () => resolve(firstOutcome()); }) : submitted()
    });
    const thrown = throwOnceIn(h.state, write, 'dispatchAndObserve');
    h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
    await until(() => h.calls.length === 1, 'the first attempt');
    h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
    await pause(50);
    answer();
    await until(() => thrown.length === 1, `the ${write} write to throw`);
    await pause(50);
    assert.equal(h.calls.length, 1, 'the later message went ahead of the held one');
    await advanceSeconds(t, 180);
    await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
    await h.gateway.consumer.waitForNativeWork();
    await advanceSeconds(t, 10);
    assert.deepEqual(submittedOrder(h.state), ['200', '201']);
  });
}

test('a cursor write that throws before Codex runs is retried, and both messages are delivered in order', async t => {
  const cursorsAtRun = [];
  const h = harness(t, {
    run: async () => {
      cursorsAtRun.push(h.state.getMessage('200').observerCursor);
      return submitted();
    }
  });
  const thrown = throwOnceIn(h.state, 'setObserverCursor', 'CodexProvider.dispatch');
  h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await advanceUntil(t, () => submittedOrder(h.state).length === 2, 'both messages to be submitted');
  assert.equal(thrown.length, 1);
  assert.ok(cursorsAtRun[0], 'Codex ran before the cursor was stored');
  assert.deepEqual(submittedOrder(h.state), ['200', '201']);
  assert.deepEqual(h.calls, [CODEX_ID, CODEX_ID]);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-uncertain'), []);
});

test('a stop while a cursor write is retried leaves the message for the next start without running Codex', async t => {
  const h = harness(t, { run: async () => submitted() });
  let failures = 0;
  h.state.setObserverCursor = () => {
    failures += 1;
    throw new Error('setObserverCursor failed');
  };
  h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await advanceSeconds(t, 5);
  assert.ok(failures > 1);
  let stopped = false;
  h.gateway.stop().then(() => { stopped = true; });
  await until(() => stopped, 'the Gateway to stop', 5_000);
  assert.deepEqual(h.calls, []);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
});

test('a courier attempt whose cursor write throws once stores the cursor before the courier gets the message', async t => {
  const f = courierFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = f.state.setObserverCursor;
  let failures = 0;
  f.state.setObserverCursor = function (...args) {
    if (failures > 0) return original.apply(this, args);
    failures += 1;
    throw new Error('setObserverCursor failed');
  };
  const cursorsAtSend = [];
  let result;
  consumerFor(f, {
    dispatchCourier: () => {
      cursorsAtSend.push(f.state.getMessage(f.message.id).observerCursor);
      return { status: 'submitted' };
    }
  }).processAccepted(f.message).then(value => { result = value; });
  await advanceUntil(t, () => result, 'the courier delivery');
  assert.equal(failures, 1);
  assert.equal(cursorsAtSend.length, 1);
  assert.ok(cursorsAtSend[0]);
  assert.equal(f.state.getMessage(f.message.id).state, MESSAGE_STATES.REPLIED);
});

// 9010 stops before the courier queue on the first start, and 9011 is held behind it. A fresh consumer over the
// same store stands in for the next start.
async function courierStopThenRestart(t, stopFirst) {
  const f = courierFixture(t, { includeInitialAgent: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  humanMessage(f, '9010', 'first');
  humanMessage(f, '9011', 'second');
  const courierCalls = [];
  const parentCalls = [];
  const before = consumerFor(f, { courierCalls, parentCalls });
  const store = f.state.setObserverCursor;
  const signal = stopFirst(f);
  assert.equal((await before.processAccepted(f.state.getMessage('9010'), signal)).status, 'not_submitted');
  before.processAccepted(f.state.getMessage('9011')).catch(() => {});
  await pause(50);
  assert.equal(courierCalls.length, 0);
  assert.equal(f.state.getMessage('9011').state, MESSAGE_STATES.ACCEPTED);
  f.state.setObserverCursor = store;
  f.state.recoverAfterRestart();
  const after = consumerFor(f, { courierCalls, parentCalls });
  const replied = () => ['9010', '9011'].every(id => f.state.getMessage(id).state === MESSAGE_STATES.REPLIED);
  for (const id of ['9010', '9011']) after.processAccepted(f.state.getMessage(id)).catch(() => {});
  await until(replied, 'both messages to be replied', 3_000);
  assert.equal(courierCalls.length, 2);
  assert.deepEqual(courierCalls.map(call => call.envelope.messageId), ['9010', '9011']);
  assert.deepEqual(parentCalls, []);
}

test('a courier attempt whose cursor write is refused is sent by the next start, and the message behind it follows', { timeout: 10_000 }, async t => {
  await courierStopThenRestart(t, f => {
    f.state.setObserverCursor = () => { throw new StateCorruptError('message row is corrupt'); };
    return undefined;
  });
});

test('a courier attempt stopped once its cursor is stored is sent by the next start, and the message behind it follows', { timeout: 10_000 }, async t => {
  await courierStopThenRestart(t, f => {
    const store = f.state.setObserverCursor;
    const controller = new AbortController();
    f.state.setObserverCursor = function (...args) {
      const stored = store.apply(this, args);
      controller.abort();
      return stored;
    };
    return controller.signal;
  });
});

test('a courier attempt stopped while its begin write fails is sent by the next start, and the message behind it follows', { timeout: 10_000 }, async t => {
  await courierStopThenRestart(t, f => {
    const begin = f.state.beginCourierAttempt;
    const controller = new AbortController();
    f.state.beginCourierAttempt = function (...args) {
      if (controller.signal.aborted) return begin.apply(this, args);
      controller.abort();
      throw new Error('beginCourierAttempt failed');
    };
    return controller.signal;
  });
});

for (const [site, method, refusal] of [
  ['cursor', 'setObserverCursor', 'message row is corrupt'],
  ['begin', 'beginCourierAttempt', 'courier attempt row is corrupt']
]) {
  test(`a courier attempt whose ${site} write is refused records the refusal on the message it leaves accepted`, async t => {
    const f = courierFixture(t, { includeInitialAgent: false });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    humanMessage(f, '9010', 'first');
    f.state[method] = () => { throw new StateCorruptError(refusal); };
    const courierCalls = [];
    const result = await consumerFor(f, { courierCalls }).processAccepted(f.state.getMessage('9010'));
    assert.equal(result.status, 'not_submitted');
    assert.equal(courierCalls.length, 0);
    assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.ACCEPTED);
    assert.equal(f.state.getMessage('9010').error, refusal);
  });
}

test('a stop while the courier outcome write is tried again ends the run and leaves the message uncertain, since the courier may hold it', async t => {
  const f = courierFixture(t, { includeInitialAgent: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  humanMessage(f, '9010', 'first');
  let failures = 0;
  f.state.recordCourierOutcome = () => {
    failures += 1;
    throw new Error('recordCourierOutcome failed');
  };
  const courierCalls = [];
  const controller = new AbortController();
  let result;
  consumerFor(f, { courierCalls }).processAccepted(f.state.getMessage('9010'), controller.signal).then(value => { result = value; });
  await advanceUntil(t, () => failures > 1, 'the outcome write to be tried again', 5_000);
  controller.abort();
  await until(() => result, 'the run to end', 5_000);
  assert.equal(result.status, 'uncertain');
  assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.UNCERTAIN);
  assert.equal(courierCalls.length, 1);
});

// 9010's courier ledger write, at the method's nth call, throws once; 9011 waits behind 9010 in the same session.
for (const [site, method, nth] of [
  ['the attempt is begun', 'beginCourierAttempt', 1],
  ['the attempt is authorized before the courier gets it', 'authorizeCourierAttempt', 1],
  ['the attempt is checked after the courier answers', 'authorizeCourierAttempt', 2],
  ['the courier outcome is recorded', 'recordCourierOutcome', 1]
]) {
  test(`a courier ledger write that throws once as ${site} is tried again, and both messages are replied in order`, async t => {
    const f = courierFixture(t, { includeInitialAgent: false });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    humanMessage(f, '9010', 'first');
    humanMessage(f, '9011', 'second');
    const write = f.state[method];
    const thrown = [];
    let calls = 0;
    f.state[method] = function (...args) {
      calls += 1;
      if (calls !== nth) return write.apply(this, args);
      thrown.push(args[0]);
      throw new Error(`${method} failed`);
    };
    const courierCalls = [];
    const replies = [];
    const consumer = consumerFor(f, { courierCalls, replies });
    for (const id of ['9010', '9011']) consumer.processAccepted(f.state.getMessage(id)).catch(() => {});
    const states = () => ['9010', '9011'].map(id => f.state.getMessage(id).state);
    const settled = () => states()[1] === MESSAGE_STATES.REPLIED || states()[0] === MESSAGE_STATES.UNCERTAIN;
    await advanceUntil(t, settled, 'the session to settle', 5_000);
    assert.deepEqual(thrown, ['9010']);
    assert.deepEqual(states(), [MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLIED]);
    assert.deepEqual(courierCalls.map(call => call.envelope.messageId), ['9010', '9011']);
    assert.deepEqual(replies.map(reply => reply.messageId), ['9010', '9011']);
  });
}

test('every courier ledger write in a courier attempt goes through the store retry', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'discord', 'surface-consumer.js'), 'utf8');
  const start = source.indexOf('async function dispatchAtCourierBoundary(');
  const end = source.indexOf('function processAccepted(', start);
  assert.ok(start >= 0 && end > start);
  // These reads pick the attempt to begin or replay; every other store call in the attempt writes the ledger.
  const writes = source.slice(start, end).split('\n')
    .filter(line => /\bstate\.(?!currentMessageBinding\(|getCourierAttempt\b|hasRetiredCourierAttempt\()\w+\(/.test(line));
  assert.ok(writes.length >= 7);
  assert.deepEqual(writes.filter(line => !/untilStored\(\(\) => state\./.test(line)), []);
});

// Reads of message 200 that decide its settled hold throw while `failing` says so, given the times they threw at.
function failSettleReads(state, failing = thrown => thrown.length === 0) {
  const original = state.getMessage;
  const thrown = [];
  state.getMessage = function (...args) {
    if (args[0] !== '200' || !failing(thrown) || !new Error().stack.includes('at settledHold (')) return original.apply(this, args);
    thrown.push(Date.now() - START);
    throw new Error('getMessage failed');
  };
  return thrown;
}

// The re-checks run on the recovery hand-off's delays: 1 s, then doubling.
for (const [label, failing, failedAt, releasedAt] of [
  ['once', undefined, [0], 1000],
  ['for 30 seconds', () => Date.now() < START + 30_000, [0, 1000, 3000, 7000, 15_000], 31_000]
]) {
  test(`a settle read that fails ${label} after a delivered message releases the session at the next re-check`, async t => {
    const times = [];
    let answer;
    const h = harness(t, {
      run: async () => {
        times.push(Date.now());
        return times.length === 1 ? new Promise(resolve => { answer = () => resolve(submitted()); }) : submitted();
      }
    });
    h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
    await until(() => times.length === 1, 'the first attempt');
    h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
    await pause(50);
    const thrown = failSettleReads(h.state, failing);
    answer();
    await until(() => h.state.getMessage('200').state === MESSAGE_STATES.REPLIED, 'the first reply');
    await until(() => thrown.length === 1, 'the first failed settle read');
    for (const expected of failedAt.slice(1)) {
      t.mock.timers.tick(START + expected - Date.now());
      await until(() => thrown.at(-1) === expected, `the failed settle read at ${expected} ms`);
    }
    t.mock.timers.tick(START + releasedAt - Date.now());
    await until(() => submittedOrder(h.state).includes('201'), 'the sibling submission after release');
    assert.deepEqual(thrown, failedAt);
    assert.deepEqual(submittedOrder(h.state), ['200', '201']);
    assert.equal(times[1] - START, releasedAt);
  });
}

test('a re-check after a failed settle read keeps the session held while its message is still in flight', async t => {
  let answer;
  const h = harness(t, { run: attempt => attempt === 1 ? new Promise(resolve => { answer = () => resolve(submitted()); }) : submitted() });
  h.gateway.providers.codex.observe = async () => null;
  h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await until(() => h.calls.length === 1, 'the first attempt');
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await pause(50);
  const thrown = failSettleReads(h.state);
  answer();
  await until(() => thrown.length === 1, 'the settle read to throw');
  await h.gateway.consumer.waitForNativeWork();
  await advanceSeconds(t, 120);
  assert.equal(h.gateway.recoveryHandoff.isPending(`owner hold codex:${CODEX_ID}`), true);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(h.calls, [CODEX_ID]);
});

test('a settle that fails again on the retried message while an earlier re-check is queued still releases the session', async t => {
  let answer;
  let answerRetry;
  const h = harness(t, {
    run: async attempt => {
      if (attempt === 1) return new Promise(resolve => { answer = () => resolve(noAnswer()); });
      return attempt === 2 ? new Promise(resolve => { answerRetry = () => resolve(submitted()); }) : submitted();
    }
  });
  h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await until(() => h.calls.length === 1, 'the first attempt');
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await pause(50);
  const thrown = failSettleReads(h.state, failed => failed.length < 3);
  answer();
  await until(() => thrown.length === 1, 'the first settle read to throw');
  h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString(), undefined, false, null, ['200']).catch(() => {});
  await until(() => h.calls.length === 2, 'the retried attempt');
  // 201's own pending intake settles first: once 200 has its reply, any event for 201 would release the session.
  await pause(50);
  answerRetry();
  await until(() => thrown.length === 2, 'the retried message\'s settle read to throw');
  await advanceSeconds(t, 600);
  assert.deepEqual(thrown, [0, 0, 1000]);
  assert.deepEqual(submittedOrder(h.state), ['200', '201']);
});

for (const Refusal of [AuthorizationError, BindingError, StaleGenerationError, StateCorruptError]) {
  test(`a dispatch claim refused with ${Refusal.name} ends the dispatch at once instead of being retried`, async t => {
    const h = harness(t, { run: async () => submitted() });
    let claims = 0;
    h.state.claimDispatch = () => {
      claims += 1;
      throw new Refusal('refused');
    };
    let report;
    dispatchAndObserve(h.state, '200', h.gateway.providers).then(value => { report = value; });
    await until(() => report, 'the refused claim to report');
    assert.equal(report.status, 'rejected');
    await advanceSeconds(t, 120);
    assert.equal(claims, 1);
  });
}

// Errors raised by the driver itself, so the tests follow the shape node:sqlite gives them.
function constraintError() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (a INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); INSERT INTO t VALUES (1)');
  } catch (error) {
    return error;
  } finally {
    db.close();
  }
  throw new Error('the duplicate insert did not fail');
}

function missingColumnError() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (a INTEGER); UPDATE t SET b = 1');
  } catch (error) {
    return error;
  } finally {
    db.close();
  }
  throw new Error('the update of a missing column did not fail');
}

function busyError(dir) {
  const file = path.join(dir, 'busy.sqlite');
  const holder = new DatabaseSync(file);
  const other = new DatabaseSync(file, { timeout: 0 });
  holder.exec('CREATE TABLE t (a INTEGER)');
  holder.exec('BEGIN IMMEDIATE');
  try {
    other.exec('INSERT INTO t VALUES (1)');
  } catch (error) {
    return error;
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    other.close();
  }
  throw new Error('the locked insert did not fail');
}

for (const [label, finalError] of [['breaks a store constraint', constraintError], ['names a column the store does not have', missingColumnError]]) {
  test(`a dispatch claim that ${label} ends the dispatch at once instead of being retried`, async t => {
    const h = harness(t, { run: async () => submitted() });
    const failure = finalError();
    let claims = 0;
    h.state.claimDispatch = () => {
      claims += 1;
      throw failure;
    };
    let report;
    dispatchAndObserve(h.state, '200', h.gateway.providers).then(value => { report = value; });
    await until(() => report, 'the refused claim to report');
    assert.equal(report.status, 'rejected');
    await advanceSeconds(t, 120);
    assert.equal(claims, 1);
  });
}

test('a dispatch claim retries only the SQLite result codes a store can recover from', async t => {
  const h = harness(t, { run: async () => submitted() });
  // Every primary result code in sqlite3.h, and an extended I/O code (SQLITE_IOERR_WRITE).
  const errcodes = [...Array.from({ length: 28 }, (_, index) => index + 1), 778];
  const retried = [];
  for (const errcode of errcodes) {
    let claims = 0;
    h.state.claimDispatch = () => {
      claims += 1;
      if (claims === 1) throw Object.assign(new Error(`SQLite result ${errcode}`), { code: 'ERR_SQLITE_ERROR', errcode });
      return { claimed: false, reason: 'claimed again' };
    };
    let report;
    dispatchAndObserve(h.state, '200', h.gateway.providers).then(value => { report = value; });
    await advanceUntil(t, () => report, `the claim that failed with result ${errcode} to report`);
    if (report.status === 'claimed again') retried.push(errcode);
    else assert.deepEqual({ errcode, status: report.status, claims }, { errcode, status: 'rejected', claims: 1 });
  }
  // BUSY, LOCKED, NOMEM, READONLY, IOERR, FULL, CANTOPEN, SCHEMA, and SQLITE_IOERR_WRITE through its primary code.
  assert.deepEqual(retried, [5, 6, 7, 8, 10, 13, 14, 17, 778]);
});

test('a dispatch claim that finds the store busy is retried, and the message is delivered', async t => {
  const h = harness(t, { run: async () => submitted() });
  const failure = busyError(h.dir);
  const claim = h.state.claimDispatch;
  let claims = 0;
  h.state.claimDispatch = function (...args) {
    claims += 1;
    if (claims === 1) throw failure;
    return claim.apply(this, args);
  };
  h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await advanceUntil(t, () => submittedOrder(h.state).length === 1, 'the message to be submitted');
  assert.equal(claims, 2);
  assert.deepEqual(h.calls, [CODEX_ID]);
});

test('every store write in the dispatch goes through the store retry, the cursor write handed to the provider included', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'native.ts'), 'utf8');
  const start = source.indexOf('export async function dispatchAndObserve(');
  const end = source.indexOf('function untilStored');
  assert.ok(start >= 0 && end > start);
  // The claim's catch reads the message only to report the refusal, so it is the one store call left out.
  const writes = source.slice(start, end).split('\n').filter(line => /\bstate\.(?!getMessage\()\w+\(/.test(line));
  assert.ok(writes.length >= 5);
  assert.ok(writes.some(line => line.includes('state.setObserverCursor(')));
  assert.deepEqual(writes.filter(line => !/untilStored\(\(\) => /.test(line)), []);
});

test('a parent dispatch resumed after a restart gets the notice and the timer, and the next message follows', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const f = courierFixture(t, { includeInitialAgent: false });
  f.state.setBindingReadiness('1000', 'ready');
  const log = [];
  const posts = [];
  const answered = new Set();
  const gateways = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request?.method !== 'POST') return { ok: true, status: 204 };
    posts.push(JSON.parse(request.body).content);
    return { ok: true, status: 200, json: async () => ({ id: `posted-${posts.length}` }) };
  };
  t.after(async () => {
    t.mock.timers.reset();
    for (const gateway of gateways) await gateway.stop().catch(() => {});
    globalThis.fetch = originalFetch;
  });
  const makeGateway = state => {
    const channel = { id: '1000', guildId: '100', topic: '', async send() { return { id: 'sent' }; }, messages: { fetch: async () => new Map() } };
    const gateway = new DiscordGateway({
      state,
      client: { user: { id: 'bot-1' }, channels: { fetch: async () => channel }, on() {}, off() {}, async destroy() {} },
      courierRoute: { routeId: f.route.routeId },
      observeOptions: { timeoutMs: 5000 },
      providers: {
        codex: {
          async dispatchCourier() { log.push('courier'); return submitted(); },
          async dispatch(message) {
            if (message.id === '9010' && !log.includes('parent 9010 no answer')) {
              log.push('parent 9010 no answer');
              return noAnswer();
            }
            log.push(`parent ${message.id} submitted`);
            answered.add(message.id);
            return submitted();
          },
          async observe(message, _outcome, options) {
            if (answered.has(message.id)) return { text: 'answer' };
            return new Promise(resolve => options?.signal?.addEventListener('abort', () => resolve({ stopped: true }), { once: true }));
          }
        }
      }
    });
    gateway.ready = true;
    gateway.started = true;
    gateway.transportReady = true;
    gateway.discordToken = 'fake-token';
    gateway.client.rest = {};
    gateways.push(gateway);
    return gateway;
  };
  const first = makeGateway(f.state);
  first.consumer.processAccepted(humanMessage(f, '9010'), null, { continueUntilFinal: true }).catch(() => {});
  await until(() => log.length === 1, 'the courier dispatch');
  await first.stop();
  const reopened = new SurfaceState(f.dbPath);
  f.replaceState(reopened);
  const restarted = makeGateway(reopened);
  restarted.reconcilePending(new Date(Date.now() + 1000).toISOString()).catch(() => {});
  await advanceUntil(t, () => log.includes('parent 9010 no answer'), 'the parent dispatch after the pickup deadline');
  await until(() => posts.length === 1, 'the notice');
  assert.equal(restarted.recoveryHandoff.keys().includes('not-submitted 9010'), true);
  await restarted.consumer.waitForNativeWork();
  restarted.consumer.processAccepted(humanMessage(f, '9011', 'later instruction'), null, { continueUntilFinal: true }).catch(() => {});
  await advanceUntil(t, () => reopened.getMessage('9011').state === MESSAGE_STATES.REPLIED, 'the later message reply', 30_000);
  assert.deepEqual(log, ['courier', 'parent 9010 no answer', 'parent 9010 submitted', 'courier', 'parent 9011 submitted']);
  assert.equal(reopened.getMessage('9010').state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(posts.filter(content => content.startsWith('A delivery attempt')), [RETRY_NOTICE]);
});

const DISPATCH_NAMES = new Set(['dispatch', 'dispatchAndObserve']);

// The member a node reads: obj.dispatch, obj['dispatch'], { dispatch } in a destructuring pattern, or an import or export specifier.
function memberRead(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) return (node.propertyName ?? node.name).text;
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return null;
  const key = node.propertyName ?? node.name;
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
}

// The call that invokes a node, through parentheses, type assertions and .call, .apply or .bind.
function callOf(node) {
  let callee = node;
  while (ts.isParenthesizedExpression(callee.parent) || ts.isNonNullExpression(callee.parent) || ts.isAssertionExpression(callee.parent) || ts.isSatisfiesExpression(callee.parent)) callee = callee.parent;
  const via = callee.parent;
  if (ts.isPropertyAccessExpression(via) && via.expression === callee && ['call', 'apply', 'bind'].includes(via.name.text)) callee = via;
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : null;
}

function functionDefinition(declaration) {
  return ts.isFunctionDeclaration(declaration) || (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isFunctionLike(declaration.initializer));
}

// Whether a called name reaches an entry point: bound from one under any name, or named like one and not a local helper.
function callsEntry(checker, name, seen = new Set()) {
  const declarations = checker.getSymbolAtLocation(name)?.declarations ?? [];
  if (declarations.some(declaration => DISPATCH_NAMES.has(memberRead(declaration)))) return true;
  const alias = declarations.find(declaration => ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isIdentifier(declaration.initializer));
  if (alias && !seen.has(alias) && callsEntry(checker, alias.initializer, seen.add(alias))) return true;
  // A function defined here as dispatch is not a provider's dispatch method, which only a read (itself a site) reaches.
  const localHelper = name.text === 'dispatch' && declarations.length > 0 && declarations.every(functionDefinition);
  return DISPATCH_NAMES.has(name.text) && !localHelper;
}

function dispatchSites(files) {
  const sources = new Map([...files].map(([file, text]) => [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)]));
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = file => sources.get(file);
  const checker = ts.createProgram([...sources.keys()], options, host).getTypeChecker();
  const sites = [];
  for (const [file, source] of sources) {
    const visit = node => {
      const read = DISPATCH_NAMES.has(memberRead(node)) && !ts.isTypeOfExpression(node.parent);
      const call = (read || ts.isIdentifier(node)) && callOf(node);
      if (read || (call && callsEntry(checker, node))) {
        const shown = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.getText() : `{ ${node.getText()} }`;
        sites.push(`${file} ${call ? `${call.expression.getText()}(` : shown}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites.sort();
}

test('the dispatch-site check follows renamed imports and passes local helpers named dispatch', () => {
  const sites = dispatchSites(new Map(Object.entries({
    'renamed.ts': "import { dispatchAndObserve as runIt } from './native';\nexport const again = (state: any) => runIt(state, '1', {});\n",
    'reexport.ts': "export { dispatchAndObserve as observe } from './native';\n",
    'helper.js': 'function dispatch(event) { return event; }\nconst dispatchLater = event => dispatch(event);\n',
    'helper-arrow.ts': 'const dispatch = (count: number) => count + 1;\nexport const next = dispatch(1);\n',
    'parameter.js': 'function relay(dispatch, message) { return dispatch(message); }\n',
    'owner.ts': "function dispatchAndObserve(state: any) { return state; }\nexport const cast = (state: any) => (dispatchAndObserve as any)(state);\n",
    'issue-523.js': [
      "const { dispatchAndObserve } = require('./native');",
      '// provider.dispatch(message) is named in this comment only.',
      'const again = dispatchAndObserve;',
      'function send(provider, message) {',
      '  again(message);',
      '  dispatchAndObserve (message);',
      '  const { dispatch } = provider;',
      '  return dispatch.call(provider, message);',
      '}'
    ].join('\n')
  })));
  assert.deepEqual(sites, [
    'issue-523.js again(',
    'issue-523.js dispatch.call(',
    'issue-523.js dispatchAndObserve(',
    'issue-523.js { dispatch }',
    'issue-523.js { dispatchAndObserve }',
    'owner.ts (dispatchAndObserve as any)(',
    'parameter.js dispatch(',
    'reexport.ts { dispatchAndObserve as observe }',
    'renamed.ts runIt(',
    'renamed.ts { dispatchAndObserve as runIt }'
  ]);
});

// A new dispatch site must go through dispatchParent in src/discord/surface-consumer.js, which attaches the hook.
test('every dispatch site in src is one the follow-up accounts for', () => {
  const root = path.join(__dirname, '..', 'src');
  const files = new Map();
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(c?js|ts)$/.test(entry.name)) files.set(path.relative(root, file), fs.readFileSync(file, 'utf8'));
    }
  };
  walk(root);
  assert.deepEqual(dispatchSites(files), [
    'cli/claude-submitted-reoffer.js gateway.providers.claude.dispatch(',
    'discord/surface-consumer.js dispatchAndObserve(',
    'discord/surface-consumer.js { dispatchAndObserve }',
    'native.ts options.dispatch',
    'native.ts options.dispatch(',
    'native.ts provider.dispatch('
  ]);
});

test('a Claude delivery that is not submitted gets no notice and no timer', async t => {
  const h = harness(t, {
    claudeOutcome: () => ({ status: 'not_submitted', endpointUnavailable: true, error: new Error('connect ENOENT claude.sock') })
  });
  const result = await h.gateway.consumer.handleMessage(h.live('210', 'channel-claude'));
  assert.equal(result.status, 'not_submitted');
  await advanceMinutes(t, 3);
  assert.deepEqual(h.calls, ['claude']);
  assert.equal(h.state.getMessage('210').state, MESSAGE_STATES.ACCEPTED);
  assert.deepEqual(h.state.listReceiptsOfKind(NOT_SUBMITTED_NOTICE_RECEIPTS.ATTEMPT), []);
  assert.deepEqual(h.notices(), []);
  assert.equal(h.gateway.recoveryHandoff.keys().includes('not-submitted 210'), false);
});

test('timed retries back off from one second to one minute', async t => {
  const times = [];
  const h = harness(t, { run: async () => { times.push(Date.now()); return noAnswer(); } });
  await failOnce(h);
  for (const gap of [1, 2, 4, 8, 16, 32, 60, 60]) {
    const attempts = times.length;
    t.mock.timers.tick(gap * 1000 - 1);
    await pause(20);
    assert.equal(times.length, attempts, `a retry came before the ${gap} s gap`);
    t.mock.timers.tick(1);
    await until(() => times.length === attempts + 1, `the retry after ${gap} s`);
    await until(() => h.state.getMessage('200').state === MESSAGE_STATES.ACCEPTED, 'the retry outcome');
    assert.equal(times.at(-1) - times.at(-2), gap * 1000);
  }
});

for (const botToken of [false, true]) {
  test(`a message delivered by the timer alone gets its reply posted${botToken ? ' with the bot token' : ''}`, async t => {
    let attempt = 0;
    const h = harness(t, { run: async () => (++attempt === 1 ? noAnswer() : submitted()) });
    const posts = [];
    const originalFetch = globalThis.fetch;
    if (botToken) {
      h.gateway.discordToken = 'fake-token';
      h.gateway.client.rest = {};
      globalThis.fetch = async (url, request) => {
        if (request.method !== 'POST') return { ok: true, status: 204 };
        posts.push({ channelId: String(url).split('/').at(-2), content: JSON.parse(request.body).content });
        return { ok: true, status: 200, json: async () => ({ id: `posted-${posts.length}` }) };
      };
    }
    try {
      await failOnce(h);
      await advanceUntil(t, () => h.state.getMessage('200').state === MESSAGE_STATES.REPLIED, 'the reply');
    } finally {
      globalThis.fetch = originalFetch;
    }
    const replies = [...h.sends, ...posts].filter(sent => !sent.content.startsWith('A delivery attempt'));
    assert.equal(h.calls.length, 2);
    assert.deepEqual(replies.map(sent => [sent.channelId, sent.content]), [['channel-codex', 'answer']]);
  });
}

test('a recovery pass posts the notice for a stored message through the bot token send', async t => {
  const h = harness(t, { run: async () => oversized() });
  const posts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    posts.push({ url: String(url), body: JSON.parse(request.body) });
    return { ok: true, status: 200, json: async () => ({ id: 'notice-1' }) };
  };
  try {
    h.gateway.discordToken = 'fake-token';
    h.gateway.client.rest = {};
    h.state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
    await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
    await h.gateway.consumer.waitForNativeWork();
    await until(() => h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME).length === 1, 'the notice outcome');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const [attempt] = h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.ATTEMPT);
  assert.deepEqual(posts, [{
    url: 'https://discord.com/api/v10/channels/channel-codex/messages',
    body: {
      content: OVERSIZED_NOTICE, nonce: JSON.parse(attempt.detail).nonce, enforce_nonce: true,
      allowed_mentions: { parse: [], replied_user: false }, message_reference: { message_id: '200', fail_if_not_exists: false }
    }
  }]);
  assert.deepEqual(JSON.parse(h.noticeRows(h.state, NOT_SUBMITTED_NOTICE_RECEIPTS.OUTCOME)[0].detail), { noticeMessageId: 'notice-1', outcome: 'sent' });
  assert.equal(h.sends.length, 0);
});

test('an uncertain outcome gets no notice and is never retried', async t => {
  const h = harness(t, { run: async () => ({ status: 'uncertain', error: new Error('Codex app server closed before replying') }) });
  const result = await h.gateway.consumer.handleMessage(h.live('200'));
  assert.equal(result.status, 'uncertain');
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), false);
  await advanceMinutes(t, 10);
  assert.equal(h.calls.length, 1);
  assert.equal(h.notices().length, 0);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
});

test('a recovery pass and the timer reaching the message together submit one turn', async t => {
  let release;
  const h = harness(t, {
    run: async attempt => {
      if (attempt === 1) return noAnswer();
      if (attempt === 2) return new Promise(resolve => { release = () => resolve(submitted()); });
      throw new Error(`attempt ${attempt} must not happen`);
    }
  });
  await failOnce(h);
  await advanceUntil(t, () => h.calls.length === 2, 'the timed attempt');
  const pass = h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await pause(20);
  release();
  await pass;
  await advanceMinutes(t, 3);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(submittedOrder(h.state), ['200']);
});

test('a recovery pass that delivers first leaves the timer nothing to do', async t => {
  let attempt = 0;
  const h = harness(t, { run: async () => (++attempt === 1 ? noAnswer() : submitted()) });
  await failOnce(h);
  assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), true);
  await h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await until(() => h.calls.length === 2, 'the recovery pass attempt');
  await standsDown(t, h);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(submittedOrder(h.state), ['200']);
});

// Unbind and handoff refuse while the message is held, so each act writes only the binding column the command changes that the timer reads.
for (const [exit, act] of [
  ['the binding is released', h => h.state.db.prepare('UPDATE bindings SET active=0 WHERE channel_id=?').run('channel-codex')],
  ['the binding is replaced by a new generation', h => h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('channel-codex')],
  ['the binding stops being ready', h => h.state.setBindingReadiness('channel-codex', READINESS.RECOVERING, 'Discord shard reconnecting (0)')],
  ['the Gateway stops', h => h.gateway.stop()]
]) {
  test(`the timer stands down when ${exit}`, async t => {
    const h = harness(t, { run: async () => noAnswer() });
    await failOnce(h);
    assert.equal(h.gateway.recoveryHandoff.keys().includes(KEY), true);
    await act(h);
    await standsDown(t, h);
    assert.equal(h.calls.length, 1);
  });
}

test('messages behind the blocked one are delivered in order once it goes through', async t => {
  let first = true;
  const h = harness(t, {
    run: async () => {
      if (first) { first = false; return noAnswer(); }
      return submitted();
    }
  });
  await failOnce(h);
  h.gateway.consumer.handleMessage(h.live('201')).catch(() => {});
  await pause(50);
  assert.equal(h.calls.length, 1, 'the later message was dispatched ahead of the blocked one');
  await advanceUntil(t, () => submittedOrder(h.state).length === 2, 'both deliveries');
  assert.deepEqual(submittedOrder(h.state), ['200', '201']);
});

test('a hung retry holds up neither another session nor a reconnect recovery', async t => {
  const hung = [];
  const h = harness(t, {
    run: async (attempt, submission) => {
      if (submission.threadId === SECOND_ID) return submitted();
      if (attempt === 1) return noAnswer();
      return new Promise(resolve => { hung.push(resolve); });
    }
  });
  await failOnce(h);
  await advanceUntil(t, () => hung.length === 1, 'the hung timed attempt');
  const clockAtHang = Date.now();
  const otherStarted = performance.now();
  h.gateway.consumer.handleMessage(h.live('300', 'channel-second')).catch(() => {});
  await until(() => submittedOrder(h.state).includes('300'), 'the other session delivery', 2000);
  const otherMs = performance.now() - otherStarted;
  const passStarted = performance.now();
  let passDone = false;
  h.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString()).catch(() => {}).finally(() => { passDone = true; });
  const passBegan = h.gateway.recoveryPromise !== null;
  await until(() => passDone, 'the reconnect recovery pass', 2000);
  const passMs = performance.now() - passStarted;
  t.diagnostic(`other session submitted in ${otherMs.toFixed(1)} ms; reconnect recovery began on call and finished in ${passMs.toFixed(1)} ms; mocked clock moved ${Date.now() - clockAtHang} ms`);
  assert.equal(passBegan, true);
  assert.equal(Date.now(), clockAtHang);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCHING);
  hung[0](noAnswer());
});

function noDispatchConsumer(t) {
  const { dir, state } = fixture();
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.markIntakeBoundary('channel-codex', 'ready');
  const notes = [];
  const direct = [];
  const consumer = createSurfaceConsumer({
    state,
    providers: { codex: { async dispatch(message) { direct.push(message.id); return noAnswer(); }, async observe() { return { text: 'answer' }; } } },
    sendReply: async () => ({ id: 'reply' }),
    sendTransportReceipt: async () => ({ id: 'receipt' }),
    onNotSubmitted: (message, outcome) => notes.push([message.id, outcome.noAnswer])
  });
  t.after(async () => { consumer.abortNativeWork(); await consumer.waitForNativeWork(); });
  state.acceptDiscordMessage({ id: '400', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'held' }, { ready: true });
  // A courier attempt that is neither retired nor claimed makes the owner hold the message.
  const holdCustody = () => {
    const { getCourierAttempt, hasRetiredCourierAttempt } = state;
    state.getCourierAttempt = id => (id === '400' ? { attempt: { receiptId: 1, attemptId: 'held' } } : getCourierAttempt.call(state, id));
    state.hasRetiredCourierAttempt = (id, receiptId) => (id === '400' ? false : hasRetiredCourierAttempt.call(state, id, receiptId));
  };
  return { consumer, notes, direct, holdCustody, stored: () => state.getMessage('400') };
}

test('a real dispatch that is not submitted reaches the follow-up', async t => {
  const f = noDispatchConsumer(t);
  const result = await f.consumer.processAccepted(f.stored(), null, { awaitDispatchOutcome: true });
  assert.equal(result.status, 'not_submitted');
  assert.deepEqual(f.direct, ['400']);
  assert.deepEqual(f.notes, [['400', true]]);
});

test('no notice when the owner holds the message before it starts', async t => {
  const f = noDispatchConsumer(t);
  f.holdCustody();
  const result = await f.consumer.processAccepted(f.stored(), null, { awaitDispatchOutcome: true });
  assert.equal(result.status, 'not_submitted');
  assert.deepEqual(f.direct, []);
  assert.deepEqual(f.notes, []);
});

test('no notice when courier custody appears before the dispatch runs', async t => {
  const f = noDispatchConsumer(t);
  const pending = f.consumer.processAccepted(f.stored(), null, { awaitDispatchOutcome: true });
  f.holdCustody();
  const result = await pending;
  assert.equal(result.status, 'not_submitted');
  assert.deepEqual(f.direct, []);
  assert.deepEqual(f.notes, []);
});

for (const [label, courierRoute] of [['with no courier route configured', false], ['after its courier pickup deadline', true]]) {
  test(`no notice on a watcher notice ${label}`, { timeout: 5000 }, async t => {
    const { f, message } = createWatcherFixture(t);
    const notes = [];
    const direct = [];
    const consumer = createSurfaceConsumer({
      state: f.state,
      stateDir: f.dir,
      ...(courierRoute ? { courierRoute: { routeId: f.route.routeId } } : {}),
      observeOptions: { timeoutMs: 10 },
      providers: {
        codex: {
          async dispatchCourier() { return { status: 'submitted' }; },
          async dispatch(stored) { direct.push(stored.id); return noAnswer(); },
          async observe() { return { stopped: true }; }
        }
      },
      sendReply: async () => ({ id: 'fixture-reply' }),
      sendTransportReceipt: async () => ({ id: 'fixture-receipt' }),
      onNotSubmitted: (noted, outcome) => notes.push([noted.id, outcome.status])
    });
    try {
      const result = await consumer.processAccepted(f.state.getMessage(message.id), null, { continueUntilFinal: false });
      assert.equal(result.status, 'not_submitted');
      assert.match(String(result.error?.message), /requires a matching courier route/);
      assert.equal(f.state.getMessage(message.id).state, MESSAGE_STATES.ACCEPTED);
      assert.deepEqual(direct, []);
      assert.deepEqual(notes, []);
    } finally {
      consumer.abortNativeWork();
      await consumer.waitForNativeWork();
    }
  });
}

test('a held message stays listed while a retry for it is in flight', async t => {
  const hung = [];
  const h = harness(t, { run: async attempt => (attempt === 1 ? noAnswer() : new Promise(resolve => { hung.push(resolve); })) });
  await failOnce(h);
  await advanceUntil(t, () => hung.length === 1, 'the hung retry');
  try {
    assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCHING);
    assert.deepEqual(h.state.listHeldNotSubmitted().map(row => ({ ...row })),
      [{ messageId: '200', channelId: 'channel-codex', error: NO_ANSWER, heldSince: new Date(START).toISOString() }]);
  } finally {
    hung[0](noAnswer());
  }
});

test('status lists a held message with its error and the time it was first held', async t => {
  const h = harness(t, { run: async () => noAnswer() });
  await failOnce(h);
  await advanceUntil(t, () => h.calls.length >= 3, 'timed retries');
  await pause(20);
  const printed = spawnSync(process.execPath, [CLI_PATH, 'status', '--state-dir', h.dir, '--db', h.db], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(printed.status, 0, printed.stderr);
  const { held } = JSON.parse(printed.stdout);
  assert.deepEqual(held, [{ messageId: '200', channelId: 'channel-codex', error: NO_ANSWER, heldSince: new Date(START).toISOString() }]);
});
