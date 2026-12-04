'use strict';

const {
  test, assert, fs, net, http, path, ClaudeChannel, CLAUDE_ID, socketOwnership,
  listenOn, closeListeningServer, requestOverSocket, waitForCondition, scheduler, bindFixture, quietMcp
} = require('./claude-socket-recovery-fixture');
const claudeIdentity = require('../dist/native/claude-identity');

function track(promise) {
  const tracked = { settled: false, error: undefined };
  tracked.promise = promise.then(
    () => { tracked.settled = true; },
    error => { tracked.settled = true; tracked.error = error; throw error; }
  );
  tracked.promise.catch(() => {});
  return tracked;
}

// An unfinished /event delivery keeps server.close() pending after the socket file is gone.
async function holdDelivery(server, socket) {
  const received = new Promise(resolve => server.once('request', resolve));
  const request = http.request({ socketPath: socket, path: '/event', method: 'POST', agent: false,
    headers: { 'content-type': 'application/json', 'content-length': '64' } });
  request.on('error', () => {});
  request.write('{');
  await received;
  return { release: () => request.destroy() };
}

function lockHeld(socket) {
  return Boolean(socketOwnership.readSocketLockOwnerSnapshot(socketOwnership.lockPathForSocket(socket)));
}

async function startWaiter(t, f, { logger } = {}) {
  const waitScheduler = scheduler();
  const waiter = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, startupScheduler: waitScheduler, mcp: quietMcp(), logger });
  t.after(async () => { await waiter.stop().catch(() => {}); });
  const starting = track(waiter.start());
  await waitForCondition(() => starting.settled || waitScheduler.pending > 0, 'waiter must settle or enter the incumbent wait');
  return { waiter, waitScheduler, starting };
}

function assertWaiting(starting) {
  assert.equal(starting.settled, false, `newcomer must wait for the stopping listener, not fail with: ${starting.error?.message}`);
}

async function assertAttachesAfter(stopping, { waiter, waitScheduler, starting }, socket) {
  await stopping;
  assert.equal(lockHeld(socket), false);
  waitScheduler.release();
  await starting.promise;
  assert.equal(waiter.ready, true);
  assert.equal((await requestOverSocket(socket)).statusCode, 200);
}

// The earlier listener answers 503 and keeps its socket and lock until finishClose().
async function stoppingIncumbent(t, f) {
  let finishClose;
  const closeGate = new Promise(resolve => { finishClose = resolve; });
  const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: { notification: async () => {}, close: () => closeGate } });
  await incumbent.start();
  t.after(async () => {
    finishClose();
    await incumbent.stop().catch(() => {});
  });
  const stopping = incumbent.stop();
  assert.equal((await requestOverSocket(f.socket)).statusCode, 503);
  assert.equal(lockHeld(f.socket), true);
  return { stopping, finishClose };
}

async function nextPass({ waitScheduler, starting }) {
  waitScheduler.release();
  await waitForCondition(() => starting.settled || waitScheduler.pending > 0, 'waiter must settle or keep waiting');
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// Moves the injected clock to elapsedMs after the wait began and lets the wait recheck once.
async function passAt(waiting, elapsedMs) {
  waiting.waitScheduler.advance(elapsedMs - waiting.waitScheduler.now());
  await nextPass(waiting);
}

test('a newcomer meeting a stopping listener that answers 503 waits and then attaches', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const { stopping, finishClose } = await stoppingIncumbent(t, f);

  const waiting = await startWaiter(t, f);
  assertWaiting(waiting.starting);
  finishClose();
  await assertAttachesAfter(stopping, waiting, f.socket);
});

test('the wait logs when it starts, each minute for 5 minutes, then each hour, naming the earlier listener process', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  await stoppingIncumbent(t, f);
  const lines = [];
  const waiting = await startWaiter(t, f, { logger: line => lines.push(line) });
  const { waiter, waitScheduler, starting } = waiting;
  const namesIncumbent = new RegExp(`\\bpid ${process.pid}\\b`);
  assertWaiting(starting);
  assert.equal(lines.length, 1);
  assert.match(lines[0], namesIncumbent);

  const expected = [
    [MINUTE_MS - 1, null], [MINUTE_MS, '1 minute'], [MINUTE_MS + 1000, null], [2 * MINUTE_MS, '2 minutes'],
    [3 * MINUTE_MS, '3 minutes'], [4 * MINUTE_MS, '4 minutes'], [5 * MINUTE_MS, '5 minutes'], [6 * MINUTE_MS, null],
    [HOUR_MS - 1, null], [HOUR_MS, '1 hour'], [2 * HOUR_MS - 1, null], [2 * HOUR_MS, '2 hours']
  ];
  for (const [elapsedMs, waited] of expected) {
    const before = lines.length;
    await passAt(waiting, elapsedMs);
    assertWaiting(starting);
    if (!waited) {
      assert.equal(lines.length, before, `no line at ${elapsedMs} ms`);
      continue;
    }
    assert.equal(lines.length, before + 1, `one line at ${elapsedMs} ms`);
    assert.match(lines.at(-1), new RegExp(`\\b${waited}\\b.*\\bpid ${process.pid}\\b`));
  }

  const logged = lines.length;
  await waiter.stop();
  await assert.rejects(starting.promise, /stopped during incumbent wait/);
  assert.equal(waitScheduler.pending, 0, 'a stopped wait leaves no recheck timer');
  waitScheduler.advance(3 * HOUR_MS);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(lines.length, logged, 'a stopped wait writes no line, then or later');
});

