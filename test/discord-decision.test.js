'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { presentDecision } = require('../src/decision-present');
const { DiscordGateway } = require('../src/discord');
const { HANDOFF_INITIAL_DELAY_MS } = require('../src/discord/recovery-handoff');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { READINESS, SurfaceState } = require('../src/state');

const NATIVE_ID = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OPERATOR_ID = '123456789012345678';

const questionFixture = path.join(__dirname, 'helpers/decision-question-fixture.mjs');

async function fixture(t, { callback = null, isolateModule = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-decision-gateway-'));
  const db = path.join(dir, 'surface.sqlite');
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const state = new SurfaceState(db);
  state.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile });
  const binding = state.bindOrdinary({
    channelId: 'channel', guildId: 'guild', provider: 'codex', nativeId: NATIVE_ID, workspace: dir
  }, { sessionId: NATIVE_ID, threadId: NATIVE_ID }, '100');
  state.recordOrdinaryPreflight(binding, {
    file: path.join(dir, 'fixture.jsonl'), sessionId: NATIVE_ID, threadId: NATIVE_ID, workspace: dir
  });
  state.setBindingReadiness('channel', READINESS.READY);

  const request = {
    namespace: 'discord-gateway',
    requestId: `gateway-${path.basename(dir)}`,
    target: 'run:discord-gateway',
    head: '-',
    question: 'Choose the canonical answer',
    menu: [{ key: 'approve', consequence: 'apply the saved choice' }, 'hold'],
    channelId: 'channel',
    provider: 'codex',
    nativeId: NATIVE_ID,
    generation: 1
  };
  const canonical = {
    executable: isolateModule ? path.join(dir, 'question-fixture.mjs') : questionFixture,
    stateRoot: path.join(dir, 'canonical-state'),
    environment: {
      TELEGRAM_ROOT: path.join(dir, 'canonical-telegram'),
      TG_CANONICAL_STATE_ROOT: undefined
    }
  };
  if (isolateModule) fs.copyFileSync(questionFixture, canonical.executable);
  const posts = [];
  const presentation = await presentDecision({
    state,
    request,
    token: 'fixture-token',
    canonical,
    authorizeOrdinary: async () => {},
    fetchImpl: async (_url, options) => {
      posts.push(JSON.parse(options.body));
      return { ok: true, status: 200, async json() { return { id: 'question-message' }; } };
    }
  });

  const edits = [];
  const callbacks = [];
  const dispatches = [];
  const question = {
    id: presentation.messageId,
    content: posts[0].content,
    components: posts[0].components,
    embeds: [],
    async edit(payload) { edits.push(payload); Object.assign(this, payload); return this; }
  };
  const channel = {
    id: 'channel',
    messages: { async fetch(messageId) { assert.equal(messageId, presentation.messageId); return question; } },
    async send(payload) { return { id: `reply-${payload.nonce || edits.length}` }; }
  };
  const listeners = new Map();
  const client = {
    application: { id: 'application', commands: null },
    channels: { async fetch(channelId) { assert.equal(channelId, 'channel'); return channel; } },
    on(name, listener) { listeners.set(name, listener); },
    off(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); },
    async login() {},
    async destroy() {}
  };
  const gateway = new DiscordGateway({
    state,
    client,
    providers: {
      codex: {
        async dispatch(message) { dispatches.push(message); return { status: 'submitted' }; }
      }
    },
    interactionFetch: async (url, options) => {
      callbacks.push({ url, body: JSON.parse(options.body) });
      if (callback) return callback(url, options);
      return { ok: true, status: 204, body: { async cancel() {} } };
    }
  });
  t.after(async () => {
    await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, state, request, presentation, posts, question, edits, callbacks, dispatches, gateway, listeners };
}

function component(presentation, id, selectedIndex, overrides = {}) {
  return {
    type: 3,
    id,
    applicationId: 'application',
    guildId: 'guild',
    channelId: 'channel',
    token: `token-${id}`,
    user: { id: OPERATOR_ID },
    message: { id: presentation.messageId },
    componentType: 2,
    customId: encodeDecisionCustomId(presentation.qid, selectedIndex),
    ...overrides
  };
}

function decisionMessages(state) {
  return state.listMessages().filter(message => message.decisionResult);
}

