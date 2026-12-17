'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { REST, Routes } = require('discord.js');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { stateTableFixture, THREAD, ROUTES } = require('./helpers/thread-retry-state-fixture');
const { CODEX_ID, fixture: surfaceFixture, discordMessage, waitForCondition } = require('./surface-fixtures');
const { createSurfaceConsumer } = require('../src/discord');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { splitReply } = require('../src/reply-text');

const LONG = 'first reply beginning. '.repeat(88) + 'first reply ending. '.repeat(88);
const PARTS = splitReply(LONG);
assert.equal(PARTS.length, 2);
const label = content => PARTS.includes(content) ? `101.${PARTS.indexOf(content) + 1}` : content;
const DURING = 'during the parts';
const QUEUED = 'queued before the parts';
const reachedReply = (state, id) => ['reply_ready', 'replying', 'replied'].includes(state.getMessage(id)?.state);

// Simulated Discord HTTP through the SDK's own per-channel request queue. The first part's response is held until
// released, and a part listed in `failing` is refused with a 400.
function heldTransport(channel, { failing = [] } = {}) {
  const firstSent = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const requests = [];
  const posted = [];
  const rest = new REST({
    api: 'https://fixture.invalid',
    retries: 0,
    async makeRequest(url, request) {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      const item = label(JSON.parse(request.body).content);
      requests.push(item);
      if (item === '101.1') {
        firstSent.resolve();
        await releaseFirst.promise;
      }
      if (failing.includes(item)) return Response.json({ message: 'Invalid Form Body', code: 50035 }, { status: 400 });
      posted.push(item);
      return Response.json({ id: String(500 + requests.length) });
    }
  }).setToken('fixture');
  channel.send = body => rest.post(Routes.channelMessages(channel.id.padStart(18, '1')), { body });
  return { requests, posted, firstSent: firstSent.promise, releaseFirst: () => releaseFirst.resolve() };
}

// 102 reaches its reply while 101's first part is still unanswered, then the part is answered.
async function liveScenario(t, channelId, timing, failing = []) {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  assert.equal(f.state.getMessageRoute(channelId).ready, true);
  f.enableDelivery();
  const transport = heldTransport(f.channels.get(channelId), { failing });
  const firstDispatch = Promise.withResolvers();
  const allowFirstDispatch = Promise.withResolvers();
  const provider = f.gateway.providers.codex;
  const dispatch = provider.dispatch;
  provider.dispatch = async (message, ...args) => {
    if (message.id === '101' && timing === QUEUED) {
      firstDispatch.resolve();
      await allowFirstDispatch.promise;
    }
    return dispatch(message, ...args);
  };
  provider.observe = async message => ({ text: message.id === '101' ? LONG : 'answer 102' });
  const receive = id => f.gateway.boundMessage(f.message(id, channelId));
  try {
    receive('101');
    if (timing === QUEUED) {
      await firstDispatch.promise;
      receive('102');
      await nextTurn();
      assert.equal(f.state.getMessage('102')?.state, 'accepted');
      allowFirstDispatch.resolve();
    }
    await transport.firstSent;
    if (timing === DURING) {
      assert.equal(f.state.getMessage('102'), null);
      receive('102');
    }
    await waitForCondition(() => reachedReply(f.state, '102'), 3000);
    await nextTurn();
  } finally {
    allowFirstDispatch.resolve();
    transport.releaseFirst();
  }
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  return { f, transport };
}