test('no line is written when the first check of the wait finds the earlier listener already gone', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: quietMcp() });
  await incumbent.start();
  t.after(async () => { await incumbent.stop().catch(() => {}); });
  const originalProbe = claudeIdentity.probeClaudeChannel;
  const probeFailures = [];
  let stopped = false;
  // The earlier listener finishes stopping while the pin's probe is in flight: the failed probe keeps the pin, so the wait starts on a vacancy.
  t.mock.method(claudeIdentity, 'probeClaudeChannel', async (...args) => {
    if (!stopped) {
      stopped = true;
      await incumbent.stop();
    }
    return originalProbe(...args).catch(error => { probeFailures.push(error.code); throw error; });
  });
  const lines = [];
  const { waiter, waitScheduler, starting } = await startWaiter(t, f, { logger: line => lines.push(line) });

  await starting.promise;
  assert.deepEqual(probeFailures, ['ENOENT']);
  assert.equal(waiter.ready, true);
  assert.equal(waitScheduler.pending, 0);
  assert.deepEqual(lines, []);
});

function waitedFor(line) {
  return /has waited (.+) for /.exec(line)?.[1] ?? null;
}

test('a clock that jumps 8 hours forward during the wait writes one line, not a burst', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  await stoppingIncumbent(t, f);
  const lines = [];
  const waiting = await startWaiter(t, f, { logger: line => lines.push(line) });

  for (const elapsedMs of [8 * HOUR_MS, 8 * HOUR_MS + 1000, 8 * HOUR_MS + 2000, 9 * HOUR_MS - 1, 9 * HOUR_MS]) {
    await passAt(waiting, elapsedMs);
    assertWaiting(waiting.starting);
  }
  assert.deepEqual(lines.map(waitedFor), [null, '8 hours', '9 hours']);
});

test('a clock that jumps 8 hours back during the wait writes nothing until it catches up', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  await stoppingIncumbent(t, f);
  const lines = [];
  const waiting = await startWaiter(t, f, { logger: line => lines.push(line) });

  for (const elapsedMs of [2 * MINUTE_MS, 2 * MINUTE_MS - 8 * HOUR_MS, 2 * MINUTE_MS - 8 * HOUR_MS + 1000, 3 * MINUTE_MS - 1, 3 * MINUTE_MS]) {
    await passAt(waiting, elapsedMs);
    assertWaiting(waiting.starting);
  }
  assert.deepEqual(lines.map(waitedFor), [null, '2 minutes', '3 minutes']);
});

test('a stop held past 5 minutes still hands over when it finishes', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const { stopping, finishClose } = await stoppingIncumbent(t, f);
  const waiting = await startWaiter(t, f);

  for (const elapsedMs of [5 * MINUTE_MS, 6 * MINUTE_MS, 2 * HOUR_MS]) {
    await passAt(waiting, elapsedMs);
    assertWaiting(waiting.starting);
  }
  finishClose();
  await assertAttachesAfter(stopping, waiting, f.socket);
});

test('a healthy earlier listener serving past 5 minutes is still waited on and keeps its socket', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: quietMcp() });
  await incumbent.start();
  t.after(async () => { await incumbent.stop().catch(() => {}); });
  const lockPath = socketOwnership.lockPathForSocket(f.socket);
  const incumbentLock = socketOwnership.readSocketLockOwnerSnapshot(lockPath);
  const incumbentSocket = socketOwnership.socketPathIdentity(f.socket);
  const waiting = await startWaiter(t, f);

  for (const elapsedMs of [5 * MINUTE_MS, 6 * MINUTE_MS, 2 * HOUR_MS]) {
    await passAt(waiting, elapsedMs);
    assertWaiting(waiting.starting);
  }
  assert.equal(incumbent.ready, true);
  assert.equal((await requestOverSocket(f.socket)).statusCode, 200);
  assert.ok(socketOwnership.sameSocketLockOwnerSnapshot(incumbentLock, socketOwnership.readSocketLockOwnerSnapshot(lockPath)));
  assert.deepEqual(socketOwnership.socketPathIdentity(f.socket), incumbentSocket);

  await assertAttachesAfter(incumbent.stop(), waiting, f.socket);
});

