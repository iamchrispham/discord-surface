'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { SurfaceState } = require('../src/state');
const { GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { createRuntimeLifecycle } = require('../src/cli/runtime-lifecycle');
const { HANDOFF_INITIAL_DELAY_MS } = require('../src/discord/recovery-handoff');
const { recoveryFetch } = require('../src/discord/recovery-fetch');
const { publishThreadDeadlineRetries, threadDeadlineStatus } = require('../src/cli/thread-deadline-status');
const { fixture } = require('./helpers/intake-recovery-fixture');

const THREAD = '2000';
const MINUTE = 60_000;
const DEADLINE = 30_000;

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

async function advance(t, elapsed) {
  t.mock.timers.tick(elapsed);
  await flush();
}

async function startHeld(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let retries;
  const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
  f.enableDelivery();
  const fetched = Promise.withResolvers();
  const lateHistory = Promise.withResolvers();
  const readHistory = f.gateway.fetchHistory;
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.history.set(THREAD, [f.message('101', THREAD), f.message('102', THREAD)]);
  f.gateway.fetchHistory = (channel, options) => {
    if (channel.id !== THREAD) return readHistory(channel, options);
    fetched.resolve();
    return lateHistory.promise;
  };
  const startup = f.gateway.start(f.secret);
  await Promise.race([fetched.promise, startup.then(() => assert.fail('Startup never read thread history'))]);
  assert.ok(f.calls.some(call => call.kind === 'channel' && call.id === THREAD));
  await advance(t, DEADLINE);
  await startup;
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.match(f.boundary(THREAD).detail, /^Discord recovery deadline: /);
  assert.deepEqual(f.dispatched, []);
  return { f, lateHistory, readHistory, logs, retries: () => retries };
}

test('a startup deadline holds history until the scheduled try, then dispatches once in order', async t => {
  const { f, lateHistory, readHistory, logs } = await startHeld(t);
  const lookups = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
  f.gateway.fetchHistory = readHistory;
  await advance(t, MINUTE - 1);
  assert.equal(lookups(), 1, logs.join('\n'));
  await advance(t, 1);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);

  lateHistory.resolve(f.history.get(THREAD));
  await advance(t, 10 * MINUTE);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
});

test('ten timed deadlines use the refusal cadence, then leave the thread held with recovery advice', async t => {
  const { f, logs, retries } = await startHeld(t);
  const readCount = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
  const delays = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60];
  let expectedAt = Date.now();
  for (const [index, minutes] of delays.entries()) {
    expectedAt += minutes * MINUTE;
    assert.equal(retries()[0].attempts, index);
    assert.equal(retries()[0].nextTryAt, new Date(expectedAt).toISOString());
    await advance(t, expectedAt - Date.now() - 1);
    assert.equal(readCount(), 1 + index);
    await advance(t, 1);
    assert.equal(readCount(), 2 + index);
    await advance(t, DEADLINE);
    assert.equal(f.boundary(THREAD).state, 'unavailable');
  }
  await advance(t, 2 * 60 * MINUTE);
  assert.equal(readCount(), 11);
  assert.equal(retries()[0].attempts, 10);
  assert.equal(retries()[0].nextTryAt, null);
  assert.equal(retries()[0].recoverCommand, 'discord-surface recover --intake-channel-id 2000');
  assert.equal(logs.filter(line => line.startsWith('Thread 2000 recovery deadline')).length, 10);
  assert.ok(logs.includes('Thread 2000 recovery deadline (10/10). Automatic retries ended. Run discord-surface recover --intake-channel-id 2000'));
});

