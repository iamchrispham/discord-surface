'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { REST, Routes } = require('discord.js');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { stateTableFixture, THREAD, ROUTES } = require('./helpers/thread-retry-state-fixture');
const { CODEX_ID, fixture: surfaceFixture, discordMessage, waitForCondition } = require('./surface-fixtures');
const { createSurfaceConsumer } = require('../src/discord');
const { SurfaceState } = require('../src/state');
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
// released, so is the second answer's with `holdAnswer`, and a part listed in `failing` is refused with a 400. In
// `failWith`, a status answers that item with it, and `timeout` leaves it unanswered until the SDK's request deadline.
function heldTransport(channel, { failing = [], holdAnswer = false, failWith = {}, timeoutMs } = {}) {
  const firstSent = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releaseAnswer = Promise.withResolvers();
  const requests = [];
  const posted = [];
  const rest = new REST({
    api: 'https://fixture.invalid',
    retries: 0,
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
    async makeRequest(url, request) {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      const item = label(JSON.parse(request.body).content);
      requests.push(item);
      if (item === '101.1') {
        firstSent.resolve();
        await releaseFirst.promise;
      }
      if (item === 'answer 102' && holdAnswer) await releaseAnswer.promise;
      if (failWith[item] === 'timeout') {
        await new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      }
      if (typeof failWith[item] === 'number') return Response.json({ message: 'Service Unavailable', code: 0 }, { status: failWith[item] });
      if (failing.includes(item)) return Response.json({ message: 'Invalid Form Body', code: 50035 }, { status: 400 });
      posted.push(item);
      return Response.json({ id: String(500 + requests.length) });
    }
  }).setToken('fixture');
  channel.send = body => rest.post(Routes.channelMessages(channel.id.padStart(18, '1')), { body });
  return {
    requests, posted, firstSent: firstSent.promise,
    releaseFirst: () => releaseFirst.resolve(), releaseAnswer: () => releaseAnswer.resolve()
  };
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

const startAgain = (state, consumer, signal = new AbortController().signal) => consumer.deliverReply(
  discordMessage({ id: '102', channelId: 'channel-codex' }), { status: 'reply_ready', message: state.getMessage('102') }, signal);

test('a second start of a waiting reply leaves it to the delivery that queued it', { timeout: 8000 }, async t => {
  const { state, consumer, sends, first, second, releaseFirstPart } = await acknowledgedSuccessor(t);
  const again = await Promise.race([startAgain(state, consumer), nextTurn().then(() => 'still waiting')]);
  releaseFirstPart();
  await Promise.all([first, second]);
  assert.equal(again.message?.state, 'reply_ready');
  assert.deepEqual(sends, ['101.1', '101.2', 'answer 102']);
  assert.equal(state.getMessage('102').state, 'replied');
});

test('a waiting reply whose delivery was stopped is posted by the next start, after the reply ahead', { timeout: 8000 }, async t => {
  const { state, consumer, sends, first, second, releaseFirstPart } = await acknowledgedSuccessor(t);
  consumer.abortNativeWork();
  const takeover = startAgain(state, consumer);
  releaseFirstPart();
  await Promise.all([first, second, takeover]);
  assert.deepEqual(sends, ['101.1', 'answer 102']);
  assert.equal(state.getMessage('102').state, 'replied');
});

const replyOutcomes = (state, id) => state.db.prepare("SELECT kind FROM receipts WHERE discord_id=? AND kind LIKE 'reply-%' ORDER BY id")
  .all(id).map(row => row.kind);

async function turnsUntil(predicate) {
  for (let turn = 0; turn < 200 && !predicate(); turn += 1) await nextTurn();
  assert.ok(predicate(), 'the expected state was not reached');
}

async function within(ms, predicate) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
}

