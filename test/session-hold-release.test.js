'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createBindingWakeController, GATEWAY_CAPABILITIES, main, requestGatewayRecovery } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { writePid } = require('../src/cli/runtime-custody');
const { HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { COURIER_RECEIPT_KINDS } = require('../dist/state/courier-route/constants');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');

const options = { timeout: 8000 };
const submittedIds = f => f.dispatched.map(message => message.id);
const cutoff = () => new Date(Date.now() + 5).toISOString();
const releases = f => f.state.listReceiptsOfKind('uncertain-hold-released').map(row => row.discord_id);

async function drain() {
  for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve));
}

async function cli(t, f, ...args) {
  const argv = process.argv;
  const write = process.stdout.write;
  const chunks = [];
  const output = t.mock.method(process.stdout, 'write', function (chunk, ...rest) {
    if (typeof chunk === 'string' && chunk.startsWith('{\n')) { chunks.push(chunk); return true; }
    return write.call(this, chunk, ...rest);
  });
  try {
    process.argv = [process.execPath, 'src/cli.js', ...args, '--state-dir', f.dir, '--db', f.state.dbPath];
    await main();
  } finally { process.argv = argv; output.mock.restore(); }
  assert.equal(chunks.length, 1);
  return JSON.parse(chunks[0]);
}

function recovering(t, f, old = false) {
  const wakes = [];
  const wake = createBindingWakeController({ getGateway: () => f.gateway, isReady: () => true,
    isTransportReady: () => !f.gateway.started || f.gateway.transportReady });
  t.after(() => wake.stop());
  const pidFile = path.join(f.dir, 'fixture-runtime.json');
  writePid(pidFile, 'guild', f.dir, f.state.dbPath);
  const { capabilities } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  const runtime = { state: 'running', pid: 27, capabilities: old
    ? [GATEWAY_CAPABILITIES.messageSettlementWake] : capabilities };
  let output;
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key], GATEWAY_CAPABILITIES,
    openState: () => ({ paths: {}, state: new SurfaceState(f.state.dbPath) }),
    print: value => { output = value; },
    requestGatewayRecovery: (paths, args) => requestGatewayRecovery(paths, {
      ...args, status: () => runtime, kill(pid, signal) {
        wakes.push([pid, signal]);
        wake.request();
      }
    })
  });
  return { wakes, wake, command(id = '101', resolution = 'hold_released') {
    recover({ 'message-id': id, resolution });
    return output;
  } };
}

function accept(f, id, channel = f.parent) {
  assert.equal(f.state.acceptDiscordMessage({
    id, channelId: channel.id, guildId: 'guild', authorId: 'operator', content: 'fixture', isBot: false
  }, { ready: true }).accepted, true);
}

function obstruct(f, id, channel = f.parent) {
  accept(f, id, channel);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markUncertain(id, new Error('transport lost confirmation'));
}

async function emit(f, id, channel = f.parent) {
  const event = f.message(id, channel);
  f.histories.get(channel.id).push(event);
  f.gateway.boundMessage(event);
  await drain();
}

function unknownDispatches(f, ...ids) {
  const dispatch = f.gateway.providers.codex.dispatch;
  f.gateway.providers.codex.dispatch = async message => {
    if (!ids.includes(message.id)) return dispatch(message);
    f.dispatched.push(message);
    return { status: 'uncertain', error: new Error('transport lost confirmation') };
  };
  f.gateway.providers.codex.observe = async message => ({ text: `answer for ${message.id}` });
}

function native(f, messageId = '101') {
  const { provider, nativeId, generation } = f.state.getMessage(messageId);
  return { messageId, provider, nativeId, generation };
}

function restoreParentIntake(f) {
  f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
  return { state: 'ready', ready: true };
}

