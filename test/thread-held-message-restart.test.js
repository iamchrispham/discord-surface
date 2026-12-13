'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Routes } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { enrollPublicThread } = require('../src/discord/thread-enrollment');
const { listHeldThreads, readHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');

const OPTIONS = { timeout: 8000 };

function setup(t, recoveryOptions = {}, bindingFields = {}) {
  t.mock.method(globalThis, 'fetch', async (_url, { method } = {}) => method === 'PUT'
    ? new Response(null, { status: 204 })
    : Response.json({ id: 'simulated-discord-receipt' }));
  const f = fixture(t, recoveryOptions, bindingFields);
  const secret = path.join(f.dir, 'unused.secret');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.child.ownerId = 'operator';
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '2010');
  f.client.login = async () => {};
  const logs = [];
  const calls = { listings: 0 };
  let active = [f.child];
  f.client.rest = { async get(route) {
    assert.equal(route, Routes.guildActiveThreads('guild'));
    calls.listings++;
    return { threads: active.map(thread => ({
      id: thread.id, type: thread.type, guild_id: thread.guildId, parent_id: thread.parentId, owner_id: thread.ownerId,
      thread_metadata: { archived: thread.archived, locked: thread.locked }
    })) };
  } };

  const opened = [];
  t.after(async () => {
    for (const { gateway, state } of opened.reverse()) {
      await gateway.stop();
      state.close();
    }
  });
  function reopen() {
    const state = new SurfaceState(path.join(f.dir, 'surface.sqlite'), { requireCurrentSchema: true });
    const gateway = new DiscordGateway({
      state, client: f.client, logger: line => logs.push(line),
      providers: { codex: {
        async dispatch(message) {
          f.dispatched.push(message);
          recordNativeAcknowledgment(state, {
            provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation
          });
          return { status: 'submitted' };
        },
        async observe() { return { text: 'thread answer' }; }
      } },
      recoveryOptions: { ordinaryNativePreflight: async () => true, ...recoveryOptions }
    });
    opened.push({ gateway, state });
    return { state, gateway, start: () => gateway.start(secret) };
  }
  return { ...f, logs, calls, reopen, setActive: threads => { active = threads; } };
}

async function drain({ gateway }) {
  await Promise.all([...gateway.inFlight]);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

function setMessages(f, ...ids) {
  const messages = ids.map(id => f.message(id));
  f.histories.set(f.child.id, messages);
  return messages;
}

function heldValue(fields = {}) {
  return JSON.stringify({ parentChannelId: '1000', generation: 1, earliest: '2021', latest: '2021', ...fields });
}

function putHeld(state, threadId, value = heldValue()) {
  state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(`held-thread:${threadId}`, value);
}

function hasHeld(state, threadId) {
  return Boolean(state.db.prepare('SELECT key FROM meta WHERE key=?').get(`held-thread:${threadId}`));
}

const malformedRecords = [
  ['invalid JSON', 'sensitive invalid JSON'],
  ['missing field', heldValue({ generation: undefined })],
  ['non-decimal earliest', heldValue({ earliest: 'sensitive non-decimal id' })],
  ['empty thread ID', heldValue()]
];

for (const [kind, value] of malformedRecords) {
  for (const action of ['unbind', 'rebind', 'thread delete']) {
    test(`${action} succeeds with ${kind} in held records`, OPTIONS, async t => {
      const warnings = t.mock.method(console, 'warn', () => {});
      const f = setup(t);
      const first = f.reopen();
      await first.start();
      const parent = first.state.getBinding(f.parent.id);
      if (action === 'thread delete') {
        first.state.enrollThread({ threadId: f.child.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '2021' });
      }
      const keyId = kind === 'empty thread ID' ? '' : f.child.id;
      putHeld(first.state, keyId, value);

      if (action === 'unbind') {
        first.state.unbind(f.parent.id);
        assert.equal(first.state.getBinding(f.parent.id).active, false);
      } else if (action === 'rebind') {
        first.state.rebind({ ...parent, nativeId: SUCCESSOR }, { intakeCutoff: '2023' });
        assert.equal(first.state.getBinding(f.parent.id).nativeId, SUCCESSOR);
      } else {
        first.gateway.boundThreadDelete(f.child);
        assert.equal(first.state.getThreadEnrollment(f.child.id).active, false);
        f.setActive([]);
      }
      if (action === 'unbind' || (action === 'thread delete' && keyId)) {
        assert.equal(hasHeld(first.state, keyId), false);
      }

      await first.gateway.stop();
      const next = f.reopen();
      await next.start();
      assert.equal(hasHeld(next.state, keyId), false);
      assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [[`Discarded unreadable held message record held-thread:${keyId}`]]);
    });
  }
}

