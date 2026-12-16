'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { DiscordGateway } = require('../src/discord');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_NOT_RUN } = require('../src/discord/recovery-handoff');
const { listTownHallHolds } = require('../dist/state/town-hall-journal/held-children');
const { enrollChild } = require('./agent-message-fixtures');
const { TOKEN, GUILD, SOURCE, TARGET, TARGET_THREAD, openStore, bindSource, bindTarget, broadcastInput, childFor,
  childEvent, publishRoom } = require('./helpers/town-hall-receiving');

const MINUTE = 60_000;
const holds = state => state.getReadiness().heldTownHallChildren ?? [];
const endings = state => state.listReceiptsOfKind('town-hall-hold-ended').map(row => JSON.parse(row.detail));
const rejections = state => state.listReceiptsOfKind('intake-rejected').map(row => JSON.parse(row.detail));

function receiver(t, store, dispatched = [], history = new Map(), logs = []) {
  const { state } = store;
  const secret = state.requireConfig().secretFile;
  fs.writeFileSync(secret, `DISCORD_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  const channels = new Map();
  const client = Object.assign(new EventEmitter(), {
    user: { id: '901' }, async login(token) { assert.equal(token, TOKEN); }, async destroy() {},
    channels: { async fetch(id) { return channels.get(id); } }
  });
  const addChannel = (id, parentId = null) => channels.set(id, {
    id, parentId, guildId: GUILD, type: parentId ? ChannelType.PublicThread : ChannelType.GuildText,
    isThread: () => Boolean(parentId), archived: false, locked: false,
    permissionsFor: () => ({ has: () => true }), async send() { return { id: '99899' }; },
    messages: { async fetch() { return { async react() {} }; } }
  });
  for (const binding of state.listBindings()) addChannel(binding.channelId);
  for (const thread of state.listThreadEnrollments()) addChannel(thread.threadId, thread.parentChannelId);
  const provider = {
    async dispatch(message) {
      dispatched.push(message.id);
      recordNativeAcknowledgment(state, { provider: message.provider, messageId: message.id, nativeId: message.nativeId,
        generation: message.generation });
      return { status: 'submitted' };
    },
    async observe() { return { text: 'Received.' }; }
  };
  const gateway = new DiscordGateway({ state, client, logger: line => logs.push(line),
    providers: { codex: provider, claude: provider }, recoveryOptions: { ordinaryNativePreflight: async () => true },
    fetchHistory: async (channel, { after, limit }) => {
      const rows = history.get(channel.id) ?? [];
      return after ? rows.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit) : rows.slice(-limit);
    } });
  gateway.sendTransportReceipt = async () => null;
  t.after(() => gateway.stop());
  const wrap = input => ({ ...input, channel: channels.get(input.channelId), author: { id: input.authorId, bot: input.isBot } });
  function post(input, live = true) {
    const message = wrap(input);
    const rows = history.get(input.channelId) || [];
    rows.push(message);
    history.set(input.channelId, rows);
    if (live) client.emit('messageCreate', message);
    return message;
  }
  return { gateway, client, secret, history, post, dispatched, logs };
}

async function settle(t, gateway, ms = 0) {
  await Promise.allSettled([...gateway.inFlight]);
  t.mock.timers.tick(ms);
  await Promise.allSettled([...gateway.inFlight]);
  if (gateway.recoveryPromise) await gateway.recoveryPromise;
  await gateway.consumer.waitForNativeWork();
}

async function start(t, f) {
  await f.gateway.start(f.secret);
  await settle(t, f.gateway);
}

function enableClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
}

for (const cause of ['publication-incomplete', 'source-not-ready', 'machine-id-unreadable']) {
  test(`Gateway retries ${cause} after restart and past the history cursor`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, cause);
    const source = bindSource(store);
    const target = bindTarget(store);
    const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, target));
    if (cause !== 'publication-incomplete') publishRoom(store.state, broadcast.journalKey, '5000');
    const input = childEvent('1001', target, childFor(broadcast.plan, broadcast.journalKey));
    const f = receiver(t, store);
    await start(t, f);
    if (cause === 'source-not-ready') store.state.setBindingReadiness(SOURCE.channelId, READINESS.RECOVERING, 'fixture recovering');
    if (cause === 'machine-id-unreadable') store.machineId = null;
    const viaHistory = cause === 'publication-incomplete';
    const discordChild = f.post(input, !viaHistory);
    await settle(t, f.gateway);
    if (viaHistory) await f.gateway.recoverInbound(new AbortController().signal, 'test history');
    const [held] = holds(store.state);
    assert.equal(held?.cause, cause, JSON.stringify({ rejections: rejections(store.state), logs: f.logs, readiness: store.state.getReadiness() }));
    assert.equal(held.messageId, input.id);
    assert.equal(Date.parse(held.nextTryAt), Date.now() + MINUTE);
    assert.equal(store.state.getMessage(input.id), null);

    f.post({ ...input, id: '1002', isBot: false, authorId: '900', content: 'Continue with later work.' });
    await settle(t, f.gateway);
    assert.deepEqual(f.dispatched, ['1002'], JSON.stringify({ logs: f.logs, message: store.state.getMessage('1002') }));
    await f.gateway.recoverInbound(new AbortController().signal, 'test checkpoint');
    assert.equal(store.state.getThreadEnrollment(TARGET_THREAD).recoveredThroughId, '1002');
    await f.gateway.stop();

    if (cause === 'publication-incomplete') publishRoom(store.state, broadcast.journalKey, '5000');
    if (cause === 'source-not-ready') store.state.setBindingReadiness(SOURCE.channelId, READINESS.READY, 'fixture ready again');
    if (cause === 'machine-id-unreadable') store.machineId = 'machine-a';
    const dbPath = store.state.dbPath;
    store.state.close();
    store.state = new SurfaceState(dbPath, { machineIdReader: () => store.machineId });
    const restarted = receiver(t, store, f.dispatched, f.history);
    await start(t, restarted);
    assert.deepEqual(f.dispatched, ['1002', '1001']);
    assert.deepEqual(holds(store.state), []);
    assert.deepEqual(endings(store.state).map(row => [row.messageId, row.ending]), [['1001', 'delivered']]);
    assert.equal((await restarted.gateway.consumer.intakeMessage(discordChild, true)).accepted, false);
    await restarted.gateway.recoverInbound(new AbortController().signal, 'test history after cursor');
    await settle(t, restarted.gateway, MINUTE);
    assert.deepEqual(f.dispatched, ['1002', '1001']);
    assert.equal(store.state.listReceiptsOfKind('agent-message').length, 1);
    await restarted.gateway.stop();
  });
}

for (const cause of ['journal-missing', 'source-unbound']) {
  test(`Gateway treats ${cause} as final without retaining a child`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, 'receiver');
    const source = bindSource(store);
    const target = bindTarget(store);
    let journalState = store.state;
    if (cause === 'journal-missing') {
      const sender = openStore(t, 'sender');
      bindSource(sender);
      bindTarget(sender);
      journalState = sender.state;
    }
    const { broadcast } = journalState.createTownHallBroadcast(broadcastInput(source, target));
    publishRoom(journalState, broadcast.journalKey, '5000');
    if (cause === 'source-unbound') store.state.unbind(SOURCE.channelId);
    const f = receiver(t, store);
    await start(t, f);
    f.post(childEvent('1001', target, childFor(broadcast.plan, broadcast.journalKey)));
    await settle(t, f.gateway);
    assert.equal(rejections(store.state).findLast(row => row.discordId === '1001')?.townHallRefusal, cause);
    assert.equal(store.state.getMessage('1001'), null);
    assert.deepEqual(holds(store.state), []);
    assert.deepEqual(f.dispatched, []);
    await f.gateway.stop();
  });
}

function keep(store, source, target, id, deadlineAt = null) {
  const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, target, { broadcastId: `broadcast-${id}`, deadlineAt }));
  const event = childEvent(id, target, childFor(broadcast.plan, broadcast.journalKey));
  assert.equal(store.state.acceptDiscordMessage(event, { agentToken: TOKEN }).accepted, false);
  return { broadcast, event };
}

for (const clears of [true, false]) {
  test(`Gateway ${clears ? 'takes the final earlier try' : 'expires without a try at the deadline'}`, { timeout: 10000 }, async t => {
    enableClock(t);
    const begin = Date.now();
    const store = openStore(t, 'deadline');
    const source = bindSource(store);
    const target = bindTarget(store);
    const f = receiver(t, store);
    await start(t, f);
    const { broadcast } = keep(store, source, target, '1001', begin + 60 * MINUTE);
    const tries = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
    for (const minutes of [1, 2, 4, 8, 16]) await settle(t, f.gateway, minutes * MINUTE);
    assert.equal(Date.parse(holds(store.state)[0].nextTryAt), begin + 59 * MINUTE);
    await settle(t, f.gateway, MINUTE);
    if (clears) publishRoom(store.state, broadcast.journalKey, '5000');
    await settle(t, f.gateway, 27 * MINUTE);
    if (clears) {
      assert.deepEqual(f.dispatched, ['1001']);
      assert.deepEqual(endings(store.state).map(row => row.ending), ['delivered']);
    } else {
      const before = tries.mock.callCount();
      const receipts = store.state.listReceipts().length;
      await settle(t, f.gateway, MINUTE);
      assert.equal(tries.mock.callCount(), before);
      assert.equal(store.state.listReceipts().length, receipts + 1);
      assert.deepEqual(endings(store.state).map(row => row.ending), ['expired']);
      assert.equal(store.state.getMessage('1001'), null);
      assert.deepEqual(f.dispatched, []);
    }
    assert.deepEqual(holds(store.state), []);
  });
}

test('one Gateway pass ends 100 expired holds without trying the children', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'hundred-expire');
  const source = bindSource(store);
  const target = bindTarget(store);
  const children = [target, ...['104', '105', '106', '107'].map(id => enrollChild(store.state, TARGET, id, null))];
  const deadline = Date.now() + 2 * MINUTE;
  let id = 1000;
  for (const child of children) {
    for (let count = 0; count < 20; count++) keep(store, source, child, String(++id), deadline);
  }
  assert.equal(holds(store.state).length, 100);
  t.mock.timers.setTime(deadline);
  const f = receiver(t, store);
  const tries = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
  await start(t, f);
  assert.equal(tries.mock.callCount(), 0);
  assert.deepEqual(holds(store.state), []);
  const status = store.state.statusHistory({ all: true });
  const terminal = status.receipts.filter(row => row.kind === 'town-hall-hold-ended');
  assert.equal(terminal.length, 100);
  assert.equal(new Set(terminal.map(row => JSON.parse(row.detail).messageId)).size, 100);
  assert.ok(terminal.every(row => JSON.parse(row.detail).ending === 'expired'));
  assert.deepEqual(status.messages, []);
});

for (const mode of ['rejected', 'thrown', 'offline']) {
  test(`an accepted town hall batch handles reconciliation in the ${mode} case`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, `${mode}-reconciliation`);
    const source = bindSource(store);
    const target = bindTarget(store);
    const f = receiver(t, store);
    await start(t, f);
    const messageIds = ['1001', '1002'];
    for (const id of messageIds) {
      const { broadcast } = keep(store, source, target, id);
      publishRoom(store.state, broadcast.journalKey, '5000');
    }

    const key = `town hall accepted ${messageIds.join(' ')}`;
    const failure = new Error('fixture reconciliation rejection');
    const { gateway } = f;
    const handoff = gateway.recoveryHandoff;
    const attempt = t.mock.method(handoff, 'attempt');
    const retry = t.mock.method(handoff, 'retry');
    const unhandled = [];
    const onUnhandled = error => {
      unhandled.push(error.message);
      t.diagnostic(JSON.stringify({ unhandled, queued: handoff.keys() }));
    };
    process.prependListener('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    const reconcilePending = gateway.reconcilePending;
    let wasCalled = false;
    const reconcile = t.mock.method(gateway, 'reconcilePending', function (...args) {
      if (wasCalled) return reconcilePending.apply(this, args);
      wasCalled = true;
      if (mode === 'thrown') throw failure;
      return Promise.reject(failure);
    });

    await settle(t, gateway, MINUTE);
    await nextTurn();
    assert.deepEqual(holds(store.state), []);
    assert.ok(messageIds.every(id => store.state.getMessage(id)));
    assert.deepEqual({ unhandled, queued: handoff.keys() }, { unhandled: [], queued: [key] });
    assert.ok(handoff.isPending(key));
    assert.equal(attempt.mock.callCount(), 1);
    const [attemptKey, task] = attempt.mock.calls[0].arguments;
    assert.equal(attemptKey, key);
    assert.deepEqual(retry.mock.calls.map(call => call.arguments), mode === 'thrown' ? [] : [[key, task]]);
    assert.equal(reconcile.mock.callCount(), 1);
    assert.equal(f.logs.filter(line => line.includes(failure.message) &&
      (mode === 'thrown' || line.includes(messageIds.join(' ')))).length, 1);
    if (mode === 'offline') {
      gateway.setTransportReady(false);
      assert.equal(task(), HANDOFF_NOT_RUN);
    }

    await settle(t, gateway, HANDOFF_INITIAL_DELAY_MS);
    await handoff.idle();
    await nextTurn();
    assert.equal(handoff.isRetrying(key), false);
    assert.deepEqual(unhandled, []);
    assert.equal(reconcile.mock.callCount(), mode === 'offline' ? 1 : 2);
    if (mode !== 'offline') assert.deepEqual(reconcile.mock.calls[1].arguments, reconcile.mock.calls[0].arguments);
    assert.deepEqual(f.dispatched, mode === 'offline' ? [] : messageIds);
  });
}

function keepStartupBatch(store, count) {
  const source = bindSource(store);
  const target = bindTarget(store);
  const targets = [target, ...['104', '105'].map(id => enrollChild(store.state, TARGET, id, null))];
  const ids = Array.from({ length: count }, (_, i) => String(1001 + i));
  for (const [index, id] of [...ids].reverse().entries()) {
    keep(store, source, targets[Math.floor(index / 20)], id);
  }
  assert.equal(holds(store.state).length, count);
  assert.ok(holds(store.state).every(hold => Date.parse(hold.nextTryAt) > Date.now()));
  return ids;
}

const attemptedIds = spy => spy.mock.calls.map(call => call.arguments[0].record.messageId);

test('startup expires holds before filling its retry batches', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'startup-mixed-expiry');
  const source = bindSource(store);
  const expiredTarget = bindTarget(store);
  const liveTargets = ['104', '105'].map(id => enrollChild(store.state, TARGET, id, null));
  const deadline = Date.now() + MINUTE;
  const expiredIds = Array.from({ length: 5 }, (_, index) => String(1001 + index));
  for (const id of expiredIds) keep(store, source, expiredTarget, id, deadline);

  const liveIds = Array.from({ length: 40 }, (_, index) => String(1045 - index));
  for (const [index, id] of liveIds.entries()) {
    t.mock.timers.tick(1);
    keep(store, source, liveTargets[Math.floor(index / 20)], id);
  }
  t.mock.timers.setTime(deadline);
  const saved = listTownHallHolds(store.state);
  assert.equal(saved.length, 45);
  assert.ok(saved.filter(({ record }) => liveIds.includes(record.messageId))
    .every(({ record }) => record.nextTryAt > Date.now() && !record.startupTried));

  const f = receiver(t, store);
  const attempts = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
  await start(t, f);
  const expired = endings(store.state).map(({ messageId, ending }) => [messageId, ending]).sort();
  assert.deepEqual(expired, expiredIds.map(id => [id, 'expired']));
  assert.deepEqual(attemptedIds(attempts), liveIds.slice(0, 20), 'expired holds must leave all 20 first-batch slots available');

  await settle(t, f.gateway);
  assert.deepEqual(attemptedIds(attempts), liveIds);
  await settle(t, f.gateway);
  assert.deepEqual(attemptedIds(attempts), liveIds);
  assert.equal(Date.now(), deadline);
});

function setHoldRetryAt(state, messageId, nextTryAt, startupTried = false) {
  const saved = listTownHallHolds(state).find(hold => hold.record.messageId === messageId);
  const record = { ...saved.record, nextTryAt, startupTried };
  state.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(record), saved.key);
}

function refuseHoldWrites(state, messageId) {
  const { key } = listTownHallHolds(state).find(hold => hold.record.messageId === messageId);
  const { literal } = state.db.prepare('SELECT quote(?) AS literal').get(key);
  for (const [operation, row] of [['INSERT', 'NEW'], ['UPDATE', 'OLD'], ['DELETE', 'OLD']]) {
    state.db.exec(`CREATE TEMP TRIGGER refuse_hold_${operation} BEFORE ${operation} ON meta
      WHEN ${row}.key = ${literal}
      BEGIN SELECT RAISE(FAIL, 'fixture reschedule write refused'); END`);
  }
}

function failHoldRetry(t, gateway, messageId) {
  const retryTownHallChild = gateway.consumer.retryTownHallChild;
  return t.mock.method(gateway.consumer, 'retryTownHallChild', (saved, machineId) => {
    if (saved.record.messageId === messageId) throw new Error('fixture hold retry failure');
    return retryTownHallChild(saved, machineId);
  });
}

async function checkStartupReschedule(t, loggerThrows) {
  enableClock(t);
  const store = openStore(t, 'startup-write-refused');
  const ids = keepStartupBatch(store, 41);
  const [due] = ids;
  const began = Date.now();
  setHoldRetryAt(store.state, due, began);
  assert.ok(listTownHallHolds(store.state).every(({ record }) => !record.startupTried));
  refuseHoldWrites(store.state, due);
  const f = receiver(t, store);
  if (loggerThrows) {
    f.gateway.logger = line => {
      f.logs.push(line);
      if (/^(Town hall hold retry failed for|Could not reschedule town hall hold)/.test(line)) {
        throw new Error('injected diagnostic failure');
      }
    };
  }
  const attempts = failHoldRetry(t, f.gateway, due);

  await start(t, f);
  const batchSizes = [attempts.mock.callCount()];
  for (let pass = 0; pass < 4; pass += 1) {
    const before = attempts.mock.callCount();
    await settle(t, f.gateway);
    const size = attempts.mock.callCount() - before;
    if (!size) break;
    batchSizes.push(size);
  }

  assert.equal(Date.now(), began);
  assert.equal(attemptedIds(attempts).filter(id => id === due).length, 1, `batches at time 0: ${batchSizes.join(', ')}`);
  assert.deepEqual(batchSizes, [20, 20, 1]);
  assert.deepEqual(attemptedIds(attempts), ids);
  assert.equal(f.logs.filter(line => line.includes('fixture reschedule write refused')).length, 1);
  assert.equal(Date.parse(holds(store.state).find(hold => hold.messageId === due).nextTryAt), began);

  await settle(t, f.gateway, MINUTE - 1);
  assert.deepEqual(attemptedIds(attempts), ids);
  await settle(t, f.gateway, 1);
  assert.equal(attemptedIds(attempts)[ids.length], due);
  assert.equal(attemptedIds(attempts).filter(id => id === due).length, 2);
}

test('a failed reschedule in the first batch waits a minute after startup drains', { timeout: 10000 }, t => checkStartupReschedule(t, false));
test('a failed reschedule in the first batch waits a minute after startup drains when reporting throws', { timeout: 10000 }, t => checkStartupReschedule(t, true));

for (const phase of ['in the last startup batch', 'after startup']) {
  test(`a failed reschedule ${phase} waits a minute`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, 'write-refused');
    const [due] = keepStartupBatch(store, 1);
    const afterStartup = phase === 'after startup';
    const initialDelay = afterStartup ? 1000 : 0;
    setHoldRetryAt(store.state, due, Date.now() + initialDelay, afterStartup);
    refuseHoldWrites(store.state, due);
    const f = receiver(t, store);
    const attempts = failHoldRetry(t, f.gateway, due);

    await start(t, f);
    if (afterStartup) {
      assert.deepEqual(attemptedIds(attempts), []);
      await settle(t, f.gateway, initialDelay);
    }
    assert.deepEqual(attemptedIds(attempts), [due]);
    assert.equal(f.logs.filter(line => line.includes('fixture reschedule write refused')).length, 1);
    await settle(t, f.gateway, MINUTE - 1);
    assert.deepEqual(attemptedIds(attempts), [due]);
    await settle(t, f.gateway, 1);
    assert.deepEqual(attemptedIds(attempts), [due, due]);
  });
}

test('a lifecycle epoch change forgets the old startup reschedule failure', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'startup-write-lifecycle');
  const ids = keepStartupBatch(store, 41);
  const [due] = ids;
  setHoldRetryAt(store.state, due, Date.now());
  refuseHoldWrites(store.state, due);
  const f = receiver(t, store);
  const attempts = failHoldRetry(t, f.gateway, due);

  await start(t, f);
  assert.deepEqual(attemptedIds(attempts), ids.slice(0, 20));
  assert.equal(f.logs.filter(line => line.includes('fixture reschedule write refused')).length, 1);

  f.gateway.lifecycleEpoch += 1;
  store.state.db.exec('DROP TRIGGER refuse_hold_UPDATE');
  setHoldRetryAt(store.state, due, Date.now() + 1000, true);
  await settle(t, f.gateway);
  await settle(t, f.gateway);
  assert.deepEqual(attemptedIds(attempts), ids);
  await settle(t, f.gateway, 999);
  assert.deepEqual(attemptedIds(attempts), ids);
  await settle(t, f.gateway, 1);
  assert.deepEqual(attemptedIds(attempts), [...ids, due]);
});

for (const count of [40, 41]) {
  test(`startup drains ${count} future-dated town hall holds in oldest-first batches`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, `startup-${count}`);
    const ids = keepStartupBatch(store, count);
    const f = receiver(t, store);
    const retryTownHallChild = f.gateway.consumer.retryTownHallChild;
    const attempts = t.mock.method(f.gateway.consumer, 'retryTownHallChild', (saved, machineId) => {
      if (count === 41 && saved.record.messageId === ids[0]) throw new Error('fixture startup intake failure');
      return retryTownHallChild(saved, machineId);
    });
    const began = Date.now();
    await start(t, f);
    assert.equal(attempts.mock.callCount(), 20);
    for (let expected = 40; expected < count + 20; expected += 20) {
      await settle(t, f.gateway);
      assert.equal(attempts.mock.callCount(), Math.min(expected, count));
    }
    await settle(t, f.gateway);
    assert.equal(Date.now(), began);
    assert.deepEqual(attemptedIds(attempts), ids);
    if (count === 41) {
      const failed = holds(store.state).find(hold => hold.messageId === ids[0]);
      assert.equal(Date.parse(failed.nextTryAt), began + MINUTE);
      assert.equal(f.logs.filter(line => line.includes('fixture startup intake failure')).length, 1);
    }
  });
}

test('a due hold that advances its interval is tried once during startup', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'startup-due');
  const ids = keepStartupBatch(store, 40);
  t.mock.timers.tick(MINUTE);
  const f = receiver(t, store);
  const attempts = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
  const began = Date.now();
  await start(t, f);
  assert.equal(attempts.mock.callCount(), 20);
  await settle(t, f.gateway);
  await settle(t, f.gateway);
  assert.equal(Date.now(), began);
  assert.deepEqual(attemptedIds(attempts), ids);
  assert.ok(holds(store.state).every(hold => Date.parse(hold.nextTryAt) === began + 2 * MINUTE));
});

test('Gateway ends a due hold that expires during the machine ID read without trying it', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'expires-during-machine-read');
  const source = bindSource(store);
  const target = bindTarget(store);
  const deadline = Date.now() + 2 * MINUTE;
  keep(store, source, target, '1001', deadline);
  keep(store, source, target, '1002');
  t.mock.timers.setTime(deadline - 1);
  const saved = listTownHallHolds(store.state);
  assert.equal(saved.length, 2);
  assert.ok(saved.every(({ record }) => record.nextTryAt <= Date.now()));

  const f = receiver(t, store);
  const attempts = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
  t.mock.method(store.state, 'readMachineId', () => {
    t.mock.timers.setTime(deadline);
    return store.machineId;
  }, { times: 1 });
  await start(t, f);

  assert.deepEqual(attemptedIds(attempts), ['1002']);
  assert.deepEqual(endings(store.state).map(({ messageId, ending }) => [messageId, ending]), [['1001', 'expired']]);
  assert.deepEqual(holds(store.state).map(hold => hold.messageId), ['1002']);
});

test('a lifecycle epoch change resets the attempts from an interrupted startup', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'startup-lifecycle');
  const ids = keepStartupBatch(store, 41);
  t.mock.timers.tick(MINUTE);
  const f = receiver(t, store);
  const attempts = t.mock.method(f.gateway.consumer, 'retryTownHallChild');
  await start(t, f);
  assert.deepEqual(attemptedIds(attempts), ids.slice(0, 20));
  f.gateway.lifecycleEpoch += 1;
  attempts.mock.resetCalls();
  await settle(t, f.gateway);
  assert.deepEqual(attemptedIds(attempts), ids.slice(20, 40));
  await settle(t, f.gateway);
  await settle(t, f.gateway);
  assert.deepEqual(attemptedIds(attempts), [...ids.slice(20), ...ids.slice(0, 20)]);
});

test('a bounded pass reads machine identity once, retains 100 due children across a day, and logs no repeated refusals', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'day');
  const source = bindSource(store);
  const target = bindTarget(store);
  const children = [target, ...['104', '105', '106', '107'].map(id => enrollChild(store.state, TARGET, id, null))];
  const f = receiver(t, store);
  await start(t, f);
  let id = 1000;
  for (const child of children) {
    for (let i = 0; i < 20; i += 1) keep(store, source, child, String(++id));
  }
  const initialReceipts = store.state.listReceipts().length;
  const initialRejections = rejections(store.state).length;
  const initialLogs = f.logs.length;
  let reads = 0;
  store.state.readMachineId = () => { reads += 1; return 'machine-a'; };
  const began = performance.now();
  await settle(t, f.gateway, MINUTE);
  const passMs = performance.now() - began;
  assert.equal(reads, 1);
  const attempted = holds(store.state).filter(hold => Date.parse(hold.nextTryAt) === Date.now() + 2 * MINUTE);
  assert.deepEqual(attempted.map(hold => hold.messageId).sort(), Array.from({ length: 20 }, (_, i) => String(1001 + i)));
  for (let i = 0; i < 4; i += 1) await settle(t, f.gateway, 1);
  assert.equal(reads, 5);
  for (const minutes of [2, 4, 8, 16, 32, ...Array(22).fill(60)]) {
    await settle(t, f.gateway, minutes * MINUTE - 4);
    for (let i = 0; i < 4; i += 1) await settle(t, f.gateway, 1);
  }
  await settle(t, f.gateway, 57 * MINUTE - 4);
  assert.equal(holds(store.state).length, 100);
  assert.equal(rejections(store.state).length, initialRejections);
  assert.deepEqual(endings(store.state), []);
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.logs.length, initialLogs);
  t.diagnostic(JSON.stringify({ passMs, reads, held: holds(store.state).length, status: holds(store.state)[0],
    receiptDelta: store.state.listReceipts().length - initialReceipts, logDelta: f.logs.length - initialLogs }));
  await f.gateway.stop();
});

test('two Gateways share retry custody while a 5-second machine read leaves the store writable', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'shared-retry');
  const source = bindSource(store);
  const target = bindTarget(store);
  const first = receiver(t, store);
  await start(t, first);
  const connection = new SurfaceState(store.state.dbPath, { machineIdReader: () => 'machine-a' });
  const second = receiver(t, { state: connection }, first.dispatched, first.history);
  t.after(() => connection.close());
  await start(t, second);
  const { broadcast, event } = keep(store, source, target, '1001');
  publishRoom(store.state, broadcast.journalKey, '5000');
  const clockedRead = Promise.withResolvers();
  let reads = 0;
  const read = () => { reads += 1; return clockedRead.promise; };
  store.state.readMachineId = read;
  connection.readMachineId = read;
  try {
    t.mock.timers.tick(MINUTE);
    assert.equal(reads, 2);
    t.mock.timers.tick(5000);
    assert.equal(store.state.getMessage(event.id), null);
    assert.equal(holds(connection).length, 1);
    connection.transaction(() => connection.receipt(null, 'probe-during-machine-read', {}));
  } finally { clockedRead.resolve('machine-a'); }
  await settle(t, first.gateway);
  await settle(t, second.gateway);
  assert.deepEqual(first.dispatched, ['1001']);
  assert.deepEqual(holds(connection), []);
  assert.deepEqual(endings(connection).map(row => row.ending), ['delivered']);
  assert.equal(rejections(connection).filter(row => row.discordId === event.id).length, 1);
  await first.gateway.stop();
  await second.gateway.stop();
});

for (const ending of ['rebind', 'deleted-thread']) {
  test(`${ending} during a Gateway retry prevents native work`, { timeout: 10000 }, async t => {
    enableClock(t);
    const store = openStore(t, `during-${ending}`);
    const source = bindSource(store);
    const target = bindTarget(store);
    const f = receiver(t, store);
    await start(t, f);
    const { broadcast } = keep(store, source, target, '1001');
    publishRoom(store.state, broadcast.journalKey, '5000');
    const reading = Promise.withResolvers();
    store.state.readMachineId = () => reading.promise;
    try {
      t.mock.timers.tick(MINUTE);
      if (ending === 'rebind') {
        const binding = store.state.getBinding(TARGET.channelId);
        store.state.rebind({ ...binding, nativeId: '44444444-4444-4444-8444-444444444444' }, { intakeCutoff: '1002' });
      } else f.client.emit('threadDelete', { id: TARGET_THREAD });
    } finally { reading.resolve('machine-a'); }
    await settle(t, f.gateway);
    assert.equal(store.state.getMessage('1001'), null);
    assert.deepEqual(f.dispatched, []);
    assert.deepEqual(holds(store.state), []);
    assert.deepEqual(endings(store.state).map(row => row.ending), [ending]);
    await f.gateway.stop();
  });
}

test('a throwing try keeps its first copy, skips a future-format row, and retries on schedule', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'throw-and-future-format');
  const source = bindSource(store);
  const target = bindTarget(store);
  const f = receiver(t, store);
  await start(t, f);
  const first = keep(store, source, target, '1001');
  keep(store, source, target, '1002');
  const rows = store.state.db.prepare("SELECT key, value FROM meta WHERE key GLOB 'town-hall-held-child:*'").all();
  const future = rows.find(row => JSON.parse(row.value).messageId === '1002');
  const futureValue = JSON.stringify({ ...JSON.parse(future.value), version: 2 });
  store.state.db.prepare('UPDATE meta SET value=? WHERE key=?').run(futureValue, future.key);
  publishRoom(store.state, first.broadcast.journalKey, '5000');
  store.state.failNextIntake();
  const logged = f.logs.length;
  await settle(t, f.gateway, MINUTE);
  assert.equal(store.state.getMessage(first.event.id), null);
  assert.equal(store.state.db.prepare('SELECT value FROM meta WHERE key=?').get(future.key).value, futureValue);
  assert.equal(f.logs.slice(logged).filter(line => line.includes('Skipped unreadable town hall hold')).length, 1);
  assert.match(f.logs.slice(logged).join('\n'), /injected intake transaction failure/);
  assert.equal(Date.parse(holds(store.state)[0]?.nextTryAt), Date.now() + 2 * MINUTE);
  await settle(t, f.gateway, 2 * MINUTE);
  assert.deepEqual(holds(store.state), []);
  assert.deepEqual(f.dispatched, ['1001']);
  assert.deepEqual(endings(store.state).map(row => row.ending), ['delivered']);
  assert.equal(store.state.db.prepare('SELECT value FROM meta WHERE key=?').get(future.key).value, futureValue);
  await f.gateway.stop();
});

test('clearing and recurring causes keep the first-refusal time and the same copy', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'alternating');
  const source = bindSource(store);
  const target = bindTarget(store);
  const f = receiver(t, store);
  await start(t, f);
  const { broadcast, event } = keep(store, source, target, '1001');
  const firstRefusedAt = holds(store.state)[0].firstRefusedAt;
  store.machineId = null;
  await settle(t, f.gateway, MINUTE);
  assert.equal(holds(store.state)[0].cause, 'machine-id-unreadable');
  store.machineId = 'machine-a';
  await settle(t, f.gateway, 2 * MINUTE);
  assert.equal(holds(store.state)[0].cause, 'publication-incomplete');
  store.machineId = null;
  await settle(t, f.gateway, 4 * MINUTE);
  assert.equal(holds(store.state)[0].cause, 'machine-id-unreadable');
  assert.equal(holds(store.state)[0].firstRefusedAt, firstRefusedAt);
  assert.equal(rejections(store.state).filter(row => row.discordId === event.id).length, 1);
  store.machineId = 'machine-a';
  publishRoom(store.state, broadcast.journalKey, '5000');
  await settle(t, f.gateway, 8 * MINUTE);
  f.post({ ...event, id: '1002' });
  await settle(t, f.gateway);
  assert.deepEqual(f.dispatched, ['1001']);
  assert.deepEqual(holds(store.state), []);
  assert.deepEqual(endings(store.state).map(row => row.ending), ['delivered']);
  await f.gateway.stop();
});

test('restarting every 30 seconds preserves the saved backoff and one retained instruction', { timeout: 10000 }, async t => {
  enableClock(t);
  const store = openStore(t, 'restart-backoff');
  const source = bindSource(store);
  const target = bindTarget(store);
  keep(store, source, target, '1001');
  let reads = 0;
  store.state.readMachineId = () => { reads += 1; return 'machine-a'; };
  const began = Date.now();
  for (let restart = 0; restart < 20; restart += 1) {
    const f = receiver(t, store);
    await start(t, f);
    assert.deepEqual(f.dispatched, []);
    await f.gateway.stop();
    t.mock.timers.tick(MINUTE / 2);
  }
  assert.equal(Date.now() - began, 10 * MINUTE);
  assert.equal(reads, 7);
  assert.equal(holds(store.state).length, 1);
  assert.equal(Date.parse(holds(store.state)[0].nextTryAt), began + 15 * MINUTE);
  assert.deepEqual(endings(store.state), []);
  assert.equal(rejections(store.state).filter(row => row.discordId === '1001').length, 1);
});
