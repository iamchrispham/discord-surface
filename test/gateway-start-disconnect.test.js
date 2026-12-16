'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ChannelType, Client, GatewayIntentBits } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { DISPATCH_FAILED_NOTICE_RECEIPTS, MESSAGE_STATES, READINESS } = require('../src/state');
const { interaction, callbackOutcome } = require('./cs-interaction-fixture');
const { CODEX_ID, fixture, historyPermissions } = require('./surface-fixtures');

const channelId = '1000';
const timeLimit = { timeout: 8000 };
const readyLog = '2026-12-15T08:00:00.000Z Discord Gateway ready';
const disconnectedLog = '2026-12-15T08:00:00.000Z Discord Gateway disconnected';
const drop = client => client.emit('shardReconnecting', 7);
const ready = client => client.emit('shardReady', 7);
const resume = client => client.emit('shardResume', 7);
const refuse = client => client.emit('shardDisconnect', { code: 4014, reason: '' }, 7);
const startupCloseMessage = 'Discord Gateway cannot reconnect (close code 4014, shard 7)';
const intakeCloseMessage = `Discord disconnected during startup intake recovery. ${startupCloseMessage}`;
const slash = id => interaction(id, false, { channelId, guildId: 'guild-1', user: { id: 'operator-1' } });

test.beforeEach(t => t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T08:00:00Z') }));

function setup(t) {
  const { dir, db, state } = fixture();
  const { secretFile } = state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.bind({ channelId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline(channelId, '100', 'fixture');
  state.markIntakeBoundary(channelId, READINESS.READY);
  const calls = [];
  const writes = [];
  const dispatches = [];
  const logs = [];
  const passes = [];
  const gateways = [];
  let logins = 0;
  let gateway;
  const write = (kind, payload) => writes.push({ kind, payload, connected: gateway.transportReady });
  const client = new EventEmitter();
  const channel = { id: channelId, guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
    permissionsFor: () => historyPermissions(),
    async send(payload) { write('reply', payload.content); return { id: '901' }; }
  };
  client.user = { id: 'bot-1' };
  client.channels = { fetch: async () => { calls.push('fetch-channel'); return channel; } };
  client.login = async () => { calls.push('login'); logins += 1; };
  client.destroy = async () => {};
  client.rest = { get: async () => { calls.push('thread-scan'); return { threads: [] }; } };
  client.application = { id: 'application', commands: {
    async fetch() { calls.push('fetch-command'); return []; },
    async create(command) {
      calls.push('create-command');
      write('command', command.name);
      return { ...command, id: '903' };
    }
  } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'PUT') write('reaction', new URL(url).pathname);
    else if (new URL(url).pathname.includes('/interactions/')) {
      write('callback', { id: new URL(url).pathname.split('/').at(-3), ...JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ interaction: { response_message_id: '900' } }) };
    } else if (options.method === 'POST' && JSON.parse(options.body).content.startsWith('This message was not delivered')) {
      write('notice', JSON.parse(options.body).content);
    } else assert.fail(`unexpected Discord request: ${options.method} ${url}`);
    return { ok: true, status: 200, json: async () => ({ id: '900' }) };
  });

  function open(fetchHistory = async () => [], options = {}) {
    gateway = new DiscordGateway({
      state, client, logger: line => logs.push(line),
      async fetchHistory(...args) { calls.push('intake'); return fetchHistory(...args); },
      recoveryOptions: { ordinaryNativePreflight: async () => true },
      providers: { codex: {
        async dispatch(message) { dispatches.push(message.id); return { status: 'submitted' }; },
        async observe() { return { text: 'fixture answer' }; }
      } },
      ...options
    });
    const recover = gateway.recoverTransport.bind(gateway);
    gateway.recoverTransport = (reason, ...args) => {
      passes.push(reason);
      return recover(reason, ...args);
    };
    gateways.push(gateway);
    return gateway;
  }

  function seedOwedWork() {
    for (const [id, content] of [['101', 'earlier failed delivery'], ['102', 'owed reply']]) {
      assert.equal(state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId,
        authorId: 'operator-1', isBot: false, content }, { ready: true }).accepted, true);
      assert.equal(state.claimDispatch(id).claimed, true);
    }
    state.markDispatchFailed('101', new Error('fixture delivery refusal'));
    state.markSubmitted('102');
    state.recordNativeReply({ provider: 'codex', messageId: '102', nativeId: CODEX_ID, generation: 1, text: 'owed reply' });
    state.checkpointIntake(channelId, '102', state.getBinding(channelId));
  }

  t.after(async () => {
    try {
      for (const gateway of gateways.reverse()) await gateway.stop();
    } finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { client, db, open, state, secretFile, calls, writes, dispatches, logs, passes, seedOwedWork, logins: () => logins };
}

function assertStopped(gateway, client) {
  assert.equal(gateway.started, false);
  assert.equal(gateway.transportReady, false);
  assert.equal(gateway.acknowledgments, null);
  assert.equal(gateway.pendingHandoffRecoveryPollTimer, null);
  assert.equal(gateway.deferredHandoffRecoveryTimer, null);
  assert.equal(gateway.liveCheckpointRetryTimer, null);
  assert.equal(gateway.recoveryController, null);
  assert.deepEqual(client.eventNames(), []);
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('a reconnectable close inside shard login leaves startup pending until ready', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  const { WebSocketShard } = createRequire(require.resolve('discord.js'))('@discordjs/ws');
  const shard = new WebSocketShard({}, 7);
  const entered = Promise.withResolvers();
  shard.internalConnect = async () => {
    drop(f.client);
    entered.resolve();
  };
  f.client.login = () => shard.connect();

  let settled = false;
  const starting = gateway.start(f.secretFile).finally(() => { settled = true; });
  try {
    await Promise.race([entered.promise, starting]);
    await flush();
    assert.equal(settled, false);
    assert.equal(gateway.started, false);
    assert.equal(gateway.transportReady, false);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.passes, []);
  } finally {
    ready(f.client);
    shard.emit('ready', {});
    await starting;
  }
  await gateway.reconnectPromise;
  assert.equal(gateway.transportReady, true);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
});