async function waitForCondition(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('Gateway preserves the full prompt while settling competing clicks once', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.question.content = f.question.content.padEnd(2000, '?');
  const originalPrompt = f.question.content;
  assert.equal(originalPrompt.length, 2000);
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  const first = await f.gateway.handleInteraction(component(f.presentation, 'component-approve', 0), new AbortController().signal);
  const second = await f.gateway.handleInteraction(component(f.presentation, 'component-hold', 1), new AbortController().signal);

  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.equal(f.callbacks.length, 2);
  assert.deepEqual(f.callbacks.map(item => item.body), [{ type: 6 }, { type: 6 }]);
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.edits.length, 2);
  assert.equal(f.question.content, originalPrompt);
  assert.deepEqual(f.question.embeds, [{ description: 'approve' }]);
  assert.deepEqual(f.question.components, []);
  assert.deepEqual(f.edits.map(item => item.embeds), [[{ description: 'approve' }], [{ description: 'approve' }]]);
  assert.equal(decisionMessages(f.state).length, 1);
  const row = decisionMessages(f.state)[0];
  assert.equal(row.decisionResult.answer, 'approve');
  assert.equal(row.decisionResult.selectedKey, 'approve');
  assert.equal(row.decisionResult.questionMessageId, f.presentation.messageId);
  assert.equal(f.state.interactionResponseTarget(row.id), f.presentation.messageId);
  const losing = f.state.getDecisionClick('component-hold');
  assert.equal(losing.selectedKey, 'hold');
  assert.equal(losing.canonical.answer, 'approve');
  assert.equal(losing.canonical.source, 'current');
});

test('bound component ingress keeps callback custody before readiness and gates continuation', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.gateway.ready = true;
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.createInteractionRecoveryBarrier();
  const listener = f.listeners.get('interactionCreate');
  assert.equal(typeof listener, 'function');
  listener(component(f.presentation, 'barrier-component', 0));

  await waitForCondition(() => f.callbacks.length === 1, 'bound component callback was not attempted');
  assert.deepEqual(f.callbacks.map(item => item.body), [{ type: 6 }]);
  assert.equal(f.edits.length, 0);
  assert.equal(f.dispatches.length, 0);
  assert.equal(decisionMessages(f.state).length, 0);
  assert.equal(f.state.getDecisionClick('barrier-component').callbackOutcome, 'sent');
  assert.equal(f.state.getDecisionClick('barrier-component').canonical, null);

  f.gateway.resolveInteractionRecovery(true);
  await waitForCondition(() => f.edits.length === 1 && f.dispatches.length === 1,
    'decision continuation did not resume after readiness barrier');
  assert.deepEqual(f.edits.map(item => item.embeds), [[{ description: 'approve' }]]);
  assert.equal(decisionMessages(f.state).length, 1);

  const aborted = await fixture(t);
  aborted.gateway.ready = true;
  aborted.gateway.started = true;
  aborted.gateway.transportReady = true;
  aborted.gateway.createInteractionRecoveryBarrier();
  const abortedListener = aborted.listeners.get('interactionCreate');
  assert.equal(typeof abortedListener, 'function');
  abortedListener(component(aborted.presentation, 'aborted-barrier-component', 0));
  await waitForCondition(() => aborted.callbacks.length === 1, 'aborted barrier callback was not attempted');
  await aborted.gateway.stop();
  assert.equal(aborted.edits.length, 0);
  assert.equal(aborted.dispatches.length, 0);
  assert.equal(decisionMessages(aborted.state).length, 0);
  const pending = aborted.state.getDecisionClick('aborted-barrier-component');
  assert.equal(pending.callbackOutcome, 'sent');
  assert.ok(aborted.state.listDecisionPendingWork().some(click => click.interactionId === 'aborted-barrier-component'));
});

test('decision native return is held before startup and proceeds once after a healthy start', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const listener = f.listeners.get('interactionCreate');
  assert.equal(typeof listener, 'function');
  assert.equal(f.gateway.started, false);

  listener(component(f.presentation, 'held-before-start', 0));
  await waitForCondition(() => f.callbacks.length === 1, 'held decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);

  const held = f.state.getDecisionClick('held-before-start');
  assert.equal(held.callbackOutcome, 'sent');
  assert.equal(held.nativeReturn, null);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.edits.length, 0);
  assert.equal(decisionMessages(f.state).length, 0);

  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  listener(component(f.presentation, 'native-after-start', 0));
  await waitForCondition(() => f.callbacks.length === 2, 'started decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);

  assert.equal(f.dispatches.length, 1);
  assert.equal(f.edits.length, 1);
  assert.deepEqual(f.edits.map(item => item.embeds), [[{ description: 'approve' }]]);
  assert.equal(decisionMessages(f.state).length, 1);
  assert.equal(f.state.getDecisionClick('native-after-start').nativeReturn.outcome, 'submitted');
  assert.equal(f.state.getDecisionClick('held-before-start').nativeReturn, null);
});