// Another store handle records the agent's answer, as a native completion does, and the acknowledgment watcher then
// hands the ready reply to recovery.
async function storeReply(f, id, text) {
  await waitForCondition(() => f.state.getMessage(id)?.state === 'submitted');
  const binding = f.state.getBinding('1000');
  const writer = new SurfaceState(f.state.dbPath);
  try { writer.recordNativeReply({ provider: 'codex', nativeId: binding.nativeId, generation: binding.generation, messageId: id, text }); }
  finally { writer.close(); }
  await f.gateway.acknowledgments.drain();
}

function watchUnhandledRejections(t) {
  const reasons = [];
  const note = reason => reasons.push(reason);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  return reasons;
}

// 102 waits behind 101's held first part, and the acknowledgment watcher starts recovery for 102 as well. A disconnect
// or the recovery deadline while 102 posts must leave it to its own delivery.
for (const [route, channelId] of [['thread', '2000'], ['channel', '1000']]) {
  for (const stop of ['disconnect', 'recovery deadline']) {
    test(`${route}: a waiting reply has one deliverer, so a ${stop} while it posts records no unknown outcome`, { timeout: 8000 }, async t => {
      const f = fixture(t);
      await f.gateway.start(f.secret);
      f.enableDelivery();
      const transport = heldTransport(f.channels.get(channelId), { holdAnswer: true });
      f.gateway.providers.codex.observe = async message => ({ text: message.id === '101' ? LONG : 'answer 102' });
      const replyState = () => f.state.getMessage('102')?.state;
      if (stop === 'recovery deadline') t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      let whilePosting;
      try {
        f.gateway.boundMessage(f.message('101', channelId));
        await turnsUntil(() => transport.requests.includes('101.1'));
        f.gateway.boundMessage(f.message('102', channelId));
        await turnsUntil(() => replyState() === 'reply_ready');
        await f.gateway.acknowledgments.drain();
        await nextTurn();
        transport.releaseFirst();
        await turnsUntil(() => transport.requests.includes('answer 102'));
        assert.equal(replyState(), 'replying');
        if (stop === 'disconnect') f.gateway.pauseConnection('fixture disconnect');
        else t.mock.timers.tick(f.gateway.recoveryTimeoutMs + 10);
        await nextTurn();
        whilePosting = replyState();
      } finally {
        transport.releaseFirst();
        transport.releaseAnswer();
        if (stop === 'recovery deadline') t.mock.timers.reset();
      }
      await f.gateway.consumer.waitForNativeWork();
      await Promise.allSettled([...f.gateway.inFlight]);
      assert.equal(whilePosting, 'replying');
      assert.equal(replyState(), 'replied');
      assert.equal(replyOutcomes(f.state, '102').includes('reply-unknown'), false);
      assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 102']);
    });
  }
}

// 101's first part is held on one route while 102 waits behind it, and a reply stored for 103 on the other route is
// picked up by the acknowledgment watcher. With `storedSecond`, 102's reply is stored too, so recovery is the one
// delivering it.
async function otherRouteScenario(t, channelId, otherId, { storedSecond = false } = {}) {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  f.enableDelivery();
  const transport = heldTransport(f.channels.get(channelId));
  const other = heldTransport(f.channels.get(otherId));
  const observing = Promise.withResolvers();
  const stored = new Set(storedSecond ? ['102', '103'] : ['103']);
  f.gateway.providers.codex.observe = async message => stored.has(message.id)
    ? observing.promise : { text: message.id === '101' ? LONG : 'answer 102' };
  let held;
  try {
    f.gateway.boundMessage(f.message('101', channelId));
    await transport.firstSent;
    f.gateway.boundMessage(f.message('102', channelId));
    if (storedSecond) await storeReply(f, '102', 'answer 102');
    await waitForCondition(() => f.state.getMessage('102')?.state === 'reply_ready', 3000);
    await f.gateway.acknowledgments.drain();
    await nextTurn();
    f.gateway.boundMessage(f.message('103', otherId));
    await storeReply(f, '103', 'stored answer 103');
    await within(2000, () => other.posted.length > 0);
    held = { first: [...transport.requests], other: [...other.posted] };
  } finally {
    transport.releaseFirst();
    observing.resolve({ stopped: true });
  }
  await f.gateway.consumer.waitForNativeWork();
  await Promise.allSettled([...f.gateway.inFlight]);
  await within(3000, () => ['101', '102', '103'].every(id => f.state.getMessage(id)?.state === 'replied'));
  return { f, transport, other, held };
}