function history(ids) {
  return async (_channel, { after }) => ids
    .filter(id => !after || BigInt(id) > BigInt(after))
    .map(id => ({ id, guildId: 'guild-1', channelId, content: `message ${id}`,
      author: { id: 'operator-1', bot: false } }));
}

function injectAt(stage, { client, state, open }, emit) {
  if (stage === 'login') client.login = async () => { emit(); };
  if (stage === 'command registration') client.application.commands.fetch = async () => { emit(); return []; };
  if (stage === 'handoff recovery') {
    const recover = state.recoverInterruptedOrdinaryHandoffIntake.bind(state);
    state.recoverInterruptedOrdinaryHandoffIntake = (...args) => {
      state.recoverInterruptedOrdinaryHandoffIntake = recover;
      emit();
      return recover(...args);
    };
  }
  if (stage === 'thread scan') client.rest.get = async () => { emit(); return { threads: [] }; };
  const gateway = open(stage === 'intake' ? async () => { emit(); return []; } : undefined);
  if (stage === 'setup') {
    const poll = gateway.schedulePendingHandoffRecoveryPoll.bind(gateway);
    gateway.schedulePendingHandoffRecoveryPoll = () => { emit(); return poll(); };
  }
  return gateway;
}

test('a ready binding after disconnected startup catches up at the next shard ready', timeLimit, async t => {
  const f = setup(t);
  const writer = { pid: 761, startedAt: new Date().toISOString() };
  const status = () => f.state.gatewayStatusWithConnectionReport({ state: 'running', ...writer }).lastConnectionReport;
  let messages = [];
  f.client.application.commands.fetch = async () => { drop(f.client); return []; };
  const gateway = f.open((...args) => history(messages)(...args), { runtimeIdentity: writer });

  await gateway.start(f.secretFile);
  messages = ['101'];
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
  assert.equal(gateway.transportReady, false);
  assert.deepEqual(status(), { state: 'disconnected', since: writer.startedAt, stale: false });
  assert.deepEqual(f.dispatches, []);

  ready(f.client);
  await gateway.reconnectPromise;
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.passes, ['startup', 'reconnect']);
  assert.equal(f.state.getIntakeWatermark(channelId).recovered_through_id, '101');
  assert.deepEqual(f.dispatches, ['101']);
  assert.equal(gateway.transportReady, true);
  assert.equal(status()?.state, 'connected');
});

function guildReadyFixture() {
  const client = new Client({ intents: [GatewayIntentBits.Guilds], waitGuildTimeout: 60 });
  const adapter = new EventEmitter();
  adapter.options = { token: 'fixture-token' };
  adapter.fetchGatewayInformation = async () => ({
    url: 'wss://invalid.example', shards: 1, session_start_limit: { total: 1, remaining: 1 }
  });
  adapter.getShardCount = async () => 1;
  adapter.getShardIds = async () => [7];
  adapter.connect = async () => {
    adapter.emit('ready', { data: { guilds: [{ id: '111' }, { id: '222' }] }, shardId: 7 });
    client.ws.shards.get(7).gotGuild('111');
  };
  adapter.destroy = async () => {};
  client.ws._ws = adapter;
  client.ws.attachEvents();
  return { client, adapter };
}

for (const event of ['ready', 'resume']) {
  test(`late ${event} after a final close during registration leaves the Gateway disconnected`, timeLimit, async t => {
    const f = setup(t);
    const { client, adapter } = event === 'ready' ? guildReadyFixture() : { client: f.client };
    const entered = Promise.withResolvers();
    const registration = Promise.withResolvers();
    client.application = { commands: {
      fetch() { entered.resolve(); return registration.promise; },
      async create() { return { id: 'fixture-command' }; }
    } };
    const writer = { pid: process.pid, startedAt: new Date().toISOString() };
    const gateway = f.open(history(['101']), { client, runtimeIdentity: writer });
    const requestDiscovery = t.mock.method(gateway.reconnectThreadDiscovery, 'request');
    const reader = new DatabaseSync(f.db, { readOnly: true });
    const status = () => f.state.gatewayStatusWithConnectionReport({ state: 'running', ...writer }).lastConnectionReport;
    const saved = () => JSON.parse(reader.prepare('SELECT value FROM meta WHERE key = ?').get('gateway.connection-report').value);
    const failure = assert.rejects(gateway.start(f.secretFile), { message: /close code 4014, shard 7\)/ });

    try {
      await Promise.race([entered.promise, failure.then(() => assert.fail('startup settled before registration'))]);
      const delayedReady = adapter && once(client, 'shardReady', { signal: AbortSignal.timeout(4000) });
      if (adapter) {
        assert.ok(client.ws.shards.get(7).readyTimeout);
        adapter.emit('closed', { code: 4014, shardId: 7 });
      } else {
        refuse(client);
      }
      assert.equal(status().state, 'disconnected');
      assert.equal(saved().state, 'disconnected');

      const afterEvents = [];
      if (delayedReady) {
        const [readyShard] = await delayedReady;
        assert.equal(readyShard, 7);
        afterEvents.push(['shardReady', status().state, saved().state]);
      } else {
        for (const name of ['shardResume', 'resume']) {
          client.emit(name, 7);
          afterEvents.push([name, status().state, saved().state]);
        }
      }
      assert.deepEqual(afterEvents, afterEvents.map(([name]) => [name, 'disconnected', 'disconnected']));
      assert.equal(requestDiscovery.mock.callCount(), 0);
      assert.equal(gateway.transportReady, false);
    } finally {
      registration.resolve([]);
      reader.close();
      await failure;
    }
    assert.deepEqual(f.passes, []);
    assert.deepEqual(f.dispatches, []);
  });
}