test('original held click resumes through startDecisionRecovery without a second click', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const listener = f.listeners.get('interactionCreate');
  assert.equal(typeof listener, 'function');

  listener(component(f.presentation, 'held-original', 0));
  await waitForCondition(() => f.callbacks.length === 1, 'held original decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);

  assert.equal(f.state.getDecisionClick('held-original').nativeReturn, null);
  assert.equal(f.dispatches.length, 0);

  f.gateway.ready = true;
  f.gateway.started = true;
  f.gateway.transportReady = true;
  await f.gateway.startDecisionRecovery(new AbortController().signal);

  const recovered = f.state.getDecisionClick('held-original');
  assert.equal(recovered.nativeReturn.outcome, 'submitted');
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.edits.length, 1);
  assert.equal(decisionMessages(f.state).length, 1);

  await f.gateway.startDecisionRecovery(new AbortController().signal);
  assert.equal(f.state.getDecisionClick('held-original').nativeReturn.outcome, 'submitted');
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.edits.length, 1);
  assert.equal(decisionMessages(f.state).length, 1);
});

test('Gateway starts with the saved question module missing and keeps a click for recovery', { timeout: 15000 }, async t => {
  const f = await fixture(t, { isolateModule: true });
  const executable = f.presentation.canonicalRoute.executable;
  const parked = executable + '.parked';
  fs.renameSync(executable, parked);
  t.mock.method(f.gateway, 'recoverTransport', async () => {
    f.gateway.ready = true;
    return { ready: true, state: READINESS.READY };
  });
  await f.gateway.start(f.state.requireConfig().secretFile);
  assert.equal(f.gateway.started, true);

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const id = 'missing-module-click';
  const result = await f.gateway.handleInteraction(component(f.presentation, id, 1), new AbortController().signal);
  assert.equal(result.accepted, false);
  const [failure] = f.state.statusHistory().failedDeletedDecisionAnswers;
  assert.equal(failure.interactionId, id);
  assert.ok(failure.lastError.includes(executable) && failure.lastError.includes('--canonical-cli'));
  assert.equal(f.state.getDecisionClick(id).callbackOutcome, 'sent');
  assert.equal(f.state.getDecisionClick(id).canonical, null);
  assert.deepEqual(f.state.listDecisionPendingWork().map(click => click.interactionId), [id]);
  await f.gateway.startDecisionRecovery(new AbortController().signal);
  assert.deepEqual(f.state.listDecisionPendingWork().map(click => click.interactionId), [id]);
  assert.deepEqual([f.dispatches.length, f.edits.length, f.callbacks.length], [0, 0, 1]);

  fs.renameSync(parked, executable);
  await runAnswerRetry(t, f.gateway);
  assert.equal(f.state.getDecisionClick(id).canonical.answer, 'hold');
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
  assert.deepEqual([f.dispatches.length, f.edits.length, f.callbacks.length], [1, 1, 1]);
});

test('Gateway logs that a click is kept and retried when the question module changes', { timeout: 15000 }, async t => {
  const f = await fixture(t, { isolateModule: true });
  const { executable, telegramRoot } = f.presentation.canonicalRoute;
  const owner = require('../dist/decision-canonical/process');
  const execute = owner.executeFile;
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  startGateway(f.gateway);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const replacing = t.mock.method(owner, 'executeFile', (file, args, ...options) => {
    if (args.includes('run-canonical-operation')) fs.appendFileSync(executable, '\n');
    return execute(file, args, ...options);
  });

  const id = 'changed-module-click';
  const refusal = `Question module at ${JSON.stringify(executable)} changed while processing the click. The click is kept and will be retried automatically.`;
  f.listeners.get('interactionCreate')(component(f.presentation, id, 0));
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.startDecisionRecovery(new AbortController().signal, new Set(['channel']));
  assert.deepEqual(lines.filter(line => line.includes('answer not recorded:')), [
    `Decision click ${id} in channel channel: answer not recorded: ${refusal}`
  ]);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  assert.deepEqual(f.state.listDecisionPendingWork().map(click => click.interactionId), [id]);
  assert.equal(f.state.getDecisionClick(id).canonical, null);
  assert.equal(fs.existsSync(path.join(telegramRoot, 'answers')), false);
  assert.deepEqual([f.dispatches.length, f.edits.length, f.callbacks.length], [0, 0, 1]);

  replacing.mock.restore();
  await runAnswerRetry(t, f.gateway);
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
  assert.deepEqual([f.dispatches.length, f.edits.length, f.callbacks.length], [1, 1, 1]);
});

// Fires the hand-off's first retry on the mock clock, then gives the rerun real timers for its own work.
async function runHandoff(t, gateway) {
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  t.mock.timers.reset();
  await gateway.recoveryHandoff.idle();
  await gateway.decisionRecoveryPromise;
}

async function runAnswerRetry(t, gateway, delay = HANDOFF_INITIAL_DELAY_MS) {
  t.mock.timers.tick(delay);
  await new Promise(resolve => setImmediate(resolve));
  await gateway.decisionRecoveryPromise;
  await Promise.all([...gateway.inFlight]);
}

function failOnce(owner, method) {
  const original = owner[method];
  let failed = false;
  owner[method] = function (...args) {
    if (failed) return original.apply(this, args);
    failed = true;
    throw new Error('database is locked');
  };
}