for (const [route, channelId, otherId] of [['thread', '2000', '1000'], ['channel', '1000', '2000']]) {
  for (const storedSecond of [false, true]) {
    const waiting = storedSecond ? 'recovery\'s own reply waits behind the parts' : 'a second start of the waiting reply is left alone';
    test(`${route}: a stored reply on the other route posts during the parts while ${waiting}`, { timeout: 8000 }, async t => {
      const { f, transport, other, held } = await otherRouteScenario(t, channelId, otherId, { storedSecond });
      assert.deepEqual(held, { first: ['101.1'], other: ['stored answer 103'] });
      assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 102']);
      assert.deepEqual(other.posted, ['stored answer 103']);
      assert.deepEqual(['101', '102', '103'].map(id => f.state.getMessage(id).state), ['replied', 'replied', 'replied']);
    });
  }
}

// On one route, 101's first part is held, 102 is ready behind it and 103 behind 102, and 102's send fails. With `stored`,
// 102's reply is stored, so recovery starts its delivery outside the pass. A later full recovery pass runs at the end.
async function failedSendScenario(t, { failure, stored, beforeRelease = () => {} }) {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  f.enableDelivery();
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  const unhandled = watchUnhandledRejections(t);
  const transport = heldTransport(f.channels.get('1000'),
    { failWith: { 'answer 102': failure }, timeoutMs: failure === 'timeout' ? 100 : undefined });
  const observing = Promise.withResolvers();
  f.gateway.providers.codex.observe = async message => stored && message.id === '102'
    ? observing.promise : { text: message.id === '101' ? LONG : `answer ${message.id}` };
  const replyState = id => f.state.getMessage(id)?.state;
  try {
    f.gateway.boundMessage(f.message('101', '1000'));
    await transport.firstSent;
    f.gateway.boundMessage(f.message('102', '1000'));
    if (stored) await storeReply(f, '102', 'answer 102');
    await waitForCondition(() => replyState('102') === 'reply_ready', 3000);
    await f.gateway.acknowledgments.drain();
    await nextTurn();
    await within(2000, () => !f.gateway.recoveryPromise);
    f.gateway.boundMessage(f.message('103', '1000'));
    await waitForCondition(() => replyState('103') === 'reply_ready', 3000);
    beforeRelease(f);
    transport.releaseFirst();
    await within(3000, () => replyState('103') === 'replied');
  } finally {
    transport.releaseFirst();
    observing.resolve({ stopped: true });
  }
  await f.gateway.consumer.waitForNativeWork();
  await Promise.allSettled([...f.gateway.inFlight]);
  await f.gateway.recoveryHandoff.idle();
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await Promise.allSettled([...f.gateway.inFlight]);
  return { f, transport, logs, unhandled, replyState };
}

for (const failure of [503, 'timeout']) {
  for (const stored of [false, true]) {
    const start = stored ? 'recovery starts outside the pass' : 'the live path starts';
    test(`a reply ${start} whose send gets ${failure === 'timeout' ? 'no answer before the request deadline' : 'a 503'} is recorded unknown, releases the reply behind it and is not sent again`, { timeout: 8000 }, async t => {
      const { transport, unhandled, replyState } = await failedSendScenario(t, { failure, stored });
      assert.equal(replyState('102'), 'reply_unknown');
      assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 103']);
      assert.equal(transport.requests.filter(item => item === 'answer 102').length, 1);
      assert.equal(replyState('103'), 'replied');
      assert.deepEqual(unhandled, []);
    });
  }
}

