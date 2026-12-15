'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { isDeepStrictEqual } = require('node:util');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState, NATIVE_ACK_RECEIPT, COURIER_RECEIPT_KINDS } = require('../src/state');

const id = '9001';
const thread = '5551';
const nativeId = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const anotherNativeId = '1f4b6c2e-3d5a-4e7f-9a8b-0c1d2e3f4a5b';
const identity = { messageId: id, provider: 'codex', nativeId, generation: 1 };
const replyText = 'The first dispatch reached the session.';
const claimKind = 'dispatching';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-734-evidence-'));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  const secretFile = path.join(dir, 'discord.env');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture\n', { mode: 0o600 });
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile });
  const binding = state.bindOrdinary({ channelId: 'channel', guildId: 'guild', ...identity, workspace: dir },
    { sessionId: nativeId, threadId: nativeId }, '100');
  state.recordOrdinaryPreflight(binding, { file: path.join(dir, 'test.jsonl'), sessionId: nativeId, threadId: nativeId, workspace: dir });
  state.setBindingReadiness('channel', 'ready');
  state.enrollThread({ threadId: thread, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, state.getBinding('channel'));
  state.markThreadBoundary(thread, 'ready');
  assert(state.acceptDiscordMessage({ id, channelId: thread, guildId: 'guild', authorId: 'operator', content: 'question', isBot: false }, { ready: true }).accepted);
  const gateways = [];
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { state, dir, db, gateways };
}

function simulatedGateway(f) {
  const dispatches = [];
  const sends = [];
  const client = { user: { id: 'bot' }, on() {}, off() {}, async destroy() {}, channels: {
    async fetch(channelId) {
      const isThread = channelId === thread;
      return { id: channelId, guildId: 'guild', type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
        ...(isThread ? { parentId: 'channel', archived: false, locked: false } : {}), isThread: () => isThread,
        permissionsFor: () => ({ has: () => true }), messages: { async fetch() { return { async react() {} }; } },
        async send(payload) { sends.push({ channelId, ...payload }); return { id: `sent-${sends.length}` }; } };
    }
  } };
  const gateway = new DiscordGateway({ state: f.state, client, logger() {}, providers: { codex: { async dispatch(message) {
    dispatches.push(message.id);
    return dispatches.length === 1 ? { status: 'uncertain', error: new Error('no dispatch confirmation') } : { status: 'submitted' };
  } } } });
  gateway.started = gateway.ready = gateway.transportReady = true;
  f.gateways.push(gateway);
  return { dispatches, sends, async reconcile() {
    await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: ['channel', thread] });
    await gateway.consumer.waitForNativeWork();
  } };
}

async function cli(t, f, ...args) {
  const argv = process.argv;
  const output = [];
  const write = t.mock.method(process.stdout, 'write', chunk => { output.push(String(chunk)); return true; });
  try {
    process.argv = [...argv.slice(0, 2), ...args, '--state-dir', f.dir, '--db', f.db];
    await require('../src/cli').main();
    return JSON.parse(output.join(''));
  } finally {
    process.argv = argv;
    write.mock.restore();
  }
}

function sendEvidence(t, f, kind, sender = identity) {
  const args = [kind === 'acknowledgment' ? 'native-ack' : 'native-reply', '--message-id', id,
    '--provider', sender.provider, '--native-id', sender.nativeId, '--generation', String(sender.generation)];
  if (kind !== 'acknowledgment') {
    const file = path.join(f.dir, 'reply.txt');
    fs.writeFileSync(file, replyText);
    args.push('--text-file', file);
  }
  if (kind === 'attachment reply') {
    const file = path.join(f.dir, 'result.bin');
    fs.writeFileSync(file, Buffer.from([19, 34]));
    args.push('--attachment-file', file);
  }
  return cli(t, f, ...args);
}

function markFirstDispatchUncertain(state) {
  assert(state.claimDispatch(id).claimed);
  state.markUncertain(id, 'no dispatch confirmation');
}

