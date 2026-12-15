'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { DISPATCH_FAILED_NOTICE_RECEIPTS, MESSAGE_STATES, READINESS } = require('../src/state');
const { interaction, callbackOutcome } = require('./cs-interaction-fixture');
const { CODEX_ID, fixture, historyPermissions } = require('./surface-fixtures');

const channelId = '1000';
const timeLimit = { timeout: 8000 };
const drop = client => client.emit('shardReconnecting', 7);
const ready = client => client.emit('shardReady', 7);
const resume = client => client.emit('shardResume', 7);
const refuse = client => client.emit('shardDisconnect', { code: 4014, reason: '' }, 7);
const slash = id => interaction(id, false, { channelId, guildId: 'guild-1', user: { id: 'operator-1' } });

test.beforeEach(t => t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T08:00:00Z') }));

function setup(t) {
  const { dir, state } = fixture();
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

  function open(fetchHistory = async () => []) {
    gateway = new DiscordGateway({
      state, client, logger: line => logs.push(line),
      async fetchHistory(...args) { calls.push('intake'); return fetchHistory(...args); },
      recoveryOptions: { ordinaryNativePreflight: async () => true },
      providers: { codex: {
        async dispatch(message) { dispatches.push(message.id); return { status: 'submitted' }; },
        async observe() { return { text: 'fixture answer' }; }
      } }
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
  return { client, open, state, secretFile, calls, writes, dispatches, logs, passes, seedOwedWork, logins: () => logins };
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
    state.recoverInterruptedOrdinaryHandoffIntake = (...args) => { emit(); return recover(...args); };
  }
  if (stage === 'thread scan') client.rest.get = async () => { emit(); return { threads: [] }; };
  const gateway = open(stage === 'intake' ? async () => { emit(); return []; } : undefined);
  if (stage === 'setup') {
    const poll = gateway.schedulePendingHandoffRecoveryPoll.bind(gateway);
    gateway.schedulePendingHandoffRecoveryPoll = () => { emit(); return poll(); };
  }
  return gateway;
}

for (const stage of ['login', 'command registration', 'handoff recovery', 'thread scan', 'intake', 'setup']) {
  test(`terminal close during ${stage} rejects startup with the event code`, timeLimit, async t => {
    const f = setup(t);
    const gateway = injectAt(stage, f, () => refuse(f.client));
    await assert.rejects(gateway.start(f.secretFile), {
      recoveryKind: 'startup-disconnect', closeCode: 4014,
      message: 'Discord refused Gateway startup (4014: disallowed intents)'
    });
    assert.equal(gateway.started, false);
    assert.equal(gateway.transportReady, false);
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
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
    assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'Discord shard reconnecting (7)');
    assert.deepEqual(f.logs, ['Discord Gateway is up and waiting for the connection to be ready']);
    ready(f.client);
    await gateway.reconnectPromise;
    assert.equal(gateway.transportReady, true);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
    assert.equal(f.passes.at(-1), 'reconnect');
  });
}

test('terminal close rejects while login is still pending and late login cannot resume startup', timeLimit, async t => {
  const { client, open, secretFile, calls } = setup(t);
  const entered = Promise.withResolvers();
  const login = Promise.withResolvers();
  client.login = () => { entered.resolve(); return login.promise; };
  const gateway = open();
  const done = assert.rejects(gateway.start(secretFile), { closeCode: 4004, message: /authentication failed/ });
  await entered.promise;
  client.emit('shardDisconnect', { code: 4004 }, 7);
  await done;
  login.resolve();
  await flush();
  assert.deepEqual(calls, []);
  assert.equal(gateway.started, false);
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
    await gateway.start(secretFile);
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

const waitingForReady = 'Discord Gateway is up and waiting for the connection to be ready';

test('a late reconnectable close with a busy store repairs the binding and logs the wait', timeLimit, async t => {
  const f = setup(t);
  const gateway = f.open();
  f.state.db.exec('PRAGMA busy_timeout = 0');
  const writer = new DatabaseSync(f.state.dbPath);
  t.after(() => writer.close());
  queueAfterPoll(t, gateway, 2, () => {
    writer.exec('BEGIN IMMEDIATE');
    try { drop(f.client); } finally { writer.exec('ROLLBACK'); }
  });
  await gateway.start(f.secretFile);
  assert.equal(gateway.transportReady, false);
  assert.deepEqual({
    readiness: f.state.getBinding(channelId).readiness,
    waits: f.logs.filter(line => line === waitingForReady).length
  }, { readiness: READINESS.RECOVERING, waits: 1 });
  assert.match(f.logs[0], /database is locked/);
  assert.equal((await gateway.handleInteraction(slash('5001'))).reason, 'binding-not-ready');
  assert.equal(f.state.getMessage('5001'), null);
  resume(f.client);
  await gateway.reconnectPromise;
  assert.equal(f.state.getBinding(channelId).readiness, READINESS.READY);
});

for (const refusals of [1, 2]) {
  test(`startup gets one retry when the disconnect mark fails ${refusals} time(s)`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    const setReadiness = f.state.setBindingReadiness.bind(f.state);
    let attempts = 0;
    t.mock.method(f.state, 'setBindingReadiness', (...args) => {
      if (args[2] === 'Discord shard reconnecting (7)' && ++attempts <= refusals) {
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      }
      return setReadiness(...args);
    });
    queueAfterPoll(t, gateway, 2, () => drop(f.client));
    const starting = gateway.start(f.secretFile);
    if (refusals === 2) {
      await assert.rejects(starting, /database is locked/);
      assert.equal(gateway.started, false);
      assert.equal(f.logs.includes(waitingForReady), false);
    } else {
      await starting;
      assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
      assert.equal(gateway.started, true);
      assert.equal(f.logs.includes(waitingForReady), true);
    }
    assert.equal(attempts, 2);
    assert.equal(gateway.transportReady, false);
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
  const login = f.client.login;
  f.client.login = async () => { await login(); drop(f.client); };
  const gateway = f.open();
  const starting = gateway.start(f.secretFile);
  const joining = gateway.start(f.secretFile);
  assert.equal(joining, starting);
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
  test(`explicit start after ${close} matches a repeat on main`, timeLimit, async t => {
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
    assert.deepEqual(f.logs, duringSetup ? ['Discord Gateway is up and waiting for the connection to be ready'] : []);
    assert.notEqual(gateway.acknowledgments, firstWatcher);
    assert.equal(watcherHandles.size, 2);
    await gateway.stop();
    await flush();
    assert.equal(watcherHandles.size, 1);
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
  assert.deepEqual(f.logs, []);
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
    assert.deepEqual(f.logs, []);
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

for (const kind of ['reconnectable', 'terminal']) {
  test(`a ${kind} close after startup follows the running Gateway policy on main`, timeLimit, async t => {
    const f = setup(t);
    const gateway = f.open();
    await gateway.start(f.secretFile);
    if (kind === 'terminal') refuse(f.client);
    else drop(f.client);
    assert.equal(gateway.started, true);
    assert.equal(gateway.transportReady, false);
    assert.equal(f.state.getBinding(channelId).readiness, READINESS.RECOVERING);
    const detail = kind === 'terminal' ? 'Discord shard disconnected (7)' : 'Discord shard reconnecting (7)';
    assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, detail);
    assert.deepEqual(f.logs, []);
    assert.deepEqual(f.passes, ['startup']);
    if (kind === 'reconnectable') {
      ready(f.client);
      await gateway.reconnectPromise;
      assert.deepEqual(f.passes, ['startup', 'reconnect']);
    }
  });
}

test('a terminal close immediately after disconnected startup uses running behavior', timeLimit, async t => {
  const f = setup(t);
  const gateway = injectAt('login', f, () => drop(f.client));
  await gateway.start(f.secretFile);
  refuse(f.client);
  assert.equal(gateway.started, true);
  assert.equal(gateway.transportReady, false);
  assert.equal(f.state.getBindingReadinessReceipt(channelId).detail, 'Discord shard disconnected (7)');
  assert.equal((await gateway.handleInteraction(slash('5005'))).reason, 'binding-not-ready');
});

for (const boundary of ['final log', 'continuation after the final log', 'final reconnect handoff']) {
  test(`terminal close queued from the ${boundary} rejects startup with its code`, timeLimit, async t => {
    const f = setup(t);
    const gateway = injectAt('login', f, () => drop(f.client));
    const logger = gateway.logger;
    let closeDelivered = false;
    const close = () => {
      closeDelivered = true;
      refuse(f.client);
    };
    gateway.logger = line => {
      logger(line);
      if (line !== 'Discord Gateway is up and waiting for the connection to be ready') return;
      if (boundary === 'final log') queueMicrotask(close);
      if (boundary === 'continuation after the final log') queueMicrotask(() => queueMicrotask(close));
      if (boundary === 'final reconnect handoff') ready(f.client);
    };
    if (boundary === 'final reconnect handoff') {
      const reconnect = gateway.beginReconnectRecovery.bind(gateway);
      t.mock.method(gateway, 'beginReconnectRecovery', reason => {
        const recovery = reconnect(reason);
        close();
        return recovery;
      });
    }

    await assert.rejects(gateway.start(f.secretFile), {
      recoveryKind: 'startup-disconnect',
      closeCode: 4014,
      message: 'Discord refused Gateway startup (4014: disallowed intents)'
    });
    assert.equal(closeDelivered, true);
    assert.equal(gateway.started, false);
    assert.equal(gateway.starting, false);
    assert.equal(gateway.transportReady, false);
    assert.equal(gateway.startPromise, null);
    assert.deepEqual(f.passes, ['startup']);
  });
}

test('owed writes and slash custody match a running Gateway across a reconnectable close', timeLimit, async t => {
  async function scenario(duringStartup) {
    const f = setup(t);
    let admitted;
    const disconnect = () => {
      f.seedOwedWork();
      admitted = gateway.handleInteraction(slash('6001'));
      drop(f.client);
    };
    const gateway = duringStartup ? injectAt('command registration', f, disconnect) : f.open();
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
