'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const canonical = require('../src/decision-canonical');
const { DiscordGateway } = require('../src/discord');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { SurfaceState } = require('../src/state');
const { click, closeFixture, fixture, canonicalRoute, presentation } = require('./decision-state-fixture');

const START = 1_765_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PARENT = 'channel';
const THREAD = '80301';
const FAILURE = 'deleted-decision-answer-failure:';
const FIRST_NOTICE = 'unrecorded-decision-answer-notice:';
const REASON = 'click reached 24 hours without a recorded answer';
const QID = 'question-803';
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup(t, now = START, channelId = THREAD) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const f = fixture();
  let { state } = f;
  const secret = join(f.dir, 'discord.secret');
  writeFileSync(secret, 'DISCORD_TOKEN=simulated-token\n', { mode: 0o600 });
  const binding = state.getBinding(PARENT);
  const events = { attempts: [], reads: [], handoffs: [], logs: [], notices: [] };
  const gateways = [];
  const saved = new Set();
  let beforeRead = async () => {};
  let allowNotices = true;
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    closeFixture(f);
  });
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    return { replay: { executable, stateRoot, telegramRoot: environment.TELEGRAM_ROOT, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (_route, op, input) => {
    const record = { qid: input.qid, question_generation: input.generation, target: 'run:803', answer: 'approve' };
    if (op === OPS.SETTLE) {
      events.attempts.push(Date.now());
      return { status: RUN.COMPLETE, payload: { ok: true } };
    }
    assert.equal(op, OPS.READ);
    events.reads.push({ qid: input.qid, at: Date.now() });
    await beforeRead(input.qid);
    return { status: RUN.COMPLETE, payload: { ok: true, ...record, answer: saved.has(input.qid) ? record : {},
      operation: OPS.READ, evidence_name: 'answer.json', source: 'current' } };
  });

  if (channelId === THREAD) {
    state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: 'guild', adoptionCutoff: '100' }, binding);
    state.markThreadBoundary(THREAD, 'ready');
  }
  function registerQuestion(qid, presentationId = 'presentation-1', messageId = 'message-803') {
    const question = presentation(state, {
      channelId, qid, presentationId, target: 'run:803', canonicalRoute: canonicalRoute(f.dir), content: 'Synthetic question'
    });
    assert.equal(state.registerDecisionPresentation(question).created, true);
    state.recordDecisionPresentationOutcome(question.presentationId, 'sent', messageId);
    return { presentationId, messageId };
  }
  const original = registerQuestion(QID);

  function admit(at = START, increment = 0, question = original) {
    const id = String(BigInt(discordIdAt(at)) + BigInt(increment));
    const input = click(state, { channelId, interactionId: id, ...question });
    assert.equal(state.admitDecisionClickAndBeginCallback(input).accepted, true);
    state.recordDecisionCallbackOutcome(id, 'sent');
    return id;
  }

  function gateway() {
    const client = Object.assign(new EventEmitter(), {
      user: { id: 'bot' }, async login() {}, async destroy() {}, channels: { async fetch(id) {
        assert.ok([PARENT, THREAD].includes(id));
        const isThread = id === THREAD;
        return { id, guildId: 'guild', parentId: isThread ? PARENT : null, topic: '',
          type: isThread ? ChannelType.PublicThread : ChannelType.GuildText, isThread: () => isThread,
          messages: { async fetch() { return []; } },
          permissionsFor: () => ({ has: () => true }), async send(payload) {
            events.notices.push({ id, content: payload.content });
            return { id: '803-notice' };
          } };
      } }
    });
    const instance = new DiscordGateway({ state, client, logger: line => events.logs.push(line),
      fetchHistory: async () => [], interactionFetch: async () => assert.fail('unexpected interaction request'),
      recoveryOptions: { ordinaryNativePreflight: async () => true, codexSessionRoot: f.dir },
      providers: { codex: { async dispatch(message) {
        events.handoffs.push(message.id);
        return { status: 'submitted' };
      } } } });
    instance.started = instance.ready = instance.transportReady = true;
    const canSend = instance.canSendDeliveryNotice.bind(instance);
    t.mock.method(instance, 'canSendDeliveryNotice', () => allowNotices && canSend());
    gateways.push(instance);
    return instance;
  }

  function seedOldDebt(id, posted = true) {
    state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(FAILURE + id, JSON.stringify({
      interactionId: id, threadId: channelId, parentChannelId: PARENT, threadDeletedAt: null, binding,
      firstFailedAt: START + 19 * DAY, failedTries: 2, hourlyAt: START + 19 * DAY, changedAt: null,
      lastError: 'The answer store did not return a valid answer. Check its record for the saved question.'
    }));
    if (posted) state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(FIRST_NOTICE + id,
      JSON.stringify({ binding, attemptedAt: Date.now() - 1, tries: 1, state: 'posted' }));
  }

  function reopen() {
    state.close();
    state = f.state = new SurfaceState(f.dbPath);
    state.recoverAfterRestart();
  }

  return { get state() { return state; }, events, admit, gateway, secret, seedOldDebt, reopen, registerQuestion,
    repair(qid = QID) { saved.add(qid); },
    beforeRead(run) { beforeRead = run; },
    allowNotices(value) { allowNotices = value; } };
}