test('a reply recovery starts outside the pass whose failed send cannot be recorded goes to the recovery hand-off', { timeout: 8000 }, async t => {
  const { transport, logs, unhandled, replyState } = await failedSendScenario(t, {
    failure: 503,
    stored: true,
    beforeRelease: f => {
      const recordFailure = f.state.markReplyFailure.bind(f.state);
      let refused = false;
      t.mock.method(f.state, 'markReplyFailure', (id, ...rest) => {
        if (id !== '102' || refused) return recordFailure(id, ...rest);
        refused = true;
        throw new Error('database is locked');
      });
    }
  });
  assert.deepEqual(unhandled, []);
  assert.deepEqual(logs.filter(line => line.includes('queued reply 102')).map(line => line.replace(/ after .*/, '')), [
    'recovery hand-off for queued reply 102 failed: database is locked',
    'recovery hand-off for queued reply 102 recovered'
  ]);
  assert.equal(replyState('102'), 'reply_unknown');
  assert.equal(transport.requests.filter(item => item === 'answer 102').length, 1);
  assert.deepEqual(transport.posted, ['101.1', '101.2', 'answer 103']);
  assert.equal(replyState('103'), 'replied');
});

test('a reply recovery started outside the pass that is waiting at gateway stop posts nothing, then posts once after restart', { timeout: 8000 }, async t => {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  f.enableDelivery();
  const unhandled = watchUnhandledRejections(t);
  const transport = heldTransport(f.channels.get('1000'));
  const observing = Promise.withResolvers();
  f.gateway.providers.codex.observe = async message => message.id === '102'
    ? observing.promise : { text: message.id === '101' ? LONG : 'answer 102' };
  let afterStop;
  try {
    f.gateway.boundMessage(f.message('101', '1000'));
    await transport.firstSent;
    f.gateway.boundMessage(f.message('102', '1000'));
    await storeReply(f, '102', 'answer 102');
    await waitForCondition(() => f.state.getMessage('102')?.state === 'reply_ready', 3000);
    await nextTurn();
    await within(2000, () => !f.gateway.recoveryPromise);
    const requested = transport.requests.length;
    observing.resolve({ stopped: true });
    const stopping = f.gateway.stop();
    await nextTurn();
    transport.releaseFirst();
    await stopping;
    afterStop = transport.requests.slice(requested);
  } finally {
    transport.releaseFirst();
    observing.resolve({ stopped: true });
  }
  await f.reopen();
  await f.gateway.start(f.secret);
  await within(3000, () => f.state.getMessage('102')?.state === 'replied');
  await f.gateway.consumer.waitForNativeWork();
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.deepEqual(afterStop, []);
  assert.equal(transport.requests.filter(item => item === 'answer 102').length, 1);
  assert.equal(f.state.getMessage('102').state, 'replied');
  assert.deepEqual(unhandled, []);
});

// Over three times the slowest stop scenario seen on a swapping machine (8.4 s), so starvation is not read as a hang.
const STOP_SCENARIO_TIMEOUT_MS = 30_000;