async function startFixtureGateway(t, f) {
  const secret = path.join(f.dir, 'fixture.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.gateway.registerApplicationCommand = async () => {};
  f.gateway.recoverInbound = async () => restoreParentIntake(f);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  await f.gateway.start(secret);
}

async function heldResend(t, { crossRoute = false, setup = () => {} } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  f.ready();
  setup(f);
  await startFixtureGateway(t, f);
  const dispatch = f.gateway.providers.codex.dispatch;
  unknownDispatches(f, '101', '102');
  const running = recovering(t, f);
  await emit(f, '101');
  await emit(f, '102', crossRoute ? f.child : f.parent);
  await emit(f, '103');
  running.command();
  await running.wake.wait();
  await drain();
  assert.deepEqual(submittedIds(f), ['101', '102']);
  for (const seconds of [1, 2, 4, 8, 16, 32]) {
    t.mock.timers.tick(seconds * 1000);
    await drain();
  }
  f.gateway.providers.codex.dispatch = dispatch;
  const resend = await cli(t, f, 'recover', '--message-id', '101', '--resolution', 'not_submitted');
  assert.equal(resend.gatewayWake.requested, false);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  return { f, running };
}

for (const crossRoute of [false, true]) {
  test(`the hold check recovers an earlier resend when its wake is lost (${crossRoute ? 'two routes' : 'one route'})`, options, async t => {
    const { f, running } = await heldResend(t, { crossRoute });
    t.mock.timers.tick(HANDOFF_MAX_DELAY_MS - 1);
    await drain();
    assert.deepEqual(submittedIds(f), ['101', '102']);
    t.mock.timers.tick(1);
    await drain();
    assert.deepEqual(submittedIds(f), ['101', '102', '101']);
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);
    assert.equal(f.state.getMessage('102').state, MESSAGE_STATES.UNCERTAIN);
    assert.equal(f.state.getMessage('103').state, MESSAGE_STATES.ACCEPTED);

    running.wake.request();
    await running.wake.wait();
    t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
    await drain();
    assert.deepEqual(submittedIds(f), ['101', '102', '101']);
  });
}

test('periodic hold checks require approval to resend an earlier accepted message', options, async t => {
  for (const crossRoute of [false, true]) {
    await t.test(crossRoute ? 'two routes' : 'one route', options, async route => {
      const { f } = await heldResend(route, { crossRoute });
      const receiptKind = COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED;
      const other = new SurfaceState(f.state.dbPath);
      try {
        const update = other.db.prepare('UPDATE receipts SET kind=? WHERE discord_id=? AND kind=?');
        assert.equal(update.run('fixture-unapproved', '101', receiptKind).changes, 1);
      } finally { other.close(); }

      for (let check = 0; check < 10; check++) {
        route.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
        await drain();
      }

      assert.deepEqual(submittedIds(f), ['101', '102']);
      assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
      assert.equal(f.state.getMessage('102').state, MESSAGE_STATES.UNCERTAIN);
      assert.equal(f.state.getMessage('103').state, MESSAGE_STATES.ACCEPTED);
    });
  }
});

test('an earlier resend stays on the existing hold check after a store read fails', options, async t => {
  const { f } = await heldResend(t);
  const list = f.state.listMessagesInStates.bind(f.state);
  let checks = 0;
  t.mock.method(f.state, 'listMessagesInStates', (states, id, owner) => {
    if (++checks === 2) throw new Error('fixture resend lookup failure');
    return list(states, id, owner);
  });
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  await drain();
  assert.equal(checks, 2);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  assert.deepEqual(submittedIds(f), ['101', '102']);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  await drain();
  assert.deepEqual(submittedIds(f), ['101', '102', '101']);
  assert.equal(f.state.getMessage('103').state, MESSAGE_STATES.ACCEPTED);
});

for (const retire of ['stop', 'binding changed']) {
  test(`the hold check leaves the earlier resend untouched after ${retire}`, options, async t => {
    const isOwnerCheck = key => key.startsWith('owner hold ');
    let ownerChecks = 0;
    let ownerReads = 0;
    let checkingOwner = false;
    const { f } = await heldResend(t, { setup(fixture) {
      const { recoveryHandoff, state } = fixture.gateway;
      const retry = recoveryHandoff.retry;
      t.mock.method(recoveryHandoff, 'retry', (key, task, ...failures) => retry(key, () => {
        checkingOwner = typeof key === 'string' && isOwnerCheck(key);
        if (checkingOwner) ownerChecks++;
        try { return task(); } finally { checkingOwner = false; }
      }, ...failures));
      const read = state.listMessagesInStates.bind(state);
      t.mock.method(state, 'listMessagesInStates', (...args) => {
        if (checkingOwner) ownerReads++;
        return read(...args);
      });
    } });
    const handoff = f.gateway.recoveryHandoff;
    assert.equal(handoff.keys().some(key => isOwnerCheck(key) && handoff.isPending(key)), true);
    if (retire === 'stop') {
      await f.gateway.stop();
    } else {
      const other = new SurfaceState(f.state.dbPath);
      try {
        const update = other.db.prepare('UPDATE bindings SET generation = generation + 1 WHERE channel_id = ?').run(f.parent.id);
        assert.equal(update.changes, 1);
      } finally { other.close(); }
      assert.notEqual(f.state.getBinding(f.parent.id).generation, f.state.getMessage('103').generation);
    }
    ownerChecks = 0;
    ownerReads = 0;
    for (let tick = 0; tick < 2; tick++) {
      t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
      await drain();
    }
    assert.equal(ownerReads, 0);
    assert.equal(ownerChecks, retire === 'stop' ? 0 : 1);
    assert.deepEqual(submittedIds(f), ['101', '102']);
    assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  });
}

