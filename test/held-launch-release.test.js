'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn, setTimeout: realDelay } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { createBindingWakeController, GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { CodexProvider, runCodex } = require('../src/native');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { CODEX_ID, SUCCESSOR_ID, fixture, historyPermissions } = require('./surface-fixtures');
const { presentation, click, materializedWinner } = require('./decision-state-fixture');

const GUILD = '100';
const PARENT = '9500';
const OTHER = '9700';
const HELD = '101';
const TEN_MINUTES = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000, 60000, 60000, 60000, 33000];

// Each timer of the other session's resend gets its own tick, the way the gaps double from one second to one minute.
const STAGGERED_TEN_MINUTES = [750, 250, 1750, 250, 3750, 250, 7750, 250, 15750, 250, 31750, 250,
  ...Array(8).fill([59750, 250]).flat(), 57000];

// Message 101 on the parent session meets the chosen launch outcome. Every other message is submitted, except 111 on
// the other session with otherResend: its first try loses the confirmation. With 'failing', every later try exits
// before replying and the session's later messages cannot start either; with 'once', its later tries are submitted.
// With heldFirstUncertain, 101's first try loses the confirmation. Every try of an earlyExit message exits before replying.
async function setup(t, { outcome = 'ENOENT', otherResend = null, mockTimers = true, heldFirstUncertain = false, earlyExit = [] } = {}) {
  if (mockTimers) t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { state, dir, db } = fixture();
  const stores = [state];
  const secretFile = state.getConfig().secretFile;
  state.setConfig({ operatorId: 'operator-1', guildId: GUILD, secretFile });
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const root = path.join(dir, '.codex', 'sessions');
  fs.mkdirSync(root, { recursive: true });
  const runs = [];
  const history = [];
  const posts = [];
  const onOther = new Set();
  const lookupDelays = new Map();
  const lookupFailures = new Map();
  const channels = new Map();
  let heldOutcome = outcome;
  let heldObservation = null;
  for (const id of [PARENT, OTHER]) {
    channels.set(id, {
      id, guildId: GUILD, topic: '', isThread: () => false, type: ChannelType.GuildText,
      permissionsFor: () => historyPermissions(),
      messages: { fetch: async () => ({ react: async () => {}, edit: async () => ({}) }) },
      async send(payload) {
        posts.push([id, payload?.content]);
        return { id: `reply-${id}-${posts.length}` };
      }
    });
    state.bind({ channelId: id, guildId: GUILD, provider: 'codex', nativeId: id === PARENT ? CODEX_ID : SUCCESSOR_ID, workspace: dir },
      { intakeCutoff: '100' });
    state.markIntakeBoundary(id, READINESS.READY);
  }
  const app = path.join(dir, 'app-server-fixture-825');
  const provider = new CodexProvider({ command: app, root, run: (file, submission, options) => {
    const id = submission.text.match(/\[\[discord-surface:(\d+)\]\]/)[1];
    runs.push(id);
    if (earlyExit.includes(id)) return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    if (heldFirstUncertain && id === HELD && runs.filter(run => run === id).length === 1) {
      return { status: 'uncertain', error: new Error('fixture lost the confirmation') };
    }
    if (otherResend && id === '111') {
      if (runs.filter(run => run === id).length === 1) return { status: 'uncertain', error: new Error('fixture lost the confirmation') };
      if (otherResend === 'once') return { status: 'submitted' };
      return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    }
    if (otherResend === 'failing' && onOther.has(id)) return runCodex(file, submission, options);
    if (id !== HELD || heldOutcome === 'healthy') return { status: 'submitted' };
    if (heldOutcome === 'passing') return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    if (heldOutcome === 'uncertain') return { status: 'uncertain', error: new Error('fixture lost the confirmation') };
    // The command does not exist, so the real launch reports ENOENT and starts nothing.
    return runCodex(file, submission, options);
  } });
  const client = {
    application: { id: 'application' }, user: { id: 'fixture-bot' }, on() {}, off() {}, async login() {}, async destroy() {},
    channels: { fetch: async id => {
      const wait = lookupDelays.get(id);
      // A real delay: the mocked clock does not move by itself.
      if (wait) await realDelay(wait);
      const failures = lookupFailures.get(id) ?? 0;
      if (failures) {
        lookupFailures.set(id, failures - 1);
        throw new Error('fixture channel lookup failure');
      }
      return channels.get(id);
    } }
  };
  const gatewayOptions = {
    state, stateDir: dir, logger: () => {}, client,
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } }),
    providers: { codex: {
      dispatch: provider.dispatch.bind(provider),
      dispatchCourier: async () => ({ status: 'submitted' }),
      observe: async message => {
        if (message?.id === HELD && heldObservation) return heldObservation();
        return { text: 'fixture answer' };
      }
    } },
    fetchHistory: async (source, { after, limit }) =>
      history.filter(message => message.channelId === source.id && BigInt(message.id) > BigInt(after ?? 0)).slice(0, limit),
    recoveryOptions: { codexSessionRoot: root }
  };
  let gateway = new DiscordGateway(gatewayOptions);
  const wake = createBindingWakeController({
    getGateway: () => gateway, isReady: () => gateway.ready, isTransportReady: () => gateway.transportReady, logger: () => {}
  });
  t.after(async () => {
    await wake.stop();
    await gateway.stop();
    if (mockTimers) t.mock.timers.reset();
    for (const store of stores) {
      try { store.close(); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function settle() {
    for (let turn = 0; turn < 6; turn++) {
      await nextTurn();
      await gateway.liveCheckpointPromise;
      await gateway.recoveryPromise;
      await gateway.decisionRecoveryPromise;
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
    }
  }
  async function offer(id, channelId = PARENT) {
    const message = { id, channelId, guildId: GUILD, channel: channels.get(channelId), author: { id: 'operator-1', bot: false }, content: `test ${id}` };
    if (channelId === OTHER) onOther.add(id);
    history.push(message);
    gateway.boundMessage(message);
    for (let turn = 0; turn < 200 && !state.hasIntakeEvidence(id); turn++) await nextTurn();
    assert.ok(state.hasIntakeEvidence(id));
    await settle();
  }
  // A recorded answer to a decision, whose hand-off to the session is still owed.
  function saveAnswer(id = HELD, channelId = PARENT) {
    const route = { guildId: GUILD, channelId, binding: state.getBinding(channelId) };
    assert.equal(state.registerDecisionPresentation(presentation(state, route)).created, true);
    state.recordDecisionPresentationOutcome('presentation-1', 'sent', '100');
    assert.equal(state.admitDecisionClick(click(state, { ...route, interactionId: id, messageId: '100', actorId: 'operator-1' })).accepted, true);
    assert.equal(state.importDecisionWinner(id, materializedWinner()).accepted, true);
    assert.equal(state.recordDecisionProjectionOutcome(id, 'sent').accepted, true);
  }
  async function requestWake() {
    wake.request();
    await wake.wait();
    await settle();
  }
  // The operator's recover for an uncertain message, which wakes the Gateway the way the CLI does.
  async function recover(messageId) {
    let result;
    createRecoveryCommands({
      required: (args, key) => args[key], GATEWAY_CAPABILITIES, print: printed => { result = printed; },
      openState: args => {
        const store = new SurfaceState(args.db);
        stores.push(store);
        return { paths: { stateDir: dir }, state: store };
      },
      requestGatewayRecovery() { wake.request(); return { requested: true }; }
    }).recover({ 'state-dir': dir, db, 'message-id': messageId, resolution: 'not_submitted' });
    assert.equal(result.state, MESSAGE_STATES.ACCEPTED);
    await wake.wait();
    await settle();
  }
  async function reconnect() {
    gateway.boundReconnecting(0);
    gateway.boundResume();
    await gateway.reconnectPromise;
    await settle();
  }
  // A new Gateway on the same store, then the pass src/cli/runtime-lifecycle.js runs once it has started.
  async function restart() {
    await gateway.stop();
    gateway = new DiscordGateway(gatewayOptions);
    await gateway.start(secretFile);
    await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true, launchRelease: true });
    await settle();
  }
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await settle();
  }
  async function tenMinutes(midway) {
    const counts = [];
    for (const [step, gap] of TEN_MINUTES.entries()) {
      await tick(gap);
      if (step === 8) await midway?.();
      counts.push(runsOf(HELD));
    }
    return counts;
  }
  const runsOf = id => runs.filter(run => run === id).length;
  const failedAttempts = id => state.listReceiptsOfKind('dispatch-not-submitted', undefined, id).length;
  const slowLookup = (channelId, ms) => lookupDelays.set(channelId, ms);
  return { get gateway() { return gateway; }, state, db, settle, offer, saveAnswer, requestWake, recover, reconnect, restart, tick,
    tenMinutes, runsOf, failedAttempts, slowLookup, start: () => gateway.start(secretFile),
    posts, setHeldOutcome: value => { heldOutcome = value; }, observeHeld: fn => { heldObservation = fn; },
    failLookups: (channelId, count) => lookupFailures.set(channelId, count) };
}

