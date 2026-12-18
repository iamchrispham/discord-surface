'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');
const { DECISION_TRANSPORT_OUTCOMES, MESSAGE_STATES, READINESS } = require('../src/state');
const { click, materializedWinner, presentation } = require('./decision-state-fixture');
const { SUCCESSOR } = require('./issue-thread-fixture');
const { ids, obstruct, options, setup, startGateway, tick } = require('./resend-recovery-fixture');

const WATCH_SETTLE_MS = 50;
const POLL_MS = 100;
const WATCH_REARM_MS = 1000;
const MAX_DRAIN_BACKOFF_MS = 60_000;
const DOUBLING_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 32000];
const OTHER_CHANNEL = '3000';

function readyOtherSession(f) {
  const binding = f.state.bind({
    channelId: OTHER_CHANNEL, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir
  }, { intakeCutoff: '0' });
  f.state.markIntakeBoundary(OTHER_CHANNEL, READINESS.READY);
  f.channels.set(OTHER_CHANNEL, f.makeChannel(OTHER_CHANNEL, 0));
  return binding;
}

function acknowledge(f, id) {
  assert.equal(f.state.acceptDiscordMessage({
    id, channelId: OTHER_CHANNEL, guildId: 'guild', authorId: 'operator', content: 'fixture', isBot: false
  }, { ready: true }).accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  recordNativeAcknowledgment(f.state, { provider: 'codex', messageId: id, nativeId: SUCCESSOR, generation: 1 });
}

function watchReactionRequests(t, f, react) {
  f.client.rest = {};
  const fixtureFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const reaction = /channels\/3000\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(String(url));
    if (!reaction) return fixtureFetch(url, options);
    await react([options.method, reaction[1], decodeURIComponent(reaction[2])]);
    return new Response(null, { status: 204 });
  });
}

async function expectFirstResendAt(t, f, delay) {
  await tick(t, delay - 1);
  assert.deepEqual(ids(f), []);
  await tick(t, 1);
  assert.deepEqual(ids(f), ['101']);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
}

test('a lost wake while the watch is down is found by the poll, and the watch attaches again on schedule', options, async t => {
  for (const priorFailure of [false, true]) {
    await t.test(priorFailure ? 'after a second failure' : 'after the first failure', options, async t => {
      const { f, approve } = setup(t, { realWatch: true });
      const watches = [];
      t.mock.method(fs, 'watch', () => {
        const watch = new EventEmitter();
        watch.close = t.mock.fn();
        watches.push(watch);
        return watch;
      });
      await startGateway(f);
      const started = Date.now();
      await tick(t, WATCH_SETTLE_MS);
      // The poll's first turn only records the store version, so the approval comes after it.
      await tick(t, POLL_MS - WATCH_SETTLE_MS);
      obstruct(f, '101');

      if (priorFailure) {
        watches[0].emit('error', new Error('fixture watch failed'));
        await tick(t, WATCH_REARM_MS);
        await tick(t, WATCH_SETTLE_MS);
        assert.equal(watches.length, 2);
      }
      const disconnected = watches.at(-1);
      disconnected.emit('error', new Error('fixture watch failed'));
      assert.equal(disconnected.close.mock.callCount(), 1);
      approve('101');

      const watchCount = watches.length;
      const rearmDelay = priorFailure ? 2 * WATCH_REARM_MS : WATCH_REARM_MS;
      const nextPollTurn = POLL_MS - (Date.now() - started) % POLL_MS;
      const resendDue = nextPollTurn + WATCH_SETTLE_MS + HANDOFF_INITIAL_DELAY_MS;
      // A simulated tick runs its callbacks at its end time, so the clock stops at the poll's turn and the look first.
      await tick(t, nextPollTurn);
      await tick(t, WATCH_SETTLE_MS);
      // The poll and the reattachment keep separate clocks, so each is checked at its own time.
      const checks = [
        [rearmDelay - 1, () => assert.equal(watches.length, watchCount)],
        [rearmDelay, () => assert.equal(watches.length, watchCount + 1)],
        [resendDue - 1, () => assert.deepEqual(ids(f), [])],
        [resendDue, () => assert.deepEqual(ids(f), ['101'])]
      ].sort(([a], [b]) => a - b);
      let elapsed = nextPollTurn + WATCH_SETTLE_MS;
      for (const [at, check] of checks) {
        await tick(t, at - elapsed);
        elapsed = at;
        check();
      }
      assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);
      await tick(t, HANDOFF_MAX_DELAY_MS);
      assert.deepEqual(ids(f), ['101']);
    });
  }
});

test('a lost wake waits for all three in-flight acknowledgment requests and then the owner check', options, async t => {
  const { f, approve, notice } = setup(t);
  const requestMs = 25_000;
  const requests = [];
  let finish;
  let releaseOnCleanup = false;
  watchReactionRequests(t, f, request => {
    requests.push(request);
    if (releaseOnCleanup) return;
    return new Promise(resolve => {
      const timer = setTimeout(resolve, requestMs);
      finish = () => { clearTimeout(timer); resolve(); };
    });
  });
  await startGateway(f);
  await tick(t, WATCH_SETTLE_MS);
  obstruct(f, '101');
  readyOtherSession(f);
  for (const id of ['200', '201', '202']) acknowledge(f, id);
  notice();
  try {
    await tick(t, WATCH_SETTLE_MS);
    assert.deepEqual(requests, [['PUT', '200', '👀']]);
    approve('101');
    notice();
    for (const id of ['201', '202']) {
      await tick(t, requestMs);
      assert.deepEqual(requests.at(-1), ['PUT', id, '👀']);
      assert.deepEqual(ids(f), []);
    }
    await tick(t, requestMs);
    assert.deepEqual(requests, ['200', '201', '202'].map(id => ['PUT', id, '👀']));
    await tick(t, WATCH_SETTLE_MS);
    await expectFirstResendAt(t, f, HANDOFF_INITIAL_DELAY_MS);
  } finally {
    releaseOnCleanup = true;
    finish?.();
  }
});