// On one route, 101's first part is held and 102 waits behind it. With `holdIntake`, a live quoted message holds channel
// 1000's intake on its context lookup while catch-up or a reconnect reads it from history, so the stop waits for that
// recovery before it aborts deliveries. 101's first part is answered after the stop begins, then the gateway restarts.
async function stopScenario(t, channelId, { stored, reconnect = false, holdIntake = true }) {
  const f = fixture(t, { guildId: '4000' });
  await f.gateway.start(f.secret);
  f.enableDelivery();
  const unhandled = watchUnhandledRejections(t);
  const transport = heldTransport(f.channels.get(channelId));
  const observing = Promise.withResolvers();
  const context = Promise.withResolvers();
  f.gateway.providers.codex.observe = async message => stored && message.id === '102'
    ? observing.promise : { text: message.id === '101' ? LONG : `answer ${message.id}` };
  let lookup = false;
  let historyRead = false;
  let pass;
  let stop;
  const aborted = Promise.withResolvers();
  const abortNativeWork = f.gateway.consumer.abortNativeWork;
  f.gateway.consumer.abortNativeWork = () => { aborted.resolve(); return abortNativeWork(); };
  try {
    f.gateway.boundMessage(f.message('101', channelId));
    await transport.firstSent;
    f.gateway.boundMessage(f.message('102', channelId));
    if (stored) await storeReply(f, '102', 'answer 102');
    await waitForCondition(() => f.state.getMessage('102')?.state === 'reply_ready');
    await f.gateway.acknowledgments.drain();
    await nextTurn();
    await waitForCondition(() => !f.gateway.recoveryPromise);
    const quoted = { ...f.message('103', '1000'), reference: { messageId: '101' },
      client: { rest: { get: async () => { lookup = true; return context.promise; } } } };
    if (holdIntake) {
      f.gateway.boundMessage(quoted);
      await waitForCondition(() => lookup);
    }
    f.history.get('1000').push(quoted);
    const fetchHistory = f.gateway.fetchHistory.bind(f.gateway);
    f.gateway.fetchHistory = async (channel, options) => {
      if (channel.id === '1000') historyRead = true;
      return fetchHistory(channel, options);
    };
    if (reconnect) {
      f.gateway.pauseConnection('fixture disconnect');
      pass = f.gateway.beginReconnectRecovery('fixture reconnect');
    } else pass = f.gateway.catchUpLiveIntake(quoted);
    await waitForCondition(() => historyRead);
    stop = f.gateway.stop();
    // Held intake keeps the stop waiting on recovery, so the release must not wait for the abort it holds back.
    if (!holdIntake) await aborted.promise;
    transport.releaseFirst();
    await waitForCondition(() => f.state.getMessage('101')?.state !== 'replying');
    await within(200, () => transport.requests.includes('answer 102'));
  } finally {
    transport.releaseFirst();
    context.resolve(null);
    observing.resolve({ stopped: true });
    await pass?.catch(() => {});
    await stop;
  }
  const afterStop = { requests: [...transport.requests], state: f.state.getMessage('102').state };
  await f.reopen();
  await f.gateway.start(f.secret);
  await within(STOP_SCENARIO_TIMEOUT_MS / 2, () => f.state.getMessage('102')?.state === 'replied');
  await f.gateway.consumer.waitForNativeWork();
  await Promise.allSettled([...f.gateway.inFlight]);
  return { f, transport, afterStop, unhandled };
}

function assertStopLeftWaitingReply({ f, transport, afterStop, unhandled }, holdIntake) {
  assert.equal(afterStop.state, 'reply_ready');
  assert.deepEqual(afterStop.requests, holdIntake ? ['101.1', '101.2'] : ['101.1']);
  assert.equal(transport.requests.filter(item => item === 'answer 102').length, 1);
  assert.equal(f.state.getMessage('102').state, 'replied');
  assert.deepEqual(unhandled, []);
}

for (const [route, channelId] of [['thread', '2000'], ['channel', '1000']]) {
  for (const stored of [false, true]) {
    test(`${route}: a ${stored ? 'stored' : 'live'} reply waiting its turn when the gateway stops during live intake catch-up does not start, and posts once after restart`, { timeout: STOP_SCENARIO_TIMEOUT_MS }, async t => {
      assertStopLeftWaitingReply(await stopScenario(t, channelId, { stored }), true);
    });
  }
  for (const holdIntake of [true, false]) {
    test(`${route}: a stored reply waiting its turn when the gateway stops during a reconnect${holdIntake ? ' with live intake pending' : ''} does not start, and posts once after restart`, { timeout: STOP_SCENARIO_TIMEOUT_MS }, async t => {
      assertStopLeftWaitingReply(await stopScenario(t, channelId, { stored: true, reconnect: true, holdIntake }), holdIntake);
    });
  }
}
