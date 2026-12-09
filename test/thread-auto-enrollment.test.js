const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');
const { fixture: startupFixture } = require('./helpers/intake-recovery-fixture');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { waitForRecoveryOperation } = require('../src/discord');
const { CODEX_VALIDATION_KINDS } = require('../src/native');

const HELD_LIMIT = 100;

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

// The marker stands where an earlier Gateway run recorded it, so the fixture thread 2000 is newer unless a test moves it.
function operatorThread(t, overrides = {}, marker = '1999') {
  const f = fixture(t);
  assert.equal(f.state.ensureAutoEnrollmentMarker(f.parent.id, marker), marker);
  Object.assign(f.child, { ownerId: 'operator' }, overrides);
  f.gateway.ready = true;
  return f;
}

async function answered(f, id) {
  await settle(f);
  await f.gateway.deliverAcknowledgment(id);
  const stored = f.state.getMessage(id);
  assert.equal(stored?.state, MESSAGE_STATES.REPLIED);
  assert.equal(stored.channelId, f.parent.id);
  assert.equal(stored.deliveryChannelId, f.child.id);
  assert.ok(f.sends.some(send => send.content === 'thread answer'));
  assert.ok(f.reactions.some(reaction => reaction.messageId === id && reaction.reaction === '👀'));
  assert.ok([...f.sends, ...f.reactions].every(send => send.channelId === f.child.id));
  assert.equal(f.dispatched.filter(message => message.id === id).length, 1);
}

test('an operator thread created under a bound channel enrolls under the parent session and generation', async t => {
  const f = operatorThread(t);
  const parent = f.state.getBinding(f.parent.id);
  f.listeners.get('threadCreate')(f.child, true);
  await settle(f);
  const enrollment = f.state.getThreadEnrollment(f.child.id);
  assert.equal(enrollment?.active, true);
  assert.equal(enrollment.parentChannelId, f.parent.id);
  assert.equal(enrollment.adoptedThroughId, f.child.id);
  assert.equal(enrollment.state, THREAD_STATES.READY);
  const route = f.state.getMessageRoute(f.child.id);
  assert.equal(route.binding.channelId, f.parent.id);
  assert.equal(route.binding.nativeId, NATIVE);
  assert.equal(route.binding.nativeId, parent.nativeId);
  assert.equal(route.binding.generation, parent.generation);
});

test('the first thread message after the create event is answered in the thread', async t => {
  const f = operatorThread(t);
  f.listeners.get('threadCreate')(f.child, true);
  await settle(f);
  const first = f.message('2001');
  f.histories.set(f.child.id, [first]);
  f.gateway.boundMessage(first);
  await answered(f, '2001');
});

test('the first thread message that arrives before the enrollment is recorded is answered in the thread', async t => {
  const f = operatorThread(t);
  const first = f.message('2001');
  f.histories.set(f.child.id, [first]);
  f.gateway.boundMessage(first);
  await answered(f, '2001');
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, f.child.id);
  f.listeners.get('threadCreate')(f.child, true);
  await settle(f);
  assert.equal(f.dispatched.length, 1);
});

test('a first message that Discord history does not show yet is still taken into custody', async t => {
  for (const createFirst of [false, true]) {
    const f = operatorThread(t);
    if (createFirst) f.listeners.get('threadCreate')(f.child, true);
    f.gateway.boundMessage(f.message('2001'));
    await settle(f);
    assert.equal(f.state.getMessage('2001')?.deliveryChannelId, f.child.id, `create first: ${createFirst}`);
  }
});

test('a thread joined rather than created is not enrolled by the create event', async t => {
  const f = operatorThread(t);
  f.listeners.get('threadCreate')(f.child, false);
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
});

const NOT_ENROLLED = [
  ['created by another user', f => Object.assign(f.child, { ownerId: 'someone-else' })],
  ['created by a bot', f => Object.assign(f.child, { ownerId: 'bot' })],
  ['that is private', f => Object.assign(f.child, { type: ChannelType.PrivateThread })],
  ['that is a forum post', f => Object.assign(f.parent, { type: ChannelType.GuildForum })],
  ['under an unbound channel', f => Object.assign(f.child, { parentId: '3000' })],
  ['under an inactive binding', f => f.state.unbind(f.parent.id)]
];

for (const [name, arrange] of NOT_ENROLLED) {
  test(`a thread ${name} is not enrolled automatically`, async t => {
    const f = operatorThread(t);
    arrange(f);
    const first = f.message('2001');
    f.histories.set(f.child.id, [first]);
    f.listeners.get('threadCreate')(f.child, true);
    f.gateway.boundMessage(first);
    await settle(f);
    assert.equal(f.state.getThreadEnrollment(f.child.id), null);
    assert.equal(f.state.getMessage('2001'), null);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.sends.length + f.reactions.length, 0);
  });
}