async function drain(gateway) {
  await turn();
  await gateway.decisionRecoveryPromise;
  await Promise.all([...gateway.inFlight]);
  await turn();
}

async function pass(gateway) {
  await gateway.startDecisionRecovery();
  await drain(gateway);
}

async function recoverOldClicks(gateway, count) {
  for (let i = 0; i < count; i++) await pass(gateway);
}

function assertEnded(s, ids) {
  const status = s.state.statusHistory();
  assert.deepEqual(status.failedDeletedDecisionAnswers ?? [], []);
  assert.deepEqual(status.endedDeletedDecisionAnswers?.map(row => [row.interactionId, row.reason]).sort(),
    ids.map(id => [id, REASON]).sort());
  const logs = s.events.logs.filter(line => line.includes(REASON));
  assert.equal(logs.length, ids.length);
  for (const id of ids) {
    assert.equal(logs.filter(line => line.includes(id)).length, 1);
    assert.equal(s.state.db.prepare('SELECT count(*) AS total FROM meta WHERE key IN (?,?)').get(FAILURE + id, FIRST_NOTICE + id).total, 0);
  }
}

for (const [location, channelId, destination] of [['live thread', THREAD, THREAD], ['channel', PARENT, PARENT],
  ['deleted thread', THREAD, PARENT]]) {
  test(`a click first failing at 23 hours ends once in a ${location}`, async t => {
    const s = setup(t, START + 23 * HOUR, channelId);
    const id = s.admit();
    if (location === 'deleted thread') s.state.retireDeletedThread(THREAD);
    const gateway = s.gateway();
    await pass(gateway);
    assert.deepEqual(s.events.attempts, [START + 23 * HOUR]);
    t.mock.timers.tick(HOUR - 1);
    await drain(gateway);
    assert.equal(s.events.attempts.at(-1), START + DAY - 1);
    const attempts = s.events.attempts.length;
    t.mock.timers.tick(1);
    await pass(gateway);
    assert.equal(s.events.attempts.length, attempts);
    assertEnded(s, [id]);
    await pass(gateway);
    const ending = s.events.notices.filter(({ content }) => /ask the question again/i.test(content));
    assert.deepEqual(ending.map(({ id }) => id), [destination]);
    t.mock.timers.tick(HOUR);
    await drain(gateway);
    assert.equal(s.events.attempts.length, attempts);
    assertEnded(s, [id]);
  });
}

