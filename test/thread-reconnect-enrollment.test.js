'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const { ChannelType, Routes } = require('discord.js');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');
const { saveHeldThread } = require('../src/discord/held-thread-enrollment');
const { THREAD_STATES } = require('../src/state/thread-enrollment');

const options = { timeout: 8000 };

function setup(t, recoveryOptions) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { method } = {}) => {
    requests.push(method);
    return method === 'PUT'
      ? new Response(null, { status: 204 })
      : Response.json({ id: 'simulated-discord-receipt' });
  });
  const f = fixture(t, recoveryOptions);
  const { secretFile } = f.state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1999');
  f.child.ownerId = 'operator';
  f.child.archived = true;
  const listings = [];
  const activeThreads = guildId => ({ threads: [...f.channels.values()]
    .filter(channel => channel.isThread() && channel.guildId === guildId && !channel.archived)
    .map(thread => ({
      id: thread.id, type: thread.type, guild_id: thread.guildId, parent_id: thread.parentId, owner_id: thread.ownerId,
      thread_metadata: { archived: thread.archived, locked: thread.locked }
    })) });
  const fetchThreads = async (guildId) => activeThreads(guildId);
  f.client.rest = { async get(route, request) {
    const guildId = route.split('/')[2];
    assert.equal(route, Routes.guildActiveThreads(guildId));
    listings.push(guildId);
    return f.fetchThreads(guildId, request);
  } };
  return Object.assign(f, {
    listings, activeThreads, fetchThreads, requests,
    start: () => f.gateway.start(secretFile),
    disconnect: () => f.listeners.get('shardDisconnect')({}, 0),
    reconnect: (event = 'shardReady') => f.listeners.get(event)(0),
    addParent(id, guildId = 'guild', { active = true, marker = '1999' } = {}) {
      const parent = Object.assign(f.makeChannel(id, ChannelType.GuildText), { guildId });
      f.channels.set(id, parent);
      f.histories.set(id, []);
      if (active) {
        const configuredGuild = f.state.requireConfig().guildId;
        if (guildId !== configuredGuild) f.state.setConfig({ guildId });
        try {
          f.state.bind({ channelId: id, guildId, provider: 'codex', nativeId: randomUUID(), workspace: f.dir }, { intakeCutoff: '0' });
        } finally {
          if (guildId !== configuredGuild) f.state.setConfig({ guildId: configuredGuild });
        }
        f.state.ensureAutoEnrollmentMarker(id, marker);
      }
      return parent;
    },
    addThread(id, parent) {
      const thread = Object.assign(f.makeChannel(id, ChannelType.PublicThread), {
        parentId: parent.id, guildId: parent.guildId, ownerId: 'operator'
      });
      f.channels.set(id, thread);
      f.histories.set(id, []);
      return thread;
    },
    reopen(thread = f.child, id = '2021') {
      thread.archived = false;
      const message = { ...f.message(id, thread), guildId: thread.guildId };
      f.histories.get(thread.id).push(message);
      return message;
    },
    counts() {
      return {
        listings: [...listings],
        enrolled: f.state.listThreadEnrollments().map(item => item.threadId).sort(),
        dispatched: f.dispatched.map(item => item.id)
      };
    }
  });
}

async function drain(f) {
  await new Promise(setImmediate);
  while (f.gateway.inFlight.size) await Promise.allSettled([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

function stallListing(f, reply = () => f.activeThreads('guild')) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const next = f.fetchThreads;
  f.fetchThreads = async (guildId, { signal }) => {
    f.fetchThreads = next;
    entered.resolve(signal);
    await release.promise;
    return reply();
  };
  return { entered: entered.promise, release: release.resolve };
}

async function assertStoppedAndRestart(f, t, listingCount, enrolled, releaseListing) {
  await f.gateway.stop();
  releaseListing?.();
  assert.equal(f.gateway.inFlight.size, 0);
  assert.equal(f.gateway.controllers.size, 0);
  assert.equal(f.gateway.pendingHandoffRecoveryPollTimer, null);
  assert.equal(f.gateway.acknowledgments, null);
  assert.equal(f.listeners.size, 0);
  await f.gateway.recoveryHandoff.idle();
  t.mock.timers.tick(60_000);
  await drain(f);
  assert.equal(f.listings.length, listingCount);
  assert.deepEqual(f.counts().enrolled, enrolled);
  assert.deepEqual([f.dispatched, f.sends, f.reactions, f.requests], [[], [], [], []]);

  f.replaceStoppedGateway();
  await f.start();
  for (let pass = 0; pass < 2; pass++) {
    await f.gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    await drain(f);
  }
  assert.equal(f.listings.length, listingCount + 1);
  assert.deepEqual(f.counts().enrolled, [f.child.id]);
  assert.deepEqual(f.counts().dispatched, ['2021']);
}

for (const phase of ['listing still in flight', 'thread already enrolled']) {
  test(`startup intake reconnect with ${phase} recovers discovery on the same Gateway`, options, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const resume = Promise.withResolvers();
    t.after(resume.resolve);
    const f = setup(t, { timeoutMs: 1000 });
    f.reopen();
    const listing = phase === 'listing still in flight' ? stallListing(f) : null;
    const recovery = Promise.withResolvers();
    const recoverInbound = f.gateway.recoverInbound;
    f.gateway.recoverInbound = async function (...args) {
      recovery.resolve(args[1]);
      await resume.promise;
      return recoverInbound.apply(this, args);
    };
    if (listing) t.after(listing.release);
    const start = f.start();
    if (listing) {
      const signal = await listing.entered;
      t.mock.timers.tick(1000);
      assert.equal(signal.aborted, true);
    }
    assert.equal(await recovery.promise, 'startup');
    const enrolled = listing ? [] : [f.child.id];
    assert.deepEqual(f.counts().enrolled, enrolled);
    f.listeners.get('shardReconnecting')(0);
    await f.reconnect();
    await f.reconnect();
    resume.resolve();
    await start;
    assert.equal(f.gateway.started, true);
    assert.equal(f.gateway.transportReady, false);
    assert.deepEqual(f.dispatched, []);
    listing?.release();
    await f.gateway.reconnectPromise;
    await drain(f);
    assert.equal(f.gateway.transportReady, true);
    assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: [f.child.id], dispatched: ['2021'] });
  });
}

