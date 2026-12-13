'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType, PermissionFlagsBits, Routes } = require('discord.js');
const { createBindingWakeController, main } = require('../src/cli');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const OPTIONS = { timeout: 8000 };

function startup(t, recoveryOptions) {
  t.mock.method(globalThis, 'fetch', async (_url, { method } = {}) => method === 'PUT'
    ? new Response(null, { status: 204 })
    : Response.json({ id: 'simulated-discord-receipt' }));
  const f = fixture(t, recoveryOptions);
  const secret = path.join(f.dir, 'unused.secret');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1999');
  f.child.ownerId = 'operator';
  return Object.assign(f, {
    start: () => f.gateway.start(secret),
    startFresh: () => f.replaceStoppedGateway().start(secret)
  });
}

function listing(...threads) {
  return { threads: threads.map(thread => ({
    id: thread.id, type: thread.type, guild_id: thread.guildId, parent_id: thread.parentId, owner_id: thread.ownerId,
    thread_metadata: { archived: thread.archived, locked: thread.locked }
  })) };
}

function stubListing(f, read) {
  f.client.rest = { get(route, options) {
    assert.equal(route, Routes.guildActiveThreads('guild'));
    return read(options);
  } };
}

function addParent(f, id) {
  const parent = f.makeChannel(id, ChannelType.GuildText);
  f.channels.set(id, parent);
  f.histories.set(id, []);
  f.state.bind({ channelId: id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '0' });
  f.state.ensureAutoEnrollmentMarker(id, '1999');
  return parent;
}

function addThread(f, id, properties = {}) {
  const thread = Object.assign(f.makeChannel(id, ChannelType.PublicThread), { ownerId: 'operator' }, properties);
  f.channels.set(id, thread);
  f.histories.set(id, []);
  return thread;
}

async function drainStartup(f) {
  // The CLI reconciles ready routes immediately after Gateway.start().
  await f.gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

function rebindForDiscovery(f, fence, nativeId = SUCCESSOR) {
  const binding = f.state.getBinding(f.parent.id);
  f.state.rebind({ ...binding, nativeId }, { intakeCutoff: fence });
}

async function drainDiscovery(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

test('a stalled discovery leaves another parent’s enrolled thread ready and dispatchable in the same pass', OPTIONS, async t => {
  const f = startup(t, { timeoutMs: 1000 });
  t.mock.method(f.gateway, 'schedulePendingHandoffRecoveryPoll', () => {});
  const parent = addParent(f, '1001');
  const child = addThread(f, '2001', { parentId: parent.id });
  f.state.enrollThread({ threadId: child.id, parentChannelId: parent.id, guildId: 'guild', adoptionCutoff: '2001' },
    f.state.getBinding(parent.id));
  stubListing(f, async () => listing());
  await f.start();
  assert.equal(f.state.getThreadEnrollment(child.id).state, THREAD_STATES.READY);
  rebindForDiscovery(f, '2020', NATIVE);
  f.histories.set(child.id, [f.message('2021', child)]);
  const entered = Promise.withResolvers();
  stubListing(f, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered.resolve(signal);
  }));
  const pass = f.gateway.recoverTransport('existing children and discovery');
  const signal = await Promise.race([entered.promise, pass.then(() => assert.fail('discovery did not start'))]);
  const readBeforeDiscovery = f.state.getMessage('2021')?.nativeId;
  const result = await pass;
  await drainStartup(f);
  assert.equal(signal.aborted, true);
  assert.match(result.error?.message, /deadline exceeded/);
  assert.deepEqual({
    readBeforeDiscovery,
    dispatched: f.dispatched.map(message => message.id),
    state: f.state.getThreadEnrollment(child.id).state
  }, { readBeforeDiscovery: SUCCESSOR, dispatched: ['2021'], state: THREAD_STATES.READY });
});

function fillHeldThreads(f) {
  const binding = f.state.getBinding(f.parent.id);
  for (let index = 0; index < 100; index++) {
    const id = String(3000 + index);
    f.gateway.autoEnrollmentRetries.set(id, {
      thread: { id, parentId: f.parent.id }, binding, waiting: []
    });
  }
}

for (const generation of [1, 2]) {
  test(`the thread ceiling recovers a declined message under generation ${generation} without another event`, OPTIONS, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = startup(t);
    stubListing(f, async () => listing());
    await f.start();
    if (generation === 2) {
      rebindForDiscovery(f, '2020');
      await f.gateway.recoverTransport('complete generation discovery');
    }
    assert.equal(f.gateway.discoveredThreadGenerations.get(f.parent.id), generation);
    fillHeldThreads(f);
    let listings = 0;
    stubListing(f, async () => { listings++; return listing(f.child); });
    const message = f.message('2021');
    f.histories.set(f.child.id, [message]);
    f.gateway.boundMessage(message);
    assert.equal(f.gateway.autoEnrollments.has(f.child.id), false);
    assert.equal(f.state.getMessage(message.id), null);
    t.mock.timers.tick(100);
    await drainDiscovery(f);
    assert.deepEqual({ listings, dispatched: f.dispatched.map(item => item.id) },
      { listings: 1, dispatched: [message.id] });
    assert.equal(f.gateway.autoEnrollmentRetries.size, 100);
  });
}

