'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const test = require('node:test');
const canonical = require('../src/decision-canonical');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { fixture, closeFixture, presentation } = require('./decision-state-fixture');
const { executeFile } = require('../dist/decision-canonical/process');

const START = 1_765_000_000_000;
const ID = '77901';
const OTHER = '77902';
const AVAILABLE = Symbol('available');
const OPS = canonical.CANONICAL_OPERATIONS;
const turn = () => new Promise(resolve => setImmediate(resolve));

async function until(read, label) {
  const expiry = performance.now() + 3_000;
  while (!read() && performance.now() < expiry) await wait(5);
  assert.ok(read(), label);
}

test('three aborted store calls retire children that ignore SIGTERM', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'discord-stubborn-779-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(__dirname, 'helpers', 'decision-stubborn-child.cjs');
  const pids = [];
  const alive = () => {
    const result = spawnSync('/bin/ps', ['-p', pids.join(','), '-o', 'pid='], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    return result.stdout.trim().split(/\s+/).filter(Boolean).length;
  };
  const counts = [];
  for (const grace of [100, 100, undefined]) {
    const marker = join(dir, String(pids.length));
    const controller = new AbortController();
    const result = executeFile(process.execPath, [script, marker], process.env, controller.signal, 4096, undefined, grace);
    await until(() => existsSync(marker) && readFileSync(marker, 'utf8').length > 0, 'child installed its SIGTERM handler');
    pids.push(Number(readFileSync(marker, 'utf8')));
    controller.abort();
    assert.equal((await result).error?.code, 'ABORT_ERR');
    await until(() => existsSync(marker + '.term'), 'SIGTERM reached the child');
    counts.push(alive());
    if (grace !== undefined) await wait(250);
  }
  await wait(6000);
  const remaining = alive();
  assert.deepEqual({ overlappingTries: counts.filter(count => count > 1), remaining },
    { overlappingTries: [], remaining: 0 });
});

function setup(t, { timeout, lookup, fetchMessage, edit, dispatch, route, cleanup } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture();
  const { state, dir } = f;
  const calls = { channel: 0, message: 0, edits: [], dispatched: [], notices: [] };
  const question = { async edit(payload) {
    calls.edits.push(payload.embeds[0].description);
    return edit?.();
  } };
  const channel = { id: 'channel', guildId: 'guild', type: 0, isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: { async fetch(id) {
      if (id !== 'message-1') return [];
      calls.message++;
      return fetchMessage ? fetchMessage(question) : question;
    } },
    async send(payload) { calls.notices.push(payload); return { id: 'notice' }; } };
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot' }, application: { id: 'application' }, async destroy() {},
    channels: { async fetch() { calls.channel++; return lookup ? lookup(channel) : channel; } }
  });
  const gateway = new DiscordGateway({ state, client, recoveryOptions: { decisionAttemptTimeoutMs: timeout },
    providers: { codex: { async dispatch(message) {
      calls.dispatched.push(message.id);
      return dispatch ? dispatch() : { status: 'submitted' };
    } } },
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } })
  });
  gateway.started = gateway.ready = gateway.transportReady = true;
  t.after(async () => {
    try {
      await cleanup?.(dir);
      await gateway.stop();
    } finally { closeFixture(f); }
  });
  const saved = presentation(state, { content: 'Which answer?', canonicalRoute: route?.(dir) ?? { executable: join(dir, 'mock.mjs'),
    stateRoot: dir, telegramRoot: dir } });
  assert.equal(state.registerDecisionPresentation(saved).created, true);
  state.recordDecisionPresentationOutcome(saved.presentationId, 'sent', 'message-1');
  function submit(id = ID, selected = 0) {
    return gateway.boundInteraction({ type: 3, id, applicationId: 'application', guildId: 'guild', channelId: 'channel',
      token: 'simulated', user: { id: 'operator' }, message: { id: 'message-1' }, componentType: 2,
      customId: encodeDecisionCustomId(saved.presentationId, selected), createdTimestamp: START });
  }
  return { state, dir, gateway, calls, submit, saved, click: () => state.getDecisionClick(ID),
    failure: () => JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?').get('deleted-decision-answer-failure:' + ID)?.value ?? 'null') };
}