for (const hold of ['uncertain delivery', 'unready thread']) {
  test(`ten check intervals preserve an existing ${hold} hold`, options, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const f = fixture(t);
    f.ready();
    await startFixtureGateway(t, f);
    if (hold === 'uncertain delivery') {
      unknownDispatches(f, '101');
      await emit(f, '101');
      await emit(f, '102');
    } else {
      accept(f, '101', f.child);
      accept(f, '102', f.child);
      f.state.markThreadBoundary(f.child.id, 'pending');
      await emit(f, '103');
    }
    const status = await cli(t, f, 'status');
    assert.deepEqual(status.heldSessions.map(row => [row.messageId, row.waiting]), [['101', 1]]);
    const dispatches = submittedIds(f);
    assert.deepEqual(dispatches, hold === 'uncertain delivery' ? ['101'] : ['103']);
    for (const seconds of [1, 2, 4, 8, 16, 32]) {
      t.mock.timers.tick(seconds * 1000);
      await drain();
    }

    const countWrites = f.state.db.prepare('SELECT total_changes() AS count');
    const before = countWrites.get().count;
    const reads = t.mock.method(f.state, 'listMessagesInStates');
    for (let tick = 0; tick < 10; tick++) {
      t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
      await drain();
    }
    const writes = countWrites.get().count - before;
    t.diagnostic(JSON.stringify({ hold, dispatches: submittedIds(f), writes, reads: reads.mock.callCount() }));
    assert.equal(writes, 0);
    assert.deepEqual(submittedIds(f), dispatches);
    assert.equal(f.state.getMessage('102').state, MESSAGE_STATES.ACCEPTED);
  });
}

test('release wakes a running Gateway, advances both routes, and leaves only the next uncertainty holding', options, async t => {
  const f = fixture(t); f.ready();
  unknownDispatches(f, '101', '105');
  const r = recovering(t, f);
  for (const id of ['101', '102', '103', '104']) await emit(f, id, id === '104' ? f.child : f.parent);
  assert.deepEqual(submittedIds(f), ['101']);
  const before = await cli(t, f, 'status');
  assert.deepEqual(before.heldSessions.map(row => [row.messageId, row.waiting]), [['101', 3]]);
  assert.match(before.heldSessions[0].endsWith, /hold_released/);
  const result = r.command();
  await r.wake.wait();
  await drain();
  assert.deepEqual(r.wakes, [[27, 'SIGUSR2']]);
  assert.equal(result.gatewayWake.requested, true);
  assert.equal(result.state, 'uncertain');
  assert.deepEqual(submittedIds(f), ['101', '102', '103', '104']);
  const after = await cli(t, f, 'status');
  assert.deepEqual(after.held, []);
  assert.deepEqual(after.heldSessions, []);
  assert.deepEqual(after.releasedUncertain.map(row => [row.messageId, row.state, row.holdReleasedAt]),
    [['101', 'uncertain', result.holdReleasedAt]]);
  const message = await cli(t, f, 'status', '--message-id', '101');
  assert.equal(message.state, 'uncertain');
  assert.equal(message.holdReleasedAt, result.holdReleasedAt);
  assert.equal(r.command().duplicate, true);
  assert.deepEqual(r.wakes, [[27, 'SIGUSR2']]);
  assert.deepEqual(releases(f), ['101']);
  await emit(f, '105');
  await emit(f, '106', f.child);
  assert.deepEqual(submittedIds(f), ['101', '102', '103', '104', '105']);
  assert.deepEqual((await cli(t, f, 'status')).heldSessions.map(row => [row.messageId, row.waiting]), [['105', 1]]);
  r.command('105');
  await r.wake.wait();
  assert.deepEqual(submittedIds(f), ['101', '102', '103', '104', '105', '106']);
});