test('a held answer to a decision is not tried again while another session\'s approved resend keeps failing', async t => {
  const h = await setup(t, { otherResend: 'failing' });
  await h.start();
  h.saveAnswer();
  await h.requestWake();
  assert.match(h.state.getMessage(HELD).error, /ENOENT/);
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
  await h.offer('111', OTHER);
  assert.equal(h.state.getMessage('111').state, MESSAGE_STATES.UNCERTAIN);
  await h.recover('111');
  await h.tick(250);
  await h.offer('112', OTHER);
  const afterTriggers = h.runsOf(HELD);
  const counts = [];
  for (const gap of STAGGERED_TEN_MINUTES) {
    await h.tick(gap);
    counts.push(h.runsOf(HELD));
  }
  t.diagnostic(JSON.stringify({ afterTriggers, counts, other: h.runsOf('111'), failed: h.failedAttempts(HELD) }));
  assert.ok(h.runsOf('111') > 2, 'the other session\'s resend keeps failing on its timers');
  assert.deepEqual(counts, STAGGERED_TEN_MINUTES.map(() => afterTriggers), 'no timed attempt of the held answer');
  assert.equal(afterTriggers, 2, 'one attempt for each of the two wakes');
  assert.equal(h.failedAttempts(HELD), 2);
});