for (const stage of ['login', 'command registration', 'handoff recovery', 'thread scan', 'intake', 'setup']) {
  test(`terminal close during ${stage} fails startup and preserves intake custody`, timeLimit, async t => {
    const f = setup(t);
    const gateway = injectAt(stage, f, () => refuse(f.client));
    const outcome = await gateway.start(f.secretFile).then(
      () => 'resolved', error => ({ message: error.message, kind: error.recoveryKind })
    );
    assert.deepEqual(outcome, stage === 'intake'
      ? { message: intakeCloseMessage, kind: 'startup-disconnect' }
      : { message: startupCloseMessage, kind: undefined });
    await gateway.stop();
    assertStopped(gateway, f.client);
    assert.equal(gateway.startPromise, null);
    assert.deepEqual(f.passes, ['intake', 'setup'].includes(stage) ? ['startup'] : []);
    const binding = f.state.getBinding(channelId);
    assert.deepEqual([binding.active, binding.generation, binding.nativeId, binding.readiness],
      [true, 1, CODEX_ID, READINESS.RECOVERING]);
    assert.equal(f.state.getIntakeWatermark(channelId).recovered_through_id, '100');
    assert.deepEqual(f.state.db.prepare('SELECT * FROM messages').all(), []);
    assert.deepEqual(f.dispatches, []);
  });

  test(`recoverable close during ${stage} pauses startup until a ready`, timeLimit, async t => {
    const f = setup(t);
    let disconnected = false;
    const gateway = injectAt(stage, f, () => {
      if (disconnected) return;
      disconnected = true;
      drop(f.client);
    });
    await gateway.start(f.secretFile);
    assert.equal(disconnected, true);
    assert.equal(gateway.started, true);
    assert.equal(gateway.transportReady, false);
    const cutRecovery = stage === 'intake' || stage === 'setup';
    assert.equal(f.state.getBinding(channelId).readiness, cutRecovery ? READINESS.RECOVERING : READINESS.READY);
    assert.deepEqual(f.logs, stage === 'login' ? [disconnectedLog] : [readyLog, disconnectedLog]);
    ready(f.client);
    await gateway.reconnectPromise;
    assert.equal(gateway.transportReady, true);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
    assert.equal(f.passes.at(-1), 'reconnect');
  });
}

test('the first final close survives a reconnectable intake interruption and a ready event', timeLimit, async t => {
  const f = setup(t);
  const gateway = injectAt('intake', f, () => {
    drop(f.client);
    refuse(f.client);
    f.client.emit('shardDisconnect', { code: 4004, reason: 'second close' }, 8);
    ready(f.client);
  });
  await assert.rejects(gateway.start(f.secretFile), {
    recoveryKind: 'startup-disconnect',
    message: intakeCloseMessage
  });
  assert.deepEqual(f.passes, ['startup']);
  assert.equal(gateway.started, false);
  assert.equal(gateway.transportReady, false);
  assert.match(f.state.getBindingReadinessReceipt(channelId).detail, /close code 4014, shard 7/);
});

for (const order of ['ready during intake', 'ready after start', 'ready then close in the same tick']) {
  test(`partially recovered intake survives ${order} and dispatches each message once`, timeLimit, async t => {
    const { client, open, state, secretFile, dispatches, passes, writes } = setup(t);
    const ids = ['201', '202', '203'];
    const accept = state.acceptDiscordMessage.bind(state);
    let accepted = 0;
    state.acceptDiscordMessage = (...args) => {
      const result = accept(...args);
      if (result.accepted && ++accepted === 2) {
        if (order === 'ready then close in the same tick') ready(client);
        drop(client);
        if (order === 'ready during intake') ready(client);
      }
      return result;
    };
    const gateway = open(history(ids));
    const initialReadiness = [];
    const setTransportReady = gateway.setTransportReady.bind(gateway);
    t.mock.method(gateway, 'setTransportReady', value => {
      if (gateway.started) initialReadiness.push(value);
      return setTransportReady(value);
    });
    await gateway.start(secretFile);
    assert.equal(initialReadiness[0], false);
    if (order === 'ready during intake') assert.ok(gateway.reconnectPromise);
    if (order !== 'ready during intake') {
      assert.equal(gateway.transportReady, false);
      assert.deepEqual(ids.map(id => state.getMessage(id)?.state),
        [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.ACCEPTED, undefined]);
      drop(client);
      assert.equal(gateway.reconnectPromise, null);
      assert.equal((await gateway.handleInteraction(slash('5007'))).reason, 'binding-not-ready');
      assert.equal(state.getMessage('5007'), null);
      ready(client);
    }
    await gateway.reconnectPromise;
    await gateway.acknowledgments.drain();
    await flush();
    assert.equal(gateway.transportReady, true);
    assert.equal(state.getBinding(channelId).readiness, READINESS.READY);
    assert.deepEqual(passes, ['startup', 'reconnect']);
    assert.deepEqual(dispatches, ids);
    assert.deepEqual(state.db.prepare("SELECT discord_id AS id FROM messages ORDER BY discord_id").all().map(row => row.id), ids);
    assert.deepEqual(ids.map(id => state.getMessage(id).state), ids.map(() => MESSAGE_STATES.REPLIED));
    assert.equal(writes.filter(write => write.kind === 'reply').length, 3);
  });
}

test('interrupted repeat recovers an early ready while an older reconnect is settling', timeLimit, async t => {
  const f = setup(t);
  let cutIntake = false;
  const gateway = f.open(async () => {
    if (cutIntake) {
      cutIntake = false;
      drop(f.client);
      ready(f.client);
    }
    return [];
  });
  await gateway.start(f.secretFile);
  const firstWatcher = gateway.acknowledgments;
  const entered = Promise.withResolvers();
  const settleOldReconnect = Promise.withResolvers();
  const reconcile = gateway.reconcilePending.bind(gateway);
  const intercept = t.mock.method(gateway, 'reconcilePending', () => {
    intercept.mock.restore();
    entered.resolve();
    return settleOldReconnect.promise;
  });
  drop(f.client);
  ready(f.client);
  const oldReconnect = gateway.reconnectPromise;
  try {
    await entered.promise;
    cutIntake = true;
    await gateway.start(f.secretFile);
    const currentReconnect = gateway.reconnectPromise;
    assert.ok(currentReconnect);
    assert.notEqual(currentReconnect, oldReconnect);
    await currentReconnect;
    assert.equal(gateway.transportReady, true);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
  } finally {
    settleOldReconnect.resolve();
    await oldReconnect;
    await firstWatcher.stop();
  }
});