test('a due thread defers while another recovery runs, without using a try', async t => {
  const { f, readHistory, logs } = await startHeld(t);
  const readCount = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
  const other = '3000';
  f.state.bind({ ...f.state.getBinding('1000'), channelId: other,
    nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' });
  f.state.setIntakeBaseline(other, '100', 'fixture');
  f.state.markIntakeBoundary(other, 'ready');
  f.channels.set(other, { ...f.channels.get('1000'), id: other });
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => {
    if (channel.id !== other) return readHistory(channel, options);
    entered.resolve();
    return held.promise;
  };
  await advance(t, MINUTE - 1);
  const pass = f.gateway.recoverTransport('busy parent', undefined, [other]);
  await entered.promise;
  await advance(t, 1);
  assert.equal(readCount(), 1);
  assert.equal(logs.filter(line => line.startsWith('Thread 2000 recovery deadline')).length, 0);
  held.resolve([]);
  await pass;
  await advance(t, MINUTE);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
});

test('a slow timed read does not keep another due thread from becoming ready', async t => {
  const { f, readHistory } = await startHeld(t);
  const second = '3000';
  const binding = f.state.getBinding('1000');
  f.channels.set(second, { ...f.channels.get(THREAD), id: second });
  f.history.set(second, []);
  f.state.enrollThread({ threadId: second, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: '100' }, binding);
  f.state.setThreadBaseline(second, '100', binding);
  f.state.markThreadBoundary(second, 'unavailable', f.boundary(THREAD).detail, null, null, binding);
  const stuck = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => channel.id === THREAD ? stuck.promise : readHistory(channel, options);
  await advance(t, MINUTE);
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(f.boundary(second).state, 'ready');
  await f.gateway.stop();
  stuck.resolve(f.history.get(THREAD));
  await advance(t, MINUTE * 10);
  assert.deepEqual(f.dispatched, []);
});

test('a non-deadline history failure keeps its unavailable boundary without a timed retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const snapshots = [];
  const f = fixture(t, { onThreadDeadlineRetries: rows => snapshots.push(...rows) });
  f.fail({ id: THREAD, kind: 'history', error: new Error('fixture history rejected') });
  await f.gateway.start(f.secret);
  assert.equal(f.boundary(THREAD).detail, 'fixture history rejected');
  f.fail(null);
  await advance(t, 10 * MINUTE);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.equal(f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length, 1);
  assert.deepEqual(snapshots, []);
});

test('reconnect discards the old retry clock and recovers through the normal pass', async t => {
  const { f, readHistory, retries } = await startHeld(t);
  const readCount = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
  f.gateway.fetchHistory = readHistory;
  f.gateway.pauseConnection('fixture disconnect');
  assert.deepEqual(retries(), []);
  await advance(t, MINUTE);
  assert.equal(readCount(), 1);
  await f.gateway.beginReconnectRecovery('fixture reconnect');
  await f.gateway.consumer.waitForNativeWork();
  await advance(t, 10 * MINUTE);
  assert.deepEqual(retries(), []);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
});

test('retiring an enrolled thread cancels its pending retry', async t => {
  const { f, readHistory, retries } = await startHeld(t);
  const readCount = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
  f.gateway.fetchHistory = readHistory;
  f.gateway.retireDeletedThread(THREAD);
  assert.deepEqual(retries(), []);
  await advance(t, 10 * MINUTE);
  assert.equal(f.boundary(THREAD).active, false);
  assert.equal(readCount(), 1);
  assert.deepEqual(f.dispatched, []);
});

test('a failed deadline boundary write leaves the interrupted thread eligible for its next try', async t => {
  const { f, readHistory, retries } = await startHeld(t);
  const writeBoundary = f.state.markThreadBoundary;
  const fault = t.mock.method(f.state, 'markThreadBoundary', function (id, state, ...args) {
    if (id === THREAD && state === 'unavailable') throw new Error('fixture deadline write failed');
    return writeBoundary.call(this, id, state, ...args);
  });
  await advance(t, MINUTE);
  await advance(t, DEADLINE);
  assert.equal(f.boundary(THREAD).state, 'pending');
  assert.equal(retries()[0].attempts, 0);
  fault.mock.restore();
  f.gateway.fetchHistory = readHistory;
  await advance(t, MINUTE - DEADLINE);
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => message.id), ['101', '102']);
});

