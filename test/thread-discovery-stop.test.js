'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setup } = require('./thread-discovery-fixture');

const options = { timeout: 15_000 };

function holdRead(t, f, phase) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settled = Promise.withResolvers();
  let pending = false;
  t.after(release.resolve);
  const hold = async (signal, read) => {
    const response = read();
    pending = true;
    entered.resolve(signal);
    try {
      await release.promise;
      return await response;
    } finally {
      pending = false;
      settled.resolve();
    }
  };
  if (phase === 'parent') {
    const fetch = f.client.channels.fetch;
    f.client.channels.fetch = (id, request) => id === f.parent.id && request?.force
      ? hold(request.signal, () => fetch(id, request)) : fetch(id, request);
  } else if (phase === 'history') {
    const fetch = f.child.messages.fetch;
    f.child.messages.fetch = request => hold(request.signal, () => fetch(request));
  } else {
    const list = f.list;
    f.list = (guildId, request) => hold(request.signal, () => list(guildId, request));
  }
  return { entered: entered.promise, release: release.resolve, settled: settled.promise, pending: () => pending };
}

function openThread(f) {
  f.child.archived = false;
  f.histories.get(f.child.id).push(f.message('2021'));
}

async function stopWhilePending(t, f, read, phase) {
  const signal = await read.entered;
  const stopping = f.gateway.stop();
  const stopReturned = await Promise.race([stopping.then(() => true), new Promise(resolve => setImmediate(resolve, false))]);
  if (!stopReturned) {
    read.release();
    await stopping;
  }
  assert.equal(stopReturned, true, 'stop completed while the REST reply remained held');
  assert.equal(read.pending(), true, 'the SDK request was still pending');
  t.diagnostic(JSON.stringify({ phase, stopReturned, pending: read.pending(), signalAborted: signal?.aborted ?? null }));
  assert.equal(signal?.aborted ?? null, phase === 'parent' ? null : true);
  const stopped = f.measure();
  read.release();
  await read.settled;
  await f.drain();
  assert.deepEqual(f.measure(), { calls: {}, writes: 0, enrolled: stopped.enrolled, dispatched: [] });
}

for (const phase of ['parent', 'history']) {
  test(`startup stop with a pending ${phase} read`, options, async t => {
    const f = setup(t);
    openThread(f);
    const read = holdRead(t, f, phase);
    const startFailed = assert.rejects(f.start(), /Discord startup was stopped/);
    await stopWhilePending(t, f, read, phase);
    await startFailed;
  });

  test(`reconnect stop with a pending ${phase} read`, options, async t => {
    const f = setup(t);
    await f.start();
    await f.disconnect();
    openThread(f);
    const read = holdRead(t, f, phase);
    await f.ready();
    await stopWhilePending(t, f, read, phase);
  });

  test(`disconnect during a reconnect ${phase} read defers delivery until resume`, options, async t => {
    const f = setup(t);
    await f.start();
    await f.disconnect();
    openThread(f);
    const read = holdRead(t, f, phase);
    await f.ready();
    await read.entered;
    await f.disconnect();
    read.release();
    await read.settled;
    await f.drain();
    assert.deepEqual(f.measure().dispatched, []);
    await f.resume();
    await f.drain();
    const afterResume = f.measure();
    assert.equal(afterResume.calls.listing, undefined);
    assert.deepEqual(afterResume.dispatched, ['2021']);
  });
}

test('stop drops a queued guild repeat even while its listing reply is outstanding', options, async t => {
  const f = setup(t);
  await f.start();
  await f.disconnect();
  openThread(f);
  const read = holdRead(t, f, 'listing');
  const set = Map.prototype.set;
  let guilds;
  const observer = t.mock.method(Map.prototype, 'set', function (key, value) {
    if (key === 'guild' && value?.threadIds instanceof Set) guilds = this;
    return set.call(this, key, value);
  });
  await f.ready();
  observer.mock.restore();
  await read.entered;
  await f.disconnect();
  await f.ready();
  assert.equal(guilds?.get('guild')?.queued, true);
  await stopWhilePending(t, f, read, 'listing');
  assert.equal(guilds.size, 0);
  await f.gateway.stop();
  t.mock.timers.tick(60_000);
  await f.drain();
  assert.deepEqual(f.measure(), { calls: {}, writes: 0, enrolled: 0, dispatched: [] });
});