test('an unreadable held record does not block another thread from recovering after restart', OPTIONS, async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const f = setup(t);
  const [message] = setMessages(f, '2021');
  const first = f.reopen();
  await first.start();
  putHeld(first.state, '1999', 'sensitive invalid JSON');
  const restore = failChildLookup(f);
  first.gateway.boundMessage(message);
  await drain(first);
  restore();
  assert.equal(readHeldThread(first.state, f.child.id)?.earliest, message.id);
  await first.gateway.stop();

  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.equal(hasHeld(next.state, '1999'), false);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [['Discarded unreadable held message record held-thread:1999']]);
});

for (const blocked of [null, '', '3000']) {
  test(`startup prunes held rows independently${blocked === null ? '' : ` when deletion of key held-thread:${blocked} fails`}`, OPTIONS, async t => {
    const warnings = t.mock.method(console, 'warn', () => {});
    const f = setup(t);
    f.setActive([]);
    const next = f.reopen();
    putHeld(next.state, '');
    putHeld(next.state, '3000', heldValue({ parentChannelId: '9999' }));
    putHeld(next.state, '3001', heldValue({ parentChannelId: '9999' }));
    putHeld(next.state, '3002');
    if (blocked !== null) {
      next.state.db.exec(`CREATE TEMP TRIGGER refuse_prune BEFORE DELETE ON meta
        WHEN OLD.key = 'held-thread:${blocked}' BEGIN SELECT RAISE(FAIL, 'simulated held prune failure'); END`);
    }
    await next.start();
    assert.equal(hasHeld(next.state, ''), blocked === '');
    assert.equal(hasHeld(next.state, '3000'), blocked === '3000');
    assert.equal(hasHeld(next.state, '3001'), false);
    assert.equal(readHeldThread(next.state, '3002')?.earliest, '2021');
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [[blocked === ''
      ? 'Could not discard unreadable held message record held-thread:'
      : 'Discarded unreadable held message record held-thread:']]);
    if (blocked === '3000') assert.ok(f.logs.some(line => line.includes('held thread cleanup for 3000 failed')));
  });
}

function failChildLookup(f) {
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id === f.child.id) throw new Error('simulated enrollment lookup failure');
    return fetch(id);
  };
  return () => { f.client.channels.fetch = fetch; };
}

async function leaveHeld(f, ...messages) {
  const first = f.reopen();
  await first.start();
  const restore = failChildLookup(f);
  for (const message of messages) first.gateway.boundMessage(message);
  await drain(first);
  restore();
  return first;
}

