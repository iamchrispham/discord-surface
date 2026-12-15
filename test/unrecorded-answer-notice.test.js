'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType, Client, Routes } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const canonical = require('../src/decision-canonical');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { DISPATCH_FAILED_NOTICE_RECEIPTS, RECOVERY_LIMITS, SurfaceState } = require('../src/state');
const { fixture, closeFixture, canonicalRoute, presentation, click, materializedWinner } = require('./decision-state-fixture');

const START = 1_765_000_000_000;
const ID = '733000001';
const FAILURE_KEY = 'deleted-decision-answer-failure:';
const NOTICE_KEY = 'unrecorded-decision-answer-notice:';
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;
const ANSWER = 'private-canonical-answer';
const BUTTON = 'private-button-label';
const DELAYS = [1000, 2000, 4000, 8000, 16000, 32000];
const successText = thread => `Discord thread ${thread} was deleted. The session did not receive your recorded answer.`;
const noticeText = thread => `Discord thread ${thread} was deleted. Your answer has not been recorded yet. The Gateway will keep trying. The question stays open until your answer is recorded.`;

function setup(t) {
  const f = fixture();
  f.gateways = [];
  t.after(async () => {
    for (const gateway of f.gateways) await gateway.stop();
    closeFixture(f);
  });
  return f;
}

