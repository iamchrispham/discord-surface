'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');
const { createBindingCommands } = require('../src/cli/binding-commands');
const { createConductorHandoff } = require('../src/cli/conductor-handoff');
const { createBindingWakeController, openState } = require('../src/cli');
const { staticConductorMarker } = require('../src/topic');

const OPTIONS = { timeout: 8000 };
const EPOCH = Date.parse('2026-01-01T00:00:00Z');
const idAt = offset => discordIdAt(EPOCH + offset);

function setup(t, bindingFields) {
  t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
  const f = fixture(t, {}, bindingFields);
  const child = Object.assign(f.makeChannel(idAt(10), ChannelType.PublicThread), { ownerId: 'operator' });
  f.channels.set(child.id, child);
  f.histories.set(child.id, []);
  f.state.ensureAutoEnrollmentMarker(f.parent.id, idAt(1));
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.gateway.ready = true;
  const message = offset => f.message(idAt(offset), child);
  const rebind = (nativeId = SUCCESSOR, options = {}, skew = 0) => {
    t.mock.timers.setTime(EPOCH + 30 + skew);
    f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex', nativeId, workspace: f.dir }, options);
  };
  return { ...f, child, logs, message, rebind };
}

async function settle(gateway) {
  await Promise.all([...gateway.inFlight]);
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

function pauseEnrollment(f, failure) {
  const fetch = f.client.channels.fetch;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.client.channels.fetch = async id => {
    if (id === f.child.id) {
      f.client.channels.fetch = fetch;
      entered.resolve();
      await finish.promise;
      if (failure) throw failure;
    }
    return fetch(id);
  };
  return { entered: entered.promise, finish: finish.resolve };
}

function failEnrollment(f) {
  return pauseEnrollment(f, new Error('first enrollment fetch failed'));
}

function assertTakenIn(f, ids, all, nativeId = SUCCESSOR) {
  const takenIn = all.map(id => f.state.getMessage(id)).filter(Boolean);
  assert.deepEqual(takenIn.map(row => row.id), ids, 'messages taken into SQLite custody');
  const { generation } = f.state.getBinding(f.parent.id);
  assert.deepEqual(takenIn.map(row => [row.nativeId, row.generation]), ids.map(() => [nativeId, generation]));
  assert.deepEqual(f.dispatched.map(row => row.id).sort(), [...ids].sort(), 'messages dispatched once');
}

for (const missing of ['delete event', 'unknown channel response', 'delete during fetch']) {
  test(`${missing} releases the held copy of an unenrolled thread`, OPTIONS, async t => {
    const f = setup(t);
    const message = f.message(11);
    const first = pauseEnrollment(f, missing === 'unknown channel response'
      ? Object.assign(new Error('Unknown Channel'), { code: 10003 })
      : new Error('initial fetch failed'));
    t.after(first.finish);
    f.gateway.boundMessage(message);
    await first.entered;
    if (missing === 'delete during fetch') f.listeners.get('threadDelete')(f.child);
    first.finish();
    await settle(f.gateway);
    if (missing === 'delete event') {
      assert.equal(f.gateway.autoEnrollmentRetries.has(f.child.id), true);
      f.listeners.get('threadDelete')(f.child);
    }
    assert.equal(f.gateway.autoEnrollmentRetries.has(f.child.id), false, 'deleted thread does not keep retry custody');
    assert.equal(f.gateway.autoEnrollments.has(f.child.id), false, 'deleted thread does not keep an active attempt');
    assert.ok(f.logs.some(line => line.includes(message.id) && line.includes('deleted')));
    f.rebind(SUCCESSOR, { intakeCutoff: idAt(10) });
    const fetches = f.fetched.filter(id => id === f.child.id).length;
    await f.gateway.recoverTransport('test recovery');
    assert.equal(f.fetched.filter(id => id === f.child.id).length, fetches);
  });
}

test('held enrollment threads share a bound across active and failed attempts', OPTIONS, async t => {
  const f = setup(t);
  const fetch = f.client.channels.fetch;
  t.mock.method(f.client.channels, 'fetch', async id => {
    if (id !== f.parent.id) throw new Error('retryable thread fetch');
    return fetch(id);
  });
  const messages = Array.from({ length: 101 }, (_, index) => {
    const thread = Object.assign(f.makeChannel(idAt(10 + index), ChannelType.PublicThread), { ownerId: 'operator' });
    return { ...f.message(200 + index), channel: thread, channelId: thread.id };
  });
  f.gateway.boundMessage(messages[0]);
  await settle(f.gateway);
  const oldestThreadId = messages[0].channelId;
  const waiting = f.gateway.autoEnrollmentRetries.get(oldestThreadId).waiting;
  assert.equal(waiting[0].id, messages[0].id);
  for (const message of messages.slice(1)) f.gateway.boundMessage(message);
  assert.equal(f.gateway.autoEnrollments.size + f.gateway.autoEnrollmentRetries.size, 100);
  assert.deepEqual(waiting.map(item => item.id), [messages[0].id]);
  assert.equal(f.gateway.autoEnrollmentRetries.has(oldestThreadId), true);
  assert.ok(f.logs.some(line => line.includes(messages.at(-1).id) && line.includes('is not held')));
  assert.equal(f.logs.filter(line => line.includes(`evicted held thread ${oldestThreadId} `)).length, 1);
  await settle(f.gateway);
  assert.equal(f.gateway.autoEnrollmentRetries.has(messages.at(-1).channelId), false);
  f.listeners.get('threadDelete')(messages[0].channel);
  f.gateway.boundMessage(messages.at(-1));
  await settle(f.gateway);
  assert.equal(f.gateway.autoEnrollmentRetries.has(messages.at(-1).channelId), true);
});

test('a rebind excludes two held pre-fence messages from history', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [old, older, current] = [11, 12, 31].map(f.message);
  f.histories.set(f.child.id, [old, older, current]);
  f.gateway.boundMessage(old);
  await first.entered;
  f.gateway.boundMessage(older);
  first.finish();
  await settle(f.gateway);
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [old.id, older.id, current.id]);
});

