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
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup(t, now = START, channelId = THREAD) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const f = fixture();
  const { state } = f;
  const secret = join(f.dir, 'discord.secret');
  writeFileSync(secret, 'DISCORD_TOKEN=simulated-token\n', { mode: 0o600 });
  const binding = state.getBinding(PARENT);
  const events = { attempts: [], logs: [], notices: [] };
  const gateways = [];
  let unavailable = true;
  let allowNotices = true;
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    closeFixture(f);
  });
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    events.attempts.push(Date.now());
    return { replay: { executable, stateRoot, telegramRoot: environment.TELEGRAM_ROOT, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (_route, op, input) => {
    const record = { qid: input.qid, question_generation: input.generation, target: 'run:803', answer: 'approve' };
    if (op === OPS.SETTLE) return { status: RUN.COMPLETE, payload: { ok: true } };
    return { status: RUN.COMPLETE, payload: { ok: true, ...record, answer: unavailable ? {} : record,
      operation: OPS.READ, evidence_name: 'answer.json', source: 'current' } };
  });

  if (channelId === THREAD) {
    state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: 'guild', adoptionCutoff: '100' }, binding);
    state.markThreadBoundary(THREAD, 'ready');
  }
  const question = presentation(state, {
    channelId, qid: 'question-803', target: 'run:803', canonicalRoute: canonicalRoute(f.dir), content: 'Synthetic question'
  });
  assert.equal(state.registerDecisionPresentation(question).created, true);
  state.recordDecisionPresentationOutcome(question.presentationId, 'sent', 'message-803');

  function admit(at = START, increment = 0) {
    const id = String(BigInt(discordIdAt(at)) + BigInt(increment));
    const input = click(state, { channelId, interactionId: id, messageId: 'message-803' });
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
      providers: { codex: { async dispatch() { return { status: 'submitted' }; } } } });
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

  return { state, events, admit, gateway, secret, seedOldDebt, repair() { unavailable = false; },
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
    await drain(gateway);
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
