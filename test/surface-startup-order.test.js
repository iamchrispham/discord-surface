const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setImmediate } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { DiscordGateway } = require('../src/discord');
const { CODEX_ID, fixture, discordMessage, historyPermissions } = require('./surface-fixtures');

function startupFixture(t, threaded, loginIds = ['2001']) {
  const { dir, state } = fixture();
  const parentId = '1000';
  const channelId = threaded ? '1100' : parentId;
  state.bind({ channelId: parentId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline(parentId, '100', 'fixture');
  state.markIntakeBoundary(parentId, 'ready');
  if (threaded) {
    state.enrollThread({ threadId: channelId, parentChannelId: parentId, guildId: 'guild-1', adoptionCutoff: '1100' }, state.getBinding(parentId));
    state.markThreadBoundary(channelId, 'ready');
  }
  const secret = path.join(dir, 'discord.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const parent = {
    id: parentId, guildId: 'guild-1', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => historyPermissions(), messages: { async fetch() { return { async react() {} }; } },
    async send() { return { id: 'fixture-reply' }; }
  };
  const channel = threaded ? {
    ...parent, id: channelId, type: ChannelType.PublicThread, parentId, isThread: () => true
  } : parent;
  const message = id => ({ ...discordMessage({ id, channelId }), channel });
  const dispatched = [];
  const firstObservation = Promise.withResolvers();
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot-1' },
    async login() { for (const id of loginIds) client.emit('messageCreate', message(id)); },
    async destroy() {},
    channels: { async fetch(id) {
      if (id === channelId && dispatched[0] === '2001') {
        await firstObservation.promise;
        await setImmediate();
      }
      return id === channelId ? channel : parent;
    } }
  });
  const history = [...new Set(['2001', '2002', ...loginIds])].map(message);
  const gateway = new DiscordGateway({
    state, client,
    async fetchHistory(target, { after }) {
      return target.id === channelId ? history.filter(item => BigInt(item.id) > BigInt(after || 0)) : [];
    },
    providers: { codex: {
      async dispatch(input) {
        dispatched.push(input.id);
        if (input.id === '2001' && !loginIds.includes('2003')) {
          client.emit('messageCreate', message('2003'));
          await setImmediate();
        }
        recordNativeAcknowledgment(state, { provider: 'codex', messageId: input.id, nativeId: input.nativeId, generation: input.generation });
        return { status: 'submitted' };
      },
      async observe(input) {
        if (input.id === '2001') firstObservation.resolve();
        return { text: 'fixture answer' };
      }
    } }
  });
  t.after(async () => {
    try { await gateway.stop(); }
    finally { state.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return { gateway, state, secret, dispatched };
}

for (const threaded of [false, true]) {
  const route = threaded ? 'thread' : 'channel';
  test(`startup dispatches ${route} history and live input once each in ID order`, { timeout: 8000 }, async t => {
    const { gateway, state, secret, dispatched } = startupFixture(t, threaded);
    await gateway.start(secret);
    assert.equal(state.getMessage('2001')?.state, 'accepted', 'login input also occurs in history');
    await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    await gateway.consumer.waitForNativeWork();
    assert.deepEqual(dispatched, ['2001', '2002', '2003']);
  });
}

test('startup dispatches the oldest recovered message first after newer messages arrive during login', { timeout: 8000 }, async t => {
  const { gateway, secret, dispatched } = startupFixture(t, false, ['2003', '2002']);
  await gateway.start(secret);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2002', '2003']);
});

test('startup retries an owner queue read failure before dispatching the queued live message', { timeout: 8000 }, async t => {
  const { gateway, state, secret, dispatched } = startupFixture(t, false);
  const listMessages = state.listMessagesInStates.bind(state);
  const locked = new Error('fixture database is locked');
  let recheck;
  let failed = false;
  const retry = gateway.recoveryHandoff.retry;
  t.mock.method(state, 'listMessagesInStates', (states, inputId) => {
    if (!failed && inputId === '2003' && dispatched.includes('2002')) {
      failed = true;
      throw locked;
    }
    return listMessages(states, inputId);
  });
  t.mock.method(gateway.recoveryHandoff, 'retry', (key, task, ...failure) => {
    if (key !== 'owner hold 2003') return retry(key, task, ...failure);
    assert.equal(failure[0], locked);
    recheck = task;
  });

  await gateway.start(secret);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.equal(state.getMessage('2003')?.state, 'accepted');
  assert.deepEqual(dispatched, ['2001', '2002']);
  assert.equal(typeof recheck, 'function', 'existing recovery hand-off owns the pending queue read');
  await recheck();
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2002', '2003']);
});