test('a late acknowledgment retires the release, and a late multipart answer references its source once', options, async t => {
  const f = fixture(t); f.ready();
  unknownDispatches(f, '101');
  const r = recovering(t, f);
  await emit(f, '101', f.child);
  await emit(f, '102');
  r.command();
  await r.wake.wait();
  await drain();
  assert.deepEqual(submittedIds(f), ['101', '102']);
  assert.equal(f.sends.find(send => send.content === 'answer for 102').reply, undefined);
  const input = native(f);
  assert.equal(recordNativeAcknowledgment(f.state, input).recorded, true);
  assert.equal(f.state.getMessage('101').state, 'submitted');
  assert.deepEqual(releases(f), []);
  const parts = ['late first part', 'late second part'];
  const reply = { ...input, text: parts.join(''), parts };
  assert.equal(f.state.recordNativeReply(reply).duplicate, false);
  assert.equal(f.state.recordNativeReply(reply).duplicate, true);

  const send = f.child.send;
  f.histories.set(f.child.id, []);
  f.child.send = async payload => {
    if (payload.reply && !f.histories.get(f.child.id).some(message => message.id === payload.reply.messageReference)) {
      assert.equal(payload.reply.failIfNotExists, false, 'deleted source must not cause Discord to reject the reply');
    }
    return send(payload);
  };
  await f.gateway.reconcilePending(cutoff());
  await f.gateway.reconcilePending(cutoff());
  assert.equal(f.state.getMessage('101').state, 'replied');
  assert.deepEqual(f.sends.filter(entry => parts.includes(entry.content)).map(entry => [entry.channelId, entry.content, entry.reply]), [
    [f.child.id, parts[0], { messageReference: '101', failIfNotExists: false }],
    [f.child.id, parts[1], undefined]
  ]);
  const status = await cli(t, f, 'status');
  assert.equal(status.releasedUncertain, undefined);
  assert.deepEqual(status.heldSessions, []);
});

test('a restart after a release without wake reads it before dispatching accepted work', options, async t => {
  const f = fixture(t); f.ready();
  obstruct(f, '101');
  accept(f, '102');
  accept(f, '103', f.child);
  const result = await cli(t, f, 'recover', '--message-id', '101', '--resolution', 'hold_released');
  assert.equal(result.gatewayWake.reason, 'gateway-not-running');
  await f.gateway.stop();
  const gateway = f.replaceStoppedGateway();
  const secret = path.join(f.dir, 'fixture.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
  f.client.login = async () => {};
  gateway.registerApplicationCommand = async () => {};
  gateway.recoverInbound = async () => restoreParentIntake(f);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const store = new SurfaceState(f.state.dbPath);
  try { store.recoverAfterRestart(); } finally { store.close(); }
  await gateway.start(secret);
  await gateway.reconcilePending(cutoff(), { allowPaused: true, readyOnly: true });
  await drain();
  assert.deepEqual(submittedIds(f), ['102', '103']);
  const status = await cli(t, f, 'status');
  assert.deepEqual(status.heldSessions, []);
  assert.equal(status.releasedUncertain[0].holdReleasedAt, result.holdReleasedAt);
});

test('release persists through reconnect and a failed predecessor read', options, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t); f.ready();
  obstruct(f, '101');
  const r = recovering(t, f);
  const list = f.state.listMessagesInStates.bind(f.state);
  let failedReads = 0;
  let outage = true;
  f.state.listMessagesInStates = (...args) => {
    if (outage) { failedReads++; throw new Error('simulated store read failure'); }
    return list(...args);
  };
  await emit(f, '102');
  await emit(f, '103', f.child);
  assert.ok(failedReads > 0);
  f.gateway.started = true;
  f.gateway.setTransportReady(true);
  f.gateway.boundDisconnect({}, 1006);
  assert.equal(f.gateway.transportReady, false);
  const result = r.command();
  assert.equal(result.state, 'uncertain');
  assert.deepEqual(submittedIds(f), []);
  f.gateway.recoverInbound = async () => restoreParentIntake(f);
  outage = false;
  await f.gateway.boundShardReady(0);
  await f.gateway.reconnectPromise;
  t.mock.timers.tick(1000);
  await drain();
  assert.deepEqual(submittedIds(f), ['102', '103']);
  assert.deepEqual((await cli(t, f, 'status')).heldSessions, []);
});