function admit(f, id = ID, thread = '5551', { live = false, deleteNow = true } = {}) {
  const { state, dir } = f;
  const binding = state.getBinding('channel');
  if (!state.getThreadEnrollment(thread)) {
    state.enrollThread({ threadId: thread, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
  }
  const input = presentation(state, { channelId: thread, binding, presentationId: `presentation-${id}`,
    requestId: `request-${id}`, qid: `question-${id}`, questionGeneration: `generation-${id}`,
    target: `run:${id}`, canonicalRoute: canonicalRoute(dir, id), content: 'Synthetic question', keys: [BUTTON, 'another-answer'] });
  assert.equal(state.registerDecisionPresentation(input).created, true);
  state.recordDecisionPresentationOutcome(input.presentationId, 'sent', `message-${id}`);
  if (live) return input;
  assert.equal(state.admitDecisionClickAndBeginCallback(click(state, { interactionId: id, channelId: thread,
    presentationId: input.presentationId, messageId: `message-${id}`, selectedKey: input.keys[0] })).accepted, true);
  state.recordDecisionCallbackOutcome(id, 'sent');
  if (!deleteNow) return input;
  state.retireDeletedThread(thread);
  return state.decisionRecoveryWork(null, true).retired.find(item => item.click.interactionId === id);
}

const noticeRow = (state, id = ID) => state.db.prepare('SELECT value FROM meta WHERE key=?').get(NOTICE_KEY + id);
const failedStatus = (state, id = ID) => state.statusHistory().failedDeletedDecisionAnswers?.find(row => row.interactionId === id);

function simulation(t, f) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const events = { fetches: [], posts: [], callbacks: [], logs: [], attempts: [], repaired: false };
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment, signal }) => {
    events.attempts.push(Date.now() - START);
    if (events.answerLookup) await events.answerLookup(signal);
    const telegramRoot = events.repaired ? environment.TELEGRAM_ROOT : environment.TELEGRAM_ROOT + '/offline';
    return { replay: { executable, stateRoot, telegramRoot, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (route, op, input) => {
    const id = route.replay.stateRoot.split('/').at(-2);
    const answer = { qid: input.qid, question_generation: input.generation, target: `run:${id}`, answer: ANSWER };
    return { status: RUN.COMPLETE, payload: { ok: true, ...(op === OPS.READ
      ? { ...answer, answer, operation: OPS.READ, evidence_name: 'answer.json', source: 'current' } : {}) } };
  });
  const parent = {
    id: 'channel', guildId: 'guild', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    async send(payload) {
      events.posts.push({ time: Date.now() - START, ...payload });
      if (events.send) return events.send(payload);
      return { id: 'notice' };
    }
  };
  const createGateway = () => {
    const gateway = new DiscordGateway({ state: f.state, providers: {}, logger: line => events.logs.push(line),
      interactionFetch: async (_url, options) => {
        events.callbacks.push(JSON.parse(options.body));
        return { ok: true, status: 204, body: { async cancel() {} } };
      },
      client: { user: { id: 'bot' }, application: { id: 'application' }, on() {}, off() {}, async login() {}, async destroy() {},
        channels: { async fetch(id, options) {
          events.fetches.push({ id, force: options?.force });
          return events.fetch ? events.fetch(id, options) : parent;
        } } }
    });
    f.gateways.push(gateway);
    return gateway;
  };
  const start = () => {
    const gateway = createGateway();
    gateway.started = gateway.ready = gateway.transportReady = true;
    return gateway;
  };
  const boot = async () => {
    const gateway = createGateway();
    const secret = path.join(f.dir, 'discord.secret');
    fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    t.mock.method(gateway, 'registerApplicationCommand', async () => {});
    t.mock.method(gateway, 'recoverTransport', async () => {
      gateway.ready = true;
      return { ready: true, state: 'ready' };
    });
    await gateway.start(secret);
    return gateway;
  };
  const restart = async gateway => {
    await gateway.stop();
    f.state.close();
    f.state = new SurfaceState(f.dbPath);
    return start();
  };
  return { events, parent, start, restart, boot };
}

const recover = gateway => gateway.startDecisionRecovery(undefined, null, true);
async function pass(gateway) {
  await recover(gateway);
  await flush();
  await Promise.all([...gateway.inFlight]);
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function holdLookup(events, hold) {
  events.fetch = (_id, { signal } = {}) => {
    signal?.addEventListener('abort', () => hold.reject(signal.reason), { once: true });
    return hold.promise;
  };
}

async function advance(t, gateway, ...delays) {
  for (const delay of delays) {
    t.mock.timers.tick(delay);
    await flush();
    await gateway.decisionRecoveryPromise;
    await Promise.all([...gateway.inFlight]);
  }
}

function rebind(state) {
  state.rebind({ ...state.getBinding('channel'), nativeId: 'a1d31f50-4c23-4810-9f4b-0bc202c17547' });
  state.setBindingReadiness('channel', 'ready');
}

function attemptAtMinute(f, answer, firstFailedAt = START - 60_000) {
  f.state.recordDeletedAnswerFailure(answer, 'offline', firstFailedAt);
}

test('reservation uses elapsed failure time, survives a rewritten failure and blocks same-tick retries', { timeout: 30000 }, t => {
  const {
    reserveUnrecordedAnswerNotice: reserve, settleUnrecordedAnswerNotice: settle,
    authorizeUnrecordedAnswerNotice: authorize
  } = require('../dist/state/decision/deleted-answer-failures');
  const f = setup(t);
  const { state } = f;
  const answer = admit(f);
  const start = START + 60_000;
  state.recordDeletedAnswerFailure(answer, 'offline', START);
  assert.equal(reserve(state, answer.click, start - 1), null);
  assert.equal(noticeRow(state), undefined);
  const attempt = reserve(state, answer.click, start);
  assert.equal(attempt, start);
  assert.equal(authorize(state, ID, attempt), true);
  assert.equal(reserve(state, answer.click, start), null);
  state.recordDeletedAnswerFailure(answer, 'still offline', start);
  assert.equal(authorize(state, ID, attempt), true);
  assert.equal(settle(state, ID, attempt, { kind: 'not_sent' }), false);
  assert.equal(reserve(state, answer.click, start), null);
  assert.equal(reserve(state, answer.click, start - 10_000), null);
  assert.equal(reserve(state, answer.click, start + 60_000), start + 60_000);
  assert.equal(settle(state, ID, attempt, { kind: 'posted' }), false);
  assert.equal(failedStatus(state).noticeStatus, 'unknown');
});

test('first eligible retry posts once with no private fields, restart preserves it, repair posts main text', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start, restart } = simulation(t, f);
  admit(f);
  let gateway = start();
  await pass(gateway);
  await advance(t, gateway, ...DELAYS.slice(0, -1), 29_000);
  assert.deepEqual(events.posts, []);
  assert.equal(noticeRow(f.state), undefined);
  await advance(t, gateway, 3000);
  assert.deepEqual(events.attempts, [0, 1000, 3000, 7000, 15000, 31000, 63000]);
  assert.equal(events.posts.length, 1);
  const [notice] = events.posts;
  assert.equal(notice.time, 63000);
  assert.equal(notice.content, noticeText('5551'));
  assert.equal(notice.content.includes(ANSWER), false);
  assert.equal(notice.content.includes(BUTTON), false);
  assert.equal(notice.content.includes('@'), false);
  assert.equal(Object.hasOwn(notice, 'reply'), false);
  assert.deepEqual(notice.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(failedStatus(f.state).noticeStatus, 'posted');
  gateway = await restart(gateway);
  await pass(gateway);
  await advance(t, gateway, 1000);
  assert.equal(events.posts.length, 1);
  events.repaired = true;
  await advance(t, gateway, 2000);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551'), successText('5551')]);
  assert.equal(f.state.getMessage(ID).decisionResult.answer, ANSWER);
  assert.equal(noticeRow(f.state), undefined);
});

async function heldRetryNotice(t, restarted) {
  const f = setup(t);
  const { events, start, restart, parent } = simulation(t, f);
  admit(f);
  let gateway = start();
  await pass(gateway);
  const answerLookup = Promise.withResolvers();
  const parentLookup = Promise.withResolvers();
  events.answerLookup = () => answerLookup.promise;
  holdLookup(events, parentLookup);
  const failureBefore = failedStatus(f.state);
  let beforeMinute, reservation, afterSweep, postedAt;
  try {
    if (restarted) gateway = await restart(gateway);
    t.mock.timers.tick(1000);
    if (restarted) void recover(gateway);
    await flush();
    t.mock.timers.tick(58_999);
    await flush();
    beforeMinute = noticeRow(f.state);
    t.mock.timers.tick(1);
    await flush();
    reservation = noticeRow(f.state);
    void recover(gateway);
    await flush();
    afterSweep = { notice: noticeRow(f.state), failure: failedStatus(f.state) };
    events.fetch = undefined;
    parentLookup.resolve(parent);
    await flush();
    postedAt = events.posts[0]?.time;
    events.repaired = true;
  } finally {
    parentLookup.resolve(parent);
    answerLookup.resolve();
  }
  await flush();
  assert.equal(beforeMinute, undefined);
  assert.equal(postedAt, 60_000);
  assert.equal(JSON.parse(reservation.value).state, 'reserved');
  assert.deepEqual(afterSweep, { notice: reservation, failure: { ...failureBefore, noticeStatus: 'unknown' } });
  assert.deepEqual(events.attempts, [0, 1000]);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551'), successText('5551')]);
  assert.equal(f.state.getMessage(ID)?.decisionResult.answer, ANSWER);
  assert.equal(failedStatus(f.state), undefined);
  assert.equal(f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(FAILURE_KEY + ID), undefined);
  assert.equal(noticeRow(f.state), undefined);
}

test('a held answer retry gets its minute notice and keeps both rows through the sweep', { timeout: 5000 }, async t => {
  await heldRetryNotice(t, false);
});

test('a retry held after restart keeps the saved first failure time', { timeout: 5000 }, async t => {
  await heldRetryNotice(t, true);
});

const heldWakeCases = [
  { name: 'A1/A3 timer starts a held retry while transport stays up', at: 60_000 },
  { name: 'A5/A7 scoped retry aborts and transport returns before the minute', at: 60_000, reconnectAt: 59_000, scoped: true },
  { name: 'A3/A7 timer-scoped retry survives an offline minute', at: 61_000, reconnectAt: 61_000 },
  { name: 'A5/A7 aborted scoped retry spans the offline minute', at: 61_000, reconnectAt: 61_000, scoped: true }
].map(({ name, at, reconnectAt, scoped = false }) => ({
  name, at,
  async exercise({ t, events, gateway, hold, move, recoverOnTransport, reconnect, posts }) {
    const lookup = hold();
    let retrySignal;
    events.answerLookup = signal => {
      retrySignal = signal;
      return lookup.promise;
    };
    if (scoped) {
      t.mock.timers.setTime(START + 1000);
      gateway.recoveryController = new AbortController();
      await recoverOnTransport();
      await flush();
    } else await move(1000);
    assert.deepEqual(events.attempts, [0, 1000]);
    await move(58_000);
    if (reconnectAt) gateway.pauseConnection('simulated disconnect');
    if (reconnectAt === 59_000) await reconnect();
    assert.deepEqual(posts(), []);
    await move(1000);
    if (reconnectAt === 61_000) {
      assert.deepEqual(posts(), []);
      await move(1000);
      await reconnect();
      await move(0);
    }
    assert.equal(retrySignal.aborted, scoped);
    assert.deepEqual(posts(), [at]);
  }
}));

const firstNoticeWakeCases = [
  {
    name: 'A8 parent lookup loses its connection before posting', at: 62_000,
    async exercise({ events, parent, gateway, hold, move, reconnect }) {
      const lookup = hold();
      const holdAnswer = hold();
      events.answerLookup = () => holdAnswer.promise;
      const parentLookups = [];
      events.fetch = async () => {
        parentLookups.push(Date.now() - START);
        if (parentLookups.length === 1) await lookup.promise;
        return parent;
      };
      await move(1000);
      await move(59_000);
      assert.deepEqual(parentLookups, [60_000]);
      gateway.pauseConnection('disconnect during parent lookup');
      await move(1000);
      await reconnect();
      await move(1000);
      lookup.resolve();
      await flush();
      await move(0);
      assert.deepEqual(events.attempts, [0, 1000]);
    }
  },
  {
    name: 'A2/A6 answer retry fails offline and the next retry hangs', at: 62_000,
    async exercise({ events, gateway, hold, move, reconnect, f }) {
      const first = hold();
      events.answerLookup = () => first.promise;
      await move(1000);
      await move(58_000);
      gateway.pauseConnection('disconnect before failed retry');
      await move(1000);
      first.reject(new Error('answer store failed while offline'));
      await flush();
      assert.equal(failedStatus(f.state).failedTries, 2);
      const second = hold();
      events.answerLookup = () => second.promise;
      await move(1000);
      await reconnect();
      await move(1000);
      await move(0);
      assert.deepEqual(events.attempts, [0, 1000, 62_000]);
    }
  },
  ...heldWakeCases,
  {
    name: 'A4 first minute passes between answer retries', at: 63_000,
    async exercise({ events, move, posts }) {
      for (const delay of DELAYS.slice(0, -1)) await move(delay);
      await move(29_000);
      assert.deepEqual(posts(), []);
      await move(3000);
      assert.deepEqual(events.attempts, [0, 1000, 3000, 7000, 15_000, 31_000, 63_000]);
    }
  },
  {
    name: 'A4 timer pass throws before starting the answer', at: 60_000,
    async exercise({ t, f, events, hold, move }) {
      const read = f.state.decisionRecoveryWork.bind(f.state);
      let reads = 0;
      t.mock.method(f.state, 'decisionRecoveryWork', (...args) => {
        if (++reads === 1) throw new Error('read temporarily unavailable');
        return read(...args);
      });
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      await move(1000);
      assert.deepEqual(events.attempts, [0]);
      await move(1000);
      assert.deepEqual(events.attempts, [0, 2000]);
      await move(58_000);
    }
  },
  {
    name: 'A6 aborted attempt settles after reconnect', at: 60_000,
    async exercise({ t, events, gateway, hold, move, recoverOnTransport, reconnect }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      t.mock.timers.setTime(START + 1000);
      gateway.recoveryController = new AbortController();
      await recoverOnTransport();
      await move(57_000);
      gateway.pauseConnection('offline while the first retry is held');
      await move(1000);
      await reconnect();
      const next = hold();
      events.answerLookup = () => next.promise;
      lookup.resolve();
      await flush();
      await move(0);
      assert.deepEqual(events.attempts, [0, 1000, 59_000]);
      await move(1000);
    }
  },
  {
    name: 'A6 failure could not be saved but the first wake still has its deadline', at: 60_000,
    async exercise({ f, events, hold, move }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      f.state.db.exec(`CREATE TEMP TRIGGER refuse_failure BEFORE UPDATE ON meta
        WHEN new.key='${FAILURE_KEY}${ID}' BEGIN SELECT RAISE(FAIL, 'temporarily unavailable'); END`);
      await move(1000);
      lookup.reject(new Error('answer store refused the retry'));
      await flush();
      assert.equal(failedStatus(f.state).failedTries, 1);
      f.state.db.exec('DROP TRIGGER refuse_failure');
      const next = hold();
      events.answerLookup = () => next.promise;
      await move(2000);
      assert.deepEqual(events.attempts, [0, 1000, 3000]);
      await move(57_000);
    }
  },
  {
    name: 'A8 parent binding is unready at the minute', at: 61_000,
    async exercise({ events, f, hold, move, posts }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      await move(1000);
      await move(58_000);
      f.state.setBindingReadiness('channel', 'recovering');
      await move(1000);
      assert.deepEqual(posts(), []);
      f.state.setBindingReadiness('channel', 'ready');
      await move(1000);
    }
  },
  ...['posted', 'unknown', 'not_sent'].map(outcome => ({
    name: `A9 connection changes during a send that settles ${outcome}`,
    at: outcome === 'not_sent' ? 64_000 : 60_000,
    async exercise({ events, gateway, hold, move, reconnect, posts }) {
      const lookup = hold();
      const response = hold();
      events.answerLookup = () => lookup.promise;
      events.send = () => response.promise;
      await move(1000);
      await move(59_000);
      assert.deepEqual(posts(), [60_000]);
      gateway.pauseConnection('disconnect during send');
      await move(1000);
      await reconnect();
      await move(1000);
      assert.deepEqual(posts(), [60_000]);
      if (outcome === 'posted') response.resolve({ id: 'notice' });
      else if (outcome === 'unknown') response.reject(new Error('disconnected after request'));
      else {
        events.posts.pop();
        events.send = undefined;
        response.reject(Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 2000 }));
      }
      await flush();
      await move(1000);
      assert.deepEqual(posts(), outcome === 'not_sent' ? [] : [60_000]);
      await move(1000);
    }
  })),
  {
    name: 'A10 answer materializes before the notice', at: null,
    async exercise({ f, events, move }) {
      events.repaired = true;
      await move(1000);
      assert.ok(f.state.getDecisionClick(ID).canonical.materialized);
    }
  },
  {
    name: 'A11 scoped pass keeps the wake for another thread', at: 60_000,
    async exercise({ events, gateway, hold, move }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      await move(1000);
      await move(58_000);
      await gateway.startDecisionRecovery(undefined, new Set(['unrelated-thread']));
      await move(1000);
    }
  },
  {
    name: 'A10/A11 full pass retires a click after its binding is replaced', at: null,
    async exercise({ f, events, gateway, hold, move }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      await move(1000);
      rebind(f.state);
      await recover(gateway);
      assert.equal(failedStatus(f.state), undefined);
      await move(59_000);
    }
  },
  {
    name: 'A12 stop leaves the saved wake for a fresh Gateway', at: 62_000,
    async exercise({ events, gateway, hold, move, posts, restart }) {
      const lookup = hold();
      events.answerLookup = () => lookup.promise;
      await move(1000);
      await move(58_000);
      const stopped = gateway.stop();
      lookup.resolve();
      await stopped;
      await move(3000);
      assert.deepEqual(posts(), []);
      const next = hold();
      events.answerLookup = () => next.promise;
      await recover(await restart(gateway));
      await move(0);
    }
  }
];

