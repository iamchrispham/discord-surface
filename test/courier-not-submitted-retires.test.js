'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setImmediate: turn } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { createBindingWakeController, recoverCourier } = require('../src/cli');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { CodexProvider, runCodex } = require('../src/native');
const { COURIER_OUTCOMES, COURIER_RECEIPT_KINDS, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { COURIER_OUTCOME_REASONS, COURIER_RECOVERY_TRIGGERS } = require('../src/state/courier-route');
const { createWatcherNotice, encodeWatcherNotice } = require('../src/watcher-notice');
const { COURIER_NATIVE, PARENT_NATIVE, RECIPIENT_THREAD, TOKEN, consumerFor, fixture, humanMessage, preparedInput } =
  require('./courier-route-fixture');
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

test('after a retirement, a lasting parent launch failure is not tried again on an ordinary pass and each release makes one attempt',
  { timeout: 5_000 }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    humanMessage(f, '9010', 'first');
    const lasting = () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, noAnswer: true, appServerStartFailed: true,
      error: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) });
    const answers = [lasting, lasting, () => ({ status: COURIER_OUTCOMES.SUBMITTED })];
    const { gateway, parentCalls, live } = gatewayWithParent(t, f, () => answers.shift()());
    const settle = async () => {
      for (let n = 0; n < 6; n++) {
        await turn();
        await gateway.consumer.waitForNativeWork();
        await gateway.consumer.waitForReceipts();
      }
    };
    await gateway.consumer.processAccepted(live('9010'), null, { awaitDispatchOutcome: true });
    await settle();
    await gateway.reconcilePending(null, { messageIds: ['9010'] });
    await settle();
    assert.deepEqual(parentCalls, ['9010'], 'an ordinary pass tried the held launch again');
    await gateway.reconcilePending(null, { launchRelease: true });
    await settle();
    assert.deepEqual(parentCalls, ['9010', '9010']);
    await gateway.reconcilePending(null, { launchRelease: true });
    await settle();
    assert.deepEqual(parentCalls, ['9010', '9010', '9010']);
    assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.REPLIED);
  });

const refusedAtInitialize = () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, refused: true, beforeWrite: true,
  error: new Error(INITIALIZE_REFUSED) });

// Every call reaching the simulated Discord client is recorded in `calls`, whichever path makes it.
function threadChannel(calls = []) {
  return {
    id: '2000', type: ChannelType.PublicThread, guildId: '100', isThread: () => true, parentId: '1000',
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async id => { calls.push(['message fetch', id]); return { react: async () => { calls.push(['react', id]); } }; } },
    send: async payload => { calls.push(['send', payload.content]); return { id: `post-${calls.length}` }; }
  };
}

// A Gateway over the watcher fixture whose courier refuses its first request at initialize and queues every later one.
// `shared` carries the call records across a restart, and `failLookups` makes a channel lookup throw.
function watcherGateway(t, f, { fetchHistory = async () => [], shared = { courier: [], parent: [], calls: [], failLookups: false } } = {}) {
  const { courier, parent, calls } = shared;
  const channel = threadChannel(calls);
  const gateway = new DiscordGateway({
    state: f.state, stateDir: f.dir, courierRoute: { routeId: f.route.routeId }, fetchHistory,
    client: { user: { id: '1234' }, on() {}, off() {}, async destroy() {}, channels: { fetch: async key => {
      calls.push(['channel lookup', key]);
      if (shared.failLookups) throw new Error('lookup unavailable');
      return channel;
    } } },
    providers: { codex: {
      dispatchCourier: async envelope => {
        courier.push(envelope.messageId);
        return courier.length === 1 ? refusedAtInitialize() : { status: COURIER_OUTCOMES.SUBMITTED };
      },
      dispatch: async message => { parent.push(message.id); return { status: COURIER_OUTCOMES.SUBMITTED }; },
      observe: async () => ({ stopped: true })
    } }
  });
  gateway.ready = gateway.started = gateway.transportReady = true;
  const settle = async () => {
    for (let n = 0; n < 12; n++) {
      await turn();
      await gateway.recoveryPromise;
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
    }
  };
  return { gateway, courier, parent, calls, channel, settle };
}

