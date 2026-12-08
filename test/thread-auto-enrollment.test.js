const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');
const { fixture: startupFixture } = require('./helpers/intake-recovery-fixture');
const { discordIdAt } = require('../src/discord/thread-enrollment');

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
  f.gateway.boundThreadCreate(f.child, true);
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
  f.gateway.boundThreadCreate(f.child, true);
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
  f.gateway.boundThreadCreate(f.child, true);
  await settle(f);
  assert.equal(f.dispatched.length, 1);
});

test('a first message that Discord history does not show yet is still taken into custody', async t => {
  for (const createFirst of [false, true]) {
    const f = operatorThread(t);
    if (createFirst) f.gateway.boundThreadCreate(f.child, true);
    f.gateway.boundMessage(f.message('2001'));
    await settle(f);
    assert.equal(f.state.getMessage('2001')?.deliveryChannelId, f.child.id, `create first: ${createFirst}`);
  }
});

test('a thread joined rather than created is not enrolled by the create event', async t => {
  const f = operatorThread(t);
  f.gateway.boundThreadCreate(f.child, false);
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
    f.gateway.boundThreadCreate(f.child, true);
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
  f.gateway.boundThreadCreate(f.child, true);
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

test('a starting Gateway records the marker for each active binding from its start', async t => {
  const f = startupFixture(t);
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