test('a post-fence message in history and a joined message absent from history are both taken in', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [old, afterFenceBeforeRebind, joined, trigger] = [11, 25, 31, 32].map(f.message);
  f.histories.set(f.child.id, [old, afterFenceBeforeRebind, trigger]);
  f.gateway.boundMessage(old);
  await first.entered;
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  f.gateway.boundMessage(joined);
  first.finish();
  await settle(f.gateway);
  f.gateway.boundMessage(trigger);
  await settle(f.gateway);
  assertTakenIn(f, [afterFenceBeforeRebind.id, joined.id, trigger.id], [old.id, afterFenceBeforeRebind.id, joined.id, trigger.id]);
});

test('unbind and rebind exclude held messages and messages written while unbound', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, gap, current] = [11, 25, 31].map(f.message);
  f.histories.set(f.child.id, [held, gap, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  t.mock.timers.setTime(EPOCH + 20);
  f.state.unbind(f.parent.id);
  f.gateway.boundMessage(gap);
  first.finish();
  await settle(f.gateway);
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(30) });
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, gap.id, current.id]);
});

test('a rebind to the same session drops old held messages and logs each message ID', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, second, current] = [11, 12, 31].map(f.message);
  f.histories.set(f.child.id, [held, second, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  f.gateway.boundMessage(second);
  f.rebind(NATIVE, { intakeCutoff: idAt(20) });
  first.finish();
  await settle(f.gateway);
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, second.id, current.id], NATIVE);
  assert.deepEqual(f.logs.filter(line => line.includes('binding changed') && line.includes('message')).map(line =>
    [held.id, second.id].find(id => line.includes(id))), [held.id, second.id]);
});

test('a restarted Gateway reads a discoverable thread after the fence without another event', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, atFence, afterFence, current] = [11, 20, 24, 31].map(f.message);
  f.histories.set(f.child.id, [held, atFence, afterFence, current]);
  f.gateway.boundMessage(held);
  await first.entered;
  first.finish();
  await settle(f.gateway);
  await f.gateway.stop();
  f.rebind(SUCCESSOR, { intakeCutoff: atFence.id });
  const secret = f.state.requireConfig().secretFile;
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.client.rest = { async get() {
    return { threads: [{ id: f.child.id, type: f.child.type, parent_id: f.parent.id, owner_id: 'operator',
      thread_metadata: { archived: false, locked: false } }] };
  } };
  const restarted = new DiscordGateway({ state: f.state, client: f.client, providers: f.gateway.providers,
    recoveryOptions: { ordinaryNativePreflight: async () => true } });
  try {
    await restarted.start(secret);
    await restarted.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    await settle(restarted);
    assertTakenIn(f, [afterFence.id, current.id], [held.id, atFence.id, afterFence.id, current.id]);
    assert.equal(f.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, atFence.id);
  } finally {
    await restarted.stop();
  }
});

