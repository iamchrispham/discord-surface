'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const canonical = require('../src/decision-canonical');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { fixture, closeFixture, canonicalRoute, presentation, click, materializedWinner } = require('./decision-state-fixture');

const KEY = 'deleted-decision-answer-failure:';
const FIRST = 1_765_000_000_000;
const HOUR = 3_600_000;
const SUCCESSOR_ID = 'a1d31f50-4c23-4810-9f4b-0bc202c17547';
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;

const good = payload => ({ status: RUN.COMPLETE, payload: { ok: true, ...payload } });

function setup(t, binding) {
  const f = fixture({ binding });
  const gateways = [];
  const failures = new Map();
  const attempts = new Map();
  const settles = [];
  const lines = [];
  const notices = [];
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    closeFixture(f);
  });
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment, signal }) => {
    const id = stateRoot.split('/').at(-2);
    const times = attempts.get(id) || [];
    times.push(Date.now());
    attempts.set(id, times);
    const failure = failures.get(id);
    if (failure instanceof Error) throw failure;
    if (typeof failure === 'function') await failure(signal);
    const telegramRoot = failure === 'mismatch' ? `${environment.TELEGRAM_ROOT}/moved` : environment.TELEGRAM_ROOT;
    return { replay: { executable, stateRoot, telegramRoot, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (route, op, input) => {
    const id = route.replay.stateRoot.split('/').at(-2);
    if (op === OPS.SETTLE) {
      settles.push(input.provenance);
      return failures.get(id) === 'refused' ? { status: RUN.COMPLETE, payload: { ok: false } } : good({});
    }
    const answer = { qid: input.qid, question_generation: input.generation, target: `run:${id}`, answer: 'approve' };
    return good({ ...answer, answer: failures.get(id) === 'invalid' ? {} : answer, operation: OPS.READ,
      evidence_name: `${id}.json`, source: 'current' });
  });
  function startGateway(state = f.state) {
    const gateway = new DiscordGateway({ state, logger: line => lines.push(line), providers: {}, client: {
      user: { id: 'bot' }, on() {}, off() {}, async destroy() {}, channels: {
        async fetch(id) {
          assert.equal(id, 'channel');
          return { id, guildId: 'guild', type: ChannelType.GuildText, isThread: () => false,
            permissionsFor: () => ({ has: () => true }), async send(payload) {
            notices.push(payload.content);
            return { id: 'notice' };
          } };
        }
      }
    } });
    gateway.started = gateway.ready = gateway.transportReady = true;
    gateways.push(gateway);
    return gateway;
  }
  function admit(id, threadId, failure, question = id, { retire = true } = {}) {
    const { state, dir } = f;
    const binding = state.getBinding('channel');
    state.enrollThread({ threadId, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
    const input = presentation(state, { channelId: threadId, binding, presentationId: `presentation-${id}`,
      requestId: `request-${id}`, qid: `question-${question}`, questionGeneration: `generation-${question}`, target: `run:${question}`,
      canonicalRoute: canonicalRoute(dir, question), content: 'Synthetic question' });
    assert.equal(state.registerDecisionPresentation(input).created, true);
    state.recordDecisionPresentationOutcome(input.presentationId, 'sent', 'question-message');
    assert.equal(state.admitDecisionClickAndBeginCallback(click(state, { interactionId: id, channelId: threadId,
      presentationId: input.presentationId, messageId: 'question-message' })).accepted, true);
    state.recordDecisionCallbackOutcome(id, 'sent');
    if (retire) state.retireDeletedThread(threadId);
    if (failure) failures.set(id, failure);
    return input;
  }
  const list = () => f.state.statusHistory().failedDeletedDecisionAnswers ?? [];
  const row = id => f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(KEY + id);
  return { f, startGateway, admit, attempts, failures, settles, lines, notices, list, row };
}

const startPass = gateway => gateway.startDecisionRecovery(new AbortController().signal, null);
const flush = () => new Promise(resolve => setImmediate(resolve));

async function pass(gateway) {
  await startPass(gateway);
  await Promise.all([...gateway.inFlight]);
}

test('a stale failure binding cannot end a paused click whose journal binding is current', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const { f, admit, startGateway, notices } = setup(t);
  const { state } = f;
  const id = '78102';
  const binding = state.getBinding('channel');
  admit(id, '5552');
  state.recordDeletedAnswerFailure(state.listDecisionRecoveryClicks().retired[0], 'offline', FIRST);
  state.db.prepare("UPDATE meta SET value=json_set(value, '$.binding.generation', ?) WHERE key=?")
    .run(binding.generation + 1, KEY + id);
  state.setBindingReadiness('channel', 'recovering');

  const gateway = startGateway();
  await gateway.startDecisionRecovery(undefined, null, true);
  await Promise.all([...gateway.inFlight]);

  assert.equal(state.getBinding('channel').generation, binding.generation);
  assert.deepEqual({
    owed: state.listDecisionRecoveryClicks().retired.map(({ click }) => click.interactionId),
    posts: notices
  }, { owed: [id], posts: [] });
});

async function tick(t, gateway, ms) {
  t.mock.timers.tick(ms);
  await flush();
  await gateway.decisionRecoveryPromise;
  await Promise.all([...gateway.inFlight]);
}

test('a six-second retry leaves other clicks and three recovery passes free to finish', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('slow', '5551', new Error('offline'));
  s.admit('fast', '5552', new Error('offline'));
  const gateway = s.startGateway();
  await pass(gateway);
  const ends = [];
  const recover = gateway.decisionConsumer.recover;
  t.mock.method(gateway.decisionConsumer, 'recover', async (...args) => {
    const result = await recover(...args);
    ends.push(Date.now() - FIRST);
    return result;
  });
  const hold = Promise.withResolvers();
  s.failures.set('slow', async () => {
    await hold.promise;
    throw new Error('offline');
  });

  let duringHold;
  try {
    t.mock.timers.tick(1000);
    await flush();
    for (let i = 0; i < 2; i++) {
      void startPass(gateway);
      await flush();
    }
    duringHold = { ends: [...ends], slow: [...s.attempts.get('slow')], fast: [...s.attempts.get('fast')] };
    t.mock.timers.tick(6000);
    await flush();
  } finally { hold.resolve(); }
  await flush();
  assert.deepEqual(duringHold, { ends: [1000, 1000, 1000], slow: [FIRST, FIRST + 1000], fast: [FIRST, FIRST + 1000] });
  assert.equal(s.list().find(row => row.interactionId === 'slow').failedTries, 2);
  await tick(t, gateway, 1999);
  assert.deepEqual(s.attempts.get('slow'), [FIRST, FIRST + 1000]);
  await tick(t, gateway, 1);
  assert.deepEqual(s.attempts.get('slow'), [FIRST, FIRST + 1000, FIRST + 9000]);
});

test('clicks on one question settle in admission order without another backoff', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('first', '5551', null, 'shared');
  s.admit('second', '5552', null, 'shared');
  s.admit('separate', '5553');
  const hold = Promise.withResolvers();
  s.failures.set('shared', () => hold.promise);
  const gateway = s.startGateway();
  let duringHold;
  try {
    void startPass(gateway);
    await flush();
    duringHold = { shared: s.attempts.get('shared')?.length, settles: [...s.settles] };
  } finally { hold.resolve(); }
  await flush();
  t.mock.timers.tick(0);
  await flush();
  assert.deepEqual(duringHold, { shared: 1, settles: ['discord:separate'] });
  assert.deepEqual(s.settles, ['discord:separate', 'discord:first', 'discord:second']);
  assert.deepEqual(s.attempts.get('shared'), [FIRST, FIRST]);
  assert.equal(s.f.state.getDecisionClick('first').canonical.answer, 'approve');
  assert.equal(s.f.state.getDecisionClick('second').canonical.answer, 'approve');
});

