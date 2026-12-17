'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { recoverCourier } = require('../src/cli');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { CodexProvider, runCodex } = require('../src/native');
const { COURIER_OUTCOMES, COURIER_RECEIPT_KINDS, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { COURIER_OUTCOME_REASONS, COURIER_RECOVERY_TRIGGERS } = require('../src/state/courier-route');
const { COURIER_NATIVE, RECIPIENT_THREAD, consumerFor, fixture, humanMessage, preparedInput } = require('./courier-route-fixture');
const { CHILD_SELF_EXIT_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');
const { createWatcherFixture, retirementReceipts } = require('./helpers/watcher-retired-recovery.cjs');

const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');
const INITIALIZE_REFUSED = 'Codex initialize failed (-32600): initialize refused';

// Each cause runs the real courier dispatch. The fake app server ends itself within 15 seconds.
const CAUSES = [
  { name: 'a courier app server that fails to start', reason: COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION },
  { name: 'a courier start that times out before the queue request', mode: 'hang-before-init', timeoutMs: 300,
    reason: COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION },
  { name: 'a courier app server that refuses at initialize', mode: 'init-error', reason: COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION },
  { name: 'a courier app server that refuses the queue request', mode: 'error-32600', reason: COURIER_OUTCOME_REASONS.QUEUE_SUBMISSION_REFUSED }
];

async function until(predicate, label, limitMs) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function courierFor(f, { mode, timeoutMs }) {
  if (!mode) return new CodexProvider({ command: path.join(f.dir, 'missing-app-server-613'), root: f.sessionRoot });
  fs.writeFileSync(path.join(path.dirname(f.sessionRoot), 'fake-codex-mode'), mode);
  const command = path.join(f.dir, 'app-server-613');
  fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  const run = timeoutMs ? (cmd, submission, options) => runCodex(cmd, submission, { ...options, timeoutMs }) : undefined;
  return new CodexProvider({ command, root: f.sessionRoot, ...(run ? { run } : {}) });
}

function gatewayFor(t, f, dispatchCourier, { parentCalls = [], replies = [], notes = [], observe } = {}) {
  const gateway = createSurfaceConsumer({
    state: f.state,
    courierRoute: { routeId: f.route.routeId },
    providers: {
      codex: {
        dispatchCourier,
        async dispatch(message) {
          parentCalls.push(message.id);
          return { status: COURIER_OUTCOMES.SUBMITTED };
        },
        async observe(message) {
          if (observe) await observe(message);
          return { text: `answer for ${message.id}` };
        }
      }
    },
    sendReply: async message => {
      replies.push(message.id);
      return { id: `reply-${replies.length}` };
    },
    sendTransportReceipt: async () => ({ id: 'receipt' }),
    onNotSubmitted: message => notes.push(message.id)
  });
  t.after(async () => {
    gateway.abortNativeWork();
    await gateway.waitForNativeWork();
  });
  return gateway;
}

function courierRecord(f, id) {
  const { attempt, outcome } = f.state.getCourierAttempt(id);
  const triggers = retirementReceipts(f.state, id).map(row => JSON.parse(row.detail).trigger);
  return { outcome: outcome?.outcome, reason: outcome?.reason, triggers, attemptId: attempt.attemptId };
}

const replied = (f, ids) => () => ids.every(id => f.state.getMessage(id).state === MESSAGE_STATES.REPLIED);

for (const cause of CAUSES) {
  test(`${cause.name}: the parent session delivers it in the same work, the sender sees the parent's outcome, and the next message follows`,
    { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
      const f = fixture(t, { includeInitialAgent: false });
      humanMessage(f, '9010', 'first');
      humanMessage(f, '9011', 'second');
      const courier = courierFor(f, cause);
      const parentCalls = [];
      const notes = [];
      const gateway = gatewayFor(t, f, (envelope, options) => courier.dispatchCourier(envelope, options), { parentCalls, notes });
      const first = gateway.processAccepted(f.state.getMessage('9010'), null, { awaitDispatchOutcome: true });
      gateway.processAccepted(f.state.getMessage('9011')).catch(() => {});
      const outcome = await first;
      assert.equal(outcome.status, COURIER_OUTCOMES.SUBMITTED, 'the dispatch outcome is the courier attempt instead of the parent delivery');
      await until(replied(f, ['9010', '9011']), 'both messages to be replied', CHILD_SELF_EXIT_MS);
      assert.deepEqual(parentCalls, ['9010', '9011']);
      assert.deepEqual(notes, []);
      const { attemptId, ...record } = courierRecord(f, '9010');
      assert.deepEqual(record, {
        outcome: COURIER_OUTCOMES.NOT_SUBMITTED, reason: cause.reason, triggers: [COURIER_RECOVERY_TRIGGERS.NOT_SUBMITTED_AT_QUEUE_BOUNDARY]
      });
    });

  test(`${cause.name}: a run that ends before the message returns to accepted is retired and delivered after a restart`,
    { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
      const f = fixture(t, { includeInitialAgent: false });
      humanMessage(f, '9010', 'first');
      humanMessage(f, '9011', 'second');
      const courier = courierFor(f, cause);
      f.state.markNotSubmitted = () => { throw new Error('markNotSubmitted failed'); };
      const parentCalls = [];
      const first = gatewayFor(t, f, (envelope, options) => courier.dispatchCourier(envelope, options), { parentCalls });
      for (const id of ['9010', '9011']) first.processAccepted(f.state.getMessage(id)).catch(() => {});
      await until(() => f.state.getCourierAttempt('9010')?.outcome, 'the courier attempt to end', CHILD_SELF_EXIT_MS);
      first.abortNativeWork();
      await first.waitForNativeWork();
      assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.DISPATCHING);
      assert.deepEqual(parentCalls, []);

      f.state.close();
      f.replaceState(new SurfaceState(f.dbPath));
      f.state.recoverAfterRestart();
      const courierCalls = [];
      const restartedParent = [];
      const restarted = consumerFor(f, { courierCalls, parentCalls: restartedParent });
      t.after(async () => {
        restarted.abortNativeWork();
        await restarted.waitForNativeWork();
      });
      for (const id of ['9010', '9011']) restarted.processAccepted(f.state.getMessage(id)).catch(() => {});
      await until(replied(f, ['9010', '9011']), 'both messages to be replied after the restart', 3_000);
      assert.deepEqual(restartedParent, ['9010'], 'the retired message goes to the parent session');
      assert.deepEqual(courierCalls.map(call => call.envelope.messageId), ['9011']);
    });
}

test('with no later message for the session, a running Gateway delivers through the parent at once and refuses a late courier forward',
  { timeout: 5_000 }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    humanMessage(f, '9010', 'only');
    const parentCalls = [];
    const notes = [];
    let lateForward;
    const gateway = gatewayFor(t, f, async () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error('courier workspace must be absolute') }), {
      parentCalls,
      notes,
      observe: message => {
        const { prompt } = f.state.getCourierAttempt(message.id).attempt;
        try {
          f.state.claimCourierForward(f.route.routeId, {
            session_id: COURIER_NATIVE, turn_id: 'turn-613', tool_use_id: 'call-613', cwd: f.dir,
            transcript_path: path.join(f.sessionRoot, `${COURIER_NATIVE}.jsonl`),
            hook_event_name: 'PreToolUse', tool_name: 'mcp__codex_app__send_message_to_thread',
            tool_input: { threadId: RECIPIENT_THREAD, hostId: f.route.courier.hostId, prompt }
          });
          lateForward = 'claimed';
        } catch (error) {
          lateForward = error.message;
        }
      }
    });
    const outcome = await gateway.processAccepted(f.state.getMessage('9010'), null, { awaitDispatchOutcome: true });
    assert.equal(outcome.status, COURIER_OUTCOMES.SUBMITTED);
    await until(replied(f, ['9010']), 'the message to be replied', 3_000);
    assert.deepEqual(parentCalls, ['9010']);
    assert.deepEqual(notes, []);
    assert.equal(lateForward, 'courier queue submission was refused');
    assert.equal(f.state.listReceiptsOfKind(COURIER_RECEIPT_KINDS.FORWARD_CLAIM, undefined, '9010').length, 0);
  });