for (const heldBefore of [true, false]) {
  test(`a${heldBefore ? ' held' : 'n owed'} answer to a decision is tried once on a reconnect with a slow channel lookup`, async t => {
    const h = await setup(t);
    await h.start();
    h.saveAnswer();
    if (heldBefore) {
      await h.requestWake();
      assert.match(h.state.getMessage(HELD).error, /ENOENT/);
    }
    const before = h.runsOf(HELD);
    h.slowLookup(PARENT, 100);
    await h.reconnect();
    t.diagnostic(JSON.stringify({ heldBefore, before, after: h.runsOf(HELD), failed: h.failedAttempts(HELD) }));
    assert.equal(h.runsOf(HELD) - before, 1);
    assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
  });
}

async function holdFirstAttempt(h, kind) {
  await h.start();
  if (kind === 'plain message') {
    await h.offer(HELD);
    await h.offer('102');
  } else {
    h.saveAnswer();
    await h.requestWake();
  }
  assert.match(h.state.getMessage(HELD).error, /ENOENT/);
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.runsOf(HELD), 1);
}

const triggers = {
  reconnect: h => h.reconnect(),
  wake: h => h.requestWake(),
  // The operator settles another session's uncertain message, and the command wakes the Gateway.
  recover: async h => {
    await h.offer('111', OTHER);
    await h.recover('111');
  },
  'Gateway start': h => h.restart()
};
for (const kind of ['plain message', 'answer to a decision']) {
  for (const [name, fire] of Object.entries(triggers)) {
    test(`a held ${kind}: a ${name} releases exactly one attempt, and the timers none`, async t => {
      const h = await setup(t, { otherResend: name === 'recover' ? 'once' : null });
      await holdFirstAttempt(h, kind);
      assert.deepEqual(await h.tenMinutes(), TEN_MINUTES.map(() => 1));
      // A slow lookup lets one path's attempt end before another path reaches the message.
      h.slowLookup(PARENT, 100);
      await fire(h);
      t.diagnostic(JSON.stringify({ kind, name, runs: h.runsOf(HELD), failed: h.failedAttempts(HELD) }));
      assert.equal(h.runsOf(HELD), 2);
      assert.deepEqual(await h.tenMinutes(), TEN_MINUTES.map(() => 2));
      assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
    });
  }
}