test('the first overflow poll delivers without reading a stalled enrolled sibling', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t, { timeoutMs: 500 });
  const sibling = addThread(f, '2002');
  f.state.enrollThread({ threadId: sibling.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '2002' },
    f.state.getBinding(f.parent.id));
  stubListing(f, async () => listing());
  await f.start();
  let siblingReads = 0;
  t.mock.method(sibling.messages, 'fetch', () => {
    siblingReads++;
    return new Promise(() => {});
  });
  fillHeldThreads(f);
  const message = f.message('2021');
  f.histories.set(f.child.id, [message]);
  let listings = 0;
  stubListing(f, async () => { listings++; return listing(f.child, sibling); });
  f.gateway.boundMessage(message);
  t.mock.timers.tick(100);
  await new Promise(setImmediate);
  if (listings) await drainDiscovery(f);
  assert.deepEqual({ listings, siblingReads, dispatched: f.dispatched.map(item => item.id) },
    { listings: 1, siblingReads: 0, dispatched: [message.id] });
});

test('a second overflow discovery leaves a discovered sibling on its own retry backoff', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  const next = addThread(f, '2002');
  stubListing(f, async () => listing());
  await f.start();
  fillHeldThreads(f);
  const start = Date.now();
  const readTimes = [];
  t.mock.method(f.child.messages, 'fetch', async () => {
    readTimes.push(Date.now() - start);
    throw Object.assign(new Error('fixture HTTP 500'), { status: 500 });
  });
  const first = f.message('2021');
  f.histories.set(f.child.id, [first]);
  stubListing(f, async () => listing(f.child));
  f.gateway.boundMessage(first);
  t.mock.timers.tick(100);
  await drainDiscovery(f);
  assert.deepEqual(readTimes, [100]);

  const second = f.message('2022', next);
  f.histories.set(next.id, [second]);
  stubListing(f, async () => listing(f.child, next));
  f.gateway.boundMessage(second);
  t.mock.timers.tick(100);
  await drainDiscovery(f);
  assert.deepEqual({ readTimes, dispatched: f.dispatched.map(item => item.id) },
    { readTimes: [100], dispatched: [second.id] });
});

test('a timed-out overflow listing retries after backoff without another event', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t, { timeoutMs: 1000 });
  stubListing(f, async () => listing());
  await f.start();
  fillHeldThreads(f);
  const message = f.message('2021');
  f.histories.set(f.child.id, [message]);
  const entered = Promise.withResolvers();
  let listings = 0;
  stubListing(f, ({ signal }) => {
    if (++listings !== 1) return listing(f.child);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      entered.resolve(signal);
    });
  });
  f.gateway.boundMessage(message);
  t.mock.timers.tick(100);
  assert.ok(f.gateway.inFlight.size, 'declining a thread leaves discovery work for the intake poll');
  const signal = await entered.promise;
  t.mock.timers.tick(1000);
  await drainDiscovery(f);
  assert.equal(signal.aborted, true);
  t.mock.timers.tick(999);
  await drainDiscovery(f);
  assert.equal(listings, 1);
  t.mock.timers.tick(1);
  await f.gateway.recoveryHandoff.idle();
  await drainDiscovery(f);
  assert.deepEqual({ listings, dispatched: f.dispatched.map(item => item.id) },
    { listings: 2, dispatched: [message.id] });
});

test('overflow after the active-list snapshot leaves the parent due again without another event', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  const secondChild = addThread(f, '2002');
  stubListing(f, async () => listing());
  await f.start();
  fillHeldThreads(f);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  let listings = 0;
  stubListing(f, async () => {
    if (++listings > 1) return listing(f.child, secondChild);
    entered.resolve();
    await release.promise;
    return listing(f.child);
  });
  const decline = (id, child) => {
    const message = f.message(id, child);
    f.histories.set(child.id, [message]);
    f.gateway.boundMessage(message);
  };
  decline('2021', f.child);
  t.mock.timers.tick(100);
  assert.equal(f.gateway.inFlight.size, 1, 'first declined thread should leave one discovery wake');
  await entered.promise;
  decline('2022', secondChild);
  release.resolve();
  await drainDiscovery(f);
  assert.deepEqual(f.dispatched.map(item => item.id), ['2021']);
  t.mock.timers.tick(100);
  await drainDiscovery(f);
  assert.deepEqual({ listings, dispatched: f.dispatched.map(item => item.id) },
    { listings: 2, dispatched: ['2021', '2022'] });
});

test('stopping clears overflow discovery and a fresh start reads discoverable history', OPTIONS, async t => {
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  fillHeldThreads(f);
  const message = f.message('2021');
  f.histories.set(f.child.id, [message]);
  f.gateway.boundMessage(message);
  assert.equal(f.gateway.overflowThreadDiscoveries.size, 1);
  await f.gateway.stop();
  assert.equal(f.gateway.overflowThreadDiscoveries.size, 0);
  assert.equal(f.state.getMessage(message.id), null);
  stubListing(f, async () => listing(f.child));
  await f.startFresh();
  await drainStartup(f);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
});