test('a click whose handling fails after admission is resumed by the hand-off without a second click', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  failOnce(f.state, 'recordDecisionCallbackOutcome');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.listeners.get('interactionCreate')(component(f.presentation, 'failed-click', 0));
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.ok(lines.includes('interaction handling failed: database is locked'), lines.join('\n'));
  assert.equal(f.dispatches.length, 0);
  await runHandoff(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('failed-click').nativeReturn.outcome, 'submitted');
  assert.equal(f.callbacks.length, 1);
  assert.equal(decisionMessages(f.state).length, 1);
});

test('a decision recovery that fails is run again by the hand-off and resumes the held click', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.listeners.get('interactionCreate')(component(f.presentation, 'held-click', 0));
  await waitForCondition(() => f.callbacks.length === 1, 'held decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  failOnce(f.state, 'listDecisionRecoveryClicks');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.reconcilePending();
  await f.gateway.decisionRecoveryPromise;
  assert.ok(lines.includes('recovery hand-off for decision recovery all channels failed: database is locked'), lines.join('\n'));
  assert.equal(f.dispatches.length, 0);
  await runHandoff(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('held-click').nativeReturn.outcome, 'submitted');
  assert.equal(f.callbacks.length, 1);
});

function startGateway(gateway) {
  gateway.started = true;
  gateway.transportReady = true;
  gateway.ready = true;
}