function queueAfterPoll(t, gateway, depth, action) {
  const poll = gateway.schedulePendingHandoffRecoveryPoll.bind(gateway);
  const intercept = t.mock.method(gateway, 'schedulePendingHandoffRecoveryPoll', () => {
    intercept.mock.restore();
    function deliver(remaining) {
      if (remaining === 0) action();
      else queueMicrotask(() => deliver(remaining - 1));
    }
    deliver(depth);
    return poll();
  });
}

test('a failed login terminal close does not taint the next intake reconnect', timeLimit, async t => {
  const f = setup(t);
  let cutIntake = false;
  const gateway = f.open(async () => {
    if (!cutIntake) {
      cutIntake = true;
      drop(f.client);
    }
    return [];
  });
  const failure = new Error('independent first login failure');
  const firstLogin = t.mock.method(f.client, 'login', async () => {
    refuse(f.client);
    throw failure;
  });
  await assert.rejects(gateway.start(f.secretFile), error => error === failure);
  firstLogin.mock.restore();

  await gateway.start(f.secretFile);
  assert.equal(cutIntake, true);
  assert.equal(gateway.transportReady, false);
  ready(f.client);
  await gateway.reconnectPromise;
  assert.deepEqual(f.passes, ['startup', 'reconnect']);
  assert.equal(gateway.transportReady, true);
});

test('a ready during synchronous setup runs one reconnect after interrupted intake', timeLimit, async t => {
  const f = setup(t);
  let cutIntake = false;
  const gateway = f.open(async () => {
    if (!cutIntake) {
      cutIntake = true;
      drop(f.client);
    }
    return [];
  });
  queueAfterPoll(t, gateway, 0, () => {
    assert.equal(cutIntake, true);
    ready(f.client);
  });

  await gateway.start(f.secretFile);
  await gateway.reconnectPromise;
  assert.deepEqual(f.passes, ['startup', 'reconnect']);
  assert.equal(gateway.transportReady, true);
});

for (const stage of ['intake', 'late setup']) {
  test(`a refused disconnect mark during ${stage} logs once and leaves recovery to ready`, timeLimit, async t => {
    const f = setup(t);
    f.state.db.exec('PRAGMA busy_timeout = 0');
    const writer = new DatabaseSync(f.state.dbPath);
    t.after(() => writer.close());
    let closed = false;
    const disconnect = () => {
      if (closed) return;
      closed = true;
      writer.exec('BEGIN IMMEDIATE');
      try { drop(f.client); } finally { writer.exec('ROLLBACK'); }
    };
    const gateway = stage === 'intake' ? injectAt('intake', f, disconnect) : f.open();
    if (stage === 'late setup') queueAfterPoll(t, gateway, 2, disconnect);
    await gateway.start(f.secretFile);
    assert.equal(gateway.transportReady, false);
    assert.deepEqual(f.logs, [readyLog, disconnectedLog, 'Discord disconnect readiness update failed: database is locked']);
    assert.equal(f.state.getBinding(channelId).readiness, stage === 'intake' ? READINESS.RECOVERING : READINESS.READY);
    ready(f.client);
    await gateway.reconnectPromise;
    assert.deepEqual(f.passes, ['startup', 'reconnect']);
    assert.equal(gateway.transportReady, true);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
  });
}

test('a second close aborts reconnect intake, and the next ready recovers', timeLimit, async t => {
  const f = setup(t);
  const entered = Promise.withResolvers();
  const pendingHistory = Promise.withResolvers();
  let pass = 0;
  const gateway = f.open(async () => {
    if (++pass === 1) drop(f.client);
    if (pass === 2) { entered.resolve(); return pendingHistory.promise; }
    return [];
  });
  await gateway.start(f.secretFile);
  ready(f.client);
  const interrupted = gateway.reconnectPromise;
  await entered.promise;
  drop(f.client);
  assert.equal((await gateway.handleInteraction(slash('5002'))).reason, 'binding-not-ready');
  ready(f.client);
  const replacement = gateway.reconnectPromise;
  pendingHistory.resolve([]);
  assert.equal((await interrupted).state, 'stopped');
  await replacement;
  assert.equal(gateway.transportReady, true);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
  assert.deepEqual(f.passes, ['startup', 'reconnect', 'reconnect']);
});

test('a reconnect with missing access leaves the binding held and refuses slash commands', timeLimit, async t => {
  const f = setup(t);
  f.client.login = async () => drop(f.client);
  const gateway = f.open(async () => {
    throw Object.assign(new Error('missing access'), { status: 403 });
  });
  await gateway.start(f.secretFile);
  ready(f.client);
  assert.equal((await gateway.reconnectPromise).ready, false);
  assert.equal(gateway.started, true);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.UNAVAILABLE);
  assert.equal((await gateway.handleInteraction(slash('5003'))).reason, 'binding-not-ready');
  assert.deepEqual(f.dispatches, []);
});

test('concurrent starts join, and a disconnected Gateway can stop without a ready', timeLimit, async t => {
  const f = setup(t);
  let cut = false;
  const gateway = f.open(async () => {
    if (!cut) drop(f.client);
    cut = true;
    return [];
  });
  const starting = gateway.start(f.secretFile);
  const joining = gateway.start(f.secretFile);
  assert.notEqual(joining, starting);
  await Promise.all([starting, joining]);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
  assert.equal(f.logins(), 1);
  assert.equal(gateway.started, true);
  assert.equal(gateway.transportReady, false);
  assert.equal((await gateway.handleInteraction(slash('5004'))).reason, 'binding-not-ready');
  await gateway.stop();
  const requests = f.writes.length;
  f.client.emit('interactionCreate', slash('5006'));
  ready(f.client);
  assert.equal(f.writes.length, requests);
  assert.equal(f.state.getMessage('5006'), null);
  assertStopped(gateway, f.client);
  assert.deepEqual(f.passes, ['startup']);
});