for (const honoursAbort of [true, false]) {
  test(`stop aborts and drains a detached attempt that ${honoursAbort ? 'honours' : 'ignores'} abort`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
    const s = setup(t);
    const hold = Promise.withResolvers();
    let aborted = false;
    s.admit('held', '5551', signal => {
      signal.addEventListener('abort', () => {
        aborted = true;
        if (honoursAbort) hold.resolve();
      }, { once: true });
      return hold.promise;
    });
    const gateway = s.startGateway();
    let passEnded = false;
    let stoppedAt;
    void startPass(gateway).then(() => { passEnded = true; });
    await flush();
    const detached = passEnded;
    t.mock.timers.tick(1000);
    const stop = gateway.stop().then(() => { stoppedAt = Date.now() - FIRST; });
    let atOneSecond;
    try {
      await flush();
      atOneSecond = { aborted, stoppedAt };
      if (!honoursAbort) t.mock.timers.tick(5000);
    } finally { hold.resolve(); }
    await stop;
    assert.deepEqual(atOneSecond, { aborted: true, stoppedAt: honoursAbort ? 1000 : undefined });
    assert.equal(stoppedAt, honoursAbort ? 1000 : 6000);
    assert.equal(detached, true);
    assert.equal(gateway.inFlight.size, 0);
    assert.equal(s.row('held'), undefined);
    assert.equal(s.f.state.getMessage('held'), null);
    assert.deepEqual(s.settles, []);
    await tick(t, gateway, 60_000);
    assert.deepEqual(s.attempts.get('held'), [FIRST]);
  });
}

