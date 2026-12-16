'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { watchAcknowledgments } = require('../dist/acknowledgment/watch');
const { DiscordGateway } = require('../src/discord');
const { createAnswerNoticeScheduler } = require('../src/discord/answer-notice-scheduler');
const { createConnectionReport } = require('../src/discord/connection-report');
const { createNotSubmittedFollowUp } = require('../src/discord/not-submitted-follow-up');
const { guardListener } = require('../src/scheduled-callback');
const { READINESS } = require('../src/state');
const { idleGatewayOptions } = require('./helpers/idle-gateway-client');
const { createIdleStore, EPOCH } = require('./helpers/idle-gateway-store');

const failure = () => { throw new Error('injected failure'); };
const hour = 3_600_000;

function jobs(fault) {
  const calls = [];
  const logs = [];
  return {
    calls, logs,
    job(name, result) {
      calls.push(name);
      if (name === fault) failure();
      return result;
    },
    logger(line) {
      logs.push(line);
    }
  };
}

function gatewayWith(state, logger, options = {}) {
  const client = new EventEmitter();
  const gateway = new DiscordGateway({ state, stateDir: __dirname, client, logger, providers: {}, ...options });
  gateway.started = true;
  gateway.ready = true;
  gateway.transportReady = true;
  return { gateway, client };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  return ms => t.mock.timers.tick(ms);
}

test('a throwing logger preserves Gateway startup, live dispatch and timers', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: EPOCH });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-777-callback-jobs-'));
  const { state, secretFile } = createIdleStore(dir, { scale: 0, history: false });
  const attemptedLogs = [];
  const dispatched = [];
  const { channel, client, options } = idleGatewayOptions({
    state,
    logger(line) { attemptedLogs.push(line); failure(); },
    async dispatch(message) { dispatched.push(message.id); return { status: 'submitted' }; }
  });
  const gateway = new DiscordGateway(options);
  gateway.registerApplicationCommand = async () => failure();
  t.after(async () => {
    try { await gateway.stop(); }
    finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await gateway.start(secretFile);
  assert.equal(gateway.ready, true);
  assert.ok(gateway.acknowledgments);
  const initialPoll = gateway.pendingHandoffRecoveryPollTimer;
  assert.ok(initialPoll);

  gateway.wakeThreadDiscovery = failure;
  const id = '200000';
  client.emit('messageCreate', {
    id, guildId: 'guild', channelId: '1000', channel: channel('1000'),
    author: { id: 'operator', bot: false }, content: 'Synthetic live input'
  });
  await Promise.all(gateway.inFlight);
  await gateway.consumer.waitForNativeWork();
  assert.equal(state.getMessage(id)?.state, 'submitted');
  assert.deepEqual(dispatched, [id]);
  assert.ok(attemptedLogs.some(line => line.endsWith('Discord Gateway ready')));
  assert.ok(attemptedLogs.some(line => line.includes('Discord application command registration failed')));
  assert.ok(attemptedLogs.some(line => line.includes('Discord message discovery callback failed')));

  t.mock.timers.tick(100);
  assert.ok(gateway.pendingHandoffRecoveryPollTimer);
  assert.notEqual(gateway.pendingHandoffRecoveryPollTimer, initialPoll);
});

test('a listener reports failure safely even with a raw throwing logger', async () => {
  assert.doesNotThrow(guardListener('sync probe', failure, failure));
  await assert.doesNotReject(guardListener('async probe', async () => failure(), failure));
});

for (const fault of [undefined, 'parent lookup']) {
  test(`thread create enrolls after discovery lookup (${fault ?? 'success order'})`, () => {
    const trace = jobs(fault);
    const { gateway, client } = gatewayWith({ getBinding: () => trace.job('parent lookup', {}) }, trace.logger);
    gateway.wakeThreadDiscovery = () => trace.job('discovery');
    gateway.autoEnrollThread = () => trace.job('enroll');
    client.emit('threadCreate', { parentId: 'parent' }, true);
    assert.deepEqual(trace.calls, fault ? ['parent lookup', 'enroll'] : ['parent lookup', 'discovery', 'enroll']);
    assert.equal(trace.logs.length, Number(Boolean(fault)));
    if (fault) assert.match(trace.logs[0], /Discord thread create .*callback failed: injected failure/);
  });
}