for (const { name, at, exercise } of firstNoticeWakeCases) {
  test(`first notice wake: ${name}`, { timeout: 5000 }, async t => {
    const f = setup(t);
    const { events, parent, start, restart } = simulation(t, f);
    admit(f);
    const gateway = start();
    const held = [];
    const hold = () => {
      const work = Promise.withResolvers();
      held.push(work);
      return work;
    };
    const move = async ms => {
      t.mock.timers.tick(ms);
      await flush();
    };
    const recoverOnTransport = () => gateway.startDecisionRecovery(gateway.recoveryController.signal, new Set(['5551']));
    const reconnect = () => {
      f.state.setBindingReadiness('channel', 'ready');
      gateway.recoveryController = new AbortController();
      gateway.ready = true;
      gateway.setTransportReady(true);
      return recoverOnTransport();
    };
    const posts = () => events.posts.filter(post => post.content === noticeText('5551')).map(post => post.time);
    try {
      await pass(gateway);
      await exercise({ t, events, parent, gateway, f, hold, move, recoverOnTransport, reconnect, posts, restart });
      const expected = at === null ? [] : [at];
      await move(START + 90_000 - Date.now());
      assert.deepEqual(posts(), expected);
      for (const work of held) work.resolve();
      await flush();
      await move(60_000);
      assert.deepEqual(posts(), expected);
    } finally {
      for (const work of held) work.resolve();
    }
  });
}

