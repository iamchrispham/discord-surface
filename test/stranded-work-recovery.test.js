'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');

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

test('hand-off work running when the Gateway stops stays stopped when a new Gateway starts in the same process', async t => {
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
    await f.reopen();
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

function seedLegacyParentRequest(state, id, { storedTarget = true } = {}) {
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
  state.receipt(id, 'agent-message', { packet: storedTarget ? packet : { ...packet, target: undefined }, authorId: '901' });
}

test('a legacy parent reconciliation sets aside a held request with no target and dispatches the others', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  for (const id of ['8101', '8102', '8103']) seedLegacyParentRequest(f.state, id, { storedTarget: id !== '8102' });
  const stored = () => f.state.db.prepare("SELECT * FROM messages WHERE discord_id='8102'").get();
  const held = stored();
  const reconcilePending = f.gateway.reconcilePending;
  let pass = null;
  f.gateway.reconcilePending = function (before, options) {
    const run = reconcilePending.call(this, before, options);
    if (options?.messageIds) pass = run;
    return run;
  };
  f.gateway.queueLegacyParentReconciliation('1000', '2000');
  // The pass is scheduled as a microtask, so it has started or thrown by the next macrotask.
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(pass, `parent reconciliation started no pass: ${lines.join('\n')}`);
  await pass;
  await f.gateway.consumer.waitForNativeWork();
  assert.deepEqual(f.dispatched.map(message => message.id).sort(), ['8101', '8103']);
  assert.deepEqual(stored(), held, 'the request with no target is left as it was');
  assert.deepEqual([...(f.gateway.pendingLegacyParentRecoveryChannels || [])], []);
});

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

const flush = () => new Promise(resolve => setImmediate(resolve));

async function flushUntil(condition, rounds = 200) {
  for (let round = 0; round < rounds && !condition(); round += 1) await flush();
  return condition();
}

// True when the hand-off has no rerun queued or running.
async function handoffIdle(handoff) {
  let idle = false;
  handoff.idle().then(() => { idle = true; });
  await flush();
  return idle;
}

// Fires the hand-off's first retry on the mock clock, then gives the rerun real timers for its own work.
async function runHandoff(t, gateway) {
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  t.mock.timers.reset();
  await gateway.recoveryHandoff.idle();
}

// Rejects the first call that `matches` picks with a locked-database error and passes every other call through.
function failOnce(owner, method, matches) {
  const original = owner[method];
  const calls = { failed: 0 };
  owner[method] = function (...args) {
    if (!calls.failed && matches(...args)) {
      calls.failed += 1;
      return Promise.reject(new Error('database is locked'));
    }
    return original.apply(this, args);
  };
  return calls;
}

test('a reconnect recovery whose reconciliation fails runs again and dispatches the message the disconnect missed', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.gateway.boundDisconnect(null, 1006);
  failOnce(f.gateway, 'reconcilePending', () => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.boundResume();
  assert.ok(lines.some(line => /^recovery hand-off for reconnect recovery \d+ failed: database is locked$/.test(line)), lines.join('\n'));
  assert.equal(f.dispatched.length, 0);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

async function checkThreadCustodyRetry(t, loggerThrows) {
  const { f, lines } = await startedFixture(t);
  if (loggerThrows) {
    f.gateway.logger = line => {
      lines.push(line);
      if (line.startsWith('Discord accepted custody recovery retry failed:')) throw new Error('injected diagnostic failure');
    };
  }
  const message = f.message('102', '2000');
  f.history.set('2000', [message]);
  assert.equal(f.state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false }).accepted, true);
  // The thread lookup outlives the pass deadline, and its late answer queues the message for a reconciliation retry.
  let answerLookup = null;
  const fetchChannel = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = function (id) {
    if (id === '2000' && !answerLookup) return new Promise(resolve => { answerLookup = () => resolve(f.channels.get(id)); });
    return fetchChannel.call(this, id);
  };
  failOnce(f.gateway, 'recoverTransport', reason => reason === 'accepted custody recovery retry');
  f.gateway.recoveryTimeoutMs = 50;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pass = f.gateway.reconcilePending();
  await flush();
  t.mock.timers.tick(50);
  await pass;
  answerLookup();
  const failed = 'Discord accepted custody recovery retry failed: database is locked';
  assert.equal(await flushUntil(() => lines.includes(failed)), true, lines.join('\n'));
  assert.equal(f.dispatched.length, 0);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => f.dispatched.length > 0), true, lines.join('\n'));
  assert.deepEqual(f.dispatched.map(message => message.id), ['102']);
}

