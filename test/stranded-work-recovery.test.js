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

test('hand-off work running when the Gateway stops is not run again after it starts in the same process', async t => {
  const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');
  const { fixture } = require('./helpers/intake-recovery-fixture');
  const f = fixture(t);
  await f.gateway.start(f.secret);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  let runs = 0;
  let reject;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    f.gateway.recoveryHandoff.retry('live intake 1000', () => {
      runs += 1;
      return new Promise((resolve, fail) => { reject = fail; });
    });
    t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
    assert.equal(runs, 1);
    t.mock.timers.reset();
    await f.gateway.stop();
    await f.gateway.start(f.secret);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    reject(new Error('database is locked'));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(HANDOFF_MAX_DELAY_MS * 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs, 1);
    assert.ok(lines.includes('recovery hand-off for live intake 1000 failed: database is locked'), lines.join('\n'));
  } finally {
    t.mock.timers.reset();
  }
  await f.gateway.recoveryHandoff.idle();
});

// A second connection holds the write lock, so reads still work and writes fail at once.
function writeLock(t, state) {
  const { DatabaseSync } = require('node:sqlite');
  const locker = new DatabaseSync(state.db.prepare('PRAGMA database_list').get().file);
  let held = false;
  const release = () => {
    if (!held) return;
    held = false;
    locker.exec('ROLLBACK');
    state.db.exec('PRAGMA busy_timeout = 5000');
  };
  t.after(() => { release(); locker.close(); });
  return {
    hold() {
      state.db.exec('PRAGMA busy_timeout = 0');
      locker.exec('BEGIN IMMEDIATE');
      held = true;
    },
    release
  };
}

async function until(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  return condition();
}

async function startedFixture(t) {
  const { fixture } = require('./helpers/intake-recovery-fixture');
  const f = fixture(t);
  await f.gateway.start(f.secret);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.enableDelivery();
  return { f, lines };
}

const attachmentFailure = () => Object.assign(new Error('attachment intake failed'), { recoveryKind: 'agent-attachment' });

test('a live message whose intake write meets a held write lock is taken in once the lock clears', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  const lock = writeLock(t, f.state);
  lock.hold();
  f.gateway.boundMessage(message);
  await Promise.allSettled([...f.gateway.inFlight]);
  lock.release();
  assert.ok(lines.includes('message handling failed: database is locked'), lines.join('\n'));
  assert.equal(await until(() => Boolean(f.state.getMessage('101')), 10_000), true, lines.join('\n'));
});

test('live attachment recovery whose intake reconciliation fails runs again and releases the channel', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  const lock = writeLock(t, f.state);
  const reconcileIntake = f.state.reconcileIntake;
  const reconciles = [];
  f.state.reconcileIntake = function (...args) {
    try {
      const result = reconcileIntake.apply(this, args);
      reconciles.push('reconciled');
      return result;
    } catch (error) {
      reconciles.push(error.message);
      throw error;
    }
  };
  await f.gateway.recordLiveAttachmentGap(message, f.state.getBinding('1000'), attachmentFailure());
  lock.hold();
  await new Promise(resolve => setImmediate(resolve));
  lock.release();
  const released = await until(() => !f.gateway.attachmentIntakeBlockedChannels.has('1000'), 10_000);
  assert.deepEqual({ released, reconciles }, { released: true, reconciles: ['database is locked', 'reconciled'] }, lines.join('\n'));
  assert.ok(f.state.getMessage('101'));
});

test('thread attachment recovery whose intake reconciliation fails runs again and closes the thread gap', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('102', '2000');
  f.history.set('2000', [message]);
  const lock = writeLock(t, f.state);
  await f.gateway.recordLiveAttachmentGap(message, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(f.state.getThreadEnrollment('2000').state, 'gap');
  lock.hold();
  await new Promise(resolve => setImmediate(resolve));
  lock.release();
  assert.equal(await until(() => f.state.getThreadEnrollment('2000').state === 'ready', 10_000), true, lines.join('\n'));
  assert.ok(f.state.getMessage('102'));
});

