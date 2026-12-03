const test = require('node:test');
const assert = require('node:assert/strict');
const { SurfaceState, MESSAGE_STATES, READINESS } = require('../src/state');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { ACK, recordNativeAcknowledgment } = require('../src/acknowledgment');
const { CODEX_ID, fixture, discordMessage, historyPermissions, waitForCondition, providers } = require('./surface-fixtures');

test('simulated: same native owner dispatches its next message while the prior ACK is pending', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  let ackStartedResolve;
  const ackStarted = new Promise(resolve => { ackStartedResolve = resolve; });
  let release;
  const priorAck = new Promise(resolve => { release = resolve; });
  const dispatches = [];
  const sends = [];
  const consumer = createSurfaceConsumer({
    state,
    providers: {
      codex: {
        async dispatch(message) { dispatches.push(message.id); return { status: 'submitted' }; },
        async observe(message) {
          recordNativeAcknowledgment(state, { provider: 'codex', messageId: message.id, nativeId: CODEX_ID, generation: 1 });
          return { text: `answer-${message.id}` };
        }
      }
    },
    prepareReply: messageId => {
      if (messageId !== '101') return null;
      ackStartedResolve();
      return priorAck;
    },
    sendTransportReceipt: async () => ({ id: 'receipt' }),
    sendReply: async (_message, reply) => { sends.push(reply.id); return { id: `sent-${reply.id}` }; }
  });
  const first = consumer.handleMessage(discordMessage({ id: '101', channelId: 'channel-codex' }));
  await ackStarted;
  const second = consumer.handleMessage(discordMessage({ id: '102', channelId: 'channel-codex' }));
  await waitForCondition(() => dispatches.includes('102'));
  const secondResult = await second;
  assert.equal(secondResult.message.state, MESSAGE_STATES.REPLIED);
  assert.equal(state.getMessage('101').state, MESSAGE_STATES.REPLY_READY);
  assert.deepEqual(dispatches, ['101', '102']);
  release();
  const firstResult = await first;
  assert.equal(firstResult.message.state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(sends, ['102', '101']);
  await consumer.waitForReceipts();
  state.close();
});