for (const kind of ['plain message', 'answer to a decision']) {
  test(`a held ${kind}: every path to an attempt refuses it without a release, and one release allows one attempt`, async t => {
    const h = await setup(t);
    await holdFirstAttempt(h, kind);
    const g = h.gateway;
    const stored = h.state.getMessage(HELD);
    const storedForDelivery = { ...stored, channelId: stored.deliveryChannelId || stored.channelId, author: { id: stored.authorId, bot: false } };
    // Each call has the shape one caller in src uses, and the first is a caller added later that passes nothing.
    const paths = {
      'a new caller': () => g.consumer.processAccepted(stored, null),
      'the delivery retry timer': () => g.consumer.processAccepted(stored, null, { continueUntilFinal: true, awaitExisting: false, awaitDispatchOutcome: true }),
      'the decision recovery': () => g.consumer.processAccepted(stored, null, { continueUntilFinal: false, awaitDispatchOutcome: true }),
      'a stored message delivery': () => g.consumer.handleStoredMessage(storedForDelivery, null, { continueUntilFinal: true }),
      'a decision recovery run by a timer': () => g.decisionConsumer.recover(undefined, null, false),
      'a session recheck pass': () => g.reconcilePending(undefined, { allowPaused: true, messageIds: [HELD] }),
      'an approved resend recheck pass': () => g.reconcilePending(null, { allowPaused: true, messageIds: [HELD], approvedResendsOnly: true }),
      'any other pass': () => g.reconcilePending(undefined, { allowPaused: true, readyOnly: true })
    };
    for (const [name, run] of Object.entries(paths)) {
      const result = await run();
      await h.settle();
      assert.equal(h.runsOf(HELD), 1, `${name} attempted the held ${kind}`);
      if (name === 'a new caller') assert.equal(result.heldAfterLaunchFailure, true);
    }
    const release = new Set();
    await g.consumer.processAccepted(stored, null, { launchRelease: release });
    await h.settle();
    assert.equal(h.runsOf(HELD), 2);
    assert.equal((await g.consumer.processAccepted(stored, null, { launchRelease: release })).heldAfterLaunchFailure, true);
    await h.settle();
    assert.equal(h.runsOf(HELD), 2, 'one release allows one attempt');
    await g.consumer.processAccepted(stored, null, { launchRelease: new Set() });
    await h.settle();
    assert.equal(h.runsOf(HELD), 3);
  });
}

test('a healthy session is delivered as on main: one attempt for each message, none from a trigger', async t => {
  const h = await setup(t, { outcome: 'healthy' });
  await h.start();
  await h.offer(HELD);
  await h.offer('102');
  assert.deepEqual([HELD, '102'].map(h.runsOf), [1, 1], 'live messages are delivered on arrival');
  for (const id of [HELD, '102']) assert.notEqual(h.state.getMessage(id).state, MESSAGE_STATES.ACCEPTED);
  h.saveAnswer('105');
  await h.requestWake();
  await h.reconnect();
  await h.tenMinutes();
  assert.deepEqual([HELD, '102', '105'].map(h.runsOf), [1, 1, 1]);
  for (const id of [HELD, '102', '105']) assert.notEqual(h.state.getMessage(id).state, MESSAGE_STATES.ACCEPTED);
  assert.deepEqual([HELD, '102', '105'].map(h.failedAttempts), [0, 0, 0]);
});

// Every call into an attempt, read from src. Only a trigger mints a release, and the rest only hand on the one they got.
test('only a trigger passes a release toward an attempt', () => {
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(full);
    }
  };
  walk(root);
  const carrying = {};
  const calls = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\b(processAccepted|handleStoredMessage|_?reconcilePending|startDecisionRecovery)\s*\(/g)) {
      const lineStart = source.lastIndexOf('\n', match.index) + 1;
      if (/^\s*(async\s+)?(function\s+)?$/.test(source.slice(lineStart, match.index))) continue;
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < source.length; end++) {
        if (source[end] === '(') depth++;
        else if (source[end] === ')' && --depth === 0) break;
      }
      const relative = path.relative(path.join(__dirname, '..'), file);
      calls.push(`${relative}:${source.slice(0, match.index).split('\n').length}`);
      if (/\blaunchRelease\b/.test(source.slice(match.index, end))) carrying[relative] = (carrying[relative] ?? 0) + 1;
    }
  }
  assert.ok(calls.length >= 30, `found ${calls.length} calls`);
  assert.deepEqual(carrying, {
    // The wake (twice) and the start pass.
    'src/cli/runtime-lifecycle.js': 3,
    // The reconnect pass (twice), and the pass that turns its flag into the release.
    'src/discord.js': 3,
    // A pass hands its release to its decision recovery and to each stored message.
    'src/discord/pending-reconciliation.js': 2,
    'src/discord/surface-consumer.js': 1,
    'src/discord/decision.ts': 1
  }, 'a caller that is not a trigger passes no release; a new trigger is added here with its reason');
});

// 101 on the parent session: its first try loses the confirmation, the operator approves the resend, and the wake's
// attempt meets ENOENT. 102 then waits behind it, so the session's timer rechecks the held resend.
async function holdApprovedResend(h) {
  await h.start();
  await h.offer(HELD);
  await h.recover(HELD);
  await h.offer('102');
  assert.match(h.state.getMessage(HELD).error, /ENOENT/);
  assert.equal(h.runsOf(HELD), 2);
}

