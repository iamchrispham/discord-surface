'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { DISPATCH_FAILED_NOTICE_RECEIPTS, MESSAGE_STATES, READINESS } = require('../src/state');
const { CODEX_ID, discordMessage, fixture, historyPermissions, waitForCondition } = require('./surface-fixtures');

const channelId = '1000';

function setup(t) {
  const { dir, state } = fixture();
  const { secretFile } = state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.bind({ channelId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline(channelId, '100', 'fixture');
  state.markIntakeBoundary(channelId, READINESS.READY);
  assert.equal(state.acceptDiscordMessage({ id: '101', guildId: 'guild-1', channelId,
    authorId: 'operator-1', isBot: false, content: 'earlier failed delivery' }, { ready: true }).accepted, true);
  assert.equal(state.claimDispatch('101').claimed, true);
  state.markDispatchFailed('101', new Error('fixture delivery refusal'));

  const traffic = { logins: 0, notices: 0, dispatches: 0, replies: 0 };
  const passes = [];
  const holdHistory = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });
  const first = holdHistory();
  const holds = [first];
  const historyQueue = [first];
  const client = new EventEmitter();
  const channel = { id: channelId, guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
    permissionsFor: () => historyPermissions(),
    messages: { fetch: async () => ({ react: async () => {} }) },
    async send() { traffic.replies += 1; return { id: '901' }; }
  };
  client.user = { id: 'bot-1' };
  client.channels = { fetch: async () => channel };
  client.login = async () => { traffic.logins += 1; };
  client.destroy = async () => {};
  client.rest = {};
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method !== 'POST') return { ok: true, status: 204 };
    const payload = JSON.parse(options.body);
    if (payload.content.startsWith('This message was not delivered')) traffic.notices += 1;
    else traffic.replies += 1;
    return { ok: true, status: 200, json: async () => ({ id: '900' }) };
  });
  const gateway = new DiscordGateway({
    state, client,
    fetchHistory: async (_channel, options) => {
      const hold = historyQueue.shift();
      if (hold) {
        hold.entered.resolve();
        await hold.release.promise;
      }
      return BigInt(options.after || '0') < 102n ? [discordMessage({ id: '102', channelId })] : [];
    },
    providers: { codex: {
      async dispatch() { traffic.dispatches += 1; return { status: 'submitted' }; },
      async observe() { return { text: 'fixture answer' }; }
    } }
  });
  t.after(async () => {
    for (const hold of holds) hold.release.resolve();
    try { await gateway.stop(); }
    finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const recoverInbound = gateway.recoverInbound.bind(gateway);
  t.mock.method(gateway, 'recoverInbound', async (signal, reason, ...args) => {
    const pass = { reason };
    passes.push(pass);
    const result = await recoverInbound(signal, reason, ...args);
    pass.aborted = signal.aborted;
    return result;
  });
  return { client, ...first, gateway, passes, secretFile, state, traffic,
    holdNextHistory() {
      const hold = holdHistory();
      holds.push(hold);
      historyQueue.push(hold);
      return hold;
    }
  };
}

function readiness({ gateway, state }) {
  return { started: gateway.started, transport: gateway.transportReady,
    binding: state.getBinding(channelId).readiness };
}

for (const order of ['ready before recovery settles', 'ready after recovery settles', 'no ready event']) {
  test(`startup disconnect with ${order}`, { timeout: 8000 }, async t => {
    const env = setup(t);
    const { client, entered, gateway, passes, release, secretFile, state, traffic } = env;
    const listenerNames = client.eventNames().slice().sort();
    const started = gateway.start(secretFile).then(() => 'resolved', error => error.message);
    await entered.promise;
    client.emit('shardDisconnect', {}, 0);
    assert.deepEqual(readiness(env), { started: false, transport: false, binding: READINESS.RECOVERING });
    if (order === 'ready before recovery settles') client.emit('shardReady', 0);
    release.resolve();
    const outcome = await started;
    const afterStart = readiness(env);
    if (order === 'ready after recovery settles') client.emit('shardReady', 0);
    await gateway.reconnectPromise;
    await gateway.consumer.waitForNativeWork();
    t.diagnostic(JSON.stringify({ outcome, afterStart, final: readiness(env), listeners: client.eventNames().slice().sort(),
      passes, traffic, message: state.getMessage('102')?.state ?? null }));
    assert.equal(outcome, 'resolved');
    assert.deepEqual(afterStart, { started: true, transport: false, binding: READINESS.RECOVERING });
    assert.deepEqual(client.eventNames().slice().sort(), listenerNames);
    if (order === 'no ready event') {
      assert.deepEqual(passes, [{ reason: 'startup', aborted: true }]);
      assert.deepEqual(traffic, { logins: 1, notices: 0, dispatches: 0, replies: 0 });
      assert.equal(state.getMessage('102'), null);
      return;
    }
    assert.deepEqual(passes, [{ reason: 'startup', aborted: true }, { reason: 'reconnect', aborted: false }]);
    assert.deepEqual(readiness(env), { started: true, transport: true, binding: READINESS.READY });
    await waitForCondition(() => state.listReceiptsOfKind(DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME).length === 1);
    assert.equal(state.getMessage('102')?.state, MESSAGE_STATES.REPLIED);
    assert.deepEqual(traffic, { logins: 1, notices: 1, dispatches: 1, replies: 1 });
  });
}

test('only the last connection completes recovery across repeated disconnects', { timeout: 8000 }, async t => {
  const env = setup(t);
  const { client, entered, gateway, passes, release, secretFile, state, traffic } = env;
  const starting = gateway.start(secretFile);
  await entered.promise;
  const second = env.holdNextHistory();
  for (let count = 0; count < 10; count += 1) client.emit('shardDisconnect', {}, 0);
  client.emit('shardReady', 0);
  release.resolve();
  await starting;
  assert.ok(gateway.reconnectPromise, 'early shard-ready queued recovery');
  await second.entered.promise;
  assert.equal(gateway.started, true);
  assert.equal(gateway.transportReady, false);
  assert.deepEqual(traffic, { logins: 1, notices: 0, dispatches: 0, replies: 0 });

  client.emit('shardDisconnect', {}, 0);
  client.emit('shardReady', 0);
  second.release.resolve();
  await gateway.reconnectPromise;
  await gateway.consumer.waitForNativeWork();
  await waitForCondition(() => state.listReceiptsOfKind(DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME).length === 1);
  assert.deepEqual(passes, [
    { reason: 'startup', aborted: true }, { reason: 'reconnect', aborted: true }, { reason: 'reconnect', aborted: false }
  ]);
  assert.deepEqual(readiness(env), { started: true, transport: true, binding: READINESS.READY });
  assert.equal(state.getMessage('102')?.state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(traffic, { logins: 1, notices: 1, dispatches: 1, replies: 1 });
});

test('concurrent starts share recovery and a successful start keeps its watcher', { timeout: 8000 }, async t => {
  const { client, entered, gateway, passes, release, secretFile, traffic } = setup(t);
  const starting = gateway.start(secretFile);
  await entered.promise;
  const joining = gateway.start(secretFile);
  client.emit('shardReady', 0);
  release.resolve();
  await Promise.all([starting, joining]);
  const watcher = gateway.acknowledgments;
  try {
    await gateway.start(secretFile);
    assert.equal(traffic.logins, 1);
    assert.equal(gateway.transportReady, true);
    assert.equal(gateway.acknowledgments, watcher);
    assert.deepEqual(passes, [{ reason: 'startup', aborted: false }]);
  } finally {
    if (gateway.acknowledgments !== watcher) await watcher.stop();
  }
});

test('start after stop refuses before login or writing to the store', { timeout: 8000 }, async t => {
  const env = setup(t);
  const { client, gateway, release, secretFile, state, traffic } = env;
  release.resolve();
  await gateway.start(secretFile);
  await gateway.stop();
  const writes = () => state.db.prepare('SELECT total_changes() AS changes').get().changes;
  const before = writes();
  const outcome = await gateway.start(secretFile).then(() => 'resolved', error => error.message);
  client.emit('shardDisconnect', {}, 0);
  t.diagnostic(JSON.stringify({ outcome, ...readiness(env), listeners: client.eventNames(), writes: writes() - before, traffic }));
  assert.match(outcome, /cannot be started again.*new Gateway/i);
  assert.equal(traffic.logins, 1);
  assert.equal(writes(), before);
  assert.deepEqual(readiness(env), { started: false, transport: false, binding: READINESS.READY });
  assert.deepEqual(client.eventNames(), []);
  assert.equal(gateway.acknowledgments, null);
  assert.equal(gateway.pendingHandoffRecoveryPollTimer, null);
});

test('a failed start followed by a failed stop still retires the Gateway', { timeout: 8000 }, async t => {
  const { client, gateway, secretFile, traffic } = setup(t);
  client.login = async () => { traffic.logins += 1; throw new Error('fixture login failed'); };
  await assert.rejects(gateway.start(secretFile), { message: 'fixture login failed' });
  const destroy = client.destroy;
  client.destroy = async () => { throw new Error('fixture destroy failed'); };
  try { await assert.rejects(gateway.stop(), { message: 'fixture destroy failed' }); }
  finally { client.destroy = destroy; }
  await assert.rejects(gateway.start(secretFile), /cannot be started again.*new Gateway/i);
  assert.equal(traffic.logins, 1);
  assert.deepEqual(client.eventNames(), []);
});