test('a thread whose enrollment ended is not re-enrolled automatically', async t => {
  const f = operatorThread(t);
  f.listeners.get('threadCreate')(f.child, true);
  await settle(f);
  f.state.db.prepare('UPDATE thread_enrollments SET active=0 WHERE thread_id=?').run(f.child.id);
  const later = f.message('2002');
  f.histories.set(f.child.id, [later]);
  f.gateway.boundMessage(later);
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id).active, false);
  assert.equal(f.state.getMessage('2002'), null);
});

test('an operator thread older than the marker is adopted from its triggering message, with no backlog replay', async t => {
  const f = operatorThread(t, {}, '5000');
  const trigger = f.message('6001');
  f.histories.set(f.child.id, [f.message('2001'), f.message('2002'), trigger]);
  f.gateway.boundMessage(trigger);
  await answered(f, '6001');
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '6000');
  assert.equal(f.state.getMessage('2001'), null);
  assert.equal(f.state.getMessage('2002'), null);
});

test('a thread created while the Gateway was down after the marker keeps its first messages', async t => {
  const f = operatorThread(t);
  const later = f.message('2003');
  f.histories.set(f.child.id, [f.message('2001'), f.message('2002'), later]);
  f.gateway.boundMessage(later);
  await settle(f);
  for (const id of ['2001', '2002', '2003']) assert.equal(f.state.getMessage(id)?.state, MESSAGE_STATES.REPLIED, id);
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, f.child.id);
});

test('a rebind moves the marker no earlier than the new adoption boundary and never back', async t => {
  for (const [cutoff, expected] of [['7000', '7000'], ['1500', '1999']]) {
    const f = operatorThread(t);
    const parent = f.state.getBinding(f.parent.id);
    f.state.rebind({ channelId: parent.channelId, guildId: parent.guildId, provider: parent.provider, nativeId: SUCCESSOR, workspace: parent.workspace },
      { intakeCutoff: cutoff });
    assert.equal(f.state.getBinding(f.parent.id).generation, parent.generation + 1);
    assert.equal(f.state.ensureAutoEnrollmentMarker(f.parent.id, '1'), expected, `rebind cutoff ${cutoff}`);
    assert.equal(f.state.ensureAutoEnrollmentMarker(f.parent.id, '99999999999999999999'), expected);
  }
});

test('a starting Gateway records the marker for each active binding from its start, a held one included', async t => {
  const f = startupFixture(t);
  f.state.markIntakeBoundary('1000', 'gap', 'explicit uncovered history', '101', '102');
  f.enableDelivery();
  const before = discordIdAt(Date.now());
  await f.gateway.start(f.secret);
  const markers = f.state.db.prepare("SELECT detail FROM receipts WHERE kind='thread-auto-enrollment-marker'").all().map(row => JSON.parse(row.detail));
  const active = f.state.listBindings().filter(binding => binding.active);
  assert.ok(active.length > 0);
  for (const binding of active) {
    const marker = markers.find(row => row.channelId === binding.channelId && row.generation === binding.generation);
    assert.ok(marker && BigInt(marker.markerId) >= BigInt(before), `marker for ${binding.channelId}`);
  }
});

test('a binding that turned ready in a running Gateway keeps its marker across a stop, so a thread made while stopped keeps its messages', async t => {
  const f = fixture(t);
  Object.assign(f.child, { ownerId: 'operator' });
  f.gateway.ready = true;
  f.gateway.autoEnrollmentSince = '1500';
  await f.gateway.recoverTransport('bind wake', f.gateway.lifecycleEpoch, [f.parent.id]);
  const restartedAt = discordIdAt(Date.now());
  assert.equal(f.state.ensureAutoEnrollmentMarker(f.parent.id, restartedAt), '1500');
  f.gateway.autoEnrollmentSince = restartedAt;
  const later = f.message('2003');
  f.histories.set(f.child.id, [f.message('2001'), f.message('2002'), later]);
  f.gateway.boundMessage(later);
  await settle(f);
  for (const id of ['2001', '2002', '2003']) assert.equal(f.state.getMessage(id)?.state, MESSAGE_STATES.REPLIED, id);
});