const dispatchClaims = (state, id) => state.listReceiptsOfKind('dispatching', undefined, id).length;
const courierCommand = (id, attemptId) => `discord-surface recover --courier-message-id ${id} --courier-attempt-id ${attemptId}`;

test('a retired watcher notice held for explicit recovery makes no claim and no client call while a later message waits, and its recovery opens one successor',
  { timeout: 10_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const { f, message } = createWatcherFixture(t);
    const id = message.id;
    const { gateway, courier, parent, calls, settle } = watcherGateway(t, f);
    try {
      await gateway.consumer.processAccepted(message, undefined, { continueUntilFinal: false, awaitDispatchOutcome: true });
      await settle();
      gateway.consumer.processAccepted(humanMessage(f, '9021', 'later')).catch(() => {});
      await settle();
      for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60, 60]) {
        t.mock.timers.tick(seconds * 1000);
        await settle();
      }
      await gateway.reconcilePending();
      await settle();
      const first = f.state.getCourierAttempt(id).attempt.attemptId;
      assert.deepEqual({ claims: dispatchClaims(f.state, id), calls, courier, later: f.state.getMessage('9021').state },
        { claims: 1, calls: [], courier: [id], later: MESSAGE_STATES.ACCEPTED });
      assert.equal(f.state.statusHistory().heldSessions.find(row => row.messageId === id).endsWith, courierCommand(id, first));

      f.state.recoverCourierAttempt(id, first);
      await gateway.consumer.processAccepted(f.state.getMessage(id), undefined, { continueUntilFinal: false, awaitDispatchOutcome: true });
      // The successor's pickup deadline holds its work open on the mocked clock, so only turns pass here.
      for (let n = 0; n < 12; n++) await turn();
      assert.equal(f.state.getCourierAttempt(id).attempt.predecessorAttemptId, first);
      assert.deepEqual({ claims: dispatchClaims(f.state, id), courier }, { claims: 2, courier: [id, id] });

      recordNativeAcknowledgment(f.state, { provider: 'codex', messageId: id, nativeId: PARENT_NATIVE, generation: f.binding.generation });
      gateway.consumer.releaseAcknowledged(id);
      for (let n = 0; n < 24 && courier.length < 3; n++) await turn();
      assert.deepEqual(courier, [id, id, '9021']);
      assert.deepEqual(parent, []);
    } finally {
      await gateway.stop();
      t.mock.timers.reset();
    }
  });

test('a signed watcher notice from the Gateway listener that the courier refuses at initialize records one claim and its real cause',
  { timeout: 6_000 }, async t => {
    const f = fixture(t, { includeInitialAgent: false });
    f.state.setBindingReadiness('1000', 'ready');
    const armKey = 'listener-613';
    f.state.armWatcherNotice({ armKey, parentChannelId: '1000', childChannelId: '2000', provider: 'codex', nativeId: PARENT_NATIVE,
      generation: f.binding.generation, caller: { harness: 'codex', sessionId: PARENT_NATIVE, threadId: PARENT_NATIVE } });
    const packet = createWatcherNotice({ armKey, triggerKey: 'trigger-613', source: { ...f.route.target, channelId: '1000' },
      target: f.route.target, text: 'done' });
    const event = { id: '9010', guildId: '100', channelId: '2000', type: 0, author: { id: 'watcher-bot', bot: true },
      channel: threadChannel(), content: encodeWatcherNotice(packet, TOKEN), attachments: [] };
    const { gateway, courier, parent } = watcherGateway(t, f, { fetchHistory: async () => [event] });
    gateway.discordToken = TOKEN;
    try {
      gateway.boundMessage(event);
      await Promise.allSettled([...gateway.inFlight]);
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
      await turn();
      const stored = f.state.getMessage('9010');
      const { attempt, outcome } = f.state.getCourierAttempt('9010');
      assert.ok(stored.watcherNotice);
      assert.deepEqual({ state: stored.state, claims: dispatchClaims(f.state, '9010'), error: stored.error, cause: outcome.error, courier, parent },
        { state: MESSAGE_STATES.ACCEPTED, claims: 1, error: 'courier dispatch not_submitted', cause: INITIALIZE_REFUSED,
          courier: ['9010'], parent: [] });
      assert.equal(f.state.statusHistory().heldSessions.find(row => row.messageId === '9010').endsWith,
        courierCommand('9010', attempt.attemptId));
    } finally {
      await gateway.stop();
    }
  });