test('disconnect keeps the abort from the transport pass after the decision pass ends', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const hold = Promise.withResolvers();
  let aborted = false;
  s.admit('held', '5551', signal => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return hold.promise;
  });
  const gateway = s.startGateway();
  const transport = new AbortController();
  gateway.recoveryController = transport;
  let passEnded = false;
  const pass = gateway.startDecisionRecovery(transport.signal).then(() => { passEnded = true; });
  let beforeDisconnect;
  try {
    await flush();
    beforeDisconnect = { passEnded, aborted };
    gateway.pauseConnection('simulated disconnect');
    await flush();
    assert.equal(aborted, true);
    s.f.state.setBindingReadiness('channel', 'ready');
    void startPass(gateway);
    await flush();
    assert.deepEqual(s.attempts.get('held'), [FIRST]);
    s.failures.delete('held');
  } finally { hold.resolve(); }
  await pass;
  await flush();
  assert.deepEqual(beforeDisconnect, { passEnded: true, aborted: false });
  assert.equal(s.row('held'), undefined);
  assert.deepEqual(s.settles, []);
  await tick(t, gateway, 0);
  assert.deepEqual(s.attempts.get('held'), [FIRST, FIRST]);
  assert.equal(s.f.state.getDecisionClick('held').canonical.answer, 'approve');
});

test('a pass that waited on a live click does not replay an already recorded deleted answer', { timeout: 5000 }, async t => {
  const s = setup(t);
  const retiredHold = Promise.withResolvers();
  const liveHold = Promise.withResolvers();
  s.admit('retired-before-live', '5551', () => retiredHold.promise);
  const gateway = s.startGateway();
  let secondPass;
  try {
    await startPass(gateway);
    await flush();
    assert.equal(s.attempts.get('retired-before-live')?.length, 1);
    s.admit('live-during-pass', '5552', () => liveHold.promise, 'live-during-pass', { retire: false });
    secondPass = startPass(gateway);
    await flush();
    assert.equal(s.attempts.get('live-during-pass')?.length, 1);

    retiredHold.resolve();
    await flush();
    assert.equal(s.f.state.getDecisionClick('retired-before-live').canonical?.answer, 'approve');
  } finally {
    retiredHold.resolve();
    liveHold.resolve();
  }
  await secondPass;
  await Promise.all([...gateway.inFlight]);
  assert.equal(s.attempts.get('retired-before-live').length, 1);
  assert.deepEqual(s.settles, ['discord:retired-before-live', 'discord:live-during-pass']);
});

async function cliStatus(t, f, ...args) {
  const saved = process.argv;
  const output = [];
  const stdout = t.mock.method(process.stdout, 'write', chunk => { output.push(String(chunk)); return true; });
  try {
    process.argv = [...saved.slice(0, 2), 'status', '--state-dir', f.dir, '--db', f.dbPath, ...args];
    await require('../src/cli').main();
    return JSON.parse(output.join(''));
  } finally {
    process.argv = saved;
    stdout.mock.restore();
  }
}

function rebindChannel(state) {
  state.rebind({ ...state.getBinding('channel'), nativeId: SUCCESSOR_ID });
  state.setBindingReadiness('channel', 'ready');
}

function removeSavedFailureBinding(s, id) {
  const failure = JSON.parse(s.row(id).value);
  delete failure.binding;
  s.f.state.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(failure), KEY + id);
}