for (const fault of [500, 503, 429, 'deleted', 'repeated failure']) {
  test(`a discovered child history read retries without an event after ${fault}`, OPTIONS, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = startup(t);
    stubListing(f, async () => listing());
    await f.start();
    rebindForDiscovery(f, '2020');
    f.histories.set(f.child.id, [f.message('2021')]);
    let listings = 0;
    stubListing(f, async () => { listings++; return listing(f.child); });
    const fetch = f.child.messages.fetch;
    let reads = 0;
    t.mock.method(f.child.messages, 'fetch', async options => {
      if (typeof options === 'string') return fetch(options);
      if (++reads === 1 || fault === 'repeated failure') {
        throw Object.assign(new Error(`fixture HTTP ${fault}`),
          { status: typeof fault === 'number' ? fault : 500 });
      }
      return fetch(options);
    });
    t.mock.timers.tick(100);
    await drainDiscovery(f);
    assert.equal(reads, 1);
    assert.equal(f.state.getMessage('2021'), null);
    if (fault === 'deleted') {
      const fetchChannel = f.client.channels.fetch;
      t.mock.method(f.client.channels, 'fetch', async id => {
        if (id === f.child.id) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        return fetchChannel(id);
      });
    }
    for (let time = 0; time < 990; time += 10) {
      t.mock.timers.tick(10);
      await drainDiscovery(f);
    }
    assert.equal(reads, 1, 'polling must not bypass child retry backoff');
    t.mock.timers.tick(10);
    if (fault === 'repeated failure') {
      for (let time = 0; time < 1990; time += 10) {
        t.mock.timers.tick(10);
        await drainDiscovery(f);
      }
      assert.equal(reads, 2, 'the second failure stays on the doubled backoff');
      assert.equal(f.state.getMessage('2021'), null);
      return;
    }
    await f.gateway.recoveryHandoff.idle();
    await drainDiscovery(f);
    if (fault === 'deleted') {
      assert.equal(f.state.getThreadEnrollment(f.child.id).active, false);
      assert.equal(f.state.getMessage('2021'), null);
    } else {
      assert.deepEqual({ reads, dispatched: f.dispatched.map(item => item.id) },
        { reads: 2, dispatched: ['2021'] });
      assert.equal(f.state.getMessage('2021')?.nativeId, SUCCESSOR);
    }
    assert.equal(listings, 1, 'retry the child without repeating successful discovery');
  });
}

async function firstReadRefused(t, stage, refusal, origin) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  const first = f.message('2021');
  f.histories.set(f.child.id, [first]);

  const fetchChannel = f.client.channels.fetch;
  const fetchHistory = f.child.messages.fetch;
  const permissions = f.child.permissionsFor;
  const deniedPermissions = () => ({ has: permission => permission !== PermissionFlagsBits.ReadMessageHistory });
  const readEntered = Promise.withResolvers();
  const resolveRead = Promise.withResolvers();
  let refused = true;
  let lookups = 0;
  let reads = 0;
  t.mock.method(f.client.channels, 'fetch', async (id, options) => {
    if (id === f.child.id && f.state.getThreadEnrollment(id)) {
      lookups++;
      if (refused && stage === 'lookup') throw Object.assign(new Error('Missing Access'), refusal);
    }
    return fetchChannel(id, options);
  });
  t.mock.method(f.child.messages, 'fetch', async options => {
    if (typeof options !== 'string') {
      reads++;
      if (refused && stage === 'history') throw Object.assign(new Error('Missing Access'), refusal);
      if (refused && stage === 'live qualification') {
        readEntered.resolve();
        return resolveRead.promise;
      }
    }
    return fetchHistory(options);
  });
  f.child.permissionsFor = (...args) => refused && stage === 'qualification' && f.state.getThreadEnrollment(f.child.id)
    ? deniedPermissions() : permissions(...args);

  if (origin === 'discovery') {
    rebindForDiscovery(f, f.child.id);
    stubListing(f, async () => listing(f.child));
    t.mock.timers.tick(100);
  } else {
    f.listeners.get('threadCreate')(f.child, true);
  }
  if (stage === 'live qualification') {
    await readEntered.promise;
    f.child.permissionsFor = deniedPermissions;
    f.gateway.boundMessage(f.message('2022'));
    f.child.permissionsFor = permissions;
    resolveRead.resolve([]);
  }
  await drainDiscovery(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.recoveredThroughId, f.child.id);
  assert.deepEqual(f.dispatched, []);
  return Object.assign(f, {
    allowAccess() { refused = false; },
    requests: () => ({ lookups, reads }),
    dispatchedIds: () => f.dispatched.map(message => message.id)
  });
}

async function cliJson(t, f, command, ...args) {
  let output = '';
  const write = t.mock.method(process.stdout, 'write', chunk => { output += chunk; return true; });
  const argv = process.argv;
  process.argv = [...argv.slice(0, 2), command, '--state-dir', f.dir, ...args];
  try {
    await main();
  } finally {
    process.argv = argv;
    write.mock.restore();
  }
  return JSON.parse(output);
}