test('a pass started only for a held resend tries no other session\'s answer: 15 failed tries in ten minutes, as on main', async t => {
  const canonical = require('../src/decision-canonical');
  const { encodeDecisionCustomId } = require('../src/discord-interaction');
  const { canonicalRoute } = require('./decision-state-fixture');
  let question;
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) =>
    ({ replay: { executable, stateRoot, telegramRoot: environment.TELEGRAM_ROOT, environment } }));
  t.mock.method(canonical, 'runCanonicalOperation', async (_route, operation, input) => {
    if (operation === canonical.CANONICAL_OPERATIONS.SETTLE) return { status: 'complete', payload: { ok: true } };
    const record = { qid: input.qid, question_generation: input.generation, target: question.target, answer: 'approve' };
    return { status: 'complete', payload: { ok: true, ...record, operation: canonical.CANONICAL_OPERATIONS.READ, source: 'current',
      evidence_name: 'answer.json', answer: record } };
  });
  const h = await setup(t, { heldFirstUncertain: true, earlyExit: ['111'] });
  await holdApprovedResend(h);
  const g = h.gateway;
  question = presentation(h.state, { channelId: OTHER, binding: h.state.getBinding(OTHER), guildId: GUILD,
    canonicalRoute: canonicalRoute(path.dirname(h.state.dbPath), '825'), content: 'Which option?' });
  g.projectDecisionMessage = async () => {};
  assert.equal(h.state.registerDecisionPresentation(question).created, true);
  h.state.recordDecisionPresentationOutcome(question.presentationId, 'sent', '110');
  await h.tick(250);
  // The other session's button answer, whose every launch exits before the app server replies.
  const result = await g.handleInteraction({ type: 3, id: '111', applicationId: 'application', guildId: GUILD, channelId: OTHER,
    token: 'fixture', user: { id: 'operator-1' }, message: { id: '110' }, componentType: 2,
    customId: encodeDecisionCustomId(question.presentationId, 0), createdTimestamp: Date.now() }, new AbortController().signal);
  await h.settle();
  assert.equal(result.accepted, true);
  for (const gap of STAGGERED_TEN_MINUTES) await h.tick(gap);
  t.diagnostic(JSON.stringify({ answerFailures: h.failedAttempts('111'), answerRuns: h.runsOf('111'), heldRuns: h.runsOf(HELD) }));
  assert.equal(h.runsOf(HELD), 2);
  assert.equal(h.failedAttempts('111'), 15);
});

test('with real timers, a pass started only for a held resend tries no other session\'s answer', async t => {
  const h = await setup(t, { mockTimers: false, heldFirstUncertain: true, earlyExit: ['111'] });
  await holdApprovedResend(h);
  await realDelay(400);
  h.saveAnswer('111', OTHER);
  await h.gateway.startDecisionRecovery();
  await h.settle();
  await realDelay(1800);
  await h.settle();
  t.diagnostic(JSON.stringify({ answerFailures: h.failedAttempts('111'), heldRuns: h.runsOf(HELD) }));
  // The answer's own first try and its timed retry a second later.
  assert.equal(h.failedAttempts('111'), 2);
  assert.equal(h.runsOf(HELD), 2);
});

