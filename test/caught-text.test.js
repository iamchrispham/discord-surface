'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fixture: intakeFixture } = require('./helpers/intake-recovery-fixture');
const { fixture: surfaceFixture, liaisonReceiptFixture, CODEX_ID, CLAUDE_ID } = require('./surface-fixtures');
const { ClaudeChannel } = require('../src/claude-channel');
const socketOwnership = require('../src/claude/socket-ownership');
const { resolveCurrentClaudeCaller } = require('../src/cli');
const { fixture: interactionFixture, interaction, callbackOutcome, closeFixture } = require('./cs-interaction-fixture');
const { fixture: boardFixture, fakeFetch, refresh } = require('./board-refresh-fixture');
const { DiscordGateway } = require('../src/discord');
const { READINESS } = require('../src/state');
const { CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX } = require('../src/ordinary/constants');
const { BOARD_RECEIPT_KINDS } = require('../src/state/board-refresh');
const { parseCsInteraction, sendInteractionCallback } = require('../src/discord-interaction');
const { runLiaisonDraft } = require('../src/liaison');
const { createTransportReceiptDelivery } = require('../src/discord/transport-receipts');
const { errorMessage } = require('../dist/direct-post/request-values');
const {
  RECOVERY_DEADLINE_MARKER_PREFIX,
  caughtError,
  caughtMessage,
  caughtText,
  classifyRecoveryFailure,
  isRetryableFetchBoundary
} = require('../src/discord/recovery-fetch');

class NamedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NamedError';
  }
}

// Ordinary Errors, whose stored text must not change at any site.
const ORDINARY = [
  { label: 'an Error', make: () => new Error('lookup refused') },
  { label: 'an Error with an empty message', make: () => new Error('') },
  { label: 'a TypeError with no message', make: () => new TypeError() },
  { label: 'a named subclass with an empty message', make: () => new NamedError('') },
  { label: 'a named subclass', make: () => new NamedError('named failure') }
];

const throwingName = () => Object.defineProperty(new Error(''), 'name', {
  get() { throw new Error('name getter refused'); }
});

// String(value.message || value) throws for this value, since Error.prototype.toString reads its name.
const HOSTILE = { label: 'an Error with an empty message and a throwing name getter', make: throwingName };

class UnreadableMessageError extends Error {
  get message() { throw new Error('message getter refused'); }
}

// Counts reads so a test can tell one read from two.
function textOnce(text = 'lookup refused once') {
  const counter = { reads: 0 };
  const error = Object.defineProperty(new Error(), 'message', {
    configurable: true,
    get() {
      counter.reads += 1;
      if (counter.reads === 1) return text;
      throw new Error('message getter refused');
    }
  });
  return { error, counter };
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

// Each site's stored text for an ordinary Error equals this expression.
const selfFallbackText = value => String(value.message || value);

async function eachOrdinary(t, body) {
  for (const { label, make } of ORDINARY) {
    await t.test(label, async () => {
      const value = make();
      await body(value, selfFallbackText(value));
    });
  }
}

test('caughtText gives an ordinary Error the text String(error.message || error) gives', () => {
  for (const { label, make } of ORDINARY) {
    const error = make();
    assert.equal(caughtText(error), selfFallbackText(error), label);
  }
});

test('caughtText gives any other value the text of the Error caughtError makes from it', () => {
  for (const value of [undefined, null, 0, '', 'lookup refused', 42, {}, { message: 'canonical failure' }, { message: '' },
    { message: 42 }, Object.create(null), Symbol('caught')]) {
    const converted = caughtError(value);
    assert.equal(caughtText(value), selfFallbackText(converted));
  }
});

test('caughtMessage gives the message caughtError carries, and an ordinary Error its own message', () => {
  for (const { label, make } of ORDINARY) {
    const error = make();
    assert.equal(caughtMessage(error), String(error.message), label);
  }
  for (const value of [undefined, null, 'lookup refused', { message: 'canonical failure' }, { message: 42 }, Object.create(null)]) {
    assert.equal(caughtMessage(value), caughtError(value).message);
  }
});

test('caughtText and caughtMessage never throw, and read message once', () => {
  for (const value of [throwingName(), new UnreadableMessageError(), revokedProxy(),
    new Proxy({}, { get() { throw new Error('get trap refused'); } })]) {
    assert.equal(typeof caughtText(value), 'string');
    assert.equal(typeof caughtMessage(value), 'string');
  }
  assert.equal(caughtText(throwingName()), 'Error');
  const unprintableName = Object.assign(new Error(''), { name: { toString() { throw new Error('name toString refused'); } } });
  assert.equal(caughtText(unprintableName), 'Error');
  for (const read of [caughtText, caughtMessage]) {
    const { error, counter } = textOnce();
    assert.equal(read(error), 'lookup refused once');
    assert.equal(counter.reads, 1);
  }
});

test('direct-post errorMessage is caughtText', () => {
  assert.equal(errorMessage, caughtText);
});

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

async function transportReceiptError(t, value) {
  const state = acceptedMessage(t);
  const delivery = createTransportReceiptDelivery({ state, sendTransportReceipt: async () => { throw value; } });
  await delivery.issueTransportReceipt({ id: '101', channelId: 'channel-codex' });
  return state.getTransportReceipt('101').outcome;
}

test('a transport receipt send failure stores String(error.message || error) for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.equal((await transportReceiptError(t, error)).error, expected.slice(0, 200));
  }));

