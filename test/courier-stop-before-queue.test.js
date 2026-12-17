'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { createSurfaceConsumer } = require('../src/discord');
const { CodexProvider } = require('../src/native');
const { COURIER_OUTCOMES, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { consumerFor, fixture, humanMessage } = require('./courier-route-fixture');
const { CHILD_KILL_MS, CHILD_SELF_EXIT_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');
const { processEscapes, refusedBySystem, replaceNextAppServerSpawn, thrownBySpawn } = require('./helpers/app-server-launch.cjs');

const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');
const WITHOUT_DESCRIPTORS = path.join(__dirname, 'helpers', 'courier-launch-without-descriptors.cjs');
const STOPPED_BEFORE_QUEUE = 'courier dispatch stopped before queue submission';
const OTHER_NATIVE = '55555555-5555-4555-8555-555555555555';
const PLAIN_FILE = 'plain-file-820';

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

// The courier's app server. No test here runs it: each launch fails before a child exists.
function courierCommand(f) {
  const command = path.join(f.dir, 'codex-820');
  fs.writeFileSync(command, `#!${process.execPath}\nprocess.exit(2);\n`, { mode: 0o700 });
  return command;
}

// 9010 and 9011 wait in the courier's session and 9020 in another session, and the courier launch of 9010 fails.
async function failedCourierLaunch(t, { launch, invalidWorkspace = false }) {
  const reached = processEscapes(t);
  const f = fixture(t, { includeInitialAgent: false, ...(invalidWorkspace ? { courierWorkspace: path.join(PLAIN_FILE, 'workspace') } : {}) });
  if (invalidWorkspace) fs.writeFileSync(path.join(f.dir, PLAIN_FILE), 'a file where the workspace directory should be\n');
  humanMessage(f, '9010', 'first');
  humanMessage(f, '9011', 'second');
  f.state.bind({ channelId: '1100', guildId: '100', provider: 'codex', nativeId: OTHER_NATIVE, workspace: f.dir, sessionRoot: f.sessionRoot },
    { intakeCutoff: '100' });
  const other = f.state.acceptDiscordMessage({ id: '9020', guildId: '100', channelId: '1100', authorId: 'operator', isBot: false,
    attachments: [], content: 'another session' }, { ready: true, expectedBinding: f.state.getBinding('1100') });
  assert.equal(other.accepted, true);
  const command = courierCommand(f);
  if (launch) replaceNextAppServerSpawn(t, command, launch);
  const courier = new CodexProvider({ command, root: f.sessionRoot });
  const parentCalls = [];
  const gateway = createSurfaceConsumer({
    state: f.state,
    courierRoute: { routeId: f.route.routeId },
    providers: {
      codex: {
        dispatchCourier: (envelope, options) => courier.dispatchCourier(envelope, options),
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
  for (const id of ['9010', '9011', '9020']) gateway.processAccepted(f.state.getMessage(id)).catch(() => {});
  await until(() => f.state.getCourierAttempt('9010')?.outcome && f.state.getMessage('9020').state === MESSAGE_STATES.REPLIED,
    'the courier launch to end and the other session to be answered', CHILD_SELF_EXIT_MS);
  gateway.abortNativeWork();
  await gateway.waitForNativeWork();
  return { f, reached, parentCalls };
}

function assertUncertainAfterLaunch({ f, reached, parentCalls }, code) {
  const { outcome } = f.state.getCourierAttempt('9010');
  assert.deepEqual(
    { outcome: outcome.outcome, first: f.state.getMessage('9010').state, second: f.state.getMessage('9011').state },
    { outcome: COURIER_OUTCOMES.UNCERTAIN, first: MESSAGE_STATES.UNCERTAIN, second: MESSAGE_STATES.ACCEPTED });
  assert.match(outcome.error, new RegExp(code));
  assert.deepEqual(parentCalls, ['9020'], 'the other session is answered while the courier session waits');
  assert.deepEqual(reached, []);
}

// The printed recovery command for a message that may not have been delivered.
function confirmNotDelivered(f) {
  let printed;
  createRecoveryCommands({
    required: (args, key) => args[key], GATEWAY_CAPABILITIES, print: value => { printed = value; },
    openState: args => ({ paths: { stateDir: f.dir }, state: new SurfaceState(args.db) }),
    requestGatewayRecovery: () => ({ requested: false })
  }).recover({ 'state-dir': f.dir, db: f.dbPath, 'message-id': '9010', resolution: 'not_submitted' });
  assert.equal(printed.state, MESSAGE_STATES.ACCEPTED);
}

async function restartAndAnswerBoth(f, courierRoute) {
  f.state.close();
  f.replaceState(new SurfaceState(f.dbPath));
  f.state.recoverAfterRestart();
  const replies = [];
  const restarted = consumerFor(f, { replies, courierRoute });
  for (const id of ['9010', '9011']) restarted.processAccepted(f.state.getMessage(id)).catch(() => {});
  await until(() => ['9010', '9011'].every(id => f.state.getMessage(id).state === MESSAGE_STATES.REPLIED),
    'both messages to be answered after the restart', 3_000);
  return replies.map(reply => reply.messageId);
}

for (const [name, options, code] of [
  ['an invalid courier workspace (ENOTDIR thrown by the spawn)', { invalidWorkspace: true }, 'ENOTDIR'],
  ['EMFILE thrown by the courier spawn', { launch: thrownBySpawn('EMFILE') }, 'EMFILE'],
  ['EMFILE reported on a courier child with no pipes', { launch: refusedBySystem('EMFILE') }, 'EMFILE']
]) {
  test(`${name} ends uncertain, and once the operator confirms it was not delivered both messages are answered`,
    { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
      const launched = await failedCourierLaunch(t, options);
      assertUncertainAfterLaunch(launched, code);
      confirmNotDelivered(launched.f);
      assert.deepEqual(await restartAndAnswerBoth(launched.f), ['9010', '9011']);
    });
}

test('an invalid courier workspace, once confirmed not delivered, is answered after a restart with courier routing disabled',
  { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
    const launched = await failedCourierLaunch(t, { invalidWorkspace: true });
    assertUncertainAfterLaunch(launched, 'ENOTDIR');
    confirmNotDelivered(launched.f);
    assert.deepEqual(await restartAndAnswerBoth(launched.f, null), ['9010', '9011']);
  });

test('a courier launch with the process out of file descriptors ends uncertain without stopping it, and recovery answers both messages',
  { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    humanMessage(f, '9010', 'first');
    humanMessage(f, '9011', 'second');
    const command = courierCommand(f);
    f.state.close();
    const launch = spawnSync('/bin/sh', ['-c', 'ulimit -n 96 && exec "$0" "$@"', process.execPath, WITHOUT_DESCRIPTORS,
      f.dbPath, command, f.sessionRoot, f.route.routeId], { encoding: 'utf8', timeout: CHILD_KILL_MS });
    assert.equal(launch.status, 0, launch.stderr);
    const { state, escaped } = JSON.parse(launch.stdout);
    assert.deepEqual({ state, escaped }, { state: MESSAGE_STATES.UNCERTAIN, escaped: [] });
    f.replaceState(new SurfaceState(f.dbPath));
    assert.match(f.state.getCourierAttempt('9010').outcome.error, /EMFILE/);
    confirmNotDelivered(f);
    assert.deepEqual(await restartAndAnswerBoth(f, null), ['9010', '9011']);
  });