async function heldClick(t) {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.listeners.get('interactionCreate')(component(f.presentation, 'held-click', 0));
  await waitForCondition(() => f.callbacks.length === 1, 'held decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);
  startGateway(f.gateway);
  return { f, lines };
}

// Ticks the mock clock a second at a time, letting each due rerun go as far as it can.
async function tickSeconds(t, seconds) {
  for (let second = 0; second < seconds; second += 1) {
    t.mock.timers.tick(1000);
    for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
  }
}

const handoffLines = lines => lines.filter(line => line.startsWith('recovery hand-off for decision recovery'));

test('a pass and its decision recovery that fail on one cause count as one failed run', { timeout: 30000 }, async t => {
  const { f, lines } = await heldClick(t);
  const reconcilePending = f.gateway.reconcilePending;
  let reruns = 0;
  f.gateway.reconcilePending = function (before, options) {
    if (options?.readyOnly && !options.messageIds) reruns += 1;
    return reconcilePending.call(this, before, options);
  };
  // One locked database fails the pass and the decision recovery it starts, until the third rerun.
  for (const method of ['recoveryCandidates', 'listDecisionRecoveryClicks']) {
    const original = f.state[method];
    f.state[method] = function (...args) {
      if (reruns < 3) throw new Error('database is locked');
      return original.apply(this, args);
    };
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.reconcilePending().catch(() => {});
  await f.gateway.decisionRecoveryPromise;
  await tickSeconds(t, 6);
  assert.equal(reruns, 2);
  await runHandoff(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  const handoff = handoffLines(lines);
  assert.equal(handoff[0], 'recovery hand-off for decision recovery all channels failed: database is locked');
  assert.match(handoff.at(-1), /^recovery hand-off for decision recovery all channels recovered after \d+ seconds?, 3 failed runs$/);
  assert.equal(handoff.length, 2);
});

test('a decision rerun that finds a newer connection tries nothing and writes a closing line, not a recovered one', { timeout: 30000 }, async t => {
  const { f, lines } = await heldClick(t);
  failOnce(f.state, 'listDecisionRecoveryClicks');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.reconcilePending();
  await f.gateway.decisionRecoveryPromise;
  // The rerun waits for a recovery pass, and the connection changes before that pass ends.
  let release;
  f.gateway.recoveryPromise = new Promise(resolve => { release = resolve; });
  await tickSeconds(t, 1);
  f.gateway.connectionEpoch += 1;
  f.gateway.recoveryPromise = null;
  release();
  await f.gateway.recoveryHandoff.idle();

  assert.equal(f.dispatches.length, 0);
  assert.equal(f.state.listDecisionPendingWork().length, 1);
  const [failed, closing, ...rest] = handoffLines(lines);
  assert.deepEqual({ failed, rest }, { failed: 'recovery hand-off for decision recovery all channels failed: database is locked', rest: [] });
  assert.match(closing, /^recovery hand-off for decision recovery all channels ended without recovering after \d+ seconds?, 1 failed run: another recovery owns the work$/);
  // The newer connection's recovery owns the click, so a later failure there is a new first line.
  failOnce(f.state, 'listDecisionRecoveryClicks');
  await f.gateway.reconcilePending();
  await f.gateway.decisionRecoveryPromise;
  assert.equal(handoffLines(lines).at(-1), 'recovery hand-off for decision recovery all channels failed: database is locked', lines.join('\n'));
  assert.equal(handoffLines(lines).length, 3, lines.join('\n'));
  f.gateway.recoveryHandoff.clear();
});

test('a click whose settle fails is retried and applied once', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  startGateway(f.gateway);
  failOnce(f.state, 'importDecisionWinner');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  f.listeners.get('interactionCreate')(component(f.presentation, 'settle-failed', 0));
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.equal(f.dispatches.length, 0);
  await runAnswerRetry(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('settle-failed').nativeReturn.outcome, 'submitted');
  assert.equal(f.callbacks.length, 1);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

for (const operation of ['SETTLE', 'READ']) {
  test(`a click whose canonical ${operation.toLowerCase()} run fails is retried and applied once`, { timeout: 30000 }, async t => {
    const canonical = require('../src/decision-canonical');
    const run = canonical.runCanonicalOperation;
    let runs = 0;
    // The Gateway's decision consumer takes the runner when it is built, so this goes in before the fixture.
    t.mock.method(canonical, 'runCanonicalOperation', (route, name, ...rest) => {
      if (name !== canonical.CANONICAL_OPERATIONS[operation] || runs++ > 0) return run(route, name, ...rest);
      return Promise.resolve({ operation: name, status: canonical.CANONICAL_RUN_STATUSES.UNKNOWN, payload: null, error: new Error('canonical run timed out') });
    });
    const f = await fixture(t);
    const lines = [];
    f.gateway.logger = line => lines.push(line);
    startGateway(f.gateway);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    f.listeners.get('interactionCreate')(component(f.presentation, 'canonical-run-failed', 0));
    await Promise.allSettled([...f.gateway.inFlight]);
    assert.equal(f.dispatches.length, 0);
    await runAnswerRetry(t, f.gateway);

    assert.equal(runs, 2);
    assert.equal(f.dispatches.length, 1, lines.join('\n'));
    assert.equal(f.state.getDecisionClick('canonical-run-failed').nativeReturn.outcome, 'submitted');
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  });
}

test('a held click whose settle fails during decision recovery is retried', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.listeners.get('interactionCreate')(component(f.presentation, 'held-settle', 0));
  await waitForCondition(() => f.callbacks.length === 1, 'held decision callback was not attempted');
  await Promise.all([...f.gateway.inFlight]);
  startGateway(f.gateway);
  failOnce(f.state, 'importDecisionWinner');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  await f.gateway.reconcilePending();
  await f.gateway.decisionRecoveryPromise;
  assert.equal(f.dispatches.length, 0);
  await runAnswerRetry(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('held-settle').nativeReturn.outcome, 'submitted');
});

test('a click on a channel that a running decision recovery does not cover is resumed after it', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  const admitted = f.state.admitDecisionClickAndBeginCallback({
    interactionId: 'uncovered-click',
    presentationId: f.presentation.presentationId,
    selectedKey: 'approve',
    actorId: OPERATOR_ID,
    guildId: 'guild',
    channelId: 'channel',
    messageId: f.presentation.messageId,
    binding: f.state.getBinding('channel')
  });
  assert.equal(admitted.accepted, true);
  startGateway(f.gateway);
  // The recovery for another channel is held open until the reconciliation for this one has asked for its own.
  const recover = f.gateway.decisionConsumer.recover;
  let releaseOther;
  f.gateway.decisionConsumer.recover = (signal, channelIds) => channelIds?.has('other-channel')
    ? new Promise(resolve => { releaseOther = () => resolve([]); })
    : recover(signal, channelIds);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const other = f.gateway.startDecisionRecovery(new AbortController().signal, new Set(['other-channel']));
  await f.gateway.reconcilePending(undefined, { channelIds: ['channel'] });
  releaseOther();
  await other;
  assert.equal(f.dispatches.length, 0);
  await runHandoff(t, f.gateway);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('uncovered-click').nativeReturn.outcome, 'submitted');
});

const flushTimes = async times => { for (let round = 0; round < times; round += 1) await new Promise(resolve => setImmediate(resolve)); };

// The first decision recovery lists the pending clicks at once, as a real one does, then stays running until released.
function holdFirstDecisionRecovery(gateway) {
  const recover = gateway.decisionConsumer.recover;
  const held = { release: null };
  gateway.decisionConsumer.recover = (signal, channelIds) => {
    if (held.release) return recover(signal, channelIds);
    const listed = recover(signal, channelIds);
    return new Promise(resolve => { held.release = () => resolve(listed); });
  };
  return held;
}

test('a click whose settle fails while a decision recovery covering its channel runs is resumed after it and applied once', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  startGateway(f.gateway);
  const held = holdFirstDecisionRecovery(f.gateway);
  const running = f.gateway.startDecisionRecovery(new AbortController().signal);
  await flushTimes(5);
  failOnce(f.state, 'importDecisionWinner');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  f.listeners.get('interactionCreate')(component(f.presentation, 'covered-click', 0));
  await Promise.allSettled([...f.gateway.inFlight].filter(work => work !== running));
  // The due answer retry waits for the running recovery to release the journal pass.
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.equal(f.dispatches.length, 0);
  held.release();
  await running;
  await runAnswerRetry(t, f.gateway, 0);

  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(f.state.getDecisionClick('covered-click').nativeReturn.outcome, 'submitted');
  assert.equal(f.callbacks.length, 1);
  assert.equal(decisionMessages(f.state).length, 1);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

// Every canonical settle fails as a missing command does. The route is resolved once for real and then reused, so
// each attempt runs no child process and the mock clock can stand for half an hour.
function failEverySettle(t) {
  const canonical = require('../src/decision-canonical');
  const resolve = canonical.resolveCanonicalRoute;
  const routes = new Map();
  t.mock.method(canonical, 'resolveCanonicalRoute', options => {
    const key = `${options.executable}\0${options.stateRoot}`;
    if (!routes.has(key)) routes.set(key, resolve(options));
    return routes.get(key);
  });
  const run = canonical.runCanonicalOperation;
  const settles = [];
  t.mock.method(canonical, 'runCanonicalOperation', (route, name, ...rest) => {
    if (name !== canonical.CANONICAL_OPERATIONS.SETTLE) return run(route, name, ...rest);
    settles.push(Date.now());
    return Promise.resolve({ operation: name, status: canonical.CANONICAL_RUN_STATUSES.UNKNOWN, payload: null, error: new Error('canonical command not found') });
  });
  return {
    settles,
    async warm(f) {
      const saved = f.state.getDecisionPresentation(f.presentation.presentationId).canonicalRoute;
      await canonical.resolveCanonicalRoute({ executable: saved.executable, stateRoot: saved.stateRoot,
        environment: { TELEGRAM_ROOT: saved.telegramRoot, TG_CANONICAL_STATE_ROOT: undefined } });
    }
  };
}

test('a click whose settle keeps failing uses capped backoff and is logged once', { timeout: 60000 }, async t => {
  const settle = failEverySettle(t);
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  startGateway(f.gateway);
  await settle.warm(f);
  const held = holdFirstDecisionRecovery(f.gateway);
  const running = f.gateway.startDecisionRecovery(new AbortController().signal);
  await flushTimes(5);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  f.listeners.get('interactionCreate')(component(f.presentation, 'failing-click', 0));
  await flushTimes(100);
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  await flushTimes(100);
  held.release();
  await running;
  for (let second = 1; second < 30 * 60; second += 1) {
    t.mock.timers.tick(1000);
    await flushTimes(20);
  }
  t.mock.timers.reset();

  const gaps = settle.settles.slice(1).map((at, index) => at - settle.settles[index]);
  assert.deepEqual(gaps.slice(0, 7), [2000, 1000, 2000, 4000, 8000, 16000, 32000]);
  assert.deepEqual(new Set(gaps.slice(7)), new Set([60000]));
  assert.equal(settle.settles.length, 36);
  assert.equal(f.state.listDecisionPendingWork().length, 1);
  const clickLines = lines.filter(line => line.includes('answer not recorded:'));
  assert.deepEqual(clickLines, [
    'Decision click failing-click in channel channel: answer not recorded: canonical command not found'
  ]);
});

test('a failed click on an already recorded question leaves no owed answer', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  startGateway(f.gateway);
  await f.gateway.handleInteraction(component(f.presentation, 'answering-click', 1), new AbortController().signal);
  assert.equal(f.dispatches.length, 1);
  failOnce(f.state, 'importDecisionWinner');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  f.listeners.get('interactionCreate')(component(f.presentation, 'late-click', 0));
  await Promise.allSettled([...f.gateway.inFlight]);
  await runAnswerRetry(t, f.gateway);

  assert.equal(f.state.getDecisionClick('late-click').canonical, null);
  assert.equal(f.state.statusHistory().failedDeletedDecisionAnswers, undefined);
  await f.gateway.startDecisionRecovery();
  assert.equal(f.dispatches.length, 1, lines.join('\n'));
  assert.equal(decisionMessages(f.state).length, 1);
  const answers = ['answering-click', 'late-click'].map(id => f.state.getDecisionClick(id).canonical?.answer);
  assert.deepEqual(answers, ['hold', 'hold']);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

test('a failed answer edit keeps its reason and recovery does not edit again', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  let edits = 0;
  f.question.edit = async () => {
    edits += 1;
    throw Object.assign(new Error('edit rejected'), { status: 403 });
  };
  const event = component(f.presentation, 'projection-failed', 0);
  await f.gateway.handleInteraction(event, new AbortController().signal);
  await f.gateway.handleInteraction(event, new AbortController().signal);
  const reopened = new SurfaceState(f.db);
  try {
    const click = reopened.getDecisionClick(event.id);
    assert.equal(click.projectionReason, 'Discord HTTP 403');
    assert.equal(click.canonical.answer, 'approve');
    assert.equal(edits, 1);
    assert.equal(f.dispatches.length, 1);
  } finally { reopened.close(); }
});

test('losing projection refuses binding and config drift during question fetch', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  await f.gateway.handleInteraction(component(f.presentation, 'projection-owner', 0), new AbortController().signal);
  const admitted = f.state.admitDecisionClickAndBeginCallback({
    interactionId: 'projection-loser',
    presentationId: f.presentation.presentationId,
    selectedKey: 'hold',
    actorId: OPERATOR_ID,
    guildId: 'guild',
    channelId: 'channel',
    messageId: f.presentation.messageId,
    binding: f.state.getBinding('channel')
  });
  assert.equal(admitted.accepted, true);
  const canonical = f.state.getDecisionClick('projection-owner').canonical;
  assert.ok(canonical);
  assert.equal(f.state.importDecisionWinner('projection-loser', canonical).accepted, true);
  const click = f.state.getDecisionClick('projection-loser');
  assert.equal(f.state.getMessage('projection-loser'), null);

  const channel = await f.gateway.client.channels.fetch('channel');
  const fetchQuestion = channel.messages.fetch.bind(channel.messages);
  f.gateway.client.channels.fetch = async channelId => {
    assert.equal(channelId, 'channel');
    return channel;
  };
  let fetchStartedResolve;
  let releaseFetchResolve;
  let fetchStarted = new Promise(resolve => { fetchStartedResolve = resolve; });
  let releaseFetch = new Promise(resolve => { releaseFetchResolve = resolve; });
  channel.messages.fetch = async messageId => {
    const question = await fetchQuestion(messageId);
    fetchStartedResolve();
    await releaseFetch;
    return question;
  };
  const beforeLosingProjection = f.edits.length;
  const staleBindingProjection = f.gateway.projectDecisionMessage({ click, answer: 'approve' }, new AbortController().signal);
  await fetchStarted;
  f.state.db.prepare('UPDATE bindings SET native_id=?, generation=? WHERE channel_id=?')
    .run('6b2d4b45-9d15-4894-8f2a-fc9a7c36b7d1', 2, 'channel');
  releaseFetchResolve();
  await assert.rejects(staleBindingProjection, /authorization/);
  assert.equal(f.edits.length, beforeLosingProjection);

  f.state.db.prepare('UPDATE bindings SET native_id=?, generation=? WHERE channel_id=?')
    .run(NATIVE_ID, 1, 'channel');
  f.state.setConfig({ operatorId: 'replacement-operator', guildId: 'replacement-guild' });
  fetchStarted = new Promise(resolve => { fetchStartedResolve = resolve; });
  releaseFetch = new Promise(resolve => { releaseFetchResolve = resolve; });
  const staleConfigProjection = f.gateway.projectDecisionMessage({ click, answer: 'approve' }, new AbortController().signal);
  await fetchStarted;
  releaseFetchResolve();
  await assert.rejects(staleConfigProjection, /authorization/);
  assert.equal(f.edits.length, beforeLosingProjection);
});

test('Gateway rejects malformed, forged, stale, and unauthorized component custody before callback', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const malformed = await f.gateway.handleInteraction(component(f.presentation, 'bad-code', 0, { customId: 'd:not-valid:99' }), new AbortController().signal);
  const stale = await f.gateway.handleInteraction(component(f.presentation, 'stale-source', 0, { message: { id: 'other-question' } }), new AbortController().signal);
  const unauthorized = await f.gateway.handleInteraction(component(f.presentation, 'wrong-operator', 0, { user: { id: 'other-operator' } }), new AbortController().signal);

  assert.equal(malformed.accepted, false);
  assert.equal(stale.accepted, false);
  assert.equal(unauthorized.accepted, false);
  assert.equal(f.callbacks.length, 0);
  assert.equal(decisionMessages(f.state).length, 0);
  assert.equal(f.state.listDecisionPendingWork().length, 0);
});

