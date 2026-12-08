const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { fixture, NATIVE } = require('./issue-thread-fixture');

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

function operatorThread(t, overrides = {}) {
  const f = fixture(t);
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
