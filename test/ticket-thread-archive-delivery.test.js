const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const discord = require('discord.js');
const { main, threadArchive } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { createReplyDelivery } = require('../src/discord/reply-delivery');
const { MESSAGE_STATES } = require('../src/state');
const { findTicketThreadById, recordTicketThreadOpened } = require('../src/state/ticket-threads');
const { agentFixture, response } = require('./direct-post-fixture');

function fixture(t, archived = false) {
  const f = agentFixture(t);
  const binding = f.state.getBinding('101');
  const threadId = f.agentThreadId;
  const args = { db: f.state.dbPath, 'state-dir': f.dir, 'channel-id': binding.channelId,
    'native-id': binding.nativeId, generation: String(binding.generation), 'thread-id': threadId };
  recordTicketThreadOpened(f.state, binding, { ticket: 'T-660', threadId, created: true });
  assert.ok(findTicketThreadById(f.state, binding.channelId, threadId));

  const effects = [];
  const thread = { id: threadId, parentId: binding.channelId, guildId: binding.guildId,
    type: discord.ChannelType.PublicThread, archived, permissionsFor: () => ({ has: () => true }) };
  const hooks = {};
  const fetches = [];
  class Client {
    async login() { await hooks.login?.(); }
    channels = { fetch: async (id, options) => {
      assert.equal(id, threadId);
      fetches.push(options);
      return { ...thread, setArchived: async value => {
        effects.push('archive');
        thread.archived = value;
        await hooks.archive?.();
      } };
    } };
    async destroy() {}
  }
  const printed = [];
  const archive = options => threadArchive(args, { requireInstalled: () => ({ ...discord, Client }),
    readSecret: () => 'disposable', print: result => printed.push(result), ...options });
  function queueReply(id, channelId = threadId, text = 'Done.') {
    const accepted = f.state.acceptDiscordMessage({ id, channelId, guildId: binding.guildId,
      authorId: '900', isBot: false, content: 'Close this' });
    assert.equal(accepted.accepted, true);
    f.state.claimDispatch(id);
    f.state.markSubmitted(id);
    const result = f.state.recordNativeReply({ messageId: id, provider: binding.provider, nativeId: binding.nativeId,
      generation: binding.generation, text });
    return result.message;
  }
  const deliverReply = createReplyDelivery({ state: f.state, MESSAGE_STATES,
    sendReply: async () => {
      effects.push('reply');
      thread.archived = false;
      return { id: '701' };
    } });
  const reply = message => deliverReply(message, { message });
  return { ...f, binding, thread, effects, hooks, fetches, archive, queueReply, reply, printed };
}

async function replyStatus(t, f, id) {
  const argv = process.argv;
  const chunks = [];
  const write = t.mock.method(process.stdout, 'write', chunk => { chunks.push(chunk); return true; });
  try {
    process.argv = [process.execPath, 'src/cli.js', 'status', '--db', f.state.dbPath, '--state-dir', f.dir,
      '--message-id', id];
    await main();
  } finally {
    process.argv = argv;
    write.mock.restore();
  }
  return JSON.parse(chunks.join(''));
}

test('R1/R2/R4 a queued reply sent after archive starts leaves the Discord thread archived', { timeout: 5000 }, async t => {
  const f = fixture(t, true);
  const message = f.queueReply('600');
  const login = Promise.withResolvers();
  f.hooks.login = () => login.resolve();
  const archive = f.archive();
  await login.promise;
  // Let the command observe the queued row, or finish prematurely on the old code.
  await Promise.race([archive, new Promise(resolve => setImmediate(resolve))]);
  await f.reply(message);
  const result = await archive;
  assert.equal(f.thread.archived, true);
  assert.deepEqual(f.effects, ['reply', 'archive']);
  assert.equal(result.alreadyArchived, false);
  assert.deepEqual(result.delivery, { waited: true, replies: [], postPending: false });
  assert.deepEqual(f.printed, [result]);
});