test('a transport receipt send failure is recorded for an Error whose message is read once', async t => {
  assert.equal((await transportReceiptError(t, throwingName())).error, 'Error');
  assert.equal((await transportReceiptError(t, new UnreadableMessageError())).outcome, 'unknown');
  const { error, counter } = textOnce();
  const recorded = await transportReceiptError(t, error);
  assert.equal(recorded.outcome, 'unknown');
  assert.equal(recorded.error, 'lookup refused once');
  assert.equal(counter.reads, 1);
});

test('a transport receipt send failure classifies and stores the one message it reads', async t => {
  const { error, counter } = textOnce('RateLimitError');
  const recorded = await transportReceiptError(t, error);
  assert.deepEqual({ outcome: recorded.outcome, error: recorded.error, reads: counter.reads },
    { outcome: 'rate_limited', error: 'RateLimitError', reads: 1 });
});

function dispatching(t) {
  const state = acceptedMessage(t);
  state.claimDispatch('101');
  return state;
}

test('a dispatch marked uncertain stores String(error.message || error) for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    const state = dispatching(t);
    state.markUncertain('101', error);
    assert.equal(state.getMessage('101').error, expected.slice(0, 1000));
    const receipt = state.listReceipts().filter(row => row.discord_id === '101' && row.kind === 'dispatch-uncertain').at(-1);
    assert.equal(JSON.parse(receipt.detail).error, expected.slice(0, 200));
  }));

test('a dispatch marked uncertain with an Error with a throwing name getter is recorded', t => {
  const state = dispatching(t);
  state.markUncertain('101', HOSTILE.make());
  assert.equal(state.getMessage('101').error, 'Error');
});

test('a dispatch marked uncertain stores the one message it reads in both the row and the receipt', t => {
  const state = dispatching(t);
  const { error, counter } = textOnce();
  state.markUncertain('101', error);
  const receipt = state.listReceipts().filter(row => row.discord_id === '101' && row.kind === 'dispatch-uncertain').at(-1);
  assert.deepEqual({ row: state.getMessage('101').error, receipt: JSON.parse(receipt.detail).error, reads: counter.reads },
    { row: 'lookup refused once', receipt: 'lookup refused once', reads: 1 });
});

async function liveAttachmentDetail(t, value) {
  const f = intakeFixture(t);
  await f.gateway.recordLiveAttachmentGap(f.message('101', '1000'), f.state.getBinding('1000'), value);
  return f.boundary('1000').detail;
}

test('a live attachment gap stores String(error.message || error) for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.equal(await liveAttachmentDetail(t, error), `live attachment intake failed for 101: ${expected.slice(0, 900)}`);
  }));

test('a live attachment gap caused by an Error with a throwing name getter is recorded', async t => {
  assert.equal(await liveAttachmentDetail(t, HOSTILE.make()), 'live attachment intake failed for 101: Error');
});

async function callbackReason(value) {
  const parsed = parseCsInteraction(interaction('callback-failure'), 'application');
  const result = await sendInteractionCallback(parsed, { fetchImpl: async () => { throw value; } });
  return result.reason;
}

test('an interaction callback request failure keeps String(error.message || error) as its reason for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.equal(await callbackReason(error), expected.slice(0, 200));
  }));

test('an interaction callback request failure with an Error with a throwing name getter returns a reason', async () => {
  assert.equal(await callbackReason(HOSTILE.make()), 'Error');
});

// Ends the callback before its request and aborts it afterwards, so nothing waits on dispatch.
function refusingSignal(value) {
  return { aborted: false, addEventListener() { this.aborted = true; throw value; }, removeEventListener() {} };
}

