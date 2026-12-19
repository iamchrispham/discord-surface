'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { recoverCourier } = require('../src/cli');
const { DiscordGateway } = require('../src/discord');
const { COURIER_OUTCOMES, COURIER_RECEIPT_KINDS, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { COURIER_RECOVERY_TRIGGERS } = require('../src/state/courier-route');
const { COURIER_NATIVE, consumerFor, fixture, humanMessage } = require('./courier-route-fixture');
const { beginPredecessor, createWatcherFixture, deadline, forwardClaims, forwardEvent, receiptCount, reopen, retirementReceipts,
  scenarioConsumer } = require('./helpers/watcher-retired-recovery.cjs');

const NOTICE = '9020';
const LATER = '9030';
const courierCommand = attemptId => `discord-surface recover --courier-message-id ${NOTICE} --courier-attempt-id ${attemptId}`;

// A Gateway over a simulated Discord client. Every courier and parent dispatch is recorded by message id.
function gatewayFor(t, f, calls) {
  const thread = { id: '2000', type: ChannelType.PublicThread, guildId: '100', isThread: () => true, parentId: '1000',
    permissionsFor: () => ({ has: () => true }), messages: { fetch: async () => ({ react: async () => {} }) },
    send: async () => ({ id: 'post' }) };
  const parent = { ...thread, id: '1000', type: ChannelType.GuildText, isThread: () => false, parentId: null };
  const gateway = new DiscordGateway({
    state: f.state, stateDir: f.dir, courierRoute: { routeId: f.selectedRouteId || f.route.routeId }, fetchHistory: async () => [],
    client: { user: { id: '1234' }, on() {}, off() {}, async destroy() {},
      channels: { fetch: async key => (key === '2000' ? thread : parent) } },
    providers: { codex: {
      dispatchCourier: async envelope => { calls.courier.push(envelope.messageId); return { status: COURIER_OUTCOMES.SUBMITTED }; },
      dispatch: async message => { calls.parent.push(message.id); return { status: COURIER_OUTCOMES.SUBMITTED }; },
      observe: async message => ({ text: `answer for ${message.id}` })
    } }
  });
  gateway.ready = gateway.started = gateway.transportReady = true;
  t.after(() => gateway.stop());
  const settle = async () => {
    for (let n = 0; n < 12; n++) {
      await turn();
      await gateway.recoveryPromise;
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
    }
  };
  const pass = async () => {
    await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, launchRelease: true });
    await settle();
  };
  return { gateway, settle, pass };
}

async function restart(t, f, calls, harness) {
  await harness.gateway.stop();
  f.state.close();
  f.replaceState(new SurfaceState(f.dbPath));
  f.state.recoverAfterRestart();
  return gatewayFor(t, f, calls);
}

// A signed notice whose submitted courier attempt was retired by `trigger`.
function retiredNotice(t, trigger) {
  const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
  const { input, claim } = beginPredecessor(f, message);
  f.state.recordCourierOutcome(NOTICE, claim.attempt.attemptId, COURIER_OUTCOMES.SUBMITTED);
  f.state.markSubmitted(NOTICE);
  assert.equal(f.state.recoverCourierAttempt(NOTICE, claim.attempt.attemptId, trigger).retired, true);
  return { f, input, attemptId: claim.attempt.attemptId };
}

function moveRoute(f) {
  f.state.registerCourierRoute({ ...f.route, routeGeneration: f.route.routeGeneration + 1 });
}

function runCommand(f, attemptId) {
  const printed = [];
  recoverCourier({ 'state-dir': f.dir, db: f.dbPath, 'courier-message-id': NOTICE, 'courier-attempt-id': attemptId },
    { print: value => printed.push(value) });
  return printed[0];
}

