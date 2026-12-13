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
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;

const good = payload => ({ status: RUN.COMPLETE, payload: { ok: true, ...payload } });

function setup(t) {
  const f = fixture();
  const gateways = [];
  const failures = new Map();
  const attempts = new Map();
  const lines = [];
  const notices = [];
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    closeFixture(f);
  });
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    const id = stateRoot.split('/').at(-2);
    const times = attempts.get(id) || [];
    times.push(Date.now());
    attempts.set(id, times);
    const failure = failures.get(id);
    if (failure instanceof Error) throw failure;
    if (typeof failure === 'function') await failure();
    const telegramRoot = failure === 'mismatch' ? `${environment.TELEGRAM_ROOT}/moved` : environment.TELEGRAM_ROOT;
    return { replay: { executable, stateRoot, telegramRoot, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (route, op, input) => {
    const id = route.replay.stateRoot.split('/').at(-2);
    if (op === OPS.SETTLE) return failures.get(id) === 'refused' ? { status: RUN.COMPLETE, payload: { ok: false } } : good({});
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
  function admit(id, threadId, failure) {
    const { state, dir } = f;
    const binding = state.getBinding('channel');
    state.enrollThread({ threadId, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
    const input = presentation(state, { channelId: threadId, binding, presentationId: `presentation-${id}`,
      requestId: `request-${id}`, qid: `question-${id}`, questionGeneration: `generation-${id}`, target: `run:${id}`,
      canonicalRoute: canonicalRoute(dir, id), content: 'Synthetic question' });
    assert.equal(state.registerDecisionPresentation(input).created, true);
    state.recordDecisionPresentationOutcome(input.presentationId, 'sent', 'question-message');
    assert.equal(state.admitDecisionClickAndBeginCallback(click(state, { interactionId: id, channelId: threadId,
      presentationId: input.presentationId, messageId: 'question-message' })).accepted, true);
    state.recordDecisionCallbackOutcome(id, 'sent');
    state.retireDeletedThread(threadId);
    if (failure) failures.set(id, failure);
    return input;
  }
  const list = () => f.state.statusHistory().failedDeletedDecisionAnswers ?? [];
  const row = id => f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(KEY + id);
  return { f, startGateway, admit, attempts, failures, lines, notices, list, row };
}

const pass = gateway => gateway.startDecisionRecovery(new AbortController().signal, null);

async function tick(t, gateway, ms) {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
  await gateway.decisionRecoveryPromise;
  await Promise.all([...gateway.inFlight]);
}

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

test('20 failures survive restart and the status window, then the answer records once with one notice', { timeout: 30000 }, async t => {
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
      lastError: 'Answer store unavailable' }]);
    assert.deepEqual(status.held, []);
  }
  assert.equal(s.f.state.getDecisionClick(id).state, 'terminal');
  assert.deepEqual(s.f.state.listDecisionPendingWork(), []);
  assert.equal(s.f.state.hasUnresolved('channel'), false);
  assert.deepEqual(s.notices, []);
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
  assert.equal(s.notices.length, 1);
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
  assert.equal(log.filter(line => line.includes('retired-binding') && line.includes('binding was retired')).length, 1);
});