function interactionGateway(t) {
  const fixtureState = interactionFixture();
  t.after(() => closeFixture(fixtureState));
  const lines = [];
  const gateway = new DiscordGateway({
    state: fixtureState.state,
    client: { application: { id: 'application' }, on() {}, off() {}, async destroy() {} },
    interactionFetch: async () => assert.fail('the refused signal ends the callback first'),
    logger: line => lines.push(line)
  });
  return { gateway, state: fixtureState.state, lines };
}

async function interactionCallbackReason(t, value, id) {
  const { gateway, state } = interactionGateway(t);
  await gateway.handleInteraction(interaction(id), refusingSignal(value));
  return callbackOutcome(state, id)?.reason;
}

test('an interaction callback that throws stores String(error.message || error) as its reason for an ordinary Error', t => {
  let next = 0;
  return eachOrdinary(t, async (error, expected) => {
    next += 1;
    assert.equal(await interactionCallbackReason(t, error, `callback-${next}`), expected.slice(0, 200));
  });
});

test('an interaction callback that throws an Error with a throwing name getter is recorded', async t => {
  assert.equal(await interactionCallbackReason(t, HOSTILE.make(), 'callback-hostile'), 'Error');
});

async function rejectionReason(t, value) {
  const { gateway, lines } = interactionGateway(t);
  const parsed = parseCsInteraction(interaction('rejected'), 'application');
  const result = await gateway.sendInteractionRejection(parsed, 'binding-unavailable', refusingSignal(value));
  return { result, lines };
}

test('an interaction rejection callback that throws returns String(error.message || error) and logs the message for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    const { result, lines } = await rejectionReason(t, error);
    assert.deepEqual(result, { outcome: 'unknown', reason: expected.slice(0, 200) });
    assert.ok(lines.includes(`Discord interaction rejection callback failed: ${error.message}`), lines.join('\n'));
  }));

test('an interaction rejection callback that throws an Error with a throwing name getter returns and logs a reason', async t => {
  const { result, lines } = await rejectionReason(t, HOSTILE.make());
  assert.deepEqual(result, { outcome: 'unknown', reason: 'Error' });
  assert.ok(lines.includes('Discord interaction rejection callback failed: '), lines.join('\n'));
});

const CLAUDE_MESSAGE = { provider: 'claude', channelId: 'channel-claude', nativeId: 'claude-native', generation: 3,
  workspace: '/workspace', endpoint: 'claude.sock' };

function endpointDetail(value) {
  let detail;
  const gateway = {
    stopping: false,
    state: {
      getBinding: () => ({ ...CLAUDE_MESSAGE, active: true }),
      isOrdinaryBinding: () => true,
      setBindingReadiness(channelId, readiness, text) { detail = text; return null; }
    }
  };
  DiscordGateway.prototype.handleNativeUnavailable.call(gateway, CLAUDE_MESSAGE, value, { endpointUnavailable: true });
  return detail;
}

test('a Claude endpoint failure puts String(error.message || error) in its readiness detail for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.equal(endpointDetail(error), `${CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX} ${expected.slice(0, 900)}`);
  }));

test('a Claude endpoint failure with an Error with a throwing name getter or none stores a detail', () => {
  assert.match(endpointDetail(HOSTILE.make()), / Error$/);
  assert.match(endpointDetail(undefined), / unknown error$/);
});

async function liaisonError(value) {
  const { state } = liaisonReceiptFixture();
  try {
    const result = await runLiaisonDraft({ state, receiptId: '101', buildCommand: () => { throw value; } });
    assert.equal(result.reason, 'preview-failed');
    return result.error;
  } finally {
    state.close();
  }
}

test('a liaison preview failure keeps String(error.message || error) as its error text for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.equal(await liaisonError(error), expected.slice(0, 200));
  }));

test('a liaison preview failure with an Error with a throwing name getter returns error text', async () => {
  assert.equal(await liaisonError(HOSTILE.make()), 'Error');
});

async function boardError(t, value) {
  const f = boardFixture();
  t.after(() => {
    f.state.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  });
  const board = { content: 'old board' };
  const base = fakeFetch(board, []);
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'PATCH') throw value;
    return base(url, init);
  };
  const result = await refresh(f, 'new board', 'board-failure', fetchImpl);
  const stored = f.state.listReceipts().filter(row => row.kind === BOARD_RECEIPT_KINDS.OUTCOME).at(-1);
  return { returned: result.error, stored: JSON.parse(stored.detail).error };
}

