'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const canonical = require('../src/decision-canonical');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { canonicalRoute, click, closeFixture, fixture, presentation } = require('./decision-state-fixture');

const START = 1_765_000_000_000;
const PARENT = 'channel';
const THREAD = '78301';
const FIRST = '78302';
const SECOND = '78303';
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture();
  const { state } = f;
  const attempts = new Map();
  const repaired = new Set();
  const holds = new Map();
  const targets = new Map();
  const unrecordedNotices = [];
  const retryFirings = [];
  const elapsed = () => (Date.now() - START) / 1000;

  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    const id = stateRoot.split('/').at(-2);
    attempts.get(id).push(elapsed());
    if (holds.has(id)) await holds.get(id);
    if (!repaired.has(id)) throw new Error('simulated answer store unavailable');
    return { replay: { executable, stateRoot, telegramRoot: environment.TELEGRAM_ROOT, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (route, op, input) => {
    const id = route.replay.stateRoot.split('/').at(-2);
    const record = { qid: input.qid, question_generation: input.generation, target: targets.get(id), answer: 'approve' };
    return { status: RUN.COMPLETE, payload: op === OPS.SETTLE ? { ok: true } : {
      ok: true, ...record, answer: record, operation: OPS.READ, evidence_name: 'answer.json', source: 'current'
    } };
  });
  const gateway = new DiscordGateway({
    state, logger() {}, providers: { codex: { async dispatch() { return { status: 'submitted' }; } } },
    client: {
      user: { id: 'bot' }, application: { id: 'application' }, on() {}, off() {}, async destroy() {},
      channels: { async fetch(id) {
        return { id, guildId: 'guild', parentId: id === THREAD ? PARENT : null,
          type: id === THREAD ? ChannelType.PublicThread : ChannelType.GuildText,
          isThread: () => id === THREAD, permissionsFor: () => ({ has: () => true }),
          async send({ content }) {
            if (content?.includes('Your answer has not been recorded yet.')) unrecordedNotices.push(elapsed());
            return { id: 'simulated-notice' };
          } };
      } }
    },
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } })
  });
  t.mock.method(gateway, 'projectDecisionMessage', async () => {});
  gateway.started = gateway.ready = gateway.transportReady = true;
  const startRecovery = gateway.startDecisionRecovery.bind(gateway);
  t.mock.method(gateway, 'startDecisionRecovery', (...args) => {
    if (args[2] === true) retryFirings.push(elapsed());
    return startRecovery(...args);
  });
  t.after(async () => {
    try { await gateway.stop(); } finally { closeFixture(f); }
  });

  async function drain() {
    await new Promise(resolve => setImmediate(resolve));
    await gateway.decisionRecoveryPromise;
    await new Promise(resolve => setImmediate(resolve));
  }

  async function owe(id, { parent = PARENT, thread = THREAD, deleted = false, occurrence = id } = {}) {
    attempts.set(id, []);
    targets.set(id, 'run:' + occurrence);
    const binding = state.getBinding(parent);
    const channelId = thread ?? parent;
    if (thread) {
      state.enrollThread({ threadId: thread, parentChannelId: parent, guildId: 'guild', adoptionCutoff: '100' }, binding);
      state.markThreadBoundary(thread, 'ready');
    }
    const saved = presentation(state, { channelId, binding, presentationId: 'presentation-' + id,
      requestId: 'request-' + id, qid: 'question-' + occurrence, target: targets.get(id),
      canonicalRoute: canonicalRoute(f.dir, id), content: 'Synthetic question' });
    assert.equal(state.registerDecisionPresentation(saved).created, true);
    state.recordDecisionPresentationOutcome(saved.presentationId, 'sent', 'message-' + id);
    if (deleted) {
      assert.equal(state.admitDecisionClickAndBeginCallback(click(state, {
        interactionId: id, presentationId: saved.presentationId, channelId, binding, messageId: 'message-' + id
      })).accepted, true);
      state.recordDecisionCallbackOutcome(id, 'sent');
      state.retireDeletedThread(thread);
      await gateway.startDecisionRecovery();
    } else {
      await gateway.handleInteraction({
        type: 3, id, applicationId: 'application', guildId: 'guild', channelId, token: 'simulated-token',
        user: { id: 'operator' }, message: { id: 'message-' + id }, componentType: 2,
        customId: encodeDecisionCustomId(saved.presentationId, 0), createdTimestamp: START
      });
    }
    await drain();
    assert.deepEqual(attempts.get(id), [elapsed()]);
  }

  return {
    state, gateway, drain, owe, attempts, repaired, retryFirings, holds, unrecordedNotices,
    async reconcile() {
      await gateway.reconcilePending();
      await drain();
    },
    readiness(value) { state.setBindingReadiness(PARENT, value); },
    async advanceTo(seconds) {
      while (elapsed() < seconds) {
        t.mock.timers.tick(1000);
        await drain();
      }
    }
  };
}

function countSql(t, db) {
  let statements = 0;
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  t.mock.method(db, 'prepare', query => new Proxy(prepare(query), {
    get(statement, method) {
      if (!['all', 'get', 'run'].includes(method)) return Reflect.get(statement, method);
      return (...args) => { statements++; return statement[method](...args); };
    }
  }));
  t.mock.method(db, 'exec', query => { statements++; return exec(query); });
  return () => statements;
}