for (const close of ['a running reconnectable close', 'a running terminal close', 'a close during final setup']) {
  test(`explicit start after ${close} repeats startup and replaces the watcher`, timeLimit, async t => {
    const f = setup(t);
    const duringSetup = close === 'a close during final setup';
    const watcherHandles = new Set();
    const watch = fs.watch;
    const dir = path.dirname(f.state.dbPath);
    t.mock.method(fs, 'watch', function (filename, ...args) {
      const watcher = watch.call(this, filename, ...args);
      if (filename === dir) {
        watcherHandles.add(watcher);
        watcher.once('close', () => watcherHandles.delete(watcher));
      }
      return watcher;
    });
    const gateway = f.open();
    if (duringSetup) {
      const poll = gateway.schedulePendingHandoffRecoveryPoll.bind(gateway);
      const inject = t.mock.method(gateway, 'schedulePendingHandoffRecoveryPoll', () => {
        inject.mock.restore();
        drop(f.client);
        return poll();
      });
    }
    await gateway.start(f.secretFile);
    const firstWatcher = gateway.acknowledgments;
    t.after(() => firstWatcher.stop());
    if (!duringSetup) {
      if (close === 'a running terminal close') refuse(f.client);
      else drop(f.client);
    }
    assert.equal(gateway.started, true);
    assert.equal(gateway.transportReady, false);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
    assert.deepEqual(f.passes, ['startup']);

    await gateway.start(f.secretFile);
    assert.equal(f.logins(), 2);
    assert.deepEqual(f.passes, ['startup', 'startup']);
    const requestSequence = ['login', 'fetch-command', 'create-command', 'thread-scan', 'fetch-channel', 'intake'];
    assert.deepEqual(f.calls, [...requestSequence, ...requestSequence]);
    assert.deepEqual(f.writes, [
      { kind: 'command', payload: 'cs', connected: false },
      { kind: 'command', payload: 'cs', connected: false }
    ]);
    const binding = f.state.getBinding(channelId);
    assert.deepEqual([binding.active, binding.generation, binding.readiness], [true, 1, READINESS.READY]);
    const watermark = f.state.getIntakeWatermark(channelId);
    assert.deepEqual([watermark.state, watermark.recovered_through_id], [READINESS.READY, '100']);
    assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'startup intake recovery in progress');
    assert.deepEqual(f.state.db.prepare('SELECT * FROM messages').all(), []);
    assert.equal(gateway.transportReady, true);
    assert.deepEqual(f.logs, [readyLog, disconnectedLog, readyLog]);
    assert.notEqual(gateway.acknowledgments, firstWatcher);
    await flush();
    assert.equal(watcherHandles.size, 1);
    await gateway.stop();
    await flush();
    assert.equal(watcherHandles.size, 0);
  });
}

test('no-close startup preserves the main request sequence, store and logs', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  const setTransportReady = gateway.setTransportReady.bind(gateway);
  const readinessChanges = [];
  t.mock.method(gateway, 'setTransportReady', value => {
    readinessChanges.push([value, gateway.started]);
    return setTransportReady(value);
  });
  const starting = gateway.start(f.secretFile);
  assert.deepEqual(f.calls, ['login']);
  await starting;
  assert.deepEqual(f.calls, ['login', 'fetch-command', 'create-command', 'thread-scan', 'fetch-channel', 'intake']);
  assert.deepEqual(f.writes, [{ kind: 'command', payload: 'cs', connected: false }]);
  assert.deepEqual(f.logs, [readyLog]);
  assert.deepEqual(f.passes, ['startup']);
  assert.deepEqual(readinessChanges, [[false, false], [true, true]]);
  assert.equal(gateway.transportReady, true);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
  assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'startup intake recovery in progress');
  assert.equal(f.state.getIntakeWatermark(channelId).state, READINESS.READY);
  assert.equal(f.state.db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});

function scheduleStartupEvent(t, f, gateway, stage, event) {
  const [owner, method] = {
    login: [f.client, 'login'],
    'command lookup': [f.client.application.commands, 'fetch'],
    'command write': [f.client.application.commands, 'create'],
    handoff: [f.state, 'recoverInterruptedOrdinaryHandoffIntake'],
    'thread listing': [f.client.rest, 'get'],
    'channel fetch': [f.client.channels, 'fetch'],
    history: [gateway, 'fetchHistory'],
    'final setup': [gateway, 'schedulePendingHandoffRecoveryPoll']
  }[stage];
  const original = owner[method];
  const intercept = t.mock.method(owner, method, function (...args) {
    intercept.mock.restore();
    queueMicrotask(event);
    return original.apply(this, args);
  });
}

const stages = ['login', 'command lookup', 'command write', 'handoff', 'thread listing', 'channel fetch', 'history', 'final setup'];

for (const [event, emit] of [['ready', ready], ['resume', resume]]) for (const stage of stages) {
  test(`first ${event} during ${stage} without a close matches main`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    let observed;
    scheduleStartupEvent(t, f, gateway, stage, () => {
      observed = { started: gateway.started, starting: gateway.starting, watcher: Boolean(gateway.acknowledgments) };
      emit(f.client);
    });

    await gateway.start(f.secretFile);
    await gateway.reconnectPromise;
    const finalSetup = stage === 'final setup';
    const requests = ['login', 'fetch-command', 'create-command', 'thread-scan', 'fetch-channel', 'intake'];
    if (finalSetup) requests.push('fetch-channel', 'intake');
    assert.deepEqual(observed, { started: finalSetup, starting: true, watcher: finalSetup });
    assert.deepEqual(f.calls, requests);
    assert.deepEqual(f.passes, finalSetup ? ['startup', 'reconnect'] : ['startup']);
    assert.deepEqual(f.writes, [{ kind: 'command', payload: 'cs', connected: false }]);
    assert.deepEqual(f.logs, [readyLog]);
    const binding = f.state.getBinding(channelId);
    assert.deepEqual([binding.active, binding.generation, binding.readiness], [true, 1, READINESS.READY]);
    const watermark = f.state.getIntakeWatermark(channelId);
    assert.deepEqual([watermark.state, watermark.recovered_through_id], [READINESS.READY, '100']);
    assert.equal(f.state.getBindingReadinessReceipt(channelId).detail,
      finalSetup ? 'reconnect intake recovery in progress' : 'startup intake recovery in progress');
    assert.deepEqual(f.state.db.prepare('SELECT * FROM messages').all(), []);
    assert.equal(gateway.transportReady, true);
  });
}

