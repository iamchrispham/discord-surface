'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const helper = path.join(__dirname, 'helpers', 'stranded-work-database-error.cjs');

function runScenario(name) {
  const child = spawnSync(process.execPath, [helper, name], { encoding: 'utf8', timeout: 45_000 });
  const line = child.stdout.trim().split('\n').pop() || '{}';
  return { status: child.status, stderr: child.stderr, result: JSON.parse(line) };
}

test('a reply posted while the database is locked is settled once the lock clears, without a restart', { timeout: 60_000 }, () => {
  const { status, stderr, result } = runScenario('unrecorded-reply');
  assert.equal(status, 0, stderr);
  assert.equal(result.recorded, 'unrecorded: database is locked');
  assert.ok(result.lines.includes('reply delivery abort callback failed: database is locked'), result.lines.join('\n'));
  // A restart marks a reply it cannot account for as unknown, which releases the owner's later messages.
  assert.equal(result.state, 'reply_unknown');
});

test('a reply still sending when a disconnect finds the database locked is settled once the lock clears', { timeout: 60_000 }, () => {
  const { status, stderr, result } = runScenario('unsettled-reply');
  assert.equal(status, 0, stderr);
  assert.equal(result.recorded, 'still sending');
  assert.ok(result.lines.includes('reply delivery abort callback failed: database is locked'), result.lines.join('\n'));
  assert.equal(result.state, 'reply_unknown');
});

test('a reply posted while the database is locked is settled without a disconnect or a restart', { timeout: 60_000 }, () => {
  const { status, stderr, result } = runScenario('unrecorded-reply-without-disconnect');
  assert.equal(status, 0, stderr);
  assert.equal(result.recorded, 'unrecorded: database is locked');
  assert.equal(result.state, 'reply_unknown');
});

test('a live message the listener dropped on a locked database is recovered from history without a reconnect', { timeout: 60_000 }, () => {
  const { status, stderr, result } = runScenario('dropped-message');
  assert.equal(status, 0, stderr);
  assert.equal(result.ready, true);
  assert.ok(result.lines.includes('Discord message callback failed: database is locked'), result.lines.join('\n'));
  assert.equal(result.intaken, true);
});

test('a catch-up whose recovery pass fails on a locked database runs again and takes the message in', { timeout: 60_000 }, () => {
  const { status, stderr, result } = runScenario('dropped-message-catch-up-fails-once');
  assert.equal(status, 0, stderr);
  assert.equal(result.failedPasses, 1);
  assert.equal(result.intaken, true, result.lines.join('\n'));
});

test('a legacy parent reconciliation whose read fails keeps its channels queued and runs once the lock clears', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { fixture } = require('./helpers/intake-recovery-fixture');
  const f = fixture(t);
  await f.gateway.start(f.secret);
  f.gateway.logger = () => {};
  const locker = new DatabaseSync(f.state.db.prepare('PRAGMA database_list').get().file);
  t.after(() => locker.close());
  f.state.db.exec('PRAGMA busy_timeout = 0');
  locker.exec('BEGIN EXCLUSIVE');
  f.gateway.queueLegacyParentReconciliation('1000', '2000');
  await new Promise(resolve => setImmediate(resolve));
  const queuedWhileLocked = [...(f.gateway.pendingLegacyParentRecoveryChannels || [])];
  locker.exec('ROLLBACK');
  f.state.db.exec('PRAGMA busy_timeout = 5000');
  await f.gateway.recoveryHandoff?.idle();
  const queuedAfter = [...(f.gateway.pendingLegacyParentRecoveryChannels || [])];
  assert.deepEqual({ queuedWhileLocked, queuedAfter }, { queuedWhileLocked: ['1000'], queuedAfter: [] });
});