test('repair inside the minute and an unready binding keep main requests, rows and logs', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  admit(f);
  const gateway = start();
  await pass(gateway);
  assert.deepEqual(events.fetches, []);
  const lines = [...events.logs];
  const failure = failedStatus(f.state);
  f.state.setBindingReadiness('channel', 'recovering');
  await advance(t, gateway, 1000);
  assert.deepEqual(events.attempts, [0]);
  assert.deepEqual(events.logs, lines);
  assert.deepEqual(failedStatus(f.state), failure);
  assert.equal(noticeRow(f.state), undefined);
  assert.deepEqual(events.fetches, []);
  f.state.setBindingReadiness('channel', 'ready');
  events.repaired = true;
  await advance(t, gateway, 1000);
  assert.deepEqual(events.posts.map(post => post.content), [successText('5551')]);
  assert.equal(failedStatus(f.state), undefined);
  assert.equal(noticeRow(f.state), undefined);
});

test('a live-thread answer refusal only ends the callback spinner', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  const p = admit(f, ID, '5551', { live: true });
  const gateway = start();
  await gateway.handleInteraction({ type: 3, id: ID, applicationId: 'application', guildId: 'guild', channelId: '5551',
    token: 'simulated-token', user: { id: 'operator' }, message: { id: `message-${ID}` }, componentType: 2,
    customId: encodeDecisionCustomId(p.presentationId, 0), createdTimestamp: START });
  await advance(t, gateway, 60_000);
  assert.deepEqual(events.callbacks, [{ type: 6 }]);
  assert.deepEqual(events.fetches, []);
  assert.deepEqual(events.posts, []);
  assert.equal(failedStatus(f.state), undefined);
  assert.equal(noticeRow(f.state), undefined);
  assert.equal(events.logs.some(line => line.includes('answer not recorded')), false);
});

