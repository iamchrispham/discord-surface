'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { fixture: intakeFixture } = require('./helpers/intake-recovery-fixture');
const { fixture: threadFixture, NATIVE } = require('./issue-thread-fixture');
const { fixture: codexFixture, ordinary } = require('./ordinary-codex-fixture');
const { fixture: surfaceFixture, CODEX_ID } = require('./surface-fixtures');
const { fixture: courierFixture, humanMessage } = require('./courier-route-fixture');
const { beginPredecessor, retireByUncertainReconciliation } = require('./helpers/watcher-retired-recovery.cjs');
const { DiscordGateway, classifyReplyError } = require('../src/discord');
const { createOwnerAdmission } = require('../src/discord/owner-admission');
const { ClaudeProvider, dispatchAndObserve } = require('../src/native');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { ACK, createAcknowledgmentDelivery, recordNativeAcknowledgment } = require('../src/acknowledgment');
const { fetchDiscordChannel, sendDiscordMessage } = require('../src/discord/http-transport');
const { createReplyDelivery } = require('../src/discord/reply-delivery');
const { classifyTransportReceiptError, createTransportReceiptDelivery } = require('../src/discord/transport-receipts');
const {
  RECOVERY_DNS_MARKER_PREFIX,
  caughtError,
  classifyRecoveryFailure,
  isRetryableFetchBoundary,
  recoveryFetch
} = require('../src/discord/recovery-fetch');

const UNREADABLE_LABEL = 'an object whose message getter throws';
const unreadableMessage = () => ({ get message() { throw new Error('message getter refused'); } });

// Fresh per test, since code under test may write properties onto the rejected value.
const NON_ERRORS = [
  { label: 'undefined', make: () => undefined },
  { label: 'a string', make: () => 'lookup refused' },
  { label: 'an object with no prototype', make: () => Object.create(null) },
  { label: UNREADABLE_LABEL, make: unreadableMessage }
];

const FALSY = [
  { label: 'undefined', value: undefined },
  { label: 'null', value: null },
  { label: '0', value: 0 },
  { label: 'an empty string', value: '' }
];

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

// Values whose read throws; the getter is on the first property the code under test reads.
const unreadable = key => [
  { label: 'a revoked Proxy', make: revokedProxy },
  { label: 'a Proxy whose get trap throws', make: () => new Proxy({}, { get() { throw new Error('get trap refused'); } }) },
  { label: `an object whose ${key} getter throws`,
    make: () => Object.defineProperty({}, key, { get() { throw new Error(`${key} getter refused`); } }) }
];

async function until(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  return condition();
}

function rejectLookup(f, channelId, value) {
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = async id => {
    if (id !== channelId) return fetch(id);
    throw value;
  };
}

function acceptChildMessage(f, id = '101') {
  const message = { ...f.message(id, '2000'), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding('1000') }).accepted, true);
}

function throwOnceWhenRecovering(state, value) {
  const setBindingReadiness = state.setBindingReadiness;
  const thrown = { done: false };
  state.setBindingReadiness = function (channelId, readiness, ...rest) {
    if (!thrown.done && readiness === READINESS.RECOVERING) {
      thrown.done = true;
      throw value;
    }
    return setBindingReadiness.call(this, channelId, readiness, ...rest);
  };
  return thrown;
}

async function eachValue(t, values, body) {
  for (const { label, make, ...expected } of values) await t.test(label, subtest => body(subtest, make(), expected));
}

async function rejection(promise) {
  return promise.then(() => assert.fail('expected a rejection'), error => error);
}

test('caughtError keeps an Error, keeps a string message, and never turns any other value into a retry marker', () => {
  const error = new Error('lookup failed');
  assert.equal(caughtError(error), error);
  const canonical = { code: 'native-outcome-conflict', message: 'canonical failure' };
  assert.equal(caughtError(canonical).message, 'canonical failure');
  assert.equal(caughtError(canonical).cause, canonical);
  for (const value of [undefined, null, 0, '', `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com`,
    Object.create(null), { message: 42 }, Symbol('caught'), unreadableMessage(), revokedProxy()]) {
    const converted = caughtError(value);
    assert.ok(converted instanceof Error);
    assert.equal(converted.cause, value);
    assert.equal(typeof converted.message, 'string');
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, converted.message), false);
  }
});

test('a thread delivery lookup rejected with any value records the thread and rejects as not sent', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const f = intakeFixture(subtest);
    acceptChildMessage(f);
    rejectLookup(f, '2000', value);
    const error = await rejection(f.gateway.threadDeliveryMessage({ id: '101', channelId: '2000' }));
    assert.equal(f.boundary('2000').state, 'unavailable');
    assert.equal(typeof f.boundary('2000').detail, 'string');
    assert.equal(f.state.getMessage('101').state, 'accepted');
    assert.equal(error.outcome, 'not_sent');
    assert.ok(error instanceof Error);
    assert.equal(error.cause, value);
  }));