function heldRecord(t, restart) {
  const f = fixture(t, { includeInitialAgent: false });
  const message = humanMessage(f, '9010', 'older record');
  assert.equal(f.state.claimDispatch('9010').claimed, true);
  const claim = f.state.beginCourierAttempt('9010', preparedInput(f, message));
  f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED);
  if (restart) {
    f.state.close();
    f.replaceState(new SurfaceState(f.dbPath));
    f.state.recoverAfterRestart();
  } else {
    f.state.markNotSubmitted('9010', new Error('courier dispatch not_submitted'));
  }
  return { f, attemptId: claim.attempt.attemptId };
}

for (const restart of [false, true]) {
  test(`status names the courier recovery command for a message its unretired courier attempt holds, ${restart ? 'after a restart' : 'while the Gateway runs'}`,
    t => {
      const { f, attemptId } = heldRecord(t, restart);
      const hold = f.state.statusHistory().heldSessions.find(row => row.messageId === '9010');
      assert.deepEqual({ reason: hold.reason, endsWith: hold.endsWith }, { reason: 'not_submitted', endsWith: courierCommand('9010', attemptId) });
    });
}

test('status keeps the route command for a retired courier attempt whose parent attempt then failed', t => {
  const f = fixture(t, { includeInitialAgent: false });
  const message = humanMessage(f, '9010', 'retired then parent failed');
  assert.equal(f.state.claimDispatch('9010').claimed, true);
  const claim = f.state.beginCourierAttempt('9010', preparedInput(f, message));
  f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED,
    { reason: COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION });
  f.state.markNotSubmitted('9010', new Error('courier dispatch not_submitted'));
  assert.equal(f.state.claimDispatch('9010').claimed, true);
  f.state.markNotSubmitted('9010', new Error('Codex app server did not reply within 30000 ms'));
  const hold = f.state.statusHistory().heldSessions.find(row => row.messageId === '9010');
  assert.deepEqual({ reason: hold.reason, endsWith: hold.endsWith }, { reason: 'not_submitted', endsWith: 'discord-surface recover --intake-channel-id 1000' });
});

test('a record with a guard reason and a boundary reason is neither retired automatically nor recovered explicitly', t => {
  const f = fixture(t, { includeInitialAgent: false });
  const message = humanMessage(f, '9010', 'mixed record');
  assert.equal(f.state.claimDispatch('9010').claimed, true);
  const claim = f.state.beginCourierAttempt('9010', preparedInput(f, message));
  f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED, {
    reason: COURIER_OUTCOME_REASONS.QUEUE_SUBMISSION_REFUSED, guardReason: 'courier forwarding authorization held'
  });
  f.state.markNotSubmitted('9010', new Error('courier dispatch not_submitted'));
  assert.deepEqual(retirementReceipts(f.state, '9010'), []);
  assert.throws(() => f.state.recoverCourierAttempt('9010', claim.attempt.attemptId), /courier recovery refused: not_submitted/);
});