for (const event of ['shardReady', 'shardResume']) {
  test(`an archived thread reopens without a live event before ${event}`, options, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = setup(t);
    await f.start();
    f.disconnect();
    f.reopen();
    await f.reconnect(event);
    await drain(f);
    for (let poll = 0; poll < 90; poll++) {
      t.mock.timers.tick(100);
      await drain(f);
    }
    t.diagnostic(JSON.stringify(f.counts()));
    assert.equal(f.gateway.transportReady, true);
    assert.deepEqual(f.counts(), event === 'shardReady'
      ? { listings: ['guild', 'guild'], enrolled: ['2000'], dispatched: ['2021'] }
      : { listings: ['guild'], enrolled: [], dispatched: [] });
  });
}

test('live intake and a reconnect listing of the same thread dispatch once', options, async t => {
  const f = setup(t);
  await f.start();
  f.disconnect();
  const message = f.reopen();
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  assert.equal(f.listings.length, 2);
  f.listeners.get('messageCreate')(message);
  listing.release();
  await drain(f);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: ['2000'], dispatched: ['2021'] });
});

test('one new session lists each bound guild once and takes in both bound parents in one guild', options, async t => {
  const f = setup(t);
  const sibling = f.addThread('2001', f.addParent('1001'));
  f.addParent('1002', 'guild-two');
  f.addParent('1003', 'guild-three');
  const unbound = f.addThread('2002', f.addParent('1004', 'guild', { active: false }));
  f.addThread('2003', f.addParent('1005', 'guild-unbound', { active: false }));
  sibling.archived = unbound.archived = true;
  await f.start();
  f.listings.length = 0;
  f.disconnect();
  f.reopen();
  f.reopen(sibling, '2022');
  f.reopen(unbound, '2023');
  await f.reconnect();
  await drain(f);
  const { listings, enrolled, dispatched } = f.counts();
  assert.deepEqual(listings.sort(), ['guild', 'guild-three', 'guild-two']);
  assert.deepEqual(enrolled, ['2000', '2001']);
  assert.deepEqual(dispatched.sort(), ['2021', '2022']);
});

test('reconnect discovery preserves enrolled routes and uses the saved boundary for old threads', options, async t => {
  const f = setup(t);
  const oldHeld = f.addThread('1800', f.parent);
  const oldUnheld = f.addThread('1801', f.parent);
  const unavailable = f.addThread('2001', f.parent);
  oldHeld.archived = oldUnheld.archived = true;
  const binding = f.state.getBinding(f.parent.id);
  f.ready('2000');
  f.state.enrollThread({ threadId: unavailable.id, parentChannelId: binding.channelId, guildId: binding.guildId,
    adoptionCutoff: unavailable.id }, binding);
  f.state.markThreadBoundary(unavailable.id, THREAD_STATES.UNAVAILABLE, 'fixture access refused', null, null, binding);
  await f.start();
  f.disconnect();
  const held = f.reopen(oldHeld, '2022');
  saveHeldThread(f.gateway, oldHeld.id, binding, held);
  f.reopen(oldUnheld, '2023');
  f.child.archived = false;
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  const prior = [f.child, unavailable].map(thread => f.state.getThreadEnrollment(thread.id));
  listing.release();
  await drain(f);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: ['1800', '2000', '2001'], dispatched: ['2022'] });
  assert.deepEqual([f.child, unavailable].map(thread => f.state.getThreadEnrollment(thread.id)), prior);
  assert.equal(f.state.getThreadEnrollment(oldHeld.id).adoptedThroughId, '2021');
});

test('ten sessions arriving during a guild listing request one repeat and never overlap', options, async t => {
  const f = setup(t);
  await f.start();
  f.disconnect();
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  for (let count = 0; count < 10; count++) {
    f.disconnect();
    await f.reconnect();
  }
  const callsWhileStalled = f.listings.length;
  f.reopen();
  listing.release();
  await drain(f);
  assert.equal(callsWhileStalled, 2);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild', 'guild'], enrolled: ['2000'], dispatched: ['2021'] });
});