for (const interruption of ['during enrollment', 'after enrollment failure']) {
  test(`an older thread message survives a restart ${interruption}`, OPTIONS, async t => {
    const f = setup(t);
    const first = f.reopen();
    await first.start();
    const message = f.message('2021');
    f.histories.set(f.child.id, [message]);
    const fetchChannel = f.client.channels.fetch;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    if (interruption === 'during enrollment') {
      f.client.channels.fetch = id => {
        if (id !== f.child.id) return fetchChannel(id);
        entered.resolve();
        return release.promise;
      };
    } else {
      f.client.channels.fetch = async id => {
        if (id !== f.child.id) return fetchChannel(id);
        throw new Error('simulated enrollment lookup failure');
      };
    }
    first.gateway.boundMessage(message);
    if (interruption === 'during enrollment') await entered.promise;
    else {
      await drain(first);
      assert.equal(first.gateway.autoEnrollmentRetries.get(f.child.id)?.waiting[0]?.id, message.id);
    }
    assert.equal(first.state.getThreadEnrollment(f.child.id), null);
    assert.equal(first.state.getMessage(message.id), null);
    await first.gateway.stop();
    release.resolve(f.child);
    f.client.channels.fetch = fetchChannel;

    const next = f.reopen();
    await next.start();
    await drain(next);
    assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
    next.gateway.boundMessage(message);
    await drain(next);
    assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
  });
}

test('a startup without a held record lists active threads without reading older thread history', OPTIONS, async t => {
  const f = setup(t);
  setMessages(f, '2021');
  const read = t.mock.method(f.child.messages, 'fetch');
  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.deepEqual({ lists: f.calls.listings, childLookups: f.fetched.filter(id => id === f.child.id).length,
    reads: read.mock.callCount(), enrollment: next.state.getThreadEnrollment(f.child.id), dispatched: f.dispatched },
  { lists: 1, childLookups: 0, reads: 0, enrollment: null, dispatched: [] });
});

test('stop during the recovered thread history read leaves the enrollment cursor for the next start', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '2021');
  const first = await leaveHeld(f, message);
  await first.gateway.stop();

  const historyFetch = f.child.messages.fetch;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  f.child.messages.fetch = options => {
    entered.resolve(options.after);
    return release.promise.then(() => historyFetch(options));
  };
  const second = f.reopen();
  const start = second.start();
  const stoppedStart = assert.rejects(start, /stopped during recovery/);
  assert.equal(await Promise.race([entered.promise, start.then(() => assert.fail('start missed the held history'))]), '2020');
  assert.equal(readHeldThread(second.state, f.child.id), null);
  assert.equal(second.state.getThreadEnrollment(f.child.id)?.recoveredThroughId, '2020');
  await second.gateway.stop();
  await stoppedStart;
  release.resolve();
  f.child.messages.fetch = historyFetch;

  const third = f.reopen();
  await third.start();
  await drain(third);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
});

for (const stopAt of ['record', 'enrollment']) {
  test(`a stop at the ${stopAt} commit keeps custody across restart`, OPTIONS, async t => {
    const f = setup(t);
    const [message] = setMessages(f, '2021');
    const first = f.reopen();
    await first.start();
    let stopped;
    const reached = Promise.withResolvers();
    const unobserve = first.state.observeCommits(() => {
      const record = readHeldThread(first.state, f.child.id);
      const enrollment = first.state.getThreadEnrollment(f.child.id);
      if (stopAt === 'record' ? record : enrollment) {
        unobserve();
        reached.resolve({ record, enrollment });
        stopped = first.gateway.stop();
      }
    });
    const readsBefore = f.fetched.length;
    first.gateway.boundMessage(message);
    if (stopAt === 'record') {
      assert.equal(first.gateway.stopping, true);
      assert.equal(first.gateway.autoEnrollments.has(f.child.id), false, 'the record commit observer stopped the Gateway');
    }
    const { record, enrollment } = await Promise.race([
      reached.promise, drain(first).then(() => assert.fail(`did not reach the ${stopAt} commit`))
    ]);
    await stopped;
    assert.equal(first.state.getMessage(message.id), null);
    if (stopAt === 'record') {
      assert.equal(record?.earliest, message.id);
      assert.equal(enrollment, null);
      assert.equal(f.fetched.length, readsBefore);
    } else {
      assert.equal(record, null);
      assert.equal(enrollment?.recoveredThroughId, '2020');
    }
    const next = f.reopen();
    await next.start();
    await drain(next);
    assert.deepEqual(f.dispatched.map(item => item.id), ['2021']);
  });
}