test('the first release of three uncertain deliveries does not waive the other two', options, async t => {
  const f = fixture(t); f.ready();
  for (const id of ['101', '102', '103']) obstruct(f, id);
  await emit(f, '104');
  const r = recovering(t, f);
  r.command();
  await r.wake.wait();
  assert.deepEqual(submittedIds(f), []);
  const status = await cli(t, f, 'status');
  assert.deepEqual(status.heldSessions.map(row => [row.messageId, row.waiting]), [['102', 1], ['103', 0]]);
  assert.deepEqual(status.releasedUncertain.map(row => row.messageId), ['101']);
  r.command('102');
  await r.wake.wait();
  r.command('103');
  await r.wake.wait();
  assert.deepEqual(submittedIds(f), ['104']);
});

test('an earlier Gateway without release support is not woken, and explicit resend works after release', options, async t => {
  const f = fixture(t); f.ready();
  obstruct(f, '101');
  const old = recovering(t, f, true);
  assert.equal(old.command().gatewayWake.reason, 'gateway-wake-unsupported');
  assert.deepEqual(old.wakes, []);
  const r = recovering(t, f);
  await emit(f, '102');
  assert.deepEqual(submittedIds(f), ['102']);
  r.command('101', 'not_submitted');
  await r.wake.wait();
  await drain();
  assert.deepEqual(submittedIds(f), ['102', '101']);
  assert.deepEqual(releases(f), []);
  assert.deepEqual((await cli(t, f, 'status')).heldSessions, []);
  assert.equal(f.sends.find(send => send.content === 'thread answer')?.reply, undefined);
});


for (const restart of [false, true]) {
  for (const crossRoute of [false, true]) {
    test(`an earlier resend goes before a later uncertainty (${restart ? 'restart' : 'running'}, ${crossRoute ? 'two routes' : 'one route'})`, options, async t => {
      const f = fixture(t); f.ready();
      const successfulDispatch = f.gateway.providers.codex.dispatch;
      unknownDispatches(f, '101', '102');
      const running = recovering(t, f);
      await emit(f, '101');
      await emit(f, '102', crossRoute ? f.child : f.parent);
      await emit(f, '103');
      running.command();
      await running.wake.wait();
      await drain();
      assert.deepEqual(submittedIds(f), ['101', '102']);
      const before = await cli(t, f, 'status');
      assert.deepEqual(before.heldSessions.map(row => [row.messageId, row.waiting]), [['102', 1]]);
      assert.deepEqual(before.releasedUncertain.map(row => row.messageId), ['101']);

      if (restart) await f.gateway.stop();
      f.gateway.providers.codex.dispatch = successfulDispatch;
      if (restart) {
        await cli(t, f, 'recover', '--message-id', '101', '--resolution', 'not_submitted');
        await assert.rejects(cli(t, f, 'recover', '--message-id', '101', '--resolution', 'not_submitted'), /message is not uncertain/);
        const gateway = f.replaceStoppedGateway();
        const secret = path.join(f.dir, 'fixture.env');
        fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
        f.client.login = async () => {};
        gateway.registerApplicationCommand = async () => {};
        gateway.recoverInbound = async () => restoreParentIntake(f);
        t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
        const store = new SurfaceState(f.state.dbPath);
        try { store.recoverAfterRestart(); } finally { store.close(); }
        await gateway.start(secret);
        await gateway.reconcilePending(cutoff(), { allowPaused: true, readyOnly: true });
      } else {
        running.command('101', 'not_submitted');
        assert.throws(() => running.command('101', 'not_submitted'), /message is not uncertain/);
        await running.wake.wait();
      }
      await drain();
      const after = await cli(t, f, 'status');
      assert.equal(after.releasedUncertain, undefined);
      assert.deepEqual(after.heldSessions.map(row => [row.messageId, row.waiting]), [['102', 1]]);
      const dispatchesBeforeRelease = submittedIds(f);
      const settle = restart ? recovering(t, f) : running;
      settle.command('102');
      await settle.wake.wait();
      await drain();
      assert.deepEqual((await cli(t, f, 'status')).heldSessions, []);
      assert.deepEqual(dispatchesBeforeRelease, ['101', '102', '101']);
      assert.deepEqual(submittedIds(f), ['101', '102', '101', '103']);
    });
  }
}