test('a rebind before the enrollment microtask runs cannot borrow the superseded cutoff', OPTIONS, async t => {
  const f = setup(t);
  const [old, current] = [11, 31].map(f.message);
  f.histories.set(f.child.id, [old, current]);
  f.gateway.boundMessage(old);
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  await settle(f.gateway);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'superseded attempt must not commit under the successor');
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [old.id, current.id]);
});

test('a delayed message at the observed cutoff cannot enroll even if the cutoff exceeds the transition time', OPTIONS, async t => {
  const f = setup(t);
  const [atFence, current] = [35, 36].map(f.message);
  f.histories.set(f.child.id, [atFence, current]);
  f.rebind(SUCCESSOR, { intakeCutoff: atFence.id });
  f.gateway.boundMessage(atFence);
  await settle(f.gateway);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null, 'the trigger must be newer than the observed cutoff');
  f.gateway.boundMessage(current);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [atFence.id, current.id]);
});

test('stopping a Gateway abandons its failed enrollment retry list', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const current = f.message(11);
  f.gateway.boundMessage(current);
  await first.entered;
  first.finish();
  await settle(f.gateway);
  assert.equal(f.gateway.autoEnrollmentRetries.size, 1, 'the failed attempt held a retry before stop');
  await f.gateway.stop();
  assert.equal(f.gateway.autoEnrollmentRetries.size, 0, 'stopping retires the in-memory queue');
  assert.ok(f.logs.some(line => line.includes(f.child.id) && line.includes(current.id) &&
    line.includes('remains in Discord history')), 'current message is named with its remaining custody');
});

test('a message arriving when the failed attempt releases the queue starts another enrollment', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const [held, delayed, current] = [11, 25, 31].map(f.message);
  f.histories.set(f.child.id, [current]);
  f.gateway.boundMessage(held);
  await first.entered;
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(30) });
  f.gateway.boundMessage(delayed);
  f.gateway.logger = line => {
    if (line.endsWith('first enrollment fetch failed')) queueMicrotask(() => f.gateway.boundMessage(current));
  };
  first.finish();
  await settle(f.gateway);
  await settle(f.gateway);
  assertTakenIn(f, [current.id], [held.id, delayed.id, current.id]);
});

for (const skew of [-2000, 2000]) {
  test(`observed rebind fence governs held messages with host clock skew ${skew}`, OPTIONS, async t => {
    const f = setup(t);
    const first = failEnrollment(f);
    const [old, afterFence, current] = [11, 25, 31].map(f.message);
    f.histories.set(f.child.id, [old, current]);
    f.gateway.boundMessage(old);
    await first.entered;
    f.gateway.boundMessage(afterFence);
    first.finish();
    await settle(f.gateway);
    f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) }, skew);
    f.gateway.boundMessage(current);
    await settle(f.gateway);
    assertTakenIn(f, [afterFence.id, current.id], [old.id, afterFence.id, current.id]);
  });
}

test('a stale attempt offers its successor message without a further Gateway event', OPTIONS, async t => {
  const f = setup(t);
  const first = pauseEnrollment(f);
  const [old, afterFence, current] = [11, 25, 31].map(f.message);
  f.histories.set(f.child.id, [old]);
  f.gateway.boundMessage(old);
  await first.entered;
  f.gateway.boundMessage(afterFence);
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  f.gateway.boundMessage(current);
  f.histories.set(f.child.id, [old, afterFence, current]);
  first.finish();
  await settle(f.gateway);
  await settle(f.gateway);
  assertTakenIn(f, [afterFence.id, current.id], [old.id, afterFence.id, current.id]);
  assert.ok(f.logs.some(line => line.includes('Thread parent binding changed during enrollment')));
});

