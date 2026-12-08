const test = require('node:test');
const assert = require('node:assert/strict');
const { MESSAGE_STATES } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { waitForRecoveryOperation } = require('../src/discord');
const { recoverThread } = require('../src/discord/thread-enrollment');
const { ChannelType } = require('discord.js');
const { PREFIX } = require('../src/agent-message');
const { fixture } = require('./issue-thread-fixture');

const unknownChannel = () => Object.assign(new Error('Unknown Channel'), { name: 'DiscordAPIError[10003]', status: 404, code: 10003 });

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function assertRetired(f) {
  const enrollment = f.state.getThreadEnrollment(f.child.id);
  assert.equal(enrollment.active, false);
  assert.match(enrollment.detail, /deleted/);
  assert.equal(f.state.getMessageRoute(f.child.id), null);
}

function assertLaterMessageNotRouted(f, id) {
  Object.assign(f.child, { ownerId: 'operator' });
  const later = f.message(id);
  f.histories.set(f.child.id, [later]);
  f.gateway.boundMessage(later);
  return settle(f).then(() => {
    assert.equal(f.state.getMessage(id), null);
    assert.equal(f.state.getThreadEnrollment(f.child.id).active, false);
  });
}

test('the live delete event retires an enrolled thread and no later message is routed for it', async t => {
  const f = fixture(t); f.ready();
  f.listeners.get('threadDelete')(f.child);
  await settle(f);
  assertRetired(f);
  await assertLaterMessageNotRouted(f, '2100');
});

test('recovery retires an enrolled thread when Discord reports it no longer exists', async t => {
  const f = fixture(t); f.ready();
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => { if (id === f.child.id) throw unknownChannel(); return fetch(id); };
  const recovered = await recoverThread(f.gateway, f.state.getThreadEnrollment(f.child.id), new AbortController().signal,
    f.gateway.lifecycleEpoch, waitForRecoveryOperation);
  assert.equal(recovered, false);
  assertRetired(f);
  await assertLaterMessageNotRouted(f, '2100');
});

test('a reply and reaction owed when the thread is deleted mid-work end with an outcome naming the thread', async t => {
  const f = fixture(t); f.ready();
  let release;
  const working = new Promise(resolve => { release = resolve; });
  f.gateway.providers.codex.observe = async () => { await working; return { text: 'thread answer' }; };
  f.gateway.boundMessage(f.message('100'));
  await waitFor(() => f.state.getMessage('100')?.state === MESSAGE_STATES.SUBMITTED, 'the session to take the message');
  const sendsBeforeDelete = f.sends.length;
  try { f.listeners.get('threadDelete')(f.child); } finally { release(); }
  await settle(f);
  await f.gateway.deliverAcknowledgment('100');
  await f.gateway.reconcilePending();
  await settle(f);
  const stored = f.state.getMessage('100');
  assert.equal(stored.state, MESSAGE_STATES.REPLY_FAILED);
  assert.match(stored.error, new RegExp(`thread ${f.child.id} was deleted`));
  const outcome = f.state.db.prepare("SELECT detail FROM receipts WHERE discord_id='100' AND kind='thread-deleted-outcome'").get();
  assert.equal(JSON.parse(outcome.detail).threadId, f.child.id);
  const reaction = f.state.db.prepare("SELECT detail FROM receipts WHERE discord_id='100' AND kind='native-ack-reaction' ORDER BY id DESC").get();
  assert.equal(JSON.parse(reaction.detail).deletedThreadId, f.child.id);
  assert.equal(f.sends.length, sendsBeforeDelete);
  assert.equal(f.sends.some(send => send.content === 'thread answer'), false);
  assert.equal(f.reactions.some(sent => sent.reaction === '👀'), false);
  assert.ok([...f.sends, ...f.reactions].every(sent => sent.channelId !== f.parent.id));
});

test('a reply owed when Discord reports the thread gone at delivery ends with an outcome naming the thread', async t => {
  const f = fixture(t); f.ready();
  let release;
  const working = new Promise(resolve => { release = resolve; });
  f.gateway.providers.codex.observe = async () => { await working; return { text: 'thread answer' }; };
  f.gateway.boundMessage(f.message('100'));
  await waitFor(() => f.state.getMessage('100')?.state === MESSAGE_STATES.SUBMITTED, 'the session to take the message');
  f.child.send = async () => { throw unknownChannel(); };
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => { if (id === f.child.id) throw unknownChannel(); return fetch(id); };
  release();
  await settle(f);
  const stored = f.state.getMessage('100');
  assert.equal(stored.state, MESSAGE_STATES.REPLY_FAILED);
  assert.match(stored.error, new RegExp(`thread ${f.child.id} was deleted`));
  assertRetired(f);
  assert.ok([...f.sends, ...f.reactions].every(sent => sent.channelId !== f.parent.id));
});