for (const [route, channelId] of [['thread', '2000'], ['channel', '1000']]) {
  for (const timing of [DURING, QUEUED]) {
    test(`live path, ready ${route}: a second message ${timing} posts after both parts of the first reply`, { timeout: 8000 }, async t => {
      const { f, transport } = await liveScenario(t, channelId, timing);
      assert.deepEqual(transport.requests, ['101.1', '101.2', 'answer 102']);
      assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 102']);
      assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
      assert.deepEqual(['101', '102'].map(id => f.state.getMessage(id).state), ['replied', 'replied']);
    });
  }

  test(`live path, ready ${route}: a reply refused between its parts releases the next reply`, { timeout: 8000 }, async t => {
    const { f, transport } = await liveScenario(t, channelId, DURING, ['101.2']);
    assert.deepEqual(transport.requests, ['101.1', '101.2', 'answer 102']);
    assert.deepEqual(transport.posted, ['101.1', 'answer 102']);
    assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
    assert.deepEqual(['101', '102'].map(id => f.state.getMessage(id).state), ['reply_failed', 'replied']);
  });
}

test('live path: a reply on another route of the same session does not wait for the parts', { timeout: 8000 }, async t => {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  f.enableDelivery();
  const channel = heldTransport(f.channels.get('1000'));
  const thread = heldTransport(f.channels.get('2000'));
  f.gateway.providers.codex.observe = async message => ({ text: message.id === '101' ? LONG : 'answer 102' });
  try {
    f.gateway.boundMessage(f.message('101', '1000'));
    await channel.firstSent;
    f.gateway.boundMessage(f.message('102', '2000'));
    await waitForCondition(() => f.state.getMessage('102')?.state === 'replied', 3000);
    assert.deepEqual(channel.requests, ['101.1']);
  } finally {
    channel.releaseFirst();
  }
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual([channel.posted, thread.posted], [['101.1', '101.2'], ['answer 102']]);
  assert.deepEqual(['101', '102'].map(id => f.state.getMessage(id).state), ['replied', 'replied']);
});

async function retryUntil(h, predicate) {
  for (let turn = 0; turn < 100 && !predicate(); turn += 1) await h.advance(1);
  assert.ok(predicate(), 'the retry did not reach the expected state');
}

// The retry pass answers 101 on a thread whose lookup failed; 102 arrives live and reaches its reply while 101's first
// part is unanswered.
async function retryScenario(t, timing, { predecessor } = {}) {
  const h = await stateTableFixture(t, ROUTES[0], ['101'], { predecessor, firstText: LONG });
  const transport = heldTransport(h.f.channels.get(THREAD));
  const answer = timing === QUEUED ? h.holdAnswer('101') : null;
  const receive = id => h.f.gateway.boundMessage(h.f.message(id, THREAD));
  try {
    await h.runDue();
    if (answer) {
      await answer.started;
      receive('102');
      await h.advance(1);
      assert.equal(h.f.state.getMessage('102')?.state, 'accepted');
      answer.release();
    }
    await transport.firstSent;
    if (!answer) receive('102');
    await retryUntil(h, () => reachedReply(h.f.state, '102'));
  } finally {
    answer?.release();
    transport.releaseFirst();
  }
  await h.advance(1);
  await h.drain();
  await h.f.gateway.consumer.waitForNativeWork();
  return { h, transport };
}

for (const timing of [DURING, QUEUED]) {
  test(`timed thread retry: a live message ${timing} posts after both parts of the retried reply`, { timeout: 8000 }, async t => {
    const { h, transport } = await retryScenario(t, timing);
    assert.deepEqual(transport.requests, ['101.1', '101.2', 'answer 102']);
    assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 102']);
    assert.deepEqual(h.f.dispatched.map(message => message.id), ['101', '102']);
    assert.deepEqual(['101', '102'].map(id => h.f.state.getMessage(id).state), ['replied', 'replied']);
  });
}