// A notice whose uncertain courier delivery was resolved by `recover --message-id N --resolution not_submitted`.
async function noticeRecoveredAsNotSubmitted(t) {
  const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
  const consumer = consumerFor(f, {
    dispatchCourier: async () => ({ status: COURIER_OUTCOMES.UNCERTAIN, error: new Error('queue response unavailable') })
  });
  try {
    await consumer.processAccepted(message, undefined, { continueUntilFinal: false, awaitDispatchOutcome: true });
    await consumer.waitForNativeWork();
  } finally {
    consumer.abortNativeWork();
    await consumer.waitForNativeWork();
  }
  assert.equal(f.state.reconcileUncertain(NOTICE, 'not_submitted').state, MESSAGE_STATES.ACCEPTED);
  return { f, notice: f.state.getMessage(NOTICE), attemptId: f.state.getCourierAttempt(NOTICE).attempt.attemptId };
}

const heldRow = f => f.state.statusHistory().heldSessions.find(row => row.messageId === NOTICE);
const notExecuted = f => f.state.listReceiptsOfKind('accepted-not-executed', undefined, NOTICE).map(row => JSON.parse(row.detail));
const projected = f => f.state.getCourierDeliveryStatus(NOTICE).map(row => [row.recoveryEligible, row.recoveryReason]);

for (const trigger of [COURIER_RECOVERY_TRIGGERS.EXPLICIT, COURIER_RECOVERY_TRIGGERS.PICKUP_DEADLINE]) {
  for (const restartAt of ['nowhere', 'before the release', 'after the release']) {
    test(`a notice retired by ${trigger} whose route moved is released by the printed courier command, restart ${restartAt}, ` +
      'and the later instruction is dispatched once', { timeout: 10_000 }, async t => {
      const { f, input, attemptId } = retiredNotice(t, trigger);
      const notice = f.state.getMessage(NOTICE);
      moveRoute(f);
      humanMessage(f, LATER, 'later instruction');
      const calls = { courier: [], parent: [] };
      let harness = gatewayFor(t, f, calls);
      await harness.gateway.consumer.processAccepted(f.state.getMessage(NOTICE), undefined,
        { continueUntilFinal: false, awaitDispatchOutcome: true });
      harness.gateway.consumer.processAccepted(f.state.getMessage(LATER)).catch(() => {});
      await harness.pass();
      assert.deepEqual({ calls, later: f.state.getMessage(LATER).state }, { calls: { courier: [], parent: [] }, later: MESSAGE_STATES.ACCEPTED });
      if (restartAt === 'before the release') harness = await restart(t, f, calls, harness);

      const { reason, waiting, endsWith } = heldRow(f);
      const projection = f.state.getCourierDeliveryStatus(NOTICE).map(row => [row.recoveryEligible, row.recoveryReason]);
      const attemptsBefore = f.state.listReceiptsOfKind(COURIER_RECEIPT_KINDS.ATTEMPT, undefined, NOTICE).length;
      const retirementsBefore = retirementReceipts(f.state, NOTICE).length;

      const released = runCommand(f, attemptId);
      if (restartAt === 'after the release') harness = await restart(t, f, calls, harness);
      await harness.pass();
      assert.deepEqual({ calls, later: f.state.getMessage(LATER).state, notice: f.state.getMessage(NOTICE).state },
        { calls: { courier: [LATER], parent: [] }, later: MESSAGE_STATES.REPLIED, notice: MESSAGE_STATES.REJECTED });
      assert.deepEqual({ retired: released.retired, duplicate: released.duplicate, released: released.released },
        { retired: true, duplicate: false, released: true });
      assert.deepEqual({ reason, waiting, endsWith, projection },
        { reason: 'not_submitted', waiting: 1, endsWith: courierCommand(attemptId), projection: [[true, 'release_required']] });
      assert.equal(heldRow(f), undefined);
      const [disposition] = notExecuted(f);
      assert.deepEqual(disposition, {
        nativeId: notice.nativeId, generation: notice.generation,
        evidenceScope: 'courier recovery released a retired notice whose signed courier route moved to a new generation or was revoked',
        source: 'courier-recovery', attemptId, route: { routeId: f.route.routeId, routeGeneration: f.route.routeGeneration }
      });

      const receipts = receiptCount(f.state);
      const repeated = runCommand(f, attemptId);
      assert.deepEqual({ retired: repeated.retired, duplicate: repeated.duplicate, released: repeated.released },
        { retired: true, duplicate: true, released: true });
      assert.equal(receiptCount(f.state), receipts);
      harness = await restart(t, f, calls, harness);
      await harness.pass();
      assert.deepEqual(calls, { courier: [LATER], parent: [] });

      assert.throws(() => f.state.claimCourierForward(f.route.routeId, forwardEvent(f, notice, input.prompt)), /not eligible|refused/);
      assert.throws(() => f.state.readCourierInput(f.route.routeId, NOTICE, attemptId, COURIER_NATIVE, f.dir), /not eligible|refused/);
      assert.deepEqual(forwardClaims(f.state, NOTICE), []);
      const kept = f.state.getMessage(NOTICE);
      assert.deepEqual({ content: kept.content, nativeId: kept.nativeId, generation: kept.generation, state: kept.state,
        attempts: f.state.listReceiptsOfKind(COURIER_RECEIPT_KINDS.ATTEMPT, undefined, NOTICE).length,
        retirements: retirementReceipts(f.state, NOTICE).length, latest: f.state.getCourierAttempt(NOTICE).attempt.attemptId },
      { content: notice.content, nativeId: notice.nativeId, generation: notice.generation, state: MESSAGE_STATES.REJECTED,
        attempts: attemptsBefore, retirements: retirementsBefore, latest: attemptId });
    });
  }
}

