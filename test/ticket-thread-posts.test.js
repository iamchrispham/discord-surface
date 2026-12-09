const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MESSAGE_STATES } = require('../src/state');
const { directPost } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { agentFixture, response } = require('./direct-post-fixture');

function recorder() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ channelId: decodeURIComponent(url.split('/channels/')[1].split('/')[0]), body: JSON.parse(options.body) });
    return response(`sent-${calls.length}`);
  };
  return { calls, fetchImpl };
}

function insertInbound(f, id, deliveryChannelId) {
  const binding = f.state.getBinding('101');
  const timestamp = new Date().toISOString();
  f.state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, attachments,
    provider, native_id, workspace, endpoint, conductor_id, repo_key, generation, state, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, binding.guildId, binding.channelId, deliveryChannelId, '900', 'operator question', '[]', binding.provider, binding.nativeId,
    binding.workspace, binding.endpoint, binding.conductorId, binding.repoKey, binding.generation, MESSAGE_STATES.REPLIED, timestamp, timestamp);
}

function post(f, sent, extra) {
  return directPost({ db: f.state.dbPath, 'state-dir': f.dir, 'native-id': f.nativeId, generation: '1', 'channel-id': '101',
    'text-file': f.textFile, ...extra }, null, false, { fetchImpl: sent.fetchImpl, print() {} });
}

test('the post command delivers into an enrolled ticket thread with --thread-id', async t => {
  const f = agentFixture(t);
  fs.writeFileSync(f.textFile, 'ticket progress');
  const sent = recorder();
  const inThread = await post(f, sent, { 'dedupe-key': 'thread-post', 'thread-id': '103' });
  assert.equal(inThread.status, 'sent');
  assert.equal(inThread.channelId, '103');
  const inParent = await post(f, sent, { 'dedupe-key': 'parent-post' });
  assert.equal(inParent.status, 'sent');
  assert.deepEqual(sent.calls.map(call => call.channelId), ['103', '101']);
});

test('a thread just opened accepts a post before the Gateway finishes its recovery', async t => {
  const f = agentFixture(t);
  fs.writeFileSync(f.textFile, 'first ticket note');
  f.state.enrollThread({ threadId: '104', parentChannelId: '101', guildId: '100', adoptionCutoff: '104' }, f.state.getBinding('101'));
  assert.equal(f.state.getMessageRoute('104').ready, false);
  const sent = recorder();
  const result = await post(f, sent, { 'dedupe-key': 'pending-thread-post', 'thread-id': '104' });
  assert.equal(result.status, 'sent');
  assert.deepEqual(sent.calls.map(call => call.channelId), ['104']);
});

test('a resumed file post keeps the thread it was prepared for', async t => {
  const f = agentFixture(t);
  fs.writeFileSync(f.textFile, 'ticket file');
  const attachment = path.join(f.dir, 'note.txt');
  fs.writeFileSync(attachment, 'payload');
  const channels = [];
  const fetchImpl = async url => { channels.push(decodeURIComponent(url.split('/channels/')[1].split('/')[0])); return response(`file-${channels.length}`); };
  const base = { state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1, dedupeKey: 'thread-file', fetchImpl };
  const interrupted = new AbortController();
  interrupted.abort();
  const first = await runDirectPost({ ...base, textFile: f.textFile, attachmentFile: attachment, threadId: '103', signal: interrupted.signal });
  assert.equal(first.status, 'not_sent');
  await assert.rejects(runDirectPost({ ...base, resume: true, threadId: '101' }), /immutable threadId/);
  const resumed = await runDirectPost({ ...base, resume: true });
  assert.equal(resumed.status, 'sent');
  assert.deepEqual(channels, ['103']);
});

test('a reply to a message received in the thread stays in the thread', async t => {
  const f = agentFixture(t);
  fs.writeFileSync(f.textFile, 'answer in the thread');
  insertInbound(f, '7001', '103');
  insertInbound(f, '7002', '101');
  const sent = recorder();
  const threadReply = await post(f, sent, { 'dedupe-key': 'thread-reply', 'in-reply-to': '7001' });
  assert.equal(threadReply.status, 'sent');
  const parentReply = await post(f, sent, { 'dedupe-key': 'parent-reply', 'in-reply-to': '7002' });
  assert.equal(parentReply.status, 'sent');
  assert.deepEqual(sent.calls.map(call => [call.channelId, call.body.message_reference]), [
    ['103', { message_id: '7001', channel_id: '103', fail_if_not_exists: true }],
    ['101', { message_id: '7002', channel_id: '101', fail_if_not_exists: true }]
  ]);
});

test('a thread post refuses a thread outside the binding and a reply from another channel', async t => {
  const f = agentFixture(t);
  fs.writeFileSync(f.textFile, 'misdirected');
  insertInbound(f, '7003', '101');
  const sent = recorder();
  await assert.rejects(post(f, sent, { 'dedupe-key': 'unknown-thread', 'thread-id': '999' }), /not actively enrolled/);
  await assert.rejects(post(f, sent, { 'dedupe-key': 'crossed-reply', 'thread-id': '103', 'in-reply-to': '7003' }), /replied message/);
  assert.deepEqual(sent.calls, []);
});