test('a watcher notice whose courier attempt was not submitted is retired, held, and admits a successor after explicit recovery',
  { timeout: 5_000 }, async t => {
    const { f, message } = createWatcherFixture(t);
    const courier = [];
    const direct = [];
    const consumer = createSurfaceConsumer({
      state: f.state,
      stateDir: f.dir,
      courierRoute: { routeId: f.route.routeId },
      providers: {
        codex: {
          async dispatchCourier(envelope) {
            courier.push(envelope);
            return courier.length === 1
              ? { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error(INITIALIZE_REFUSED), refused: true, beforeWrite: true }
              : { status: COURIER_OUTCOMES.SUBMITTED };
          },
          async dispatch(stored) {
            direct.push(stored.id);
            return { status: COURIER_OUTCOMES.SUBMITTED };
          },
          async observe() { return { stopped: true }; }
        }
      },
      sendReply: async () => ({ id: 'fixture-reply' }),
      sendTransportReceipt: async () => ({ id: 'fixture-receipt' })
    });
    t.after(async () => {
      consumer.abortNativeWork();
      await consumer.waitForNativeWork();
    });
    await consumer.processAccepted(f.state.getMessage(message.id), null, { continueUntilFinal: false, awaitDispatchOutcome: true });
    const first = courierRecord(f, message.id);
    assert.deepEqual(first.triggers, [COURIER_RECOVERY_TRIGGERS.NOT_SUBMITTED_AT_QUEUE_BOUNDARY]);
    assert.equal(f.state.getMessage(message.id).state, MESSAGE_STATES.ACCEPTED);
    assert.equal(f.state.getCourierDeliveryStatus(message.id)[0].recoveryReason, 'retry_confirmation_required');
    await consumer.processAccepted(f.state.getMessage(message.id), null, { continueUntilFinal: false, awaitDispatchOutcome: true });
    assert.equal(courier.length, 1, 'a successor opened without explicit recovery');
    assert.deepEqual(direct, []);

    const recovery = f.state.recoverCourierAttempt(message.id, first.attemptId);
    assert.deepEqual({ retired: recovery.retired, duplicate: recovery.duplicate }, { retired: true, duplicate: false });
    await consumer.processAccepted(f.state.getMessage(message.id), null, { continueUntilFinal: false, awaitDispatchOutcome: true });
    assert.equal(courier.length, 2);
    assert.equal(f.state.getCourierAttempt(message.id).attempt.predecessorAttemptId, first.attemptId);
    assert.deepEqual(direct, []);
  });