test('stop names each retired retry and in-flight message after same-session rebind', OPTIONS, async t => {
  const f = setup(t);
  const first = failEnrollment(f);
  const other = Object.assign(f.makeChannel(idAt(12), ChannelType.PublicThread), { ownerId: 'operator' });
  f.channels.set(other.id, other);
  const oldRetry = f.message(11);
  const [oldInFlight, oldSecond] = [16, 17].map(offset => ({ ...f.message(offset), channel: other, channelId: other.id }));
  f.gateway.boundMessage(oldRetry);
  await first.entered;
  first.finish();
  await settle(f.gateway);

  const second = failEnrollment({ ...f, child: other });
  f.gateway.boundMessage(oldInFlight);
  await second.entered;
  f.gateway.boundMessage(oldSecond);
  f.rebind(NATIVE, { intakeCutoff: idAt(20) });
  const stopping = f.gateway.stop();
  second.finish();
  await stopping;
  const logged = f.logs.filter(line => line.includes('binding changed'));
  const names = [oldRetry, oldInFlight, oldSecond].filter(message =>
    logged.some(line => line.includes(message.channelId) && line.includes(message.id)));
  assert.deepEqual(names.map(message => message.id), [oldRetry.id, oldInFlight.id, oldSecond.id], 'retired message IDs named at stop');
});

test('a legacy transition without a cutoff drops nothing from discoverable history', OPTIONS, async t => {
  const f = setup(t);
  const [old, newer] = [11, 31].map(f.message);
  f.rebind();
  f.histories.set(f.child.id, [old, newer]);
  f.gateway.boundMessage(newer);
  await settle(f.gateway);
  assertTakenIn(f, [old.id, newer.id], [old.id, newer.id]);
});

test('a post-fence held message reaches a route replaced after its enrollment transaction', OPTIONS, async t => {
  const f = setup(t);
  const held = f.message(31);
  const enroll = f.state.enrollThread.bind(f.state);
  t.mock.method(f.state, 'enrollThread', (...args) => {
    const result = enroll(...args);
    f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
    return result;
  });
  f.gateway.boundMessage(held);
  await settle(f.gateway);
  assert.equal(f.state.getBinding(f.parent.id).nativeId, SUCCESSOR);
  assert.equal(f.state.getMessage(held.id)?.nativeId, SUCCESSOR);
  assert.equal(f.state.getMessage(held.id)?.generation, 2);
  assert.ok(f.logs.every(line => !line.includes(`discarded message ${held.id}`)));
});

