'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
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
  assert.equal(retries()[0].recoverCommand, 'recover --intake-channel-id 2000');
  assert.equal(logs.filter(line => line.startsWith('Thread 2000 recovery deadline')).length, 10);
  assert.ok(logs.includes('Thread 2000 recovery deadline (10/10). Automatic retries ended. Run recover --intake-channel-id 2000.'));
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
    recoverCommand: 'recover --intake-channel-id 2000' };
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