function captureStore(f) {
  return {
    files: fs.readdirSync(f.dir).sort(),
    hash: createHash('sha256').update(fs.readFileSync(f.state.dbPath)).digest('hex')
  };
}

test('release refuses every state except uncertain without writing to the store', options, async t => {
  const f = fixture(t); f.ready();
  const release = id => cli(t, f, 'recover', '--message-id', id, '--resolution', 'hold_released');
  const withoutMachineTag = () => f.state.db.prepare('DELETE FROM meta WHERE key=?').run('town-hall-machine-tag');
  const assertRefusal = async (id, error) => {
    withoutMachineTag();
    const before = captureStore(f);
    await assert.rejects(release(id), error);
    assert.deepEqual(captureStore(f), before, `release refusal for ${id} wrote to the store`);
  };

  await assertRefusal('999', /Message is unknown/);
  const other = { id: '3000' };
  f.state.bind({ channelId: other.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir },
    { intakeCutoff: '0' });
  accept(f, '301', other);
  await assertRefusal('301', /state accepted/);

  const update = f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?');
  for (const [index, state] of Object.values(MESSAGE_STATES).entries()) {
    const id = String(101 + index);
    accept(f, id);
    update.run(state, id);
    if (state === MESSAGE_STATES.UNCERTAIN) {
      withoutMachineTag();
      const result = await release(id);
      assert.equal(result.state, state);
      assert.ok(result.holdReleasedAt);
      assert.deepEqual(releases(f), [id]);
      continue;
    }
    await assertRefusal(id, new RegExp(`state ${state}\\.`));
  }
});

test('a release against a missing store creates no directory or database', options, async t => {
  const f = fixture(t);
  const before = fs.readdirSync(f.dir).sort();
  const dir = path.join(f.dir, 'missing');
  const missing = { dir, state: { dbPath: path.join(dir, 'surface.sqlite') } };
  await assert.rejects(cli(t, missing, 'recover', '--message-id', '999', '--resolution', 'hold_released'),
    /state database is missing|Message is unknown/);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
});

test('late acknowledgments cannot cross a binding change after release', options, async t => {
  const f = fixture(t); f.ready();
  const r = recovering(t, f);
  accept(f, '101', f.child);
  assert.equal(f.state.claimDispatch('101').claimed, true);
  f.state.markUncertain('101', new Error('transport lost confirmation'));
  r.command();
  const original = native(f);
  assert.throws(() => f.state.rebind({ ...f.state.getBinding(f.parent.id), nativeId: SUCCESSOR },
    { intakeCutoff: '0' }), /while work drains/);
  f.state.recordNativeReply({ ...original, text: 'settled before rebind' });
  await f.gateway.reconcilePending(cutoff());
  await drain();
  assert.equal(f.state.getMessage('101').state, 'replied');
  f.state.rebind({ ...f.state.getBinding(f.parent.id), nativeId: SUCCESSOR }, { intakeCutoff: '0' });
  assert.throws(() => recordNativeAcknowledgment(f.state, original), /stale/);
  assert.deepEqual(releases(f), []);
  assert.deepEqual(submittedIds(f), []);
});

test('thread deletion settles a released message and clears its active release', options, async t => {
  const f = fixture(t); f.ready();
  obstruct(f, '101', f.child);
  f.state.reconcileUncertain('101', 'hold_released');
  f.gateway.boundThreadDelete(f.child);
  assert.equal(f.state.getMessage('101').state, 'reply_failed');
  assert.deepEqual(releases(f), []);
  assert.deepEqual((await cli(t, f, 'status')).heldSessions, []);
});

test('the existing uncertain notice explains how to release and stays valid once released', options, async t => {
  const f = fixture(t); f.ready();
  f.gateway.started = true;
  f.gateway.setTransportReady(true);
  unknownDispatches(f, '101');
  await emit(f, '101');
  const notices = () => f.sends.filter(send => send.content.includes('may or may not have reached'));
  assert.equal(notices().length, 1);
  assert.match(notices()[0].content, /--resolution hold_released/);
  assert.match(notices()[0].content, /status --message-id 101/);
  await cli(t, f, 'recover', '--message-id', '101', '--resolution', 'hold_released');
  await f.gateway.reconcilePending(cutoff());
  assert.equal(notices().length, 1);
});