for (const deleted of [false, true]) {
  test(`paused ${deleted ? 'deleted' : 'live'} thread backs off over one hour`, { timeout: 110_000 }, async t => {
    const s = setup(t);
    await s.owe(FIRST, { deleted });
    s.readiness('recovering');
    const sql = countSql(t, s.state.db);
    await s.advanceTo(3600);
    const firings = s.retryFirings.length;
    t.diagnostic(JSON.stringify({ deleted, firings, sql: sql() }));
    assert.equal(firings, 65);
    assert.deepEqual(s.retryFirings.slice(0, 8), [1, 2, 4, 8, 16, 32, 64, 124]);
    assert.deepEqual(s.attempts.get(FIRST), [0]);
  });
}

for (const [pause, recordedAt, deleted] of [[5, 8, false], [600, 604, true]]) {
  test(`answer is recorded within the bound after a ${pause}s pause`, async t => {
    const s = setup(t);
    await s.owe(FIRST, { deleted });
    s.readiness('recovering');
    await s.advanceTo(pause);
    s.repaired.add(FIRST);
    s.readiness('ready');
    await s.advanceTo(recordedAt);
    assert.deepEqual(s.attempts.get(FIRST), [0, recordedAt]);
    assert.equal(s.state.getDecisionClick(FIRST).canonical?.answer, 'approve');
    assert.ok(recordedAt - pause <= Math.min(pause, 60));
  });
}

for (const deleted of [false, true]) {
  test(`a ready pass ends a 57s pause for a ${deleted ? 'deleted' : 'live'} thread without an unrecorded notice`, async t => {
    const s = setup(t);
    await s.owe(FIRST, { deleted });
    s.readiness('recovering');
    await s.advanceTo(57);
    s.repaired.add(FIRST);
    s.readiness('ready');
    await s.reconcile();
    const answerInPass = s.state.getDecisionClick(FIRST).canonical?.answer;
    await s.advanceTo(64);
    assert.deepEqual(
      { answerInPass, attempts: s.attempts.get(FIRST), notices: s.unrecordedNotices },
      { answerInPass: 'approve', attempts: [0, 57], notices: [] }
    );
  });
}

test('a ready pass preserves a failed try deadline', async t => {
  const s = setup(t);
  await s.owe(FIRST);
  s.repaired.add(FIRST);
  await s.reconcile();
  const attemptsInPass = [...s.attempts.get(FIRST)];
  await s.advanceTo(1);
  assert.deepEqual({ attemptsInPass, attempts: s.attempts.get(FIRST) }, { attemptsInPass: [0], attempts: [0, 1] });
  assert.equal(s.state.getDecisionClick(FIRST).canonical?.answer, 'approve');
});

test('a ready pass waits for the earlier in-flight attempt on the same question', async t => {
  const s = setup(t);
  await s.owe(SECOND, { deleted: true });
  s.readiness('recovering');
  await s.advanceTo(57);
  s.readiness('ready');
  s.repaired.add(SECOND);
  const { promise, resolve } = Promise.withResolvers();
  s.holds.set(FIRST, promise);
  const earlier = s.owe(FIRST, { thread: null, occurrence: SECOND });
  try {
    await s.drain();
    assert.deepEqual(s.attempts.get(FIRST), [57]);
    await s.gateway.startDecisionRecovery(undefined, null, true);
    await s.drain();
    assert.deepEqual(s.attempts.get(SECOND), [0]);
  } finally {
    resolve();
    await earlier;
  }
  await s.advanceTo(58);
  assert.deepEqual(s.attempts.get(SECOND), [0, 58]);
  assert.equal(s.state.getDecisionClick(SECOND).canonical?.answer, 'approve');
});

test('three failures, a pause and another failure keep the next failed-attempt interval', async t => {
  const s = setup(t);
  await s.owe(FIRST);
  await s.advanceTo(2);
  assert.deepEqual(s.attempts.get(FIRST), [0, 1, 2]);
  s.readiness('recovering');
  await s.advanceTo(15);
  s.readiness('ready');
  await s.advanceTo(20);
  assert.deepEqual(s.attempts.get(FIRST), [0, 1, 2, 19]);
  await s.advanceTo(23);
  assert.deepEqual(s.attempts.get(FIRST), [0, 1, 2, 19, 23]);
});

test('a ready pass releases the pause wait and the next pause starts at one second', async t => {
  const s = setup(t);
  await s.owe(FIRST);
  s.readiness('recovering');
  await s.advanceTo(4);
  s.readiness('ready');
  await s.gateway.startDecisionRecovery();
  await s.drain();
  s.readiness('recovering');
  await s.advanceTo(9);
  assert.deepEqual(s.retryFirings, [1, 2, 4, 5, 6, 8]);
  assert.deepEqual(s.attempts.get(FIRST), [0, 4]);
});

test('a separate ready binding retries on time beside a paused one', async t => {
  const s = setup(t);
  const binding = s.state.getBinding(PARENT);
  const other = 'other-channel';
  s.state.bind({ ...binding, channelId: other, nativeId: 'ad42afb3-259a-4c2b-aca8-75def268cb91' },
    { intakeCutoff: '100' });
  s.state.setBindingReadiness(other, 'ready');
  await s.owe(FIRST);
  s.readiness('recovering');
  await s.advanceTo(3);
  await s.owe(SECOND, { parent: other, thread: null });
  await s.advanceTo(22);
  assert.deepEqual(s.attempts.get(SECOND), [3, 4, 5, 7, 11, 19]);
  assert.deepEqual(s.attempts.get(FIRST), [0]);
  assert.deepEqual(s.retryFirings, [1, 2, 4, 5, 7, 8, 11, 16, 19]);
});