test('an archived thread stays enrolled and keeps answering in the thread', async t => {
  const f = fixture(t); f.ready();
  f.child.archived = true;
  const recovered = await recoverThread(f.gateway, f.state.getThreadEnrollment(f.child.id), new AbortController().signal,
    f.gateway.lifecycleEpoch, waitForRecoveryOperation);
  assert.equal(recovered, true);
  const enrollment = f.state.getThreadEnrollment(f.child.id);
  assert.equal(enrollment.active, true);
  assert.equal(enrollment.state, THREAD_STATES.READY);
  f.gateway.boundMessage(f.message('2100'));
  await settle(f);
  assert.equal(f.state.getMessage('2100').state, MESSAGE_STATES.REPLIED);
  assert.ok(f.sends.some(send => send.channelId === f.child.id && send.content === 'thread answer'));
});

// A parent request for an agent route stays held while two ready threads make that route ambiguous.
function heldParentWithTwoReadyThreads(f) {
  const binding = f.state.getBinding(f.parent.id);
  const packet = {
    id: 'legacy-held-parent', kind: 'request',
    source: { guildId: f.parent.guildId, channelId: '3500', provider: 'claude', nativeId: '11111111-1111-1111-1111-111111111111', generation: 1 },
    target: { guildId: f.parent.guildId, channelId: f.parent.id, provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation },
    replyTo: null, text: 'legacy parent request'
  };
  const insert = (id, deliveryChannelId, content) => {
    const timestamp = new Date().toISOString();
    f.state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, attachments,
      provider, native_id, workspace, endpoint, conductor_id, repo_key, generation, state, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, f.parent.guildId, f.parent.id, deliveryChannelId, 'operator', content, '[]', binding.provider, binding.nativeId,
      binding.workspace, binding.endpoint, binding.conductorId, binding.repoKey, binding.generation, MESSAGE_STATES.ACCEPTED, timestamp, timestamp
    );
  };
  insert('held-parent', f.parent.id, `${PREFIX}legacy`);
  f.state.receipt('held-parent', 'agent-message', { packet, authorId: 'operator' });
  f.state.receipt('held-parent', 'accepted', { channelId: f.parent.id, generation: binding.generation, readiness: 'ready' });
  const sibling = f.makeChannel('3000', ChannelType.PublicThread);
  f.channels.set(sibling.id, sibling);
  f.histories.set(sibling.id, []);
  for (const threadId of [f.child.id, sibling.id]) {
    f.state.enrollThread({ threadId, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '0' }, binding);
    f.state.setThreadBaseline(threadId, null, binding);
    f.state.markThreadBoundary(threadId, THREAD_STATES.READY, 'fixture ready', null, null, binding);
  }
  insert('owed-in-deleted-thread', f.child.id, 'owed');
  f.gateway.ready = true;
  f.gateway.started = true;
  assert.equal(f.state.claimDispatch('held-parent').reason, 'legacy-agent-route-not-unique');
  return sibling;
}

async function assertHeldParentRoutedToSibling(f, sibling) {
  await new Promise(resolve => setImmediate(resolve));
  await f.gateway.recoveryPromise;
  await f.gateway.consumer.waitForNativeWork();
  assertRetired(f);
  assert.equal(f.state.getMessage('held-parent').agentRoute, sibling.id);
  assert.deepEqual(f.dispatched.map(message => message.id), ['held-parent']);
}

test('a live delete of one of two ready threads releases the held parent request to the other', async t => {
  const f = fixture(t);
  const sibling = heldParentWithTwoReadyThreads(f);
  f.listeners.get('threadDelete')(f.child);
  await assertHeldParentRoutedToSibling(f, sibling);
});

test('a reply lookup that finds one of two ready threads deleted releases the held parent request to the other', async t => {
  const f = fixture(t);
  const sibling = heldParentWithTwoReadyThreads(f);
  f.gateway.markThreadDeliveryUnavailable(f.state.getMessage('owed-in-deleted-thread'), unknownChannel());
  await assertHeldParentRoutedToSibling(f, sibling);
});