test('callback uncertainty does not cancel canonical settlement or native custody', { timeout: 30000 }, async t => {
  const f = await fixture(t, {
    callback: async () => { throw new Error('Discord callback connection lost'); }
  });
  f.gateway.started = true;
  f.gateway.transportReady = true;
  f.gateway.ready = true;
  const result = await f.gateway.handleInteraction(component(f.presentation, 'callback-unknown', 0), new AbortController().signal);
  const click = f.state.getDecisionClick('callback-unknown');

  assert.equal(result.accepted, true);
  assert.equal(result.callback.outcome, 'unknown');
  assert.equal(click.callbackOutcome, 'unknown');
  assert.equal(f.dispatches.length, 1);
  assert.equal(decisionMessages(f.state).length, 1);
});

test('recovery resumes an admitted click without repeating its callback and preserves the question target', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const admitted = f.state.admitDecisionClickAndBeginCallback({
    interactionId: 'recovered-component',
    presentationId: f.presentation.presentationId,
    selectedKey: 'hold',
    actorId: OPERATOR_ID,
    guildId: 'guild',
    channelId: 'channel',
    messageId: f.presentation.messageId,
    binding: f.state.getBinding('channel')
  });
  assert.equal(admitted.accepted, true);
  const recoveredState = new SurfaceState(f.db);
  recoveredState.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile: path.join(f.dir, 'discord.secret') });
  const recoveredGateway = new DiscordGateway({
    state: recoveredState,
    client: f.gateway.client,
    providers: { codex: { async dispatch(message) { f.dispatches.push(message); return { status: 'submitted' }; } } },
    interactionFetch: async () => { throw new Error('recovery must not repeat component callback'); }
  });
  t.after(async () => { await recoveredGateway.stop(); recoveredState.close(); });
  const remaining = await recoveredGateway.startDecisionRecovery(new AbortController().signal);
  const click = recoveredState.getDecisionClick('recovered-component');

  assert.deepEqual(remaining, []);
  assert.equal(click.callbackOutcome, null);
  assert.equal(click.canonical.answer, 'hold');
  assert.equal(recoveredState.interactionResponseTarget('recovered-component'), f.presentation.messageId);
  assert.equal(recoveredState.listMessages().filter(message => message.decisionResult).length, 1);
});

