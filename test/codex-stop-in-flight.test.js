'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider } = require('../src/native');
const { COURIER_OUTCOMES, MESSAGE_STATES, NOT_SUBMITTED_NOTICE_RECEIPTS, THREAD_STATES } = require('../src/state');
const { CODEX_ID, SUCCESSOR_ID, fixture } = require('./surface-fixtures');

const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');
const COURIER_ID = '33333333-3333-4333-8333-333333333333';
// An attempt's own deadline is 30 s and the fake app server exits by itself at 15 s, so a stop that waits for either fails this.
const STOP_BOUND_MS = 5000;

async function until(predicate, label, limitMs = 10_000) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function harness(t, mode, { guildId = 'guild-1', ...gatewayOptions } = {}) {
  const { dir, state } = fixture();
  state.setConfig({ guildId });
  const home = path.join(dir, '.codex');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'fake-codex-mode'), mode);
  const command = path.join(dir, 'codex');
  fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  state.bind({ channelId: 'channel-codex', guildId, provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.markIntakeBoundary('channel-codex', 'ready');
  const channel = { id: 'channel-codex', guildId, async send() { return { id: 'sent-1' }; } };
  const client = { user: { id: 'bot-1' }, channels: { fetch: async () => channel }, on() {}, off() {}, async destroy() {} };
  const gateway = new DiscordGateway({
    state,
    client,
    providers: { codex: new CodexProvider({ command, root: path.join(home, 'sessions') }) },
    ...gatewayOptions
  });
  gateway.ready = true;
  const logPath = path.join(home, 'fake-codex.jsonl');
  const entries = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  const requests = () => entries().filter(entry => entry.request).map(entry => entry.request.method);
  const pids = () => entries().map(entry => entry.pid).filter(Boolean);
  t.after(async () => {
    await until(() => !pids().some(running), 'the app server to exit', 20_000);
    await gateway.stop().catch(() => {});
    try { state.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const live = {
    id: '200', guildId, channelId: 'channel-codex', content: 'message 200',
    author: { id: 'operator-1', bot: false }, channel, react: async () => {}
  };
  const release = () => fs.writeFileSync(path.join(home, 'fake-codex-release'), '');
  return { dir, state, client, gateway, live, requests, pids, release };
}

// The pass dispatches 200 and then waits on channel-other's fetch, so a disconnect lands while 200's attempt is in flight.
async function passHarness(t, mode) {
  const h = harness(t, mode);
  h.state.bind({ channelId: 'channel-other', guildId: 'guild-1', provider: 'codex', nativeId: SUCCESSOR_ID, workspace: h.dir }, { intakeCutoff: '100' });
  h.state.markIntakeBoundary('channel-other', 'ready');
  h.state.acceptDiscordMessage({ id: '200', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'message 200' });
  await new Promise(resolve => setTimeout(resolve, 2));
  h.state.acceptDiscordMessage({ id: '201', guildId: 'guild-1', channelId: 'channel-other', authorId: 'operator-1', isBot: false, content: 'message 201' });
  const fetchChannel = h.client.channels.fetch;
  h.client.channels.fetch = id => id === 'channel-other' ? new Promise(() => {}) : fetchChannel(id);
  const pass = h.gateway.reconcilePending(new Date(Date.now() + 1).toISOString());
  return { ...h, pass };
}

// The courier accepts 200 but never forwards it, so the pickup deadline lapses and the only app-server attempt is the parent fallback.
function fallbackHarness(t, mode) {
  // A courier route target is a Discord address, so its guild and thread ids must be numeric.
  const guildId = '100';
  const threadId = '2000';
  const h = harness(t, mode, { guildId, courierRoute: { routeId: 'route-1' }, observeOptions: { timeoutMs: 25 } });
  const binding = h.state.getBinding('channel-codex');
  h.state.enrollThread({ threadId, parentChannelId: 'channel-codex', guildId, adoptionCutoff: '100' }, binding);
  h.state.setThreadBaseline(threadId, null, binding);
  h.state.markThreadBoundary(threadId, THREAD_STATES.READY, 'fallback stop fixture', null, null, binding);
  h.state.registerCourierRoute({
    routeId: 'route-1',
    routeGeneration: 1,
    guildId,
    parentChannelId: 'channel-codex',
    deliveryChannelId: threadId,
    target: { guildId, channelId: threadId, provider: 'codex', nativeId: CODEX_ID, generation: binding.generation },
    courier: { provider: 'codex', nativeId: COURIER_ID, workspace: h.dir, recipientThreadId: CODEX_ID, hostId: null }
  });
  Object.assign(h.gateway.providers.codex, {
    dispatchCourier: async () => ({ status: COURIER_OUTCOMES.SUBMITTED }),
    observe: (_message, _outcome, { signal }) => new Promise(resolve => {
      if (signal.aborted) resolve({ stopped: true });
      else signal.addEventListener('abort', () => resolve({ stopped: true }), { once: true });
    })
  });
  const fallbackStarted = async () => {
    await until(() => h.requests().includes('initialize'), 'the fallback initialize request');
    const attempt = h.state.getCourierAttempt('200');
    assert.equal(h.state.hasRetiredCourierAttempt('200', attempt.attempt.receiptId), true);
  };
  return { ...h, fallbackStarted };
}

async function disconnectAndRelease(h) {
  h.gateway.pauseConnection('Discord shard disconnected (1006)');
  await h.pass;
  h.release();
  await until(() => h.state.getMessage('200').state !== MESSAGE_STATES.DISPATCHING, 'the attempt to settle');
}

async function timedStop(t, gateway) {
  const started = performance.now();
  await gateway.stop();
  const elapsed = performance.now() - started;
  t.diagnostic(`stop took ${Math.round(elapsed)} ms`);
  return elapsed;
}

test('a stop before the queue request is written ends the attempt promptly and records the message not submitted', async t => {
  const h = harness(t, 'hang-before-init');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.requests().includes('initialize'), 'the initialize request');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCHING);

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'not_submitted');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-not-submitted').map(row => row.discord_id), ['200']);
  assert.equal(h.requests().includes('thread/queue/add'), false);
  await until(() => !h.pids().some(running), 'the app server to exit');
});

test('a stop after the queue request is written ends the attempt promptly and records the message uncertain', async t => {
  const h = harness(t, 'hang-after-request');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.requests().includes('thread/queue/add'), 'the queue request');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCHING);

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'uncertain');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-uncertain').map(row => row.discord_id), ['200']);
  await until(() => !h.pids().some(running), 'the app server to exit');
});