function simulatedStore(t, waitFor = () => AVAILABLE) {
  let winner;
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    const pause = waitFor('route');
    if (pause !== AVAILABLE) await pause;
    return { replay: { executable, stateRoot, telegramRoot: environment.TELEGRAM_ROOT, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (_route, op, input) => {
    const pause = waitFor(op);
    if (pause !== AVAILABLE) await pause;
    if (op === OPS.SETTLE) {
      winner ??= input.selected;
      return { status: 'complete', payload: { ok: true } };
    }
    return { status: 'complete', payload: { ok: true, operation: OPS.READ, qid: input.qid,
      question_generation: input.generation, evidence_name: 'winner.json', source: 'current',
      answer: { qid: input.qid, question_generation: input.generation, target: 'target-1', answer: winner } } };
  });
}

test('a real store child outlives SIGTERM, but the click retries and imports only the saved winner', async t => {
  const executable = join(__dirname, 'helpers', 'decision-deadline-store.mjs');
  const { state, dir, calls, submit, click, failure } = setup(t, {
    route: stateRoot => ({ executable, stateRoot, telegramRoot: stateRoot }),
    cleanup: async stateRoot => {
      for (const name of ['release-first-779', 'release-retry-779']) writeFileSync(join(stateRoot, name), '');
      if (existsSync(join(stateRoot, 'first-779')) && !existsSync(join(stateRoot, 'returned-779'))) {
        await until(() => existsSync(join(stateRoot, 'returned-779')), 'stand-in first call exited');
      }
    }
  });
  const marker = name => existsSync(join(dir, name));
  writeFileSync(join(dir, 'fixture-779'), '');
  const imports = t.mock.method(state, 'importDecisionWinner');
  submit();
  await until(() => marker('first-779'), 'settlement started in the real child');
  t.mock.timers.tick(29_999);
  await turn();
  assert.equal(failure(), null);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(failure()?.failedTries, 1);
  assert.match(state.statusHistory().failedDeletedDecisionAnswers[0].lastError, /within 30 seconds/);
  await until(() => marker('sigterm-779'), 'SIGTERM reached the child');
  assert.equal(marker('returned-779'), false, 'the child is still waiting after the attempt failed');
  assert.equal(marker('answer-779.json'), false);

  t.mock.timers.tick(999);
  await turn();
  assert.equal(marker('retry-779'), false);
  t.mock.timers.tick(1);
  await until(() => marker('retry-779'), 'the retry clock started a second settlement');
  assert.equal(click().canonical, null);
  writeFileSync(join(dir, 'release-first-779'), '');
  await until(() => marker('returned-779'), 'the first child completed during the retry');
  assert.equal(imports.mock.callCount(), 0, 'the abandoned attempt cannot import');
  const saved = readFileSync(join(dir, 'answer-779.json'), 'utf8');
  assert.equal(JSON.parse(saved).answer, 'approve');
  assert.equal(JSON.parse(saved).writer, 'retry');
  writeFileSync(join(dir, 'release-retry-779'), '');
  await until(() => click().nativeReturn?.outcome === 'submitted', 'the retried answer reached hand-off');
  assert.equal(click().canonical.answer, 'approve');
  assert.equal(imports.mock.callCount(), 1);
  assert.equal(readFileSync(join(dir, 'answer-779.json'), 'utf8'), saved);
  assert.equal(failure(), null);
  t.mock.timers.tick(60_000);
  await turn();
  assert.deepEqual(calls.dispatched, [ID]);
  assert.deepEqual(calls.notices, []);
});

test('route, settle and read share one clock and a separate click can proceed', async t => {
  const holds = new Map(['route', OPS.SETTLE, OPS.READ].map(step => [step, Promise.withResolvers()]));
  const entered = [];
  simulatedStore(t, step => {
    entered.push(step);
    return holds.get(step)?.promise ?? AVAILABLE;
  });
  const abandonedRead = holds.get(OPS.READ);
  const { submit, state } = setup(t, {
    timeout: 30,
    cleanup: () => { for (const hold of holds.values()) hold.resolve(); abandonedRead.resolve(); }
  });
  submit();
  await turn();
  t.mock.timers.tick(10);
  holds.get('route').resolve();
  await turn();
  t.mock.timers.tick(10);
  holds.get(OPS.SETTLE).resolve();
  await turn();
  assert.deepEqual(entered, ['route', OPS.SETTLE, OPS.READ]);
  holds.delete('route');
  holds.delete(OPS.SETTLE);
  holds.delete(OPS.READ);
  submit(OTHER, 1);
  await turn();
  assert.equal(entered.length, 3);
  t.mock.timers.tick(10);
  await turn();
  const retried = state.getDecisionClick(OTHER).canonical?.answer;
  abandonedRead.resolve();
  await turn();
  assert.equal(retried, 'approve');
  assert.equal(state.getDecisionClick(ID).canonical, null, 'the abandoned read cannot import');
});

for (const step of ['channel fetch', 'message fetch', 'sent edit']) {
  test(`a stalled ${step} expires independently of recording and keeps an unknown edit outcome`, async t => {
    const hold = Promise.withResolvers();
    const route = Promise.withResolvers();
    simulatedStore(t, step => step === 'route' ? route.promise : AVAILABLE);
    const { submit, click, failure, calls } = setup(t, {
      timeout: 30,
      lookup: step === 'channel fetch' ? async channel => { await hold.promise; return channel; } : undefined,
      fetchMessage: step === 'message fetch' ? async question => { await hold.promise; return question; } : undefined,
      edit: step === 'sent edit' ? () => hold.promise : undefined,
      cleanup: () => { route.resolve(); hold.resolve(); }
    });
    submit();
    await turn();
    t.mock.timers.tick(20);
    route.resolve();
    await turn();
    assert.equal(click().canonical?.answer, 'approve');
    t.mock.timers.tick(29);
    await turn();
    assert.equal(click().projectionOutcome, null);
    t.mock.timers.tick(1);
    await turn();
    assert.equal(click().projectionOutcome, 'unknown');
    assert.match(click().projectionReason, /may still appear/);
    assert.deepEqual(calls.dispatched, [ID]);
    assert.equal(failure(), null);
    hold.resolve();
    await turn();
    assert.equal(click().projectionOutcome, 'unknown');
    assert.equal(calls.message, step === 'channel fetch' ? 0 : 1);
    assert.deepEqual(calls.edits, step === 'sent edit' ? ['approve'] : []);
  });
}

test('hand-off can exceed 30 seconds without an abort or failed recording try', async t => {
  const hold = Promise.withResolvers();
  simulatedStore(t);
  const { submit, calls, click, failure, gateway } = setup(t, {
    dispatch: () => hold.promise, cleanup: () => hold.resolve({ status: 'submitted' })
  });
  const native = t.mock.method(gateway.consumer, 'processAccepted');
  submit();
  await turn();
  assert.deepEqual(calls.dispatched, [ID]);
  t.mock.timers.tick(30_001);
  await turn();
  assert.equal(failure(), null);
  assert.equal(click().canonical?.answer, 'approve');
  assert.equal(click().nativeReturn.outcome, null);
  assert.equal(native.mock.calls[0].arguments[1].aborted, false);
  assert.equal(gateway.deletedAnswerAttempts.inFlight(ID), true);
  hold.resolve({ status: 'submitted' });
  await turn();
  assert.equal(click().nativeReturn?.outcome, 'submitted');
});