test('runtime status accepts only the retry snapshot for a live, matching binding', t => {
  const f = fixture(t);
  const pidFile = path.join(path.dirname(f.secret), 'runtime.pid');
  const runtime = { pid: 123, startedAt: new Date().toISOString(), state: 'running' };
  fs.writeFileSync(pidFile, JSON.stringify(runtime));
  const binding = f.state.getBinding('1000');
  f.state.markThreadBoundary(THREAD, 'unavailable', 'Discord recovery deadline: fixture', null, null, binding);
  const stopped = { threadId: THREAD, attempts: 10, nextTryAt: null, retriesExhausted: true,
    recoverCommand: 'discord-surface recover --intake-channel-id 2000' };
  const row = { ...stopped, parentChannelId: binding.channelId, generation: binding.generation };
  const project = () => threadDeadlineStatus(JSON.parse(fs.readFileSync(pidFile)), f.state.getReadiness(), [binding]);
  publishThreadDeadlineRetries(pidFile, { ...runtime, pid: 456 }, [row]);
  assert.deepEqual(project(), []);
  publishThreadDeadlineRetries(pidFile, runtime, [{ ...row, generation: binding.generation + 1 }]);
  assert.deepEqual(project(), []);
  publishThreadDeadlineRetries(pidFile, runtime, [row]);
  assert.deepEqual(project(), [stopped]);
  publishThreadDeadlineRetries(pidFile, runtime, []);
  assert.deepEqual(project(), []);
});

const PARENT = '1000';
const MESSAGES = ['101', '102'];
const THREAD_HANDOFF = `thread recovery follow-up ${THREAD}`;

function recoverFromCli(f) {
  const stateDir = path.dirname(f.secret);
  const paths = { stateDir, db: f.state.dbPath };
  const wake = createRuntimeLifecycle({}).createBindingWakeController({
    getGateway: () => f.gateway,
    isReady: () => f.gateway.ready,
    isTransportReady: () => f.gateway.transportReady
  });
  const commands = createRecoveryCommands({
    required: (args, flag) => args[flag],
    openState: () => ({ paths, state: new SurfaceState(paths.db) }),
    GATEWAY_CAPABILITIES,
    print: result => assert.equal(result.gatewayWake.requested, true),
    requestGatewayRecovery: (_paths, { requiredCapability }) => {
      assert.equal(requiredCapability, GATEWAY_CAPABILITIES.threadEnrollmentRecoveryWake);
      wake.request();
      return { requested: true };
    }
  });
  commands.recover({ 'intake-channel-id': THREAD, 'state-dir': stateDir });
  return wake.wait();
}

function outcomes({ f, retries }) {
  return {
    schedule: () => (retries() ?? []).map(row => [row.attempts, row.nextTryAt]),
    reads: () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length,
    async delivery(expected) {
      await f.gateway.consumer.waitForNativeWork();
      assert.deepEqual(f.dispatched.map(message => message.id), expected);
    }
  };
}