for (const change of ['replaced', 'reactivated']) {
  test(`a notice retired by message recovery whose route was ${change} is released by the printed courier command ` +
    'across restarts, and the later instruction is dispatched once', { timeout: 10_000 }, async t => {
    const { f, notice, attemptId } = await noticeRecoveredAsNotSubmitted(t);
    humanMessage(f, LATER, 'later instruction');
    if (change === 'reactivated') f.state.revokeCourierRoute(f.route.routeId);
    moveRoute(f);
    reopen(f).recoverAfterRestart();
    const calls = { courier: [], parent: [] };
    let harness = gatewayFor(t, f, calls);
    await harness.pass();
    assert.deepEqual({ calls, later: f.state.getMessage(LATER).state, endsWith: heldRow(f)?.endsWith, projection: projected(f) },
      { calls: { courier: [], parent: [] }, later: MESSAGE_STATES.ACCEPTED, endsWith: courierCommand(attemptId),
        projection: [[true, 'release_required']] });

    const released = runCommand(f, attemptId);
    harness = await restart(t, f, calls, harness);
    await harness.pass();
    assert.deepEqual({ duplicate: released.duplicate, released: released.released, calls, heldRow: heldRow(f),
      notice: f.state.getMessage(NOTICE).state, later: f.state.getMessage(LATER).state },
    { duplicate: false, released: true, calls: { courier: [LATER], parent: [] }, heldRow: undefined,
      notice: MESSAGE_STATES.REJECTED, later: MESSAGE_STATES.REPLIED });
    assert.deepEqual(notExecuted(f), [{
      nativeId: notice.nativeId, generation: notice.generation,
      evidenceScope: 'courier recovery released a retired notice whose signed courier route moved to a new generation or was revoked',
      source: 'courier-recovery', attemptId, route: { routeId: f.route.routeId, routeGeneration: f.route.routeGeneration }
    }]);

    const receipts = receiptCount(f.state);
    const repeated = runCommand(f, attemptId);
    harness = await restart(t, f, calls, harness);
    await harness.pass();
    assert.deepEqual({ duplicate: repeated.duplicate, released: repeated.released, receipts: receiptCount(f.state), calls },
      { duplicate: true, released: true, receipts, calls: { courier: [LATER], parent: [] } });
  });
}

test('released before the later instruction arrives, the instruction is dispatched once and the notice never', { timeout: 10_000 }, async t => {
  const { f, attemptId } = retiredNotice(t, COURIER_RECOVERY_TRIGGERS.PICKUP_DEADLINE);
  moveRoute(f);
  assert.equal(runCommand(f, attemptId).released, true);
  humanMessage(f, LATER, 'later instruction');
  const calls = { courier: [], parent: [] };
  const { gateway, pass } = gatewayFor(t, f, calls);
  gateway.consumer.processAccepted(f.state.getMessage(LATER)).catch(() => {});
  await pass();
  assert.deepEqual(calls, { courier: [LATER], parent: [] });
});

