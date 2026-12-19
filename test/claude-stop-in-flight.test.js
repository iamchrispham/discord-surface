'use strict';

// A Gateway stop while a Claude delivery is in flight. The listener is a socket server in this process, on a path in the
// test's own folder. Waits are on events. Each stop test also checks which of the stop and the idle timeout ended the post.

const test = require('node:test');
const assert = require('node:assert/strict');
const diagnostics = require('node:diagnostics_channel');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { getEventListeners, once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider, postUnixJson } = require('../src/native');
const { MESSAGE_STATES } = require('../src/state');
const { CLAUDE_ID, fixture } = require('./surface-fixtures');
const { listenerWakeFixture } = require('./helpers/claude-reoffer-fixture.cjs');

const IDLE_TIMEOUT_MS = 10_000;
// A stop that waits for the idle timeout takes about 10 s; one that ends the post takes milliseconds.
const STOP_BOUND_MS = IDLE_TIMEOUT_MS / 2;
const REOFFER_STOP_BOUND_MS = 2_000;
const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const CHECKED = '22222222-2222-4222-8222-222222222222';
const STOPPED = 'native channel request stopped';
const STOPPED_BEFORE_WRITE = 'Gateway stopped before the Claude request was written';
const TRICKLE_MS = 200;
const TRICKLE_LIMIT = 75;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(predicate, label, limitMs = 30_000) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// 'answer' replies 202. 'silent' reads the request and never answers. 'trickle' answers with a header that never ends,
// one byte every 200 ms, and closes after 15 s. 'paused' stops reading after the first bytes arrive.
async function listen(t, dir, mode, name = 'claude.sock') {
  const socketPath = path.join(dir, name);
  const sockets = [];
  const timers = new Set();
  const l = { socketPath, connections: 0, bytes: 0, requests: 0, trickling: false, trickleEnded: false };
  const server = net.createServer(socket => {
    l.connections += 1;
    sockets.push(socket);
    socket.on('error', () => {});
    let buffered = '';
    socket.on('data', chunk => {
      l.bytes += chunk.length;
      if (mode === 'paused') return void socket.pause();
      buffered += chunk.toString('utf8');
      const end = buffered.indexOf('\r\n\r\n');
      const length = Number(/content-length: (\d+)/i.exec(buffered)?.[1]);
      if (end < 0 || buffered.length < end + 4 + length) return;
      buffered = '';
      l.requests += 1;
      if (mode === 'answer') socket.end('HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      if (mode !== 'trickle') return;
      socket.write('HTTP/1.1 200 OK\r\nx-slow: ');
      l.trickling = true;
      let sent = 0;
      const timer = setInterval(() => {
        if (++sent < TRICKLE_LIMIT && !socket.destroyed) return void socket.write('a');
        clearInterval(timer);
        l.trickleEnded = sent >= TRICKLE_LIMIT;
        socket.destroy();
      }, TRICKLE_MS);
      timers.add(timer);
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => {
    for (const timer of timers) clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return l;
}

async function harness(t, mode, post) {
  const { dir, state } = fixture();
  t.after(() => {
    try { state.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const listener = await listen(t, dir, mode);
  state.bind({ channelId: 'channel-claude', guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir,
    endpoint: listener.socketPath }, { intakeCutoff: '100' });
  state.markIntakeBoundary('channel-claude', 'ready');
  const channel = { id: 'channel-claude', guildId: 'guild-1', async send() { return { id: 'sent-1' }; } };
  const client = { user: { id: 'bot-1' }, channels: { fetch: async () => channel }, on() {}, off() {}, async destroy() {} };
  const gateway = new DiscordGateway({ state, client, providers: { claude: new ClaudeProvider(post ? { post } : {}) } });
  gateway.ready = true;
  t.after(() => gateway.stop().catch(() => {}));
  const live = {
    id: '200', guildId: 'guild-1', channelId: 'channel-claude', content: 'message 200',
    author: { id: 'operator-1', bot: false }, channel, react: async () => {}
  };
  return { dir, state, gateway, live, listener };
}

// Two stops at once: the second joins the first.
async function timedStop(t, gateway) {
  const started = performance.now();
  await Promise.all([gateway.stop(), gateway.stop()]);
  const elapsed = performance.now() - started;
  t.diagnostic(`stop took ${Math.round(elapsed)} ms`);
  return elapsed;
}

function message(endpoint) {
  return { id: '200', nativeId: CLAUDE_ID, generation: 1, content: 'message 200', endpoint };
}

async function listenerRemoved(signal) {
  await until(() => getEventListeners(signal, 'abort').length === 0, 'the post to remove its abort listener');
}

test('a stop after the request is written ends a Claude delivery at once and records the message uncertain', async t => {
  const h = await harness(t, 'silent');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.listener.requests === 1, 'the request to reach the listener');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCHING);

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'uncertain');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.UNCERTAIN);
  assert.equal(h.state.getMessage('200').error, STOPPED);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-uncertain').map(row => row.discord_id), ['200']);
});

test('a stop once bytes have reached the listener, before the whole request is written, is uncertain', async t => {
  const listener = await listen(t, tempDir(t), 'paused');
  const stop = new AbortController();
  // Far larger than a socket buffer, so the write is still in progress when the listener stops reading.
  const posted = postUnixJson(listener.socketPath, { content: 'x'.repeat(4 << 20) }, { signal: stop.signal });
  await until(() => listener.bytes > 0, 'the first bytes to reach the listener');
  stop.abort();

  const error = await posted.then(() => assert.fail('the post must not settle as answered'), caught => caught);

  assert.deepEqual([error.message, error.wrote], [STOPPED, true]);
  await listenerRemoved(stop.signal);
});

test('a stop ends a Claude delivery whose listener keeps sending bytes, while it still sends them', async t => {
  const h = await harness(t, 'trickle');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.listener.trickling, 'the listener to start sending');

  const elapsed = await timedStop(t, h.gateway);

  assert.equal(h.listener.trickleEnded, false, 'the listener stopped sending before the stop returned');
  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'uncertain');
  assert.equal(h.state.getMessage('200').error, STOPPED);
});

test('a stop before the request is written records the message not submitted and leaves the binding readiness alone', async t => {
  // The post waits for the stop and then runs the real one, which must write nothing.
  const post = async (endpoint, event, options) => {
    if (options?.signal && !options.signal.aborted) await once(options.signal, 'abort');
    return postUnixJson(endpoint, event, options);
  };
  const h = await harness(t, 'silent', post);
  const readiness = h.state.getBinding('channel-claude').readiness;
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.state.getMessage('200')?.state === MESSAGE_STATES.DISPATCHING, 'the dispatch claim');

  const elapsed = await timedStop(t, h.gateway);

  assert.ok(elapsed < STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.equal((await handled).status, 'not_submitted');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.state.getMessage('200').error, STOPPED_BEFORE_WRITE);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-not-submitted').map(row => row.discord_id), ['200']);
  assert.equal(h.state.getBinding('channel-claude').readiness, readiness);
  assert.equal(h.listener.connections, 0);
});

test('a stop before the request has a socket sends nothing and is not submitted', async t => {
  const listener = await listen(t, tempDir(t), 'answer');
  const stop = new AbortController();
  const pending = new ClaudeProvider().dispatch(message(listener.socketPath), { stopSignal: stop.signal });
  stop.abort();

  const outcome = await pending;

  assert.deepEqual([outcome.status, outcome.stopped, outcome.endpointUnavailable, outcome.error?.message],
    ['not_submitted', true, undefined, STOPPED_BEFORE_WRITE]);
  await listenerRemoved(stop.signal);
  assert.equal(listener.bytes, 0);
});

test('a stop once the request has a socket that is still connecting sends nothing and is not submitted', async t => {
  const listener = await listen(t, tempDir(t), 'answer');
  const stop = new AbortController();
  let connectingAtStop;
  // The request's own socket event is the first moment it has a socket, and a Unix socket connects later in the loop.
  const created = ({ request }) => request.once('socket', socket => {
    connectingAtStop = socket.connecting;
    stop.abort();
  });
  const requests = diagnostics.channel('http.client.request.created');
  requests.subscribe(created);
  t.after(() => requests.unsubscribe(created));

  const outcome = await new ClaudeProvider().dispatch(message(listener.socketPath), { stopSignal: stop.signal });

  assert.equal(connectingAtStop, true);
  assert.deepEqual([outcome.status, outcome.stopped, outcome.endpointUnavailable, outcome.error?.message],
    ['not_submitted', true, undefined, STOPPED_BEFORE_WRITE]);
  await listenerRemoved(stop.signal);
  assert.equal(listener.bytes, 0);
});

test('a stop inside the handling of a failed connect sends nothing and is not submitted', async t => {
  const endpoint = path.join(tempDir(t), 'absent.sock');
  const stop = new AbortController();
  let connectingAtStop;
  // The socket's own error listener runs before the request hears of the failed connect.
  const created = ({ request }) => request.once('socket', socket => socket.prependOnceListener('error', () => {
    connectingAtStop = socket.connecting;
    stop.abort();
  }));
  const requests = diagnostics.channel('http.client.request.created');
  requests.subscribe(created);
  t.after(() => requests.unsubscribe(created));

  const outcome = await new ClaudeProvider().dispatch(message(endpoint), { stopSignal: stop.signal });

  assert.equal(connectingAtStop, false);
  assert.deepEqual([outcome.status, outcome.stopped, outcome.endpointUnavailable, outcome.error?.message],
    ['not_submitted', true, undefined, STOPPED_BEFORE_WRITE]);
  await listenerRemoved(stop.signal);
});

test('a stop that came before the dispatch opens no connection and is not submitted', async t => {
  const listener = await listen(t, tempDir(t), 'answer');
  const stop = new AbortController();
  stop.abort();

  const outcome = await new ClaudeProvider().dispatch(message(listener.socketPath), { stopSignal: stop.signal });

  assert.deepEqual([outcome.status, outcome.stopped, outcome.endpointUnavailable, outcome.error?.message],
    ['not_submitted', true, undefined, STOPPED_BEFORE_WRITE]);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
  assert.equal(listener.connections, 0);
});

test('as on main: a delivery the listener answers in time is submitted, with or without a stop signal', async t => {
  const listener = await listen(t, tempDir(t), 'answer');
  const stop = new AbortController();

  const withSignal = await new ClaudeProvider().dispatch(message(listener.socketPath), { stopSignal: stop.signal });
  const without = await new ClaudeProvider().dispatch(message(listener.socketPath));

  assert.deepEqual([withSignal.status, without.status], ['submitted', 'submitted']);
  assert.equal(listener.requests, 2);
  await listenerRemoved(stop.signal);
});

test('as on main: an endpoint that is not there is not submitted and unavailable, with the same reason', async t => {
  const endpoint = path.join(tempDir(t), 'absent.sock');
  const stop = new AbortController();

  const withSignal = await new ClaudeProvider().dispatch(message(endpoint), { stopSignal: stop.signal });
  const without = await new ClaudeProvider().dispatch(message(endpoint));

  const shape = outcome => [outcome.status, outcome.endpointUnavailable, outcome.stopped, outcome.error.code, outcome.error.message];
  assert.deepEqual(shape(withSignal), ['not_submitted', true, undefined, 'ENOENT', `connect ENOENT ${endpoint}`]);
  assert.deepEqual(shape(withSignal), shape(without));
  await listenerRemoved(stop.signal);
});

test('as on main: with no stop, a silent listener ends the delivery at the idle timeout as uncertain', async t => {
  const listener = await listen(t, tempDir(t), 'silent');
  const stop = new AbortController();
  const started = performance.now();

  const outcome = await new ClaudeProvider().dispatch(message(listener.socketPath), { stopSignal: stop.signal });

  const elapsed = performance.now() - started;
  t.diagnostic(`the post ended after ${Math.round(elapsed)} ms`);
  assert.ok(elapsed >= IDLE_TIMEOUT_MS - 100, `the post ended after ${Math.round(elapsed)} ms`);
  assert.deepEqual([outcome.status, outcome.error.message], ['uncertain', 'native channel request timed out']);
  await listenerRemoved(stop.signal);
});

test('as on main: a Claude delivery answered in time is submitted, and a stop afterwards changes nothing', async t => {
  const h = await harness(t, 'answer');
  const handled = h.gateway.consumer.handleMessage(h.live);
  await until(() => h.state.getMessage('200')?.state === MESSAGE_STATES.SUBMITTED, 'the submitted record');

  await timedStop(t, h.gateway);

  await handled;
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.equal(h.listener.requests, 1);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-uncertain'), []);
  assert.deepEqual(h.state.listReceiptsOfKind('dispatch-not-submitted'), []);
});

// Repeat offers of messages submitted to ORIGINAL, made to the listener its check names CHECKED. Whatever listens on the
// binding's endpoint is the socket server above, or nothing.
function reofferFixture(t, post, ids = ['200']) {
  const f = listenerWakeFixture(t, { post, probe: async () => ({ listenerInstanceId: CHECKED }) });
  for (const id of ids) {
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    assert.equal(f.state.markSubmitted(id, null, null, ORIGINAL).state, MESSAGE_STATES.SUBMITTED);
  }
  return f;
}

const offerOutcomes = f => f.reofferOutcomes().map(row => [row.outcome, row.stopped]);

async function nextStart(f) {
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
}

test('a stop during a repeat offer to a listener that never answers ends it at once and records it uncertain', { timeout: 30_000 }, async t => {
  const f = reofferFixture(t);
  const listener = await listen(t, f.dir, 'silent', 'listener.sock');
  f.wake.start();
  await until(() => listener.requests === 1, 'the repeat offer to reach the listener');

  const started = performance.now();
  await f.wake.stop();
  const elapsed = performance.now() - started;

  t.diagnostic(`stop took ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < REOFFER_STOP_BOUND_MS, `stop took ${Math.round(elapsed)} ms`);
  assert.deepEqual(offerOutcomes(f), [['uncertain', undefined]]);
  assert.equal(f.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
});

test('a stop during a repeat offer that wrote nothing is not a failed offer, and the next start offers it at once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let posts = 0;
  let stopped;
  const f = reofferFixture(t, async (endpoint, event, options) => {
    if (++posts > 1) return { statusCode: 202, body: '', wrote: true };
    stopped = f.wake.stop();
    // Nothing listens on the endpoint, so this post writes nothing whether or not the stop reaches it.
    return postUnixJson(endpoint, event, options);
  });
  f.wake.start();
  await f.wake.wait();
  await stopped;
  const first = offerOutcomes(f);

  await nextStart(f);

  assert.equal(posts, 2, 'the next start offers the message at once');
  assert.deepEqual(first, [['not_submitted', true]]);
  assert.deepEqual(f.state.listReceiptsOfKind('claude-reoffer-attempt').map(row => JSON.parse(row.detail).noWrites), [0]);
  assert.deepEqual(offerOutcomes(f), [['submitted', undefined]]);
});

test('as on main: a repeat offer to an endpoint that is not there is a failed offer, and the next start waits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let posts = 0;
  const f = reofferFixture(t, async (...args) => {
    posts += 1;
    return postUnixJson(...args);
  });
  f.wake.start();
  await f.wake.wait();
  const first = offerOutcomes(f);
  await f.wake.stop();

  await nextStart(f);

  assert.equal(posts, 1, 'the next start waits out the retry delay');
  assert.deepEqual(first, [['not_submitted', undefined]]);
});

test('as on main: a repeat offer answered in time is submitted, and a stop afterwards changes nothing', async t => {
  const f = reofferFixture(t);
  const listener = await listen(t, f.dir, 'answer', 'listener.sock');
  f.wake.start();
  await f.wake.wait();
  const answered = offerOutcomes(f);

  await f.wake.stop();

  assert.equal(listener.requests, 1);
  assert.deepEqual(answered, [['submitted', undefined]]);
  assert.deepEqual(offerOutcomes(f), answered);
  assert.equal(f.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
});

test('as on main: with no stop, a repeat offer to a silent listener ends at the idle timeout as uncertain', { timeout: 30_000 }, async t => {
  const f = reofferFixture(t);
  const listener = await listen(t, f.dir, 'silent', 'listener.sock');
  const started = performance.now();

  f.wake.start();
  await f.wake.wait();

  const elapsed = performance.now() - started;
  t.diagnostic(`the repeat offer ended after ${Math.round(elapsed)} ms`);
  assert.ok(elapsed >= IDLE_TIMEOUT_MS - 100, `the repeat offer ended after ${Math.round(elapsed)} ms`);
  assert.equal(listener.requests, 1);
  assert.deepEqual(offerOutcomes(f), [['uncertain', undefined]]);
});

test('every repeat offer gets the one stop signal, and no abort listener stays on it after the offers end', async t => {
  const ids = ['200', '201', '202', '203', '204'];
  const signals = [];
  const f = reofferFixture(t, async (endpoint, event, options) => {
    signals.push(options?.signal);
    return postUnixJson(endpoint, event, options);
  }, ids);
  const listener = await listen(t, f.dir, 'answer', 'listener.sock');

  f.wake.start();
  await f.wake.wait();

  assert.equal(listener.requests, ids.length);
  assert.equal(new Set(signals).size, 1);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0].aborted, false);
  // Each post removes its listener when its request closes, which can come after the answer.
  assert.ok(getEventListeners(signals[0], 'abort').length <= 1);
  await listenerRemoved(signals[0]);
  assert.deepEqual(offerOutcomes(f), ids.map(() => ['submitted', undefined]));
});