for (const fault of [undefined, 'discovery', 'handoff arm']) {
  test(`live message still dispatches (${fault ?? 'success order'})`, () => {
    const trace = jobs(fault);
    const { gateway, client } = gatewayWith({
      getMessageRoute: () => trace.job('route', { binding: { channelId: '100', active: true, readiness: READINESS.READY } }),
      recoverInterruptedOrdinaryHandoffIntake: () => trace.job('handoff check', { deferred: true })
    }, trace.logger);
    gateway.wakeThreadDiscovery = () => trace.job('discovery');
    gateway.scheduleDeferredHandoffRecovery = () => trace.job('handoff arm');
    gateway.consumer.handleMessage = async () => trace.job('dispatch');
    client.emit('messageCreate', { id: '1000', channelId: '100' });
    assert.deepEqual(trace.calls, ['route', 'discovery', 'handoff check', 'route', 'handoff arm', 'dispatch']);
    assert.equal(trace.logs.length, Number(Boolean(fault)));
    gateway.recoveryHandoff.clear();
  });
}

for (const [event, fault] of [['resume', 'report'], ['shardReady', 'discovery'], ['shardReady', undefined]]) {
  test(`${event} still starts reconnect recovery (${fault ?? 'success order'})`, () => {
    const trace = jobs(fault);
    const { gateway, client } = gatewayWith({}, trace.logger);
    gateway.readyConnection = 0;
    gateway.connectionEpoch = 1;
    gateway.recordConnectionReady = () => trace.job('report');
    gateway.reconnectThreadDiscovery.request = () => trace.job('discovery');
    gateway.beginReconnectRecovery = () => trace.job('recover');
    client.emit(event);
    assert.deepEqual(trace.calls, event === 'resume' ? ['report', 'recover'] : ['report', 'discovery', 'recover']);
    assert.equal(gateway.readyConnection, 1);
    assert.equal(trace.logs.length, Number(Boolean(fault)));
  });
}

for (const [event, fault] of [['shardDisconnect', 'report'], ['shardReconnecting', 'mark 100'],
  ['shardReconnecting', 'notice refresh'], ['shardReconnecting', undefined]]) {
  test(`${event} completes the pause (${fault ?? 'success order'})`, () => {
    const trace = jobs(fault);
    const { gateway, client } = gatewayWith({
      listBindings: () => trace.job('bindings', [{ channelId: '100', active: true }, { channelId: '200', active: true }]),
      setBindingReadiness: id => trace.job(`mark ${id}`)
    }, trace.logger, { onFinalClose: () => trace.job('final close') });
    gateway.connectionReport.disconnect = () => trace.job('report');
    gateway.answerNotices.refresh = () => trace.job('notice refresh');
    gateway.noticeHistoryControllers.add({ abort: () => trace.job('abort notice') });
    gateway.recoveryController = { abort: () => trace.job('abort recovery') };
    client.emit(event, { code: 4014 });
    const end = event === 'shardDisconnect' ? ['final close'] : [];
    assert.deepEqual(trace.calls, ['report', 'notice refresh', 'abort notice', 'abort recovery', 'bindings', 'mark 100', 'mark 200', ...end]);
    assert.equal(gateway.ready, false);
    assert.equal(gateway.transportReady, false);
    assert.equal(gateway.connectionEpoch, 1);
  });
}

for (const fault of [undefined, 'resend 100']) {
  test(`thread deletion retires the route before all parent notices (${fault ?? 'success order'})`, () => {
    const trace = jobs(fault);
    const { gateway, client } = gatewayWith({ retireDeletedThread: () => trace.job('retire', {}) }, trace.logger);
    gateway.autoEnrollmentRetries.set('thread', { waiting: [{ id: 'held' }] });
    gateway.notSubmittedFollowUp.readFailureNotices = () => trace.job('list notices', [
      { id: '100', decisionResult: {} }, { id: '200', decisionResult: {} }
    ]);
    gateway.notSubmittedFollowUp.resendFailureNotice = ({ id }) => trace.job(`resend ${id}`);
    client.emit('threadDelete', { id: 'thread' });
    assert.deepEqual(trace.calls, ['retire', 'list notices', 'resend 100', 'resend 200']);
    assert.equal(gateway.autoEnrollmentRetries.has('thread'), false);
    assert.equal(trace.logs.filter(line => line.includes('callback failed')).length, Number(Boolean(fault)));
  });
}