test('a reply send rejected with any value keeps the rejection and its outcome', { timeout: 15_000 }, t =>
  eachValue(t, [
    ...NON_ERRORS.map(rejected => ({ ...rejected, outcome: 'unknown', thread: 'ready' })),
    { label: 'an object with no prototype and status 403', make: () => Object.assign(Object.create(null), { status: 403 }),
      outcome: 'failed', thread: 'unavailable' }
  ], async (subtest, value, { outcome, thread }) => {
    const f = threadFixture(subtest);
    f.ready();
    const stored = f.state.acceptDiscordMessage({
      ...f.message('101'), authorId: 'operator', isBot: false, attachments: []
    }, { expectedBinding: f.state.getBinding(f.parent.id) }).message;
    f.child.send = async () => { throw value; };
    const error = await rejection(f.gateway.sendReply(stored, { id: '101', replyText: 'answer', replyNonce: 'reply-101' }));
    assert.equal(f.state.getThreadEnrollment(f.child.id).state, thread);
    assert.equal(error.outcome, outcome);
    assert.ok(error instanceof Error);
    assert.equal(error.cause, value);
  }));

async function parentReplyReady(f, id) {
  const binding = f.state.getBinding(f.parent.id);
  f.state.acceptDiscordMessage({ ...f.message(id, f.parent), authorId: 'operator', isBot: false, attachments: [] }, { expectedBinding: binding });
  f.state.claimDispatch(id);
  f.state.markSubmitted(id);
  recordNativeAcknowledgment(f.state, { provider: 'codex', messageId: id, nativeId: NATIVE, generation: binding.generation });
  f.state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: NATIVE, generation: binding.generation, text: 'answer' });
  await f.gateway.prepareReply(id);
  return f.state.getMessage(id);
}

test('a reply channel lookup rejected with any value marks the reply failed and returns an Error', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const f = threadFixture(subtest);
    const stored = await parentReplyReady(f, '101');
    assert.equal(stored.state, MESSAGE_STATES.REPLY_READY);
    rejectLookup(f, f.parent.id, value);
    const result = await f.gateway.consumer.deliverReply(stored, { status: stored.state, message: stored });
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLY_FAILED);
    assert.equal(result.message.state, MESSAGE_STATES.REPLY_FAILED);
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.cause, value);
    assert.equal(result.error.outcome, 'not_sent');
    assert.deepEqual(f.sends, []);
  }));

test('a reply channel lookup rejected with an Error records what it recorded before', { timeout: 15_000 }, async t => {
  const f = threadFixture(t);
  const stored = await parentReplyReady(f, '101');
  const lookupError = new Error('lookup refused');
  rejectLookup(f, f.parent.id, lookupError);
  const result = await f.gateway.consumer.deliverReply(stored, { status: stored.state, message: stored });
  assert.equal(result.error, lookupError);
  assert.equal(Object.hasOwn(lookupError, 'outcome'), false);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLY_UNKNOWN);
});

test('a parent channel lookup rejected with any value records the parent unavailable and reports the failure', { timeout: 15_000 }, t =>
  eachValue(t, [...NON_ERRORS, { label: 'an object whose message is a number', make: () => ({ message: 42 }) },
    ...unreadable('recoveryKind')], async (subtest, value) => {
    const f = intakeFixture(subtest);
    rejectLookup(f, '1000', value);
    const result = await f.recover();
    assert.equal(f.boundary('1000').state, 'unavailable');
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, f.boundary('1000').detail), false);
    assert.equal(result.ready, false);
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.cause, value);
  }));

test('an ordinary preflight rejected with any value records the binding unavailable', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const f = codexFixture(subtest);
    const binding = ordinary(f);
    const channel = { id: binding.channelId, guildId: 'guild' };
    const gateway = new DiscordGateway({
      state: f.state,
      client: { user: { id: 'bot' }, channels: { fetch: async () => channel }, on() {}, off() {}, async destroy() {} },
      providers: { codex: { async dispatch() { throw new Error('must stay held'); } } },
      recoveryOptions: { ordinaryNativePreflight: async () => { throw value; } }
    });
    const result = await gateway.recoverTransport('ordinary-bind', 0);
    assert.equal(f.state.getBinding(binding.channelId).readiness, READINESS.UNAVAILABLE);
    assert.equal(typeof f.state.getIntakeWatermark(binding.channelId).detail, 'string');
    assert.equal(result.ready, false);
    assert.equal(result.state, READINESS.UNAVAILABLE);
    assert.ok(result.error instanceof Error);
  }));

test('a null rejection is saved with text that says null', { timeout: 5000 }, async t => {
  assert.equal(classifyRecoveryFailure(null).detail, 'Recovery failed with a non-Error value: null');
  const f = intakeFixture(t);
  rejectLookup(f, '1000', null);
  await f.recover();
  assert.equal(f.boundary('1000').detail, 'Recovery failed with a non-Error value: null');
});

test('a recovery pass that throws a falsy value reports an error', { timeout: 10_000 }, async t => {
  for (const { label, value } of FALSY) {
    const f = intakeFixture(t);
    const thrown = throwOnceWhenRecovering(f.state, value);
    const result = await f.gateway.recoverTransport('startup', f.gateway.lifecycleEpoch);
    assert.equal(thrown.done, true, label);
    assert.ok(result.error instanceof Error, label);
    assert.equal(result.error.cause, value, label);
  }
});