const recover = (t, f) => cli(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
const status = (t, f) => cli(t, f, 'status', '--message-id', id);
const observedKind = (state, kind) => state.listReceiptsOfKind(kind, undefined, id);

for (const kind of ['acknowledgment', 'reply', 'attachment reply']) {
  test(`live thread records late ${kind} once and cancels the resend`, { timeout: 10000 }, async t => {
    const f = setup(t);
    const gateway = simulatedGateway(f);
    await gateway.reconcile();
    assert.equal((await recover(t, f)).state, 'accepted');
    assert.deepEqual(f.state.undispatchedResendApprovals().map(message => message.id), [id]);
    assert.equal((await status(t, f)).lateNativeEvidence, undefined);

    const response = await sendEvidence(t, f, kind).catch(error => ({ refusal: error.message }));
    assert.deepEqual([response.recorded, response.refusal], [true, undefined]);
    const ackOnly = kind === 'acknowledgment';
    const evidence = ackOnly ? 'acknowledgment' : 'reply';
    assert.equal(f.state.getMessage(id).state, ackOnly ? 'submitted' : 'reply_ready');
    assert.deepEqual((await status(t, f)).lateNativeEvidence, { resolution: 'not_submitted', evidence });
    assert.equal((await cli(t, f, 'status')).lateNativeEvidence, undefined);
    assert.deepEqual(f.state.undispatchedResendApprovals(), []);
    assert.equal(f.state.claimDispatch(id).claimed, false);
    assert.equal((await sendEvidence(t, f, kind)).duplicate, true);
    assert.equal((await sendEvidence(t, f, 'acknowledgment')).duplicate, true);
    assert.equal(observedKind(f.state, NATIVE_ACK_RECEIPT).length, 1);

    await gateway.reconcile();
    const replies = gateway.sends.filter(post => post.content === replyText);
    assert.deepEqual(replies.map(post => post.channelId), ackOnly ? [] : [thread]);
    if (kind === 'attachment reply') assert.deepEqual(replies[0].files[0].attachment, Buffer.from([19, 34]));
    assert.equal((await status(t, f)).delivered, !ackOnly);
    assert.deepEqual(gateway.dispatches, [id]);
    assert.equal(observedKind(f.state, claimKind).length, 1);
  });
}

test('acknowledgment and then reply survive Gateway downtime and share one acknowledgment', { timeout: 10000 }, async t => {
  const f = setup(t);
  markFirstDispatchUncertain(f.state);
  const resolved = await recover(t, f);
  assert.equal(resolved.gatewayWake.state, 'stopped');
  const acknowledgment = await sendEvidence(t, f, 'acknowledgment').catch(error => ({ refusal: error.message }));
  assert.deepEqual([acknowledgment.recorded, acknowledgment.refusal], [true, undefined]);
  assert.deepEqual((await status(t, f)).lateNativeEvidence, { resolution: 'not_submitted', evidence: 'acknowledgment' });
  assert.equal((await sendEvidence(t, f, 'reply')).recorded, true);

  const gateway = simulatedGateway(f);
  await gateway.reconcile();
  assert.deepEqual(gateway.dispatches, []);
  assert.equal(gateway.sends.filter(post => post.content === replyText).length, 1);
  assert.deepEqual((await status(t, f)).lateNativeEvidence, { resolution: 'not_submitted', evidence: 'reply' });
  assert.equal(observedKind(f.state, NATIVE_ACK_RECEIPT).length, 1);
});

test('resend claim uses the acknowledgment from an attachment still awaiting its reply', { timeout: 10000 }, async t => {
  const f = setup(t);
  markFirstDispatchUncertain(f.state);
  await recover(t, f);
  const sourcePath = path.join(f.dir, 'result.bin');
  fs.writeFileSync(sourcePath, Buffer.from([19, 34]));
  const manifest = f.state.prepareNativeReplyFile({ ...identity, stateDir: f.dir, sourcePath, caption: replyText });
  const claim = f.state.claimDispatch(id);
  assert.deepEqual([claim.claimed, claim.reason, claim.message.state], [false, 'native-already-acknowledged', 'submitted']);
  assert.deepEqual(f.state.undispatchedResendApprovals(), []);
  assert.equal((await sendEvidence(t, f, 'attachment reply')).filePreparationId, manifest.preparationId);
  assert.equal(f.state.getMessage(id).state, 'reply_ready');
  assert.equal(observedKind(f.state, claimKind).length, 1);
});

test('both orders of evidence and the second claim keep one owner in the same store', { timeout: 10000 }, async t => {
  for (const claimFirst of [false, true]) await t.test(claimFirst ? 'claim first' : 'acknowledgment first', async t => {
    const f = setup(t);
    markFirstDispatchUncertain(f.state);
    await recover(t, f);
    if (claimFirst) assert(f.state.claimDispatch(id).claimed);
    const result = await sendEvidence(t, f, 'acknowledgment').catch(error => ({ refusal: error.message }));
    assert.deepEqual([result.recorded, result.refusal, f.state.getMessage(id).state], [true, undefined, 'submitted']);
    if (!claimFirst) assert.equal(f.state.claimDispatch(id).claimed, false);
    assert.equal(observedKind(f.state, claimKind).length, claimFirst ? 2 : 1);
    assert.deepEqual((await status(t, f)).lateNativeEvidence,
      claimFirst ? undefined : { resolution: 'not_submitted', evidence: 'acknowledgment' });
  });
});

test('before resolution both evidence kinds already prevent a resend', { timeout: 10000 }, async t => {
  for (const kind of ['acknowledgment', 'reply']) await t.test(kind, async t => {
    const f = setup(t);
    markFirstDispatchUncertain(f.state);
    assert.equal((await sendEvidence(t, f, kind)).recorded, true);
    await assert.rejects(recover(t, f), { message: 'native acknowledgment prevents retrying delivery' });
    assert.equal((await status(t, f)).lateNativeEvidence, undefined);
  });
});

test('a second not_submitted can count evidence for its own preceding claim', { timeout: 10000 }, async t => {
  const f = setup(t);
  markFirstDispatchUncertain(f.state);
  await recover(t, f);
  markFirstDispatchUncertain(f.state);
  await recover(t, f);
  const result = await sendEvidence(t, f, 'reply').catch(error => ({ refusal: error.message }));
  assert.deepEqual([result.recorded, result.refusal], [true, undefined]);
  assert.equal(f.state.claimDispatch(id).claimed, false);
  assert.equal(observedKind(f.state, claimKind).length, 2);
});

test('a dispatch at another generation cannot admit evidence from the current owner', { timeout: 10000 }, async t => {
  const outcomes = [];
  for (const kind of ['acknowledgment', 'reply']) {
    const f = setup(t);
    markFirstDispatchUncertain(f.state);
    assert.equal((await recover(t, f)).state, 'accepted');
    assert.equal(f.state.getMessage(id).generation, identity.generation);
    const { changes } = f.state.db.prepare('UPDATE receipts SET detail=? WHERE discord_id=? AND kind=?')
      .run(JSON.stringify({ generation: identity.generation + 1 }), id, claimKind);
    assert.equal(changes, 1);

    const snapshot = () => ({
      message: f.state.getMessage(id),
      receipts: f.state.listReceipts(),
      replyParts: f.state.listReplyParts(id)
    });
    const before = snapshot();
    const result = await sendEvidence(t, f, kind).catch(error => ({ refusal: error.message }));
    outcomes.push({ ...result, unchanged: isDeepStrictEqual(snapshot(), before) });
  }
  assert.deepEqual(outcomes, [
    { refusal: 'native acknowledgment is not accepted in state accepted', unchanged: true },
    { refusal: 'reply is not accepted in state accepted', unchanged: true }
  ]);
});

test('refusals keep their base errors, receipts and message state', { timeout: 10000 }, async t => {
  const claim = state => assert(state.claimDispatch(id).claimed);
  const manualReceipt = state => state.receipt(id, COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, {});
  const accepted = 'accepted';
  for (const [name, reach, errorState, sender, identityError] of [
    ['first arrival', () => {}, accepted],
    ['resolution receipt without a dispatch', manualReceipt, accepted],
    ['refused dispatch', state => { claim(state); state.markNotSubmitted(id, 'Claude channel rejected event: 409'); }, accepted],
    ['courier retirement', state => { claim(state); state.markNotSubmitted(id, 'refused');
      state.receipt(id, COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, { source: 'courier-recovery', attemptId: 'test' }); }, accepted],
    ['not_executed', state => state.reconcileAcceptedNotExecuted({ ...identity, evidenceScope: 'No dispatch took place.' }), 'rejected'],
    ['terminal dispatch failure', state => { claim(state); state.markDispatchFailed(id, 'refused'); }, 'dispatch_failed'],
    ['missing dispatch receipt', state => { recoverForRefusal(state);
      state.db.prepare('DELETE FROM receipts WHERE discord_id=? AND kind=?').run(id, claimKind); }, accepted],
    ['dispatch receipt without an integer generation', state => { recoverForRefusal(state);
      state.db.prepare('UPDATE receipts SET detail=? WHERE discord_id=? AND kind=?').run('{"generation":"1"}', id, claimKind); }, accepted],
    ['refused second claim', state => { recoverForRefusal(state); claim(state); state.markNotSubmitted(id, 'refused'); }, accepted],
    ['different provider', recoverForRefusal, accepted, { ...identity, provider: 'claude' }, true],
    ['another session', recoverForRefusal, accepted, { ...identity, nativeId: anotherNativeId }, true],
    ['different generation', recoverForRefusal, accepted, { ...identity, generation: 2 }, true],
    ['older generation after ownership changes with the same native id', state => {
      recoverForRefusal(state);
      assert.throws(() => state.rebind(state.getBinding('channel')), { message: 'cannot rebind while work drains' });
      state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('channel');
    }, accepted, identity, true]
  ]) await t.test(name, async t => {
    const f = setup(t);
    await reach(f.state);
    const message = f.state.getMessage(id);
    const before = f.state.db.prepare('SELECT kind, detail FROM receipts WHERE discord_id=? ORDER BY id').all(id);
    await assert.rejects(sendEvidence(t, f, 'acknowledgment', sender), { message: identityError
      ? 'native acknowledgment owner or generation is stale' : `native acknowledgment is not accepted in state ${errorState}` });
    await assert.rejects(sendEvidence(t, f, 'reply', sender), { message: identityError
      ? 'native reply is stale' : `reply is not accepted in state ${errorState}` });
    const after = f.state.db.prepare('SELECT kind, detail FROM receipts WHERE discord_id=? ORDER BY id').all(id);
    assert.deepEqual(f.state.getMessage(id), message);
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(after.slice(before.length).map(row => row.kind), identityError ? ['reply-stale'] : []);
    assert.equal((await status(t, f)).lateNativeEvidence, undefined);
  });
});

function recoverForRefusal(state) {
  markFirstDispatchUncertain(state);
  state.reconcileUncertain(id, 'not_submitted');
}