test('a lost wake during capped acknowledgment backoff waits for the retry and then the owner check', options, async t => {
  const { f, approve, notice } = setup(t);
  await startGateway(f);
  await tick(t, WATCH_SETTLE_MS);
  obstruct(f, '101');
  const db = f.state.db;
  const prepare = db.prepare.bind(db);
  let failures = 0;
  t.mock.method(db, 'prepare', (sql, ...args) => {
    if (failures <= DOUBLING_DELAYS_MS.length && sql.includes('MAX(id), 0) AS id FROM receipts')) {
      failures++;
      throw Object.assign(new Error('fixture store busy'), { code: 'SQLITE_BUSY' });
    }
    return prepare(sql, ...args);
  });
  notice();
  await tick(t, WATCH_SETTLE_MS);
  for (const delay of DOUBLING_DELAYS_MS) await tick(t, delay);
  assert.equal(failures, 7);
  approve('101');
  notice();
  await tick(t, MAX_DRAIN_BACKOFF_MS - 1);
  assert.deepEqual(ids(f), []);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  await tick(t, 1);
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  await expectFirstResendAt(t, f, HANDOFF_INITIAL_DELAY_MS);
});

test('a lost wake leaves an unready resend queued until a later owner check sees readiness', options, async t => {
  const { f, approve, notice } = setup(t);
  await startGateway(f);
  await tick(t, WATCH_SETTLE_MS);
  obstruct(f, '101');
  f.state.markIntakeBoundary(f.parent.id, READINESS.PENDING, 'fixture waiting for intake');
  approve('101');
  notice();
  await tick(t, WATCH_SETTLE_MS);
  for (const delay of [...DOUBLING_DELAYS_MS, HANDOFF_MAX_DELAY_MS]) {
    await tick(t, delay);
    assert.deepEqual(ids(f), []);
  }
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
  await expectFirstResendAt(t, f, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
});

test('the lost-wake resend pass also dispatches a saved decision from another ready session', options, async t => {
  const { f, approve, notice } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  await tick(t, WATCH_SETTLE_MS);
  const binding = readyOtherSession(f);
  const route = { channelId: OTHER_CHANNEL, binding };
  assert.equal(f.state.registerDecisionPresentation(presentation(f.state, route)).created, true);
  f.state.recordDecisionPresentationOutcome('presentation-1', DECISION_TRANSPORT_OUTCOMES.SENT, '301');
  assert.equal(f.state.admitDecisionClick(click(f.state, {
    ...route, interactionId: '305', messageId: '301'
  })).accepted, true);
  assert.equal(f.state.importDecisionWinner('305', materializedWinner()).accepted, true);
  assert.equal(f.state.recordDecisionProjectionOutcome('305', DECISION_TRANSPORT_OUTCOMES.SENT).accepted, true);
  assert.deepEqual(ids(f), []);
  approve('101');
  notice();
  await tick(t, WATCH_SETTLE_MS);
  await tick(t, HANDOFF_INITIAL_DELAY_MS);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(f.dispatched.map(message => [message.id, message.channelId]), [
    ['305', OTHER_CHANNEL], ['101', f.parent.id]
  ]);
});

test('without an approved resend the watcher keeps main acknowledgment order and backoff', options, async t => {
  const { f, notice } = setup(t);
  const events = [];
  let from;
  watchReactionRequests(t, f, request => {
    events.push([Date.now() - from, ...request]);
    if (request[1] === '202') acknowledge(f, '201');
  });
  await startGateway(f);
  await tick(t, WATCH_SETTLE_MS);
  readyOtherSession(f);
  acknowledge(f, '202');
  acknowledge(f, '200');

  const db = f.state.db;
  const prepare = db.prepare.bind(db);
  let rejectNextRead = true;
  t.mock.method(db, 'prepare', (sql, ...args) => {
    if (rejectNextRead && sql.includes('MAX(id), 0) AS id FROM receipts')) {
      rejectNextRead = false;
      throw Object.assign(new Error('fixture store busy'), { code: 'SQLITE_BUSY' });
    }
    return prepare(sql, ...args);
  });

  from = Date.now();
  notice();
  await tick(t, WATCH_SETTLE_MS);
  assert.equal(rejectNextRead, false);
  await tick(t, DOUBLING_DELAYS_MS[0] - 1);
  assert.deepEqual(events, []);
  await tick(t, 1);
  await tick(t, WATCH_SETTLE_MS);
  await tick(t, WATCH_SETTLE_MS);
  assert.deepEqual(events, [
    [1050, 'PUT', '202', '👀'],
    [1050, 'PUT', '200', '👀'],
    [1100, 'PUT', '201', '👀']
  ]);
  assert.deepEqual(ids(f), []);
});