for (const { label, value } of [...FALSY, { label: UNREADABLE_LABEL, value: unreadableMessage() },
  ...unreadable('recoveryKind').map(({ label, make }) => ({ label, value: make() }))]) {
  test(`a startup pass that throws ${label} is handed off and the held message is dispatched after the rerun`, { timeout: 30_000 }, async t => {
    const f = intakeFixture(t);
    // A pass whose failure is lost waits out this deadline and reports no error, so nothing is handed off.
    f.gateway.recoveryTimeoutMs = 2000;
    const lines = [];
    f.gateway.logger = line => lines.push(line);
    f.enableDelivery();
    f.history.set('1000', [f.message('101', '1000')]);
    const handedOff = [];
    const handOff = f.gateway.handOffFailedRecovery;
    f.gateway.handOffFailedRecovery = function (reason, ...rest) {
      handedOff.push(reason);
      return handOff.call(this, reason, ...rest);
    };
    const thrown = throwOnceWhenRecovering(f.state, value);
    await f.gateway.start(f.secret);
    assert.equal(thrown.done, true);
    assert.ok(handedOff.includes('startup'), lines.join('\n'));
    assert.equal(await until(() => f.dispatched.length > 0, 10_000), true, lines.join('\n'));
    assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  });
}

function holdFirstChannelLookup(f) {
  const fetch = f.gateway.client.channels.fetch;
  let reached;
  let release;
  const held = { reached: new Promise(resolve => { reached = resolve; }), release: () => release() };
  const gate = new Promise(resolve => { release = resolve; });
  let first = true;
  f.gateway.client.channels.fetch = async id => {
    if (first) {
      first = false;
      reached();
      await gate;
    }
    return fetch(id);
  };
  return held;
}

for (const { label, make } of unreadable('recoveryKind')) {
  test(`a catch-up queued behind a running pass that throws ${label} rejects so its hand-off runs it again`, { timeout: 15_000 }, async t => {
    const f = intakeFixture(t);
    f.gateway.recoveryTimeoutMs = 2000;
    const held = holdFirstChannelLookup(f);
    const running = f.gateway.recoverTransport('running', f.gateway.lifecycleEpoch);
    await held.reached;
    assert.ok(f.gateway.recoveryPromise);
    const value = make();
    const thrown = throwOnceWhenRecovering(f.state, value);
    const catchUp = rejection(f.gateway.catchUpLiveIntake({ channelId: '1000' }));
    held.release();
    const error = await catchUp;
    assert.equal(thrown.done, true);
    assert.ok(error instanceof Error);
    assert.equal(error.cause, value);
    await running;
  });
}

test('a live attachment gap caused by any value is recorded', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const f = intakeFixture(subtest);
    const boundary = await f.gateway.recordLiveAttachmentGap(f.message('101', '1000'), f.state.getBinding('1000'), value);
    assert.ok(boundary?.watermark);
    assert.equal(f.boundary('1000').state, 'gap');
    assert.equal(typeof f.boundary('1000').detail, 'string');
  }));

test('a reconciliation lookup rejected with any value keeps custody and records the thread', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const f = intakeFixture(subtest);
    acceptChildMessage(f);
    rejectLookup(f, '2000', value);
    await f.gateway.reconcilePending(undefined, {});
    assert.equal(f.state.getMessage('101').state, 'accepted');
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.boundary('2000').state, 'unavailable');
  }));

function acceptNativeMessage(t) {
  const { dir, state } = surfaceFixture();
  t.after(() => state.close());
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '101', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  return state;
}

function assertRecordedFailure(state, result, value, rowState) {
  assert.ok(result.error instanceof Error);
  assert.equal(result.error.cause, value);
  assert.equal(state.getMessage('101').state, rowState);
  assert.equal(state.getMessage('101').error, result.error.message);
}

test('a native observer rejected with any value records the observation unavailable and returns an Error', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const state = acceptNativeMessage(subtest);
    const result = await dispatchAndObserve(state, '101', { codex: {
      async dispatch() { return { status: 'submitted' }; },
      async observe() { throw value; }
    } });
    assertRecordedFailure(state, result, value, MESSAGE_STATES.SUBMITTED);
  }));

test('a native dispatch rejected with any value records the message uncertain and returns an Error', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const state = acceptNativeMessage(subtest);
    const result = await dispatchAndObserve(state, '101', { codex: { async dispatch() { throw value; } } });
    assert.equal(result.status, MESSAGE_STATES.UNCERTAIN);
    assertRecordedFailure(state, result, value, MESSAGE_STATES.UNCERTAIN);
  }));

test('a native reply that cannot be recorded returns an Error for any thrown value', { timeout: 15_000 }, t =>
  eachValue(t, NON_ERRORS, async (subtest, value) => {
    const state = acceptNativeMessage(subtest);
    state.recordNativeReply = () => { throw value; };
    const result = await dispatchAndObserve(state, '101', { codex: {
      async dispatch() { return { status: 'submitted' }; },
      async observe() { return { text: 'answer' }; }
    } });
    assert.equal(result.status, 'stale-reply');
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.cause, value);
  }));

