'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { main } = require('../src/cli');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');

const id = '200';
const nativeId = '01a0701c-5714-7671-a455-db7d67f9fa78';
const ack = ['native-ack', '--message-id', id, '--provider', 'claude', '--native-id', nativeId, '--generation', '1'];
const reason = 'Claude channel rejected event: 409';
const refuse = { status: 'not_submitted', error: new Error(reason), refusal: { status: 409, limit: 3 } };
const receiptKind = 'dispatch-refused-after-acknowledgment';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-15T12:00:00Z') });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-772-'));
  const db = path.join(dir, 'surface.sqlite');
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
    async dispatch(message) {
      attempts.push(message.id);
      return outcomes.shift()?.() ?? { status: 'submitted' };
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

  async function cli(...args) {
    const originalArgv = process.argv;
    const chunks = [];
    const write = t.mock.method(process.stdout, 'write', chunk => { chunks.push(String(chunk)); return true; });
    try {
      process.argv = [...originalArgv.slice(0, 2), ...args, '--state-dir', dir, '--db', db];
      await main();
      return JSON.parse(chunks.join(''));
    } finally {
      process.argv = originalArgv;
      write.mock.restore();
    }
  }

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

  return { state, db, dir, attempts, lines, outcomes, cli, reconcile, refuseOnSecondDispatch,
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
    resendCommand: 'discord-surface recover --message-id 200 --resolution resend_refused --dispatch-number 2' });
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
  const args = latestDispatchRefusal.resendCommand.split(' ').slice(1);
  await assert.rejects(h.cli(...args.slice(0, -1), '1'), /latest refused dispatch number/);
  assert.equal((await h.cli(...args)).state, 'accepted');
  await assert.rejects(h.cli(...args), /latest refused dispatch number/);
  await h.reconcile();
  await h.reconcile();
  assert.deepEqual(h.attempts, [id, id, id]);
  assert.equal((await h.status()).latestDispatchRefusal, undefined);
  assert.deepEqual(h.receipts(receiptKind), [{ generation: 1, dispatchNumber: 2, reason }]);
});

test('a refused explicit resend keeps its own number and spends that approval', async t => {
  const h = setup(t);
  await recordSecondRefusal(h);
  const { resendCommand } = (await h.status()).latestDispatchRefusal;
  const args = resendCommand.split(' ').slice(1);
  h.outcomes.push(() => ({ ...refuse, error: new Error(reason + '\nlistener detail') }));
  assert.equal((await h.cli(...args)).state, 'accepted');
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
  await assert.rejects(h.cli(...args), /latest refused dispatch number/);
});

test('a reply or a stale binding removes the resend action while preserving the refusal', async t => {
  for (const event of ['reply', 'stale binding']) await t.test(event, async t => {
    const h = setup(t);
    await recordSecondRefusal(h);
    const { resendCommand } = (await h.status()).latestDispatchRefusal;
    if (event === 'reply') {
      const replyFile = path.join(h.dir, 'reply-772.txt');
      fs.writeFileSync(replyFile, 'answer');
      await h.cli('native-reply', ...ack.slice(1), '--text-file', replyFile);
    } else {
      h.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('101');
    }
    assert.deepEqual((await h.status()).latestDispatchRefusal, { dispatchNumber: 2, reason, acknowledged: true });
    await assert.rejects(h.cli(...resendCommand.split(' ').slice(1)), /submitted message|current binding/);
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
