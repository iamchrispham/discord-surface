'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { DISPATCH_FAILED_NOTICE_RECEIPTS, MESSAGE_STATES, READINESS } = require('../src/state');
const { CODEX_ID, fixture, historyPermissions, waitForCondition } = require('./surface-fixtures');

const channelId = '1000';
const noWrites = { reactions: 0, replies: 0, notices: 0, commands: 0, edits: 0, dispatches: 0 };
const timeLimit = { timeout: 8000 };

function setup(t) {
  const { dir, state } = fixture();
  const { secretFile } = state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.bind({ channelId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline(channelId, '100', 'fixture');
  state.markIntakeBoundary(channelId, READINESS.READY);
  const traffic = { ...noWrites };
  const gateways = [];
  let logins = 0;
  let registeredCommand;
  const client = new EventEmitter();
  const channel = { id: channelId, guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
    permissionsFor: () => historyPermissions(),
    async send() { traffic.replies += 1; return { id: '901' }; }
  };
  client.user = { id: 'bot-1' };
  client.channels = { fetch: async () => channel };
  client.login = async () => { logins += 1; };
  client.destroy = async () => {};
  client.rest = {};
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'PUT') traffic.reactions += 1;
    else if (options.method === 'POST' && JSON.parse(options.body).content.startsWith('This message was not delivered')) {
      traffic.notices += 1;
    } else {
      assert.fail(`unexpected Discord request method ${options.method}`);
    }
    return { ok: true, status: 200, json: async () => ({ id: '900' }) };
  });

  function open(fetchHistory = async () => []) {
    const gateway = new DiscordGateway({
      state, client, fetchHistory,
      recoveryOptions: { ordinaryNativePreflight: async () => true },
      providers: { codex: {
        async dispatch() { traffic.dispatches += 1; return { status: 'submitted' }; },
        async observe() { return { text: 'fixture answer' }; }
      } }
    });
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
    client.application = { commands: {
      async fetch() {
        if (logins === 1) throw new Error('fixture command lookup unavailable');
        return registeredCommand ? [registeredCommand] : [];
      },
      async create(command) {
        traffic.commands += 1;
        registeredCommand = { ...command, id: '903' };
        return registeredCommand;
      },
      async edit() { traffic.edits += 1; }
    } };
  }

  t.after(async () => {
    try {
      for (const gateway of gateways.reverse()) await gateway.stop();
    } finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { client, open, state, secretFile, traffic, seedOwedWork, logins: () => logins };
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

for (const order of ['disconnect then ready', 'disconnect without ready', 'ready then disconnect then ready']) {
  test(`startup intake ${order} reports the disconnect and preserves owed work`, timeLimit, async t => {
    const { client, open, state, secretFile, traffic, seedOwedWork } = setup(t);
    seedOwedWork();
    const before = state.getIntakeWatermark(channelId);
    const messages = [state.getMessage('101'), state.getMessage('102')];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const gateway = open(async () => {
      entered.resolve();
      await release.promise;
      return [];
    });
    const outcome = gateway.start(secretFile).then(() => null, error => error);
    await entered.promise;
    if (order === 'ready then disconnect then ready') client.emit('shardReady', 0);
    client.emit('shardDisconnect', {}, 0);
    if (order !== 'disconnect without ready') client.emit('shardReady', 0);
    release.resolve();
    const error = await outcome;
    await gateway.stop();
    assertStopped(gateway, client);
    assert.deepEqual(traffic, noWrites);
    assert.deepEqual([state.getMessage('101'), state.getMessage('102')], messages);
    const after = state.getIntakeWatermark(channelId);
    assert.deepEqual(after, before);
    assert.equal(state.getBinding(channelId).readiness, READINESS.RECOVERING);
    assert.equal(state.getBindingReadinessReceipt(channelId).detail, 'Discord shard disconnected (0)');
    t.diagnostic(JSON.stringify({ failure: error?.message, recoveryKind: error?.recoveryKind, failedWrites: traffic }));

    const fresh = open();
    await fresh.start(secretFile);
    await fresh.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await fresh.acknowledgments.drain();
    await waitForCondition(() => state.getMessage('102').state === MESSAGE_STATES.REPLIED &&
      state.listReceiptsOfKind(DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME).length === 1);
    await fresh.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await fresh.acknowledgments.drain();
    assert.deepEqual(traffic, { ...noWrites, reactions: 1, replies: 1, notices: 1, commands: 1 });

    assert.deepEqual({ kind: error?.recoveryKind, message: error?.message }, {
      kind: 'startup-disconnect', message: 'Discord disconnected during startup intake recovery'
    });
  });
}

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