test('a thread message held behind a custody recovery that rejects is recovered by the hand-off and dispatched', { timeout: 30_000 }, t => checkThreadCustodyRetry(t, false));
test('a thread message held behind a custody recovery that rejects is recovered by the hand-off and dispatched when reporting throws', { timeout: 30_000 }, t => checkThreadCustodyRetry(t, true));

async function checkAttachmentGapRetry(t, loggerThrows) {
  const { f, lines } = await startedFixture(t);
  if (loggerThrows) {
    f.gateway.logger = line => {
      lines.push(line);
      if (line.startsWith('live attachment recovery failed:')) throw new Error('injected diagnostic failure');
    };
  }
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  failOnce(f.gateway, 'recoverTransport', reason => reason === 'live-attachment-gap');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(message, f.state.getBinding('1000'), attachmentFailure());
  await flush();
  await flush();
  assert.ok(lines.includes('live attachment recovery failed: database is locked'), lines.join('\n'));
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), true);
  await runHandoff(t, f.gateway);
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), false, lines.join('\n'));
  assert.ok(f.state.getMessage('101'));
}

test('a live attachment gap recovery whose transport pass rejects runs again and releases the channel', { timeout: 30_000 }, t => checkAttachmentGapRetry(t, false));
test('a live attachment gap recovery whose transport pass rejects runs again and releases the channel when reporting throws', { timeout: 30_000 }, t => checkAttachmentGapRetry(t, true));

test('a live message whose attachment gap is recorded is left to the gap recovery and not caught up as well', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  const catchUps = [];
  f.gateway.catchUpLiveIntake = async caught => { catchUps.push(caught.id); };
  const handleMessage = f.gateway.consumer.handleMessage;
  let failures = 0;
  f.gateway.consumer.handleMessage = function (...args) {
    if (!failures++) return Promise.reject(attachmentFailure());
    return handleMessage.apply(this, args);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.gateway.boundMessage(message);
  await Promise.allSettled([...f.gateway.inFlight]);
  await runHandoff(t, f.gateway);
  const intaken = await flushUntil(() => Boolean(f.state.getMessage('101')));
  assert.deepEqual({ catchUps, intaken }, { catchUps: [], intaken: true }, lines.join('\n'));
});

test('a live message whose attachment gap cannot be recorded is caught up by the hand-off', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  const catchUps = [];
  f.gateway.catchUpLiveIntake = async caught => { catchUps.push(caught.id); };
  f.gateway.consumer.handleMessage = () => Promise.reject(attachmentFailure());
  failOnce(f.gateway, 'recordLiveAttachmentGap', () => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.gateway.boundMessage(message);
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.ok(lines.includes('live attachment gap recovery failed: database is locked'), lines.join('\n'));
  await runHandoff(t, f.gateway);
  assert.deepEqual(catchUps, ['101']);
});

test('a live attachment gap recovery whose history read fails runs again and dispatches the message held behind it', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const gapped = f.message('101', '1000');
  f.history.set('1000', [gapped]);
  f.fail({ kind: 'history', id: '1000', status: 503 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(gapped, f.state.getBinding('1000'), attachmentFailure());
  await flushUntil(() => lines.some(line => line.startsWith('live attachment recovery failed:')));
  f.fail(null);
  const held = f.message('102', '1000');
  f.history.set('1000', [gapped, held]);
  f.gateway.boundMessage(held);
  await Promise.allSettled([...f.gateway.inFlight]);
  assert.equal(f.dispatched.length, 0);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => f.dispatched.some(message => message.id === '102')), true, lines.join('\n'));
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), false);
  assert.ok(lines.some(line => line.startsWith('live attachment recovery failed:')), lines.join('\n'));
});

test('a live attachment gap recovery whose cursor write fails runs again and releases the channel', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  // The watermark is read as having no covered cursor, so the recovery writes one, and the first write fails.
  const reconcileIntake = f.state.reconcileIntake;
  f.state.reconcileIntake = function (...args) {
    const reconciled = reconcileIntake.apply(this, args);
    return reconciled && { ...reconciled, recovered_through_id: null };
  };
  const setIntakeBaseline = f.state.setIntakeBaseline;
  const cursorWrites = { failed: 0 };
  f.state.setIntakeBaseline = function (...args) {
    if (!cursorWrites.failed) {
      cursorWrites.failed += 1;
      throw new Error('database is locked');
    }
    return setIntakeBaseline.apply(this, args);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(message, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(await flushUntil(() => cursorWrites.failed === 1), true);
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), true);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => !f.gateway.attachmentIntakeBlockedChannels.has('1000')), true, lines.join('\n'));
  assert.ok(f.state.getMessage('101'));
});