test('an old thread keeps its held messages across one failed enrollment and adopts from the earliest', async t => {
  const f = operatorThread(t, {}, '5000');
  const fetch = f.client.channels.fetch;
  let failures = 1;
  f.client.channels.fetch = async id => {
    if (id === f.child.id && failures-- > 0) throw Object.assign(new Error('Internal Server Error'), { status: 500 });
    return fetch(id);
  };
  const first = f.message('6001');
  const second = f.message('6002');
  f.histories.set(f.child.id, [f.message('2001'), first, second]);
  f.gateway.boundMessage(first);
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  f.gateway.boundMessage(second);
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '6000');
  for (const id of ['6001', '6002']) assert.equal(f.state.getMessage(id)?.state, MESSAGE_STATES.REPLIED, id);
  assert.equal(f.state.getMessage('2001'), null);
});

test('the Gateway registers its thread create and delete listeners and removes them at stop', async t => {
  const f = fixture(t);
  assert.equal(typeof f.listeners.get('threadCreate'), 'function');
  assert.equal(typeof f.listeners.get('threadDelete'), 'function');
  await f.gateway.stop();
  assert.equal(f.listeners.has('threadCreate'), false);
  assert.equal(f.listeners.has('threadDelete'), false);
});

test('a stop during a stalled automatic enrollment fetch returns without waiting for the fetch, and logs the stop', { timeout: 10000 }, async t => {
  const f = operatorThread(t);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  let releaseFetch;
  const stalled = new Promise(resolve => { releaseFetch = resolve; });
  // A stop that waits on the fetch is released by this guard, so the test fails instead of hanging.
  const guard = setTimeout(() => releaseFetch(), 5000);
  t.after(() => { clearTimeout(guard); releaseFetch(); });
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id === f.child.id) { fetchStarted(); await stalled; }
    return fetch(id);
  };
  f.gateway.boundMessage(f.message('2001'));
  await started;
  let fetchSettled = false;
  stalled.then(() => { fetchSettled = true; });
  await f.gateway.stop();
  assert.equal(fetchSettled, false);
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  assert.deepEqual(logs.filter(line => line.startsWith('thread enrollment')), [`thread enrollment for ${f.child.id} failed: Discord recovery was stopped`]);
});

test('an enrollment whose fetch settles after its deadline writes nothing, logs the deadline, and the next message enrolls from the earliest held one', { timeout: 10000 }, async t => {
  const f = operatorThread(t, {}, '5000');
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  f.gateway.recoveryTimeoutMs = 20;
  let releaseFetch;
  const late = new Promise(resolve => { releaseFetch = resolve; });
  const guard = setTimeout(() => releaseFetch(), 5000);
  t.after(() => { clearTimeout(guard); releaseFetch(); });
  const fetch = f.client.channels.fetch;
  let stalledOnce = false;
  f.client.channels.fetch = async id => {
    if (id === f.child.id && !stalledOnce) { stalledOnce = true; await late; }
    return fetch(id);
  };
  const first = f.message('6001');
  const second = f.message('6002');
  f.histories.set(f.child.id, [f.message('2001'), first, second]);
  f.gateway.boundMessage(first);
  for (let turn = 0; turn < 2000 && !f.gateway.autoEnrollmentRetries.has(f.child.id); turn += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(f.gateway.autoEnrollmentRetries.has(f.child.id), 'the expired attempt kept its held message');
  assert.deepEqual(logs.filter(line => line.startsWith('thread enrollment')), [`thread enrollment for ${f.child.id} failed: Discord recovery deadline exceeded`]);
  releaseFetch();
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.getThreadEnrollment(f.child.id), null);
  f.gateway.recoveryTimeoutMs = 30000;
  f.gateway.boundMessage(second);
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '6000');
  for (const id of ['6001', '6002']) assert.equal(f.state.getMessage(id)?.state, MESSAGE_STATES.REPLIED, id);
  assert.equal(f.state.getMessage('2001'), null);
});

test('a wait whose deadline callback aborts the signal it listens on rejects with the deadline reason', async () => {
  const controller = new AbortController();
  const stalled = new Promise(() => {});
  await assert.rejects(waitForRecoveryOperation(() => stalled, controller.signal, Date.now() + 20, () => controller.abort()),
    error => error.recoveryKind === CODEX_VALIDATION_KINDS.DEADLINE && error.message === 'Discord recovery deadline exceeded');
  assert.equal(controller.signal.aborted, true);
});

function notHeldIds(logs, threadId) {
  const pattern = new RegExp(`^thread enrollment for ${threadId} holds ${HELD_LIMIT} messages, so message (\\d+) is not held`);
  return logs.map(line => pattern.exec(line)?.[1]).filter(Boolean);
}