test('a store read that fails right after the retirement leaves the caller with the outcome of the work it awaited', { timeout: 5_000 }, async t => {
  const f = fixture(t, { includeInitialAgent: false });
  humanMessage(f, '9010', 'one');
  const parentCalls = [];
  const replies = [];
  const gateway = gatewayFor(t, f, async () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error('courier unavailable') }),
    { parentCalls, replies });
  const read = f.state.getCourierAttempt.bind(f.state);
  let failed = false;
  f.state.getCourierAttempt = (...args) => {
    if (!failed && retirementReceipts(f.state, '9010').length && f.state.getMessage('9010').state === MESSAGE_STATES.ACCEPTED) {
      failed = true;
      throw new Error('transient read');
    }
    return read(...args);
  };
  const outcome = await gateway.processAccepted(f.state.getMessage('9010'), null, { awaitDispatchOutcome: true });
  await gateway.waitForNativeWork();
  f.state.getCourierAttempt = read;
  assert.equal(failed, true);
  const delivered = f.state.getMessage('9010').state === MESSAGE_STATES.REPLIED;
  assert.equal(outcome.status, delivered ? COURIER_OUTCOMES.SUBMITTED : COURIER_OUTCOMES.NOT_SUBMITTED);
  if (!delivered) {
    await gateway.processAccepted(f.state.getMessage('9010'));
    await until(replied(f, ['9010']), 'the next pass to deliver', 3_000);
  }
  assert.deepEqual({ parentCalls, replies }, { parentCalls: ['9010'], replies: ['9010'] });
});

test('a held watcher notice makes no client call through a restart, a reconnect and a wake, and its recovery then delivers both messages',
  { timeout: 10_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const { f, message } = createWatcherFixture(t);
    const id = message.id;
    const shared = { courier: [], parent: [], calls: [], failLookups: false };
    let harness = watcherGateway(t, f, { shared });
    const held = () => ({ claims: dispatchClaims(f.state, id), calls: shared.calls, error: f.state.getMessage(id).error,
      thread: f.state.getThreadEnrollment('2000').state, unavailable: f.state.listReceiptsOfKind('recovery-unavailable', undefined, id).length });
    const expected = { claims: 1, calls: [], error: 'courier dispatch not_submitted', thread: 'ready', unavailable: 0 };
    try {
      await harness.gateway.consumer.processAccepted(message, undefined, { continueUntilFinal: false, awaitDispatchOutcome: true });
      await harness.settle();
      harness.gateway.consumer.processAccepted(humanMessage(f, '9021', 'later')).catch(() => {});
      await harness.settle();
      shared.failLookups = true;
      assert.deepEqual(held(), expected);

      await harness.gateway.stop();
      f.state.close();
      f.replaceState(new SurfaceState(f.dbPath));
      f.state.recoverAfterRestart();
      harness = watcherGateway(t, f, { shared });
      await harness.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, launchRelease: true });
      await harness.settle();
      assert.deepEqual(held(), expected, 'restart');

      harness.gateway.consumer.processAccepted(f.state.getMessage('9021')).catch(() => {});
      await harness.settle();
      harness.gateway.recoverTransport = async () => ({ state: 'ready', ready: true });
      assert.equal((await harness.gateway.beginReconnectRecovery('fixture reconnect')).ready, true);
      await harness.settle();
      assert.deepEqual(held(), expected, 'reconnect');

      const wake = createBindingWakeController({ getGateway: () => harness.gateway, isReady: () => harness.gateway.ready,
        isTransportReady: () => harness.gateway.transportReady });
      try {
        wake.request();
        await wake.wait();
      } finally {
        await wake.stop();
      }
      await harness.settle();
      assert.deepEqual(held(), expected, 'wake');
      assert.equal(f.state.getMessage('9021').state, MESSAGE_STATES.ACCEPTED);

      shared.failLookups = false;
      const first = f.state.getCourierAttempt(id).attempt.attemptId;
      f.state.recoverCourierAttempt(id, first);
      await harness.gateway.consumer.processAccepted(f.state.getMessage(id), undefined, { continueUntilFinal: false, awaitDispatchOutcome: true });
      for (let n = 0; n < 12; n++) await turn();
      assert.equal(f.state.getCourierAttempt(id).attempt.predecessorAttemptId, first);
      assert.equal(dispatchClaims(f.state, id), 2);
      recordNativeAcknowledgment(f.state, { provider: 'codex', messageId: id, nativeId: PARENT_NATIVE, generation: f.binding.generation });
      harness.gateway.consumer.releaseAcknowledged(id);
      for (let n = 0; n < 24 && shared.courier.length < 3; n++) await turn();
      assert.deepEqual({ courier: shared.courier, parent: shared.parent }, { courier: [id, id, '9021'], parent: [] });
    } finally {
      await harness.gateway.stop();
      t.mock.timers.reset();
    }
  });