test('an owner retry stops, rather than restarting, when the dispatch claim fails with a falsy value', { timeout: 15_000 }, async t => {
  for (const { label, value } of FALSY) {
    const f = courierFixture(t, { includeInitialAgent: false });
    const message = humanMessage(f, '9030', 'ordinary human instruction');
    retireByUncertainReconciliation(f, message, beginPredecessor(f, message).claim);
    let claimed = false;
    f.state.claimDispatch = () => {
      claimed = true;
      delete f.state.claimDispatch;
      throw value;
    };
    const admission = createOwnerAdmission({ state: f.state, compareDiscordIds: (left, right) => Number(BigInt(left) - BigInt(right)) });
    // The claim runs after the retry stops this work, so the retry reads the claim's result.
    admission.enqueueOwnerWork(message, null, () => admission.startNativeWork(message, null, signal =>
      new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        .then(() => dispatchAndObserve(f.state, message.id, { codex: { async dispatch() { assert.fail('a failed claim must not dispatch'); } } },
          { signal }))));
    await new Promise(resolve => setImmediate(resolve));
    let restarts = 0;
    const result = await admission.retryRetiredCourierWork(message, null, {}, () => {
      restarts += 1;
      return { status: 'restarted' };
    });
    assert.deepEqual({ claimed, status: result.status, restarts }, { claimed: true, status: 'stopped', restarts: 0 }, label);
    assert.equal(f.state.getMessage(message.id).state, MESSAGE_STATES.ACCEPTED, label);
  }
});

test('Discord HTTP requests rejected with any value reject with an Error that keeps its outcome', t =>
  eachValue(t, NON_ERRORS, async (_subtest, value) => {
    const rejectedFetch = async () => { throw value; };
    const rejectedBody = async () => ({ ok: true, body: null, json: async () => { throw value; } });
    for (const { request, outcome } of [
      { request: fetchImpl => sendDiscordMessage({ token: 'token', channelId: '1000', content: 'hello', nonce: 'nonce', fetchImpl }), outcome: 'unknown' },
      { request: fetchImpl => fetchDiscordChannel({ token: 'token', channelId: '1000', fetchImpl }), outcome: 'not_sent' }
    ]) {
      for (const fetchImpl of [rejectedFetch, rejectedBody]) {
        const error = await rejection(request(fetchImpl));
        assert.equal(error.outcome, outcome);
        assert.ok(error instanceof Error);
        assert.equal(error.cause, value);
      }
    }
  }));

test('a recovery failure whose read throws is classified unavailable and never as a retry marker', t =>
  eachValue(t, unreadable('recoveryKind'), async (_subtest, value) => {
    const classified = classifyRecoveryFailure(value);
    assert.equal(classified.state, 'unavailable');
    assert.equal(typeof classified.detail, 'string');
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, classified.detail), false);
  }));

test('a recovery fetch rejected with a value whose read throws rejects with that value or an Error carrying it', t =>
  eachValue(t, unreadable('status'), async (_subtest, value) => {
    // Not through `rejection`: resolving a promise with a Proxy whose get trap throws reads its `then`.
    let error;
    try { await recoveryFetch(async () => { throw value; }); } catch (caught) { error = caught; }
    assert.ok(error === value || (error instanceof Error && error.cause === value));
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, classifyRecoveryFailure(error).detail), false);
  }));

function acceptedMessage(t) {
  const { dir, state } = surfaceFixture();
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '101', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  return state;
}

function acknowledgedMessage(t) {
  const state = acceptedMessage(t);
  state.claimDispatch('101');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '101', nativeId: CODEX_ID, generation: 1 });
  return state;
}

function assertAcknowledgmentRetryRecorded(state) {
  const rows = state.listReceipts().filter(row => row.discord_id === '101' && row.kind === ACK.OUTCOME);
  assert.equal(rows.length, 1);
  const outcome = JSON.parse(rows[0].detail);
  assert.equal(outcome.outcome, 'unknown');
  assert.equal(outcome.attempt, 1);
  assert.equal(typeof outcome.error, 'string');
  assert.ok(Number.isFinite(outcome.retryAt));
}

test('a transport receipt rejected with a value whose read throws is recorded as unknown', t =>
  eachValue(t, unreadable('outcome'), async (subtest, value) => {
    const state = acceptedMessage(subtest);
    const delivery = createTransportReceiptDelivery({ state, sendTransportReceipt: async () => { throw value; } });
    await delivery.issueTransportReceipt({ id: '101', channelId: 'channel-codex' });
    assert.equal(state.getTransportReceipt('101').outcome.outcome, 'unknown');
  }));

test('an acknowledgment send rejected with a value whose read throws records an unknown outcome to retry', t =>
  eachValue(t, unreadable('visibility'), async (subtest, value) => {
    const state = acknowledgedMessage(subtest);
    await createAcknowledgmentDelivery({ state, send: async () => { throw value; } })('101');
    assertAcknowledgmentRetryRecorded(state);
  }));

