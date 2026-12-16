'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createRuntimeLifecycle } = require('../src/cli/runtime-lifecycle');
const { retryPendingThread } = require('../src/discord/pending-thread-retry');
const { HANDOFF_INITIAL_DELAY_MS } = require('../src/discord/recovery-handoff');
const { fixture } = require('./helpers/intake-recovery-fixture');

const THREAD = '2000';
const PARENT = '1000';
const MESSAGES = ['101', '102'];
const MINUTE = 60_000;
const HANDOFF = `thread recovery follow-up ${THREAD}`;
const DEADLINE_DETAIL = 'Discord recovery deadline: fixture';

async function advance(t, milliseconds) {
  t.mock.timers.tick(milliseconds);
  await new Promise(resolve => setImmediate(resolve));
}

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t);
  f.enableDelivery();
  return f;
}

function hold(f, state, detail) {
  f.state.markThreadBoundary(THREAD, state, detail, null, null, f.state.getBinding(PARENT));
  f.history.set(THREAD, MESSAGES.map(id => f.message(id, THREAD)));
}

function failDeliveryLookup(t, f) {
  let failed = 0;
  const fetch = f.gateway.client.channels.fetch;
  t.mock.method(f.gateway.client.channels, 'fetch', async function (id, ...args) {
    const channel = await fetch.call(this, id, ...args);
    if (id === THREAD && !failed && f.boundary(id).state === 'ready') {
      failed++;
      throw Object.assign(new Error('fixture delivery lookup failed'), { status: 503 });
    }
    return channel;
  });
  return () => failed;
}

const delivered = f => f.dispatched.map(message => message.id);

async function checkRecovery(t, f, delay) {
  const recover = t.mock.method(f.gateway, 'recoverTransport');
  assert.deepEqual(delivered(f), []);
  await advance(t, delay - 1);
  assert.deepEqual(delivered(f), []);
  await advance(t, 1);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(delivered(f), MESSAGES);
  assert.equal(f.boundary(THREAD).state, 'ready');
  await advance(t, 6 * MINUTE);
  assert.deepEqual(delivered(f), MESSAGES);
  assert.deepEqual(recover.mock.calls.map(call => [call.arguments[0], call.arguments[2]]),
    [['thread recovery follow-up', [THREAD]]]);
  assert.equal(f.gateway.recoveryHandoff.isRetrying(HANDOFF), false);
}

const paths = {
  async startup(t, f) {
    await f.gateway.start(f.secret);
    await f.gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  },
  async reconnect(t, f) {
    f.gateway.pauseConnection('fixture disconnect');
    await f.gateway.beginReconnectRecovery('fixture reconnect');
  },
  async 'live catch-up'(t, f) {
    await f.gateway.catchUpLiveIntake(f.message(MESSAGES[0], THREAD));
  },
  async 'pending-thread follow-up'(t, f) {
    retryPendingThread(f.gateway, THREAD);
    await advance(t, HANDOFF_INITIAL_DELAY_MS);
  },
  async 'binding wake'(t, f) {
    const wake = createRuntimeLifecycle({}).createBindingWakeController({
      getGateway: () => f.gateway, isReady: () => f.gateway.ready
    });
    wake.request();
    await wake.wait();
    await wake.stop();
  },
  async 'transport hand-off'(t, f) {
    f.gateway.handOffFailedRecovery('thread recovery', f.gateway.lifecycleEpoch, [THREAD], undefined, new Error('initial failure'));
    await advance(t, HANDOFF_INITIAL_DELAY_MS);
  },
  async 'timed try'(t, f) {
    const pass = f.gateway._reconcilePending;
    t.mock.method(f.gateway, '_reconcilePending', function (before, signal, readyOnly, channels, messages, handover, qualifiedThread, ...args) {
      return pass.call(this, before, signal, readyOnly, channels, messages, handover, null, ...args);
    });
    await advance(t, MINUTE);
  }
};

for (const [name, run] of Object.entries(paths)) {
  test(`${name} delivers both held messages after a delivery lookup returns 503`, async t => {
    const f = setup(t);
    if (name !== 'startup') await f.gateway.start(f.secret);
    const timed = name === 'timed try';
    hold(f, timed ? 'unavailable' : 'pending', timed ? DEADLINE_DETAIL : 'fixture held history');
    const failed = failDeliveryLookup(t, f);
    await run(t, f);
    assert.equal(failed(), 1, 'the recovery lookup succeeded and the production delivery lookup failed');
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.deepEqual(MESSAGES.map(id => f.state.getMessage(id).state), ['accepted', 'accepted']);
    const delay = name === 'transport hand-off' ? 2 * HANDOFF_INITIAL_DELAY_MS : HANDOFF_INITIAL_DELAY_MS;
    await checkRecovery(t, f, delay);
  });
}

test('a failed store read just after the timed try marks READY leaves delivery with a recovery owner', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  hold(f, 'unavailable', DEADLINE_DETAIL);
  const get = f.state.getThreadEnrollment;
  const notify = f.gateway.noteThreadBoundaryTransition;
  let armed = false;
  let threw = false;
  t.mock.method(f.gateway, 'noteThreadBoundaryTransition', function (previous, next) {
    notify.call(this, previous, next);
    if (next?.threadId === THREAD && next.state === 'ready') armed = true;
  });
  t.mock.method(f.state, 'getThreadEnrollment', function (id) {
    if (id === THREAD && armed && !threw) {
      threw = true;
      throw new Error('fixture store read failed just after READY');
    }
    return get.call(this, id);
  });
  await advance(t, MINUTE);
  assert.equal(threw, true);
  await checkRecovery(t, f, HANDOFF_INITIAL_DELAY_MS);
});

test('successful timed delivery reuses its qualified channel and preserves the read sequence', async t => {
  const f = setup(t);
  await f.gateway.start(f.secret);
  hold(f, 'unavailable', DEADLINE_DETAIL);
  const first = f.calls.length;
  await advance(t, MINUTE);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(delivered(f), MESSAGES);
  assert.deepEqual(f.calls.slice(first).filter(call => call.id === THREAD).map(({ kind, after }) => [kind, after]),
    [['channel', undefined], ['history', '100'], ['history', '101'], ['history', '102']]);
  assert.equal(f.gateway.recoveryHandoff.isRetrying(HANDOFF), false);
});
