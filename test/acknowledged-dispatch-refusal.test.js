'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { main } = require('../src/cli');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { ClaudeProvider } = require('../dist/native/claude-provider');
const { dispatchAndObserve } = require('../src/native');

const id = '200';
const nativeId = '01a0701c-5714-7671-a455-db7d67f9fa78';
const ack = ['native-ack', '--message-id', id, '--provider', 'claude', '--native-id', nativeId, '--generation', '1'];
const reason = 'Claude channel rejected event: 409';
const refuse = { status: 'not_submitted', error: new Error(reason), refusal: { status: 409, limit: 3 } };
const receiptKind = 'dispatch-refused-after-acknowledgment';
const resend = ['recover', '--message-id', id, '--resolution', 'resend_refused', '--dispatch-number'];
const childScript = path.join(__dirname, 'fixtures', 'approved-dispatch-child.cjs');

function runPrintedCommand(command, fallbackDir) {
  return spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', 'function discord-surface { "$FIXTURE_NODE" --require "$FIXTURE_DEADLINE" "$FIXTURE_CLI" "$@"; }; eval "$1"',
    'status-command', command], { encoding: 'utf8', env: { PATH: process.env.PATH,
    HOME: fallbackDir, DISCORD_SURFACE_DIR: fallbackDir, FIXTURE_NODE: process.execPath, FIXTURE_DEADLINE: childScript,
    FIXTURE_CLI: path.resolve(__dirname, '../src/cli.js') } });
}