test('restart recovery classifies an interrupted callback without resending it', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const admitted = f.state.admitDecisionClickAndBeginCallback({
    interactionId: 'restart-callback',
    presentationId: f.presentation.presentationId,
    selectedKey: 'hold',
    actorId: OPERATOR_ID,
    guildId: 'guild',
    channelId: 'channel',
    messageId: f.presentation.messageId,
    binding: f.state.getBinding('channel')
  });
  assert.equal(admitted.accepted, true);
  f.state.close();

  const recoveredState = new SurfaceState(f.db);
  recoveredState.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile: path.join(f.dir, 'discord.secret') });
  const restart = recoveredState.recoverAfterRestart();
  assert.equal(restart.interactionCallbacks, 0);
  assert.equal(recoveredState.getDecisionClick('restart-callback').callbackOutcome, 'unknown');
  let recoveryCallbacks = 0;
  const recoveredGateway = new DiscordGateway({
    state: recoveredState,
    client: f.gateway.client,
    providers: { codex: { async dispatch(message) { f.dispatches.push(message); return { status: 'submitted' }; } } },
    interactionFetch: async () => {
      recoveryCallbacks += 1;
      throw new Error('restart recovery must not repeat component callback');
    }
  });
  t.after(async () => { await recoveredGateway.stop(); recoveredState.close(); });
  const remaining = await recoveredGateway.startDecisionRecovery(new AbortController().signal);
  const click = recoveredState.getDecisionClick('restart-callback');

  assert.deepEqual(remaining, []);
  assert.equal(recoveryCallbacks, 0);
  assert.equal(click.callbackOutcome, 'unknown');
  assert.equal(click.canonical.answer, 'hold');
  assert.equal(recoveredState.interactionResponseTarget('restart-callback'), f.presentation.messageId);
  assert.equal(recoveredState.listMessages().filter(message => message.decisionResult).length, 1);
});