test('a pass with no release does nothing for held messages alone, and runs as before when one is not held', async t => {
  const h = await setup(t);
  await holdFirstAttempt(h, 'plain message');
  const g = h.gateway;
  assert.equal(h.state.acceptDiscordMessage({ id: '112', guildId: GUILD, channelId: OTHER, authorId: 'operator-1', isBot: false,
    content: 'test 112', attachments: [] }, { ready: true }).accepted, true);
  const startDecisionRecovery = g.startDecisionRecovery.bind(g);
  let decisionRecoveries = 0;
  g.startDecisionRecovery = (...args) => {
    decisionRecoveries += 1;
    return startDecisionRecovery(...args);
  };
  await g.reconcilePending(undefined, { allowPaused: true, messageIds: [HELD] });
  await h.settle();
  assert.equal(decisionRecoveries, 0, 'a pass for held messages alone starts no recovery of decisions');
  assert.deepEqual([HELD, '112'].map(h.runsOf), [1, 0]);
  await g.reconcilePending(undefined, { allowPaused: true, messageIds: [HELD, '112'] });
  await h.settle();
  assert.equal(decisionRecoveries, 1);
  assert.deepEqual([HELD, '112'].map(h.runsOf), [1, 1]);
  assert.notEqual(h.state.getMessage('112').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
});

test('a reconnect whose recovery throws is run again by a timer that carries no release', async t => {
  const h = await setup(t);
  await holdFirstAttempt(h, 'plain message');
  const g = h.gateway;
  const beginReconnectRecovery = g.beginReconnectRecovery.bind(g);
  let reconnectRuns = 0;
  g.beginReconnectRecovery = (...args) => {
    reconnectRuns += 1;
    return beginReconnectRecovery(...args);
  };
  let failOnce = true;
  g.onReady = () => {
    if (!failOnce) return;
    failOnce = false;
    throw new Error('fixture failure after the reconnect pass');
  };
  await h.reconnect();
  assert.equal(h.runsOf(HELD), 2, 'the reconnect releases one attempt before its recovery throws');
  await h.tick(1000);
  assert.equal(reconnectRuns, 2, 'the hand-off ran the reconnect recovery again');
  assert.equal(g.transportReady, true);
  assert.equal(h.runsOf(HELD), 2, 'the run the timer starts carries no release');
  await h.reconnect();
  assert.equal(h.runsOf(HELD), 3);
});

// The cause is repaired and a wake starts the held message, but its reply is not observed during the launch.
async function startHeldWithoutReply(h) {
  await holdFirstAttempt(h, 'plain message');
  h.setHeldOutcome('healthy');
  h.observeHeld(async () => { throw new Error('fixture observation unavailable'); });
  await h.requestWake();
  h.observeHeld(null);
  assert.equal(h.runsOf(HELD), 2);
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.SUBMITTED);
}

test('a held message started by a wake gets its reply from the pass its acknowledgment starts', async t => {
  const { recordNativeAcknowledgment } = require('../src/acknowledgment');
  const h = await setup(t);
  await startHeldWithoutReply(h);
  const { generation } = h.state.getBinding(PARENT);
  recordNativeAcknowledgment(h.state, { provider: 'codex', messageId: HELD, nativeId: CODEX_ID, generation });
  h.state.recordNativeReply({ provider: 'codex', messageId: HELD, nativeId: CODEX_ID, generation, text: 'fixture answer' });
  await h.gateway.acknowledgments.drain();
  await h.settle();
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.REPLIED);
  assert.equal(h.runsOf(HELD), 2);
});

test('a held message started by a wake gets its reply from the retry of a reply that could not be posted yet', async t => {
  const h = await setup(t);
  await startHeldWithoutReply(h);
  // The pass observes the reply, but its lookup of the channel fails, so the reply waits for the pass's own retry.
  h.failLookups(PARENT, 1);
  await h.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await h.settle();
  assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.REPLIED);
  assert.equal(h.runsOf(HELD), 2);
});

const exitsFromWaiting = {
  'an uncertain launch': async h => {
    h.setHeldOutcome('uncertain');
    await h.requestWake();
    assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.UNCERTAIN);
  },
  'a launch that fails for a passing reason': async h => {
    h.setHeldOutcome('passing');
    await h.requestWake();
    assert.equal(h.state.getMessage(HELD).state, MESSAGE_STATES.ACCEPTED);
  },
  // Another writer ends it not run, the way an unreadable row is set aside, here from a second connection to the store.
  'another writer ending it not run': async h => {
    const store = new SurfaceState(h.db);
    try { store.recordAcceptedNotExecuted(HELD, { reason: 'fixture' }); } finally { store.close(); }
    assert.equal(h.state.getMessage(HELD).state, 'rejected');
  }
};
for (const [name, leave] of Object.entries(exitsFromWaiting)) {
  test(`a held message that leaves the wait by ${name} is no longer held`, async t => {
    const h = await setup(t);
    await holdFirstAttempt(h, 'plain message');
    const g = h.gateway;
    assert.equal(g.consumer.launchReleased(HELD), false);
    await leave(h);
    const startDecisionRecovery = g.startDecisionRecovery.bind(g);
    let decisionRecoveries = 0;
    g.startDecisionRecovery = (...args) => {
      decisionRecoveries += 1;
      return startDecisionRecovery(...args);
    };
    assert.equal(g.consumer.launchReleased(HELD), true);
    await g.reconcilePending(undefined, { allowPaused: true, readyOnly: true, messageIds: [HELD] });
    await h.settle();
    assert.equal(decisionRecoveries, 1, 'a pass for the message runs');
  });
}