const stopOutcomes = {
  login: ['stopped', [], READINESS.READY],
  'command lookup': ['stopped', ['startup'], READINESS.READY],
  'command write': ['stopped', ['startup'], READINESS.READY],
  handoff: ['stopped', ['startup'], READINESS.READY],
  'thread listing': ['stopped', ['startup'], READINESS.READY],
  'channel fetch': ['stopped', ['startup'], READINESS.RECOVERING],
  history: ['stopped', ['startup'], READINESS.RECOVERING],
  'final setup': ['resolved', ['startup'], READINESS.READY]
};

for (const stage of stages) {
  test(`stop during ${stage} matches the startup outcome on main`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    let stopping;
    scheduleStartupEvent(t, f, gateway, stage, () => { stopping = gateway.stop(); });
    const result = await gateway.start(f.secretFile).then(() => 'resolved', error => error.recoveryKind);
    assert.ok(stopping);
    await stopping;
    assert.deepEqual([result, f.passes, f.state.getBinding(channelId).readiness], stopOutcomes[stage]);
    assertStopped(gateway, f.client);
  });
}

for (const [event, emit] of [['ready', ready], ['resume', resume]]) {
  test(`late ${event} leaves transport ready at the startup result as on main`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    queueAfterPoll(t, gateway, 4, () => emit(f.client));
    const atReturn = await gateway.start(f.secretFile).then(() => ({
      started: gateway.started, starting: gateway.starting, transport: gateway.transportReady, passes: [...f.passes]
    }));
    assert.deepEqual(atReturn, { started: true, starting: false, transport: true, passes: ['startup'] });
    await flush();
    await gateway.reconnectPromise;
    assert.deepEqual(f.passes, ['startup', 'reconnect']);
    assert.equal(gateway.transportReady, true);
  });
}

test('a reconnectable close pauses a running Gateway and ready dispatches each message once', timeLimit, async t => {
  const f = setup(t);
  const finalCloses = [];
  let messages = [];
  const gateway = f.open((...args) => history(messages)(...args), {
    onFinalClose: error => finalCloses.push(error)
  });
  await gateway.start(f.secretFile);
  drop(f.client);
  assert.equal(gateway.started, true);
  assert.equal(gateway.transportReady, false);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
  assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'Discord shard reconnecting (7)');
  assert.deepEqual(f.logs, [readyLog, disconnectedLog]);
  assert.deepEqual(f.passes, ['startup']);
  messages = ['101', '102'];
  ready(f.client);
  await gateway.reconnectPromise;
  assert.deepEqual(f.passes, ['startup', 'reconnect']);
  ready(f.client);
  await gateway.reconnectPromise;
  await gateway.consumer.waitForNativeWork();
  assert.equal(gateway.transportReady, true);
  assert.deepEqual(f.dispatches, messages);
  assert.deepEqual(finalCloses, []);
});

test('a terminal close of a running Gateway starts one stop and reports the first code and reason', timeLimit, async t => {
  const f = setup(t);
  const errors = [];
  let stopped;
  const gateway = f.open(undefined, { onFinalClose(error) { errors.push(error.message); stopped = gateway.stop(); } });
  await gateway.start(f.secretFile);
  f.client.emit('shardDisconnect', { code: 4014, reason: 'Disallowed intents' }, 7);
  f.client.emit('shardDisconnect', { code: 4004, reason: 'Authentication failed' }, 9);
  ready(f.client);
  await stopped;
  assertStopped(gateway, f.client);
  assert.deepEqual(errors, ['Discord Gateway cannot reconnect (close code 4014, shard 7): Disallowed intents']);
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
  const detail = 'Discord shard disconnected (close code 4014, shard 7): Disallowed intents';
  assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, detail);
  assert.deepEqual(f.logs, [readyLog, disconnectedLog, detail]);
  assert.deepEqual(f.passes, ['startup']);
});

test('a terminal close immediately after disconnected startup uses running behavior', timeLimit, async t => {
  const f = setup(t);
  const gateway = injectAt('login', f, () => drop(f.client));
  let stopped;
  gateway.onFinalClose = () => { stopped = gateway.stop(); };
  await gateway.start(f.secretFile);
  refuse(f.client);
  await stopped;
  assertStopped(gateway, f.client);
  assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'Discord shard disconnected (close code 4014, shard 7)');
  assert.equal((await gateway.handleInteraction(slash('5005'))).reason, 'binding-not-ready');
});

test('a final close aborts dispatch and answer work and waits before saving outcomes and destroying the client', timeLimit, async t => {
  const f = setup(t);
  const dispatchEntered = Promise.withResolvers();
  const answerEntered = Promise.withResolvers();
  const releaseDispatch = Promise.withResolvers();
  const releaseAnswer = Promise.withResolvers();
  const events = [];
  let stopped;
  const gateway = f.open(undefined, {
    onFinalClose() { stopped = gateway.stop(); },
    providers: { codex: {
      async dispatch(_message, { stopSignal }) {
        stopSignal.addEventListener('abort', () => events.push('dispatch aborted'), { once: true });
        dispatchEntered.resolve();
        await releaseDispatch.promise;
        events.push('dispatch settled');
        return { status: 'not_submitted', error: new Error('stopped before submission') };
      }
    } }
  });
  const saveKnownOutcomes = gateway.answerNotices.saveKnownOutcomes;
  t.mock.method(gateway.answerNotices, 'saveKnownOutcomes', () => {
    events.push('saved answer outcomes');
    return saveKnownOutcomes();
  });
  f.client.destroy = async () => { events.push('destroyed'); };
  await gateway.start(f.secretFile);
  const answer = { click: { interactionId: '771' } };
  gateway.deletedAnswerAttempts.start(answer, undefined, async signal => {
    signal.addEventListener('abort', () => events.push('answer aborted'), { once: true });
    answerEntered.resolve();
    await releaseAnswer.promise;
    events.push('answer settled');
    return false;
  });
  f.client.emit('interactionCreate', slash('5005'));
  try {
    await Promise.all([dispatchEntered.promise, answerEntered.promise]);
    assert.equal(f.state.getMessage('5005').state, MESSAGE_STATES.DISPATCHING);
    refuse(f.client);
    await flush();
    assert.deepEqual(events, ['answer aborted', 'dispatch aborted']);
    releaseAnswer.resolve();
    await flush();
    assert.deepEqual(events, ['answer aborted', 'dispatch aborted', 'answer settled']);
  } finally {
    releaseAnswer.resolve();
    releaseDispatch.resolve();
    await stopped;
  }
  assert.deepEqual(events, ['answer aborted', 'dispatch aborted', 'answer settled', 'dispatch settled', 'saved answer outcomes', 'destroyed']);
  assert.equal(f.state.getMessage('5005').state, MESSAGE_STATES.ACCEPTED);
  assertStopped(gateway, f.client);
});

