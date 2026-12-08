const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageType } = require('discord.js');
const { MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { waitForRecoveryOperation } = require('../src/discord');
const { recoverThread } = require('../src/discord/thread-enrollment');
const { fixture } = require('./issue-thread-fixture');

// A pin notice carries no text in Discord; the texted variant proves the type alone refuses it.
const SYSTEM_MESSAGES = [
  { name: 'thread-created notice', type: MessageType.ThreadCreated, content: 'test' },
  { name: 'pin notice', type: MessageType.ChannelPinnedMessage, content: '' },
  { name: 'pin notice with text', type: MessageType.ChannelPinnedMessage, content: 'pinned' },
  { name: 'thread starter message', type: MessageType.ThreadStarterMessage, content: 'starter' },
  { name: 'member join', type: MessageType.UserJoin, content: 'joined' },
  { name: 'slash command response', type: MessageType.ChatInputCommand, content: 'command' }
];

function settle(f) {
  return Promise.all([...f.gateway.inFlight]).then(() => f.gateway.consumer.waitForNativeWork()).then(() => f.gateway.consumer.waitForReceipts());
}

function assertSkipped(f, id) {
  assert.equal(f.state.getMessage(id), null);
  assert.equal(f.dispatched.some(message => message.id === id), false);
  assert.equal(f.sends.length, 0);
  assert.equal(f.reactions.length, 0);
  const rejection = f.state.db.prepare("SELECT detail FROM receipts WHERE discord_id IS NULL AND kind='intake-rejected' AND json_extract(detail, '$.discordId')=?").get(id);
  assert.ok(rejection, `no intake rejection recorded for ${id}`);
}

for (const [index, system] of SYSTEM_MESSAGES.entries()) {
  test(`live parent intake skips a ${system.name}`, async t => {
    const f = fixture(t); f.ready();
    const id = String(500 + index);
    f.gateway.boundMessage({ ...f.message(id, f.parent), type: system.type, content: system.content });
    await settle(f);
    assertSkipped(f, id);
  });

  test(`live thread intake skips a ${system.name}`, async t => {
    const f = fixture(t); f.ready();
    const id = String(600 + index);
    f.gateway.boundMessage({ ...f.message(id), type: system.type, content: system.content });
    await settle(f);
    assertSkipped(f, id);
  });

  test(`parent history recovery skips a ${system.name}`, async t => {
    const f = fixture(t); f.ready();
    const id = String(700 + index);
    f.histories.set(f.parent.id, [{ ...f.message(id, f.parent), type: system.type, content: system.content }]);
    await f.gateway.recoverTransport('system message history', f.gateway.lifecycleEpoch, [f.parent.id]);
    await settle(f);
    assertSkipped(f, id);
    assert.equal(f.state.getIntakeWatermark(f.parent.id).recovered_through_id, id);
  });

  test(`thread history recovery skips a ${system.name}`, async t => {
    const f = fixture(t); f.ready();
    const id = String(800 + index);
    f.histories.set(f.child.id, [{ ...f.message(id), type: system.type, content: system.content }]);
    const recovered = await recoverThread(f.gateway, f.state.getThreadEnrollment(f.child.id), new AbortController().signal,
      f.gateway.lifecycleEpoch, waitForRecoveryOperation);
    assert.equal(recovered, true);
    assertSkipped(f, id);
    assert.equal(f.state.getThreadEnrollment(f.child.id).state, THREAD_STATES.READY);
  });
}

for (const type of [MessageType.Default, MessageType.Reply]) {
  test(`live and history intake accept an ordinary message of type ${type}`, async t => {
    const f = fixture(t); f.ready();
    f.gateway.boundMessage({ ...f.message('900'), type });
    f.histories.set(f.child.id, [{ ...f.message('901'), type }]);
    await settle(f);
    await recoverThread(f.gateway, f.state.getThreadEnrollment(f.child.id), new AbortController().signal,
      f.gateway.lifecycleEpoch, waitForRecoveryOperation);
    assert.notEqual(f.state.getMessage('900'), null);
    assert.notEqual(f.state.getMessage('901'), null);
    assert.notEqual(f.state.getMessage('900').state, MESSAGE_STATES.REJECTED);
  });
}
