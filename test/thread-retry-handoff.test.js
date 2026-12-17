'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const MINUTE = 60_000;
const ANSWER = 'The answer arrived after the thread recovered.';

const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let rows = [];
  const f = fixture(t, { onThreadDeadlineRetries: value => { rows = value; } });
  f.enableDelivery();
  return Object.assign(f, {
    schedule: () => rows.map(({ attempts, nextTryAt }) => [attempts, nextTryAt]),
    lookups: () => f.calls.filter(call => call.id === THREAD && call.kind === 'channel').length,
    reconcile: () => f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [THREAD] }),
    async advance(ms) { t.mock.timers.tick(ms); await flush(); }
  });
}

function accept(f) {
  const message = { ...f.message('101', THREAD), authorId: 'operator', isBot: false, attachments: [] };
  const expectedBinding = f.state.getBinding(PARENT);
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding }).accepted, true);
  f.history.get(THREAD).push(message);
}

async function delivery503(f) {
  f.fail({ id: THREAD, kind: 'channel', status: 503 });
  await f.reconcile();
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.match(f.boundary(THREAD).detail, /503/);
}

async function startupDeadline(f) {
  const fetchHistory = f.gateway.fetchHistory;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => {
    if (channel.id !== THREAD) return fetchHistory(channel, options);
    entered.resolve();
    return held.promise;
  };
  const startup = f.gateway.start(f.secret);
  try {
    await Promise.race([entered.promise, startup.then(() => assert.fail('Startup missed the thread read'))]);
    await f.advance(f.gateway.recoveryTimeoutMs);
    await startup;
  } finally {
    f.gateway.fetchHistory = fetchHistory;
    held.resolve([]);
  }
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.match(f.boundary(THREAD).detail, /^Discord recovery deadline:/);
}

async function waitForRetry(f) {
  await Promise.all([...f.gateway.inFlight]);
}

const nextMinute = () => new Date(Date.now() + MINUTE).toISOString();

test('a delivery lookup timeout spends a timed retry and keeps its schedule across reconnect', { timeout: 8000 }, async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f);
  const fetch = f.gateway.client.channels.fetch;
  const initialRead = Promise.withResolvers();
  const retryRead = Promise.withResolvers();
  const initial = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const recoverTransport = f.gateway.recoverTransport.bind(f.gateway);
  let custodyRecoveries = 0;
  f.gateway.recoverTransport = (reason, ...args) => {
    if (reason === 'accepted custody recovery retry') custodyRecoveries += 1;
    return recoverTransport(reason, ...args);
  };
  let reads = 0;
  f.gateway.client.channels.fetch = id => {
    if (id !== THREAD) return fetch(id);
    ++reads;
    if (reads === 1) { initialRead.resolve(); return initial.promise; }
    retryRead.resolve();
    return retry.promise;
  };
  try {
    const pass = f.reconcile();
    await initialRead.promise;
    await f.advance(f.gateway.recoveryTimeoutMs);
    await pass;
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.match(f.boundary(THREAD).detail, /^Discord recovery deadline:/);
    assert.deepEqual(f.schedule(), [[0, nextMinute()]]);
    initial.resolve(f.channels.get(THREAD));
    await flush();
    assert.equal(custodyRecoveries, 0);
    assert.deepEqual(f.dispatched, []);
    await f.advance(MINUTE);
    await retryRead.promise;
    await f.advance(f.gateway.recoveryTimeoutMs);
    await waitForRetry(f);
    const spent = f.schedule();
    assert.equal(spent[0]?.[0], 1);
    f.gateway.client.channels.fetch = fetch;
    f.fail({ id: THREAD, kind: 'channel', status: 503 });
    const before = f.lookups();
    f.gateway.pauseConnection('fixture disconnect');
    await f.gateway.beginReconnectRecovery('fixture reconnect');
    assert.deepEqual({ schedule: f.schedule(), immediateReads: f.lookups() - before,
      followUp: f.gateway.recoveryHandoff.isPending('reconnect follow-up full') },
    { schedule: spent, immediateReads: 0, followUp: false });
    assert.equal(f.state.getMessage('101').state, 'accepted');
  } finally {
    initial.resolve(f.channels.get(THREAD));
    retry.resolve(f.channels.get(THREAD));
  }
});

test('interrupting two timed reads keeps the retry owner through both reconnects', { timeout: 8000 }, async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f);
  await delivery503(f);
  await f.advance(MINUTE);
  assert.equal(f.schedule()[0]?.[0], 1);
  const fetch = f.gateway.client.channels.fetch;
  const reconnects = [];
  for (let interruption = 0; interruption < 2; interruption += 1) {
    const held = Promise.withResolvers();
    const entered = Promise.withResolvers();
    f.gateway.client.channels.fetch = id => {
      if (id !== THREAD) return fetch(id);
      entered.resolve();
      return held.promise;
    };
    try {
      await f.advance(Date.parse(f.schedule()[0][1]) - Date.now());
      await entered.promise;
      const before = f.lookups();
      f.gateway.pauseConnection('fixture disconnect');
      f.gateway.client.channels.fetch = fetch;
      await f.gateway.beginReconnectRecovery('fixture reconnect');
      reconnects.push([f.schedule()[0]?.[0] ?? null, f.lookups() - before,
        f.gateway.recoveryHandoff.isPending('reconnect follow-up full')]);
    } finally {
      held.resolve(f.channels.get(THREAD));
      await flush();
    }
  }
  assert.deepEqual(reconnects, [[1, 0, false], [1, 0, false]]);
  f.fail(null);
  await f.advance(Date.parse(f.schedule()[0][1]) - Date.now());
  await waitForRetry(f);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

for (const route of ['delivery 503', 'startup deadline']) {
  test(`an answer arriving after the ${route} retry ends is delivered once`, { timeout: 8000 }, async t => {
    const f = setup(t);
    const observation = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const provider = f.gateway.providers.codex;
    provider.dispatch = async message => {
      f.dispatched.push(message);
      return { status: 'submitted' };
    };
    provider.observe = (_message, _outcome, { signal }) => {
      observation.resolve(signal);
      return new Promise(resolve => {
        const stopped = () => resolve({ stopped: true });
        if (signal.aborted) return stopped();
        signal.addEventListener('abort', stopped, { once: true });
        void answer.promise.then(text => {
          signal.removeEventListener('abort', stopped);
          resolve({ text });
        });
      });
    };
    if (route === 'delivery 503') {
      await f.gateway.start(f.secret);
      accept(f);
      await delivery503(f);
      f.fail(null);
    } else {
      f.history.get(THREAD).push(f.message('101', THREAD));
      await startupDeadline(f);
    }
    assert.deepEqual(f.schedule(), [[0, nextMinute()]]);
    let observerSignal;
    try {
      await f.advance(MINUTE);
      observerSignal = await observation.promise;
      await waitForRetry(f);
      assert.equal(f.boundary(THREAD).state, 'ready');
      assert.deepEqual(f.schedule(), []);
      assert.equal(f.state.getMessage('101').state, 'submitted');
      await f.advance(1_000);
    } finally {
      answer.resolve(ANSWER);
    }
    await f.gateway.consumer.waitForNativeWork();
    const replies = f.replies.filter(reply => reply.channelId === THREAD).map(reply => reply.content);
    assert.deepEqual({ aborted: observerSignal.aborted, state: f.state.getMessage('101').state, replies },
      { aborted: false, state: 'replied', replies: [ANSWER] });
    assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  });
}