test('an acknowledgment channel lookup rejected with a value whose read throws records an unknown outcome to retry', t =>
  eachValue(t, unreadable('status'), async (subtest, value) => {
    const state = acknowledgedMessage(subtest);
    const gateway = new DiscordGateway({
      state,
      client: { on() {}, off() {}, channels: { fetch: async () => { throw value; } }, async destroy() {} }
    });
    await gateway.deliverAcknowledgment('101');
    await gateway.stop();
    assertAcknowledgmentRetryRecorded(state);
  }));

test('a reply send rejected with a value whose read throws records the reply as unknown', { timeout: 15_000 }, t =>
  eachValue(t, unreadable('message'), async (subtest, value) => {
    const f = threadFixture(subtest);
    const stored = await parentReplyReady(f, '101');
    const deliverReply = createReplyDelivery({ state: f.state, sendReply: async () => { throw value; }, MESSAGE_STATES, classifyReplyError });
    const result = await deliverReply(stored, { status: stored.state, message: stored });
    assert.equal(result.message.state, MESSAGE_STATES.REPLY_UNKNOWN);
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLY_UNKNOWN);
    assert.equal(typeof f.state.getMessage('101').error, 'string');
  }));

const REPLY_DELIVERY_SITES = [
  { label: 'a reply preparation', setup: (_f, value) => ({ prepareReply: () => { throw value; } }) },
  { label: 'a reply claim', setup: (f, value) => { f.state.beginReply = () => { throw value; }; return {}; } },
  { label: 'a reply send', setup: (_f, value) => ({ sendReply: async () => { throw value; } }), stored: true }
];

for (const { label, setup, stored } of REPLY_DELIVERY_SITES) {
  test(`${label} that throws any value gives the reply delivery an Error`, { timeout: 15_000 }, t =>
    eachValue(t, NON_ERRORS, async (subtest, value) => {
      const f = threadFixture(subtest);
      const ready = await parentReplyReady(f, '101');
      const deliverReply = createReplyDelivery({ state: f.state, sendReply: async () => assert.fail('must not send'), MESSAGE_STATES,
        classifyReplyError, ...setup(f, value) });
      const result = await deliverReply(ready, { status: ready.state, message: ready });
      assert.ok(result.error instanceof Error);
      assert.equal(result.error.cause, value);
      if (stored) assert.equal(f.state.getMessage('101').error, result.error.message);
    }));
}

test('a native provider that throws any value records the message as not submitted', { timeout: 15_000 }, t =>
  eachValue(t, [...NON_ERRORS, { label: 'an object with no prototype that wrote', status: MESSAGE_STATES.UNCERTAIN,
    make: () => Object.assign(Object.create(null), { wrote: true }) }], async (subtest, value, { status }) => {
    const state = acceptNativeMessage(subtest);
    const provider = new ClaudeProvider({ post: async () => { throw value; } });
    const result = await dispatchAndObserve(state, '101', { codex: provider }, {
      dispatch: message => provider.dispatch({ ...message, endpoint: 'native.sock' })
    });
    assert.equal(result.status, status || 'not_submitted');
    assertRecordedFailure(state, result, value, status || MESSAGE_STATES.ACCEPTED);
  }));

test('a thrown number and a thrown empty string are stored with text that says what was thrown', { timeout: 15_000 }, t =>
  eachValue(t, [
    { label: 'a number', make: () => 42, text: /\b42\b/ },
    { label: 'an empty string', make: () => '', text: /empty string/ }
  ], async (subtest, value, { text }) => {
    assert.match(classifyRecoveryFailure(value).detail, text);
    const state = acceptNativeMessage(subtest);
    await dispatchAndObserve(state, '101', { codex: { async dispatch() { throw value; } } });
    assert.match(state.getMessage('101').error, text);
  }));

function enrollLaterThread(f, threadId) {
  const binding = f.state.getBinding('1000');
  f.state.enrollThread({ threadId, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: '100' }, binding);
  f.state.setThreadBaseline(threadId, '100', binding);
  f.state.markThreadBoundary(threadId, 'ready');
  f.channels.set(threadId, { ...f.channels.get('2000'), id: threadId });
  f.history.set(threadId, []);
}

test('a thread history lookup rejected with a value whose recoveryKind read throws ends the pass as an Error does', { timeout: 15_000 }, t =>
  eachValue(t, [{ label: 'an Error', make: () => new Error('history refused') }, ...unreadable('recoveryKind')], async (subtest, value) => {
    const f = intakeFixture(subtest);
    enrollLaterThread(f, '3000');
    f.fail({ kind: 'history', id: '2000', error: value });
    const result = await f.recover();
    assert.deepEqual({ ready: result.ready, error: result.error }, { ready: false, error: undefined });
    assert.equal(f.boundary('2000').state, 'unavailable');
    assert.equal(typeof f.boundary('2000').detail, 'string');
    assert.ok(f.calls.some(call => call.kind === 'history' && call.id === '3000'));
  }));

class UnreadableMessageError extends Error {
  get message() { throw new Error('message getter refused'); }
}