test('a held channel whose attachment retry cannot record its gap is released by the hand-off', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  // The channel is held with this message waiting, as a recorded attachment gap leaves it.
  f.gateway.attachmentIntakeBlockedChannels.add('1000');
  f.gateway.attachmentIntakeRetryPendingChannels.add('1000');
  f.gateway.attachmentIntakeRetryMessages.set('1000', { message, binding: f.state.getBinding('1000') });
  const handleMessage = f.gateway.consumer.handleMessage;
  let attempts = 0;
  f.gateway.consumer.handleMessage = function (...args) {
    if (!attempts++) return Promise.reject(attachmentFailure());
    return handleMessage.apply(this, args);
  };
  failOnce(f.gateway, 'recordLiveAttachmentGap', () => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.gateway.releaseRecoveredAttachmentIntake('1000');
  const failed = 'recovery hand-off for live attachment release 1000 failed: database is locked ' +
    '(live attachment retry failed: attachment intake failed)';
  assert.equal(await flushUntil(() => lines.includes(failed)), true, lines.join('\n'));
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), true);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => !f.gateway.attachmentIntakeBlockedChannels.has('1000')), true, lines.join('\n'));
  assert.ok(f.state.getMessage('101'));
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

const unavailable = { kind: 'history', status: 503 };
const heldBy503 = boundary => boundary?.detail?.startsWith('Discord HTTP 503') === true;

function acceptThreadMessage(f) {
  const message = f.message('102', '2000');
  f.history.set('2000', [message]);
  assert.equal(f.state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false }).accepted, true);
}

test('a thread recovery retry whose history read gets a 503 runs again and dispatches the held message', { timeout: 30_000 }, async t => {
  const { recoverThread } = require('../src/discord/thread-enrollment');
  const { waitForRecoveryOperation } = require('../src/discord');
  const { f, lines } = await startedFixture(t);
  acceptThreadMessage(f);
  // A pass that reached its deadline before the thread lookup leaves the thread held for a retry pass.
  f.state.markThreadBoundary('2000', 'unavailable', 'Discord recovery deadline: prior pass expired', null, null, f.state.getBinding('1000'));
  f.fail({ ...unavailable, id: '2000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await recoverThread(f.gateway, f.boundary('2000'), new AbortController().signal, f.gateway.lifecycleEpoch,
    waitForRecoveryOperation, false, Date.now() - 1);
  assert.equal(await flushUntil(() => heldBy503(f.boundary('2000'))), true, lines.join('\n'));
  f.fail(null);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['102'], lines.join('\n'));
});

test('a thread recovery retry that rejects hands its failure text to the hand-off and runs again', { timeout: 30_000 }, async t => {
  const { recoverThread } = require('../src/discord/thread-enrollment');
  const { waitForRecoveryOperation } = require('../src/discord');
  const { f, lines } = await startedFixture(t);
  acceptThreadMessage(f);
  f.state.markThreadBoundary('2000', 'unavailable', 'Discord recovery deadline: prior pass expired', null, null, f.state.getBinding('1000'));
  const rejected = failOnce(f.gateway, 'recoverTransport', reason => reason === 'thread history recovery deadline retry');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await recoverThread(f.gateway, f.boundary('2000'), new AbortController().signal, f.gateway.lifecycleEpoch,
    waitForRecoveryOperation, false, Date.now() - 1);
  const failed = 'recovery hand-off for thread recovery follow-up 2000 failed: database is locked';
  assert.equal(await flushUntil(() => lines.includes(failed)), true, lines.join('\n'));
  assert.equal(rejected.failed, 1);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['102'], lines.join('\n'));
});