test('four old posted diagnostics and a newly found old click end without a try or notice across restarts', async t => {
  const s = setup(t, START + 19 * DAY + MINUTE);
  const ids = Array.from({ length: 5 }, (_, i) => s.admit(START, i));
  ids.slice(0, 4).forEach(id => s.seedOldDebt(id));
  for (let i = 0; i < 2; i++) {
    s.state.recoverAfterRestart();
    const gateway = s.gateway();
    await gateway.start(s.secret);
    await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    await recoverOldClicks(gateway, ids.length);
    assert.deepEqual(s.events.attempts, []);
    assert.deepEqual(s.events.notices, []);
    assertEnded(s, ids);
    await gateway.stop();
  }
  t.mock.timers.setTime(START + MINUTE);
  const replay = s.state.admitDecisionClickAndBeginCallback(click(s.state, {
    channelId: THREAD, interactionId: ids[0], messageId: 'message-803'
  }));
  assert.deepEqual({ duplicate: replay.duplicate, continuing: replay.continuing }, { duplicate: true, continuing: false });
});

test('an unposted first notice for a late-discovered click is suppressed in a deleted thread', async t => {
  const s = setup(t, START + 19 * DAY + MINUTE);
  const id = s.admit();
  s.seedOldDebt(id, false);
  s.state.retireDeletedThread(THREAD);
  const gateway = s.gateway();
  gateway.answerNotices.refresh(true);
  await drain(gateway);
  assert.deepEqual(s.events.notices, []);
  await pass(gateway);
  assert.deepEqual(s.events.attempts, []);
  assert.deepEqual(s.events.notices, []);
  assertEnded(s, [id]);
});

test('an answer recorded during the last minute stays recorded', async t => {
  const s = setup(t, START + DAY - MINUTE);
  const id = s.admit();
  const gateway = s.gateway();
  await pass(gateway);
  s.repair();
  t.mock.timers.tick(1000);
  await drain(gateway);
  assert.equal(s.state.getDecisionClick(id).canonical?.materialized, true);
  t.mock.timers.tick(MINUTE);
  await pass(gateway);
  assert.deepEqual(s.state.statusHistory().endedDeletedDecisionAnswers ?? [], []);
  assert.deepEqual(s.events.notices, []);
});

test('restart posts the ending still owed when the Gateway stops', async t => {
  const s = setup(t, START + DAY - MINUTE);
  const id = s.admit();
  s.allowNotices(false);
  const gateway = s.gateway();
  await pass(gateway);
  t.mock.timers.tick(MINUTE);
  await pass(gateway);
  assertEnded(s, [id]);
  assert.equal(s.state.statusHistory().endedDeletedDecisionAnswers[0].noticeStatus, 'pending');
  await gateway.stop();
  s.allowNotices(true);
  const restarted = s.gateway();
  await pass(restarted);
  await pass(restarted);
  assert.equal(s.events.notices.length, 1);
  assert.match(s.events.notices[0].content, /ask the question again/i);
  assert.equal(s.state.statusHistory().endedDeletedDecisionAnswers[0].noticeStatus, 'posted');
});

function seedFailure(s, id) {
  const pending = s.state.getDecisionClick(id);
  s.state.recordDeletedAnswerFailure({
    click: pending, threadDeletedAt: null, presentation: s.state.getDecisionPresentation(pending.presentationId)
  }, 'offline', START + HOUR);
}

function assertDelivered(s, id) {
  assert.deepEqual({
    answer: s.state.getDecisionClick(id).canonical?.answer ?? null,
    handoffs: s.events.handoffs,
    endings: s.state.statusHistory().endedDeletedDecisionAnswers?.map(row => row.interactionId) ?? [],
    notices: s.events.notices
  }, { answer: 'approve', handoffs: [id], endings: [], notices: [] });
}

