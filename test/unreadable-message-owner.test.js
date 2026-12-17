'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { fixture } = require('./issue-thread-fixture');
const { SurfaceState } = require('../src/state');
const { readMessageForWork, listSetAsideMessages, logSetAsideMessage } = require('../src/state/unreadable-message');

test('strict message reads are inventoried before they can enter a shared processing path', () => {
  const root = path.resolve(__dirname, '../src');
  const reads = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(js|ts)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const count = fs.readFileSync(file, 'utf8').match(/\.\s*getMessage\s*\(/g)?.length;
    if (count) reads[path.relative(root, file)] = count;
  }
  assert.deepEqual(reads, {
    'acknowledgment/receipts.ts': 2,
    'acknowledgment/watch.ts': 1,
    'claude-channel.ts': 1,
    'claude-monitor.js': 2,
    'claude/default-mcp.ts': 1,
    'cli.js': 1,
    'cli/claude-submitted-reoffer.js': 1,
    'cli/native-completion-commands.js': 1,
    'courier-guard.js': 1,
    'discord.js': 2,
    'discord/courier-pickup-deadline.js': 1,
    'discord/decision.ts': 1,
    'discord/lifecycle.js': 1,
    // The launch hold reads only the row's state, and a row it cannot read stays held.
    'discord/not-submitted-follow-up.js': 4,
    'discord/outbound-delivery.js': 3,
    'discord/owner-admission.js': 1,
    'discord/reply-delivery.js': 6,
    'discord/surface-consumer.js': 1,
    'discord/transport-receipts.js': 4,
    'liaison.js': 2,
    // Root and custody checks share the strict read in loadOwner.
    // The shared SQL reads only submitted IDs and does not decode stored messages.
    'native.ts': 10,
    'native/observation.ts': 1,
    'peer/result.js': 1,
    'state.js': 1,
    'state/agent-completion.ts': 2,
    'state/agent-request-withdrawal.ts': 2,
    'state/courier-route/attempt.ts': 2,
    'state/courier-route/forward.ts': 1,
    'state/courier-route/input.ts': 1,
    'state/courier-route/recovery.ts': 6,
    'state/interaction.ts': 3,
    'state/message-dispatch.js': 18,
    'state/message-intake.js': 1,
    'state/message-read.js': 2,
    'state/message-recovery.js': 4,
    'state/native-reply-file.ts': 2,
    // The pickup overdue check logs a row it cannot read and goes on to the next message.
    'state/pickup-overdue.js': 1,
    'state/reply-lifecycle.js': 15,
    'state/transport-receipts.js': 6,
    'state/unreadable-message.js': 1,
    'state/watcher-notice.ts': 2
  });
});

test('an unreadable row remains intact and gets one bounded record across store handles', async t => {
  const f = fixture(t);
  f.ready('2000');
  const id = '2001';
  await f.gateway.consumer.intakeMessage(f.message(id));
  const original = f.state.getMessage(id);
  f.state.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?')
    .run(JSON.stringify([{ filename: 'a'.repeat(1500) }]), id);
  const broken = f.state.db.prepare('SELECT * FROM messages WHERE discord_id=?').get(id);

  const errorText = 'decoder refused: ' + 'x'.repeat(500);
  const { StateCorruptError } = require('../src/state/errors');
  const firstRead = t.mock.method(f.state, 'getMessage', () => { throw new StateCorruptError(errorText); });
  const first = f.state.transaction(() => readMessageForWork(f.state, id, { offeredChannelId: '2000' }));
  firstRead.mock.restore();
  assert.equal(first.setAside, true);
  assert.deepEqual(first.newSetAside, { messageId: id, channelId: '2000', reason: errorText.slice(0, 256),
    recordedAt: first.newSetAside.recordedAt });
  assert.ok(Number.isFinite(Date.parse(first.newSetAside.recordedAt)));

  const other = new SurfaceState(path.join(f.dir, 'surface.sqlite'));
  try {
    const again = readMessageForWork(other, id, { offeredChannelId: '2000' });
    assert.deepEqual(again, { message: null, setAside: true });
    const lines = [];
    for (const result of [first, again]) logSetAsideMessage(result, line => lines.push(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /2001 in channel 2000/);
    assert.deepEqual(listSetAsideMessages(other), [first.newSetAside]);
    assert.deepEqual(other.db.prepare('SELECT * FROM messages WHERE discord_id=?').get(id), broken);

    other.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?').run('[]', id);
    assert.deepEqual(readMessageForWork(other, id).message, original);
    assert.equal(listSetAsideMessages(other).length, 1);
    readMessageForWork(other, id, { offeredChannelId: 'other' });
    assert.equal(listSetAsideMessages(other).length, 1);
    readMessageForWork(other, id, { offeredChannelId: '2000' });
    assert.deepEqual(listSetAsideMessages(other), []);
  } finally { other.close(); }
});

test('only a stored row that the decoder refuses is set aside, and writes roll back with intake', async t => {
  const f = fixture(t);
  f.ready('2000');
  await f.gateway.consumer.intakeMessage(f.message('2001'));
  assert.deepEqual(readMessageForWork(f.state, 'missing'), { message: null });
  const lockFailure = new Error('fixture store busy');
  const read = t.mock.method(f.state, 'getMessage', () => { throw lockFailure; });
  assert.throws(() => readMessageForWork(f.state, '2001'), error => error === lockFailure);
  read.mock.restore();
  f.state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id='2001'").run();
  assert.throws(() => f.state.transaction(() => {
    assert.equal(readMessageForWork(f.state, '2001').setAside, true);
    throw lockFailure;
  }), error => error === lockFailure);
  assert.deepEqual(listSetAsideMessages(f.state), []);
});