test('a reconnect recovery whose history read gets a 503 runs again and takes in the message sent during the disconnect', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.gateway.boundDisconnect(null, 1006);
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '1000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.boundResume();
  f.fail(null);
  assert.equal(heldBy503(f.boundary('1000')), true);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

test('a startup whose history read gets a 503 runs the read again and dispatches the message', { timeout: 30_000 }, async t => {
  const { fixture } = require('./helpers/intake-recovery-fixture');
  const f = fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.enableDelivery();
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '1000' });
  await f.gateway.start(f.secret);
  f.fail(null);
  assert.equal(heldBy503(f.boundary('1000')), true);
  assert.equal(await until(() => f.dispatched.length > 0, 10_000), true, lines.join('\n'));
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('an ordinary binding wake whose history read gets a 503 runs again and dispatches the message', { timeout: 30_000 }, async t => {
  const { createBindingWakeController } = require('../src/cli');
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.state.markIntakeBoundary('1000', 'pending', 'wake probe', null, null, f.state.getBinding('1000'));
  f.fail({ ...unavailable, id: '1000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wake = createBindingWakeController({
    getGateway: () => f.gateway,
    isReady: () => f.gateway.ready,
    isTransportReady: () => f.gateway.transportReady,
    isStopping: () => f.gateway.stopping
  });
  wake.request();
  await wake.wait();
  f.fail(null);
  assert.equal(heldBy503(f.boundary('1000')), true);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

test('a thread message held behind a custody recovery whose read gets a 503 is recovered by the hand-off and dispatched', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  acceptThreadMessage(f);
  // The thread lookup outlives the pass deadline, and its late answer queues the message for a custody retry.
  let answerLookup = null;
  const fetchChannel = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = function (id) {
    if (id === '2000' && !answerLookup) return new Promise(resolve => { answerLookup = () => resolve(f.channels.get(id)); });
    return fetchChannel.call(this, id);
  };
  f.gateway.recoveryTimeoutMs = 50;
  const handedOff = [];
  const retry = f.gateway.recoveryHandoff.retry;
  f.gateway.recoveryHandoff.retry = (key, ...rest) => {
    handedOff.push(key);
    return retry(key, ...rest);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pass = f.gateway.reconcilePending();
  await flush();
  t.mock.timers.tick(50);
  await pass;
  f.fail({ ...unavailable, id: '2000' });
  answerLookup();
  assert.equal(await flushUntil(() => heldBy503(f.boundary('2000'))), true, lines.join('\n'));
  assert.equal(await flushUntil(() => handedOff.length > 0), true, lines.join('\n'));
  f.fail(null);
  assert.equal(f.dispatched.length, 0);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => f.dispatched.length > 0), true, lines.join('\n'));
  assert.deepEqual(f.dispatched.map(message => message.id), ['102']);
});

test('a recovery pass a disconnect stops reports no error and queues nothing, even over a route a 503 left held', { timeout: 30_000 }, async t => {
  const { f } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '1000' });
  assert.equal((await f.gateway.recoverTransport('probe', f.gateway.lifecycleEpoch, ['1000'])).error?.message.startsWith('Discord HTTP 503'), true);
  f.fail(null);
  const handedOff = [];
  f.gateway.handOffFailedRecovery = (...args) => handedOff.push(args);
  // The reconnect pass's channel lookup is still waiting when the connection drops again.
  let lookupStarted = false;
  const fetchChannel = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = function (id) {
    if (id !== '1000') return fetchChannel.call(this, id);
    lookupStarted = true;
    return new Promise(() => {});
  };
  f.gateway.boundDisconnect(null, 1006);
  const resumed = f.gateway.boundResume();
  assert.equal(await flushUntil(() => lookupStarted), true);
  f.gateway.boundDisconnect(null, 1006);
  assert.deepEqual(await resumed, { ready: false, state: 'stopped' });
  assert.deepEqual(await f.gateway.recoverTransport('probe', f.gateway.lifecycleEpoch - 1, ['1000']), { ready: false, state: 'stopped' });
  assert.deepEqual({ handedOff, idle: await handoffIdle(f.gateway.recoveryHandoff) }, { handedOff: [], idle: true });
});

test('a child thread held by a 503 does not hold up a catch-up of its parent channel', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  f.state.markThreadBoundary('2000', 'unavailable', 'Discord HTTP 503 during recovery: fetch failed', null, null, f.state.getBinding('1000'));
  f.fail({ ...unavailable, id: '2000' });
  await f.gateway.catchUpLiveIntake(message);
  assert.deepEqual(f.dispatched.map(dispatched => dispatched.id), ['101'], lines.join('\n'));
});