const throwingAt = (value, key) => Object.defineProperty(value, key, { get() { throw new Error(`${key} getter refused`); } });

test('caughtError gives an Error whose message is not readable text a message that is, and keeps it as the cause', () => {
  for (const value of [new UnreadableMessageError(), Object.assign(new Error('refused'), { message: 42 })]) {
    const converted = caughtError(value);
    assert.equal(typeof converted.message, 'string');
    assert.equal(converted.cause, value);
  }
});

test('a transport receipt send rejected with an Error whose message getter throws is recorded', async t => {
  const state = acceptedMessage(t);
  const delivery = createTransportReceiptDelivery({ state, sendTransportReceipt: async () => { throw new UnreadableMessageError(); } });
  await delivery.issueTransportReceipt({ id: '101', channelId: 'channel-codex' });
  assert.equal(state.getTransportReceipt('101').outcome.outcome, 'unknown');
});

test('a recovery failure keeps its deadline kind when its message is not readable text', () => {
  for (const error of [
    Object.assign(new UnreadableMessageError(), { recoveryKind: 'deadline' }),
    Object.assign(new Error('deadline'), { message: 42, recoveryKind: 'deadline' })
  ]) {
    const { detail } = classifyRecoveryFailure(error);
    assert.equal(typeof detail, 'string');
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, detail), true);
  }
});

test('a send failure keeps the answer one field gave when another field read throws', () => {
  assert.equal(classifyTransportReceiptError(throwingAt({ status: 403 }, 'message')), 'rejected');
  assert.equal(classifyTransportReceiptError(throwingAt({ outcome: 'sent', code: 429 }, 'status')), 'rate_limited');
  assert.equal(classifyReplyError(throwingAt({ status: 403 }, 'message')), 'failed');
});

const SOURCE_ROOT = path.join(__dirname, '..');
// Limits: a caught value handed to a function other than a `state` method, put in an array, returned or rethrown is not
// followed; an `instanceof` test is not flagged, since it throws only for a revoked Proxy or a throwing getPrototypeOf trap;
// and a `?.` read is not flagged, other than of `recoveryKind`, which is safe for undefined and null but not for a getter
// that throws. Only these entries are read, so not src/cli.js or src/state.js.
const WALKED_SOURCES = ['src/native.ts', 'src/native', 'src/native-transcript.ts', 'src/discord.js', 'src/discord', 'src/cli',
  'src/state', 'src/ordinary-bind'];
const DIRECT_CONVERSIONS_ALLOWED = {
  // Written only when the value carries a 400 to 404 status, so it is an object.
  'src/discord/outbound-delivery.js: error.visibility': 1,
  'src/discord/outbound-delivery.js: error.targetMessageId': 1,
  // Kept only to be rethrown.
  'src/state/schema/indexes.js: error': 2,
  'src/cli/claude-listeners.js: revokeError = error': 1,
  'src/cli/command-cleanup.js: cleanupFailure = error': 1,
  'src/discord/decision.ts: failure = error': 1,
  // Aliased only after `cause instanceof Error`.
  "src/discord/board-refresh.ts: error = cause instanceof Error ? cause as BoardTransportError : transportError(caughtError(cause).message, undefined, 'unknown', started)": 2,
  "src/discord/board-refresh.ts: error = cause instanceof Error ? cause as BoardTransportError : transportError(caughtError(cause).message, undefined, started ? 'unknown' : 'not_sent', started)": 1,
  // Read only after an `instanceof` test against this repository's own error classes.
  'src/discord/decision.ts: error.displayedPath': 1,
  'src/state/agent-routing.ts: error.message': 1,
  'src/state/status-history.js: error.message': 1,
  // Each try below calls only Node, SQLite and this repository's own code, which throw Error objects.
  'src/cli/binding-commands.js: error.message': 1,
  'src/cli/claude-listeners.js: error.message': 1,
  'src/cli/gateway-process.js: error.code': 2,
  'src/cli/ordinary-handoff.js: error.message': 1,
  'src/cli/recovery-commands.js: error.code': 2,
  'src/cli/recovery-commands.js: error.requestId': 1,
  'src/cli/runtime-custody.js: error.code': 1,
  'src/cli/runtime-lifecycle.js: error.code': 1,
  'src/ordinary-bind/codex.js: preflightError = error': 1,
  'src/state/message-read.js: error.message': 4,
  'src/state/native-reply-file.ts: (error as Error).message': 2,
  'src/state/reply-lifecycle.js: error.message': 1,
  'src/state/schema/indexes.js: error.message': 1,
  'src/state/topic-publication.js: error.message': 1
};

function sourceFiles(entry) {
  if (!fs.statSync(entry).isDirectory()) return [entry];
  return fs.readdirSync(entry).flatMap(name => sourceFiles(path.join(entry, name)))
    .filter(file => /\.(?:c|m)?[jt]s$/.test(file) && !file.endsWith('.d.ts'));
}

