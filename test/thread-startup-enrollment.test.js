'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const OPTIONS = { timeout: 8000 };

function startup(t) {
  const f = fixture(t);
  const secret = path.join(f.dir, 'unused.secret');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1999');
  f.child.ownerId = 'operator';
  return { ...f, start: () => f.gateway.start(secret) };
}

function listing(...threads) {
  return { threads: new Map(threads.map(thread => [thread.id, thread])) };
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

test('startup takes in and answers both offline messages on the parent session in the discovered thread', OPTIONS, async t => {
  const f = startup(t);
  f.parent.threads = { fetchActive: async () => listing(f.child) };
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
  f.parent.threads = { fetchActive: async () => listing(f.child, ...excluded, retired) };
  await f.start();
  for (const thread of excluded) {
    assert.equal(f.state.getThreadEnrollment(thread.id), null, `unexpected startup enrollment: ${thread.id}`);
  }
  assert.equal(f.state.getThreadEnrollment(retired.id)?.active, false, 'retired enrollment must stay retired');
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.state, THREAD_STATES.READY, 'the same listing contains an eligible thread');
});

test('one failed listing leaves both parents usable, recovers the other thread and retries on the next start', OPTIONS, async t => {
  const f = startup(t);
  const otherParent = f.makeChannel('3000', ChannelType.GuildText);
  const otherThread = addThread(f, '4000', { parentId: otherParent.id });
  f.channels.set(otherParent.id, otherParent);
  f.histories.set(otherParent.id, []);
  f.state.bind({ channelId: otherParent.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir }, { intakeCutoff: '0' });
  f.state.ensureAutoEnrollmentMarker(otherParent.id, '3999');
  f.histories.set(f.parent.id, [f.message('1010', f.parent)]);
  f.histories.set(f.child.id, [f.message('2001')]);
  f.histories.set(otherThread.id, [f.message('4001', otherThread)]);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  let attempts = 0;
  f.parent.threads = { async fetchActive() {
    if (++attempts === 1) throw new Error('listing unavailable');
    return listing(f.child);
  } };
  otherParent.threads = { fetchActive: async () => listing(otherThread) };
  await f.start();
  assert.equal(f.gateway.started, true);
  assert.equal(f.state.getBinding(f.parent.id).readiness, READINESS.READY);
  assert.equal(f.state.getBinding(otherParent.id).readiness, READINESS.READY);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.state.getThreadEnrollment(otherThread.id)?.state, THREAD_STATES.READY, 'other thread recovers despite the failed listing');
  await drainStartup(f);
  assert.equal(f.state.getMessage('1010')?.state, MESSAGE_STATES.REPLIED);
  assert.equal(f.state.getMessage('4001')?.state, MESSAGE_STATES.REPLIED);
  assert.ok(logs.some(line => line.includes(f.parent.id) && line.includes('listing unavailable')));
  await f.gateway.stop();
  await f.start();
  await drainStartup(f);
  assert.equal(attempts, 2);
  assert.equal(f.state.getThreadEnrollment(f.child.id)?.adoptedThroughId, f.child.id);
  assert.equal(f.state.getMessage('2001')?.state, MESSAGE_STATES.REPLIED);
  assert.deepEqual(f.dispatched.map(message => message.id), ['1010', '4001', '2001']);
});

test('a listing pending across a rebind cannot assign old history to the successor', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  f.parent.threads = { fetchActive() { entered.resolve(); return result.promise; } };
  f.histories.set(f.child.id, [f.message('2001')]);
  const start = f.start();
  await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  try {
    f.state.rebind({ channelId: f.parent.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: f.dir },
      { intakeCutoff: '2100' });
  } finally {
    result.resolve(listing(f.child));
  }
  await start;
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.state.getMessage('2001'), null);
  assert.equal(f.state.getBinding(f.parent.id)?.nativeId, SUCCESSOR);
});

test('stopping during a listing leaves no enrollment when the response arrives after stop', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  f.parent.threads = { fetchActive() { entered.resolve(); return result.promise; } };
  const start = f.start();
  await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  const stopped = assert.rejects(start, /startup was stopped/);
  await f.gateway.stop();
  result.resolve(listing(f.child));
  await stopped;
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(f.gateway.started, false);
});

test('an expired listing leaves the parent ready and has no custody when it resolves late', OPTIONS, async t => {
  const f = startup(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.parent.threads = { fetchActive() { entered.resolve(); return result.promise; } };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const start = f.start();
  await Promise.race([entered.promise, start.then(() => assert.fail('startup never requested the listing'))]);
  t.mock.timers.tick(f.gateway.recoveryTimeoutMs);
  await Promise.resolve();
  const expired = logs.some(line => line.includes(f.parent.id) && line.includes('Discord recovery deadline exceeded'));
  result.resolve(listing(f.child));
  await start;
  assert.equal(f.state.getBinding(f.parent.id)?.readiness, READINESS.READY);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.equal(expired, true, 'the listing must expire at the existing recovery deadline');
});
