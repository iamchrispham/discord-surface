const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const discord = require('discord.js');
const { main, threadArchive } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { createReplyDelivery } = require('../src/discord/reply-delivery');
const { createTransportReceiptDelivery } = require('../src/discord/transport-receipts');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { findTicketThreadById, recordTicketThreadOpened, TICKET_THREAD_RECEIPT_KINDS } = require('../src/state/ticket-threads');
const { agentFixture, response } = require('./direct-post-fixture');
const { runPrintedCommand } = require('./helpers/printed-cli-command.cjs');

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
      const snapshot = { ...thread, setArchived: async value => {
        effects.push('archive');
        thread.archived = value;
        await hooks.archive?.();
      } };
      await hooks.fetch?.();
      return snapshot;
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
    assert.equal(result.reason, 'delivery_pending');
    assert.match(result.message, /post is still pending.*The close was not confirmed.*Retry discord-surface thread-archive after delivery settles\./);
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
  assert.equal(f.state.acceptDiscordMessage({ id: '602', channelId: f.binding.channelId, guildId: f.binding.guildId,
    authorId: '900', isBot: false, content: 'Unrelated dispatch' }).accepted, true);
  assert.equal(f.state.claimDispatch('602').claimed, true);
  const unknown = await f.archive({ deliveryWaitMs: 0 });
  assert.deepEqual(unknown.delivery.replies, [{ messageId: '600', state: MESSAGE_STATES.REPLY_UNKNOWN }]);
  assert.equal(unknown.archived, null);
  assert.equal(unknown.reason, 'delivery_pending');
  assert.match(unknown.message, /reply_unknown.*late Discord receipt/);
  assert.equal((await replyStatus(t, f, '600')).state, MESSAGE_STATES.REPLY_UNKNOWN);
  assert.deepEqual(f.effects, []);
  const unrelated = () => ['601', '602'].map(id => f.state.getMessage(id));
  const otherReceipts = () => f.state.db.prepare("SELECT * FROM receipts WHERE discord_id IS NOT '600' ORDER BY id").all();
  const before = unrelated();
  const receipts = otherReceipts();
  const command = /\x60(discord-surface recover[^\x60]+)\x60/.exec(unknown.message)?.[1] ??
    /\bevidence-backed (discord-surface recover)\./.exec(unknown.message)?.[1];
  const replay = runPrintedCommand(command, f.dir);
  assert.equal(f.state.getMessage('602').state, MESSAGE_STATES.DISPATCHING);
  assert.deepEqual(unrelated(), before);
  assert.deepEqual(otherReceipts(), receipts);
  assert.equal(replay.exit, 0, replay.error);
  assert.equal(replay.output.id, message.id);
  assert.match(unknown.message, /If you confirm Discord did not post any uncertain part of a reply/);
  assert.match(unknown.message, /Otherwise, ask the operator/);
  const ready = f.state.getMessage(message.id);
  assert.equal(ready.state, MESSAGE_STATES.REPLY_READY);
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

test('R2 explains a reply that reopens the thread after the delivery wait expires', { timeout: 5000 }, async t => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  f.hooks.archive = async () => {
    now = 5100;
    await f.reply(f.queueReply('600'));
  };
  const result = await f.archive();
  assert.equal(result.archived, null);
  assert.equal(f.thread.archived, false);
  assert.deepEqual(f.effects, ['archive', 'reply']);
  assert.deepEqual(result.delivery, { waited: false, replies: [], postPending: false });
  assert.equal(result.reason, 'delivery_changed');
  assert.equal(result.message, 'Delivery changed during the close. The thread may be open again. Retry discord-surface thread-archive after checking the thread.');
  assert.deepEqual(f.printed, [result]);
});

test('R1 refuses a close when an in-flight paused intake receipt reopens the thread', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.state.setBindingReadiness(f.binding.channelId, READINESS.PENDING, 'paused for receipt', f.binding);
  const { accepted } = f.state.acceptDiscordMessage({ id: '600', channelId: f.thread.id, guildId: f.binding.guildId,
    authorId: '900', isBot: false, content: 'Close this' });
  assert.equal(accepted, true);
  const allowReceipt = Promise.withResolvers();
  let receiptPayload;
  const { issueTransportReceipt } = createTransportReceiptDelivery({ state: f.state, sendTransportReceipt: async (_message, payload) => {
    receiptPayload = payload;
    await allowReceipt.promise;
    f.effects.push('receipt');
    f.thread.archived = false;
    return { id: '703' };
  } });
  const receipt = issueTransportReceipt({ id: '600' });
  f.hooks.archive = () => {
    allowReceipt.resolve();
    return receipt;
  };
  try {
    assert.equal(receiptPayload?.reaction, null);
    const result = await f.archive();
    assert.equal((await receipt).outcome.receiptMessageId, '703');
    assert.equal(f.thread.archived, false);
    assert.equal(result.archived, null);
    assert.equal(result.reason, 'thread_not_archived');
    assert.equal(result.message, 'Discord reported the thread open after the archive request. Retry discord-surface thread-archive after checking the thread.');
    assert.deepEqual(result.delivery, { waited: false, replies: [], postPending: false });
    assert.deepEqual(f.effects, ['archive', 'receipt']);
    assert.deepEqual(f.fetches, [{ force: true }, { force: true }]);
    assert.equal(f.state.db.prepare('SELECT COUNT(*) AS total FROM receipts WHERE kind=?')
      .get(TICKET_THREAD_RECEIPT_KINDS.ARCHIVED).total, 0);
  } finally {
    allowReceipt.resolve();
    await receipt;
  }
});

test('R1/R4 a reply during the confirmation read forces another close', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.hooks.fetch = async () => {
    if (f.fetches.length === 2) await f.reply(f.queueReply('600'));
  };
  const result = await f.archive();
  assert.deepEqual(f.effects, ['archive', 'reply', 'archive']);
  assert.equal(f.thread.archived, true);
  assert.equal(result.archived, true);
  assert.deepEqual(f.fetches, Array.from({ length: 4 }, () => ({ force: true })));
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
  assert.match(section, /five seconds[^.]*owed delivery/i);
  assert.match(section, /30 seconds[^.]*Discord/);
  assert.match(section, /`reply_unknown`[^.]*late Discord receipt/);
  assert.match(section, /`recover --message-id ORIGINAL_MESSAGE_ID\b/);
  assert.match(section, /evidence, ask the operator/);
  assert.match(section, /New messages or posts after the close can reopen the thread/);
  assert.equal((await replyStatus(t, f, '600')).delivered, false);
});