for (const fault of [undefined, 'read 100', 'recover 100']) {
  test(`deferred handoff separates channels (${fault ?? 'success order'})`, async t => {
    const tick = clock(t);
    const trace = jobs(fault);
    const makeBinding = readiness => ({ active: true, readiness });
    const { gateway } = gatewayWith({
      getBinding: id => trace.job(`read ${id}`, makeBinding(id === '300' ? READINESS.READY : READINESS.PENDING)),
      isOrdinaryBinding: () => true
    }, trace.logger);
    gateway.recoverTransport = async (_reason, _epoch, ids) => trace.job(`recover ${[...ids]}`, { ready: true });
    gateway.reconcilePending = async (_, { channelIds }) => trace.job(`dispatch ${[...channelIds]}`);
    for (const id of ['100', '200', '300']) gateway.scheduleDeferredHandoffRecovery(id);
    tick(100);
    await new Promise(resolve => setImmediate(resolve));
    const first = fault === 'read 100' ? [] : ['recover 100', ...(fault ? [] : ['dispatch 100'])];
    assert.deepEqual(trace.calls, ['read 100', 'read 200', 'read 300', ...first, 'recover 200', 'dispatch 200', 'dispatch 300']);
    assert.equal(trace.logs.length, Number(Boolean(fault)));
  });
}

for (const fault of [undefined, 'route 100']) {
  test(`checkpoint retries the failed read and starts healthy channels (${fault ?? 'success order'})`, t => {
    const tick = clock(t);
    const trace = jobs(fault);
    const { gateway } = gatewayWith({ getMessageRoute: id => trace.job(`route ${id}`, { binding: { active: true } }) }, trace.logger);
    gateway.isPreAdoptionRetryableThread = () => false;
    gateway.liveCheckpointThreshold = 1;
    gateway.beginLiveCheckpoint = counts => trace.job(`checkpoint ${[...counts.keys()].join(',')}`);
    gateway.scheduleLiveCheckpointRetry(new Map([['100', 2], ['200', 3]]));
    tick(1000);
    assert.deepEqual(trace.calls, ['route 100', 'route 200', `checkpoint ${fault ? '200' : '100,200'}`]);
    assert.equal(gateway.liveIntakeCounts.get('100'), fault ? 2 : 0);
    assert.deepEqual([...gateway.liveCheckpointRetryChannels ?? []], fault ? ['100'] : []);
    assert.equal(trace.logs.length, Number(Boolean(fault)));
    if (fault) {
      gateway.state.getMessageRoute = () => ({ binding: { active: true } });
      tick(2000);
      assert.equal(trace.calls.at(-1), 'checkpoint 100');
    }
  });
}

test('a failed checkpoint read stays queued when its retry expires during a healthy pass', async t => {
  const tick = clock(t);
  const firstPass = Promise.withResolvers();
  const passes = [];
  let locked = true;
  const { gateway } = gatewayWith({
    getMessageRoute(id) {
      if (id === '100' && locked) failure();
      return { binding: { active: true } };
    },
    getThreadEnrollment: () => null
  }, () => {});
  gateway.isPreAdoptionRetryableThread = () => false;
  gateway.liveCheckpointThreshold = 1;
  gateway.checkpointHealthyIntake = async (_signal, _epoch, counts) => {
    passes.push([...counts]);
    return passes.length === 1 ? firstPass.promise : new Set(counts.keys());
  };
  gateway.scheduleLiveCheckpointRetry(new Map([['100', 2], ['200', 3]]));
  tick(1000);
  assert.deepEqual(passes, [[['200', 3]]]);
  tick(2000);
  assert.equal(gateway.liveCheckpointRetryTimer, null);
  firstPass.resolve(new Set(['200']));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...gateway.liveCheckpointRetryChannels ?? []], ['100']);
  locked = false;
  tick(4000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(passes, [[['200', 3]], [['100', 2]]]);
});

test('a failed hourly save retries and leaves the next report armed', t => {
  const tick = clock(t);
  const trace = jobs();
  let busy = false;
  const report = createConnectionReport({
    readConnectionReportValue: () => 'baseline',
    saveConnectionReport() { trace.job('save'); if (busy) failure(); }
  }, {}, line => {
    if (line.includes('still disconnected')) trace.job('hourly log');
    trace.logger(line);
  });
  report.disconnect();
  busy = true;
  tick(hour);
  assert.deepEqual(trace.calls, ['save', 'hourly log', 'save']);
  busy = false;
  tick(1000);
  assert.deepEqual(trace.calls, ['save', 'hourly log', 'save', 'save']);
  tick(hour - 1000);
  assert.deepEqual(trace.calls.slice(-2), ['hourly log', 'save']);
  report.clear();
  tick(hour);
  assert.equal(trace.calls.filter(call => call === 'hourly log').length, 2);
});

