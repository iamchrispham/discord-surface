'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createBindingWakeController, GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { fixture } = require('./issue-thread-fixture');

const options = { timeout: 8000 };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function tick(t, elapsed) {
  t.mock.timers.tick(elapsed);
  for (let turn = 0; turn < 12; turn++) await flush();
}

async function startGateway(f) {
  const secret = path.join(f.dir, 'fixture.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.gateway.registerApplicationCommand = async () => {};
  f.gateway.recoverInbound = async () => {
    f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
    return { state: READINESS.READY, ready: true };
  };
  await f.gateway.start(secret);
}

function obstruct(f, id) {
  assert.equal(f.state.acceptDiscordMessage({
    id, channelId: f.parent.id, guildId: 'guild', authorId: 'operator', content: 'fixture', isBot: false
  }, { ready: true }).accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markUncertain(id, new Error('fixture lost transport confirmation'));
}

function recovery(t, f) {
  const wake = createBindingWakeController({
    getGateway: () => f.gateway, isReady: () => f.gateway.ready, isTransportReady: () => f.gateway.transportReady
  });
  t.after(() => wake.stop());
  let deliverWake = false;
  let response;
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key], GATEWAY_CAPABILITIES,
    openState: () => ({ paths: {}, state: new SurfaceState(f.state.dbPath) }),
    print: result => { response = result; },
    requestGatewayRecovery() {
      if (deliverWake) wake.request();
      return { requested: deliverWake };
    }
  });
  return { wake, approve(id, signalDelivered = false) {
    deliverWake = signalDelivered;
    recover({ 'message-id': id, resolution: 'not_submitted' });
    assert.equal(response.gatewayWake.requested, signalDelivered);
    assert.equal(response.state, MESSAGE_STATES.ACCEPTED);
  } };
}

function setup(t, { realWatch = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const scheduled = t.mock.method(globalThis, 'setTimeout');
  if (!realWatch) t.mock.method(fs, 'watch', () => ({ on() {}, close() {} }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const f = fixture(t);
  f.ready();
  return { f, scheduled, ...recovery(t, f) };
}

const ids = f => f.dispatched.map(message => message.id);

test('a separate SQLite writer approves a resend without a wake or a successor', options, async t => {
  const { f, wake, approve } = setup(t, { realWatch: true });
  const watch = fs.watch;
  let storeEvent;
  t.mock.method(fs, 'watch', function (directory, listener) {
    return watch(directory, (event, name) => {
      listener(event, name);
      if (!name || String(name).startsWith(path.basename(f.state.dbPath))) storeEvent?.();
    });
  });
  await startGateway(f);
  obstruct(f, '101');
  await f.gateway.acknowledgments.drain();
  const changed = new Promise(resolve => { storeEvent = resolve; });
  approve('101');
  await changed;
  await tick(t, 50);
  assert.deepEqual(ids(f), []);
  await tick(t, HANDOFF_MAX_DELAY_MS - 50);
  const atDeadline = ids(f);
  if (!atDeadline.length) {
    for (let check = 0; check < 9; check++) await tick(t, HANDOFF_MAX_DELAY_MS);
  }
  assert.deepEqual(atDeadline, ['101'],
    `expected dispatch by 60s, observed ${JSON.stringify(ids(f))} and ${f.state.getMessage('101').state} after ${atDeadline.length ? 60 : 600}s`);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);

  wake.request();
  await wake.wait();
  for (let check = 0; check < 9; check++) await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
});

test('idle Gateway keeps its baseline timers and a received wake dispatches immediately', options, async t => {
  const { f, scheduled, wake, approve } = setup(t);
  await startGateway(f);
  await tick(t, 50);
  const counts = [];
  for (let turn = 0; turn < 3; turn++) {
    const before = scheduled.mock.callCount();
    await tick(t, 100);
    counts.push(scheduled.mock.callCount() - before);
  }
  assert.deepEqual(counts, [1, 1, 1]);
  await f.gateway.acknowledgments.drain();
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  assert.deepEqual(ids(f), []);

  obstruct(f, '101');
  approve('101', true);
  await wake.wait();
  assert.deepEqual(ids(f), ['101']);
  const receipts = f.state.listReceipts().filter(row => row.discord_id === '101').map(row => row.kind);
  await f.gateway.acknowledgments.drain();
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
  assert.deepEqual(f.state.listReceipts().filter(row => row.discord_id === '101' && row.kind === 'dispatching').map(row => row.kind),
    receipts.filter(kind => kind === 'dispatching'));
});

test('the same owner check waits for binding readiness and preserves message order', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  obstruct(f, '102');
  f.state.markIntakeBoundary(f.parent.id, READINESS.PENDING, 'fixture holding intake');
  approve('102');
  approve('101');
  await f.gateway.acknowledgments.drain();
  for (const elapsed of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) await tick(t, elapsed);
  assert.deepEqual(ids(f), []);
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);

  f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101', '102']);
  await f.gateway.acknowledgments.drain();
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101', '102']);
});

test('startup finds an approved row and a stopped Gateway hands it back to SQLite', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  await f.gateway.acknowledgments.drain();
  obstruct(f, '101');
  approve('101');
  await f.gateway.acknowledgments.drain();
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  await f.gateway.stop();
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), []);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);

  f.replaceStoppedGateway();
  await startGateway(f);
  await tick(t, 50);
  await tick(t, HANDOFF_MAX_DELAY_MS - 50);
  assert.deepEqual(ids(f), ['101']);
});

test('a busy store retries on elapsed time and a withdrawn approval is not dispatched', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  approve('101');
  await f.gateway.acknowledgments.drain();
  const lookup = f.state.undispatchedResendApprovals.bind(f.state);
  let busy = true;
  t.mock.method(f.state, 'undispatchedResendApprovals', scope => {
    if (busy && scope?.includes('101')) throw Object.assign(new Error('fixture store busy'), { code: 'SQLITE_BUSY' });
    return lookup(scope);
  });
  await tick(t, 1000);
  assert.deepEqual(ids(f), []);
  busy = false;
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() - 300_000);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);

  obstruct(f, '102');
  approve('102');
  await f.gateway.acknowledgments.drain();
  f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REJECTED, '102');
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
});

test('when the wake and owner check run in the same tick only one dispatch claims the approval', options, async t => {
  const { f, wake, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  approve('101');
  await f.gateway.acknowledgments.drain();
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  wake.request();
  await tick(t, 1000);
  await wake.wait();
  assert.deepEqual(ids(f), ['101']);
  assert.equal(f.state.listReceiptsOfKind('dispatching', undefined, '101').length, 2);
});
