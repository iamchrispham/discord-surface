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
async function setup(t, { outcome = 'ENOENT', otherResend = null, mockTimers = true } = {}) {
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
  const onOther = new Set();
  const lookupDelays = new Map();
  const channels = new Map();
  for (const id of [PARENT, OTHER]) {
    channels.set(id, {
      id, guildId: GUILD, topic: '', isThread: () => false, type: ChannelType.GuildText,
      permissionsFor: () => historyPermissions(),
      messages: { fetch: async () => ({ react: async () => {}, edit: async () => ({}) }) },
      async send() { return { id: `reply-${id}` }; }
    });
    state.bind({ channelId: id, guildId: GUILD, provider: 'codex', nativeId: id === PARENT ? CODEX_ID : SUCCESSOR_ID, workspace: dir },
      { intakeCutoff: '100' });
    state.markIntakeBoundary(id, READINESS.READY);
  }
  const app = path.join(dir, 'app-server-fixture-825');
  const provider = new CodexProvider({ command: app, root, run: (file, submission, options) => {
    const id = submission.text.match(/\[\[discord-surface:(\d+)\]\]/)[1];
    runs.push(id);
    if (otherResend && id === '111') {
      if (runs.filter(run => run === id).length === 1) return { status: 'uncertain', error: new Error('fixture lost the confirmation') };
      if (otherResend === 'once') return { status: 'submitted' };
      return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    }
    if (otherResend === 'failing' && onOther.has(id)) return runCodex(file, submission, options);
    if (id !== HELD || outcome === 'healthy') return { status: 'submitted' };
    if (outcome === 'passing') return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    // The command does not exist, so the real launch reports ENOENT and starts nothing.
    return runCodex(file, submission, options);
  } });
  const client = {
    user: { id: 'fixture-bot' }, on() {}, off() {}, async login() {}, async destroy() {},
    channels: { fetch: async id => {
      const wait = lookupDelays.get(id);
      // A real delay: the mocked clock does not move by itself.
      if (wait) await realDelay(wait);
      return channels.get(id);
    } }
  };
  const gatewayOptions = {
    state, stateDir: dir, logger: () => {}, client,
    providers: { codex: {
      dispatch: provider.dispatch.bind(provider),
      dispatchCourier: async () => ({ status: 'submitted' }),
      observe: async () => ({ text: 'fixture answer' })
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
  // A recorded answer to a decision on the parent session, whose hand-off to the session is still owed.
  function saveAnswer(id = HELD) {
    const route = { guildId: GUILD, channelId: PARENT, binding: state.getBinding(PARENT) };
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
  return { get gateway() { return gateway; }, state, settle, offer, saveAnswer, requestWake, recover, reconnect, restart, tick,
    tenMinutes, runsOf, failedAttempts, slowLookup, start: () => gateway.start(secretFile) };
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