async function refusedStatus(t, f) {
  const { readiness } = await cliJson(t, f, 'status');
  const { state, detail } = readiness.threadEnrollments.find(row => row.threadId === f.child.id);
  return { state, detail, backfill: readiness.limits.connectionBackfill };
}

async function resetRefusedThread(t, f) {
  const { enrollment } = await cliJson(t, f, 'recover', '--intake-channel-id', f.child.id);
  const wake = createBindingWakeController({
    getGateway: () => f.gateway, isReady: () => f.gateway.ready,
    isTransportReady: () => f.gateway.transportReady, isStopping: () => f.gateway.stopping
  });
  wake.request();
  await wake.wait();
  await drainDiscovery(f);
  return enrollment;
}

const ACCESS_REFUSALS = [
  ...['lookup', 'history'].flatMap(stage =>
    [{ status: 403 }, { code: 50001 }, { code: 50013 }].map(refusal => [stage, refusal])),
  ['qualification', null], ['live qualification', null]
];

for (const origin of ['discovery', 'live enrollment']) {
  for (const [stage, refusal] of ACCESS_REFUSALS) {
    const label = refusal?.status ?? refusal?.code ?? 'permissions';
    test(`${origin} holds a first-read ${stage} refusal (${label}) through polling and restart`, OPTIONS, async t => {
      const f = await firstReadRefused(t, stage, refusal, origin);
      const initial = await refusedStatus(t, f);
      const requests = f.requests();
      f.allowAccess();
      for (let poll = 0; poll < 360; poll++) {
        t.mock.timers.tick(60_000);
        await drainDiscovery(f);
      }
      const afterPolling = f.requests();
      await f.gateway.stop();
      await f.startFresh();
      await drainStartup(f);
      const expected = {
        state: THREAD_STATES.UNAVAILABLE, backfill: 'unavailable',
        detail: refusal ? 'Missing Access' : 'Thread requires view, history and thread-send permissions'
      };
      assert.deepEqual({
        initial, afterPolling, afterRestart: f.requests(),
        restarted: await refusedStatus(t, f), dispatched: f.dispatchedIds()
      }, {
        initial: expected, afterPolling: requests, afterRestart: requests, restarted: expected, dispatched: []
      });
    });
  }

  test(`${origin} takes 50 qualified messages through held intake without reading a refused thread`, OPTIONS, async t => {
    const f = await firstReadRefused(t, 'history', { status: 403 }, origin);
    const requests = f.requests();
    const intake = t.mock.method(f.gateway.consumer, 'intakeMessage');
    const ids = Array.from({ length: 50 }, (_, index) => String(2022 + index));
    for (const id of ids) f.gateway.boundMessage(f.message(id));
    await drainDiscovery(f);
    const held = f.state.listReceiptsOfKind('intake-rejected').map(row => JSON.parse(row.detail))
      .filter(row => row.reason === 'thread-unavailable').map(row => row.discordId);
    assert.deepEqual({
      requests: f.requests(), intake: intake.mock.calls.map(({ arguments: [message, ready] }) => [message.id, ready]),
      held, saved: ids.filter(id => f.state.getMessage(id)), dispatched: f.dispatchedIds()
    }, { requests, intake: ids.map(id => [id, false]), held: ids, saved: [], dispatched: [] });
  });

  test(`${origin} explicit recovery delivers the unread history once in order after access returns`, OPTIONS, async t => {
    const f = await firstReadRefused(t, 'history', { status: 403 }, origin);
    const requests = f.requests();
    f.histories.set(f.child.id, ['2021', '2023'].map(id => f.message(id)));
    f.gateway.boundMessage(f.message('2022'));
    await drainDiscovery(f);
    const beforeReset = { requests: f.requests(), dispatched: f.dispatchedIds() };
    f.allowAccess();
    f.histories.set(f.child.id, ['2023', '2021', '2022'].map(id => f.message(id)));
    const reset = await resetRefusedThread(t, f);
    await resetRefusedThread(t, f);
    assert.deepEqual({
      state: f.state.getThreadEnrollment(f.child.id)?.state, cursor: reset.recoveredThroughId, dispatched: f.dispatchedIds()
    }, { state: THREAD_STATES.READY, cursor: f.child.id, dispatched: ['2021', '2022', '2023'] });
    assert.deepEqual(beforeReset, { requests, dispatched: [] });
  });

  test(`${origin} explicit recovery of a still-refused thread returns to the same hold after one read`, OPTIONS, async t => {
    const f = await firstReadRefused(t, 'history', { status: 403 }, origin);
    const initial = await refusedStatus(t, f);
    const requests = f.requests();
    const reset = await resetRefusedThread(t, f);
    assert.deepEqual({
      state: reset.state, refused: await refusedStatus(t, f), requests: f.requests(), dispatched: f.dispatchedIds()
    }, {
      state: THREAD_STATES.PENDING, refused: initial,
      requests: { lookups: requests.lookups + 1, reads: requests.reads + 1 }, dispatched: []
    });
  });
}