test('a newcomer meeting a stopping listener whose socket is already gone waits for its lock', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: quietMcp() });
  await incumbent.start();
  const delivery = await holdDelivery(incumbent.server, f.socket);
  t.after(async () => {
    delivery.release();
    await incumbent.stop().catch(() => {});
  });
  const stopping = incumbent.stop();
  await waitForCondition(() => !fs.existsSync(f.socket), 'closing listener must remove its socket before releasing its lock');
  assert.equal(lockHeld(f.socket), true);

  const waiting = await startWaiter(t, f);
  assertWaiting(waiting.starting);
  delivery.release();
  await assertAttachesAfter(stopping, waiting, f.socket);
});

test('a newcomer whose identity probe races the socket removal waits instead of reporting a replacement', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: quietMcp() });
  await incumbent.start();
  let delivery;
  let stopping;
  t.after(async () => {
    delivery?.release();
    await incumbent.stop().catch(() => {});
  });
  const originalProbe = claudeIdentity.probeClaudeChannel;
  t.mock.method(claudeIdentity, 'probeClaudeChannel', async (...args) => {
    const identity = await originalProbe(...args);
    if (!stopping) {
      delivery = await holdDelivery(incumbent.server, f.socket);
      stopping = incumbent.stop();
      await waitForCondition(() => !fs.existsSync(f.socket), 'closing listener must remove its socket before releasing its lock');
    }
    return identity;
  });

  const waiting = await startWaiter(t, f);
  assertWaiting(waiting.starting);
  assert.equal(lockHeld(f.socket), true);
  delivery.release();
  await assertAttachesAfter(stopping, waiting, f.socket);
});

test('a socket bound under a pinned lock with no socket is refused as a replacement', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  const releaseLock = socketOwnership.acquireSocketLock(f.socket);
  const successor = http.createServer((request, response) => {
    response.writeHead(200);
    response.end('successor');
  });
  t.after(async () => {
    await closeListeningServer(successor);
    releaseLock();
  });

  const { waitScheduler, starting } = await startWaiter(t, f);
  assertWaiting(starting);
  await listenOn(successor, f.socket);
  waitScheduler.release();
  await assert.rejects(starting.promise, /incumbent socket was replaced during startup recovery/);
  assert.equal((await requestOverSocket(f.socket, { requestPath: '/other' })).body, 'successor');
});

async function bindStaleSocket(socket) {
  const server = net.createServer();
  await listenOn(server, socket);
  const aside = path.join(path.dirname(socket), 'aside.sock');
  fs.renameSync(socket, aside);
  await closeListeningServer(server);
  fs.renameSync(aside, socket);
}

test('a stale socket left behind when the pinned lock is released does not hold the newcomer', { timeout: 8000 }, async t => {
  const f = bindFixture(t);
  await bindStaleSocket(f.socket);
  const releaseLock = socketOwnership.acquireSocketLock(f.socket);
  t.after(() => releaseLock());

  const waiting = await startWaiter(t, f);
  assertWaiting(waiting.starting);
  releaseLock();
  waiting.waitScheduler.release();
  await waitForCondition(() => waiting.starting.settled || waiting.waitScheduler.pending > 0, 'waiter must settle or keep waiting');
  assert.equal(waiting.starting.settled, true, 'the newcomer must stop waiting once the pinned lock is released');
  await waiting.starting.promise;
  assert.equal(waiting.waiter.ready, true);
  assert.equal((await requestOverSocket(f.socket)).statusCode, 200);
});

const UNLOCKED_REPLACEMENTS = {
  'answers 503': async socket => {
    const server = http.createServer((request, response) => {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ provider: 'claude', channelReady: false }));
    });
    await listenOn(server, socket);
    return { close: () => closeListeningServer(server) };
  },
  'refuses the connection': async socket => {
    await bindStaleSocket(socket);
    return { close: async () => {} };
  }
};

for (const [kind, bindReplacement] of Object.entries(UNLOCKED_REPLACEMENTS)) {
  test(`a replacement listener that ${kind} during the wait is refused by socket identity`, { timeout: 8000 }, async t => {
    const f = bindFixture(t);
    const incumbent = new ClaudeChannel({ state: f.state, nativeId: CLAUDE_ID, socketPath: f.socket, mcp: quietMcp() });
    await incumbent.start();
    t.after(async () => { await incumbent.stop().catch(() => {}); });
    const { waiter, waitScheduler, starting } = await startWaiter(t, f);
    assertWaiting(starting);
    await incumbent.stop();
    const replacement = await bindReplacement(f.socket);
    const replacementIdentity = socketOwnership.socketPathIdentity(f.socket);
    t.after(() => replacement.close());
    assert.equal(lockHeld(f.socket), false, 'the replacement must hold no lock, so only socket identity can tell it apart');

    waitScheduler.release();
    await waitForCondition(() => starting.settled || waitScheduler.pending > 0, 'waiter must refuse or keep waiting');
    assert.equal(starting.settled, true, 'waiter must refuse the replacement instead of waiting on it');
    assert.match(String(starting.error?.message), /incumbent socket was replaced during startup recovery/);
    assert.equal(waiter.ready, false);
    assert.deepEqual(socketOwnership.socketPathIdentity(f.socket), replacementIdentity, 'the replacement socket must be left in place');
  });
}