test('a rerun that comes after the held work was already recovered dispatches nothing twice', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.gateway.boundDisconnect(null, 1006);
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '1000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.boundResume();
  f.fail(null);
  await f.gateway.recoverTransport('probe', f.gateway.lifecycleEpoch, ['1000']);
  await f.gateway.reconcilePending(undefined, { readyOnly: true });
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

test('a rerun that recovers one route while another still gets a 503 dispatches the recovered route at once', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.state.markIntakeBoundary('1000', 'unavailable', 'Discord HTTP 503 during recovery: fetch failed', null, null, f.state.getBinding('1000'));
  f.state.markThreadBoundary('2000', 'unavailable', 'Discord HTTP 503 during recovery: fetch failed', null, null, f.state.getBinding('1000'));
  f.fail({ ...unavailable, id: '2000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.gateway.handOffFailedRecovery('reconnect', f.gateway.lifecycleEpoch);
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  t.mock.timers.reset();
  assert.equal(await until(() => f.dispatched.length > 0, 1_500), true, lines.join('\n'));
  assert.equal(heldBy503(f.boundary('2000')), true);
  f.fail(null);
  await f.gateway.recoveryHandoff.idle();
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

test('a catch-up whose thread read gets a 503 still dispatches what its parent channel recovered', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '2000' });
  await assert.rejects(f.gateway.catchUpLiveIntake(f.message('102', '2000')), /Discord HTTP 503/);
  assert.deepEqual(f.dispatched.map(message => message.id), ['101'], lines.join('\n'));
});

test('a startup whose pass throws before it reads a ready channel runs the whole pass again and takes the message in', { timeout: 30_000 }, async t => {
  const { fixture } = require('./helpers/intake-recovery-fixture');
  const f = fixture(t);
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.enableDelivery();
  f.history.set('1000', [f.message('101', '1000')]);
  const setBindingReadiness = f.state.setBindingReadiness;
  let failed = false;
  f.state.setBindingReadiness = function (channelId, readiness, ...rest) {
    if (!failed && readiness === 'recovering') {
      failed = true;
      throw new Error('database is locked');
    }
    return setBindingReadiness.call(this, channelId, readiness, ...rest);
  };
  await f.gateway.start(f.secret);
  assert.equal(failed, true);
  assert.equal(await until(() => f.dispatched.length > 0, 10_000), true, lines.join('\n'));
  assert.deepEqual(f.dispatched.map(message => message.id), ['101']);
});

test('a thread boundary retry whose history read gets a 503 runs again and dispatches the held message', { timeout: 30_000 }, async t => {
  const { recoverThread } = require('../src/discord/thread-enrollment');
  const { waitForRecoveryOperation } = require('../src/discord');
  const { f, lines } = await startedFixture(t);
  acceptThreadMessage(f);
  f.state.markThreadBoundary('2000', 'unavailable', 'Discord recovery deadline: prior pass expired', null, null, f.state.getBinding('1000'));
  // A concurrent writer wins the thread's pending write once, so the recovery stops as stale and starts the boundary retry.
  const markThreadBoundary = f.state.markThreadBoundary;
  let refused = false;
  f.state.markThreadBoundary = function (threadId, state, ...rest) {
    if (!refused && state === 'pending') {
      refused = true;
      return null;
    }
    return markThreadBoundary.call(this, threadId, state, ...rest);
  };
  f.fail({ ...unavailable, id: '2000' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await recoverThread(f.gateway, f.boundary('2000'), new AbortController().signal, f.gateway.lifecycleEpoch,
    waitForRecoveryOperation, false, Date.now() + 10_000);
  assert.equal(refused, true);
  assert.equal(await flushUntil(() => heldBy503(f.boundary('2000'))), true, lines.join('\n'));
  f.fail(null);
  await runHandoff(t, f.gateway);
  assert.deepEqual(f.dispatched.map(message => message.id), ['102'], lines.join('\n'));
});

// Fires every queued hand-off rerun on the mock clock and waits until `count` reaches `expected`.
async function rerunUntil(t, count, expected) {
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  return flushUntil(() => count() === expected);
}

test('a live attachment gap whose history read fails across several reruns keeps the channel held until a read succeeds', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const gapped = f.message('101', '1000');
  f.history.set('1000', [gapped]);
  f.fail({ ...unavailable, id: '1000' });
  const recoverTransport = f.gateway.recoverTransport;
  let failedPasses = 0;
  f.gateway.recoverTransport = async function (reason, ...rest) {
    const recovery = await recoverTransport.call(this, reason, ...rest);
    if (reason === 'live-attachment-gap' && recovery.error) failedPasses += 1;
    return recovery;
  };
  // The first failed pass is the gap's own attempt, and each one after it is a hand-off rerun.
  const failedReruns = () => failedPasses - 1;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(gapped, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(await flushUntil(() => lines.some(line => line.startsWith('live attachment recovery failed:'))), true, lines.join('\n'));
  for (let rerun = 1; rerun <= 3; rerun += 1) {
    assert.equal(await rerunUntil(t, failedReruns, rerun), true, lines.join('\n'));
    assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), true);
  }
  f.fail(null);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  t.mock.timers.reset();
  assert.equal(await flushUntil(() => !f.gateway.attachmentIntakeBlockedChannels.has('1000')), true, lines.join('\n'));
  assert.ok(f.state.getMessage('101'));
  assert.equal(failedReruns(), 3);
  // Three failed reruns write the first failure and the recovery, not a line each.
  const handoffLines = lines.filter(line => line.startsWith('recovery hand-off for live attachment gap 1000'));
  assert.equal(handoffLines.length, 2, handoffLines.join('\n'));
  assert.match(handoffLines[0], / failed: Discord HTTP 503/);
  assert.match(handoffLines[1], / recovered after \d+ seconds?, 3 failed runs$/);
});

test('an intake boundary retry whose history read fails across several reruns takes the message in once a read succeeds', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  f.history.set('1000', [f.message('101', '1000')]);
  f.fail({ ...unavailable, id: '1000' });
  const recoverTransport = f.gateway.recoverTransport;
  let failedPasses = 0;
  f.gateway.recoverTransport = async function (reason, ...rest) {
    const recovery = await recoverTransport.call(this, reason, ...rest);
    if (reason === 'boundary probe' && recovery.error) failedPasses += 1;
    return recovery;
  };
  const failedRetries = () => failedPasses;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // An expired deadline on a ready channel schedules the scoped boundary retry.
  await f.gateway.recoverInbound(new AbortController().signal, 'boundary probe', f.gateway.lifecycleEpoch, ['1000'], Date.now() - 1);
  assert.equal(await flushUntil(() => failedRetries() === 1), true, lines.join('\n'));
  for (let rerun = 2; rerun <= 3; rerun += 1) {
    assert.equal(await rerunUntil(t, failedRetries, rerun), true, lines.join('\n'));
    assert.equal(Boolean(f.state.getMessage('101')), false);
  }
  f.fail(null);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  t.mock.timers.reset();
  assert.equal(await until(() => Boolean(f.state.getMessage('101')), 10_000), true, lines.join('\n'));
  assert.equal(failedRetries(), 3);
  await f.gateway.recoveryHandoff.idle();
  const handoffLines = lines.filter(line => line.startsWith('recovery hand-off for intake boundary retry 1000'));
  assert.equal(handoffLines.length, 2, lines.join('\n'));
  assert.match(handoffLines[0], / failed: Discord HTTP 503/);
  assert.match(handoffLines[1], / recovered after \d+ seconds?, 3 failed runs$/);
});