test('a live message joins the pending discovery history after HTTP 500', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  const first = f.message('2021');
  const second = f.message('2022');
  f.histories.set(f.child.id, [first]);
  stubListing(f, async () => listing(f.child));
  const fetch = f.child.messages.fetch;
  let reads = 0;
  t.mock.method(f.child.messages, 'fetch', async options => {
    if (typeof options !== 'string' && ++reads === 1) {
      throw Object.assign(new Error('fixture HTTP 500'), { status: 500 });
    }
    return fetch(options);
  });
  t.mock.timers.tick(100);
  await drainDiscovery(f);
  f.histories.set(f.child.id, [first, second]);
  f.gateway.boundMessage(second);
  await drainDiscovery(f);
  assert.deepEqual({ reads, dispatched: f.dispatched.map(item => item.id) }, { reads: 1, dispatched: [] });
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  await drainDiscovery(f);
  assert.deepEqual({ reads, dispatched: f.dispatched.map(item => item.id).sort() },
    { reads: 2, dispatched: [first.id, second.id] });
});

test('startup discovery hands a failed first history read to the child retry', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing(f.child));
  f.histories.set(f.child.id, [f.message('2021')]);
  const fetch = f.child.messages.fetch;
  let reads = 0;
  t.mock.method(f.child.messages, 'fetch', async options => {
    if (typeof options !== 'string' && ++reads === 1) {
      throw Object.assign(new Error('fixture HTTP 500'), { status: 500 });
    }
    return fetch(options);
  });
  await f.start();
  assert.equal(reads, 1);
  assert.equal(f.state.getMessage('2021'), null);
  t.mock.timers.tick(1000);
  await f.gateway.recoveryHandoff.idle();
  await drainDiscovery(f);
  assert.deepEqual({ reads, dispatched: f.dispatched.map(item => item.id) },
    { reads: 2, dispatched: ['2021'] });
});

test('a missed generation wake is recovered on a parent event', OPTIONS, async t => {
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  f.histories.set(f.child.id, [f.message('2021')]);
  stubListing(f, async () => listing(f.child));
  f.gateway.boundMessage({ ...f.message('2020', f.parent), author: { id: 'bot', bot: true } });
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id), ['2021']);
});

test('the existing intake poll recovers a fenced generation when its wake is lost', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  f.histories.set(f.child.id, [f.message('2021')]);
  let requests = 0;
  stubListing(f, async () => { requests++; return listing(f.child); });
  t.mock.timers.tick(100);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id), ['2021']);
  t.mock.timers.tick(1000);
  await Promise.all([...f.gateway.inFlight]);
  assert.equal(requests, 1);
});

for (const missing of ['marker', 'listing capability']) {
  test(`a marked parent without a ${missing} logs once and does not keep starting passes`, OPTIONS, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = startup(t);
    stubListing(f, async () => listing());
    await f.start();
    fillHeldThreads(f);
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    const recover = f.gateway.recoverTransport.bind(f.gateway);
    let passes = 0;
    t.mock.method(f.gateway, 'recoverTransport', (...args) => { passes++; return recover(...args); });
    if (missing === 'marker') t.mock.method(f.state, 'ensureAutoEnrollmentMarker', () => null);
    else f.client.rest = {};
    f.gateway.boundMessage(f.message('2021'));
    for (let poll = 0; poll < 3; poll++) {
      t.mock.timers.tick(100);
      await drainDiscovery(f);
    }
    assert.deepEqual({
      extraPasses: Math.max(0, passes - 1),
      pending: f.gateway.overflowThreadDiscoveries.has(f.parent.id),
      logs: logs.filter(line => line.includes(`thread discovery for ${f.parent.id} skipped`)).length
    }, { extraPasses: 0, pending: false, logs: 1 });
  });
}

test('failed generation discovery backs off and retries without an event', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  f.histories.set(f.child.id, [f.message('2021')]);
  let requests = 0;
  stubListing(f, async () => {
    if (++requests === 1) throw new Error('fixture listing unavailable');
    return listing(f.child);
  });
  t.mock.timers.tick(100);
  await Promise.all([...f.gateway.inFlight]);
  t.mock.timers.tick(999);
  assert.equal(requests, 1);
  assert.equal(f.state.getMessage('2021'), null);
  t.mock.timers.tick(1);
  await f.gateway.recoveryHandoff.idle();
  await f.gateway.consumer.waitForNativeWork();
  assert.equal(requests, 2);
  assert.deepEqual(f.dispatched.map(message => message.id), ['2021']);
});

test('a recovered listing failure does not suppress the next generation poll', OPTIONS, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  let requests = 0;
  stubListing(f, async () => {
    if (++requests === 1) throw new Error('fixture listing unavailable');
    return listing();
  });
  t.mock.timers.tick(100);
  await Promise.all([...f.gateway.inFlight]);
  t.mock.timers.tick(1000);
  await f.gateway.recoveryHandoff.idle();
  assert.equal(requests, 2);

  rebindForDiscovery(f, '2022', NATIVE);
  f.histories.set(f.child.id, [f.message('2024')]);
  stubListing(f, async () => listing(f.child));
  t.mock.timers.tick(100);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id), ['2024']);
  assert.equal(f.state.getMessage('2024')?.generation, 3);
});