test('an hourly save that cannot arm its write retry still leaves another hourly save', t => {
  const tick = clock(t);
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    if (delay === 1000) failure();
    return schedule(callback, delay);
  });
  let saves = 0;
  const report = createConnectionReport({
    readConnectionReportValue: () => 'baseline',
    saveConnectionReport() { if (++saves === 2) failure(); }
  }, {}, () => {});
  try {
    report.disconnect();
    tick(hour);
    assert.equal(saves, 2);
    tick(hour);
    assert.equal(saves, 3);
  } finally {
    report.clear();
  }
});

test('the acknowledgment watcher re-arms when its own logger throws', async t => {
  const tick = clock(t);
  const trace = jobs();
  const watchers = [];
  const watcher = watchAcknowledgments({
    state: { dbPath: '/synthetic/callback-jobs.sqlite', db: null },
    logger() { trace.job('log'); failure(); },
    rearmMs: 1,
    watchFactory() {
      trace.job('watch');
      const instance = new EventEmitter();
      instance.close = () => trace.job('close');
      watchers.push(instance);
      return instance;
    }
  });
  try {
    watchers[0].emit('error', new Error('watch was lost'));
    tick(1);
    assert.deepEqual(trace.calls, ['watch', 'close', 'log', 'watch']);
  } finally {
    await watcher.stop();
  }
});

for (const fault of [undefined, 'failure notices']) {
  test(`delivery notice timer reads both kinds of debt (${fault ?? 'success order'})`, t => {
    const tick = clock(t);
    const trace = jobs(fault);
    const followUp = createNotSubmittedFollowUp({
      state: {
        closeSettledNoticeRetries: () => trace.job('close settled'),
        listOwedFailureNotices: () => trace.job('failure notices', []),
        listOwedUncertainNotices: () => trace.job('uncertain notices', [])
      }, canSendNotice: () => true, logger: trace.logger
    });
    followUp.schedule.arm(1);
    tick(1);
    assert.deepEqual(trace.calls, ['close settled', 'failure notices', 'uncertain notices']);
    tick(60_000);
    assert.equal(trace.calls.filter(call => call === 'failure notices').length, fault ? 2 : 1);
    followUp.schedule.clear();
  });
}

test('settled notice cleanup retries without delaying either notice', async t => {
  const tick = clock(t);
  const failed = { id: '100', channelId: '10', provider: 'codex' };
  const uncertain = { id: '200', channelId: '20', provider: 'codex' };
  const owed = new Map([[failed.id, failed], [uncertain.id, uncertain]]);
  const cleanupTimes = [];
  const sent = [];
  const work = [];
  const logs = [];
  const followUp = createNotSubmittedFollowUp({
    state: {
      closeSettledNoticeRetries() {
        cleanupTimes.push(Date.now());
        if (cleanupTimes.length === 1) failure();
      },
      listOwedFailureNotices: () => owed.has(failed.id) ? [failed] : [],
      listOwedUncertainNotices: () => owed.has(uncertain.id) ? [uncertain] : [],
      listUncertainHolds: () => [{ holdId: 'hold' }],
      getMessage: id => owed.get(id),
      beginNotSubmittedNotice: (id, { holdId }) => ({ started: true, nonce: id, holdId }),
      recordNotSubmittedNoticeOutcome(id, status) {
        if (status === 'sent') owed.delete(id);
      }
    },
    canSendNotice: () => true, stopping: () => false,
    track: promise => work.push(promise), logger: line => logs.push(line),
    async send(message, { uncertain: isUncertain }) {
      sent.push([message.id, Boolean(isUncertain), Date.now()]);
      return { id: `notice-${message.id}` };
    }
  });
  t.after(() => followUp.schedule.clear());

  followUp.schedule.arm(1);
  tick(1);
  await Promise.all(work);
  assert.deepEqual(sent, [['100', false, 1], ['200', true, 1]]);
  assert.equal(owed.size, 0);
  tick(59_999);
  assert.deepEqual(cleanupTimes, [1]);
  tick(1);
  assert.deepEqual(cleanupTimes, [1, 60_001]);
  assert.equal(sent.length, 2);
  assert.deepEqual(logs, ['delivery notice retry cleanup callback failed: injected failure']);
});

test('answer notice retry remains armed after a failed read', t => {
  const tick = clock(t);
  const trace = jobs();
  let reads = 0;
  const gateway = {
    started: true, canSendDeliveryNotice: () => true, logger: trace.logger,
    state: { db: { function() {}, prepare() {
      trace.job('read');
      if (++reads === 1) failure();
      return { all: () => [] };
    } } }
  };
  const notices = createAnswerNoticeScheduler(gateway);
  notices.refresh();
  tick(60_000);
  assert.deepEqual(trace.calls, ['read', 'read']);
});