test('simulated: readiness recovery releases a terminal owner blocker before a queued message is replayed', async () => {
  const { dir, state } = fixture();
  const binding = state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  const firstId = '103';
  const secondId = '104';
  const dispatches = [];
  let releaseFirst;
  const firstReply = new Promise(resolve => { releaseFirst = resolve; });
  const consumer = createSurfaceConsumer({
    state,
    providers: {
      codex: {
        async dispatch(message) {
          dispatches.push(message.id);
          return { status: 'submitted' };
        },
        async observe(message) {
          return message.id === firstId ? firstReply : { text: 'second answer' };
        }
      }
    },
    sendTransportReceipt: async () => ({ id: 'transport-receipt' }),
    sendReply: async (_message, reply) => ({ id: `reply-${reply.id}` })
  });

  const first = consumer.handleMessage(discordMessage({ id: firstId, channelId: binding.channelId }));
  await waitForCondition(() => dispatches.includes(firstId));
  const second = consumer.handleMessage(discordMessage({ id: secondId, channelId: binding.channelId }));
  await new Promise(resolve => setImmediate(resolve));
  state.setBindingReadiness(binding.channelId, READINESS.UNAVAILABLE, 'Claude Monitor stopped', binding);
  releaseFirst({ text: 'first answer' });
  await waitForCondition(() => state.getMessage(firstId).state === MESSAGE_STATES.REPLIED);
  assert.deepEqual(dispatches, [firstId]);
  assert.equal(state.getMessage(secondId).state, MESSAGE_STATES.ACCEPTED);

  const recoveredBinding = state.setBindingReadiness(binding.channelId, READINESS.READY, 'Claude Monitor recovered', state.getBinding(binding.channelId));
  assert.equal(recoveredBinding.readiness, READINESS.READY);
  await consumer.handleStoredMessage(state.getMessage(secondId));
  await waitForCondition(() => dispatches.includes(secondId));
  await second;
  assert.equal(state.getMessage(secondId).state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(dispatches, [firstId, secondId]);
  await first;
  await consumer.waitForReceipts();
  state.close();
});

test('simulated: current native ACK releases a queued owner before the first reply', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  const firstId = '105';
  const secondId = '106';
  const dispatches = [];
  const observations = [];
  const replies = [];
  let consumer;
  let dispatchStartedResolve;
  let releaseAckGate;
  let releaseDispatch;
  let firstObserveResolve;
  const dispatchStarted = new Promise(resolve => { dispatchStartedResolve = resolve; });
  const ackGate = new Promise(resolve => { releaseAckGate = resolve; });
  const dispatchGate = new Promise(resolve => { releaseDispatch = resolve; });
  const firstReply = new Promise(resolve => { firstObserveResolve = resolve; });
  consumer = createSurfaceConsumer({
    state,
    providers: {
      codex: {
        async dispatch(message) {
          dispatches.push(message.id);
          if (message.id === firstId) {
            dispatchStartedResolve();
            await ackGate;
            recordNativeAcknowledgment(state, { messageId: firstId, nativeId: CODEX_ID, generation: 1, provider: 'codex' });
            assert.equal(consumer.releaseAcknowledged(firstId), true);
            await dispatchGate;
            return { status: 'not_submitted', error: new Error('fixture outcome after native acknowledgment') };
          }
          return { status: 'submitted' };
        },
        async observe(message) {
          observations.push(message.id);
          if (message.id === firstId) return firstReply;
          return { text: 'second native answer' };
        }
      }
    },
    sendTransportReceipt: async () => ({ id: 'transport-receipt' }),
    sendReply: async (message, reply) => {
      replies.push({ messageId: message.id, nativeId: reply.nativeId, generation: reply.generation, text: reply.replyText });
      return { id: `reply-${replies.length}` };
    }
  });

  const first = consumer.handleMessage(discordMessage({ id: firstId, channelId: 'channel-codex' }));
  await dispatchStarted;
  const second = consumer.handleMessage(discordMessage({ id: secondId, channelId: 'channel-codex' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(dispatches, [firstId]);
  releaseAckGate();
  await waitForCondition(() => dispatches.includes(secondId));
  const secondResult = await second;
  assert.equal(secondResult.message.state, MESSAGE_STATES.REPLIED);
  assert.equal(state.getMessage(firstId).state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(dispatches, [firstId, secondId]);
  assert.deepEqual(observations, [secondId]);
  assert.deepEqual(replies, [{ messageId: secondId, nativeId: CODEX_ID, generation: 1, text: 'second native answer' }]);
  releaseDispatch();
  await waitForCondition(() => observations.includes(firstId));
  firstObserveResolve({ text: 'first native answer' });
  const firstResult = await first;
  assert.equal(firstResult.message.state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(replies, [
    { messageId: secondId, nativeId: CODEX_ID, generation: 1, text: 'second native answer' },
    { messageId: firstId, nativeId: CODEX_ID, generation: 1, text: 'first native answer' }
  ]);
  const acknowledgment = state.listReceipts().find(row => row.discord_id === firstId && row.kind === ACK.RECEIVED);
  assert.equal(JSON.parse(acknowledgment.detail).source, 'explicit-native-ack');
  await consumer.waitForReceipts();
  state.close();
});

test('simulated: restart releases persisted native ACK before same-owner successor', async () => {
  const { dir, db, state: initial } = fixture();
  const firstId = '107';
  const secondId = '108';
  initial.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  initial.acceptDiscordMessage({ id: firstId, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'first' });
  await new Promise(resolve => setTimeout(resolve, 2));
  initial.acceptDiscordMessage({ id: secondId, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'second' });
  initial.claimDispatch(firstId);
  initial.markSubmitted(firstId);
  recordNativeAcknowledgment(initial, { messageId: firstId, nativeId: CODEX_ID, generation: 1, provider: 'codex' });
  initial.close();

  const state = new SurfaceState(db);
  state.recoverAfterRestart();
  const dispatches = [];
  const observations = [];
  const replies = [];
  let releaseFirst;
  const firstReply = new Promise(resolve => { releaseFirst = resolve; });
  const channel = {
    permissionsFor: () => historyPermissions(),
    messages: { fetch: async () => ({ react: async () => {} }) },
    async send(payload) {
      if (payload.content !== 'Receipt: saved for this conductor.' && payload.content !== 'Receipt: saved. Delivery was paused when this receipt was prepared.') {
        const source = state.listMessages().find(message => message.replyText === payload.content);
        replies.push({ messageId: source?.id, nativeId: source?.nativeId, generation: source?.generation, text: payload.content });
      }
      return { id: `reply-${replies.length}` };
    }
  };
  const gateway = new DiscordGateway({
    state,
    client: { user: { id: 'bot-1' }, on() {}, off() {}, channels: { fetch: async () => channel }, async destroy() {} },
    providers: {
      codex: {
        async dispatch(message) {
          dispatches.push(message.id);
          return { status: 'submitted' };
        },
        async observe(message) {
          observations.push(message.id);
          if (message.id === firstId) return firstReply;
          return { text: 'second restart answer' };
        }
      }
    }
  });
  gateway.ready = true;
  const recovery = gateway.reconcilePending(new Date(Date.now() + 1).toISOString());
  await waitForCondition(() => observations.includes(firstId) && observations.includes(secondId));
  await recovery;
  await waitForCondition(() => state.getMessage(secondId).state === MESSAGE_STATES.REPLIED);
  assert.deepEqual(dispatches, [secondId]);
  assert.deepEqual(observations, [firstId, secondId]);
  assert.equal(state.getMessage(firstId).state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(replies, [{ messageId: secondId, nativeId: CODEX_ID, generation: 1, text: 'second restart answer' }]);
  releaseFirst({ text: 'first restart answer' });
  await waitForCondition(() => state.getMessage(firstId).state === MESSAGE_STATES.REPLIED);
  assert.deepEqual(replies, [
    { messageId: secondId, nativeId: CODEX_ID, generation: 1, text: 'second restart answer' },
    { messageId: firstId, nativeId: CODEX_ID, generation: 1, text: 'first restart answer' }
  ]);
  await gateway.stop();
  state.close();
});

test('a queued owner entry whose abort read fails still resolves stopped and keeps the process running', async t => {
  const { createOwnerAdmission } = require('../src/discord/owner-admission');
  const message = id => ({ id, provider: 'codex', nativeId: CODEX_ID, channelId: 'channel-1', state: MESSAGE_STATES.ACCEPTED, createdAt: `2026-12-03T00:00:0${id}Z` });
  const messages = new Map([['1', message('1')], ['2', message('2')]]);
  let locked = false;
  const state = {
    getMessage(id) {
      if (locked) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
      return messages.get(id) || null;
    },
    getMessageRowId: id => Number(id),
    listMessagesInStates: () => [],
    getMessageRoute: () => ({ ready: true }),
    getBinding: () => null,
    hasNativeAcknowledgment: () => false
  };
  const admission = createOwnerAdmission({ state, compareDiscordIds: (left, right) => Number(left) - Number(right) });
  admission.enqueueOwnerWork(messages.get('1'), null, () => new Promise(() => {}));
  const controller = new AbortController();
  const queued = admission.enqueueOwnerWork(messages.get('2'), controller.signal, () => assert.fail('a cancelled entry must not start'));
  const written = [];
  t.mock.method(process.stderr, 'write', chunk => { written.push(String(chunk)); return true; });
  locked = true;
  controller.abort();
  locked = false;
  let settled = null;
  queued.then(result => { settled = result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(settled, { status: 'stopped', message: null }, 'the queued caller must see a result, not hang');
  assert.match(written.join(''), /queued owner work abort callback failed: database is locked/);
});

test('shutdown settles every queued owner entry when the database read fails', async t => {
  const { createOwnerAdmission } = require('../src/discord/owner-admission');
  const message = id => ({ id, provider: 'codex', nativeId: CODEX_ID, channelId: 'channel-1', state: MESSAGE_STATES.ACCEPTED, createdAt: `2026-12-03T00:00:0${id}Z` });
  const messages = new Map(['1', '2', '3'].map(id => [id, message(id)]));
  let locked = false;
  const state = {
    getMessage(id) {
      if (locked) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      return messages.get(id) || null;
    },
    getMessageRowId: id => Number(id),
    listMessagesInStates: () => [],
    getMessageRoute: () => ({ ready: true }),
    getBinding: () => null,
    hasNativeAcknowledgment: () => false
  };
  const admission = createOwnerAdmission({ state, compareDiscordIds: (left, right) => Number(left) - Number(right) });
  admission.enqueueOwnerWork(messages.get('1'), null, () => new Promise(() => {}));
  const results = {};
  for (const id of ['2', '3']) {
    admission.enqueueOwnerWork(messages.get(id), null, () => assert.fail('a cancelled entry must not start'))
      .then(result => { results[id] = result.status; });
  }
  t.mock.method(process.stderr, 'write', () => true);
  locked = true;
  let thrown = null;
  try { admission.abortNativeWork(); } catch (error) { thrown = error.message; }
  locked = false;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ thrown, results }, { thrown: null, results: { 2: 'stopped', 3: 'stopped' } });
});