test('restart at 25 hours delivers the answer saved at 23:59:59', async t => {
  const s = setup(t, START + HOUR);
  const id = s.admit();
  seedFailure(s, id);
  t.mock.timers.setTime(START + DAY - 1000);
  s.repair();
  assert.equal(s.state.getDecisionClick(id).canonical, null);
  s.reopen();
  t.mock.timers.setTime(START + 25 * HOUR);
  const gateway = s.gateway();
  await gateway.start(s.secret);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await drain(gateway);
  await pass(gateway);
  assertDelivered(s, id);
  assert.deepEqual(s.events.attempts, []);
  assert.deepEqual(s.events.reads, [{ qid: QID, at: START + 25 * HOUR }]);
});

test('an empty store at 25 hours ends a previously failed click with one notice and no settlement', async t => {
  const s = setup(t, START + HOUR);
  const id = s.admit();
  seedFailure(s, id);
  t.mock.timers.setTime(START + 25 * HOUR);
  const gateway = s.gateway();
  await pass(gateway);
  await pass(gateway);
  assertEnded(s, [id]);
  assert.equal(s.events.notices.length, 1);
  assert.match(s.events.notices[0].content, /ask the question again/i);
  assert.deepEqual(s.events.attempts, []);
  assert.deepEqual(s.events.reads, [{ qid: QID, at: START + 25 * HOUR }]);
});

test('a silent store gets 30 seconds and cannot import an answer after expiry', async t => {
  const s = setup(t, START + 25 * HOUR);
  const id = s.admit();
  const read = Promise.withResolvers();
  s.beforeRead(() => read.promise);
  const gateway = s.gateway();
  void gateway.startDecisionRecovery();
  await turn();
  assert.deepEqual(s.events.reads, [{ qid: QID, at: START + 25 * HOUR }]);
  void gateway.startDecisionRecovery();
  t.mock.timers.tick(29_999);
  await turn();
  assert.deepEqual(s.state.statusHistory().endedDeletedDecisionAnswers ?? [], []);
  t.mock.timers.tick(1);
  await drain(gateway);
  assertEnded(s, [id]);
  assert.equal(s.state.statusHistory().endedDeletedDecisionAnswers[0].endedAt,
    new Date(START + 25 * HOUR + 30_000).toISOString());
  s.repair();
  read.resolve();
  await turn();
  await pass(gateway);
  assert.equal(s.state.getDecisionClick(id).canonical, null);
  assert.deepEqual(s.events.handoffs, []);
  assert.deepEqual(s.events.notices, []);
  assert.deepEqual(s.events.attempts, []);
  assert.deepEqual(s.events.reads, [{ qid: QID, at: START + 25 * HOUR }]);
});

test('a hung final read leaves a younger click its remaining 20 seconds', async t => {
  const cutoff = START + DAY;
  const s = setup(t, START + HOUR);
  const older = s.admit();
  const youngerQid = 'younger-question';
  const question = s.registerQuestion(youngerQid, 'younger-presentation', 'younger-message');
  const younger = s.admit(START + 20_000, 0, question);
  seedFailure(s, younger);
  s.reopen();
  t.mock.timers.setTime(cutoff);
  const hung = Promise.withResolvers();
  s.beforeRead(qid => {
    if (qid === QID) return hung.promise;
    if (s.events.attempts.length) s.repair(youngerQid);
  });
  const gateway = s.gateway();
  void gateway.startDecisionRecovery();
  await turn();
  const initialReads = [...s.events.reads];
  t.mock.timers.tick(30_000);
  await drain(gateway);
  await pass(gateway);

  assert.deepEqual({
    initialReads,
    answer: s.state.getDecisionClick(younger).canonical?.answer ?? null,
    handoffs: s.events.handoffs,
    notices: s.events.notices
  }, {
    initialReads: [{ qid: QID, at: cutoff }, { qid: youngerQid, at: cutoff }],
    answer: 'approve', handoffs: [younger], notices: []
  });
  assert.deepEqual(s.events.attempts, [cutoff]);
  assertEnded(s, [older]);
});