function caughtName(node) {
  if (ts.isCatchClause(node)) {
    const declaration = node.variableDeclaration;
    return declaration ? { binding: declaration.name, body: node.block } : null;
  }
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
  const call = node.parent;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
  const method = call.expression.name.text;
  const rejection = (method === 'catch' && call.arguments[0] === node) || (method === 'then' && call.arguments[1] === node);
  const [parameter] = node.parameters;
  return rejection && parameter ? { binding: parameter.name, body: node.body } : null;
}

function isWrapper(node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);
}

function isLogical(node) {
  return ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind);
}

const isStateWriter = callee => ts.isPropertyAccessExpression(callee) &&
  ((ts.isIdentifier(callee.expression) && callee.expression.text === 'state') ||
    (ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === 'state'));

const isNullish = node => node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined');

// Each of these coerces or walks its operand, which throws for a getter, a Proxy trap or an object with no prototype.
function isCoercion(user, value) {
  if (ts.isSpreadElement(user) || ts.isSpreadAssignment(user) || ts.isAwaitExpression(user)) return true;
  if (ts.isForInStatement(user)) return user.expression === value;
  if (ts.isCallExpression(user) && ts.isIdentifier(user.expression)) return ['String', 'Number'].includes(user.expression.text);
  if (!ts.isBinaryExpression(user)) return false;
  const operator = user.operatorToken.kind;
  if (operator === ts.SyntaxKind.InKeyword) return user.right === value;
  if (operator === ts.SyntaxKind.EqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsToken) {
    return !isNullish(user.left === value ? user.right : user.left);
  }
  return operator === ts.SyntaxKind.PlusToken;
}

// Returns the expression that converts or dereferences the caught value as if it were an Error, or null.
function directConversion(identifier) {
  let operand = identifier;
  while (isWrapper(operand.parent)) operand = operand.parent;
  const access = operand.parent;
  if ((ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) && access.expression === operand) {
    // recoveryKind() owns this field, so a `?.` read of it still goes around that owner.
    const ownedField = ts.isPropertyAccessExpression(access) && access.name.text === 'recoveryKind';
    return access.questionDotToken && !ownedField ? null : access;
  }
  let value = identifier;
  while (isWrapper(value.parent) || isLogical(value.parent) ||
    (ts.isConditionalExpression(value.parent) && value.parent.condition !== value)) value = value.parent;
  const user = value.parent;
  if (isCoercion(user, value)) return user;
  if (ts.isTemplateSpan(user) && user.expression === value) return user.parent;
  if (ts.isCallExpression(user) && user.arguments.includes(value) && isStateWriter(user.expression)) return user;
  // `cause` is the one field that keeps the raw value, beside the Error made from it.
  if ((ts.isPropertyAssignment(user) && user.initializer === value) || ts.isShorthandPropertyAssignment(user)) {
    return user.name.getText() === 'cause' ? null : user;
  }
  // An alias or a destructuring copy hides every later read of the value from this walk.
  if (ts.isVariableDeclaration(user) && user.initializer === value) return user;
  if (ts.isBinaryExpression(user) && user.operatorToken.kind === ts.SyntaxKind.EqualsToken && user.right === value) return user;
  return null;
}