test('reconnect recovers after a failed generation listing without a thread event', OPTIONS, async t => {
  const f = startup(t);
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  f.histories.set(f.child.id, [f.message('2021')]);
  stubListing(f, async () => { throw new Error('fixture listing unavailable'); });
  const failed = await f.gateway.recoverTransport('fixture passive wake');
  assert.match(failed.error?.message, /fixture listing unavailable/);
  assert.equal(f.state.getMessage('2021'), null);
  let requests = 0;
  stubListing(f, async () => { requests++; return listing(f.child); });
  await f.gateway.beginReconnectRecovery('fixture reconnect');
  await f.gateway.recoverTransport('another pass');
  await drainStartup(f);
  assert.equal(requests, 1);
  assert.deepEqual(f.dispatched.map(message => message.id), ['2021']);
});

test('an ineligible locked sibling does not trigger repeat generation discovery', OPTIONS, async t => {
  const f = startup(t);
  const locked = addThread(f, '2010', { locked: true });
  stubListing(f, async () => listing());
  await f.start();
  rebindForDiscovery(f, '2020');
  f.histories.set(f.child.id, [f.message('2021')]);
  let listings = 0;
  stubListing(f, async () => { listings++; return listing(locked, f.child); });
  const recovery = await f.gateway.recoverTransport('fixture binding wake');
  await drainStartup(f);
  assert.equal(recovery.error, undefined);
  assert.deepEqual(f.dispatched.map(message => message.id), ['2021']);
  assert.equal(f.state.getThreadEnrollment(locked.id), null);
  await f.gateway.recoverTransport('another pass');
  assert.equal(listings, 1);
});

for (const change of ['successor', 'unbind', 'stop']) {
  test(`a generation listing cannot commit stale enrollments after ${change}`, OPTIONS, async t => {
    const f = startup(t);
    stubListing(f, async () => listing());
    await f.start();
    rebindForDiscovery(f, '2020');
    f.histories.set(f.child.id, [f.message('2021'), f.message('2024')]);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.after(resume.resolve);
    let calls = 0;
    stubListing(f, async ({ signal }) => {
      if (++calls === 1) {
        entered.resolve(signal);
        await resume.promise;
      }
      return listing(f.child);
    });
    const prior = f.gateway.recoverTransport('previous generation');
    const signal = await Promise.race([
      entered.promise, prior.then(() => assert.fail('generation recovery skipped discovery'))
    ]);
    if (change === 'stop') {
      await f.gateway.stop();
      assert.equal(signal.aborted, true);
      resume.resolve();
      assert.equal((await prior).state, 'stopped');
    } else {
      if (change === 'unbind') f.state.unbind(f.parent.id);
      else rebindForDiscovery(f, '2022', NATIVE);
      resume.resolve();
      await prior;
    }
    assert.equal(f.state.getThreadEnrollment(f.child.id), null);
    assert.equal(f.state.getMessage('2021'), null);
    if (change !== 'successor') return;
    await f.gateway.beginReconnectRecovery('successor generation');
    await drainStartup(f);
    assert.equal(f.state.getMessage('2024')?.generation, 3);
    assert.deepEqual(f.dispatched.map(message => message.id), ['2024']);
  });
}

test('startup takes in and answers both offline messages on the parent session in the discovered thread', OPTIONS, async t => {
  const f = startup(t);
  stubListing(f, async () => listing(f.child));
  f.histories.set(f.child.id, [f.message('2001'), f.message('2002')]);
  await f.start();
  const enrollment = f.state.getThreadEnrollment(f.child.id);
  assert.equal(enrollment?.adoptedThroughId, f.child.id, 'startup must enroll from the thread creation ID');
  assert.equal(enrollment.state, THREAD_STATES.READY);
  assert.equal(enrollment.recoveredThroughId, '2002');
  await drainStartup(f);
  const binding = f.state.getBinding(f.parent.id);
  for (const id of ['2001', '2002']) {
    const message = f.state.getMessage(id);
    assert.equal(message?.state, MESSAGE_STATES.REPLIED, id);
    assert.equal(message.deliveryChannelId, f.child.id);
    assert.equal(message.nativeId, NATIVE);
    assert.equal(message.generation, binding.generation);
  }
  assert.deepEqual(f.dispatched.map(message => message.id), ['2001', '2002']);
  assert.deepEqual(f.sends.map(send => [send.channelId, send.content]), [
    [f.child.id, 'thread answer'], [f.child.id, 'thread answer']
  ]);
});