test('binding discovery can join an active reconnect listing in the same guild', options, async t => {
  const f = setup(t);
  await f.start();
  f.disconnect();
  f.reopen();
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  assert.equal(f.listings.length, 2);
  const binding = f.state.getBinding(f.parent.id);
  f.state.rebind({ ...binding, nativeId: SUCCESSOR }, { intakeCutoff: '2000' });
  const generation = f.gateway.recoverTransport('binding generation test');
  await new Promise(setImmediate);
  const callsBeforeRelease = f.listings.length;
  listing.release();
  await generation;
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await drain(f);
  assert.equal(callsBeforeRelease, 2);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: ['2000'], dispatched: ['2021'] });
  assert.equal(f.dispatched[0].nativeId, SUCCESSOR);
});

test('a listing that finishes during resume still hands in the newly enrolled history', options, async t => {
  const f = setup(t);
  await f.start();
  f.disconnect();
  f.reopen();
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  assert.equal(f.listings.length, 2);

  const recovered = Promise.withResolvers();
  const releaseResume = Promise.withResolvers();
  t.after(releaseResume.resolve);
  const originalRecover = f.gateway.recoverInbound.bind(f.gateway);
  t.mock.method(f.gateway, 'recoverInbound', async (...args) => {
    const result = await originalRecover(...args);
    if (args[1] === 'reconnect') {
      recovered.resolve();
      await releaseResume.promise;
    }
    return result;
  });
  f.disconnect();
  const resumed = f.reconnect('shardResume');
  await recovered.promise;
  assert.equal(f.gateway.transportReady, false);
  listing.release();
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: ['2000'], dispatched: [] });
  releaseResume.resolve();
  await resumed;
  await drain(f);
  assert.deepEqual(f.counts(), { listings: ['guild', 'guild'], enrolled: ['2000'], dispatched: ['2021'] });
});

for (const failure of ['403', '429', 'timeout', 'network']) {
  test(`a reconnect listing ${failure} leaves enrolled intake ready and retries the listing`, options, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = setup(t, { timeoutMs: 1000 });
    const enrolled = f.addThread('2001', f.parent);
    f.state.enrollThread({ threadId: enrolled.id, parentChannelId: f.parent.id, guildId: 'guild',
      adoptionCutoff: enrolled.id }, f.state.getBinding(f.parent.id));
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    await f.start();
    f.disconnect();
    f.reopen();
    const read = f.fetchThreads;
    let requestSignal;
    f.fetchThreads = async (guildId, { signal }) => {
      f.fetchThreads = read;
      requestSignal = signal;
      if (failure === 'timeout') {
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      if (failure === '403') throw Object.assign(new Error('test forbidden'), { status: 403 });
      if (failure === '429') throw Object.assign(new Error('test rate limit'), { status: 429, retryAfterMs: 2500 });
      throw Object.assign(new Error('test reset'), { code: 'ECONNRESET' });
    };
    await f.reconnect();
    assert.equal(f.gateway.transportReady, true);
    assert.equal(f.listings.length, 2);
    f.listeners.get('messageCreate')(f.reopen(enrolled, '2022'));
    await new Promise(setImmediate);
    await f.gateway.consumer.waitForNativeWork();
    assert.deepEqual(f.dispatched.map(message => message.id), ['2022']);
    if (failure === 'timeout') t.mock.timers.tick(1000);
    await drain(f);
    if (failure === 'timeout') assert.equal(requestSignal.aborted, true);
    assert.ok(logs.some(line => line.includes('reconnect thread discovery guild guild failed')));
    t.mock.timers.tick(1000);
    await drain(f);
    if (failure === '429') {
      assert.equal(f.listings.length, 2);
      t.mock.timers.tick(2000);
      await drain(f);
    }
    assert.deepEqual(f.counts(), { listings: ['guild', 'guild', 'guild'], enrolled: ['2000', '2001'],
      dispatched: ['2022', '2021'] });
  });
}

test('stop aborts a reconnect listing and discards the queued repeat', options, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup(t, { timeoutMs: 30_000 });
  await f.start();
  f.disconnect();
  f.reopen();
  const listing = stallListing(f);
  t.after(listing.release);
  await f.reconnect();
  assert.equal(f.listings.length, 2);
  const signal = await listing.entered;
  f.disconnect();
  await f.reconnect();
  await assertStoppedAndRestart(f, t, 2, [], () => {
    listing.release();
    assert.equal(signal.aborted, true);
  });
});

test('stop clears reconnect listing backoff and startup recovers the message', options, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup(t);
  await f.start();
  f.disconnect();
  f.reopen();
  const fetchThreads = f.fetchThreads;
  f.fetchThreads = async () => {
    f.fetchThreads = fetchThreads;
    throw Object.assign(new Error('test rate limit'), { status: 429, retryAfterMs: 2500 });
  };
  await f.reconnect();
  await drain(f);
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  await assertStoppedAndRestart(f, t, 2, []);
});