test('definite refusal spends five later retries, including rate limiting, then logs once', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  const answer = admit(f);
  attemptAtMinute(f, answer);
  events.send = () => {
    if (events.posts.length === 1) throw Object.assign(new Error('limited'), { status: 429, retryAfterMs: 4_000 });
    throw Object.assign(new Error('denied'), { status: 403 });
  };
  const gateway = start();
  await pass(gateway);
  assert.equal(failedStatus(f.state).noticeStatus, 'retrying');
  await advance(t, gateway, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000);
  assert.deepEqual(events.posts.map(post => post.time), [0, 7000, 15000, 31000, 63000]);
  assert.equal(new Set(events.posts.map(post => post.nonce)).size, 1);
  assert.equal(failedStatus(f.state).noticeStatus, 'exhausted');
  assert.equal(events.logs.filter(line => line.includes('could not post the unrecorded answer notice after five tries')).length, 1);
});

test('an ambiguous transport error or a reservation interrupted before posting is never replayed', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start, restart } = simulation(t, f);
  const first = admit(f);
  const secondId = '733000002';
  const second = admit(f, secondId, '5552');
  attemptAtMinute(f, first);
  attemptAtMinute(f, second);
  const { reserveUnrecordedAnswerNotice } = require('../dist/state/decision/deleted-answer-failures');
  assert.equal(reserveUnrecordedAnswerNotice(f.state, second.click, START), START);
  let gateway = await restart(start());
  events.send = () => { throw new Error('connection reset after request'); };
  await pass(gateway);
  gateway = await restart(gateway);
  await pass(gateway);
  await advance(t, gateway, ...DELAYS);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551')]);
  assert.equal(failedStatus(f.state).noticeStatus, 'unknown');
  assert.equal(failedStatus(f.state, secondId).noticeStatus, 'unknown');
});

test('separate clicks in one thread and under one parent each get one notice', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  admit(f, ID, '5551', { deleteNow: false });
  admit(f, '733000002', '5551');
  admit(f, '733000003', '5552');
  const gateway = start();
  await pass(gateway);
  await advance(t, gateway, ...DELAYS, 60000);
  assert.deepEqual(events.posts.map(post => post.content).sort(), [noticeText('5551'), noticeText('5551'), noticeText('5552')]);
  assert.equal(new Set(events.posts.map(post => post.nonce)).size, 3);
});

test('missing and future first-failure time never qualify a notice early', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  attemptAtMinute(f, admit(f), START + 30_000);
  const secondId = '733000002';
  attemptAtMinute(f, admit(f, secondId, '5552'));
  f.state.db.prepare("UPDATE meta SET value=json_remove(value, '$.firstFailedAt') WHERE key=?").run(FAILURE_KEY + secondId);
  const gateway = start();
  await pass(gateway);
  assert.deepEqual(events.posts, []);
  await advance(t, gateway, ...DELAYS);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5552')]);
  await advance(t, gateway, 60_000);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5552'), noticeText('5551')]);
});

test('retirement before or after a notice leaves the successor with no notice work', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  await pass(gateway);
  assert.ok(noticeRow(f.state));
  const secondId = '733000002';
  attemptAtMinute(f, admit(f, secondId, '5552'), START);
  f.state.unbind('channel');
  assert.equal(noticeRow(f.state), undefined);
  assert.equal(noticeRow(f.state, secondId), undefined);
  await advance(t, gateway, ...DELAYS);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551')]);
  assert.equal(failedStatus(f.state), undefined);
});

test('a thread returned as the parent or a parent rebind during lookup cannot receive a notice', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, parent, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  events.fetch = async () => ({ ...parent, isThread: () => true });
  await pass(gateway);
  assert.deepEqual(events.posts, []);
  assert.equal(failedStatus(f.state).noticeStatus, 'retrying');
  events.fetch = async () => {
    rebind(f.state);
    return parent;
  };
  await advance(t, gateway, 1000);
  assert.deepEqual(events.posts, []);
  await pass(gateway);
  assert.equal(noticeRow(f.state), undefined);
});

