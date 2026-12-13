'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { SUCCESSOR } = require('./issue-thread-fixture');
const { setup } = require('./thread-discovery-fixture');
const { THREAD_STATES } = require('../src/state/thread-enrollment');

const options = { timeout: 60_000 };

function compare(t, label, actual, expected) {
  t.diagnostic(JSON.stringify({ label, ...actual }));
  assert.deepEqual(actual, expected);
}

function snapshot({ listings = 0, details = 0, history = 1, children = 0, writes, enrolled = 0, dispatched = [] }) {
  const parent = count => ({ 'guild/1000': count });
  return { calls: {
    ...(listings ? { listing: { guild: listings } } : {}),
    ...(details ? { parentDetails: parent(details) } : {}),
    parentLookup: parent(1),
    ...(history ? { history: parent(history) } : {}),
    ...(children ? { threadLookup: parent(children) } : {}),
    ...(dispatched.length ? { http: { PUT: 1 } } : {})
  }, writes, enrolled, dispatched };
}

for (const size of [0, 1, 50]) {
  test(`healthy startup with ${size} listed threads`, options, async t => {
    const f = setup(t);
    for (let index = 0; index < size; index++) f.addChannel(String(3000 + index), ChannelType.PublicThread, f.parent);
    await f.start();
    await f.drain();
    compare(t, 'startup', f.measure(), snapshot({ listings: 1, details: Number(size > 0), history: size + 1,
      children: size, writes: 5 + 6 * size, enrolled: size }));
  });
}

for (const failure of ['403', '429 without retry', '429 with retry', 'timeout']) {
  test(`startup ${failure} followed by a binding-generation scan`, options, async t => {
    const f = setup(t);
    f.child.archived = false;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(release.resolve);
    const list = f.list;
    f.list = async (...args) => {
      f.list = list;
      entered.resolve(args[1].signal);
      if (failure === 'timeout') return release.promise.then(() => list(...args));
      throw Object.assign(new Error(failure), { status: Number(failure.slice(0, 3)),
        ...(failure === '429 with retry' ? { retryAfterMs: 2500 } : {}) });
    };
    const starting = f.start();
    const signal = await entered.promise;
    if (failure === 'timeout') {
      t.mock.timers.tick(1000);
      assert.equal(signal.aborted, true);
    }
    await starting;
    await f.drain();
    const startup = f.measure();
    f.state.rebind({ ...f.state.getBinding(f.parent.id), nativeId: SUCCESSOR }, { intakeCutoff: '2000' });
    f.measure();
    const scanning = f.gateway.recoverTransport('binding generation');
    await new Promise(setImmediate);
    release.resolve();
    await scanning;
    await f.drain();
    const generation = f.measure();
    compare(t, 'failed startup', startup, snapshot({ listings: 1, writes: 5 }));
    compare(t, 'binding generation', generation, snapshot({ listings: 1, details: 1, history: 2, children: 1,
      writes: 12, enrolled: 1 }));
  });
}

for (const change of ['added', 'removed']) {
  test(`binding ${change} after startup`, options, async t => {
    const f = setup(t);
    const secondary = f.addChannel('1001', ChannelType.GuildText);
    const thread = f.addChannel('2001', ChannelType.PublicThread, secondary);
    if (change === 'removed') f.bindParent(secondary);
    thread.archived = true;
    await f.start();
    await f.drain();
    f.measure();
    thread.archived = false;
    if (change === 'added') {
      f.bindParent(secondary);
      const binding = f.state.getBinding(secondary.id);
      f.state.rebind({ ...binding, nativeId: binding.nativeId }, { intakeCutoff: '2000' });
    } else {
      f.state.unbind(secondary.id);
    }
    f.measure();
    await f.gateway.recoverTransport('binding changed');
    await f.drain();
    compare(t, change, f.measure(), change === 'removed' ? snapshot({ writes: 5 }) : {
      calls: { listing: { guild: 1 }, parentDetails: { 'guild/1001': 1 }, threadLookup: { 'guild/1001': 1 },
        parentLookup: { 'guild/1000': 1, 'guild/1001': 1 }, history: { 'guild/1000': 1, 'guild/1001': 2 } },
      writes: 17, enrolled: 1, dispatched: []
    });
  });
}