function seedLegacyParentRequest(state, id) {
  const { encodeAgentMessage, KINDS } = require('../src/agent-message');
  const binding = state.getBinding('1000');
  const target = { guildId: '100', channelId: '1000', provider: 'codex', nativeId: binding.nativeId, generation: binding.generation };
  const source = { guildId: '100', channelId: '3000', provider: 'claude', nativeId: '22222222-2222-2222-2222-222222222222', generation: 1 };
  const packet = { id: `request-${id}`, kind: KINDS.REQUEST, source, target, replyTo: null, text: 'Pending request.' };
  const now = new Date().toISOString();
  state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, attachments, provider,
    native_id, workspace, endpoint, conductor_id, repo_key, generation, state, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, 'guild', '1000', '1000', '901', encodeAgentMessage(packet, 'legacy-token'), '[]',
    binding.provider, binding.nativeId, binding.workspace, binding.endpoint, binding.conductorId, binding.repoKey, binding.generation, 'accepted', now, now);
  state.receipt(id, 'agent-message', { packet, authorId: '901' });
}

test('a legacy parent reconciliation whose pass fails queues its channels again and runs once more', { timeout: 30_000 }, async t => {
  const { f } = await startedFixture(t);
  seedLegacyParentRequest(f.state, '8102');
  const reconcilePending = f.gateway.reconcilePending;
  const passes = [];
  // The pass itself is simulated: only its rejection is under test.
  f.gateway.reconcilePending = function (before, options) {
    if (!options?.messageIds) return reconcilePending.call(this, before, options);
    passes.push([...options.messageIds]);
    return passes.length === 1 ? Promise.reject(new Error('database is locked')) : Promise.resolve([]);
  };
  f.gateway.queueLegacyParentReconciliation('1000', '2000');
  await until(() => passes.length >= 2, 5_000);
  assert.deepEqual({ passes, queued: [...(f.gateway.pendingLegacyParentRecoveryChannels || [])] },
    { passes: [['8102'], ['8102']], queued: [] });
});

// Wraps recovery passes for one reason so the pass numbered `failingPass` runs under a held write lock.
function failOnePass(t, f, reason, failingPass) {
  const lock = writeLock(t, f.state);
  const recoverInbound = f.gateway.recoverInbound;
  const passes = { count: 0 };
  f.gateway.recoverInbound = async function (signal, passReason, ...rest) {
    if (passReason !== reason) return recoverInbound.call(this, signal, passReason, ...rest);
    passes.count += 1;
    if (passes.count !== failingPass) return recoverInbound.call(this, signal, passReason, ...rest);
    lock.hold();
    try { return await recoverInbound.call(this, signal, passReason, ...rest); }
    finally { lock.release(); }
  };
  return passes;
}

test('an intake boundary retry whose pass fails on a held write lock runs again and takes the message in', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  const passes = failOnePass(t, f, 'boundary probe', 2);
  // An expired deadline on a ready channel schedules the scoped boundary retry, which is pass 2.
  await f.gateway.recoverInbound(new AbortController().signal, 'boundary probe', f.gateway.lifecycleEpoch, ['1000'], Date.now() - 1);
  const intaken = await until(() => Boolean(f.state.getMessage('101')), 10_000);
  assert.deepEqual({ intaken, passes: passes.count }, { intaken: true, passes: 3 }, lines.join('\n'));
});

test('a readiness retry whose pass fails on a held write lock runs again and takes the message in', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.state.markIntakeBoundary('1000', 'pending', 'readiness probe', null, null, f.state.getBinding('1000'));
  const setBindingReadiness = f.state.setBindingReadiness;
  let refused = false;
  // A concurrent writer wins the readiness write once, so the pass queues its own scoped retry, which is pass 2.
  f.state.setBindingReadiness = function (channelId, readiness, ...rest) {
    if (!refused && readiness === 'recovering') {
      refused = true;
      return null;
    }
    return setBindingReadiness.call(this, channelId, readiness, ...rest);
  };
  const passes = failOnePass(t, f, 'readiness probe', 2);
  await f.gateway.recoverTransport('readiness probe', f.gateway.lifecycleEpoch, ['1000']);
  const intaken = await until(() => Boolean(f.state.getMessage('101')), 10_000);
  assert.deepEqual({ intaken, passes: passes.count }, { intaken: true, passes: 3 }, lines.join('\n'));
});