test('repair while the parent lookup is pending suppresses the outdated notice', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, parent, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  events.fetch = async () => {
    events.fetch = null;
    assert.equal(f.state.importDecisionWinner(ID, materializedWinner({ qid: `question-${ID}`,
      questionGeneration: `generation-${ID}`, target: `run:${ID}`, answer: ANSWER })).accepted, true);
    return parent;
  };
  await pass(gateway);
  assert.deepEqual(events.posts, []);
  assert.equal(failedStatus(f.state), undefined);
  assert.ok(noticeRow(f.state));
  gateway.notSubmittedFollowUp.resendFailureNotice(f.state.getMessage(ID));
  await Promise.all([...gateway.inFlight]);
  assert.deepEqual(events.posts.map(post => post.content), [successText('5551')]);
  assert.equal(noticeRow(f.state), undefined);
});

for (const stage of ['lookup', 'send']) {
  test(`a held notice ${stage} leaves both clicks on the ordinary retry schedule`, { timeout: 5000 }, async t => {
    const f = setup(t);
    const { events, start } = simulation(t, f);
    attemptAtMinute(f, admit(f));
    const other = '733000002';
    admit(f, other, '5552');
    const hold = Promise.withResolvers();
    if (stage === 'lookup') holdLookup(events, hold);
    else events.send = () => hold.promise;
    const gateway = start();
    const first = recover(gateway);
    await flush();
    assert.equal(failedStatus(f.state, other)?.failedTries, 1, 'both clicks get their first try at 0s');
    await first;
    t.mock.timers.tick(1000);
    await flush();
    assert.deepEqual(events.attempts, [0, 0, 1000, 1000]);
    assert.equal(failedStatus(f.state)?.failedTries, 3);
    assert.equal(failedStatus(f.state, other)?.failedTries, 2);
    assert.equal(events.fetches.length, 1, 'the busy click does not start another notice');
    assert.equal(events.posts.length, stage === 'send' ? 1 : 0);
  });

  test(`Gateway stop settles a detached notice during ${stage}`, { timeout: 5000 }, async t => {
    const f = setup(t);
    const { events, parent, start } = simulation(t, f);
    attemptAtMinute(f, admit(f));
    const hold = Promise.withResolvers();
    if (stage === 'lookup') holdLookup(events, hold);
    else events.send = () => hold.promise;
    const gateway = start();
    let recovered = false;
    const recovery = recover(gateway).then(() => { recovered = true; });
    await flush();
    assert.ok(recovered, 'the answer pass ends while the notice is in flight');
    assert.equal(gateway.inFlight.size, 1);
    await gateway.stop();
    assert.equal(gateway.inFlight.size, 0);
    assert.equal(failedStatus(f.state).noticeStatus, stage === 'lookup' ? 'retrying' : 'unknown');
    hold.resolve(stage === 'lookup' ? parent : { id: 'late-notice' });
    await recovery;
    await flush();
    assert.equal(events.posts.length, stage === 'send' ? 1 : 0);
  });
}

test('Gateway stop aborts and drains the Discord REST lookup before restart can send once', { timeout: 5000 }, async t => {
  const f = setup(t);
  const { events, start, restart } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  const client = new Client({ intents: [] });
  gateway.client = client;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let aborted = false;
  let pending = false;
  const get = t.mock.method(client.rest, 'get', async (route, { signal } = {}) => {
    pending = true;
    signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
    started.resolve(route);
    try {
      await finish.promise;
      signal?.throwIfAborted();
      return { id: 'channel', guild_id: 'guild', type: ChannelType.GuildText };
    } finally {
      pending = false;
    }
  });
  const recovery = recover(gateway);
  const route = await started.promise;
  await flush();
  const inFlightBeforeStop = gateway.inFlight.size;
  let stopped = false;
  const stop = gateway.stop().then(() => { stopped = true; });
  await flush();
  const beforeRelease = { aborted, pending, stopped };
  finish.resolve();
  await stop;
  await recovery;
  assert.equal(route, Routes.channel('channel'));
  assert.equal(inFlightBeforeStop, 1);
  assert.deepEqual(beforeRelease, { aborted: true, pending: true, stopped: false });
  assert.equal(pending, false);
  assert.equal(gateway.inFlight.size, 0);
  assert.equal(gateway.controllers.size, 0);
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(events.posts, []);
  assert.equal(JSON.parse(noticeRow(f.state).value).tries, 0);
  assert.equal(failedStatus(f.state).noticeStatus, 'retrying');

  t.mock.timers.tick(1000);
  const restarted = await restart(gateway);
  await pass(restarted);
  await advance(t, restarted, 1000, 2000);
  assert.equal(failedStatus(f.state).noticeStatus, 'posted');
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551')]);
});

test('Gateway stop after starting a notice leaves unknown and does not resend after restart', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start, restart } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  events.send = () => { started.resolve(); return response.promise; };
  const gateway = start();
  const recovery = recover(gateway);
  await started.promise;
  const restarted = await restart(gateway);
  await recovery;
  response.resolve({ id: 'posted' });
  await pass(restarted);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551')]);
  assert.equal(failedStatus(f.state).noticeStatus, 'unknown');
});

test('repair during an in-flight post clears the reservation only after the repair post succeeds', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  events.send = () => { started.resolve(); return response.promise; };
  const gateway = start();
  const recovery = recover(gateway);
  await started.promise;
  assert.equal(f.state.importDecisionWinner(ID, materializedWinner({ qid: `question-${ID}`,
    questionGeneration: `generation-${ID}`, target: `run:${ID}`, answer: ANSWER })).accepted, true);
  assert.ok(noticeRow(f.state));
  events.send = null;
  gateway.notSubmittedFollowUp.resendFailureNotice(f.state.getMessage(ID));
  const repair = [...gateway.inFlight].at(-1);
  await repair;
  assert.equal(noticeRow(f.state), undefined);
  response.resolve({ id: 'late-notice' });
  await recovery;
  await Promise.all([...gateway.inFlight]);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551'), successText('5551')]);
  assert.equal(noticeRow(f.state), undefined);
});

