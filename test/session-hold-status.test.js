'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { MESSAGE_STATES } = require('../src/state');
const { main } = require('../src/cli');
const { fixture } = require('./issue-thread-fixture');

function accept(f, id, channelId) {
  const result = f.state.acceptDiscordMessage({
    id, channelId, guildId: 'guild', authorId: 'operator', content: 'private message content', isBot: false
  }, { ready: true });
  assert.equal(result.accepted, true);
  return f.state.getMessage(id);
}

function addThread(f, threadId, reason) {
  f.state.enrollThread({ threadId, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: '0' });
  f.state.setThreadBaseline(threadId, null);
  f.state.markThreadBoundary(threadId, 'ready');
  return () => f.state.markThreadBoundary(threadId, reason, 'fixture hold');
}

function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function status(t, f) {
  const before = hash(f.state.dbPath);
  const original = process.stdout.write;
  const argv = process.argv;
  const chunks = [];
  const stdout = t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (typeof chunk === 'string' && chunk.startsWith('{\n  "config":')) {
      chunks.push(chunk);
      return true;
    }
    return original.call(this, chunk, ...args);
  });
  try {
    process.argv = [process.execPath, 'src/cli.js', 'status', '--state-dir', f.dir, '--db', f.state.dbPath];
    await main();
  } finally {
    process.argv = argv;
    stdout.mock.restore();
  }
  assert.equal(hash(f.state.dbPath), before);
  assert.equal(chunks.length, 1);
  const { heldSessions } = JSON.parse(chunks[0]);
  assert.equal(JSON.stringify(heldSessions).includes('private message content'), false);
  return heldSessions;
}

for (const count of [2, 3, 10]) {
  test(`status reports each of ${count} held threads with its own waiting count`, async t => {
    const f = fixture(t);
    const expected = [];
    for (let index = 0; index < count; index++) {
      const threadId = String(2000 + index * 1000);
      const boundary = ['gap', 'unavailable', 'pending'][index % 3];
      const hold = addThread(f, threadId, boundary);
      const blocker = accept(f, String(101 + index), threadId);
      for (let waiter = 0; waiter <= index; waiter++) accept(f, String(1000 + index * 10 + waiter), threadId);
      hold();
      expected.push({
        provider: blocker.provider, nativeId: blocker.nativeId, generation: blocker.generation,
        messageId: blocker.id, channelId: f.parent.id, deliveryChannelId: threadId,
        reason: 'thread_not_ready', threadState: boundary, since: blocker.createdAt,
        endsWith: boundary === 'pending' ? 'automatic' : `recover --intake-channel-id ${threadId}`,
        waiting: index + 1
      });
    }
    assert.deepEqual(await status(t, f), expected);
  });
}

test('status shows thread and session holds without counting a mixed-scope waiter twice', async t => {
  const f = fixture(t);
  const threadId = '2000';
  const hold = addThread(f, threadId, 'gap');
  const thread = accept(f, '101', threadId);
  accept(f, '102', threadId);
  accept(f, '103', f.parent.id);
  assert.equal(f.state.claimDispatch('103').claimed, true);
  f.state.markUncertain('103', new Error('transport did not confirm'));
  const uncertain = f.state.getMessage('103');
  accept(f, '104', threadId);
  accept(f, '105', f.parent.id);
  hold();
  assert.deepEqual(await status(t, f), [
    {
      provider: thread.provider, nativeId: thread.nativeId, generation: thread.generation,
      messageId: '101', channelId: f.parent.id, deliveryChannelId: threadId,
      reason: 'thread_not_ready', threadState: 'gap', since: thread.createdAt,
      endsWith: 'recover --intake-channel-id 2000', waiting: 1
    },
    {
      provider: uncertain.provider, nativeId: uncertain.nativeId, generation: uncertain.generation,
      messageId: '103', channelId: f.parent.id, deliveryChannelId: f.parent.id,
      reason: 'uncertain_delivery', since: uncertain.updatedAt,
      endsWith: 'recover --message-id 103 --resolution <submitted|not_submitted|hold_released>', waiting: 2
    }
  ]);
});