test('timed thread retry: a live message during the parts of a stored reply the retry posts comes after its last part', { timeout: 8000 }, async t => {
  const predecessor = async ({ f, first }) => {
    const binding = f.state.getBinding('1000');
    assert.equal(f.state.claimDispatch(first).claimed, true);
    f.state.markSubmitted(first);
    f.state.recordNativeReply({ provider: 'codex', messageId: first, nativeId: binding.nativeId, generation: binding.generation, text: LONG });
    assert.equal(f.state.getMessage(first).state, 'reply_ready');
  };
  const { h, transport } = await retryScenario(t, DURING, { predecessor });
  assert.deepEqual(transport.requests, ['101.1', '101.2', 'answer 102']);
  assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 102']);
  assert.deepEqual(h.f.dispatched.map(message => message.id), ['102']);
  assert.deepEqual(['101', '102'].map(id => h.f.state.getMessage(id).state), ['replied', 'replied']);
});

// 101's native acknowledgment releases the session queue while 101 is still being answered, so 102 goes out first and
// its answer is ready while 101's first part is still being posted.
async function acknowledgedSuccessor(t) {
  const { dir, state } = surfaceFixture();
  t.after(() => state.close());
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir },
    { intakeCutoff: '100' });
  const dispatches = [];
  const sends = [];
  const firstAnswer = Promise.withResolvers();
  const firstPartStarted = Promise.withResolvers();
  const releaseFirstPart = Promise.withResolvers();
  t.after(() => { firstAnswer.resolve({ text: LONG }); releaseFirstPart.resolve(); });
  const consumer = createSurfaceConsumer({
    state,
    providers: {
      codex: {
        async dispatch(message) {
          dispatches.push(message.id);
          recordNativeAcknowledgment(state, { provider: 'codex', messageId: message.id, nativeId: CODEX_ID, generation: 1 });
          return { status: 'submitted' };
        },
        async observe(message) {
          if (message.id === '101') return firstAnswer.promise;
          await firstPartStarted.promise;
          return { text: 'answer 102' };
        }
      }
    },
    sendTransportReceipt: async () => ({ id: 'receipt' }),
    sendReply: async (_message, reply) => {
      const item = label(reply.replyText);
      sends.push(item);
      if (item === '101.1') {
        firstPartStarted.resolve();
        await releaseFirstPart.promise;
      }
      return { id: `sent-${sends.length}` };
    }
  });
  t.after(() => consumer.waitForReceipts());
  const receive = id => consumer.handleMessage(discordMessage({ id, channelId: 'channel-codex' }));
  const first = receive('101');
  await waitForCondition(() => state.getMessage('101')?.state === 'submitted', 3000);
  const second = receive('102');
  await waitForCondition(() => state.getMessage('102')?.state === 'accepted', 3000);
  assert.equal(consumer.releaseAcknowledged('101'), true);
  await waitForCondition(() => dispatches.includes('102'), 3000);
  firstAnswer.resolve({ text: LONG });
  await firstPartStarted.promise;
  await waitForCondition(() => reachedReply(state, '102'), 3000);
  await nextTurn();
  await nextTurn();
  return { state, consumer, sends, first, second, releaseFirstPart: () => releaseFirstPart.resolve() };
}

test('a reply ready while an earlier reply on its route is posting waits for that reply\'s last part', { timeout: 8000 }, async t => {
  const { state, sends, first, second, releaseFirstPart } = await acknowledgedSuccessor(t);
  const whileFirstPartPending = [...sends];
  releaseFirstPart();
  await Promise.all([first, second]);
  assert.deepEqual(sends, ['101.1', '101.2', 'answer 102']);
  assert.deepEqual(whileFirstPartPending, ['101.1']);
  assert.deepEqual(['101', '102'].map(id => state.getMessage(id).state), ['replied', 'replied']);
});

test('a waiting reply stopped before the reply ahead ends posts nothing and stays ready for recovery', { timeout: 8000 }, async t => {
  const { state, consumer, sends, first, second, releaseFirstPart } = await acknowledgedSuccessor(t);
  consumer.abortNativeWork();
  releaseFirstPart();
  await Promise.all([first, second]);
  assert.deepEqual(sends, ['101.1']);
  assert.equal(state.getMessage('102').state, 'reply_ready');
});