test('two attachment gaps in one channel under different bindings both end with the channel released', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const first = f.message('101', '1000');
  f.history.set('1000', [first]);
  f.fail({ ...unavailable, id: '1000' });
  const gapFailures = () => lines.filter(line => line.startsWith('live attachment recovery failed:')).length;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(first, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(await flushUntil(() => gapFailures() === 1), true, lines.join('\n'));
  // The channel is bound again while the first gap waits for its rerun, and the next gap is recorded under the new binding.
  const { workspace } = f.state.getBinding('1000');
  f.state.rebind({ channelId: '1000', guildId: 'guild', provider: 'codex', nativeId: '33333333-3333-3333-3333-333333333333', workspace },
    { intakeCutoff: '100' });
  const second = f.message('102', '1000');
  f.history.set('1000', [first, second]);
  await f.gateway.recordLiveAttachmentGap(second, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(await flushUntil(() => gapFailures() === 2), true, lines.join('\n'));
  f.fail(null);
  await runHandoff(t, f.gateway);
  assert.equal(await flushUntil(() => !f.gateway.attachmentIntakeBlockedChannels.has('1000')), true, lines.join('\n'));
  assert.ok(f.state.getMessage('102'));
});

const locked = () => new Error('database is locked');

// Each scenario fails its work while `failing.on` holds, counts each run that fails before the hand-off hears of it, and
// returns what starts the work once.
const PER_RETRY_SITES = {
  'legacy parent reconciliation': (f, failing) => {
    seedLegacyParentRequest(f.state, '8102');
    const reconcilePending = f.gateway.reconcilePending;
    f.gateway.reconcilePending = function (before, options) {
      if (!options?.messageIds) return reconcilePending.call(this, before, options);
      if (!failing.on) return Promise.resolve([]);
      failing.runs += 1;
      return Promise.reject(locked());
    };
    return () => f.gateway.queueLegacyParentReconciliation('1000', '2000');
  },
  'reconnect recovery': (f, failing) => {
    f.history.set('1000', [f.message('101', '1000')]);
    const reconcilePending = f.gateway.reconcilePending;
    f.gateway.reconcilePending = function (...args) {
      if (!failing.on) return reconcilePending.apply(this, args);
      failing.runs += 1;
      return Promise.reject(locked());
    };
    f.gateway.boundDisconnect(null, 1006);
    return () => f.gateway.boundResume();
  },
  'intake boundary retry': (f, failing) => {
    f.history.set('1000', [f.message('101', '1000')]);
    f.fail({ ...unavailable, id: '1000' });
    failing.clear = () => f.fail(null);
    const recoverTransport = f.gateway.recoverTransport;
    f.gateway.recoverTransport = async function (reason, ...rest) {
      const recovery = await recoverTransport.call(this, reason, ...rest);
      if (reason === 'boundary probe' && recovery.error) failing.runs += 1;
      return recovery;
    };
    return () => f.gateway.recoverInbound(new AbortController().signal, 'boundary probe', f.gateway.lifecycleEpoch, ['1000'], Date.now() - 1);
  },
  'live attachment release': (f, failing) => {
    f.gateway.attachmentIntakeBlockedChannels.add('1000');
    f.gateway.attachmentIntakeRetryPendingChannels.add('1000');
    f.gateway.attachmentIntakeRetryMessages.set('1000', { message: f.message('101', '1000'), binding: f.state.getBinding('1000') });
    const handleMessage = f.gateway.consumer.handleMessage;
    f.gateway.consumer.handleMessage = function (...args) {
      return failing.on ? Promise.reject(attachmentFailure()) : handleMessage.apply(this, args);
    };
    // The retry fails, and so does recording its gap, so the release itself fails.
    f.gateway.recordLiveAttachmentGap = () => {
      failing.runs += 1;
      return Promise.reject(locked());
    };
    return () => f.gateway.releaseRecoveredAttachmentIntake('1000');
  }
};

// The lines a site writes on every retry when its catch logs the failure itself instead of handing it over.
const OWN_FAILURE_LINES = ['legacy parent recovery after thread boundary failed', 'Discord recovery failed', 'Discord intake retry for',
  'live attachment retry scheduling failed', 'live attachment retry failed'];

for (const [site, setup] of Object.entries(PER_RETRY_SITES)) {
  test(`${site} failing for an hour is logged when it starts, once an hour and once when it clears`, { timeout: 60_000 }, async t => {
    const { HANDOFF_FAILURE_LOG_INTERVAL_MS } = require('../src/discord/recovery-handoff');
    const { f, lines } = await startedFixture(t);
    const failing = { on: true, runs: 0, clear: null };
    const start = setup(f, failing);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const siteLines = [];
    f.gateway.logger = line => {
      lines.push(line);
      if (line.startsWith(`recovery hand-off for ${site}`) || OWN_FAILURE_LINES.some(own => line.startsWith(own))) {
        siteLines.push({ at: Date.now(), line, runs: failing.runs });
      }
    };
    start();
    while (Date.now() < HANDOFF_FAILURE_LOG_INTERVAL_MS + HANDOFF_MAX_DELAY_MS) {
      t.mock.timers.tick(1000);
      await flushUntil(() => false, 20);
    }
    const failedRuns = failing.runs;
    failing.on = false;
    failing.clear?.();
    t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
    assert.equal(await flushUntil(() => siteLines.some(({ line }) => line.includes(' recovered after ')), 2000), true, lines.join('\n'));
    t.mock.timers.reset();

    const shown = siteLines.map(({ at, line, runs }) => `${at} ${line} (${runs} failed so far)`).join('\n');
    assert.equal(failedRuns > 60, true, `${failedRuns} failed runs`);
    assert.equal(siteLines.length, 3, shown);
    const [first, hourly, cleared] = siteLines;
    assert.equal(first.at <= HANDOFF_INITIAL_DELAY_MS, true, shown);
    assert.match(first.line, new RegExp(`^recovery hand-off for ${site}[^:]* failed: `), shown);
    assert.equal(hourly.at >= HANDOFF_FAILURE_LOG_INTERVAL_MS && hourly.at <= HANDOFF_FAILURE_LOG_INTERVAL_MS + HANDOFF_MAX_DELAY_MS, true, shown);
    assert.match(hourly.line, new RegExp(` still failing after 1 hour, ${hourly.runs} failed runs: `), shown);
    assert.match(cleared.line, new RegExp(` recovered after 1 hour, ${failedRuns} failed runs$`), shown);
  });
}

test('a live attachment retry whose gap cannot be recorded writes the retry\'s error once in an hour, on the hand-off line', { timeout: 60_000 }, async t => {
  const { HANDOFF_FAILURE_LOG_INTERVAL_MS } = require('../src/discord/recovery-handoff');
  const { f, lines } = await startedFixture(t);
  const failing = { on: true, runs: 0, clear: null };
  const start = PER_RETRY_SITES['live attachment release'](f, failing);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  start();
  while (Date.now() < HANDOFF_FAILURE_LOG_INTERVAL_MS - 1000) {
    t.mock.timers.tick(1000);
    await flushUntil(() => false, 20);
  }
  t.mock.timers.reset();
  assert.equal(failing.runs > 60, true, `${failing.runs} failed runs`);
  assert.deepEqual(lines.filter(line => line.includes('attachment intake failed')), [
    'recovery hand-off for live attachment release 1000 failed: database is locked (live attachment retry failed: attachment intake failed)'
  ]);
  f.gateway.recoveryHandoff.clear();
});

test('two release calls that share one attachment retry count its failure once', { timeout: 30_000 }, async t => {
  const { f, lines } = await startedFixture(t);
  const failing = { on: true, runs: 0, clear: null };
  PER_RETRY_SITES['live attachment release'](f, failing);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.gateway.releaseRecoveredAttachmentIntake('1000');
  f.gateway.releaseRecoveredAttachmentIntake('1000');
  const failed = line => line.startsWith('recovery hand-off for live attachment release 1000 failed: database is locked');
  assert.equal(await flushUntil(() => lines.some(failed)), true, lines.join('\n'));
  assert.equal(failing.runs, 1);
  failing.on = false;
  await runHandoff(t, f.gateway);
  assert.equal(f.gateway.attachmentIntakeBlockedChannels.has('1000'), false, lines.join('\n'));
  const handoffLines = lines.filter(line => line.startsWith('recovery hand-off for live attachment release 1000'));
  assert.equal(handoffLines.length, 2, handoffLines.join('\n'));
  assert.match(handoffLines[1], / recovered after \d+ seconds?, 1 failed run$/);
});

test('a live attachment gap rerun whose baseline is refused after a failed rerun writes no recovered line', { timeout: 30_000 }, async t => {
  const { BindingError } = require('../src/state');
  const { f, lines } = await startedFixture(t);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  // The watermark is read as having no covered cursor, so each recovery writes one: two writes fail, then one is refused.
  const reconcileIntake = f.state.reconcileIntake;
  f.state.reconcileIntake = function (...args) {
    const reconciled = reconcileIntake.apply(this, args);
    return reconciled && { ...reconciled, recovered_through_id: null };
  };
  const cursorWrites = [];
  f.state.setIntakeBaseline = function () {
    cursorWrites.push(cursorWrites.length < 2 ? 'locked' : 'refused');
    if (cursorWrites.length < 3) throw new Error('database is locked');
    throw new BindingError('Parent baseline requires qualified historical coverage');
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.gateway.recordLiveAttachmentGap(message, f.state.getBinding('1000'), attachmentFailure());
  assert.equal(await flushUntil(() => cursorWrites.length === 1), true, lines.join('\n'));
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.equal(await flushUntil(() => cursorWrites.length === 2), true, lines.join('\n'));
  t.mock.timers.tick(2 * HANDOFF_INITIAL_DELAY_MS);
  assert.equal(await flushUntil(() => cursorWrites.length === 3), true, lines.join('\n'));
  await f.gateway.recoveryHandoff.idle();
  t.mock.timers.reset();
  assert.ok(lines.includes('live attachment gap baseline refused: Parent baseline requires qualified historical coverage'), lines.join('\n'));
  const gapLines = lines.filter(line => line.startsWith('recovery hand-off for live attachment gap 1000'));
  assert.equal(gapLines.length, 2, gapLines.join('\n'));
  assert.match(gapLines[0], / failed: database is locked$/);
  assert.match(gapLines[1], / ended without recovering after \d+ seconds?, 1 failed run: another recovery owns the work$/);
});