test('first READY after a failed login connection', options, async t => {
  const f = setup(t);
  f.client.login = async () => {
    await f.disconnect();
    await f.ready();
  };
  await f.start();
  await f.drain();
  compare(t, 'first READY', f.measure(), snapshot({ listings: 1, writes: 7 }));
});

test('a resumed session', options, async t => {
  const f = setup(t);
  await f.start();
  f.measure();
  await f.disconnect();
  await f.resume();
  await f.drain();
  compare(t, 'resume', f.measure(), snapshot({ writes: 7 }));
});

for (const size of [0, 1, 50, 500]) {
  test(`new session with ${size} enrolled threads and nothing new`, options, async t => {
    const f = setup(t);
    const binding = f.state.getBinding(f.parent.id);
    for (let index = 0; index < size; index++) {
      const thread = f.addChannel(String(3000 + index), ChannelType.PublicThread, f.parent);
      f.state.enrollThread({ threadId: thread.id, parentChannelId: f.parent.id, guildId: f.parent.guildId,
        adoptionCutoff: '0' }, binding);
      f.state.setThreadBaseline(thread.id, null, binding);
      f.state.markThreadBoundary(thread.id, THREAD_STATES.READY, 'fixture', null, null, binding);
    }
    await f.start();
    await f.drain();
    f.measure();
    await f.disconnect();
    await f.ready();
    await f.drain();
    compare(t, 'new session', f.measure(), snapshot({ listings: 1, history: size + 1,
      children: size, writes: 7 + 4 * size, enrolled: size }));
  });
}

test('new session with only ineligible thread metadata', options, async t => {
  const f = setup(t);
  const locked = f.addChannel('3000', ChannelType.PublicThread, f.parent);
  const wrongGuild = f.addChannel('3001', ChannelType.PublicThread, f.parent);
  locked.archived = wrongGuild.archived = true;
  locked.locked = true;
  const list = f.list;
  f.list = async (...args) => {
    const response = await list(...args);
    const wrong = response.threads.find(thread => thread.id === wrongGuild.id);
    if (wrong) wrong.guild_id = 'other-guild';
    return response;
  };
  await f.start();
  f.measure();
  locked.archived = wrongGuild.archived = false;
  await f.disconnect();
  await f.ready();
  await f.drain();
  compare(t, 'ineligible metadata', f.measure(), snapshot({ listings: 1, writes: 7 }));
});

for (const size of [1, 50]) {
  for (const phase of ['startup', 'new session']) {
    test(`${phase} with ${size} listed threads under a refused parent`, options, async t => {
      const f = setup(t);
      const threads = Array.from({ length: size }, (_, index) =>
        f.addChannel(String(3000 + index), ChannelType.PublicThread, f.parent));
      for (const thread of threads) thread.archived = phase === 'new session';

      if (phase === 'new session') {
        await f.start();
        await f.drain();
        f.measure();
        await f.disconnect();
      }
      f.parent.permissionsFor = () => ({ has: () => false });
      for (const thread of threads) thread.archived = false;
      if (phase === 'startup') await f.start();
      else await f.ready();
      await f.drain();

      compare(t, `${phase}, refused parent`, f.measure(), snapshot({
        listings: 1, details: 1, history: 0, writes: phase === 'startup' ? 5 : 7
      }));
    });
  }
}

test('new session with one discoverable thread', options, async t => {
  const f = setup(t);
  await f.start();
  f.measure();
  await f.disconnect();
  f.child.archived = false;
  f.histories.get(f.child.id).push(f.message('2021'));
  await f.ready();
  await f.drain();
  compare(t, 'new thread', f.measure(), snapshot({ listings: 1, details: 1, history: 2, children: 2,
    writes: 35, enrolled: 1, dispatched: ['2021'] }));
});