for (const selected of [null, 'route-2']) {
  test(`a retired notice whose signed route was revoked, ${selected ? 'with another route selected' : 'with nothing registered after it'}, ` +
    'is released by the printed courier command and the later instruction is dispatched once', { timeout: 10_000 }, async t => {
    const { f, attemptId } = retiredNotice(t, COURIER_RECOVERY_TRIGGERS.EXPLICIT);
    humanMessage(f, LATER, 'later instruction');
    f.state.revokeCourierRoute(f.route.routeId, 'fixture route revoked');
    if (selected) {
      f.state.registerCourierRoute({ ...f.route, routeId: selected });
      f.selectedRouteId = selected;
    }
    const calls = { courier: [], parent: [] };
    let harness = gatewayFor(t, f, calls);
    harness.gateway.consumer.processAccepted(f.state.getMessage(LATER)).catch(() => {});
    await harness.pass();
    assert.deepEqual({ calls, later: f.state.getMessage(LATER).state, endsWith: heldRow(f)?.endsWith, projection: projected(f) },
      { calls: { courier: [], parent: [] }, later: MESSAGE_STATES.ACCEPTED, endsWith: courierCommand(attemptId),
        projection: [[true, 'release_required']] });

    const released = runCommand(f, attemptId);
    harness = await restart(t, f, calls, harness);
    await harness.pass();
    // With no active route at all, the later instruction is then refused for its own missing route, as any message is.
    const later = selected
      ? { calls: { courier: [LATER], parent: [] }, state: MESSAGE_STATES.REPLIED, held: [] }
      : { calls: { courier: [], parent: [] }, state: MESSAGE_STATES.ACCEPTED,
        held: [[LATER, 'not_submitted', 'discord-surface recover --intake-channel-id 1000']] };
    assert.deepEqual({ duplicate: released.duplicate, released: released.released, notice: f.state.getMessage(NOTICE).state,
      dispositions: notExecuted(f).length, later: { calls, state: f.state.getMessage(LATER).state,
        held: f.state.statusHistory().heldSessions.map(row => [row.messageId, row.reason, row.endsWith]) } },
    { duplicate: false, released: true, notice: MESSAGE_STATES.REJECTED, dispositions: 1, later });
  });
}

test('a notice not yet retired when its route moved takes two runs: the first retires, status names the command, the second releases', t => {
  const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
  const { claim } = beginPredecessor(f, message);
  const { attemptId } = claim.attempt;
  f.state.recordCourierOutcome(NOTICE, attemptId, COURIER_OUTCOMES.SUBMITTED);
  f.state.markSubmitted(NOTICE);
  moveRoute(f);
  const first = runCommand(f, attemptId);
  assert.deepEqual({ retired: first.retired, duplicate: first.duplicate, released: first.released, endsWith: heldRow(f)?.endsWith,
    projection: projected(f) }, { retired: true, duplicate: false, released: undefined, endsWith: courierCommand(attemptId),
    projection: [[true, 'release_required']] });
  const second = runCommand(f, attemptId);
  assert.deepEqual({ released: second.released, notice: f.state.getMessage(NOTICE).state, dispositions: notExecuted(f).length },
    { released: true, notice: MESSAGE_STATES.REJECTED, dispositions: 1 });
});

