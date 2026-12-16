'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./issue-thread-fixture');
const { listSetAsideMessages } = require('../src/state/unreadable-message');

test('a reconciliation pass clears only the repaired rows it sees and logs each clearance once', { timeout: 3000 }, async t => {
  const f = fixture(t);
  f.ready('2000');
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  for (const id of ['2001', '2002', '2003']) {
    const event = f.message(id);
    assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
    f.state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(id);
    assert.equal((await f.gateway.consumer.intakeMessage(event)).reason, 'stored-message-unreadable');
  }
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id IN ('2001', '2003')").run();

  for (let run = 0; run < 2; run++) {
    await f.gateway.reconcilePending(undefined, { messageIds: ['2001', '2002'], readyOnly: true });
  }
  assert.deepEqual(listSetAsideMessages(f.state).map(message => message.messageId), ['2002', '2003']);
  assert.deepEqual(logs.filter(line => line.startsWith('Cleared set-aside message')), [
    'Cleared set-aside message 2001 in channel 2000: stored row is readable'
  ]);
});