test('an in-flight thread event without a parent is recovered from qualified history', OPTIONS, async t => {
  const f = setup(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const fetch = f.client.channels.fetch;
  t.mock.method(f.client.channels, 'fetch', async id => {
    if (id === f.child.id) {
      entered.resolve();
      await finish.promise;
    }
    return fetch(id);
  });
  const partial = f.message(12);
  f.gateway.boundThreadCreate(f.child, true);
  await entered.promise;
  f.gateway.boundMessage({ ...partial, channel: { ...partial.channel, parentId: null } });
  assert.equal(f.gateway.autoEnrollments.get(f.child.id).waiting.length, 0);
  f.histories.set(f.child.id, [partial]);
  finish.resolve();
  await settle(f.gateway);
  assert.equal(f.state.getMessage(partial.id)?.nativeId, NATIVE, 'the message reached custody from history');
});

test('a stale attempt gets one retry even if the successor fetch also fails', OPTIONS, async t => {
  const f = setup(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const fetch = f.client.channels.fetch;
  let attempts = 0;
  t.mock.method(f.client.channels, 'fetch', async id => {
    if (id !== f.child.id) return fetch(id);
    attempts += 1;
    if (attempts === 1) {
      entered.resolve();
      await finish.promise;
    }
    if (attempts <= 2) throw new Error('enrollment fetch failed');
    return fetch(id);
  });
  const current = f.message(31);
  f.gateway.boundMessage(f.message(11));
  await entered.promise;
  f.rebind(SUCCESSOR, { intakeCutoff: idAt(20) });
  f.gateway.boundMessage(current);
  finish.resolve();
  await settle(f.gateway);
  await settle(f.gateway);
  assert.equal(attempts, 2);
  assert.deepEqual(f.gateway.autoEnrollmentRetries.get(f.child.id)?.waiting.map(item => item.id), [current.id]);
});

for (const scenario of ['rebind', 'conductor handoff', 'two threads', 'successor failure']) {
  test(`a binding wake revisits a failed pre-commit enrollment (${scenario})`, OPTIONS, async t => {
    const f = setup(t, { conductorId: 'conductor', repoKey: 'repo', categoryId: 'category' });
    f.gateway.transportReady = true;
    Object.assign(f.parent, {
      parentId: 'category',
      topic: staticConductorMarker({ provider: 'codex', conductorId: 'conductor', repoKey: 'repo' })
    });
    const threads = [f.child];
    if (scenario === 'two threads') {
      const child = Object.assign(f.makeChannel(idAt(12), ChannelType.PublicThread), { ownerId: 'operator' });
      f.channels.set(child.id, child);
      f.histories.set(child.id, []);
      threads.push(child);
    }
    const entered = Promise.withResolvers();
    const fail = Promise.withResolvers();
    const attempts = new Map();
    const fetch = f.client.channels.fetch;
    t.mock.method(f.client.channels, 'fetch', async id => {
      if (!threads.some(thread => thread.id === id)) return fetch(id);
      const attempt = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, attempt);
      if (attempt === 1) {
        if (attempts.size === threads.length) entered.resolve();
        await fail.promise;
        throw new Error('old fetch failed');
      }
      if (scenario === 'successor failure') throw new Error('successor fetch failed');
      return fetch(id);
    });
    const old = threads.map((thread, index) => ({ ...f.message(14 + index), channel: thread, channelId: thread.id }));
    const current = threads.map((thread, index) => ({ ...f.message(25 + index), channel: thread, channelId: thread.id }));
    for (const [index, thread] of threads.entries()) {
      const message = current[index];
      const read = thread.messages.fetch;
      t.mock.method(thread.messages, 'fetch', options => {
        if (f.state.getMessage(message.id)) f.histories.set(thread.id, [message]);
        return read(options);
      });
    }
    for (const message of old) f.gateway.boundMessage(message);
    await entered.promise;
    const secret = f.state.requireConfig().secretFile;
    fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    f.parent.send = async () => {
      for (const message of current) f.gateway.boundMessage(message);
      fail.resolve();
      await settle(f.gateway);
      assert.equal(f.state.getBinding(f.parent.id).generation, 1);
      return { id: idAt(20), async delete() {} };
    };
    const load = Module._load;
    t.mock.method(Module, '_load', function(request, ...args) {
      const loaded = load.call(this, request, ...args);
      if (request !== 'discord.js') return loaded;
      return { ...loaded, Client: class {
        guilds = { fetch: async () => ({ channels: { fetch: async () => f.parent } }) };
        async login() {}
        async destroy() {}
      } };
    });
    const controller = createBindingWakeController({
      getGateway: () => f.gateway, isReady: () => f.gateway.ready, isTransportReady: () => true
    });
    t.after(() => controller.stop());
    const dependencies = {
      required: (args, key) => args[key], openState, print() {},
      requestGatewayRecovery: () => controller.request(), categoryFor: () => 'category'
    };
    const args = {
      'state-dir': f.dir, 'channel-id': f.parent.id, 'guild-id': 'guild', provider: 'codex',
      'native-id': SUCCESSOR, workspace: f.dir, 'conductor-id': 'conductor', 'repo-key': 'repo',
      'from-native-id': NATIVE, 'from-generation': '1', 'handoff-id': 'fence-window'
    };
    if (scenario === 'conductor handoff') await createConductorHandoff(dependencies).handoffInternal(args);
    else await createBindingCommands(dependencies).bind(args, true);
    await controller.wait();
    await settle(f.gateway);
    assert.equal(f.state.getBinding(f.parent.id).generation, 2);
    assert.equal(f.state.getThreadBindingTransition(f.state.getBinding(f.parent.id)).intakeCutoff, idAt(20));
    if (scenario === 'successor failure') {
      controller.request();
      await controller.wait();
      await settle(f.gateway);
      assert.equal(attempts.get(f.child.id), 2, 'one attempt after the transition, even across repeated wakes');
      assert.equal(f.gateway.autoEnrollmentRetries.has(f.child.id), true);
      assertTakenIn(f, [], [...old, ...current].map(message => message.id));
    } else {
      assertTakenIn(f, current.map(message => message.id), [...old, ...current].map(message => message.id));
      assert.ok([...attempts.values()].every(count => count >= 2), 'each thread was offered to the successor');
    }
    for (const message of old) assert.ok(f.logs.some(line => line.includes(message.id) && line.includes('binding changed')));
  });
}