test('an uncertain notice whose route moved is refused by the courier command until message recovery retires it, then released',
  t => {
    const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
    const { claim } = beginPredecessor(f, message);
    const { attemptId } = claim.attempt;
    f.state.markUncertain(NOTICE, new Error('fixture uncertain queue outcome'));
    f.state.recordCourierOutcome(NOTICE, attemptId, COURIER_OUTCOMES.UNCERTAIN);
    humanMessage(f, LATER, 'later instruction');
    moveRoute(f);
    const before = { receipts: receiptCount(f.state), row: f.state.getMessage(NOTICE) };
    assert.throws(() => runCommand(f, attemptId), /courier recovery refused: not_submitted/);
    assert.throws(() => runCommand(f, attemptId), /courier recovery refused: not_submitted/);
    assert.deepEqual({ receipts: receiptCount(f.state), row: f.state.getMessage(NOTICE), reason: heldRow(f)?.reason,
      endsWith: heldRow(f)?.endsWith }, { ...before, reason: 'uncertain_delivery',
      endsWith: `discord-surface recover --message-id ${NOTICE} --resolution <submitted|not_submitted|hold_released>` });

    f.state.reconcileUncertain(NOTICE, 'not_submitted');
    assert.deepEqual({ released: runCommand(f, attemptId).released, notice: f.state.getMessage(NOTICE).state },
      { released: true, notice: MESSAGE_STATES.REJECTED });
  });

test('a release for another attempt, or while the notice is being dispatched, writes nothing', t => {
  const { f, attemptId } = retiredNotice(t, COURIER_RECOVERY_TRIGGERS.PICKUP_DEADLINE);
  moveRoute(f);
  const before = receiptCount(f.state);
  assert.throws(() => f.state.recoverCourierAttempt(NOTICE, 'another-attempt'), /courier recovery refused: stale_attempt/);
  assert.equal(f.state.claimDispatch(NOTICE).claimed, true);
  const writes = receiptCount(f.state);
  assert.throws(() => f.state.recoverCourierAttempt(NOTICE, attemptId), /courier recovery refused: not_submitted/);
  assert.deepEqual({ receipts: receiptCount(f.state), state: f.state.getMessage(NOTICE).state, released: notExecuted(f) },
    { receipts: writes, state: MESSAGE_STATES.DISPATCHING, released: [] });
  assert.equal(writes, before + 1);
});

// As on main: each test below passes before the release case exists.

for (const trigger of [COURIER_RECOVERY_TRIGGERS.EXPLICIT, COURIER_RECOVERY_TRIGGERS.PICKUP_DEADLINE]) {
  test(`as on main, a notice retired by ${trigger} whose route did not move is never released and its courier successor runs`,
    { timeout: 10_000 }, async t => {
      const { f, attemptId } = retiredNotice(t, trigger);
      const recovered = f.state.recoverCourierAttempt(NOTICE, attemptId);
      assert.deepEqual({ retired: recovered.retired, duplicate: recovered.duplicate, released: recovered.released },
        { retired: true, duplicate: trigger === COURIER_RECOVERY_TRIGGERS.EXPLICIT, released: undefined });
      const courier = [];
      const direct = [];
      const consumer = scenarioConsumer(f, { courier, direct });
      const { controller, expired, clear } = deadline();
      try {
        await Promise.race([consumer.processAccepted(f.state.getMessage(NOTICE), controller.signal,
          { continueUntilFinal: false, awaitDispatchOutcome: true }), expired]);
      } finally {
        clear();
        controller.abort();
        consumer.abortNativeWork();
        await consumer.waitForNativeWork();
      }
      assert.deepEqual({ courier: courier.map(envelope => envelope.messageId), direct, released: notExecuted(f),
        predecessor: f.state.getCourierAttempt(NOTICE).attempt.predecessorAttemptId },
      { courier: [NOTICE], direct: [], released: [], predecessor: attemptId });
    });
}

test('as on main, a notice retired by message recovery whose route did not move is resent through the courier and never released',
  { timeout: 10_000 }, async t => {
    const { f, attemptId } = await noticeRecoveredAsNotSubmitted(t);
    humanMessage(f, LATER, 'later instruction');
    const before = receiptCount(f.state);
    const projection = projected(f);
    assert.throws(() => f.state.recoverCourierAttempt(NOTICE, attemptId), /courier recovery refused: not_submitted/);
    assert.deepEqual({ receipts: receiptCount(f.state), projection, awaits: f.state.awaitsExplicitCourierRecovery(f.state.getMessage(NOTICE)) },
      { receipts: before, projection: [[false, 'not_submitted']], awaits: false });
    reopen(f).recoverAfterRestart();
    const calls = { courier: [], parent: [] };
    await gatewayFor(t, f, calls).pass();
    assert.deepEqual({ calls, released: notExecuted(f), predecessor: f.state.getCourierAttempt(NOTICE).attempt.predecessorAttemptId },
      { calls: { courier: [NOTICE, LATER], parent: [] }, released: [], predecessor: attemptId });
  });

