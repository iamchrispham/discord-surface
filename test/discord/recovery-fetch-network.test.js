'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { fixture } = require('../helpers/intake-recovery-fixture');
const { CODEX_VALIDATION_KINDS } = require('../../src/native');
const { createBindingWakeController, openState, parseArgs, requestGatewayRecovery } = require('../../src/cli');
const { createRecoveryCommands } = require('../../src/cli/recovery-commands');
const { HANDOFF_INITIAL_DELAY_MS } = require('../../src/discord/recovery-handoff');
const {
  isRetryableFetchBoundary, isRetryableIntakeBoundary, recoveryFetch, retryPendingBoundaryDetail
} = require('../../src/discord/recovery-fetch');

const NETWORK_MARKER = /^Discord network failure during recovery: /;
const LEGACY_CONNECT_TIMEOUT = 'Connect Timeout Error (attempted address: discord.com:443, timeout: 10000ms)';

// The shapes discord.js REST rethrows from undici and Node sockets.
function transportError(message, fields) {
  return Object.assign(new Error(message), fields);
}
const connectTimeout = () => transportError(LEGACY_CONNECT_TIMEOUT, { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' });
const connectionReset = () => transportError('read ECONNRESET', { code: 'ECONNRESET', errno: -54, syscall: 'read' });
const TRANSIENT = [
  connectTimeout,
  connectionReset,
  () => transportError('other side closed', { name: 'SocketError', code: 'UND_ERR_SOCKET' }),
  () => transportError('Headers Timeout Error', { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' }),
  () => transportError('connect ETIMEDOUT 162.159.128.233:443', { code: 'ETIMEDOUT', syscall: 'connect' }),
  () => transportError('connect ECONNREFUSED 162.159.128.233:443', { code: 'ECONNREFUSED', syscall: 'connect' }),
  () => transportError('getaddrinfo EAI_AGAIN discord.com', { code: 'EAI_AGAIN', syscall: 'getaddrinfo', hostname: 'discord.com' }),
  () => new TypeError('fetch failed', { cause: connectTimeout() })
];

const flush = () => new Promise(resolve => setImmediate(resolve));

async function until(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return check();
}

function failOnce(f, id, error) {
  const fetch = f.gateway.client.channels.fetch.bind(f.gateway.client.channels);
  const readAt = [];
  f.gateway.client.channels.fetch = async channelId => {
    if (channelId === id) readAt.push(Date.now());
    if (channelId === id && readAt.length === 1) throw error;
    return fetch(channelId);
  };
  return readAt;
}

test('C1 recoveryFetch marks transient socket failures retryable and keeps the transport cause', async () => {
  for (const make of TRANSIENT) {
    const original = make();
    await assert.rejects(recoveryFetch(async () => { throw original; }), error => {
      assert.match(error.message, NETWORK_MARKER, original.message);
      assert.equal(error.cause, original);
      assert.equal(isRetryableFetchBoundary('unavailable', error.message), true);
      return true;
    });
  }
  assert.equal(
    retryPendingBoundaryDetail('startup', { state: 'unavailable', detail: 'Discord network failure during recovery: read ECONNRESET' }),
    'Discord recovery retry pending: startup after network failure'
  );
});

test('C1 terminal failures and recovery control keep their original error', async () => {
  const terminal = [
    transportError('Missing Access', { code: 50001, status: 403 }),
    transportError('Unknown Channel', { code: 10003, status: 404 }),
    Object.assign(connectTimeout(), { status: 401 }),
    transportError('permission denied', { code: 'EACCES' }),
    transportError('read ECONNRESET')
  ];
  terminal.push(new TypeError('fetch failed', { cause: Object.assign(connectTimeout(), { status: 401 }) }));
  for (const recoveryKind of [CODEX_VALIDATION_KINDS.DEADLINE, CODEX_VALIDATION_KINDS.STOPPED, 'stale', 'cancelled']) {
    terminal.push(Object.assign(connectionReset(), { recoveryKind }));
    terminal.push(Object.assign(new TypeError('fetch failed', { cause: connectTimeout() }), { recoveryKind }));
    terminal.push(new TypeError('fetch failed', { cause: Object.assign(connectTimeout(), { recoveryKind }) }));
  }
  for (const original of terminal) {
    await assert.rejects(recoveryFetch(async () => { throw original; }), error => error === original);
  }
});

for (const { id, kind } of [
  { id: '1000', kind: 'channel' }, { id: '1000', kind: 'history' },
  { id: '2000', kind: 'channel' }, { id: '2000', kind: 'history' }
]) {
  for (const make of [connectTimeout, connectionReset]) {
    test(`C1 ${id} ${kind} ${make().code} is retried and the route turns ready when the read succeeds`, { timeout: 5000 }, async t => {
      const f = fixture(t);
      f.fail({ id, kind, error: make() });
      await f.recover();
      assert.equal(f.boundary(id).state, 'unavailable');
      assert.match(f.boundary(id).detail, NETWORK_MARKER);

      await f.reopen();
      f.fail(null);
      f.calls.length = 0;
      await f.recover();
      assert.ok(f.calls.some(call => call.id === id && call.kind === kind), 'the healthy pass skipped the fresh read');
      assert.equal(f.boundary(id).state, 'ready');
      assert.equal(f.cursor(id), '100');
    });
  }
}

test('C2 only the exact undici and Node wording of a transient failure reads as a legacy retry', () => {
  const legacy = [
    LEGACY_CONNECT_TIMEOUT,
    'Connect Timeout Error (attempted addresses: 162.159.128.233:443, 162.159.135.232:443, timeout: 10000ms)',
    'Connect Timeout Error',
    'Headers Timeout Error',
    'Body Timeout Error',
    'other side closed',
    'Client network socket disconnected before secure TLS connection was established',
    'read ECONNRESET',
    'connect ETIMEDOUT 162.159.128.233:443',
    'connect ECONNREFUSED ::1:443',
    'getaddrinfo EAI_AGAIN discord.com'
  ];
  for (const detail of legacy) {
    assert.equal(isRetryableIntakeBoundary({ state: 'unavailable', detail }), true, detail);
    assert.equal(retryPendingBoundaryDetail('startup', { state: 'unavailable', detail }),
      'Discord recovery retry pending: startup after network failure');
  }
  const held = [
    { state: 'gap', detail: LEGACY_CONNECT_TIMEOUT },
    { state: 'unavailable', detail: `Claude endpoint unavailable before event write: ${LEGACY_CONNECT_TIMEOUT}` },
    { state: 'unavailable', detail: 'Codex transcript proof unavailable before event write: read ECONNRESET' },
    { state: 'unavailable', detail: 'connect ECONNREFUSED /tmp/claude.sock' },
    { state: 'unavailable', detail: 'getaddrinfo ENOTFOUND discord.com' },
    { state: 'unavailable', detail: 'getaddrinfo EAI_AGAIN example.com' },
    { state: 'unavailable', detail: 'Discord channel lacks ViewChannel or ReadMessageHistory' },
    { state: 'unavailable', detail: 'read ECONNRESET and more' }
  ];
  for (const boundary of held) assert.equal(isRetryableIntakeBoundary(boundary), false, boundary.detail);
});

for (const detail of [LEGACY_CONNECT_TIMEOUT, 'read ECONNRESET', 'other side closed']) {
  test(`C2 a parent held before this fix by "${detail}" is retried at the next start`, { timeout: 5000 }, async t => {
    const f = fixture(t);
    assert.ok(f.state.markIntakeBoundary('1000', 'unavailable', detail, '100', null));
    await f.reopen();
    f.calls.length = 0;
    await f.gateway.start(f.secret);
    assert.ok(f.calls.some(call => call.id === '1000' && call.kind === 'channel'), 'startup held the legacy boundary');
    assert.equal(f.boundary('1000').state, 'ready');
    assert.equal(f.state.getBinding('1000').readiness, 'ready');
    assert.equal(f.cursor('1000'), '100');
  });
}

function recoverCommand(f, wake, runtime) {
  const db = f.state.db.prepare('PRAGMA database_list').get().file;
  const parsed = parseArgs(['recover', '--state-dir', path.dirname(db), '--intake-channel-id', '1000']);
  let output;
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key],
    openState,
    print: value => { output = value; },
    gatewayProcessStatus: () => runtime,
    requestGatewayRecovery: (paths, options = {}) => requestGatewayRecovery(paths, {
      ...options, status: () => runtime, kill: (pid, signal) => { assert.equal(signal, 'SIGUSR2'); wake.request(); }
    }),
    GATEWAY_CAPABILITIES: require('../../src/ordinary-bind/constants').GATEWAY_CAPABILITIES
  });
  recover(parsed.args);
  return output;
}

function runningGateway(f) {
  const { GATEWAY_CAPABILITIES } = require('../../src/ordinary-bind/constants');
  return { state: 'running', pid: process.pid, capabilities: Object.values(GATEWAY_CAPABILITIES) };
}

test('C3 an explicit recover of a parent held by a connect timeout brings it to ready in a running Gateway', { timeout: 10000 }, async t => {
  const f = fixture(t);
  await f.gateway.start(f.secret);
  assert.ok(f.state.markIntakeBoundary('1000', 'unavailable', LEGACY_CONNECT_TIMEOUT, '100', null));
  const wake = createBindingWakeController({
    getGateway: () => f.gateway,
    isReady: () => f.gateway.ready === true,
    isTransportReady: () => f.gateway.transportReady === true,
    isStopping: () => false,
    logger: error => assert.fail(error.message)
  });
  f.calls.length = 0;

  const output = recoverCommand(f, wake, runningGateway(f));
  assert.equal(output.state, 'pending');
  await flush();
  await wake.wait();
  await f.gateway.recoveryHandoff.idle();
  assert.ok(f.calls.some(call => call.id === '1000' && call.kind === 'channel'),
    `the running Gateway never read the channel: ${JSON.stringify(f.boundary('1000'))}`);
  assert.equal(f.boundary('1000').state, 'ready');
  assert.equal(f.state.getBinding('1000').readiness, 'ready');
  assert.equal(output.gatewayWake.requested, true);
});

test('C3 a recover that cannot wake the Gateway says what the channel waits on', { timeout: 5000 }, async t => {
  const f = fixture(t);
  assert.ok(f.state.markIntakeBoundary('1000', 'unavailable', LEGACY_CONNECT_TIMEOUT, '100', null));
  const wake = { request: () => assert.fail('a stopped Gateway was signalled') };
  const output = recoverCommand(f, wake, { state: 'stopped', pid: null, reason: 'pid-file-missing' });
  assert.equal(output.state, 'pending');
  assert.deepEqual(output.gatewayWake, { requested: false, state: 'stopped', reason: 'gateway-not-running' });
});

test('C4 a connect timeout during a startup history channel read, then a success, delivers the held messages with no operator action', { timeout: 20000 }, async t => {
  const f = fixture(t);
  f.history.set('1000', [f.message('101', '1000'), f.message('102', '1000')]);
  const recoverTransport = f.gateway.recoverTransport.bind(f.gateway);
  let readAt;
  f.gateway.recoverTransport = (reason, ...args) => {
    if (reason === 'startup') readAt = failOnce(f, '1000', connectTimeout());
    return recoverTransport(reason, ...args);
  };
  f.enableDelivery();
  await f.gateway.start(f.secret);
  const heldAfterStart = f.boundary('1000');

  const delivered = () => f.replies.filter(reply => reply.channelId === '1000' && reply.content === 'recovered answer').length === 2;
  assert.equal(await until(delivered, 15000), true, `held messages were not delivered: ${JSON.stringify(f.boundary('1000'))}`);
  assert.equal(heldAfterStart.state, 'unavailable');
  assert.match(heldAfterStart.detail, NETWORK_MARKER);
  assert.ok(readAt[1] - readAt[0] >= HANDOFF_INITIAL_DELAY_MS, `the retry did not wait for the hand-off backoff: ${readAt}`);
  assert.equal(f.boundary('1000').state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id).sort(), ['101', '102']);
  assert.equal(f.state.getMessage('101').state, 'replied');
  assert.equal(f.state.getMessage('102').state, 'replied');
});
