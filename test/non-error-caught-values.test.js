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
const { DiscordGateway } = require('../src/discord');
const { createOwnerAdmission } = require('../src/discord/owner-admission');
const { dispatchAndObserve } = require('../src/native');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { fetchDiscordChannel, sendDiscordMessage } = require('../src/discord/http-transport');
const {
  RECOVERY_DNS_MARKER_PREFIX,
  caughtError,
  classifyRecoveryFailure,
  isRetryableFetchBoundary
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
  eachValue(t, [...NON_ERRORS, { label: 'an object whose message is a number', make: () => ({ message: 42 }) }], async (subtest, value) => {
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

for (const { label, value } of [...FALSY, { label: UNREADABLE_LABEL, value: unreadableMessage() }]) {
  test(`a startup pass that throws ${label} is handed off and the held message is dispatched after the rerun`, { timeout: 30_000 }, async t => {
    const f = intakeFixture(t);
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
        .then(() => dispatchAndObserve(f.state, message.id, { codex: { async dispatch() { assert.fail('a failed claim must not dispatch'); } } }))));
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

const SOURCE_ROOT = path.join(__dirname, '..');
// Limits: a caught value handed to another function is not followed into it, and a `?.` read is not flagged, which is
// safe for undefined and null but not for a getter that throws. Only these entries are read, so not src/cli.js or src/state.js.
const WALKED_SOURCES = ['src/discord.js', 'src/discord', 'src/cli', 'src/state'];
const DIRECT_CONVERSIONS_ALLOWED = {
  // Read only after `error instanceof Error`.
  'src/discord.js: error.message': 1,
  // Written only when the value carries a 400 to 404 status, so it is an object.
  'src/discord/outbound-delivery.js: error.visibility': 1,
  'src/discord/outbound-delivery.js: error.targetMessageId': 1,
  // Read only after typeof, `in` and instanceof checks.
  'src/discord/recovery-fetch.ts: error.status': 1,
  'src/discord/recovery-fetch.ts: error.message': 1,
  // Read only after `error instanceof BindingError`.
  'src/state/agent-routing.ts: error.message': 1,
  // Each try below calls only Node, SQLite and this repository's own code, which throw Error objects.
  'src/cli/binding-commands.js: error.message': 1,
  'src/cli/claude-listeners.js: error.message': 1,
  'src/cli/gateway-process.js: error.code': 2,
  'src/cli/ordinary-handoff.js: error.message': 1,
  'src/cli/recovery-commands.js: error.code': 2,
  'src/cli/recovery-commands.js: error.requestId': 1,
  'src/cli/runtime-custody.js: error.code': 1,
  'src/cli/runtime-lifecycle.js: error.code': 1,
  'src/state/message-read.js: error.message': 2,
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
    return declaration && ts.isIdentifier(declaration.name) ? { name: declaration.name.text, body: node.block } : null;
  }
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
  const call = node.parent;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
  const method = call.expression.name.text;
  const rejection = (method === 'catch' && call.arguments[0] === node) || (method === 'then' && call.arguments[1] === node);
  const [parameter] = node.parameters;
  return rejection && parameter && ts.isIdentifier(parameter.name) ? { name: parameter.name.text, body: node.body } : null;
}

function isWrapper(node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);
}

function isLogical(node) {
  return ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind);
}

// Returns the expression that converts or dereferences the caught value as if it were an Error, or null.
function directConversion(identifier) {
  let operand = identifier;
  while (isWrapper(operand.parent)) operand = operand.parent;
  const access = operand.parent;
  if ((ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) && access.expression === operand) {
    return access.questionDotToken ? null : access;
  }
  let value = identifier;
  while (isWrapper(value.parent) || isLogical(value.parent) ||
    (ts.isConditionalExpression(value.parent) && value.parent.condition !== value)) value = value.parent;
  const user = value.parent;
  if (ts.isCallExpression(user) && ts.isIdentifier(user.expression) && user.expression.text === 'String') return user;
  if (ts.isTemplateSpan(user) && user.expression === value) return user.parent;
  if (ts.isBinaryExpression(user) && user.operatorToken.kind === ts.SyntaxKind.PlusToken) return user;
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
    if (handler) {
      const scan = child => {
        if (child !== handler.body && shadows(child, handler.name)) return;
        if (ts.isIdentifier(child) && child.text === handler.name) {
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
    'try { a(); } catch { b(); }'
  ].join('\n');
  assert.deepEqual(countBy(directConversions('probe.js', probe)), countBy([
    'probe.js: e.message',
    'probe.js: `failed: ${e}`',
    'probe.js: String(e?.message || e)',
    "probe.js: 'failed: ' + e",
    'probe.js: e.outcome'
  ]));
});

test('every catch in the walked sources converts a caught value through caughtError or classifyRecoveryFailure, or is listed', () => {
  const files = WALKED_SOURCES.flatMap(entry => sourceFiles(path.join(SOURCE_ROOT, entry)));
  const found = files.flatMap(file => directConversions(path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
  assert.deepEqual(countBy(found), DIRECT_CONVERSIONS_ALLOWED);
});