test('explicit courier recovery frees an older not-submitted record that carries no reason, and the parent delivers it once',
  { timeout: 5_000 }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    const message = humanMessage(f, '9010', 'older record');
    assert.equal(f.state.claimDispatch('9010').claimed, true);
    const claim = f.state.beginCourierAttempt('9010', preparedInput(f, message));
    f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED);
    f.state.markNotSubmitted('9010', new Error('courier dispatch not_submitted'));
    assert.deepEqual(courierRecord(f, '9010').triggers, [], 'a record with no reason was retired without a person');

    const parentCalls = [];
    const held = gatewayFor(t, f, async () => ({ status: COURIER_OUTCOMES.SUBMITTED }), { parentCalls });
    await held.processAccepted(f.state.getMessage('9010'), null, { awaitDispatchOutcome: true });
    assert.deepEqual(parentCalls, []);

    const printed = [];
    recoverCourier({ 'state-dir': f.dir, db: f.dbPath, 'courier-message-id': '9010', 'courier-attempt-id': claim.attempt.attemptId },
      { gatewayProcessStatus: () => ({ state: 'stopped' }), requestGatewayRecovery: () => ({ requested: false }), print: value => printed.push(value) });
    assert.deepEqual({ retired: printed[0].retired, duplicate: printed[0].duplicate }, { retired: true, duplicate: false });
    assert.deepEqual(courierRecord(f, '9010').triggers, [COURIER_RECOVERY_TRIGGERS.EXPLICIT]);

    const replies = [];
    const freed = gatewayFor(t, f, async () => ({ status: COURIER_OUTCOMES.SUBMITTED }), { parentCalls, replies });
    await freed.processAccepted(f.state.getMessage('9010'));
    await until(replied(f, ['9010']), 'the freed message to be replied', 3_000);
    await freed.processAccepted(f.state.getMessage('9010'));
    assert.deepEqual(parentCalls, ['9010']);
    assert.deepEqual(replies, ['9010']);
  });