test('startup excludes old, equal-marker, other-owner, private, archived and retired threads', OPTIONS, async t => {
  const f = startup(t);
  const excluded = [
    addThread(f, '1998'),
    addThread(f, '1999'),
    addThread(f, '2010', { ownerId: 'somebody-else' }),
    addThread(f, '2020', { type: ChannelType.PrivateThread }),
    addThread(f, '2030', { archived: true }),
    addThread(f, '2040', { parentId: '9000' })
  ];
  const retired = addThread(f, '2050');
  f.state.enrollThread({ threadId: retired.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: retired.id });
  f.state.retireDeletedThread(retired.id);
  stubListing(f, async () => listing(f.child, ...excluded, retired));
  await f.start();
  for (const thread of excluded) {
    assert.equal(f.state.getThreadEnrollment(thread.id), null, `unexpected startup enrollment: ${thread.id}`);
  }
  assert.equal(f.state.getThreadEnrollment(retired.id)?.active, false, 'retired enrollment must stay retired');
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.state, THREAD_STATES.READY, 'the same listing contains an eligible thread');
});

test('startup applies public enrollment checks before writing a listed thread', OPTIONS, async t => {
  const f = startup(t);
  const locked = addThread(f, '2010', { locked: true });
  const restrictedParent = addParent(f, '1500');
  restrictedParent.permissionsFor = () => ({ has: permission => permission !== PermissionFlagsBits.SendMessagesInThreads });
  const cannotReply = addThread(f, '2020', { parentId: restrictedParent.id });
  const wrongGuild = addThread(f, '2030', { guildId: 'elsewhere' });
  stubListing(f, async () => listing(locked, cannotReply, wrongGuild, f.child));
  await f.start();
  assert.equal(f.state.getThreadEnrollment(locked.id), null, 'locked thread must remain unenrolled');
  assert.equal(f.state.getThreadEnrollment(cannotReply.id), null, 'thread without reply permission must remain unenrolled');
  assert.equal(f.state.getThreadEnrollment(wrongGuild.id), null, 'thread in a different guild must remain unenrolled');
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.state, THREAD_STATES.READY, 'eligible sibling must still recover');
  assert.deepEqual(f.fetched.filter(id => [locked.id, cannotReply.id, wrongGuild.id].includes(id)), []);
});

test('a failed parent scan leaves both parents usable, recovers the other thread and retries on the next start', OPTIONS, async t => {
  const f = startup(t);
  const otherParent = addParent(f, '3000');
  const otherThread = addThread(f, '4000', { parentId: otherParent.id });
  f.histories.set(f.parent.id, [f.message('1010', f.parent)]);
  f.histories.set(f.child.id, [f.message('2001')]);
  f.histories.set(otherThread.id, [f.message('4001', otherThread)]);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  const fetchChannel = f.client.channels.fetch;
  let failParentLookup = true;
  f.client.channels.fetch = async id => {
    if (id === f.parent.id && failParentLookup) {
      failParentLookup = false;
      throw new Error('parent lookup unavailable');
    }
    return fetchChannel(id);
  };
  let listings = 0;
  stubListing(f, async () => {
    listings++;
    return listing(f.child, otherThread);
  });
  await f.start();
  assert.equal(f.gateway.started, true);
  assert.equal(f.state.getBinding(f.parent.id).readiness, READINESS.READY);
  assert.equal(f.state.getBinding(otherParent.id).readiness, READINESS.READY);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.state.getThreadEnrollment(otherThread.id)?.state, THREAD_STATES.READY, 'other thread recovers despite the failed parent lookup');
  await drainStartup(f);
  assert.equal(f.state.getMessage('1010')?.state, MESSAGE_STATES.REPLIED);
  assert.equal(f.state.getMessage('4001')?.state, MESSAGE_STATES.REPLIED);
  assert.ok(logs.some(line => line.includes(f.parent.id) && line.includes('parent lookup unavailable')));
  await f.gateway.stop();
  await f.startFresh();
  await drainStartup(f);
  assert.equal(listings, 2);
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, f.child.id);
  assert.equal(f.state.getMessage('2001')?.state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(f.dispatched.map(message => message.id), ['1010', '4001', '2001']);
});

test('bound parents in one server share a listing and retry it once on restart after failure', OPTIONS, async t => {
  const f = startup(t);
  const sibling = addParent(f, '3000');
  const siblingThread = addThread(f, '4000', { parentId: sibling.id });
  let requests = 0;
  let unavailable = true;
  stubListing(f, async () => {
    requests++;
    if (unavailable) throw new Error('listing unavailable');
    return listing(f.child, siblingThread);
  });
  await f.start();
  for (const parent of [f.parent, sibling]) {
    assert.equal(f.state.getBinding(parent.id)?.readiness, READINESS.READY);
  }
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.state.getThreadEnrollment(siblingThread.id), null);
  assert.equal(requests, 1, 'parents must share the failed request');
  await f.gateway.stop();
  unavailable = false;
  await f.startFresh();
  assert.equal(requests, 2, 'parents must share one fresh listing on the next start');
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.parentChannelId, f.parent.id);
  assert.equal(f.state.getThreadEnrollment(siblingThread.id)?.parentChannelId, sibling.id);
});