const retirementLines = (lines, id) => lines.filter(line =>
  line.includes(`Decision click ${id} in deleted thread 5551: recovery ended because its binding`));
const endingNotice = 'Discord thread 5551 was deleted. Your answer could not be recorded and was dropped because the session that asked no longer holds this channel.';

test('a failure without a saved binding logs only when its current click later loses the binding', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'binding-ends-after-cleanup';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  removeSavedFailureBinding(s, id);
  await pass(gateway);
  const afterCleanup = { row: s.row(id), retirements: retirementLines(s.lines, id).length };
  const lineCount = s.lines.length;
  rebindChannel(s.f.state);
  for (let i = 0; i < 6; i++) await pass(gateway);
  assert.deepEqual({
    afterCleanup,
    afterRebind: retirementLines(s.lines.slice(lineCount), id).length
  }, { afterCleanup: { row: undefined, retirements: 0 }, afterRebind: 1 });
});

test('a stale click with no diagnostic binding still ends once', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'missing-binding';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  removeSavedFailureBinding(s, id);
  rebindChannel(s.f.state);
  const listed = async () => [
    (await cliStatus(t, s.f)).failedDeletedDecisionAnswers?.map(row => row.interactionId) ?? [],
    (await cliStatus(t, s.f, '--all')).failedDeletedDecisionAnswers?.map(row => row.interactionId) ?? []
  ];
  const before = await listed();
  for (let i = 0; i < 6; i++) await pass(gateway);
  await Promise.all([...gateway.inFlight]);
  assert.deepEqual({ before, after: await listed(), hasRow: Boolean(s.row(id)), retirements: retirementLines(s.lines, id).length },
    { before: [[], []], after: [[], []], hasRow: false, retirements: 1 });
  assert.deepEqual(s.notices, [endingNotice]);
});

for (const [label, damage] of [
  ['a failure row without a saved binding', removeSavedFailureBinding],
  ['an unreadable failure row', (s, id) => s.f.state.db.prepare('UPDATE meta SET value=? WHERE key=?').run('{', KEY + id)]
]) {
  test(`${label} is removed silently and the next failed try starts a fresh row`, { timeout: 30000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
    const s = setup(t);
    const id = 'invalid-failure-still-owed';
    s.admit(id, '5551', 'mismatch');
    const gateway = s.startGateway();
    await pass(gateway);
    damage(s, id);
    for (const args of [[], ['--all']]) {
      assert.equal((await cliStatus(t, s.f, ...args)).failedDeletedDecisionAnswers, undefined);
    }
    const lineCount = s.lines.length;
    await pass(gateway);
    assert.equal(s.row(id), undefined);
    assert.deepEqual(s.lines.slice(lineCount), []);
    await tick(t, gateway, 1000);
    assert.equal(s.list()[0]?.failedTries, 1);
    assert.match(s.lines.slice(lineCount).join('\n'), /answer not recorded/);
    assert.deepEqual(retirementLines(s.lines, id), []);
  });
}

test('a click replaced before its first recovery logs once across Gateway starts', { timeout: 30000 }, async t => {
  const s = setup(t);
  const id = 'replaced-before-recovery';
  s.admit(id, '5551');
  rebindChannel(s.f.state);
  const gateway = s.startGateway();
  for (let i = 0; i < 6; i++) await pass(gateway);
  assert.deepEqual(retirementLines(s.lines, id), [
    `Decision click ${id} in deleted thread 5551: recovery ended because its binding was replaced or removed`
  ]);
  await gateway.stop();
  const restarted = s.startGateway();
  for (let i = 0; i < 6; i++) await pass(restarted);
  assert.equal(retirementLines(s.lines, id).length, 1);
  assert.equal(s.attempts.has(id), false);
  assert.equal(s.row(id), undefined);
});

test('an ending write failure rolls back the deletion of the owed failure', { timeout: 30000 }, async t => {
  const s = setup(t);
  const id = 'atomic-ending';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  const before = s.row(id);
  assert.ok(before);
  rebindChannel(s.f.state);
  s.f.state.db.exec(`CREATE TEMP TRIGGER fail_ending BEFORE INSERT ON meta
    WHEN NEW.key GLOB 'ended-decision-answer:*' BEGIN SELECT RAISE(ABORT, 'ending write failed'); END;`);
  await pass(gateway);
  assert.deepEqual(s.row(id), before);
  assert.deepEqual(retirementLines(s.lines, id), []);
  s.f.state.db.exec('DROP TRIGGER fail_ending');
  await pass(gateway);
  await Promise.all([...gateway.inFlight]);
  assert.equal(s.row(id), undefined);
  assert.equal(retirementLines(s.lines, id).length, 1);
  assert.deepEqual(s.notices, [endingNotice]);
});