test('a board update rejection stores and returns String(error.message || error) for an ordinary Error', t =>
  eachOrdinary(t, async (error, expected) => {
    assert.deepEqual(await boardError(t, error), { returned: expected.slice(0, 300), stored: expected.slice(0, 300) });
  }));

test('a board update rejected with an Error with a throwing name getter is recorded', async t => {
  assert.deepEqual(await boardError(t, HOSTILE.make()), { returned: 'Error', stored: 'Error' });
});

test('classifyRecoveryFailure reads message once and keeps the deadline kind', () => {
  const { error, counter } = textOnce();
  error.recoveryKind = 'deadline';
  assert.equal(classifyRecoveryFailure(error).detail, `${RECOVERY_DEADLINE_MARKER_PREFIX}lookup refused once`);
  assert.equal(counter.reads, 1);
  const unreadable = Object.assign(new UnreadableMessageError(), { recoveryKind: 'deadline' });
  assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, classifyRecoveryFailure(unreadable).detail), true);
  for (const { label, make } of ORDINARY) {
    const ordinary = make();
    assert.equal(classifyRecoveryFailure(ordinary).detail, ordinary.message, label);
  }
});

function rejectParentLookup(f, value) {
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = async id => {
    if (id !== '1000') return fetch(id);
    throw value;
  };
}

test('a parent channel lookup rejected with an Error whose message read throws records the parent and keeps the deadline kind', async t => {
  for (const make of [() => new UnreadableMessageError(), () => textOnce().error]) {
    const f = intakeFixture(t);
    rejectParentLookup(f, Object.assign(make(), { recoveryKind: 'deadline' }));
    const result = await f.recover();
    assert.equal(result.ready, false);
    assert.equal(f.boundary('1000').state, READINESS.UNAVAILABLE);
    assert.equal(isRetryableFetchBoundary(READINESS.UNAVAILABLE, f.boundary('1000').detail), true);
  }
});

test('a parent channel lookup rejected with an Error whose message is read once records that message', async t => {
  const f = intakeFixture(t);
  const { error, counter } = textOnce();
  rejectParentLookup(f, Object.assign(error, { recoveryKind: 'deadline' }));
  await f.recover();
  assert.equal(f.boundary('1000').detail, `${RECOVERY_DEADLINE_MARKER_PREFIX}lookup refused once`);
  assert.equal(counter.reads, 1);
});

test('a parent channel lookup reads recoveryKind once, so a deadline kind read once still marks the detail', async t => {
  const f = intakeFixture(t);
  let reads = 0;
  const error = Object.defineProperty(new Error('lookup refused'), 'recoveryKind', {
    get() {
      reads += 1;
      if (reads === 1) return 'deadline';
      throw new Error('recoveryKind getter refused');
    }
  });
  rejectParentLookup(f, error);
  await f.recover();
  assert.deepEqual({ detail: f.boundary('1000').detail, reads },
    { detail: `${RECOVERY_DEADLINE_MARKER_PREFIX}lookup refused`, reads: 1 });
});

test('a parent channel lookup rejected with an ordinary Error records its message', t =>
  eachOrdinary(t, async error => {
    const f = intakeFixture(t);
    rejectParentLookup(f, error);
    await f.recover();
    // The boundary stores an empty detail as null.
    assert.equal(f.boundary('1000').detail, error.message || null);
  }));

test('a Claude channel whose socket lock refuses with null rejects its start with that value', async t => {
  const socketDirectory = fs.mkdtempSync('/tmp/dss-');
  fs.chmodSync(socketDirectory, 0o700);
  t.after(() => fs.rmSync(socketDirectory, { recursive: true, force: true }));
  const socket = path.join(socketDirectory, 'listener.sock');
  const { dir, state } = surfaceFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(() => state.close());
  state.bind({ channelId: 'claude', guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir, endpoint: socket },
    { intakeCutoff: '100' });
  t.mock.method(socketOwnership, 'acquireSocketLock', () => { throw null; });
  const channel = new ClaudeChannel({ state, nativeId: CLAUDE_ID, socketPath: socket, mcp: { notification: async () => {} } });
  let refusal = 'started';
  try { await channel.start(); } catch (error) { refusal = error; }
  assert.equal(refusal, null);
});

test('the CLI Claude caller resolver reports a resolver module that throws null', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'caught-text-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'session-chat-binding.mjs'), 'throw null;\n');
  t.mock.method(os, 'homedir', () => home);
  await assert.rejects(resolveCurrentClaudeCaller(),
    { message: 'Claude caller resolver is unavailable: Non-Error value thrown: null' });
});
