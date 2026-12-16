'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');

const parent = '1000';
const thread = '2000';
const other = '3000';
const ids = ['101', '102', '103'];

const humanMessage = (f, id, channelId) => ({ ...f.message(id, channelId), authorId: 'operator', isBot: false });
const reconcile = (f, channelId) => f.gateway.reconcilePending(undefined, { channelIds: [channelId] });

async function reachRetryBoundary(f, advance, route) {
  const messages = ids.map(id => humanMessage(f, id, thread));
  if (route !== 'startup history deadline') {
    await f.gateway.start(f.secret);
    for (const message of messages) {
      assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(parent) }).accepted, true);
      await advance(1);
    }
  }
  f.history.get(thread).push(...messages);
  if (route === 'delivery 503') {
    f.fail({ id: thread, kind: 'channel', status: 503 });
    try { await reconcile(f, thread); }
    finally { f.fail(null); }
    return;
  }

  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const startup = route === 'startup history deadline';
  const owner = startup ? f.gateway : f.gateway.client.channels;
  const method = startup ? 'fetchHistory' : 'fetch';
  const fetch = owner[method];
  owner[method] = (...args) => {
    if ((startup ? args[0].id : args[0]) !== thread) return fetch(...args);
    entered.resolve();
    return held.promise;
  };
  const pass = startup ? f.gateway.start(f.secret) : reconcile(f, thread);
  try {
    await Promise.race([entered.promise, pass.then(() => assert.fail('Missing initial lookup'))]);
    await advance(f.gateway.recoveryTimeoutMs);
    await pass;
  } finally {
    owner[method] = fetch;
    held.resolve(startup ? [] : f.channels.get(thread));
    await advance(0);
  }
}

function holdOtherChannel(f, held) {
  f.state.bind({ ...f.state.getBinding(parent), channelId: other,
    nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' });
  f.state.setIntakeBaseline(other, '100', 'fixture');
  f.state.markIntakeBoundary(other, 'ready');
  f.channels.set(other, { ...f.channels.get(parent), id: other });
  assert.equal(f.state.acceptDiscordMessage(humanMessage(f, '104', other), {
    expectedBinding: f.state.getBinding(other)
  }).accepted, true);
  const entered = Promise.withResolvers();
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = id => {
    if (id !== other) return fetch(id);
    entered.resolve();
    return held.promise;
  };
  return { entered: entered.promise, pass: reconcile(f, other) };
}

for (const route of ['delivery 503', 'delivery lookup deadline', 'startup history deadline']) {
  test(`${route} wakes the next delivery when a reply finishes after reconnect`, { timeout: 9000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const advance = async ms => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    let retries = [];
    const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
    const heldReplies = new Map(ids.slice(0, 2).map(id => [id, {
      entered: Promise.withResolvers(), release: Promise.withResolvers()
    }]));
    const busy = Promise.withResolvers();
    let unrelated;
    const provider = f.gateway.providers.codex;
    provider.dispatch = async message => {
      f.dispatched.push(message);
      return { status: 'submitted' };
    };
    provider.observe = async (message, _outcome, { signal }) => {
      const hold = heldReplies.get(message.id);
      if (hold) {
        hold.entered.resolve();
        await hold.release.promise;
      }
      return signal.aborted ? { stopped: true } : { text: `answer ${message.id}` };
    };
    const dispatchIds = () => f.dispatched.filter(message => ids.includes(message.id)).map(message => message.id);
    const replyTexts = () => f.replies.filter(row => row.channelId === thread).map(row => row.content);
    const tryAt = () => Date.parse(retries[0]?.nextTryAt);

    try {
      await reachRetryBoundary(f, advance, route);
      assert.equal(f.boundary(thread).state, 'unavailable');
      assert.equal(retries.length, 1);
      await advance(tryAt() - Date.now());
      await heldReplies.get('101').entered.promise;
      await advance(f.gateway.recoveryTimeoutMs + 1);
      await Promise.all([...f.gateway.inFlight]);
      assert.deepEqual(dispatchIds(), ['101']);
      assert.ok(tryAt() > Date.now());

      heldReplies.get('101').release.resolve();
      await advance(0);
      await advance(1);
      await heldReplies.get('102').entered.promise;
      assert.deepEqual(dispatchIds(), ['101', '102']);
      assert.deepEqual(replyTexts(), ['answer 101']);
      const oldDeadline = Date.now() + f.gateway.recoveryTimeoutMs;

      f.gateway.pauseConnection('fixture disconnect during continuation');
      await f.gateway.beginReconnectRecovery('fixture reconnect during continuation');
      assert.equal(f.gateway.transportReady, true);
      assert.ok(tryAt() > oldDeadline);
      const held = holdOtherChannel(f, busy);
      unrelated = held.pass;
      await Promise.race([held.entered, unrelated.then(() => assert.fail('Missing unrelated lookup'))]);
      assert.ok(Date.now() + 999 < oldDeadline);
      heldReplies.get('102').release.resolve();
      await advance(0);
      await advance(999);

      assert.ok(f.gateway.recoveryPromise);
      assert.deepEqual(dispatchIds(), ids, 'completion should dispatch 103 within 999 ms');
      assert.deepEqual(replyTexts(), ids.map(id => `answer ${id}`));
      assert.deepEqual(ids.map(id => f.state.getMessage(id).state), ids.map(() => 'replied'));
      assert.equal(f.state.unbind(parent), true);
      await advance(120_000);
      assert.deepEqual(dispatchIds(), ids);
      assert.deepEqual(replyTexts(), ids.map(id => `answer ${id}`));
    } finally {
      for (const hold of heldReplies.values()) hold.release.resolve();
      busy.resolve(f.channels.get(other));
      await unrelated;
    }
  });
}
