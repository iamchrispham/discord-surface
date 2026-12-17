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

async function statusText(t, f, ...flags) {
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
    process.argv = [process.execPath, 'src/cli.js', 'status', ...flags, '--state-dir', f.dir, '--db', f.state.dbPath];
    await main();
  } finally {
    process.argv = argv;
    stdout.mock.restore();
  }
  assert.equal(hash(f.state.dbPath), before);
  assert.equal(chunks.length, 1);
  return chunks[0];
}

async function status(t, f) {
  const { heldSessions } = JSON.parse(await statusText(t, f));
  assert.equal(JSON.stringify(heldSessions).includes('private message content'), false);
  return heldSessions;
}

function storeFlags(f) {
  return ` --state-dir='${f.dir}' --db='${f.state.dbPath}'`;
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
        endsWith: boundary === 'pending' ? 'automatic' : `discord-surface recover --intake-channel-id ${threadId}${storeFlags(f)}`,
        waiting: index + 1
      });
    }
    assert.deepEqual(await status(t, f), expected);
  });
}

test('status modes preserve the main hold output and show empty refused-message counts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  const f = fixture(t, {}, { workspace: '/status-fixture' });
  f.state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: '/status-fixture/unused.secret' });
  const hold = addThread(f, f.child.id, 'gap');
  accept(f, '101', f.child.id);
  accept(f, '102', f.child.id);
  accept(f, '103', f.parent.id);
  hold();

  // SHA-256 of both commands on main with this same deterministic store.
  for (const [flags, expected] of [
    [[], 'eb1287a361c05b8ddc915f2bdff0302b01feed1db55735245d64b0f871231c11'],
    [['--all'], '8bfbbf2927312dd7afe688a5414495f168c65fa353fd8d1a5ce61bd4f96bc9b4']
  ]) {
    const output = await statusText(t, f, ...flags);
    const rendered = JSON.parse(output);
    assert.equal(output, `${JSON.stringify(rendered, null, 2)}\n`);
    assert.deepEqual(rendered.readiness.keptRefusedMessages, { threads: [], total: 0, limits: { thread: 1000, store: 5000 } });
    assert.deepEqual(rendered.setAsideMessages, { count: 0, messages: [] });
    delete rendered.readiness.keptRefusedMessages;
    delete rendered.setAsideMessages;
    const hold = rendered.heldSessions[0];
    const recover = `recover --intake-channel-id ${f.child.id}`;
    assert.equal(hold.endsWith, `discord-surface ${recover}${storeFlags(f)}`);
    hold.endsWith = recover;
    const legacy = `${JSON.stringify(rendered, null, 2)}\n`;
    assert.equal(createHash('sha256').update(legacy).digest('hex'), expected, `status ${flags.join(' ')} hold output changed`);
  }
});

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
      endsWith: `discord-surface recover --intake-channel-id 2000${storeFlags(f)}`, waiting: 1
    },
    {
      provider: uncertain.provider, nativeId: uncertain.nativeId, generation: uncertain.generation,
      messageId: '103', channelId: f.parent.id, deliveryChannelId: f.parent.id,
      reason: 'uncertain_delivery', since: uncertain.updatedAt,
      endsWith: `discord-surface recover --message-id 103 --resolution <submitted|not_submitted|hold_released>${storeFlags(f)}`, waiting: 2
    }
  ]);
});