async function exhaustRepairPosts(t, gateway, events, ids, outcome) {
  events.repaired = true;
  events.send = () => {
    if (outcome === 'unknown') throw new Error('connection lost after request');
    throw Object.assign(new Error('repair post refused'), { status: 403 });
  };
  await advance(t, gateway, 1000, 60_000, 600_000, 3_600_000);
  assert.equal(events.posts.length, ids.length * 5);
  assert.ok(ids.every(id => noticeRow(gateway.state, id)), 'a remaining repair try retains its reservation');
  await advance(t, gateway, 86_400_000);
  assert.equal(events.posts.length, ids.length * 6);
  assert.deepEqual(gateway.state.listOwedFailureNoticeIds({ messageIds: ids }), []);
  for (const id of ids) {
    const outcomes = gateway.state.db.prepare(
      "SELECT detail FROM receipts WHERE discord_id=? AND kind='dispatch-failed-notice-outcome' ORDER BY id")
      .all(id).map(row => JSON.parse(row.detail));
    assert.deepEqual(outcomes.map(row => row.outcome), Array(5).fill(outcome));
    assert.equal(failedStatus(gateway.state, id), undefined);
  }
}

for (const outcome of ['rejected', 'unknown']) {
  test(`repair post ${outcome} through the last try releases every reservation`, { timeout: 10000 }, async t => {
    const f = setup(t);
    const { events, start } = simulation(t, f);
    const ids = [ID, '733000002', '733000003'];
    for (const [index, id] of ids.entries()) attemptAtMinute(f, admit(f, id, `555${index + 1}`));
    const gateway = start();
    await pass(gateway);
    await exhaustRepairPosts(t, gateway, events, ids, outcome);
    assert.deepEqual(ids.filter(id => noticeRow(f.state, id)), [], 'last receipt removes the reservations');
    await advance(t, gateway, START + 49 * 3_600_000 - Date.now());
    await pass(gateway);
    assert.deepEqual(ids.filter(id => noticeRow(f.state, id)), []);
  });
}

async function prepareFifthRepair(t) {
  const f = setup(t);
  const { events, boot } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = await boot();
  await pass(gateway);
  events.repaired = true;
  events.send = () => { throw Object.assign(new Error('repair post refused'), { status: 403 }); };
  await advance(t, gateway, 1000, 60_000, 600_000, 3_600_000);
  assert.equal(events.posts.length, 5);
  const reservation = noticeRow(f.state);
  assert.ok(reservation);
  t.mock.timers.setTime(Date.now() + 86_400_000);
  return { f, events, boot, gateway, reservation };
}

test('the sweep keeps a reservation through a held and refunded fifth repair try', { timeout: 10000 }, async t => {
  const { f, events, gateway, reservation } = await prepareFifthRepair(t);
  const attempt = f.state.beginNotSubmittedNotice(ID, { failed: true, parentOnly: true });
  assert.equal(attempt.started, true);
  assert.equal(attempt.try, 5);
  const options = { messageIds: [ID] };
  assert.deepEqual(f.state.listOwedFailureNoticeIds(options), []);
  f.state.retireDeletedAnswerFailures();
  const duringTry = noticeRow(f.state);
  assert.ok(f.state.recordNotSubmittedNoticeOutcome(ID, 'not_sent', {
    failed: true, parent: true, attemptId: attempt.attemptId, skipped: true
  }));
  assert.deepEqual(f.state.listOwedFailureNoticeIds(options), [ID]);
  f.state.retireDeletedAnswerFailures();
  assert.deepEqual([duringTry, noticeRow(f.state)], [reservation, reservation],
    'the in-flight and refunded tries both retain the original reservation');

  events.send = null;
  gateway.notSubmittedFollowUp.resendFailureNotice(f.state.getMessage(ID));
  await Promise.all([...gateway.inFlight]);
  await pass(gateway);
  assert.deepEqual(f.state.listOwedFailureNoticeIds(options), []);
  assert.equal(noticeRow(f.state), undefined);
  assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551'), ...Array(5).fill(successText('5551'))]);
});

