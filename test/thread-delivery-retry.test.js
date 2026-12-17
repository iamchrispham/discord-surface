'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { threadDeadlineStatus } = require('../src/cli/thread-deadline-status');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const MINUTE = 60_000;
const CADENCE = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60];
const COMMAND = `discord-surface recover --intake-channel-id ${THREAD}`;
const HANDOFF = `thread recovery follow-up ${THREAD}`;

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let retries = [];
  const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.enableDelivery();
  return Object.assign(f, {
    logs,
    retries: () => retries,
    lookups: () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length,
    dispatchedIds: () => f.dispatched.map(message => message.id)
  });
}

function accept(f, id, destination = THREAD) {
  const message = { ...f.message(id, destination), authorId: 'operator', isBot: false, attachments: [] };
  const binding = f.state.getBinding(destination === THREAD ? PARENT : destination);
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: binding }).accepted, true);
  f.history.get(destination).push(message);
}

async function advance(t, elapsed) {
  t.mock.timers.tick(elapsed);
  await new Promise(resolve => setImmediate(resolve));
}

function receive(f, id) {
  const message = f.message(id, THREAD);
  f.history.get(THREAD).push(message);
  f.gateway.boundMessage(message);
}

async function reconcile(f, channelIds) {
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds });
}

async function failDelivery(f) {
  f.fail({ id: THREAD, kind: 'channel', status: 503 });
  await reconcile(f, [THREAD]);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.deepEqual(f.dispatchedIds(), []);
}

test('a delivery lookup 503 keeps two messages in order until the first timed try', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  await advance(t, 1);
  accept(f, '102');
  await failDelivery(f);
  const lookups = f.lookups();
  f.fail(null);
  await advance(t, MINUTE - 1);
  assert.equal(f.lookups(), lookups);
  assert.deepEqual(f.dispatchedIds(), []);
  await advance(t, 1);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatchedIds(), ['101', '102']);
  assert.equal(f.lookups(), lookups + 1);
  await advance(t, 2 * MINUTE);
  assert.deepEqual(f.dispatchedIds(), ['101', '102']);
  assert.deepEqual(f.retries(), []);
});

test('a lasting 503 with a new message every minute uses ten tries, then gives recovery advice', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  await failDelivery(f);
  const lookups = f.lookups();
  let minute = 0;
  for (const [index, delay] of CADENCE.entries()) {
    const due = Date.now() + delay * MINUTE;
    assert.deepEqual(f.retries().map(row => [row.attempts, row.nextTryAt]), [[index, new Date(due).toISOString()]]);
    for (let elapsed = 0; elapsed < delay; elapsed++) {
      receive(f, String(102 + minute++));
      await reconcile(f, [THREAD]);
      assert.equal(f.lookups(), lookups + index);
      await advance(t, MINUTE);
    }
    assert.equal(f.lookups(), lookups + index + 1);
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.equal(f.gateway.recoveryHandoff.isRetrying(HANDOFF), false);
  }
  for (let elapsed = 0; elapsed < 61; elapsed++) {
    receive(f, String(102 + minute++));
    await reconcile(f, [THREAD]);
    await advance(t, MINUTE);
  }
  assert.equal(f.lookups(), lookups + 10);
  assert.deepEqual(f.dispatchedIds(), []);
  const status = threadDeadlineStatus({ state: 'running', threadDeadlineRetries: f.retries() },
    f.state.getReadiness(), f.state.listBindings());
  assert.deepEqual(status, [{ threadId: THREAD, attempts: 10, nextTryAt: null,
    retriesExhausted: true, recoverCommand: COMMAND }]);
  assert.ok(f.logs.some(line => line.includes(`Automatic retries ended. Run ${COMMAND}`)));
});

test('a healthy channel reconciles during the timed thread lookup and delivery', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  await failDelivery(f);
  f.fail(null);
  const healthy = '3000';
  f.state.bind({ ...f.state.getBinding(PARENT), channelId: healthy,
    nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' });
  f.state.setIntakeBaseline(healthy, '100', 'fixture');
  f.state.markIntakeBoundary(healthy, 'ready');
  f.channels.set(healthy, { ...f.channels.get(PARENT), id: healthy });
  f.history.set(healthy, []);
  const client = f.gateway.client;
  const fetch = client.channels.fetch;
  const lookup = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  const consumer = f.gateway.consumer;
  const handle = consumer.handleStoredMessage;
  client.channels.fetch = id => id === THREAD ? lookup.promise : fetch(id);
  let deliveryStarted = false;
  consumer.handleStoredMessage = async function (message, ...args) {
    if (message.id === '101') {
      deliveryStarted = true;
      await delivery.promise;
    }
    return handle.call(this, message, ...args);
  };
  const reconcileHealthy = async () => {
    const completed = await Promise.race([reconcile(f, [healthy]).then(() => true),
      new Promise(resolve => setImmediate(() => resolve(false)))]);
    assert.equal(completed, true, 'healthy channel waited for the thread');
  };
  try {
    await advance(t, MINUTE);
    assert.equal(f.boundary(THREAD).state, 'pending');
    accept(f, '102', healthy);
    await reconcileHealthy();
    assert.deepEqual(f.dispatchedIds(), ['102']);
    lookup.resolve(f.channels.get(THREAD));
    await advance(t, 1);
    assert.equal(deliveryStarted, true);
    accept(f, '103', healthy);
    await reconcileHealthy();
    assert.deepEqual(f.dispatchedIds(), ['102', '103']);
  } finally {
    lookup.resolve(f.channels.get(THREAD));
    delivery.resolve();
  }
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatchedIds(), ['102', '103', '101']);
});