test('two hung final reads for different questions end together at 30 seconds', async t => {
  const cutoff = START + DAY;
  const s = setup(t, cutoff);
  const otherQid = 'other-question';
  const other = s.registerQuestion(otherQid, 'other-presentation', 'other-message');
  const ids = [s.admit(), s.admit(START, 1, other)];
  const hung = Promise.withResolvers();
  s.beforeRead(() => hung.promise);
  const gateway = s.gateway();
  void gateway.startDecisionRecovery();
  await turn();
  void gateway.startDecisionRecovery();
  await turn();

  t.mock.timers.tick(29_999);
  await turn();
  const early = s.state.statusHistory().endedDeletedDecisionAnswers ?? [];
  t.mock.timers.tick(1);
  await turn();
  const atDeadline = s.state.statusHistory().endedDeletedDecisionAnswers;
  t.mock.timers.tick(30_000);
  await drain(gateway);

  assert.deepEqual(early, []);
  assert.deepEqual(atDeadline?.map(row => [row.interactionId, row.endedAt]).sort(),
    ids.map(id => [id, new Date(cutoff + 30_000).toISOString()]));
  assertEnded(s, ids);
  assert.deepEqual(s.events.reads, [{ qid: QID, at: cutoff }, { qid: otherQid, at: cutoff }]);
  assert.deepEqual(s.events.attempts, []);
  assert.deepEqual(s.events.notices, []);
});

test('one of four old clicks with a saved answer is delivered without a notice', async t => {
  const s = setup(t, START + 19 * DAY + MINUTE);
  const savedQuestion = s.registerQuestion('saved-question', 'saved-presentation', 'saved-message');
  const savedId = s.admit(START, 0, savedQuestion);
  const otherIds = Array.from({ length: 3 }, (_, i) => s.admit(START, i + 1));
  [savedId, ...otherIds].forEach(id => s.seedOldDebt(id));
  s.repair('saved-question');
  await recoverOldClicks(s.gateway(), otherIds.length);
  assert.equal(s.state.getDecisionClick(savedId).canonical?.answer ?? null, 'approve');
  assert.deepEqual(s.events.handoffs, [savedId]);
  assert.deepEqual(s.events.notices, []);
  assert.deepEqual(s.events.attempts, []);
  assertEnded(s, otherIds);
});

test('a try that fails across the cutoff takes the final read without settling again', async t => {
  const s = setup(t, START + DAY - 1000);
  s.allowNotices(false);
  const id = s.admit();
  seedFailure(s, id);
  const first = Promise.withResolvers();
  s.beforeRead(() => s.events.reads.length === 1 ? first.promise : undefined);
  const gateway = s.gateway();
  await gateway.startDecisionRecovery();
  await turn();
  assert.deepEqual(s.events.attempts, [START + DAY - 1000]);
  assert.equal(s.events.reads.length, 1);
  t.mock.timers.tick(1000);
  s.repair();
  first.reject(new Error('lost verification response'));
  await drain(gateway);
  assertDelivered(s, id);
  assert.deepEqual(s.events.attempts, [START + DAY - 1000]);
  assert.deepEqual(s.events.reads.map(({ at }) => at), [START + DAY - 1000, START + DAY]);
});

test('a saved answer stays owed when importing it fails', async t => {
  const s = setup(t, START + 25 * HOUR);
  const id = s.admit();
  seedFailure(s, id);
  s.repair();
  t.mock.method(s.state, 'importDecisionWinner', () => { throw new Error('fixture journal lock'); }, { times: 1 });
  const gateway = s.gateway();
  await pass(gateway);
  assert.equal(s.state.getDecisionClick(id).canonical, null);
  assert.deepEqual(s.state.statusHistory().endedDeletedDecisionAnswers ?? [], []);
  assert.deepEqual(s.events.notices, []);
  assert.deepEqual(s.events.reads, [{ qid: QID, at: START + 25 * HOUR }]);
  await pass(gateway);
  assertDelivered(s, id);
  assert.deepEqual(s.events.attempts, []);
});