test('a disconnect after the queue request is written leaves a reconciliation attempt to finish submitted', async t => {
  const h = await passHarness(t, 'hold-after-request');
  await until(() => h.requests().includes('thread/queue/add'), 'the queue request');

  await disconnectAndRelease(h);

  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-uncertain'), []);
});

test('a disconnect before the queue request is written leaves a reconciliation attempt to deliver the message with no notice', async t => {
  const h = await passHarness(t, 'hold-before-init');
  await until(() => h.requests().includes('initialize'), 'the initialize request');

  await disconnectAndRelease(h);

  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.ok(h.requests().includes('thread/queue/add'));
  assert.deepEqual(h.state.listReceiptsOfKind(NOT_SUBMITTED_NOTICE_RECEIPTS.ATTEMPT), []);
});

test('a stop during the parent fallback after a lapsed courier pickup ends the attempt promptly', async t => {
  const h = fallbackHarness(t, 'hang-before-init');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await h.fallbackStarted();

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'not_submitted');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  await until(() => !h.pids().some(running), 'the app server to exit');
});

test('a stop during the parent fallback after a resumed courier pickup lapses ends the attempt promptly', async t => {
  const h = fallbackHarness(t, 'hang-before-init');
  const binding = h.state.getBinding('channel-codex');
  h.state.acceptDiscordMessage({ id: '200', guildId: h.live.guildId, channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'message 200' },
    { ready: true, expectedBinding: binding });
  assert.equal(h.state.claimDispatch('200').claimed, true);
  const claim = h.state.beginCourierAttempt('200', { routeId: 'route-1', prompt: 'message 200', observerCursor: null });
  h.state.recordCourierOutcome('200', claim.attempt.attemptId, COURIER_OUTCOMES.SUBMITTED);
  h.state.markSubmitted('200');
  const resumed = h.gateway.consumer.resumeSubmitted(h.state.getMessage('200'));
  await h.fallbackStarted();

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await resumed).status, 'not_submitted');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  await until(() => !h.pids().some(running), 'the app server to exit');
});