test('startup delivery and reconnect keep one retry for the thread', async t => {
  const f = setup(t);
  accept(f, '101');
  await f.gateway.start(f.secret);
  await failDelivery(f);
  const first = f.retries().map(row => row.nextTryAt);
  assert.deepEqual(first, [new Date(Date.now() + MINUTE).toISOString()]);
  const lookups = f.lookups();
  await advance(t, 15_000);
  f.gateway.pauseConnection('fixture disconnect');
  await f.gateway.beginReconnectRecovery('fixture reconnect');
  assert.equal(f.lookups(), lookups);
  assert.deepEqual(f.retries().map(row => row.nextTryAt), first);
  assert.equal(f.gateway.recoveryHandoff.isPending(HANDOFF), false);
  assert.equal(f.gateway.recoveryHandoff.isPending('reconnect follow-up full'), false);

  f.fail(null);
  await advance(t, 45_000);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.lookups(), lookups + 1);
  assert.deepEqual(f.dispatchedIds(), ['101']);
  assert.deepEqual(f.retries(), []);
});

test('reconnect does not queue a second retry for interrupted delivery recovery', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  await failDelivery(f);
  const client = f.gateway.client;
  const fetch = client.channels.fetch;
  const lookup = Promise.withResolvers();
  client.channels.fetch = id => id === THREAD ? lookup.promise : fetch(id);
  await advance(t, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'pending');

  f.gateway.pauseConnection('fixture disconnect during the lookup');
  client.channels.fetch = fetch;
  f.fail(null);
  await f.gateway.beginReconnectRecovery('fixture reconnect');
  f.gateway.beginLiveCheckpoint(new Map([[THREAD, 1]]));
  await f.gateway.liveCheckpointPromise;
  assert.equal(f.gateway.recoveryHandoff.isPending(`thread enrollment ${THREAD}`), false);
  assert.deepEqual(f.retries().map(row => row.attempts), [0]);
  assert.deepEqual(f.dispatchedIds(), []);

  lookup.resolve(f.channels.get(THREAD));
  await advance(t, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'ready', JSON.stringify({
    retry: f.retries(), parent: f.state.getMessageRoute(PARENT)?.ready, detail: f.boundary(THREAD).detail, logs: f.logs
  }));
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatchedIds(), ['101']);
  assert.deepEqual(f.retries(), []);
});

test('deleted, refused and unbound threads terminate the delivery retry without claiming recovery', async t => {
  for (const ending of ['deleted', 'refused', 'unbound']) {
    await t.test(ending, async t => {
      const f = setup(t);
      await f.gateway.start(f.secret);
      accept(f, '101');
      if (ending === 'unbound') {
        f.fail({ id: THREAD, kind: 'channel', status: 503 });
        await assert.rejects(f.gateway.threadDeliveryMessage({ id: '101' }), /Discord HTTP 503 during recovery/);
      } else {
        await failDelivery(f);
      }
      assert.equal(f.retries().length, 1);
      const lookups = f.lookups();
      if (ending === 'unbound') {
        const message = f.state.getMessage('101');
        f.state.reconcileAcceptedNotExecuted({ messageId: message.id, nativeId: message.nativeId,
          generation: message.generation, evidenceScope: 'Fixture confirms the instruction was never dispatched' });
        f.state.unbind(PARENT);
      } else {
        const fields = ending === 'deleted' ? { status: 404, code: 10003 } : { status: 403, code: 50013 };
        f.fail({ id: THREAD, kind: 'channel', error: Object.assign(new Error(ending), fields) });
      }
      await advance(t, MINUTE);
      assert.equal(f.lookups(), lookups + (ending === 'unbound' ? 0 : 1));
      assert.deepEqual(f.retries(), []);
      assert.deepEqual(f.dispatchedIds(), []);
      assert.equal(f.gateway.recoveryHandoff.isRetrying(HANDOFF), false);
      assert.deepEqual(f.logs.filter(line => line.includes(THREAD) && /\b(?:recovered|recovery complete)\b/i.test(line)), []);
    });
  }
});

test('an outbound network lookup failure starts the same timed retry', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  accept(f, '101');
  const error = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
  f.fail({ id: THREAD, kind: 'channel', error });
  await assert.rejects(f.gateway.threadDeliveryMessage({ id: '101' }), /Discord network failure during recovery/);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  f.fail(null);
  await advance(t, MINUTE);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatchedIds(), ['101']);
});