function setup(t, database = 'surface.sqlite') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-15T12:00:00Z') });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch 772's -"));
  const db = path.join(dir, database);
  const state = new SurfaceState(db);
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: path.join(dir, 'fixture.secret') });
  state.bind({ channelId: '101', guildId: 'guild', provider: 'claude', nativeId, workspace: dir, endpoint: '/tmp/fixture-772.sock' }, { intakeCutoff: '100' });
  state.markIntakeBoundary('101', 'ready');
  assert(state.acceptDiscordMessage({ id, channelId: '101', guildId: 'guild', authorId: 'operator', content: 'question', isBot: false }, { ready: true }).accepted);

  const outcomes = [];
  const attempts = [];
  const lines = [];
  const channel = { id: '101', guildId: 'guild', type: ChannelType.GuildText, isThread: () => false, permissionsFor: () => ({ has: () => true }) };
  const client = { user: { id: 'bot' }, channels: { async fetch() { return channel; } }, on() {}, off() {}, async destroy() {} };
  const gateway = new DiscordGateway({ state, client, logger: line => lines.push(line), providers: { claude: {
    async dispatch(message, options) {
      attempts.push(message.id);
      return outcomes.shift()?.(message, options) ?? { status: 'submitted' };
    },
    async observe() { return null; }
  } } });
  gateway.started = gateway.ready = gateway.transportReady = true;
  t.after(async () => {
    try { await gateway.stop(); } finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function invoke(args, flags) {
    const originalArgv = process.argv;
    const chunks = [];
    const write = t.mock.method(process.stdout, 'write', chunk => { chunks.push(String(chunk)); return true; });
    try {
      process.argv = [...originalArgv.slice(0, 2), ...args, ...flags];
      await main();
      return JSON.parse(chunks.join(''));
    } finally {
      process.argv = originalArgv;
      write.mock.restore();
    }
  }
  const flags = ['--state-dir', dir, '--db', db];
  const cli = (...args) => invoke(args, flags);

  async function reconcile() {
    t.mock.timers.tick(1);
    await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await gateway.consumer.waitForNativeWork();
  }

  function refuseOnSecondDispatch() {
    const claimed = Promise.withResolvers();
    const result = Promise.withResolvers();
    outcomes.push(() => ({ status: 'uncertain', error: new Error('dispatch confirmation was lost') }), () => {
      claimed.resolve();
      return result.promise;
    });
    return { claimed: claimed.promise, refuse: () => result.resolve(refuse) };
  }

  return { state, db, dir, attempts, lines, outcomes, cli, invoke, reconcile, refuseOnSecondDispatch,
    advance: ms => t.mock.timers.tick(ms),
    status: () => cli('status', '--message-id', id),
    recover: () => cli('recover', '--message-id', id, '--resolution', 'not_submitted'),
    receipts: kind => state.listReceiptsOfKind(kind, undefined, id).map(row => JSON.parse(row.detail)) };
}

async function recordSecondRefusal(h) {
  const second = h.refuseOnSecondDispatch();
  await h.reconcile();
  assert.equal((await h.recover()).state, 'accepted');
  const reconciling = h.reconcile();
  try {
    await second.claimed;
    assert.equal(h.state.getMessage(id).state, 'dispatching');
    assert.equal(h.receipts('dispatching').length, 2);
    assert.equal((await h.cli(...ack)).recorded, true);
  } finally {
    second.refuse();
    await reconciling;
  }
}

test('the second refusal remains visible and only the displayed command sends again', async t => {
  const h = setup(t);
  await recordSecondRefusal(h);
  assert.equal((await h.status()).state, 'submitted');
  assert.deepEqual(h.receipts(receiptKind), [{ generation: 1, dispatchNumber: 2, reason }]);
  const { latestDispatchRefusal } = await h.status();
  assert.deepEqual(latestDispatchRefusal, { dispatchNumber: 2, reason, acknowledged: true,
    resendCommand: `discord-surface ${resend.join(' ')} 2 --state-dir='${h.dir.replaceAll("'", "'\\''")}' --db='${h.db.replaceAll("'", "'\\''")}'` });
  assert.deepEqual(h.lines.filter(line => line.includes(reason)), ['dispatch 2 of message 200 refused after acknowledgment: ' + reason]);
  assert.equal((await h.cli(...ack)).duplicate, true);
  assert.deepEqual((await h.status()).latestDispatchRefusal, latestDispatchRefusal);
  h.advance(120_000);
  await h.reconcile();
  const reopened = new SurfaceState(h.db);
  try { reopened.recoverAfterRestart(); } finally { reopened.close(); }
  await h.reconcile();
  assert.deepEqual(h.attempts, [id, id]);
  assert.deepEqual((await h.status()).latestDispatchRefusal, latestDispatchRefusal);

  await assert.rejects(h.recover(), { message: 'native acknowledgment prevents retrying delivery' });
  await assert.rejects(h.cli(...resend, '1'), /latest refused dispatch number/);
  assert.equal((await h.cli(...resend, '2')).state, 'accepted');
  await assert.rejects(h.cli(...resend, '2'), /latest refused dispatch number/);
  await h.reconcile();
  await h.reconcile();
  assert.deepEqual(h.attempts, [id, id, id]);
  assert.equal((await h.status()).latestDispatchRefusal, undefined);
  assert.deepEqual(h.receipts(receiptKind), [{ generation: 1, dispatchNumber: 2, reason }]);
});

test('a refused explicit resend keeps its own number and spends that approval', async t => {
  const h = setup(t);
  await recordSecondRefusal(h);
  h.outcomes.push(() => ({ ...refuse, error: new Error(reason + '\nlistener detail') }));
  assert.equal((await h.cli(...resend, '2')).state, 'accepted');
  await h.reconcile();
  h.advance(120_000);
  await h.reconcile();
  assert.deepEqual(h.attempts, [id, id, id]);
  const status = await h.status();
  assert.equal(status.state, 'submitted');
  assert.equal(status.latestDispatchRefusal.dispatchNumber, 3);
  assert.deepEqual(h.receipts(receiptKind).map(receipt => receipt.dispatchNumber), [2, 3]);
  assert.equal(status.latestDispatchRefusal.reason, reason + '\nlistener detail');
  assert.deepEqual(h.lines.filter(line => line.includes('dispatch 3 of message 200')),
    ['dispatch 3 of message 200 refused after acknowledgment: ' + reason + ' listener detail']);
  await assert.rejects(h.cli(...resend, '2'), /latest refused dispatch number/);
});

test('a reply or a stale binding removes the resend action while preserving the refusal', async t => {
  for (const event of ['reply', 'stale binding']) await t.test(event, async t => {
    const h = setup(t);
    await recordSecondRefusal(h);
    if (event === 'reply') {
      const replyFile = path.join(h.dir, 'reply-772.txt');
      fs.writeFileSync(replyFile, 'answer');
      await h.cli('native-reply', ...ack.slice(1), '--text-file', replyFile);
    } else {
      h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('101');
    }
    assert.deepEqual((await h.status()).latestDispatchRefusal, { dispatchNumber: 2, reason, acknowledged: true });
    await assert.rejects(h.cli(...resend, '2'), /submitted message|current binding/);
    assert.deepEqual(h.attempts, [id, id]);
  });
});

test('a refusal without prior acknowledgment keeps the ordinary refusal path', async t => {
  const h = setup(t);
  h.outcomes.push(() => refuse);
  await h.reconcile();
  assert.equal((await h.status()).state, 'accepted');
  assert.deepEqual(h.receipts('dispatch-not-submitted'), [{ error: reason }]);
  assert.equal((await h.status()).latestDispatchRefusal, undefined);
});

test('acknowledgment during the only dispatch keeps its ordinary custody', async t => {
  const h = setup(t);
  h.outcomes.push(async () => {
    assert.equal((await h.cli(...ack)).recorded, true);
    return { status: 'submitted' };
  });
  await h.reconcile();
  assert.equal((await h.status()).state, 'submitted');
  assert.equal(h.receipts('native-ack').length, 1);
  assert.equal((await h.status()).latestDispatchRefusal, undefined);
  assert.deepEqual(h.attempts, [id]);
});

test('a claim that finds an acknowledgment submits custody without another dispatch', async t => {
  const h = setup(t);
  h.state.receipt(id, 'native-ack', { provider: 'claude', nativeId, generation: 1 });
  const claim = h.state.claimDispatch(id);
  assert.deepEqual([claim.claimed, claim.reason, claim.message.state], [false, 'native-already-acknowledged', 'submitted']);
  assert.deepEqual(h.receipts('dispatching'), []);
  assert.deepEqual(h.receipts('dispatch-already-acknowledged'), [{ generation: 1 }]);
});

test('an approval permits one write across pre-write failures, settlement and restart', async t => {
  const outcomes = [
    { name: 'written and accepted', expected: [1, 1, 'submitted'], response: 202, spent: true },
    { name: 'written and refused', expected: [1, 1, 'submitted'], response: 409, spent: true, nextRefusal: 3 },
    { name: 'connection refused before write', expected: [2, 1, 'submitted'], response: 'unwritten' },
    { name: 'write outcome unknown', expected: [1, 1, 'submitted'], response: 'uncertain', spent: true },
    { name: 'process ends before claim', expected: [1, 1, 'submitted'], exit: 'before-claim' },
    { name: 'process ends after claim', expected: [0, 0, 'submitted'], exit: 'claimed', spent: true },
    { name: 'binding changes', expected: [0, 0, 'accepted'], rebind: true },
    { name: 'late reply cancels approval', expected: [0, 0, 'reply_ready'], reply: true },
    { name: 'late reply after confirmed no-write', expected: [1, 0, 'reply_ready'], response: 'unwritten', reply: true },
    { name: 'duplicate acknowledgment leaves approval intact', expected: [1, 1, 'submitted'], duplicateAck: true }
  ];
  for (const row of outcomes) await t.test(row.name, async t => {
    const h = setup(t);
    await recordSecondRefusal(h);
    assert.equal((await h.cli(...resend, '2')).state, 'accepted');
    const writes = [];
    const contacts = [];
    let response = row.response;
    const listener = new ClaudeProvider({ async post(_socket, event) {
      contacts.push(event);
      const current = response;
      response = undefined;
      if (current === 'unwritten') throw Object.assign(new Error('connect ECONNREFUSED'), { wrote: false });
      writes.push(event);
      if (current === 'uncertain') throw Object.assign(new Error('write acknowledgment lost'), { wrote: true });
      return { statusCode: current ?? 202 };
    } });
    const provider = { claude: listener };
    if (row.response !== undefined) {
      await dispatchAndObserve(h.state, id, provider);
      if (row.response === 'unwritten') {
        assert.equal(h.state.getMessage(id).state, 'accepted', 'confirmed pre-write refusal keeps approval live');
        assert.equal((await h.status()).latestDispatchRefusal.dispatchNumber, 2);
      }
    }
    if (row.exit) {
      const child = spawnSync(process.execPath, [childScript, h.db, row.exit, id], { encoding: 'utf8' });
      assert.deepEqual([child.status, child.signal], [row.exit === 'claimed' ? 71 : 70, null], child.stderr);
    }
    if (row.rebind) h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('101');
    if (row.reply) {
      h.state.recordNativeReply({ messageId: id, provider: 'claude', nativeId, generation: 1, text: 'late response' });
      assert.deepEqual((await h.status()).lateNativeEvidence, { resolution: 'not_submitted', evidence: 'reply' });
    }
    if (row.duplicateAck) assert.equal((await h.cli(...ack)).duplicate, true);

    const reopened = new SurfaceState(h.db);
    t.after(() => reopened.close());
    reopened.recoverAfterRestart();
    await dispatchAndObserve(reopened, id, provider);
    if (row.spent) {
      // Any reopened accepted row must still cross claim admission.
      reopened.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run('accepted', id);
    }
    await dispatchAndObserve(reopened, id, provider);
    assert.deepEqual([contacts.length, writes.length, reopened.getMessage(id).state], row.expected);
    if (row.nextRefusal) assert.match((await h.status()).latestDispatchRefusal.resendCommand, /--dispatch-number 3 /);
    if (row.exit === 'claimed') assert.equal((await h.status()).latestDispatchRefusal, undefined);
  });
});

test('pasting the status command recovers the exact selected store', async t => {
  for (const flags of [['state-dir'], ['db'], ['state-dir', 'db']]) await t.test(flags.join(' and '), async t => {
    const h = setup(t, flags.includes('db') ? "chosen store's file.sqlite" : 'surface.sqlite');
    await recordSecondRefusal(h);
    const fallback = path.join(h.dir, 'empty fallback');
    const values = { 'state-dir': h.dir, db: h.db };
    const status = await h.invoke(['status', '--message-id', id], flags.flatMap(flag => [`--${flag}`, values[flag]]));
    const command = status.latestDispatchRefusal.resendCommand;
    const execution = runPrintedCommand(command, fallback);
    assert.equal(execution.status, 0, execution.stderr);
    assert.deepEqual(['state-dir', 'db'].filter(flag => command.includes(` --${flag}=`)), flags);
    assert.equal(JSON.parse(execution.stdout).state, 'accepted');
    assert.equal(h.state.getMessage(id).state, 'accepted');
    assert.equal(fs.existsSync(path.join(fallback, 'surface.sqlite')), false);
  });
});

test('Gateway reconciliation delivers once after a listener reconnect and a restart', async t => {
  const h = setup(t);
  await recordSecondRefusal(h);
  assert.equal((await h.cli(...resend, '2')).state, 'accepted');
  const writes = [];
  const listener = new ClaudeProvider({ post: async (_socket, event) => { writes.push(event); return { statusCode: 202 }; } });
  const unavailable = new ClaudeProvider({ post: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { wrote: false }); } });
  h.outcomes.push((message, options) => unavailable.dispatch(message, options));
  await h.reconcile();
  assert.deepEqual(writes, []);
  const reopened = new SurfaceState(h.db);
  try { reopened.recoverAfterRestart(); } finally { reopened.close(); }
  h.outcomes.push((message, options) => listener.dispatch(message, options));
  await h.reconcile();
  await h.reconcile();
  assert.equal(writes.length, 1);
  assert.deepEqual(h.attempts, [id, id, id, id]);
  assert.equal((await h.status()).state, 'submitted');
});