// One message accepted behind a retired courier attempt, and a later one waiting in the same session.
async function recheckAfterRetirement(t, { prepare, parentOutcome }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t, { includeInitialAgent: false });
  const first = humanMessage(f, '9010', 'first');
  const later = humanMessage(f, '9011', 'later');
  const parentCalls = [];
  const channel = { id: '1000', guildId: '100', isThread: () => false, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({ react: async () => {} }) }, send: async () => ({ id: 'post' }) };
  const gateway = new DiscordGateway({
    state: f.state, stateDir: f.dir, courierRoute: { routeId: f.route.routeId }, fetchHistory: async () => [],
    client: { user: { id: '1234' }, on() {}, off() {}, async destroy() {}, channels: { fetch: async () => channel } },
    providers: { codex: {
      dispatchCourier: async () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error('Codex app server sent an oversized line') }),
      dispatch: async message => { parentCalls.push(message.id); return parentOutcome(); },
      observe: async () => ({ stopped: true })
    } }
  });
  gateway.ready = gateway.started = gateway.transportReady = true;
  const settle = async () => {
    for (let n = 0; n < 12; n++) {
      await turn();
      await gateway.recoveryPromise;
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
    }
  };
  try {
    await prepare({ f, gateway, first, channel, settle });
    gateway.consumer.processAccepted({ ...later, channel }).catch(() => {});
    await settle();
    for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60, 60]) {
      t.mock.timers.tick(seconds * 1000);
      await settle();
    }
    return { parentCalls, f };
  } finally {
    await gateway.stop();
    t.mock.timers.reset();
  }
}

test('a parent attempt that fails after a retirement is not tried again by the checks of a later message', { timeout: 8_000 }, async t => {
  const { parentCalls, f } = await recheckAfterRetirement(t, {
    parentOutcome: () => ({ status: COURIER_OUTCOMES.NOT_SUBMITTED, error: new Error('Codex app server sent an oversized line') }),
    prepare: async ({ gateway, first, channel, settle }) => {
      await gateway.consumer.processAccepted({ ...first, channel }, null, { awaitDispatchOutcome: true });
      await settle();
    }
  });
  assert.deepEqual(parentCalls, ['9010']);
  assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.ACCEPTED);
});

for (const [label, retire] of [
  ['a stop before the queue request', (f, claim) => {
    f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED,
      { reason: COURIER_OUTCOME_REASONS.STOPPED_BEFORE_QUEUE_SUBMISSION });
    f.state.markNotSubmitted('9010', new Error('courier dispatch not_submitted'));
  }],
  ['the pickup deadline', (f, claim) => {
    f.state.recordCourierOutcome('9010', claim.attempt.attemptId, COURIER_OUTCOMES.SUBMITTED);
    f.state.markSubmitted('9010');
    f.state.recoverCourierAttempt('9010', claim.attempt.attemptId, COURIER_RECOVERY_TRIGGERS.PICKUP_DEADLINE);
  }]
]) {
  test(`a retirement by ${label} that no dispatch has followed still gets its one parent dispatch from the checks of a later message`,
    { timeout: 8_000 }, async t => {
      const { parentCalls, f } = await recheckAfterRetirement(t, {
        parentOutcome: () => ({ status: COURIER_OUTCOMES.SUBMITTED }),
        prepare: async ({ f: fx, first }) => {
          assert.equal(fx.state.claimDispatch('9010').claimed, true);
          const claim = fx.state.beginCourierAttempt('9010', preparedInput(fx, first));
          retire(fx, claim);
          assert.equal(fx.state.getMessage('9010').state, MESSAGE_STATES.ACCEPTED);
          assert.equal(retirementReceipts(fx.state, '9010').length, 1);
        }
      });
      assert.deepEqual(parentCalls, ['9010']);
      assert.equal(f.state.getMessage('9010').state, MESSAGE_STATES.SUBMITTED);
    });
}
