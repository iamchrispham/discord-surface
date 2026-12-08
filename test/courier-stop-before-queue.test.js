'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createSurfaceConsumer } = require('../src/discord');
const { CodexProvider } = require('../src/native');
const { COURIER_OUTCOMES, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { consumerFor, fixture, humanMessage } = require('./courier-route-fixture');
const { CHILD_SELF_EXIT_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');
const STOPPED_BEFORE_QUEUE = 'courier dispatch stopped before queue submission';

async function until(predicate, label, limitMs) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

// The courier's app server is the fake in a mode that never answers initialize, so the queue request is never written.
function startingCourier(f) {
  const home = path.dirname(f.sessionRoot);
  fs.writeFileSync(path.join(home, 'fake-codex-mode'), 'hang-before-init');
  const command = path.join(f.dir, 'codex');
  fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  const logPath = path.join(home, 'fake-codex.jsonl');
  const requests = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.request).map(entry => entry.request)
    : [];
  return { provider: new CodexProvider({ command, root: f.sessionRoot }), requests };
}

// 9010 is stopped while its courier app server is starting, with 9011 behind it in the same session. `beforeStop`
// runs on the store first, so a test can end the run before the message returns to accepted.
async function stopWhileCourierStarts(t, beforeStop = () => {}) {
  const f = fixture(t, { includeInitialAgent: false });
  humanMessage(f, '9010', 'first');
  humanMessage(f, '9011', 'second');
  const courier = startingCourier(f);
  const parentCalls = [];
  const gateway = createSurfaceConsumer({
    state: f.state,
    courierRoute: { routeId: f.route.routeId },
    providers: {
      codex: {
        dispatchCourier: (envelope, options) => courier.provider.dispatchCourier(envelope, options),
        async dispatch(message) {
          parentCalls.push(message.id);
          return { status: COURIER_OUTCOMES.SUBMITTED };
        },
        async observe(message) { return { text: `answer for ${message.id}` }; }
      }
    },
    sendReply: async () => ({ id: 'reply' }),
    sendTransportReceipt: async () => ({ id: 'receipt' })
  });
  for (const id of ['9010', '9011']) gateway.processAccepted(f.state.getMessage(id)).catch(() => {});
  await until(() => courier.requests().some(request => request.method === 'initialize'), 'the courier app server to start', CHILD_SELF_EXIT_MS);
  beforeStop(f);
  gateway.abortNativeWork();
  await gateway.waitForNativeWork();
  assert.deepEqual(courier.requests().map(request => request.method), ['initialize'], 'the queue request was written');
  assert.deepEqual(parentCalls, []);
  return f;
}

async function restartAndDeliver(f) {
  f.state.close();
  f.replaceState(new SurfaceState(f.dbPath));
  f.state.recoverAfterRestart();
  const courierCalls = [];
  const parentCalls = [];
  const replies = [];
  const restarted = consumerFor(f, { courierCalls, parentCalls, replies });
  for (const id of ['9010', '9011']) restarted.processAccepted(f.state.getMessage(id)).catch(() => {});
  const replied = () => ['9010', '9011'].every(id => f.state.getMessage(id).state === MESSAGE_STATES.REPLIED);
  await until(replied, 'both messages to be replied after the restart', 3_000);
  return { courierCalls, parentCalls, replies };
}

function assertDeliveredAfterRestart({ courierCalls, parentCalls, replies }) {
  assert.deepEqual(parentCalls, ['9010'], 'the stopped message goes to the parent session');
  assert.deepEqual(courierCalls.map(call => call.envelope.messageId), ['9011'], 'only the next message uses the courier');
  assert.deepEqual(replies.map(reply => reply.messageId), ['9010', '9011']);
}

// Read before the restart, asserted after it, so a build that never delivers fails on the delivery first.
function stoppedAttempt(f) {
  const { attempt, outcome } = f.state.getCourierAttempt('9010');
  return {
    outcome: outcome.outcome,
    reason: outcome.reason,
    state: f.state.getMessage('9010').state,
    retired: f.state.hasRetiredCourierAttempt('9010', attempt.receiptId)
  };
}

test('a stop while the courier app server starts is delivered to the parent after a restart, and the next message follows', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = await stopWhileCourierStarts(t);
  const stopped = stoppedAttempt(f);
  assertDeliveredAfterRestart(await restartAndDeliver(f));
  assert.deepEqual(stopped, {
    outcome: COURIER_OUTCOMES.NOT_SUBMITTED, reason: STOPPED_BEFORE_QUEUE, state: MESSAGE_STATES.ACCEPTED, retired: true
  });
});

test('a stop that ends the run before the message returns to accepted is retired and delivered by the next start', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = await stopWhileCourierStarts(t, f => {
    f.state.markNotSubmitted = () => { throw new Error('markNotSubmitted failed'); };
  });
  const stopped = stoppedAttempt(f);
  assertDeliveredAfterRestart(await restartAndDeliver(f));
  // A retirement written with the outcome would turn the dispatching message uncertain at the restart.
  assert.deepEqual(stopped, {
    outcome: COURIER_OUTCOMES.NOT_SUBMITTED, reason: STOPPED_BEFORE_QUEUE, state: MESSAGE_STATES.DISPATCHING, retired: false
  });
});
