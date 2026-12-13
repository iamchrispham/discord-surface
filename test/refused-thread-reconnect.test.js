'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setup } = require('./thread-discovery-fixture');
const { THREAD_RECEIPT_KINDS, THREAD_STATES } = require('../src/state/thread-enrollment');
const { THREAD_REFUSAL_REASONS } = require('../dist/state/thread-enrollment/contracts');
const { claimThreadRefusal, finishThreadRefusal } = require('../dist/state/thread-enrollment/refusals');

const MINUTE = 60_000;
const COPIES = ['2021', '2022'];
const options = { timeout: 10_000 };
const listingOnly = { listing: { guild: 1 }, parentLookup: { 'guild/1000': 1 }, history: { 'guild/1000': 1 } };

function custody(f) {
  const refusal = f.state.db.prepare('SELECT value FROM meta WHERE key = ?').get(`thread-access-refused:${f.child.id}`);
  const copies = f.state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ? ORDER BY key')
    .all(`thread-refusal-message:${f.child.id}:*`);
  return { refusal: refusal ? JSON.parse(refusal.value) : null, copies };
}

function receiptCount(f, kind, state) {
  return f.state.db.prepare(`SELECT count(*) AS count FROM receipts WHERE kind = ?
    AND json_extract(detail, '$.threadId') = ? AND json_extract(detail, '$.state') = ?`)
    .get(kind, f.child.id, state).count;
}

async function refuseLockedThread(t) {
  const f = setup(t);
  f.state.refusalTick = () => Date.now();
  f.child.archived = false;
  await f.start();
  await f.drain();
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.READY);
  f.child.locked = true;
  for (const id of [...COPIES].reverse()) f.gateway.boundMessage(f.message(id));
  await f.drain();
  const kept = custody(f);
  assert.equal(kept.refusal.reason, THREAD_REFUSAL_REASONS.LOCKED);
  assert.deepEqual(kept.copies.map(({ key }) => key.split(':').at(-1)), COPIES);
  assert.deepEqual(f.dispatched, []);
  f.measure();
  return f;
}

function returnedOnce(f, before) {
  assert.deepEqual(f.dispatched.map(({ id }) => id), COPIES);
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.READY);
  assert.deepEqual(custody(f), { refusal: null, copies: [] });
  assert.equal(receiptCount(f, THREAD_RECEIPT_KINDS.RECONCILED, THREAD_STATES.PENDING), 1);
  assert.equal(receiptCount(f, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.READY), before + 1);
}

test('startup and reconnect skip a locked thread that was never enrolled', options, async t => {
  const f = setup(t);
  f.child.archived = false;
  f.child.locked = true;
  await f.start();
  await f.drain();
  const startup = f.measure();
  assert.deepEqual(startup.calls, { ...listingOnly, parentDetails: { 'guild/1000': 1 } });
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.deepEqual(custody(f), { refusal: null, copies: [] });
  await f.disconnect();
  await f.ready();
  await f.drain();
  assert.deepEqual(f.measure().calls, listingOnly);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.deepEqual(custody(f), { refusal: null, copies: [] });
});

test('a reconnect listing leaves a locked refusal and both kept copies in place', options, async t => {
  const f = await refuseLockedThread(t);
  const saved = custody(f);
  const notices = [...f.sends];
  const reactions = [...f.reactions];
  const unavailable = receiptCount(f, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.UNAVAILABLE);
  await f.disconnect();
  await f.ready();
  t.mock.timers.tick(0);
  await f.drain();
  assert.deepEqual(f.measure().calls, listingOnly);
  assert.deepEqual(custody(f), saved);
  assert.equal(receiptCount(f, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.UNAVAILABLE), unavailable);
  assert.deepEqual(f.sends, notices);
  assert.deepEqual(f.reactions, reactions);
  assert.deepEqual(f.dispatched, []);
});

for (const order of ['same tick', 'listing first', 'return first']) {
  test(`a reconnect returns a refused thread once with ${order}`, options, async t => {
    const f = await refuseLockedThread(t);
    const readyBefore = receiptCount(f, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.READY);
    await f.disconnect();
    f.child.locked = false;
    t.mock.timers.tick(MINUTE);

    const calls = [];
    const list = f.list;
    const listing = Promise.withResolvers();
    const releaseListing = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    f.list = async (...args) => {
      calls.push(['listing', Date.now()]);
      listing.resolve();
      if (order === 'same tick') await releaseListing.promise;
      return list(...args);
    };
    const fetchChannel = f.client.channels.fetch;
    let parentReads = 0;
    f.client.channels.fetch = async (id, request) => {
      if (id === f.parent.id && request?.force) parentReads++;
      if (id === f.child.id) {
        calls.push(['return lookup', Date.now()]);
        lookup.resolve();
      }
      return fetchChannel(id, request);
    };
    const discovery = f.gateway.reconnectThreadDiscovery;
    const wake = discovery.wake;
    let allowListing = order !== 'return first';
    t.mock.method(discovery, 'wake', () => { if (allowListing) return wake(); });

    try {
      await f.ready();
      if (order !== 'return first') await listing.promise;
      if (order === 'listing first') {
        await f.drain();
        assert.equal(custody(f).copies.length, COPIES.length);
        assert.deepEqual(f.dispatched, []);
      }
      t.mock.timers.tick(0);
      if (order === 'same tick') {
        await lookup.promise;
        assert.equal(calls[0][1], calls[1][1]);
      }
      if (order === 'return first') {
        await f.drain();
        returnedOnce(f, readyBefore);
        allowListing = true;
        discovery.wake();
      }
    } finally {
      releaseListing.resolve();
    }
    await f.drain();
    assert.deepEqual(calls.map(([kind]) => kind),
      order === 'return first' ? ['return lookup', 'listing'] : ['listing', 'return lookup']);
    returnedOnce(f, readyBefore);
    const { calls: { listing: listings } } = f.measure();
    assert.deepEqual(listings, { guild: 1 });
    assert.equal(parentReads, 0);
  });
}

test('a reconnect listing does not skip a spent return budget', options, async t => {
  const f = await refuseLockedThread(t);
  const readyBefore = receiptCount(f, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.READY);
  const saved = custody(f);
  t.mock.timers.tick(1_000);
  await f.drain();
  const binding = f.state.getBinding(f.parent.id);
  for (let index = 0; index < 10; index++) {
    const threadId = String(3000 + index);
    f.state.enrollThread({ threadId, parentChannelId: f.parent.id, guildId: f.parent.guildId, adoptionCutoff: '0' }, binding);
    f.state.markThreadBoundary(threadId, THREAD_STATES.UNAVAILABLE, 'Missing access', null, null,
      binding, undefined, undefined, undefined, THREAD_REFUSAL_REASONS.MISSING_ACCESS);
    const now = Date.now();
    const { id } = claimThreadRefusal(f.state, threadId, now, true, 1_000, now);
    assert.ok(id);
    finishThreadRefusal(f.state, id, now, true);
  }
  await f.disconnect();
  f.child.locked = false;
  t.mock.timers.tick(MINUTE - 1_000);
  await f.ready();
  t.mock.timers.tick(0);
  await f.drain();
  assert.deepEqual(f.measure().calls, listingOnly);
  assert.deepEqual(custody(f), saved);
  assert.deepEqual(f.dispatched, []);
  t.mock.timers.tick(999);
  await f.drain();
  assert.deepEqual(f.measure().calls, {});
  assert.deepEqual(custody(f), saved);
  t.mock.timers.tick(1);
  await f.drain();
  returnedOnce(f, readyBefore);
  assert.equal(f.measure().calls.listing, undefined);
});