test('a later live event recovers the earliest saved message after two starts miss the thread', OPTIONS, async t => {
  const f = setup(t);
  const [earlier, held, later] = setMessages(f, '2021', '2025', '2030');
  const first = await leaveHeld(f, held, earlier);
  assert.equal(readHeldThread(first.state, f.child.id)?.earliest, earlier.id);
  await first.gateway.stop();
  f.child.archived = true;
  f.setActive([]);
  const second = f.reopen();
  await second.start();
  assert.equal(second.state.getThreadEnrollment(f.child.id), null);
  await second.gateway.stop();
  const third = f.reopen();
  await third.start();
  assert.equal(readHeldThread(third.state, f.child.id)?.earliest, earlier.id);
  f.child.archived = false;
  third.gateway.boundMessage(later);
  await drain(third);
  assert.deepEqual(f.dispatched.map(item => item.id).sort(), ['2021', '2025', '2030']);
  assert.equal(readHeldThread(third.state, f.child.id), null);
});

test('an earlier message held during lookup moves the committed cursor back', OPTIONS, async t => {
  const f = setup(t);
  const [earlier, later] = setMessages(f, '2021', '2025');
  const first = f.reopen();
  await first.start();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id === f.child.id) {
      f.client.channels.fetch = fetch;
      entered.resolve();
      await release.promise;
    }
    return fetch(id);
  };
  first.gateway.boundMessage(later);
  await entered.promise;
  first.gateway.boundMessage(earlier);
  release.resolve();
  await drain(first);
  assert.equal(first.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, '2020');
  assert.deepEqual(f.dispatched.map(item => item.id).sort(), ['2021', '2025']);
});

test('a rolled-back enrollment commit keeps the held record', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '2021');
  const first = f.reopen();
  await first.start();
  first.state.db.exec(`CREATE TEMP TRIGGER refuse_enrollment BEFORE DELETE ON meta
    WHEN OLD.key GLOB 'held-thread:*' BEGIN SELECT RAISE(FAIL, 'simulated custody transfer failure'); END`);
  first.gateway.boundMessage(message);
  await drain(first);
  assert.equal(first.state.getThreadEnrollment(f.child.id), null);
  assert.equal(readHeldThread(first.state, f.child.id)?.earliest, message.id);
  assert.ok(f.logs.some(line => line.includes('simulated custody transfer failure')));
  await first.gateway.stop();
  const next = f.reopen();
  await next.start();
  await drain(next);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
});

for (const transition of ['rebind', 'handoff', 'mixed rebind']) {
  test(`restart applies the current fence after ${transition}`, OPTIONS, async t => {
    const f = setup(t, {}, transition === 'handoff' ? { conductorId: 'conductor', repoKey: 'repo' } : {});
    const [before, after] = setMessages(f, '2021', '2025');
    const mixed = transition === 'mixed rebind';
    const first = mixed ? await leaveHeld(f, before, after) : await leaveHeld(f, before);
    await first.gateway.stop();
    const parent = first.state.getBinding(f.parent.id);
    if (transition === 'handoff') {
      first.state.handoffConductor({ ...parent, fromNativeId: parent.nativeId, fromGeneration: parent.generation,
        nativeId: SUCCESSOR, handoffId: 'held-restart-handoff', intakeCutoff: '2023' });
    } else {
      first.state.rebind({ ...parent, nativeId: SUCCESSOR }, { intakeCutoff: '2023' });
    }
    const next = f.reopen();
    await next.start();
    await drain(next);
    assert.equal(next.state.getMessage(before.id), null);
    assert.ok(f.logs.some(line => line.includes(`discarded message ${before.id} because the parent binding changed`)));
    assert.deepEqual(f.dispatched.map(item => item.id), mixed ? [after.id] : []);
    assert.equal(readHeldThread(next.state, f.child.id), null);
  });
}