test('ordinary recovery is returned while decision recovery remains independently pending', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const admitted = f.state.admitDecisionClickAndBeginCallback({
    interactionId: 'pending-decision',
    presentationId: f.presentation.presentationId,
    selectedKey: 'approve',
    actorId: OPERATOR_ID,
    guildId: 'guild',
    channelId: 'channel',
    messageId: f.presentation.messageId,
    binding: f.state.getBinding('channel')
  });
  assert.equal(admitted.accepted, true);
  f.gateway.decisionConsumer.recover = signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve([]), { once: true });
  });
  const ordinary = f.state.acceptDiscordMessage({
    id: '9000', guildId: 'guild', channelId: 'channel', authorId: OPERATOR_ID,
    isBot: false, attachments: [], content: 'ordinary sibling'
  });
  assert.equal(ordinary.accepted, true);
  const result = await f.gateway.reconcilePending();

  assert.ok(Array.isArray(result));
  assert.equal(f.dispatches.length, 1);
});

test('cancellation leaves accepted pre-row custody and Gateway stop drains it', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  const result = await f.gateway.handleInteraction(component(f.presentation, 'cancelled-component', 0), controller.signal);

  assert.equal(result.accepted, true);
  assert.equal(result.message, null);
  assert.equal(f.state.getMessage('cancelled-component'), null);
  assert.equal(f.state.listDecisionPendingWork().length, 1);
  await f.gateway.stop();
  assert.equal(f.gateway.stopping, false);
});