function directConversions(fileName, text) {
  const kind = fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found = [];
  const shadows = (node, name) => (ts.isFunctionLike(node) &&
    node.parameters.some(parameter => ts.isIdentifier(parameter.name) && parameter.name.text === name)) ||
    (ts.isCatchClause(node) && node.variableDeclaration?.name.getText(source) === name);
  const visit = node => {
    const handler = caughtName(node);
    // A destructured parameter reads the caught value before anything in the handler can guard it.
    if (handler && !ts.isIdentifier(handler.binding)) found.push(`${fileName}: ${handler.binding.getText(source)}`);
    else if (handler) {
      const name = handler.binding.text;
      const scan = child => {
        if (child !== handler.body && shadows(child, name)) return;
        if (ts.isIdentifier(child) && child.text === name) {
          const parent = child.parent;
          const isName = (ts.isPropertyAccessExpression(parent) && parent.name === child) ||
            (ts.isPropertyAssignment(parent) && parent.name === child);
          const conversion = isName ? null : directConversion(child);
          if (conversion) found.push(`${fileName}: ${conversion.getText(source).replace(/\s+/g, ' ')}`);
        }
        ts.forEachChild(child, scan);
      };
      scan(handler.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function countBy(keys) {
  const counts = {};
  for (const key of keys.sort()) counts[key] = (counts[key] || 0) + 1;
  return counts;
}

test('the caught-value inventory flags each direct conversion of a caught value', () => {
  const probe = [
    'try { a(); } catch (e) { log(e.message); }',
    'p.catch(e => log(`failed: ${e}`));',
    'p.then(null, function (e) { return String(e?.message || e); });',
    "try { a(); } catch (e) { log('failed: ' + e); }",
    "try { a(); } catch (e) { e.outcome = 'x'; }",
    'try { a(); } catch (e) { log(caughtError(e).message); log(e?.code); if (e instanceof Error) throw e; throw e; }',
    'p.catch(e => [1].map(e => e.size));',
    'try { a(); } catch { b(); }',
    'try { a(); } catch ({ message }) { log(message); }',
    'p.catch(({ code }) => log(code));',
    'try { a(); } catch (e) { const { message } = e; const failure = e; log(failure.message); }',
    'let saved; try { a(); } catch (e) { saved = e; }',
    'try { a(); } catch (e) { state.markFailed(id, e); this.state.markUnknown(id, caughtError(e)); return { status, error: e }; }',
    'p.catch(error => ({ status, error }));',
    'try { a(); } catch (e) { throw new Error(caughtError(e).message, { cause: e }); }',
    "try { a(); } catch (e) { if ('code' in e || e == 'x' || e != null) log(Number(e)); }",
    'async function f() { try { a(); } catch (e) { log({ ...e }, [...e], await e); for (const k in e) log(k); } }',
    'p.catch(e => log(e?.recoveryKind, recoveryKind(e)));'
  ].join('\n');
  assert.deepEqual(countBy(directConversions('probe.js', probe)), countBy([
    'probe.js: e.message',
    'probe.js: `failed: ${e}`',
    'probe.js: String(e?.message || e)',
    "probe.js: 'failed: ' + e",
    'probe.js: e.outcome',
    'probe.js: { message }',
    'probe.js: { code }',
    'probe.js: { message } = e',
    'probe.js: failure = e',
    'probe.js: saved = e',
    'probe.js: state.markFailed(id, e)',
    'probe.js: error: e',
    'probe.js: error',
    "probe.js: 'code' in e",
    "probe.js: e == 'x'",
    'probe.js: Number(e)',
    'probe.js: ...e',
    'probe.js: ...e',
    'probe.js: await e',
    'probe.js: for (const k in e) log(k);',
    'probe.js: e?.recoveryKind'
  ]));
});

test('every catch in the walked sources converts a caught value through caughtError or classifyRecoveryFailure, or is listed', () => {
  const files = WALKED_SOURCES.flatMap(entry => sourceFiles(path.join(SOURCE_ROOT, entry)));
  const found = files.flatMap(file => directConversions(path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
  assert.deepEqual(countBy(found), DIRECT_CONVERSIONS_ALLOWED);
});

const SELF_FALLBACK_TEXTS_ALLOWED = {
  // Inside a try whose catch returns fixed text, so it never throws.
  'src/discord/recovery-handoff.js: String(error?.message ?? error)': 1,
  'src/scheduled-callback.js: String(error?.message ?? error)': 1,
  "src/state/reply-lifecycle.js: String(error?.message || error || 'reply failed')": 1,
  // File edited by the open #516 change.
  'src/discord/surface-consumer.js: String(dispatched.error.message || dispatched.error)': 1,
  "src/state/message-dispatch.js: String(detail?.message || detail || 'native observation unavailable')": 1
};

const unwrapped = node => (isWrapper(node) ? unwrapped(node.expression) : node);

function fallbackOperands(node) {
  const value = unwrapped(node);
  if (ts.isBinaryExpression(value) &&
    [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
    return [...fallbackOperands(value.left), ...fallbackOperands(value.right)];
  }
  return [value];
}

// `String(x.message || x)` and its template form call Error.prototype.toString on x when the message is empty, which
// reads `name` and throws for a getter that throws. caughtText answers the same question without throwing.
function selfFallbackTexts(fileName, text) {
  const kind = fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const compact = node => node.getText(source).replace(/\s+/g, '');
  const found = [];
  const visit = node => {
    const isStringCall = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'String';
    const operand = isStringCall ? node.arguments[0] : ts.isTemplateSpan(node) && node.expression;
    if (operand) {
      const operands = fallbackOperands(operand);
      const texts = operands.map(compact);
      const falls = operands.some(part => ts.isPropertyAccessExpression(part) && part.name.text === 'message' &&
        texts.includes(compact(unwrapped(part.expression))));
      if (falls) found.push(`${fileName}: ${(isStringCall ? node : node.parent).getText(source).replace(/\s+/g, ' ')}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('the self-fallback inventory flags text built from a value\'s message that falls back to the value itself', () => {
  const probe = [
    'log(String(e.message || e));',
    'log(String(e?.message ?? e));',
    'log(String((error as Error)?.message || error).slice(0, 9));',
    "log(String(detail?.message || detail || 'none'));",
    'log(`failed: ${e.message || e}`);',
    'log(String(caughtError(e).message || "x"), String(e.message), String(a.message || b), caughtText(e));'
  ].join('\n');
  assert.deepEqual(countBy(selfFallbackTexts('probe.ts', probe)), countBy([
    'probe.ts: String(e.message || e)',
    'probe.ts: String(e?.message ?? e)',
    'probe.ts: String((error as Error)?.message || error)',
    "probe.ts: String(detail?.message || detail || 'none')",
    'probe.ts: `failed: ${e.message || e}`'
  ]));
});

test('no source turns a caught value into text with String(value.message || value), or the site is listed', () => {
  const found = sourceFiles(path.join(SOURCE_ROOT, 'src'))
    .flatMap(file => selfFallbackTexts(path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
  assert.deepEqual(countBy(found), SELF_FALLBACK_TEXTS_ALLOWED);
});