// The parent's own handling, as on main, once the courier attempt is retired.
function gatewayWithParent(t, f, parentOutcome) {
  const sends = [];
  const channel = id => ({ id, guildId: '100', async send(payload) { sends.push(payload.content); return { id: `sent-${sends.length}` }; } });
  const parentCalls = [];
  const gateway = new DiscordGateway({
    state: f.state,
    client: { user: { id: 'bot-1' }, channels: { fetch: async id => channel(id) }, on() {}, off() {}, async destroy() {} },
    courierRoute: { routeId: f.route.routeId },
    providers: {
      codex: {
        dispatchCourier: async () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error(INITIALIZE_REFUSED), refused: true, beforeWrite: true }),
        async dispatch(message) {
          parentCalls.push(message.id);
          return parentOutcome();
        },
        observe: async () => ({ text: 'answer' })
      }
    }
  });
  gateway.ready = true;
  gateway.started = true;
  gateway.transportReady = true;
  t.after(async () => { await gateway.stop().catch(() => {}); });
  // Notices reply through the live message's channel, as they do for a Discord event.
  const live = id => ({ ...f.state.getMessage(id), channel: channel(f.state.getMessage(id).channelId) });
  return { gateway, sends, parentCalls, live };
}

test('when the cause repeats on the parent route, a lasting start failure holds the message until a release, as on main',
  { timeout: 5_000 }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    humanMessage(f, '9010', 'first');
    const lasting = Object.assign(new Error('spawn codex ENOENT. Make the executable available on the Gateway PATH'), { code: 'ENOENT' });
    const { gateway, sends, parentCalls, live } = gatewayWithParent(t, f,
      () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: lasting, noAnswer: true, appServerStartFailed: true }));
    const outcome = await gateway.consumer.processAccepted(live('9010'), null, { awaitDispatchOutcome: true });
    await gateway.consumer.waitForNativeWork();
    assert.equal(outcome.status, COURIER_OUTCOMES.NOT_SUBMITTED);
    assert.equal(gateway.notSubmittedFollowUp.heldAfterLaunchFailure('9010'), true);
    const again = await gateway.consumer.processAccepted(f.state.getMessage('9010'), null, { awaitDispatchOutcome: true });
    assert.equal(again.heldAfterLaunchFailure, true);
    assert.deepEqual(parentCalls, ['9010']);
    assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.ACCEPTED);
    assert.deepEqual(sends, []);
  });

test('when the cause repeats on the parent route, a timeout gets one notice and the timed retry', { timeout: 5_000 }, async t => {
  const f = fixture(t, { includeInitialAgent: false });
  humanMessage(f, '9010', 'first');
  const { gateway, sends, parentCalls, live } = gatewayWithParent(t, f,
    () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error('Codex app server did not reply within 30000 ms'), noAnswer: true }));
  await gateway.consumer.processAccepted(live('9010'), null, { awaitDispatchOutcome: true });
  await until(() => sends.length === 1, 'the retry notice', 3_000);
  assert.match(sends[0], /^A delivery attempt for this message got no answer: .*The Gateway will retry it on its own\.$/);
  assert.equal(gateway.recoveryHandoff.isPending('not-submitted 9010'), true);
  assert.deepEqual(parentCalls, ['9010']);
});

test('when the cause repeats on the parent route, a refusal at initialize ends the message with one notice', { timeout: 5_000 }, async t => {
  const f = fixture(t, { includeInitialAgent: false });
  humanMessage(f, '9010', 'first');
  const { gateway, sends, parentCalls, live } = gatewayWithParent(t, f,
    () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error(INITIALIZE_REFUSED), refused: true, beforeWrite: true }));
  await gateway.consumer.processAccepted(live('9010'), null, { awaitDispatchOutcome: true });
  await until(() => sends.length === 1, 'the failure notice', 3_000);
  assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(sends[0], `This message was not delivered: ${INITIALIZE_REFUSED}. It will not be tried again. Send it again to retry.`);
  assert.deepEqual(parentCalls, ['9010']);
});