test('recording a failed try retires a diagnostic that lost its binding during the attempt', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'missing-binding-in-flight';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  s.failures.set(id, () => {
    removeSavedFailureBinding(s, id);
    rebindChannel(s.f.state);
    throw new Error('route read failed');
  });
  const record = t.mock.method(s.f.state, 'recordDeletedAnswerFailure');
  await tick(t, gateway, 1000);
  assert.equal(record.mock.calls[0]?.result.bindingEnded, true);
  assert.equal(record.mock.calls[0]?.result.retirement?.interactionId, id);
  assert.equal(s.row(id), undefined);
  assert.equal(retirementLines(s.lines, id).length, 1);
  await pass(gateway);
  assert.equal(retirementLines(s.lines, id).length, 1);
});

test('a failed try replaces a diagnostic that lost its saved binding while the click stayed current', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'missing-binding-during-failed-try';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  s.failures.set(id, () => {
    removeSavedFailureBinding(s, id);
    throw new Error('route read failed');
  });
  const lineCount = s.lines.length;
  await tick(t, gateway, 1000);
  assert.equal(s.list()[0]?.failedTries, 1);
  assert.match(s.lines.slice(lineCount).join('\n'), /answer not recorded/);
  assert.deepEqual(retirementLines(s.lines, id), []);
});

test('a due try that throws still counts when the clock moves backward', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'clock-moved-backward';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  assert.equal(s.list()[0]?.failedTries, 1);
  s.failures.set(id, () => {
    t.mock.timers.setTime(FIRST);
    throw new Error('read failed after the clock moved');
  });
  const ready = t.mock.method(gateway.deletedAnswerRetry, 'ready');
  t.mock.timers.setTime(FIRST + 1000);
  await pass(gateway);
  assert.deepEqual(s.attempts.get(id), [FIRST, FIRST + 1000]);
  assert.equal(s.list()[0]?.failedTries, 2);
  assert.equal(ready.mock.callCount(), 1);
});

test('an unreadable binding does not count as a failed try while the retry is still waiting', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'read-error-before-due';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  const ready = t.mock.method(gateway.deletedAnswerRetry, 'ready');
  const originalGetBinding = s.f.state.getBinding.bind(s.f.state);
  let readFailed = false;
  const getBinding = t.mock.method(s.f.state, 'getBinding', channelId => {
    if (!readFailed && ready.mock.callCount() === 1) {
      readFailed = true;
      throw new Error('binding read failed once');
    }
    return originalGetBinding(channelId);
  });
  await pass(gateway);
  getBinding.mock.restore();
  assert.equal(readFailed, true);
  assert.equal(ready.mock.callCount(), 1);
  const failedTries = s.list()[0]?.failedTries;
  t.mock.timers.setTime(FIRST + 999);
  await pass(gateway);
  const beforeDue = [...s.attempts.get(id)];
  t.mock.timers.setTime(FIRST + 1000);
  await pass(gateway);
  assert.deepEqual({ failedTries, beforeDue, atDue: s.attempts.get(id) },
    { failedTries: 1, beforeDue: [FIRST], atDue: [FIRST, FIRST + 1000] });
});