test('a final close during reconnect intake aborts recovery before client destruction', timeLimit, async t => {
  const f = setup(t);
  const entered = Promise.withResolvers();
  const historyPending = Promise.withResolvers();
  let holdHistory = false;
  let stopped;
  const gateway = f.open(async () => {
    if (!holdHistory) return [];
    entered.resolve();
    return historyPending.promise;
  }, { onFinalClose() { stopped = gateway.stop(); } });
  await gateway.start(f.secretFile);
  holdHistory = true;
  drop(f.client);
  ready(f.client);
  try {
    await entered.promise;
    const recoverySignal = gateway.recoveryController.signal;
    refuse(f.client);
    assert.ok(stopped, 'terminal close must start the stop');
    assert.equal(recoverySignal.aborted, true);
    await stopped;
    assertStopped(gateway, f.client);
    assert.equal(gateway.reconnectPromise, null);
  } finally { historyPending.resolve([]); }
});

for (const intakeInterrupted of [false, true]) {
  const scenario = intakeInterrupted ? 'after reconnectable intake interruption' : 'after ordinary startup';
  test(`a repeat ${scenario} closes the replaced acknowledgment watcher`, timeLimit, async t => {
    const f = setup(t);
    const handles = new Set();
    const dir = path.dirname(f.state.dbPath);
    const watch = fs.watch;
    t.mock.method(fs, 'watch', (filename, ...args) => {
      const handle = watch(filename, ...args);
      if (filename === dir) {
        handles.add(handle);
        handle.once('close', () => handles.delete(handle));
      }
      return handle;
    });
    let cutIntake = false;
    const gateway = f.open(async () => {
      if (intakeInterrupted && !cutIntake) {
        cutIntake = true;
        drop(f.client);
      }
      return [];
    });
    await gateway.start(f.secretFile);
    assert.equal(gateway.transportReady, !intakeInterrupted);
    const first = gateway.acknowledgments;
    const stopFirst = first.stop.bind(first);
    const drain = Promise.withResolvers();
    const previousStop = intakeInterrupted ? null : t.mock.method(first, 'stop', async () => {
      await stopFirst();
      await drain.promise;
    });
    try {
      const afterFirst = handles.size;
      await gateway.start(f.secretFile);
      assert.notEqual(gateway.acknowledgments, first);
      await flush();
      const afterRepeat = handles.size;
      let stopped = false;
      const stopping = gateway.stop().then(() => { stopped = true; });
      await flush();
      const waitedForPriorStop = !stopped;
      if (previousStop?.mock.callCount()) drain.reject(new Error('replaced watcher drain failed'));
      await stopping;
      await flush();
      if (intakeInterrupted) {
        f.state.close();
        const marker = `${path.basename(f.state.dbPath)}.watcher-test`;
        fs.writeFileSync(path.join(dir, marker), 'changed after stop');
        for (const handle of handles) handle.emit('change', 'change', marker);
        await delay(75);
      }
      assert.deepEqual({ watchers: [afterFirst, afterRepeat, handles.size],
        closedStoreRead: f.logs.find(line => line.includes('native acknowledgment drain failed')),
        ...(previousStop && { waitedForPriorStop })
      }, { watchers: [1, 1, 0], closedStoreRead: undefined,
        ...(previousStop && { waitedForPriorStop: true })
      });
    } finally {
      drain.resolve();
      await stopFirst();
    }
  });
}

test('a start queued between cleanup and public settlement logs in again', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  const repeat = Promise.withResolvers();
  let firstObserved = false;
  let atRepeat;
  let firstWatcher;
  queueAfterPoll(t, gateway, 2, () => {
    atRepeat = [firstObserved, gateway.starting, Boolean(gateway.startPromise)];
    firstWatcher = gateway.acknowledgments;
    repeat.resolve(gateway.start(f.secretFile));
  });
  t.after(() => firstWatcher?.stop());
  const first = gateway.start(f.secretFile).then(() => { firstObserved = true; });
  await Promise.all([first, repeat.promise]);
  assert.deepEqual(atRepeat, [false, false, false]);
  assert.equal(f.logins(), 2);
  assert.deepEqual(f.passes, ['startup', 'startup']);
});

for (const closeTiming of ['while stopping', 'just before stopping']) {
  test(`a terminal close ${closeTiming} leaves held login to stop`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    const login = Promise.withResolvers();
    const drain = Promise.withResolvers();
    const draining = Promise.withResolvers();
    f.client.login = () => login.promise;
    gateway.consumer.waitForNativeWork = () => { draining.resolve(); return drain.promise; };
    let settled = false;
    const starting = gateway.start(f.secretFile).then(
      () => { settled = true; return 'resolved'; },
      error => { settled = true; return [error.recoveryKind, error.message]; }
    );
    if (closeTiming === 'just before stopping') refuse(f.client);
    const stopping = gateway.stop();
    try {
      await draining.promise;
      assert.equal(f.client.listenerCount('shardDisconnect'), 1);
      if (closeTiming === 'while stopping') refuse(f.client);
      await flush();
      assert.equal(settled, false);
      drain.resolve();
      await stopping;
      await flush();
      assert.equal(settled, false);
    } finally {
      drain.resolve();
      login.resolve();
      await Promise.all([starting, stopping]);
    }
    assert.deepEqual(await starting, ['stopped', 'Discord startup was stopped during login']);
    assertStopped(gateway, f.client);
  });
}

