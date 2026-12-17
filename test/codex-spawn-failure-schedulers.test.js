'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { createBindingWakeController, GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { CodexProvider, runCodex } = require('../src/native');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { CODEX_ID, SUCCESSOR_ID, fixture, historyPermissions } = require('./surface-fixtures');

const GUILD = '100';
const PARENT = '9500';
const OTHER = '9700';
const THREAD = '9600';
const RETRY_KEY = 'not-submitted 101';
const COURIER_ID = '33333333-3333-4333-8333-333333333333';
// The window starts with doubling gaps, so each early run of the session and retry timers has its own tick.
const TEN_MINUTES = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000, 60000, 60000, 60000, 33000];

const failures = {
  ENOENT: command => command,
  EACCES: command => {
    fs.writeFileSync(command, 'Non-executable file', { mode: 0o600 });
    return command;
  },
  ENOTDIR: command => {
    fs.writeFileSync(command, 'Regular file', { mode: 0o600 });
    return path.join(command, 'app-server');
  },
  passing: null
};

async function setup(t, { failure, approval = false, courier = false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { state, dir, db } = fixture();
  const stores = [state];
  const secretFile = state.getConfig().secretFile;
  // A courier route takes numeric Discord ids only.
  state.setConfig({ operatorId: 'operator-1', guildId: GUILD, secretFile });
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const root = path.join(dir, '.codex', 'sessions');
  fs.mkdirSync(root, { recursive: true });
  // The courier boundary reads the default session root, which must be the fixture's.
  const codexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.dirname(root);
  const runs = [];
  const history = [];
  const channels = new Map();
  for (const id of [PARENT, OTHER, THREAD]) {
    const thread = id === THREAD;
    channels.set(id, {
      id, guildId: GUILD, topic: '', isThread: () => thread,
      ...(thread ? { parentId: PARENT, type: ChannelType.PublicThread, locked: false, archived: false } : { type: ChannelType.GuildText }),
      permissionsFor: () => historyPermissions(),
      messages: { fetch: async () => ({ react: async () => {} }) },
      async send() { return { id: `reply-${id}` }; }
    });
    if (thread) continue;
    state.bind({ channelId: id, guildId: GUILD, provider: 'codex', nativeId: id === PARENT ? CODEX_ID : SUCCESSOR_ID, workspace: dir },
      { intakeCutoff: '100' });
    state.markIntakeBoundary(id, READINESS.READY);
  }
  const binding = state.getBinding(PARENT);
  if (courier) {
    state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: GUILD, adoptionCutoff: '100' }, binding);
    state.setThreadBaseline(THREAD, '100', binding);
    state.markThreadBoundary(THREAD, 'ready', 'fixture', null, null, binding);
    state.registerCourierRoute({
      routeId: 'route-550', routeGeneration: 1, guildId: GUILD, parentChannelId: PARENT, deliveryChannelId: THREAD,
      target: { guildId: GUILD, channelId: THREAD, provider: 'codex', nativeId: CODEX_ID, generation: binding.generation },
      courier: { provider: 'codex', nativeId: COURIER_ID, workspace: dir, recipientThreadId: CODEX_ID, hostId: null }
    });
  }
  const app = failures[failure] ? failures[failure](path.join(dir, 'app-server-fixture-550')) : null;
  const provider = new CodexProvider({ command: app ?? path.join(dir, 'unused-550'), root, run: (file, submission, options) => {
    const id = submission.text.match(/\[\[discord-surface:(\d+)\]\]/)[1];
    runs.push(id);
    if (id === '103') return { status: 'submitted' };
    if (approval && runs.length === 1) return { status: 'uncertain', error: new Error('fixture lost the confirmation') };
    // What runCodex returns when the app server exits before it answers.
    if (!app) return { status: 'not_submitted', error: new Error('Codex app server closed before replying'), noAnswer: true };
    return runCodex(file, submission, options);
  } });
  const gateway = new DiscordGateway({
    state, stateDir: dir, logger: () => {},
    ...(courier ? { courierRoute: { routeId: 'route-550' }, observeOptions: { timeoutMs: 100 } } : {}),
    client: {
      user: { id: 'fixture-bot' }, on() {}, off() {}, async login() {}, async destroy() {},
      channels: { fetch: async id => channels.get(id) }
    },
    providers: { codex: {
      dispatch: provider.dispatch.bind(provider),
      dispatchCourier: async () => ({ status: 'submitted' }),
      // The courier's own observation never ends, so its pickup deadline hands the message back.
      observe: async (_message, _options, { signal }) => {
        if (!courier || runs.length) return { text: 'fixture answer' };
        return new Promise(resolve => {
          if (signal?.aborted) resolve({ stopped: true });
          else signal.addEventListener('abort', () => resolve({ stopped: true }), { once: true });
        });
      }
    } },
    fetchHistory: async (source, { after, limit }) =>
      history.filter(message => message.channelId === source.id && BigInt(message.id) > BigInt(after ?? 0)).slice(0, limit),
    recoveryOptions: { codexSessionRoot: root }
  });
  const wake = createBindingWakeController({
    getGateway: () => gateway, isReady: () => gateway.ready, isTransportReady: () => gateway.transportReady, logger: () => {}
  });
  t.after(async () => {
    await wake.stop();
    await gateway.stop();
    t.mock.timers.reset();
    if (codexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = codexHome;
    for (const store of stores) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await gateway.start(secretFile);

  async function settle() {
    for (let turn = 0; turn < 6; turn++) {
      await nextTurn();
      await gateway.liveCheckpointPromise;
      await gateway.recoveryPromise;
      await gateway.consumer.waitForNativeWork();
      await gateway.consumer.waitForReceipts();
    }
  }
  async function send(id, channelId = PARENT) {
    const message = { id, channelId, guildId: GUILD, channel: channels.get(channelId), author: { id: 'operator-1', bot: false }, content: `test ${id}` };
    history.push(message);
    gateway.boundMessage(message);
    for (let turn = 0; turn < 200 && !state.hasIntakeEvidence(id); turn++) await nextTurn();
    assert.ok(state.hasIntakeEvidence(id));
  }
  async function offer(id, channelId) {
    await send(id, channelId);
    await settle();
  }
  async function approve() {
    let result;
    createRecoveryCommands({
      required: (args, key) => args[key], GATEWAY_CAPABILITIES, print: printed => { result = printed; },
      openState: args => {
        const store = new SurfaceState(args.db);
        stores.push(store);
        return { paths: { stateDir: dir }, state: store };
      },
      requestGatewayRecovery() { wake.request(); return { requested: true }; }
    }).recover({ 'state-dir': dir, db, 'message-id': '101', resolution: 'not_submitted' });
    assert.equal(result.state, MESSAGE_STATES.ACCEPTED);
    await wake.wait();
    await settle();
  }
  async function courierFallback() {
    for (let turn = 0; turn < 1000 && state.getMessage('101').state !== MESSAGE_STATES.SUBMITTED; turn++) await nextTurn();
    assert.equal(state.getMessage('101').state, MESSAGE_STATES.SUBMITTED);
    t.mock.timers.tick(120);
    await settle();
  }
  async function reconnect() {
    gateway.boundReconnecting(0);
    gateway.boundResume();
    await gateway.reconnectPromise;
    await settle();
  }
  const attempts = () => state.listReceiptsOfKind('dispatch-not-submitted', undefined, '101').length;
  const runsOf = id => runs.filter(run => run === id).length;
  // Ten simulated minutes with no new trigger for the session: another session's message commits midway.
  async function tenMinutes(check) {
    const counts = [];
    for (const [step, gap] of TEN_MINUTES.entries()) {
      t.mock.timers.tick(gap);
      await settle();
      if (step === 8) await offer('103', OTHER);
      counts.push(attempts());
      check?.();
    }
    return counts;
  }
  return { gateway, state, approve, courierFallback, send, offer, reconnect, attempts, runsOf, tenMinutes };
}

// Each way a held message can be tried again after a not-submitted outcome, from the first delivery to the trigger.
const schedulers = {
  'the delivery retry timer': async h => {
    await h.offer('101');
    await h.offer('102');
  },
  'the session timer after a resend approval and a later message': async h => {
    await h.offer('101');
    await h.approve();
    await h.offer('102');
  },
  'the session timer for a message that waited through the approval': async h => {
    await h.offer('101');
    await h.offer('102');
    await h.approve();
  },
  'the session timer after a courier fallback and a later message': async h => {
    // The courier's observation holds native work open until its deadline, so this send waits for intake only.
    await h.send('101');
    await h.courierFallback();
    await h.offer('102');
  },
  'the approved resend recheck': async h => {
    await h.offer('101');
    await h.approve();
  }
};
const options = {
  'the session timer after a resend approval and a later message': { approval: true },
  'the session timer for a message that waited through the approval': { approval: true },
  'the session timer after a courier fallback and a later message': { courier: true },
  'the approved resend recheck': { approval: true }
};

for (const [name, reach] of Object.entries(schedulers)) {
  for (const code of ['ENOENT', 'EACCES', 'ENOTDIR']) {
    test(`${code}: ${name} makes no attempt until a new trigger`, async t => {
      const h = await setup(t, { failure: code, ...options[name] });
      await reach(h);
      assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
      assert.match(h.state.getMessage('101').error, new RegExp(code));
      assert.equal(h.attempts(), 1);
      const runs = h.runsOf('101');
      const counts = await h.tenMinutes(() => assert.equal(h.gateway.recoveryHandoff.isPending(RETRY_KEY), false));
      t.diagnostic(JSON.stringify({ code, name, counts }));
      assert.deepEqual(counts, TEN_MINUTES.map(() => 1));
      assert.equal(h.runsOf('101'), runs);

      await h.reconnect();
      assert.equal(h.attempts(), 2);
      assert.deepEqual(await h.tenMinutes(), TEN_MINUTES.map(() => 2));
      assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
    });
  }

  test(`a passing failure: ${name} tries again on a timer`, async t => {
    const h = await setup(t, { failure: 'passing', ...options[name] });
    await reach(h);
    assert.equal(h.attempts(), 1);
    const counts = await h.tenMinutes();
    t.diagnostic(JSON.stringify({ name, counts }));
    assert.ok(counts.at(-1) >= 2, `expected timed attempts, got ${counts.at(-1)}`);
  });
}