function threadMessages(f, count) {
  const messages = Array.from({ length: count }, (_, index) => f.message(String(6001 + index)));
  f.histories.set(f.child.id, [f.message('2001'), ...messages]);
  return messages;
}

test('a thread that keeps failing to enroll stops holding at the ceiling, logs each message past it, and reads those from history once it enrolls', { timeout: 30000 }, async t => {
  const f = operatorThread(t, {}, '5000');
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  let locked = true;
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id === f.child.id && locked) throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    return fetch(id);
  };
  const sent = threadMessages(f, HELD_LIMIT + 3);
  const last = sent.pop();
  for (const message of sent) {
    f.gateway.boundMessage(message);
    await settle(f);
  }
  assert.deepEqual(f.gateway.autoEnrollmentRetries.get(f.child.id).held.map(message => message.id), sent.slice(0, HELD_LIMIT).map(message => message.id));
  assert.deepEqual(notHeldIds(logs, f.child.id), ['6101', '6102']);
  locked = false;
  f.gateway.boundMessage(last);
  await settle(f);
  assert.deepEqual(notHeldIds(logs, f.child.id), ['6101', '6102', '6103']);
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '6000');
  for (const message of [...sent, last]) assert.equal(f.state.getMessage(message.id)?.state, MESSAGE_STATES.REPLIED, message.id);
  assert.equal(f.state.getMessage('2001'), null);
});

test('messages that reach a stalled enrollment past the ceiling are logged, not held, and read from history once it enrolls', { timeout: 30000 }, async t => {
  const f = operatorThread(t, {}, '5000');
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  let releaseFetch;
  const stalled = new Promise(resolve => { releaseFetch = resolve; });
  const guard = setTimeout(() => releaseFetch(), 5000);
  t.after(() => { clearTimeout(guard); releaseFetch(); });
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const fetch = f.client.channels.fetch;
  let stallOnce = true;
  f.client.channels.fetch = async id => {
    if (id === f.child.id && stallOnce) { stallOnce = false; fetchStarted(); await stalled; }
    return fetch(id);
  };
  const sent = threadMessages(f, HELD_LIMIT + 2);
  f.gateway.boundMessage(sent[0]);
  await started;
  for (const message of sent.slice(1)) f.gateway.boundMessage(message);
  assert.equal(f.gateway.autoEnrollments.get(f.child.id).length, HELD_LIMIT);
  assert.deepEqual(notHeldIds(logs, f.child.id), ['6101', '6102']);
  releaseFetch();
  await settle(f);
  assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '6000');
  for (const message of sent) assert.equal(f.state.getMessage(message.id)?.state, MESSAGE_STATES.REPLIED, message.id);
});

for (const unbound of [true, false]) {
  test(`messages held before ${unbound ? 'an unbind and a rebind' : 'a rebind'} are never taken in by the new binding`, { timeout: 10000 }, async t => {
    const f = operatorThread(t, {}, '5000');
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    let locked = true;
    const fetch = f.client.channels.fetch;
    f.client.channels.fetch = async id => {
      if (id === f.child.id && locked) throw Object.assign(new Error('Missing Permissions'), { status: 403 });
      return fetch(id);
    };
    const held = [f.message('6001'), f.message('6002')];
    const whileUnbound = f.message('6500');
    const afterRebind = f.message('7001');
    f.histories.set(f.child.id, [...held, whileUnbound, afterRebind]);
    for (const message of held) {
      f.gateway.boundMessage(message);
      await settle(f);
    }
    const parent = f.state.getBinding(f.parent.id);
    if (unbound) {
      f.state.unbind(f.parent.id);
      f.gateway.boundMessage(whileUnbound);
      await settle(f);
    }
    f.state.rebind({ channelId: parent.channelId, guildId: parent.guildId, provider: parent.provider, nativeId: SUCCESSOR, workspace: parent.workspace },
      { intakeCutoff: '7000' });
    locked = false;
    f.gateway.boundMessage(afterRebind);
    await settle(f);
    assert.equal(f.state.getThreadEnrollment(f.child.id).adoptedThroughId, '7000');
    for (const id of ['6001', '6002', '6500']) assert.equal(f.state.getMessage(id), null, id);
    assert.equal(f.state.getMessage('7001')?.state, MESSAGE_STATES.REPLIED);
    assert.deepEqual(f.dispatched.map(message => [message.id, message.nativeId]), [['7001', SUCCESSOR]]);
    assert.ok(logs.includes(`thread enrollment for ${f.child.id} drops 2 messages held under binding generation ${parent.generation}`), logs.join('\n'));
  });
}