test('a late final close rejects setup and does not taint the next start or leak its watcher', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  const handles = new Set();
  const watch = fs.watch;
  t.mock.method(fs, 'watch', (filename, ...args) => {
    const handle = watch(filename, ...args);
    if (filename === path.dirname(f.state.dbPath)) {
      handles.add(handle);
      handle.once('close', () => handles.delete(handle));
    }
    return handle;
  });
  queueAfterPoll(t, gateway, 1, () => {
    refuse(f.client);
    ready(f.client);
  });
  const outcome = promise => promise.then(() => 'resolved', error => error.message);
  const starting = outcome(gateway.start(f.secretFile));
  const joining = outcome(gateway.start(f.secretFile));
  const [result, joined] = await Promise.all([starting, joining]);
  const firstWatcher = gateway.acknowledgments;
  try {
    const afterFirst = handles.size;
    assert.deepEqual(f.passes, ['startup']);
    await gateway.start(f.secretFile);
    await flush();
    const afterRepeat = handles.size;
    await gateway.stop();
    await flush();
    assert.deepEqual([result, joined, afterFirst, afterRepeat, handles.size],
      [startupCloseMessage, startupCloseMessage, 1, 1, 0]);
  } finally {
    await firstWatcher?.stop();
  }
  await flush();
  assert.equal(handles.size, 0);
});

test('terminal close after login failure preserves the original result and one barrier reset', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  const failed = new Error('first login error');
  const reset = gateway.resolveInteractionRecovery.bind(gateway);
  const resets = [];
  t.mock.method(gateway, 'resolveInteractionRecovery', value => {
    resets.push(value);
    return reset(value);
  });
  f.client.login = () => {
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => refuse(f.client))));
    return Promise.reject(failed);
  };
  await assert.rejects(gateway.start(f.secretFile), error => error === failed);
  await flush();
  assert.deepEqual(resets, [false]);
  assert.equal(gateway.acknowledgments, null);
});

test('owed writes and slash custody match a running Gateway across a reconnectable close', timeLimit, async t => {
  async function scenario(duringStartup) {
    const f = setup(t);
    let admitted;
    const disconnect = () => {
      f.seedOwedWork();
      admitted = gateway.handleInteraction(slash('6001'));
      drop(f.client);
    };
    const gateway = duringStartup ? injectAt('setup', f, disconnect) : f.open();
    await gateway.start(f.secretFile);
    if (!duringStartup) disconnect();
    assert.equal((await admitted).deferred, true);
    assert.equal(callbackOutcome(f.state, '6001')?.outcome, 'sent');
    assert.equal(f.state.getMessage('6001').state, MESSAGE_STATES.ACCEPTED);
    assert.equal((await gateway.handleInteraction(slash('6002'))).reason, 'binding-not-ready');
    assert.equal(f.state.getMessage('6002'), null);
    await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await gateway.acknowledgments.drain();
    await flush();
    const offline = f.writes.filter(write => write.kind !== 'command');
    const held = { binding: f.state.getBinding(channelId).readiness, ready: gateway.transportReady,
      failure: f.state.getMessage('101').state, reply: f.state.getMessage('102').state };
    assert.deepEqual(f.dispatches, []);
    ready(f.client);
    await gateway.reconnectPromise;
    await gateway.acknowledgments.drain();
    await flush();
    const after = f.writes.filter(write => write.kind !== 'command').slice(offline.length);
    t.diagnostic(JSON.stringify({ duringStartup, held, offline, after,
      passes: f.passes, logs: f.logs, state: f.state.getMessage('6001').state,
      readiness: f.state.getBinding(channelId).readiness }));
    assert.deepEqual(f.dispatches, ['6001']);
    assert.equal(f.state.listReceiptsOfKind(DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME).length, 1);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
    await gateway.handleInteraction(slash('6003'));
    await gateway.consumer.waitForNativeWork();
    assert.equal(callbackOutcome(f.state, '6003')?.outcome, 'sent');
    assert.deepEqual(f.dispatches, ['6001', '6003']);
    await gateway.stop();
    return { offline, held, after };
  }
  const duringStartup = await scenario(true);
  const running = await scenario(false);
  assert.deepEqual(duringStartup, running);
  assert.deepEqual(duringStartup.offline.map(write => write.kind).sort(), ['callback', 'callback', 'reaction', 'reply']);
  assert.deepEqual(duringStartup.after.map(write => write.kind).sort(), ['notice', 'reaction', 'reply']);
  assert.deepEqual(duringStartup.held, { binding: READINESS.RECOVERING, ready: false,
    failure: MESSAGE_STATES.DISPATCH_FAILED, reply: MESSAGE_STATES.REPLIED });
});

test('start after stop refuses before login or writing to the store', timeLimit, async t => {
  const { client, open, state, secretFile, logins } = setup(t);
  const gateway = open();
  await gateway.start(secretFile);
  await gateway.stop();
  const writes = () => state.db.prepare('SELECT total_changes() AS changes').get().changes;
  const before = writes();
  const outcome = await gateway.start(secretFile).then(() => 'resolved', error => error.message);
  client.emit('shardDisconnect', {}, 0);
  t.diagnostic(JSON.stringify({ outcome, logins: logins(), storeChanges: writes() - before,
    listeners: client.eventNames(), timer: Boolean(gateway.pendingHandoffRecoveryPollTimer) }));
  assert.match(outcome, /cannot be started again.*new Gateway/i);
  assert.equal(logins(), 1);
  assert.equal(writes(), before);
  assert.equal(state.getBinding(channelId).readiness, READINESS.READY);
  assertStopped(gateway, client);
});

test('a failed start followed by a failed stop still retires the Gateway', timeLimit, async t => {
  const { client, open, secretFile } = setup(t);
  const gateway = open();
  client.login = async () => { throw new Error('fixture login failed'); };
  await assert.rejects(gateway.start(secretFile), { message: 'fixture login failed' });
  client.destroy = async () => { throw new Error('fixture destroy failed'); };
  try { await assert.rejects(gateway.stop(), { message: 'fixture destroy failed' }); }
  finally { client.destroy = async () => {}; }
  await assert.rejects(gateway.start(secretFile), /cannot be started again.*new Gateway/i);
  assertStopped(gateway, client);
});