test('20 failures survive restart and the status window, then the answer records once with its delivery notice', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'unrecorded-click';
  s.admit(id, '5551', new Error('Answer store unavailable'));
  const g = s.startGateway();
  await pass(g);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]) await tick(t, g, delay);
  assert.equal(s.list()[0]?.failedTries, 10);
  await g.stop();
  s.f.state.close();
  s.f.state = new SurfaceState(s.f.dbPath);
  const restarted = s.startGateway();
  await pass(restarted);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]) await tick(t, restarted, delay);
  s.f.state.db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10000)
    INSERT INTO receipts(kind,detail,created_at) SELECT 'decision-presentation-outcome','{}',? FROM seq`).run(new Date().toISOString());
  for (const args of [[], ['--all']]) {
    const status = await cliStatus(t, s.f, ...args);
    assert.deepEqual(status.failedDeletedDecisionAnswers, [{ interactionId: id, threadId: '5551', parentChannelId: 'channel',
      threadDeletedAt: new Date(FIRST).toISOString(), firstFailedAt: new Date(FIRST).toISOString(), failedTries: 20,
      lastError: 'Answer store unavailable', noticeStatus: 'posted' }]);
    assert.deepEqual(status.held, []);
  }
  assert.equal(s.f.state.getDecisionClick(id).state, 'terminal');
  assert.deepEqual(s.f.state.listDecisionPendingWork(), []);
  assert.equal(s.f.state.hasUnresolved('channel'), false);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0], /Your answer has not been recorded yet/);
  assert.equal(s.lines.filter(line => line.includes('answer not recorded')).length, 1);
  const recorded = [];
  const stopObserving = s.f.state.observeCommits(() => {
    if (s.f.state.getMessage(id)?.decisionResult) recorded.push(Boolean(s.row(id)));
  });
  s.failures.delete(id);
  try { await tick(t, restarted, 60000); }
  finally { stopObserving(); }
  assert.ok(recorded.length > 0 && !recorded.includes(true), `failure row at answer commit: ${recorded}`);
  await pass(restarted);
  await Promise.all([...restarted.inFlight]);
  assert.equal(s.f.state.getMessage(id).decisionResult.answer, 'approve');
  assert.equal(s.f.state.getMessage(id).state, 'reply_failed');
  assert.deepEqual(s.notices.slice(1), ['Discord thread 5551 was deleted. The session did not receive your recorded answer.']);
  assert.equal(s.row(id), undefined);
  assert.deepEqual(s.list(), []);
  assert.equal((await cliStatus(t, s.f)).failedDeletedDecisionAnswers, undefined);
  assert.equal((await cliStatus(t, s.f, '--all')).failedDeletedDecisionAnswers, undefined);
  assert.equal(s.lines.filter(line => line.includes('answer recorded after') && line.includes('20 failed tries')).length, 1);
});

test('an old click at the minute cap cannot delay another click or use the shared hand-off', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('old', '5551', new Error('Old failure'));
  const g = s.startGateway();
  await pass(g);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) await tick(t, g, delay);
  s.admit('later', '5552', 'mismatch');
  const start = Date.now();
  await pass(g);
  await tick(t, g, 999);
  assert.deepEqual(s.attempts.get('later'), [start]);
  await tick(t, g, 1);
  assert.deepEqual(s.attempts.get('later'), [start, start + 1000]);
  assert.equal(s.attempts.get('old').length, 8);
  assert.deepEqual(g.recoveryHandoff.keys(), []);
});

test('nonthrowing failures are stored, kept distinct and logged at the first change and hourly', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('mismatch', '5551', 'mismatch');
  s.admit('refused', '5552', 'refused');
  s.admit('invalid', '5553', 'invalid');
  const g = s.startGateway();
  await pass(g);
  assert.deepEqual(s.list().map(({ interactionId, lastError }) => [interactionId, lastError.split('.')[0]]), [
    ['invalid', 'The answer store returned an invalid answer'], ['mismatch', 'The answer store route does not match the saved route'],
    ['refused', 'The answer store refused settlement']
  ]);
  assert.equal(s.lines.filter(line => line.includes('answer not recorded')).length, 3);
  s.failures.set('mismatch', new Error('changed \u202e' + 'x'.repeat(100_000)));
  await tick(t, g, 1000);
  const error = s.list().find(entry => entry.interactionId === 'mismatch').lastError;
  assert.ok(error.startsWith('changed \\u202e') && error.endsWith('…') && error.length <= 1000);
  s.failures.set('mismatch', new Error('changed again'));
  await tick(t, g, 2000);
  const diagnostics = () => s.lines.filter(line => line.includes('still failing'));
  assert.equal(diagnostics().length, 1);
  await tick(t, g, HOUR - 3000);
  assert.equal(diagnostics().length, 4);
  assert.equal(s.list().find(entry => entry.interactionId === 'mismatch').lastError, 'changed again');
});

test('a diagnostic write failure does not stop another click or its own retry', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('diagnostic-fails', '5551', 'mismatch');
  s.admit('recoverable', '5552');
  const g = s.startGateway();
  s.f.state.db.exec(`CREATE TRIGGER refuse_diagnostic BEFORE INSERT ON meta WHEN new.key='${KEY}diagnostic-fails'
    BEGIN SELECT RAISE(ABORT, 'diagnostic write refused'); END;`);
  await pass(g);
  assert.equal(s.f.state.getMessage('recoverable').decisionResult.answer, 'approve');
  assert.equal(s.row('diagnostic-fails'), undefined);
  s.f.state.db.exec('DROP TRIGGER refuse_diagnostic');
  await tick(t, g, 1000);
  assert.equal(s.list()[0]?.interactionId, 'diagnostic-fails');
});

test('a listed failure permits rebind and unbind, and retirement clears its row once', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('retired-binding', '5551', 'mismatch');
  const g = s.startGateway();
  await pass(g);
  assert.equal(s.list()[0]?.interactionId, 'retired-binding');
  const previous = s.f.state.getBinding('channel');
  assert.equal(s.f.state.rebind(previous).generation, previous.generation + 1);
  const log = [];
  const stderr = t.mock.method(process.stderr, 'write', chunk => { log.push(String(chunk)); return true; });
  try { assert.equal(s.f.state.unbind('channel'), true); }
  finally { stderr.mock.restore(); }
  assert.deepEqual(s.list(), []);
  assert.equal(s.row('retired-binding'), undefined);
  await tick(t, g, 120000);
  assert.equal(s.attempts.get('retired-binding').length, 1);
  assert.equal(retirementLines(log, 'retired-binding').length, 1);
  assert.equal(retirementLines(s.lines, 'retired-binding').length, 0);
});

test('a recorded answer stays out of status when deleting its diagnostic fails', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'delete-refused';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  assert.equal(s.list()[0]?.interactionId, id);
  s.f.state.db.exec(`CREATE TRIGGER refuse_diagnostic_delete BEFORE DELETE ON meta WHEN old.key='${KEY}${id}'
    BEGIN SELECT RAISE(ABORT, 'diagnostic delete refused'); END;`);
  s.failures.delete(id);
  await tick(t, gateway, 1000);
  assert.equal(s.f.state.getMessage(id)?.decisionResult.answer, 'approve');
  assert.ok(s.row(id));
  for (const args of [[], ['--all']]) {
    assert.equal((await cliStatus(t, s.f, ...args)).failedDeletedDecisionAnswers, undefined);
  }
  const deleteFailures = () => s.lines.filter(line => line.includes(`Decision click ${id}: answer recorded but its failure record could not be removed: diagnostic delete refused`));
  assert.equal(deleteFailures().length, 1);
  s.f.state.db.exec('DROP TRIGGER refuse_diagnostic_delete');
  await pass(gateway);
  assert.equal(s.row(id), undefined);
  assert.equal(deleteFailures().length, 1);
  assert.equal(s.notices.length, 1);
});

test('a rebind during route lookup ends the pending retry before settlement', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  const id = 'rebound-in-flight';
  s.admit(id, '5551', 'mismatch');
  const gateway = s.startGateway();
  await pass(gateway);
  assert.ok(s.row(id));
  s.failures.set(id, async () => {
    const previous = s.f.state.getBinding('channel');
    s.f.state.rebind({ ...previous, nativeId: SUCCESSOR_ID });
    s.f.state.setBindingReadiness('channel', 'ready');
  });
  await tick(t, gateway, 1000);
  assert.equal(canonical.runCanonicalOperation.mock.callCount(), 0);
  assert.equal(s.row(id), undefined);
  assert.equal(gateway.deletedAnswerRetry.ready(id), true);
  assert.equal(s.f.state.getMessage(id), null);
  assert.deepEqual(s.notices, [endingNotice]);
  assert.equal(retirementLines(s.lines, id).length, 1);
  await tick(t, gateway, 120000);
  assert.deepEqual(s.attempts.get(id), [FIRST, FIRST + 1000]);
});

test('status reports an unreadable binding even when it has a failed deleted answer', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
  const s = setup(t);
  s.admit('unreadable-binding', '5551', 'mismatch');
  await pass(s.startGateway());
  assert.equal(s.list()[0]?.interactionId, 'unreadable-binding');
  s.f.state.db.exec("UPDATE bindings SET generation=9007199254740993 WHERE channel_id='channel'");
  for (const args of [[], ['--all']]) {
    const status = await cliStatus(t, s.f, ...args);
    assert.equal(status.failedDeletedDecisionAnswers, undefined);
    assert.ok(status.window.unreadable.some(row => row.read === 'binding' && row.id === 'channel'));
  }
});

for (const transition of ['unbind and bind again', 'rebind', 'handoff']) {
  for (const restart of [false, true]) {
    test(`deleted answer recovery ends after ${transition}${restart ? ' and Gateway restart' : ''}`, { timeout: 30000 }, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: FIRST });
      const s = setup(t, transition === 'handoff' ? { conductorId: 'test-conductor', repoKey: 'repo:test' } : undefined);
      const previous = s.f.state.getBinding('channel');
      const id = 'previous-click';
      s.admit(id, '5551', 'mismatch');
      let gateway = s.startGateway();
      await pass(gateway);
      assert.equal(s.list()[0]?.interactionId, id);
      assert.equal(gateway.deletedAnswerRetry.ready(id), false);

      switch (transition) {
        case 'unbind and bind again': {
          const stderr = t.mock.method(process.stderr, 'write', line => { s.lines.push(String(line)); return true; });
          try { assert.equal(s.f.state.unbind('channel'), true); }
          finally { stderr.mock.restore(); }
          assert.equal(s.f.state.rebind(previous).nativeId, previous.nativeId);
          break;
        }
        case 'rebind':
          s.f.state.rebind({ ...previous, nativeId: SUCCESSOR_ID });
          break;
        case 'handoff':
          s.f.state.handoffConductor({ ...previous, fromNativeId: previous.nativeId,
            fromGeneration: previous.generation, nativeId: SUCCESSOR_ID, handoffId: 'conductor-handoff' });
          break;
      }
      s.f.state.setBindingReadiness('channel', 'ready');
      assert.equal(s.f.state.getBinding('channel').generation, previous.generation + 1);
      s.failures.delete(id);
      if (restart) {
        await gateway.stop();
        s.f.state.close();
        s.f.state = new SurfaceState(s.f.dbPath);
        gateway = s.startGateway();
      }
      const recovery = t.mock.method(gateway, 'startDecisionRecovery');
      const native = t.mock.method(gateway.consumer, 'processAccepted');
      const statusBeforePass = await cliStatus(t, s.f);
      const allBeforePass = await cliStatus(t, s.f, '--all');
      const before = Date.now();
      t.mock.timers.setTime(before + 1000);
      await pass(gateway);
      await Promise.all([...gateway.inFlight]);
      assert.deepEqual({ attempts: s.attempts.get(id), failures: s.list() },
        { attempts: [FIRST], failures: [] });
      assert.equal(statusBeforePass.failedDeletedDecisionAnswers, undefined);
      assert.equal(allBeforePass.failedDeletedDecisionAnswers, undefined);
      assert.equal(s.row(id), undefined);
      assert.equal(gateway.deletedAnswerRetry.ready(id), true);
      await tick(t, gateway, 120000);
      assert.equal(recovery.mock.callCount(), 1, 'retired click left a scheduled pass');
      for (let i = 0; i < 10; i++) await pass(gateway);
      assert.deepEqual(s.attempts.get(id), [FIRST]);
      assert.equal(s.f.state.getMessage(id), null);
      assert.equal(native.mock.callCount(), 0);
      assert.deepEqual(s.notices, [endingNotice]);
      assert.equal(retirementLines(s.lines, id).length, 1);
      for (const args of [[], ['--all']]) {
        const status = await cliStatus(t, s.f, ...args);
        assert.equal(status.failedDeletedDecisionAnswers, undefined);
        assert.deepEqual(status.endedDeletedDecisionAnswers?.map(({ interactionId, reason, noticeStatus }) => (
          { interactionId, reason, noticeStatus }
        )), [{ interactionId: id, reason: 'binding replaced or removed', noticeStatus: 'posted' }]);
      }

      s.admit('successor-click', '5552', 'mismatch');
      await pass(gateway);
      assert.deepEqual(s.attempts.get('successor-click'), [Date.now()]);
      assert.deepEqual(s.list().map(failure => failure.interactionId), ['successor-click']);
      assert.deepEqual(s.attempts.get(id), [FIRST]);
    });
  }
}