for (const restart of [false, true]) {
  test(`an unfenced rebind ${restart ? 'drops the restart record' : 'can still deliver the message held in memory'}`, OPTIONS, async t => {
    const f = setup(t);
    const [held, later] = setMessages(f, '2021', '2030');
    const first = await leaveHeld(f, held);
    const parent = first.state.getBinding(f.parent.id);
    first.state.rebind({ ...parent, nativeId: SUCCESSOR });

    let live = first;
    if (restart) {
      await first.gateway.stop();
      live = f.reopen();
      await live.start();
      await drain(live);
      assert.equal(readHeldThread(live.state, f.child.id), null);
      assert.deepEqual(f.dispatched, []);
    }
    live.gateway.boundMessage(later);
    await drain(live);
    const expected = restart ? [later.id] : [held.id, later.id];
    assert.deepEqual(f.dispatched.map(item => [item.id, item.nativeId]), expected.map(id => [id, SUCCESSOR]));
  });
}

for (const ending of ['delete event', 'disqualification', 'unbind', 'explicit enrollment']) {
  test(`a held record ends at ${ending}`, OPTIONS, async t => {
    const f = setup(t);
    const [message] = setMessages(f, '2021');
    const first = await leaveHeld(f, message);
    assert.equal(readHeldThread(first.state, f.child.id)?.earliest, message.id);
    if (ending === 'delete event') first.gateway.boundThreadDelete(f.child);
    if (ending === 'disqualification') f.child.ownerId = 'someone-else';
    if (ending === 'unbind') first.state.unbind(f.parent.id);
    if (ending === 'explicit enrollment') {
      const enrolled = await enrollPublicThread(first.state, f.client, f.parent.id, f.child.id);
      assert.equal(enrolled.adoptedThroughId, message.id);
    }
    if (ending !== 'disqualification') assert.equal(readHeldThread(first.state, f.child.id), null);
    if (ending === 'delete event') f.setActive([]);
    await first.gateway.stop();
    const next = f.reopen();
    await next.start();
    await drain(next);
    assert.equal(readHeldThread(next.state, f.child.id), null);
    assert.deepEqual(f.dispatched, []);
  });
}

test('a held-record write failure still leaves the live message in memory and logs the failure', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '2021');
  const first = f.reopen();
  await first.start();
  first.state.db.exec(`CREATE TEMP TRIGGER refuse_held BEFORE INSERT ON meta
    WHEN NEW.key GLOB 'held-thread:*' BEGIN SELECT RAISE(FAIL, 'simulated held write failure'); END`);
  const restore = failChildLookup(f);
  first.gateway.boundMessage(message);
  await drain(first);
  assert.equal(first.gateway.autoEnrollmentRetries.get(f.child.id)?.waiting[0]?.id, message.id);
  assert.equal(readHeldThread(first.state, f.child.id), null);
  assert.ok(f.logs.some(line => line.includes('could not save held message 2021: simulated held write failure')));
  restore();
  const later = f.message('2030');
  f.histories.set(f.child.id, [message, later]);
  first.gateway.boundMessage(later);
  await drain(first);
  assert.deepEqual(f.dispatched.map(item => item.id).sort(), [message.id, later.id], f.logs.join('\n'));
});

test('a scan that runs out of time before reaching the thread leaves the record for the next start', OPTIONS, async t => {
  const f = setup(t, { timeoutMs: 200 });
  const [message] = setMessages(f, '2021');
  const first = await leaveHeld(f, message);
  await first.gateway.stop();
  const list = f.client.rest.get;
  const now = Date.now;
  let skew = 0;
  t.mock.method(Date, 'now', () => now() + skew);
  f.client.rest.get = async (...args) => {
    skew = 1000;
    return list(...args);
  };
  const second = f.reopen();
  await second.start();
  assert.equal(second.state.getThreadEnrollment(f.child.id), null);
  assert.equal(readHeldThread(second.state, f.child.id)?.earliest, message.id);
  await second.gateway.stop();
  f.client.rest.get = list;
  const third = f.reopen();
  await third.start();
  await drain(third);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
});