test('startup ignores a listed thread whose parent was deleted during the listing', OPTIONS, async t => {
  const f = startup(t);
  const sibling = addParent(f, '3000');
  const siblingThread = addThread(f, '4000', { parentId: sibling.id });
  const fetchChannel = f.client.channels.fetch;
  const cachedParent = await fetchChannel(f.parent.id);
  f.client.channels.fetch = async (id, options) =>
    id === cachedParent.id && !options?.force ? cachedParent : fetchChannel(id);
  stubListing(f, async () => {
    const response = listing(f.child, siblingThread);
    f.channels.delete(cachedParent.id);
    return response;
  });

  await f.start();

  assert.equal(f.state.getBinding(cachedParent.id)?.active, true);
  assert.equal(f.state.getThreadEnrollment(siblingThread.id)?.state, THREAD_STATES.READY);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'a cached parent cannot authorize startup enrollment after deletion');
});

test('startup skips discovery during a live handoff and scans the parent at the next start', OPTIONS, async t => {
  const f = startup(t);
  const binding = f.state.getBinding(f.parent.id);
  const handoffOwner = new SurfaceState(path.join(f.dir, 'surface.sqlite'));
  let requests = 0;
  stubListing(f, async () => { requests++; return listing(f.child); });
  try {
    assert.ok(handoffOwner.pauseOrdinaryHandoffIntake(f.parent.id, binding));
    assert.equal(f.state.recoverInterruptedOrdinaryHandoffIntake(f.parent.id, binding)?.deferred, true);
    await f.start();
    assert.equal(requests, 0, 'a live handoff must leave the parent out of discovery');
    assert.equal(f.state.getThreadEnrollment(f.child.id), null);
    await f.gateway.stop();
    assert.ok(handoffOwner.restoreOrdinaryHandoffIntake(f.parent.id, binding));
  } finally {
    handoffOwner.close();
  }
  await f.startFresh();
  assert.equal(requests, 1);
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.state, THREAD_STATES.READY);
});

test('a directly bound thread keeps its route without an enrollment failure log', OPTIONS, async t => {
  const f = startup(t);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.state.bind({ channelId: f.child.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '0' });
  const sibling = addThread(f, '2010');
  stubListing(f, async () => listing(f.child, sibling));
  await f.start();
  assert.equal(f.state.getBinding(f.child.id)?.nativeId, SUCCESSOR);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.state.getThreadEnrollment(sibling.id)?.state, THREAD_STATES.READY);
  assert.deepEqual(logs.filter(line => line.includes('thread channel is already bound')), []);
});

test('a listing pending across a rebind cannot assign old history to the successor', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  let listings = 0;
  stubListing(f, () => { listings++; entered.resolve(); return result.promise; });
  f.histories.set(f.child.id, [f.message('2001'), f.message('2101')]);
  const start = f.start();
  await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  try {
    f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir },
      { intakeCutoff: '2100' });
  } finally {
    result.resolve(listing(f.child));
  }
  await start;
  assert.equal(listings, 2);
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, '2100');
  assert.equal(f.state.getMessage('2001'), null);
  assert.equal(f.state.getMessage('2101')?.nativeId, SUCCESSOR);
});

test('a superseded startup epoch cannot enroll from the completed listing', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  stubListing(f, ({ signal }) => { entered.resolve(signal); return result.promise; });
  const start = f.start();
  const signal = await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  const stopped = assert.rejects(start, /startup was stopped/);
  f.gateway.lifecycleEpoch++;
  result.resolve(listing(f.child));
  await stopped;
  assert.equal(signal.aborted, false, 'the epoch fence is independent of cancellation');
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
});

test('an unbound parent is discarded before evaluating the completed listing', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  stubListing(f, () => { entered.resolve(); return result.promise; });
  const start = f.start();
  await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  let inspected = 0;
  const raw = listing(f.child);
  Object.defineProperty(raw.threads[0], 'owner_id', { get() { inspected++; return f.child.ownerId; } });
  try {
    assert.equal(f.state.unbind(f.parent.id), true);
  } finally {
    result.resolve(raw);
  }
  await start;
  assert.equal(f.state.getBinding(f.parent.id)?.active, false);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(inspected, 0, 'an inactive binding must not inspect listing candidates for enrollment');
});

test('stopping during a listing leaves no enrollment when the response arrives after stop', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  stubListing(f, ({ signal }) => { entered.resolve(signal); return result.promise; });
  const start = f.start();
  const signal = await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  const stopped = assert.rejects(start, /startup was stopped/);
  await f.gateway.stop();
  result.resolve(listing(f.child));
  await stopped;
  assert.equal(signal.aborted, true);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.gateway.started, false);
});

test('an expired listing leaves the parent ready and has no custody when it resolves late', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  stubListing(f, ({ signal }) => { entered.resolve(signal); return result.promise; });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const start = f.start();
  const signal = await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(f.gateway.recoveryTimeoutMs);
  await Promise.resolve();
  const expired = logs.some(line => line.includes(f.parent.id) && line.includes('Discord recovery deadline exceeded'));
  result.resolve(listing(f.child));
  await start;
  assert.equal(f.state.getBinding(f.parent.id)?.readiness, READINESS.READY);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(expired, true, 'the listing must expire at the existing recovery deadline');
  assert.equal(signal.aborted, true, 'expiry must abort the Discord REST request');
});