test('R1/R2 an in-flight thread post is reported and holds archive until a later retry', { timeout: 5000 }, async t => {
  const f = fixture(t);
  fs.writeFileSync(f.textFile, 'Ticket note');
  const started = Promise.withResolvers();
  const send = Promise.withResolvers();
  const post = runDirectPost({ state: f.state, token: 'disposable', nativeId: f.nativeId, channelId: f.binding.channelId,
    generation: 1, threadId: f.thread.id, textFile: f.textFile, dedupeKey: 'ticket-note', timeoutMs: 1000,
    fetchImpl: async () => { started.resolve(); return send.promise; } });
  try {
    await started.promise;
    const result = await f.archive({ deliveryWaitMs: 0 });
    assert.equal(result.archived, null);
    assert.deepEqual(result.delivery, { waited: false, replies: [], postPending: true });
    assert.deepEqual(f.printed, [result]);
    assert.deepEqual(f.effects, []);
  } finally {
    send.resolve(response('702'));
    await post;
  }
  const retry = await f.archive();
  assert.equal(retry.archived, true);
  assert.deepEqual(retry.delivery, { waited: false, replies: [], postPending: false });
});

test('R2 a still-owed reply is named and work elsewhere under the parent does not block', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const message = f.queueReply('600');
  f.queueReply('601', f.binding.channelId);
  const result = await f.archive({ deliveryWaitMs: 0 });
  assert.deepEqual(result.delivery, { waited: false,
    replies: [{ messageId: '600', state: MESSAGE_STATES.REPLY_READY }], postPending: false });
  assert.deepEqual(f.effects, []);
  f.state.beginReply(message.id);
  f.state.markReplyFailure(message.id, new Error('Discord receipt lost'), true, 0);
  const unknown = await f.archive({ deliveryWaitMs: 0 });
  assert.deepEqual(unknown.delivery.replies, [{ messageId: '600', state: MESSAGE_STATES.REPLY_UNKNOWN }]);
  assert.equal(unknown.archived, null);
  assert.deepEqual(f.effects, []);
  const ready = f.state.reconcileReplyDelivery(message.id, 'not_sent');
  await f.reply(ready);
  assert.equal((await f.archive({ deliveryWaitMs: 0 })).archived, true);
});

test('R4 a reply that completes during the archive request cannot reopen the thread', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.hooks.archive = async () => {
    delete f.hooks.archive;
    await f.reply(f.queueReply('600'));
  };
  const result = await f.archive();
  assert.equal(result.archived, true);
  assert.equal(f.thread.archived, true);
  assert.deepEqual(f.effects, ['archive', 'reply', 'archive']);
  assert.ok(f.fetches.every(options => options?.force === true));
});

test('R3 the status command distinguishes a queued, delivered and empty reply', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const message = f.queueReply('600');
  assert.deepEqual(await replyStatus(t, f, '600'), { messageId: '600', state: MESSAGE_STATES.REPLY_READY,
    delivered: false, replyMessageId: null });
  await f.reply(message);
  assert.deepEqual(await replyStatus(t, f, '600'), { messageId: '600', state: MESSAGE_STATES.REPLIED,
    delivered: true, replyMessageId: '701' });
  await f.reply(f.queueReply('601', f.thread.id, ' '));
  assert.deepEqual(await replyStatus(t, f, '601'), { messageId: '601', state: MESSAGE_STATES.REPLIED,
    delivered: false, replyMessageId: null });
});

test('R5 the ticket thread reference gives a runnable reply status check and explains a refusal', async t => {
  const f = fixture(t);
  f.queueReply('600');
  const reference = fs.readFileSync(path.join(__dirname, '..', 'docs', 'runtime-reference.md'), 'utf8');
  const section = reference.split('### One thread per ticket')[1].split('\n## ')[0];
  const example = section.match(/`status --message-id (\S+)`/);
  assert.ok(example, 'closing guidance must show the status command with the original message ID');
  assert.match(section, /`delivery\.replies`/);
  assert.match(section, /`delivery\.postPending`/);
  assert.equal((await replyStatus(t, f, '600')).delivered, false);
});