function fillHeldRecords(state, { count = 100, first = 3000 } = {}) {
  const ids = Array.from({ length: count }, (_, index) => String(first + index));
  ids.forEach((id, index) => {
    const earliest = String(4000 + index);
    putHeld(state, id, heldValue({ earliest, latest: earliest }));
  });
  return ids;
}

test('at capacity the new held thread recovers once after restart and evicts the oldest latest ID', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '6000');
  const first = f.reopen();
  await first.start();
  const previous = ['3000', '3001', ...fillHeldRecords(first.state, { count: 98, first: 3002 })];
  putHeld(first.state, '3000', heldValue({ earliest: '800', latest: '5000' }));
  putHeld(first.state, '3001', heldValue({ earliest: '900', latest: '999' }));
  const restore = failChildLookup(f);
  first.gateway.boundMessage(message);
  await drain(first);
  restore();
  await first.gateway.stop();

  const next = f.reopen();
  assert.equal(listHeldThreads(next.state).length, 100);
  await next.start();
  await drain(next);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
  next.gateway.boundMessage(message);
  await drain(next);
  assert.deepEqual(f.dispatched.map(item => item.id), [message.id]);
  assert.deepEqual(listHeldThreads(next.state).map(record => record.threadId).sort(), previous.filter(id => id !== '3001'));
  assert.deepEqual(f.logs.filter(line => line.includes('evicted held thread')),
    ['thread enrollment for 2000: evicted held thread 3001 at the 100-record limit (earliest message 900)']);
});

test('updating a held thread at capacity preserves every record', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '5200');
  const first = f.reopen();
  await first.start();
  const previous = fillHeldRecords(first.state, { count: 99 });
  putHeld(first.state, f.child.id, heldValue({ earliest: '4900', latest: '5100' }));
  const restore = failChildLookup(f);
  first.gateway.boundMessage(message);
  await drain(first);
  restore();
  assert.deepEqual(listHeldThreads(first.state).map(record => record.threadId).sort(), [f.child.id, ...previous]);
  assert.equal(readHeldThread(first.state, f.child.id)?.latest, message.id);
  assert.ok(f.logs.every(line => !line.includes('evicted held thread')));
});

test('a failed new hold rolls back the eviction and logs the write failure', OPTIONS, async t => {
  const f = setup(t);
  const [message] = setMessages(f, '6000');
  const first = f.reopen();
  await first.start();
  const previous = fillHeldRecords(first.state);
  first.state.db.exec(`CREATE TEMP TRIGGER refuse_new_held BEFORE INSERT ON meta
    WHEN NEW.key = 'held-thread:2000' BEGIN SELECT RAISE(FAIL, 'simulated new held write failure'); END`);
  const restore = failChildLookup(f);
  first.gateway.boundMessage(message);
  await drain(first);
  restore();
  assert.deepEqual(listHeldThreads(first.state).map(record => record.threadId).sort(), previous);
  assert.equal(first.gateway.autoEnrollmentRetries.get(f.child.id)?.waiting[0]?.id, message.id);
  assert.ok(f.logs.every(line => !line.includes('evicted held thread')));
  assert.ok(f.logs.some(line => line.includes('could not save held message 6000: simulated new held write failure')));
});

test('150 distinct held threads retain the newest 100 restart records', OPTIONS, async t => {
  const f = setup(t);
  const first = f.reopen();
  await first.start();
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id !== f.parent.id) throw new Error('simulated enrollment lookup failure');
    return fetch(id);
  };
  const outstanding = Array.from({ length: 150 }, (_, index) => {
    const thread = Object.assign(f.makeChannel(String(3000 + index), f.child.type), { ownerId: 'operator' });
    return f.message(String(4000 + index), thread);
  });
  for (const message of outstanding) first.gateway.boundMessage(message);
  await drain(first);
  assert.deepEqual(listHeldThreads(first.state).map(record => record.threadId).sort(),
    outstanding.slice(50).map(message => message.channelId));
});