for (const restart of [true, false]) {
  test(`the sweep clears an unrecorded fifth repair outcome ${restart ? 'after Gateway start' : 'at the post deadline'}`,
    { timeout: 10000 }, async t => {
      const { f, events, boot, gateway, reservation } = await prepareFifthRepair(t);
      const { OUTCOME } = DISPATCH_FAILED_NOTICE_RECEIPTS;
      f.state.db.exec(`CREATE TRIGGER refuse_final_notice_outcome BEFORE INSERT ON receipts
        WHEN NEW.kind = '${OUTCOME}' BEGIN SELECT RAISE(ABORT, 'fixture outcome write refused'); END;`);
      events.send = () => ({ id: 'accepted-fifth' });
      gateway.notSubmittedFollowUp.resendFailureNotice(f.state.getMessage(ID));
      await Promise.all([...gateway.inFlight]);
      f.state.db.exec('DROP TRIGGER refuse_final_notice_outcome');

      const { parentAttemptId } = f.state.readFailureNoticeTarget(ID);
      assert.ok(parentAttemptId, 'the accepted attempt has no saved outcome');
      assert.deepEqual(f.state.listOwedFailureNoticeIds({ messageIds: [ID] }), []);
      assert.equal(f.state.readUnresolvedNotice(ID, { failed: true, parent: true,
        attemptId: parentAttemptId, destination: 'channel' }), null);
      assert.equal(failedStatus(f.state), undefined);
      let sweepingGateway = gateway;
      if (restart) {
        await gateway.stop();
        f.state.close();
        f.state = new SurfaceState(f.dbPath);
        sweepingGateway = await boot();
      } else {
        t.mock.timers.setTime(Date.now() + 2 * RECOVERY_LIMITS.timeoutMs - 1);
        await pass(gateway);
        assert.deepEqual(noticeRow(f.state), reservation, 'lookup and send can still be within their deadlines');
        t.mock.timers.setTime(Date.now() + 1);
      }
      await pass(sweepingGateway);
      assert.equal(noticeRow(f.state), undefined, 'the ended try cannot keep the reservation');
      await pass(sweepingGateway);
      assert.deepEqual(events.posts.map(post => post.content), [noticeText('5551'), ...Array(5).fill(successText('5551'))]);
    });
}

test('the retirement sweep removes an exhausted repair reservation after a refused delete', { timeout: 10000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  await pass(gateway);
  f.state.db.exec(`CREATE TRIGGER refuse_notice_cleanup BEFORE DELETE ON meta
    WHEN old.key = '${NOTICE_KEY}${ID}'
    BEGIN SELECT RAISE(FAIL, 'synthetic reservation delete refusal'); END;`);
  await exhaustRepairPosts(t, gateway, events, [ID], 'rejected');
  assert.ok(noticeRow(f.state));
  f.state.db.exec('DROP TRIGGER refuse_notice_cleanup');
  await advance(t, gateway, START + 49 * 3_600_000 - Date.now());
  await pass(gateway);
  assert.equal(noticeRow(f.state), undefined, 'the sweep removes an orphan left by failed cleanup');
});

for (const [label, value] of [
  ['invalid JSON', '{bad'],
  ['wrong JSON shape', JSON.stringify({ state: 'retrying', tries: 1, attemptedAt: START - 1000, binding: {} })],
  ['an empty value', '']
]) {
  test(`unreadable reservation with ${label} preserves status and isolates the sweep`, { timeout: 10000 }, async t => {
    const f = setup(t);
    const { events, start } = simulation(t, f);
    const active = admit(f);
    attemptAtMinute(f, active);
    const healthyId = '733000003';
    attemptAtMinute(f, admit(f, healthyId, '5553'));
    const expected = failedStatus(f.state);
    const insert = f.state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
    const orphanId = '733000002';
    const healthyOrphanId = '733000004';
    insert.run(NOTICE_KEY + ID, value);
    insert.run(NOTICE_KEY + orphanId, value);
    insert.run(NOTICE_KEY + healthyOrphanId,
      JSON.stringify({ binding: active.click.binding, tries: 1, attemptedAt: START, state: 'posted' }));
    for (const args of [[], ['--all']]) {
      const display = spawnSync(process.execPath, [path.join(__dirname, '../src/cli.js'), 'status',
        '--state-dir', f.dir, '--db', f.dbPath, ...args], { encoding: 'utf8' });
      assert.equal(display.status, 0, display.stderr);
      const rows = JSON.parse(display.stdout).failedDeletedDecisionAnswers;
      assert.deepEqual(rows.find(row => row.interactionId === ID), { ...expected, noticeStatus: 'unreadable' });
      assert.equal(rows.length, 2);
    }
    const gateway = start();
    await pass(gateway);
    assert.equal(noticeRow(f.state, orphanId), undefined);
    assert.equal(noticeRow(f.state, healthyOrphanId), undefined);
    assert.equal(noticeRow(f.state)?.value, value);
    assert.deepEqual(events.posts.map(post => post.content), [noticeText('5553')]);
    assert.equal(failedStatus(f.state).noticeStatus, 'unreadable');
    assert.equal(failedStatus(f.state, healthyId).noticeStatus, 'posted');
    const unreadableLogs = events.logs.filter(line => /reservations were unreadable/.test(line));
    assert.equal(unreadableLogs.length, 1);
    assert.equal(events.logs.some(line => line.includes('Could not clear retired decision answer failures')), false);
  });
}

test('the HTTP path sends no reply reference or mentions and records a confirmed post', { timeout: 30000 }, async t => {
  const f = setup(t);
  const { events, start } = simulation(t, f);
  attemptAtMinute(f, admit(f));
  const gateway = start();
  gateway.client.rest = {};
  gateway.discordToken = 'fixture-token';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { body, method }) => {
    calls.push({ url, method, body: JSON.parse(body) });
    return { ok: true, async json() { return { id: 'http-notice' }; } };
  });
  await pass(gateway);
  assert.equal(events.posts.length, 0);
  assert.equal(calls.length, 1);
  const [{ url, method, body }] = calls;
  assert.equal(url, 'https://discord.com/api/v10/channels/channel/messages');
  assert.equal(method, 'POST');
  assert.deepEqual(body, { content: noticeText('5551'), nonce: body.nonce, enforce_nonce: true,
    allowed_mentions: { parse: [], replied_user: false } });
  assert.equal(failedStatus(f.state).noticeStatus, 'posted');
});