function at(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function holdHistory(f, readHistory) {
  const late = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => channel.id === THREAD ? late.promise : readHistory(channel, options);
  return late;
}

async function spendDeadlines(t, retries, count) {
  for (let index = 0; index < count; index++) {
    await advance(t, Date.parse(retries()[0].nextTryAt) - Date.now());
    await advance(t, DEADLINE);
  }
}

function replaceBinding(f) {
  const old = f.state.getBinding(PARENT);
  f.state.rebind({ ...old, nativeId: '22222222-2222-4222-8222-222222222222' }, { intakeCutoff: '100' });
  const binding = f.state.getBinding(PARENT);
  assert.notEqual(binding.generation, old.generation);
  f.state.setIntakeBaseline(PARENT, '100', 'replacement');
  f.state.markIntakeBoundary(PARENT, 'ready');
  f.state.setBindingReadiness(PARENT, 'ready', 'replacement', binding);
  assert.equal(f.state.getMessageRoute(PARENT).ready, true);
}

async function noMoreTimedReads(t, f, schedule, reads, delivery, expected = []) {
  assert.deepEqual(schedule(), []);
  await delivery(expected);
  await flush();
  const historyReads = () => f.calls.filter(call => call.kind === 'history' && call.id === THREAD).length;
  const finishedReads = historyReads();
  await advance(t, 2 * 60 * MINUTE);
  assert.equal(historyReads(), finishedReads);
  assert.equal(f.gateway.recoveryHandoff.isRetrying(THREAD_HANDOFF), false);
  await delivery(expected);
}

test('every deadline try ending assigns the next read or completes delivery', async t => {
  const rows = [
    ['ready and delivered', async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      await advance(t, MINUTE);
      assert.equal(f.boundary(THREAD).state, 'ready');
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ['ready but two delivery passes fail', async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      const reconcile = f.gateway._reconcilePending;
      const passes = [];
      t.mock.method(f.gateway, '_reconcilePending', async function (...args) {
        if (args[3]?.includes(THREAD)) {
          passes.push(Date.now());
          if (passes.length <= 2) throw new Error('database is locked');
        }
        return reconcile.apply(this, args);
      });
      await advance(t, MINUTE);
      assert.equal(f.boundary(THREAD).state, 'ready');
      assert.equal(f.gateway.recoveryHandoff.isPending(THREAD_HANDOFF), true);
      assert.deepEqual(schedule(), []);
      const first = Date.now();
      await advance(t, HANDOFF_INITIAL_DELAY_MS - 1);
      assert.deepEqual(passes, [first]);
      await advance(t, 1);
      await delivery([]);
      assert.equal(f.gateway.recoveryHandoff.isPending(THREAD_HANDOFF), true);
      await advance(t, 2 * HANDOFF_INITIAL_DELAY_MS);
      assert.deepEqual(passes, [first, first + HANDOFF_INITIAL_DELAY_MS, first + 3 * HANDOFF_INITIAL_DELAY_MS]);
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ...['deadline', 'HTTP 503', 'pending'].map(kind => [`delivery records ${kind} and returns`, async (t, { f, readHistory, retries, schedule, reads, delivery }) => {
      holdHistory(f, readHistory);
      await spendDeadlines(t, retries, 1);
      f.gateway.fetchHistory = readHistory;
      const reconcile = f.gateway._reconcilePending;
      const pending = kind === 'pending';
      const failure = kind === 'deadline'
        ? Object.assign(new Error('delivery lookup timed out'), { recoveryKind: 'deadline' })
        : await recoveryFetch(async () => { throw Object.assign(new Error('lookup failed'), { status: 503 }); }).catch(error => error);
      let recorded = false;
      t.mock.method(f.gateway, '_reconcilePending', async function (...args) {
        if (recorded || !args[3]?.includes(THREAD)) return reconcile.apply(this, args);
        recorded = true;
        if (pending) {
          f.state.markThreadBoundary(THREAD, 'pending', 'fixture coverage changed', null, null, f.state.getBinding(PARENT));
        } else {
          const message = f.state.getMessage(MESSAGES[0]);
          assert.ok(message);
          f.gateway.markThreadDeliveryUnavailable(message, failure);
        }
        return [];
      });
      await advance(t, Date.parse(retries()[0].nextTryAt) - Date.now());
      assert.equal(f.boundary(THREAD).state, pending ? 'pending' : 'unavailable');
      await delivery([]);
      const deadline = kind === 'deadline';
      const delay = deadline ? MINUTE : HANDOFF_INITIAL_DELAY_MS;
      assert.deepEqual(schedule(), deadline ? [[0, at(MINUTE)]] : []);
      assert.equal(f.gateway.recoveryHandoff.isPending(THREAD_HANDOFF), kind === 'HTTP 503');
      assert.equal(f.gateway.recoveryHandoff.isPending(`thread enrollment ${THREAD}`), pending);
      const before = reads();
      await advance(t, delay - 1);
      assert.equal(reads(), before);
      await advance(t, 1);
      assert.ok(reads() > before);
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }]),
    ...[
      ['HTTP 503', { status: 503 }],
      ['DNS', { error: Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'),
        { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: 'discord.com' }) }],
      ['network', { error: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) }]
    ].map(([name, failure]) => [`${name} transfers to recovery hand-off`, async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      f.fail({ id: THREAD, kind: 'history', ...failure });
      const handOff = f.gateway.handOffFailedRecovery;
      const countsAtTransfer = [];
      t.mock.method(f.gateway, 'handOffFailedRecovery', function (...args) {
        countsAtTransfer.push(schedule());
        return handOff.apply(this, args);
      });
      await advance(t, MINUTE);
      assert.equal(f.boundary(THREAD).state, 'unavailable');
      assert.equal(f.gateway.recoveryHandoff.isPending(THREAD_HANDOFF), true);
      assert.deepEqual(countsAtTransfer, [[[0, null]]]);
      assert.deepEqual(schedule(), []);
      await delivery([]);
      f.fail(null);
      const before = reads();
      await advance(t, HANDOFF_INITIAL_DELAY_MS - 1);
      assert.equal(reads(), before);
      await advance(t, 1);
      assert.ok(reads() > before);
      assert.equal(f.boundary(THREAD).state, 'ready');
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }]),
    ['a committed deadline spends one try, then the tenth ends the schedule', async (t, { f, readHistory, retries, schedule, reads, delivery }) => {
      holdHistory(f, readHistory);
      const first = at(MINUTE);
      await spendDeadlines(t, retries, 1);
      assert.deepEqual(schedule(), [[1, new Date(Date.parse(first) + 2 * MINUTE).toISOString()]]);
      await spendDeadlines(t, retries, 9);
      assert.deepEqual(schedule(), [[10, null]]);
      assert.equal(retries()[0].recoverCommand, `discord-surface recover --intake-channel-id ${THREAD}`);
      const exhaustedReads = reads();
      await advance(t, 2 * 60 * MINUTE);
      assert.equal(reads(), exhaustedReads);
      await delivery([]);
    }],
    ['a failed deadline write keeps the unspent time', async (t, { f, readHistory, schedule, reads, delivery }) => {
      holdHistory(f, readHistory);
      const write = f.state.markThreadBoundary;
      const fault = t.mock.method(f.state, 'markThreadBoundary', function (id, state, ...args) {
        if (id === THREAD && state === 'unavailable') throw new Error('database is locked');
        return write.call(this, id, state, ...args);
      });
      const next = at(2 * MINUTE);
      await advance(t, MINUTE);
      await advance(t, DEADLINE);
      assert.deepEqual(schedule(), [[0, next]]);
      fault.mock.restore();
      f.gateway.fetchHistory = readHistory;
      await advance(t, MINUTE - DEADLINE);
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ['a rate-limited lookup leaves the interrupted deadline unspent', async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      f.fail({ id: THREAD, kind: 'channel', status: 429 });
      const next = at(2 * MINUTE);
      await advance(t, MINUTE);
      assert.deepEqual(schedule(), [[0, next]]);
      assert.equal(f.boundary(THREAD).state, 'pending');
      assert.equal(f.gateway.recoveryHandoff.isRetrying(THREAD_HANDOFF), false);
      f.fail(null);
      await advance(t, MINUTE);
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ['a final failure leaves the thread held', async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      f.fail({ id: THREAD, kind: 'history', error: new Error('invalid history response') });
      await advance(t, MINUTE);
      assert.equal(f.boundary(THREAD).detail, 'invalid history response');
      await noMoreTimedReads(t, f, schedule, reads, delivery);
    }],
    ['another pass owns the due time without spending a try', async (t, { f, readHistory, schedule, reads, delivery }) => {
      const other = '3000';
      f.state.bind({ ...f.state.getBinding(PARENT), channelId: other,
        nativeId: '33333333-3333-4333-8333-333333333333' }, { intakeCutoff: '100' });
      f.state.setIntakeBaseline(other, '100', 'fixture');
      f.state.markIntakeBoundary(other, 'ready');
      f.channels.set(other, { ...f.channels.get(PARENT), id: other });
      const held = Promise.withResolvers();
      f.gateway.fetchHistory = (channel, options) => channel.id === other ? held.promise : readHistory(channel, options);
      await advance(t, MINUTE - 1);
      const pass = f.gateway.recoverTransport('busy parent', undefined, [other]);
      const before = reads();
      try {
        await advance(t, 1);
        assert.deepEqual(schedule(), [[0, at(MINUTE)]]);
        assert.equal(reads(), before);
      } finally {
        held.resolve([]);
        await pass;
      }
      f.gateway.fetchHistory = readHistory;
      await advance(t, MINUTE);
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ['ordinary catch-up takes over a running read', async (t, { f, readHistory, schedule, reads, delivery }) => {
      const late = holdHistory(f, readHistory);
      await advance(t, MINUTE);
      assert.deepEqual(schedule(), [[0, null]]);
      f.gateway.fetchHistory = readHistory;
      await f.gateway.catchUpLiveIntake(f.message('101', THREAD));
      late.resolve(f.history.get(THREAD));
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }],
    ...['recover', 'restart', 'reconnect'].flatMap(owner => ['ready', 'final', 'deadline'].map(result =>
      [`${owner} takes over and ends in ${result}`, async (t, { f, readHistory, retries, schedule, reads, delivery }) => {
        const late = holdHistory(f, readHistory);
        await spendDeadlines(t, retries, result === 'deadline' ? 9 : 1);
        await advance(t, Date.parse(retries()[0].nextTryAt) - Date.now());
        if (owner === 'restart') await f.reopen();
        if (owner === 'reconnect') f.gateway.pauseConnection('fixture disconnect');

        if (result === 'deadline') holdHistory(f, readHistory);
        else f.gateway.fetchHistory = readHistory;
        if (result === 'final') f.fail({ id: THREAD, kind: 'history', error: new Error('invalid history response') });
        const before = reads();
        const restart = async () => {
          await f.gateway.start(f.secret);
          await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
        };
        const pass = { recover: () => recoverFromCli(f), restart,
          reconnect: () => f.gateway.beginReconnectRecovery('fixture reconnect') }[owner]();
        await flush();
        assert.ok(reads() > before, `${owner} owns a new read`);
        late.resolve(f.history.get(THREAD));
        if (result === 'deadline') {
          await advance(t, DEADLINE);
          await pass;
          const initial = schedule();
          await spendDeadlines(t, retries, 1);
          assert.deepEqual([initial[0][0], schedule()[0][0], schedule()[0][1] === null], [0, 1, false]);
          assert.equal(initial[0][1], at(-DEADLINE));
          assert.equal(schedule()[0][1], at(2 * MINUTE - DEADLINE));
          f.gateway.fetchHistory = readHistory;
          await advance(t, 2 * MINUTE - DEADLINE);
        } else {
          await pass;
          assert.equal(f.boundary(THREAD).state, result === 'ready' ? 'ready' : 'unavailable');
        }
        await noMoreTimedReads(t, f, schedule, reads, delivery, result === 'final' ? [] : MESSAGES);
      }]
    )),
    ['a replacement binding cannot inherit the old due read', async (t, { f, readHistory, schedule, reads, delivery }) => {
      f.gateway.fetchHistory = readHistory;
      replaceBinding(f);
      const before = reads();
      await advance(t, MINUTE);
      assert.equal(reads(), before);
      await noMoreTimedReads(t, f, schedule, reads, delivery);
    }],
    ...[
      ['binding changes during the read', f => replaceBinding(f)],
      ['thread deleted', f => f.gateway.retireDeletedThread(THREAD)],
      ['thread unbound', f => f.state.unbind(PARENT)],
      ['Gateway stops', f => f.gateway.stop()]
    ].map(([name, retire]) => [name, async (t, { f, readHistory, schedule, reads, delivery }) => {
      const late = holdHistory(f, readHistory);
      await advance(t, MINUTE);
      assert.deepEqual(schedule(), [[0, null]]);
      await retire(f);
      late.resolve(f.history.get(THREAD));
      await flush();
      await noMoreTimedReads(t, f, schedule, reads, delivery);
    }]),
    ['refusal passes custody to refused-thread return', async (t, { f, readHistory, schedule, reads, delivery }) => {
      const late = holdHistory(f, readHistory);
      await advance(t, MINUTE);
      f.state.markThreadBoundary(THREAD, 'unavailable', 'Missing Access', null, null, f.state.getBinding(PARENT),
        undefined, undefined, f.boundary(THREAD), 'missing-access');
      await flush();
      assert.deepEqual(schedule(), []);
      await delivery([]);
      f.gateway.fetchHistory = readHistory;
      f.gateway.refusedThreadRecovery.nudge(THREAD);
      await advance(t, 0);
      late.resolve(f.history.get(THREAD));
      await noMoreTimedReads(t, f, schedule, reads, delivery, MESSAGES);
    }]
  ];

  for (const [name, exercise] of rows) {
    await t.test(name, async t => {
      const fixture = await startHeld(t);
      await exercise(t, { ...fixture, ...outcomes(fixture) });
    });
  }
});