test('as on main, an uncertain courier outcome is neither retired nor released after its route moved', t => {
  const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
  const { claim } = beginPredecessor(f, message);
  f.state.markUncertain(NOTICE, new Error('fixture uncertain queue outcome'));
  f.state.recordCourierOutcome(NOTICE, claim.attempt.attemptId, COURIER_OUTCOMES.UNCERTAIN);
  moveRoute(f);
  const before = receiptCount(f.state);
  assert.throws(() => f.state.recoverCourierAttempt(NOTICE, claim.attempt.attemptId), /courier recovery refused: not_submitted/);
  assert.deepEqual({ receipts: receiptCount(f.state), state: f.state.getMessage(NOTICE).state, retirements: retirementReceipts(f.state, NOTICE) },
    { receipts: before, state: MESSAGE_STATES.UNCERTAIN, retirements: [] });
});

test('as on main, a notice whose attempt is not retired is refused after its route moved', t => {
  const { f, message } = createWatcherFixture(t, { messageId: NOTICE });
  const { claim } = beginPredecessor(f, message);
  moveRoute(f);
  const before = receiptCount(f.state);
  assert.throws(() => f.state.recoverCourierAttempt(NOTICE, claim.attempt.attemptId), /courier recovery refused: not_submitted/);
  assert.deepEqual({ receipts: receiptCount(f.state), state: f.state.getMessage(NOTICE).state },
    { receipts: before, state: MESSAGE_STATES.DISPATCHING });
});

test('as on main, a native acknowledgment keeps a retired notice whose route moved from being released or forwarded', t => {
  const { f, input, attemptId } = retiredNotice(t, COURIER_RECOVERY_TRIGGERS.EXPLICIT);
  moveRoute(f);
  const notice = f.state.getMessage(NOTICE);
  assert.equal(f.state.claimDispatch(NOTICE).claimed, true);
  recordNativeAcknowledgment(f.state, { provider: 'codex', messageId: NOTICE, nativeId: notice.nativeId, generation: notice.generation });
  for (const phase of ['before restart', 'after restart']) {
    if (phase === 'after restart') reopen(f).recoverAfterRestart();
    const before = receiptCount(f.state);
    try { f.state.recoverCourierAttempt(NOTICE, attemptId); } catch {}
    assert.throws(() => f.state.claimCourierForward(f.route.routeId, forwardEvent(f, notice, input.prompt)), /not eligible|refused/);
    assert.deepEqual({ receipts: receiptCount(f.state), released: notExecuted(f), claims: forwardClaims(f.state, NOTICE) },
      { receipts: before, released: [], claims: [] }, phase);
  }
  assert.equal(f.state.getMessage(NOTICE).state, MESSAGE_STATES.SUBMITTED);
});

test('as on main, with no route change and no held notice, a session dispatches in order', { timeout: 10_000 }, async t => {
  const f = fixture(t, { includeInitialAgent: false });
  humanMessage(f, '9010', 'first');
  humanMessage(f, '9011', 'second');
  const courierCalls = [];
  const replies = [];
  const consumer = consumerFor(f, { courierCalls, replies });
  t.after(async () => {
    consumer.abortNativeWork();
    await consumer.waitForNativeWork();
  });
  await Promise.all(['9010', '9011'].map(id => consumer.processAccepted(f.state.getMessage(id))));
  assert.deepEqual({ courier: courierCalls.map(call => call.envelope.messageId), replies: replies.map(reply => reply.messageId) },
    { courier: ['9010', '9011'], replies: ['9010', '9011'] });
});
