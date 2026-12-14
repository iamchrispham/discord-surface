'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { BindingError, MESSAGE_STATES, READINESS, StateCorruptError, SurfaceState, discordNonce } = require('../src/state');
const { TownHallChildPosts } = require('../dist/state/town-hall-journal/child-posts');
const { readTownHallProgress } = require('../dist/state/town-hall-journal/progress');
const { issueAgentAddress } = require('../src/agent-message');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { decodeTownHallChild } = require('../src/town-hall-child');
const { createTownHallCommands } = require('../src/cli/town-hall-commands');
const { createDirectPostCommands } = require('../src/cli/direct-post-commands');
const { parseArgs } = require('../src/cli');
const { enrollChild } = require('./agent-message-fixtures');
const { withFifoSwap } = require('./direct-post-fixture');
const { TOKEN, ROOM, SOURCE, TARGET, openStore, bindReady, bindTarget, broadcastInput, childEvent } = require('./helpers/town-hall-receiving');

const CLI = path.resolve(__dirname, '../src/cli.js');
const EXTRA = { ...TARGET, channelId: '104', nativeId: '33333333-3333-4333-8333-333333333333' };
const SUCCESSOR = '44444444-4444-4444-8444-444444444444';

function transport(respond = () => null, firstId = 7000) {
  const calls = [];
  const accepted = [];
  const fetchImpl = async (url, options) => {
    assert.equal(options.method, 'POST');
    const channelId = /\/channels\/(\d+)\/messages$/.exec(url)?.[1];
    const payload = JSON.parse(options.body);
    assert.equal(payload.enforce_nonce, true);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    const call = { channelId, ...payload, id: String(firstId + calls.length) };
    calls.push(call);
    const override = await respond(call);
    if (override) return override;
    accepted.push(call);
    return { ok: true, json: async () => ({ id: call.id }) };
  };
  return { calls, accepted, fetchImpl };
}

function refused(status, retryAfter, global = false) {
  return { ok: false, status, json: async () => ({ retry_after: retryAfter, global }) };
}

function fixture(t) {
  const store = openStore(t, '217-send');
  const { state, dir } = store;
  bindReady(store, { ...SOURCE, conductorId: 'source', repoKey: 'repo:source' }, '150');
  const source = enrollChild(state, SOURCE, '109', null);
  const target = bindTarget(store);
  const extra = bindTarget(store, EXTRA, '105');
  const recipientsFile = path.join(dir, '217-recipients.json');
  const textFile = path.join(dir, '217-text.txt');
  fs.writeFileSync(recipientsFile, JSON.stringify([issueAgentAddress(target, TOKEN), extra]));
  fs.writeFileSync(textFile, 'Report your branch status.');
  fs.writeFileSync(state.requireConfig().secretFile, `DISCORD_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  const db = state.db.location();
  const opts = ['--state-dir', dir, '--db', db];
  const base = ['--provider', source.provider, '--channel-id', SOURCE.channelId, '--native-id', source.nativeId,
    '--generation', String(source.generation), '--agent-thread-id', source.channelId, '--broadcast-id', '217'];
  const plan = ['--town-hall', ROOM.channelId, '--recipients-file', recipientsFile, '--text-file', textFile];
  const required = (args, name) => {
    if (typeof args[name] !== 'string' || !args[name]) throw new Error(`missing --${name}`);
    return args[name];
  };
  const { assertOrdinaryPostCaller } = createDirectPostCommands({ required });
  const command = createTownHallCommands({ required, assertOrdinaryPostCaller, openState: () => ({
    state: new SurfaceState(db, { machineIdReader: () => store.machineId })
  }) });
  async function run(name, flags = [], dependencies = {}, caller = base) {
    const exit = process.exitCode;
    const output = [];
    try {
      const { args } = parseArgs([name, ...caller, ...flags]);
      process.exitCode = 0;
      const result = await command(name, args, { fetchImpl: () => assert.fail('unexpected Discord request'), ...dependencies,
        print: value => output.push(value) });
      assert.deepEqual(output, [result]);
      return { result, exit: process.exitCode };
    } finally { process.exitCode = exit; }
  }
  function cli(name, flags = []) {
    const result = spawnSync(process.execPath, [CLI, name, ...opts, ...flags], { encoding: 'utf8', timeout: 6000 });
    if (result.error) throw result.error;
    return { result: result.stdout ? JSON.parse(result.stdout) : null, exit: result.status, error: result.stderr };
  }
  return { state, store, source, target, extra, base, plan, run, cli, textFile, recipientsFile,
    send: (dependencies, flags = [...plan, '--no-deadline']) => run('town-hall-send', flags, dependencies) };
}

const states = result => result.recipients.map(row => row.state);

function sentFlags(recover, messageId) {
  return recover.sent.map(value => value === '<message-id>' ? messageId : value);
}

function assertRecoveryRefused(f, flags, reason) {
  const receipts = f.state.listReceipts();
  const refusal = f.cli('recover', flags);
  assert.equal(refusal.exit, 1, 'invalid evidence must refuse settlement');
  assert.match(refusal.error, reason);
  assert.deepEqual(f.state.listReceipts(), receipts);
}

function assertWrongNonceRefused(f, recover, messageId) {
  const flags = sentFlags(recover, messageId);
  flags[flags.indexOf('--town-hall-nonce') + 1] = 'wrong-nonce';
  assertRecoveryRefused(f, flags, /not admissible/);
}

function assertNoncanonicalIdsRefused(f, recover, postedId) {
  assert.equal(postedId, '7000');
  for (const messageId of ['07000', '007000', '0', '00', '01234567890123456789']) {
    assertRecoveryRefused(f, sentFlags(recover, messageId), /requires a Discord message id/);
  }
}

function addThirdRecipient(f) {
  const third = bindTarget(f.store, { ...EXTRA, channelId: '106',
    nativeId: '99999999-9999-4999-8999-999999999999' }, '107');
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target, f.extra, third]));
  return third;
}

function loseChildResponse(target, firstId) {
  return transport(call => {
    if (call.channelId === target.channelId) throw new Error('lost response');
  }, firstId);
}

async function assertRecipientsFileRefused(f) {
  const receipts = f.state.listReceipts();
  const discord = transport();
  const { exit, result } = await f.send(discord);
  assert.equal(exit, 1);
  assert.match(result.stopped, /recipients file must be a regular file/);
  assert.deepEqual(discord.calls, []);
  assert.deepEqual(f.state.listReceipts(), receipts);
  assert.deepEqual(f.state.listTownHallBroadcasts(), []);
}

test('town-hall-send refuses a recipients FIFO without creating a broadcast', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.recipientsFile);
  execFileSync('mkfifo', ['-m', '600', f.recipientsFile]);
  await assertRecipientsFileRefused(f);
});

test('town-hall-send refuses a recipients file swapped for a FIFO without waiting for a writer', async t => {
  const f = fixture(t);
  await withFifoSwap(f.recipientsFile, 'statSync', () => assertRecipientsFileRefused(f));
});

test('room parts are first, refusal can be retried by id, a different plan conflicts, and receiver progress takes precedence', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.textFile, 'Report status. '.repeat(180));
  const discord = transport(call => call.channelId === f.target.channelId ? refused(403) : null);
  const first = await f.send(discord);
  assert.equal(first.exit, 1);
  assert.deepEqual(states(first.result), ['not sent', 'posted']);
  assert.equal(first.result.recipients[0].status, 403);
  assert.equal(first.result.postedIsDelivered, false);
  assert.equal(first.result.room.complete, true);
  const room = discord.accepted.filter(call => call.channelId === ROOM.channelId);
  assert.ok(room.length > 1);
  assert.deepEqual(discord.calls.slice(0, room.length), room);
  const child = discord.accepted.at(-1);
  const packet = decodeTownHallChild(child.content, TOKEN, f.extra);
  assert.equal(packet.roomMessageId, room[0].id);
  assert.equal(Object.hasOwn(packet, 'text'), false);
  assert.equal(f.state.acceptDiscordMessage({ ...childEvent(child.id, f.extra, packet), content: child.content }, { agentToken: TOKEN }).accepted, true);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['not sent', 'accepted']);
  fs.writeFileSync(f.textFile, 'A different instruction.');
  const next = transport();
  const conflict = await f.send(next);
  assert.equal(conflict.exit, 1);
  assert.match(conflict.result.stopped, /identity conflict/);
  assert.deepEqual(next.calls, []);
  const rerun = await f.send(next, []);
  assert.equal(rerun.exit, 0);
  assert.deepEqual(states(rerun.result), ['posted', 'accepted']);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.target.channelId]);
});

test('required deadline, parent source and duplicate or oversized recipient files refuse before creation', async t => {
  const f = fixture(t);
  const discord = transport();
  for (const flags of [f.plan, [...f.plan, '--no-deadline', '--deadline', '2030-01-01T00:00:00Z'],
    [...f.plan, '--deadline', '2030-01-01T00:00:00']]) {
    const result = await f.send(discord, flags);
    assert.equal(result.exit, 1);
    assert.match(result.result.stopped, /no default|UTC offset/);
  }
  const parent = await f.run('town-hall-send', [...f.plan, '--no-deadline'], discord,
    f.base.map(value => value === f.source.channelId ? SOURCE.channelId : value));
  assert.match(parent.result.stopped, /source must be an enrolled thread/);
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target, f.target]));
  assert.match((await f.send(discord)).result.stopped, /invalid town-hall broadcast plan/);
  const valid = JSON.stringify([f.target]);
  fs.writeFileSync(f.recipientsFile, valid.padEnd(1_048_577));
  assert.match((await f.send(discord)).result.stopped, /recipients file is too large/);
  assert.deepEqual(discord.calls, []);
  assert.deepEqual(f.state.listTownHallBroadcasts(), []);
});

test('town-hall-send creates a broadcast from a recipients file exactly at the byte limit', async t => {
  const f = fixture(t);
  const payload = JSON.stringify([issueAgentAddress(f.target, TOKEN)]).padEnd(1_048_576);
  fs.writeFileSync(f.recipientsFile, payload);
  assert.equal(fs.statSync(f.recipientsFile).size, 1_048_576);
  const discord = transport();

  const { exit, result } = await f.send(discord);

  assert.equal(exit, 0, result.stopped);
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId, f.target.channelId]);
  const [broadcast] = f.state.listTownHallBroadcasts();
  assert.equal(broadcast.plan.broadcastId, '217');
  assert.equal(broadcast.recipients.length, 1);
});

test('a file of 500 signed addresses creates a plan for 500 recipients', async t => {
  const f = fixture(t);
  const recipients = [f.target, f.extra];
  for (let index = 0; index < 498; index += 1) {
    const parent = { ...TARGET, channelId: String(1000 + index),
      nativeId: `55555555-5555-4555-8555-${String(index).padStart(12, '0')}` };
    recipients.push(bindTarget(f.store, parent, String(2000 + index)));
  }
  const signed = JSON.stringify(recipients.map(address => issueAgentAddress(address, TOKEN)));
  fs.writeFileSync(f.recipientsFile, signed);
  t.diagnostic(`500 signed addresses use ${Buffer.byteLength(signed)} bytes`);
  const discord = transport(() => refused(401));
  const { exit, result } = await f.send(discord);
  assert.equal(exit, 1);
  assert.equal(result.stopped, 'credential-refused');
  assert.equal(discord.calls.length, 1);
  assert.equal(discord.calls[0].channelId, ROOM.channelId);
  assert.deepEqual(states(result), Array(500).fill('planned'));
  const [broadcast] = f.state.listTownHallBroadcasts();
  assert.equal(broadcast.recipients.length, 500);
});

test('unknown child refuses a wrong nonce and can be settled not sent before a recipient rebind', async t => {
  const f = fixture(t);
  const discord = loseChildResponse(f.target);
  const first = await f.send(discord);
  assert.equal(first.exit, 1);
  assert.deepEqual(states(first.result), ['outcome unknown', 'planned']);
  assert.deepEqual(discord.accepted.map(call => call.channelId), [ROOM.channelId]);
  const unknown = f.cli('town-hall-status', f.base).result.recipients[0];
  assertWrongNonceRefused(f, unknown.recover, '7001');
  assert.equal(f.cli('town-hall-status', f.base).result.recipients[0].state, 'outcome unknown');
  assert.equal(f.cli('recover', unknown.recover.notSent).result.state, 'not_sent');
  assert.equal(f.cli('recover', unknown.recover.notSent).exit, 1);
  f.state.rebind({ ...f.state.getBinding(TARGET.channelId), nativeId: SUCCESSOR }, { intakeCutoff: '170' });
  const next = transport(undefined, 7100);
  const rerun = await f.send(next, []);
  assert.equal(rerun.exit, 1);
  assert.deepEqual(rerun.result.recipients.map(row => [row.state, row.reason]), [['ended', 'recipient changed'], ['posted', undefined]]);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['ended', 'posted']);
});

test('rerun posts two planned children after a saved unknown and keeps its recovery flags intact', async t => {
  const f = fixture(t);
  const third = addThirdRecipient(f);
  const first = await f.send(loseChildResponse(f.target));
  assert.equal(first.exit, 1);
  assert.equal(first.result.stopped, 'child-outcome-unknown');
  assert.deepEqual(states(first.result), ['outcome unknown', 'planned', 'planned']);
  const [unknown] = first.result.recipients;
  const postReceipts = () => f.state.listReceipts().filter(row => row.kind.endsWith(`:${unknown.packetId}`));
  const before = postReceipts();
  assert.ok(before.length > 0);

  const discord = transport(undefined, 7100);
  const rerun = await f.send(discord, []);
  assert.equal(rerun.exit, 1);
  assert.equal(rerun.result.stopped, 'child-recovery-required');
  assert.deepEqual(states(rerun.result), ['outcome unknown', 'posted', 'posted']);
  assert.deepEqual(rerun.result.recipients[0], unknown);
  assert.deepEqual(postReceipts(), before);
  assert.deepEqual(discord.calls.map(call => call.channelId), [f.extra.channelId, third.channelId]);

  assert.equal(f.cli('recover', sentFlags(unknown.recover, '7001')).exit, 0);
  const complete = await f.send(discord, []);
  assert.equal(complete.exit, 0);
  assert.equal(complete.result.stopped, null);
  assert.equal(discord.calls.length, 2);
});

test('rerun stops at a newly unknown child before posting the next one', async t => {
  const f = fixture(t);
  addThirdRecipient(f);
  assert.equal((await f.send(loseChildResponse(f.target))).result.stopped, 'child-outcome-unknown');
  const discord = loseChildResponse(f.extra, 7100);
  const rerun = await f.send(discord, []);
  assert.equal(rerun.exit, 1);
  assert.equal(rerun.result.stopped, 'child-outcome-unknown');
  assert.deepEqual(states(rerun.result), ['outcome unknown', 'outcome unknown', 'planned']);
  assert.deepEqual(discord.calls.map(call => call.channelId), [f.extra.channelId]);
});

test('rerun exits one while a child needs recovery even if intake already accepted it', async t => {
  const f = fixture(t);
  const discord = loseChildResponse(f.target);
  assert.equal((await f.send(discord)).result.stopped, 'child-outcome-unknown');
  const [, unknown] = discord.calls;
  const packet = decodeTownHallChild(unknown.content, TOKEN, f.target);
  const intake = f.state.acceptDiscordMessage(childEvent(unknown.id, f.target, packet), { agentToken: TOKEN });
  assert.equal(intake.accepted, true);

  const rerun = await f.send(transport(undefined, 7100), []);
  assert.equal(rerun.exit, 1);
  assert.equal(rerun.result.stopped, 'child-recovery-required');
  assert.equal(rerun.result.allPosted, true);
  assert.deepEqual(states(rerun.result), ['accepted', 'posted']);
  const [accepted] = rerun.result.recipients;
  assert.equal(f.cli('recover', sentFlags(accepted.recover, unknown.id)).result.state, 'sent');
  assert.equal((await f.send(transport(), [])).exit, 0);
});

test('child recovery refuses malformed ids and ids belonging to a room part or another child', async t => {
  const f = fixture(t);
  const first = await f.send(loseChildResponse(f.target));
  const rerun = await f.send(transport(undefined, 7100), []);
  assert.equal(rerun.exit, 1);
  const [unknown, other] = f.cli('town-hall-status', f.base).result.recipients;
  assert.equal(other.state, 'posted');
  assertNoncanonicalIdsRefused(f, unknown.recover, first.result.room.anchorMessageId);
  assertRecoveryRefused(f, sentFlags(unknown.recover, 'not-a-snowflake'), /requires a Discord message id/);
  assertRecoveryRefused(f, sentFlags(unknown.recover, first.result.room.anchorMessageId), /already belongs/);
  assertRecoveryRefused(f, sentFlags(unknown.recover, other.messageId), /already belongs/);
  assert.deepEqual(f.cli('town-hall-status', f.base).result.recipients[0], unknown);
  assert.equal(f.cli('recover', sentFlags(unknown.recover, '7001')).result.state, 'sent');
});

test('room recovery refuses malformed ids and ids belonging to another room part or a child', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.textFile, 'Report status. '.repeat(180));
  const discord = transport(call => {
    if (call.id === '7001') throw new Error('lost room response');
  });
  const first = await f.send(discord);
  const unknown = first.result.room.parts[1];
  assert.ok(unknown.recover);

  const [broadcast] = f.state.listTownHallBroadcasts();
  const [{ packetId }] = broadcast.recipients;
  const posts = new TownHallChildPosts({ BindingError, StateCorruptError, discordNonce }, f.state, broadcast);
  const { post: { attemptId } } = posts.reserve(packetId);
  posts.start(packetId, attemptId, Date.now);
  posts.record(packetId, attemptId, { state: 'sent', messageId: '7100' });

  assertNoncanonicalIdsRefused(f, unknown.recover, first.result.room.parts[0].messageId);
  assertRecoveryRefused(f, sentFlags(unknown.recover, 'not-a-snowflake'), /requires a Discord message id/);
  assertRecoveryRefused(f, sentFlags(unknown.recover, first.result.room.parts[0].messageId), /already belongs/);
  assertRecoveryRefused(f, sentFlags(unknown.recover, '7100'), /already belongs/);
  assert.deepEqual(f.cli('town-hall-status', f.base).result.room.parts[1], unknown);
  assert.equal(f.cli('recover', sentFlags(unknown.recover, '7001')).result.state, 'sent');
});

test('withdrawal between children records once and keeps unfinished old or unreadable broadcasts visible', async t => {
  const f = fixture(t);
  const other = f.state.createTownHallBroadcast(broadcastInput(f.source, f.target, { broadcastId: 'old' })).broadcast;
  const malformedKey = 'a'.repeat(64);
  f.state.receipt(null, `town-hall-manifest/v1:${malformedKey}`, { broken: true });
  for (let index = 0; index < 201; index += 1) f.state.receipt(null, 'fixture-filler', {});
  const discord = transport(call => {
    if (call.channelId === f.target.channelId) {
      const { withdrawal } = f.cli('town-hall-withdraw', f.base).result;
      assert.equal(withdrawal.recorded, true);
      assert.deepEqual(withdrawal.recipients.map(row => row.disposition), ['may still arrive', 'stopped']);
    }
  });
  const sent = await f.send(discord);
  assert.equal(sent.exit, 1);
  assert.equal(sent.result.withdrawn, true);
  assert.deepEqual(states(sent.result), ['ended', 'ended']);
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId, f.target.channelId]);
  const second = f.cli('town-hall-withdraw', f.base);
  assert.equal(second.exit, 0);
  assert.equal(second.result.withdrawal.recorded, false);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['ended', 'ended']);
  for (const flags of [[], ['--all']]) {
    const { result, exit } = f.cli('status', flags);
    assert.equal(exit, 0);
    assert.equal(result.townHallBroadcasts.length, 2);
    assert.deepEqual(result.townHallBroadcasts.find(row => row.broadcastId === other.plan.broadcastId).counts, {
      planned: 1, posted: 0, 'not sent': 0, 'outcome unknown': 0, held: 0, accepted: 0,
      'possibly delivered': 0, submitted: 0, acknowledged: 0, ended: 0
    });
    assert.equal(result.townHallBroadcasts.find(row => row.journalKey === malformedKey).state, 'unreadable');
  }
  assert.equal(f.state.getMessage(discord.accepted[1].id), null);
});

test('rate limits obey a shared wait budget, a deadline during a wait, and global refusal on the second child', async t => {
  for (const scenario of ['over-budget', 'shared-budget', 'deadline', 'global', 'room-401']) {
    const f = fixture(t);
    const start = Date.now();
    let now = start;
    const waits = [];
    const discord = transport(call => {
      if (scenario === 'room-401' && call.channelId === ROOM.channelId) return refused(401);
      if (scenario === 'shared-budget' && call.channelId === ROOM.channelId && call.id === '7000') return refused(429, 35);
      if (scenario === 'shared-budget' && call.channelId === f.target.channelId) return refused(429, 30);
      if (scenario === 'over-budget' && call.channelId === f.target.channelId) return refused(429, 61);
      if (scenario === 'deadline' && call.channelId === f.target.channelId) return refused(429, 30);
      if (scenario === 'global' && call.channelId === f.extra.channelId) return refused(429, 1, true);
      return null;
    });
    const expected = {
      'over-budget': ['rate-limit-wait-exceeded', ['not sent', 'planned'], [ROOM.channelId], []],
      'shared-budget': ['rate-limit-wait-exceeded', ['not sent', 'planned'], [ROOM.channelId], [35_000]],
      deadline: ['expired', ['ended', 'ended'], [ROOM.channelId], [30_000]],
      global: ['global-rate-limit', ['posted', 'not sent'], [ROOM.channelId, f.target.channelId], []],
      'room-401': ['credential-refused', ['planned', 'planned'], [], []]
    }[scenario];
    const flags = scenario === 'deadline' ? [...f.plan, '--deadline', new Date(start + 20_000).toISOString()] : undefined;
    const settled = await f.send({ ...discord, now: () => now, wait: async delay => {
      waits.push(delay);
      assert.ok(waits.length <= expected[3].length, `${scenario}: unexpected wait #${waits.length}`);
      now += delay;
    } }, flags);
    assert.equal(settled.exit, 1);
    assert.deepEqual([settled.result.stopped, states(settled.result), discord.accepted.map(call => call.channelId), waits], expected, scenario);
    const { result } = f.cli('town-hall-status', f.base);
    assert.deepEqual(states(result), scenario === 'deadline' ? ['not sent', 'planned'] : expected[1], scenario);
    const atSenderTime = await f.run('town-hall-status', [], { now: () => now });
    assert.deepEqual(states(atSenderTime.result), expected[1], scenario);
  }
});

test('a temporarily unready recipient remains eligible once the same binding is ready again', async t => {
  const f = fixture(t);
  const binding = f.state.getBinding(EXTRA.channelId);
  const discord = transport(call => {
    if (call.channelId === f.target.channelId) f.state.setBindingReadiness(EXTRA.channelId, READINESS.PENDING, 'fixture unready', binding);
  });
  const first = await f.send(discord);
  assert.equal(first.exit, 1);
  assert.deepEqual(states(first.result), ['posted', 'not sent']);
  assert.equal(first.result.recipients[1].reason, 'recipient is not ready');
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId, f.target.channelId]);
  f.state.setBindingReadiness(EXTRA.channelId, READINESS.READY, 'fixture ready', binding);
  const next = transport();
  assert.equal((await f.send(next, [])).exit, 0);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
});

test('status follows a posted child into holds and native custody, and withdrawal reports each disposition', async t => {
  const f = fixture(t);
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, held, accepted] = discord.accepted;
  const ingest = (call, target, machineId) => {
    const packet = decodeTownHallChild(call.content, TOKEN, target);
    return f.state.acceptDiscordMessage(childEvent(call.id, target, packet), { agentToken: TOKEN, machineId });
  };
  assert.equal(ingest(held, f.target, null).accepted, false);
  assert.equal(ingest(accepted, f.extra, 'machine-a').accepted, true);
  const status = () => f.cli('town-hall-status', f.base).result;
  const first = status();
  assert.deepEqual(states(first), ['held', 'accepted']);
  assert.equal(first.recipients[0].cause, 'machine-id-unreadable');
  assert.ok(Date.parse(first.recipients[0].nextTryAt));
  assert.equal(f.state.claimDispatch(accepted.id).claimed, true);
  assert.deepEqual(states(status()), ['held', 'possibly delivered']);
  f.state.markSubmitted(accepted.id);
  assert.deepEqual(states(status()), ['held', 'submitted']);
  recordNativeAcknowledgment(f.state, { provider: f.extra.provider, nativeId: f.extra.nativeId,
    generation: f.extra.generation, messageId: accepted.id });
  assert.deepEqual(states(status()), ['held', 'acknowledged']);
  const withdrawn = f.cli('town-hall-withdraw', f.base).result;
  assert.deepEqual(states(withdrawn), ['ended', 'acknowledged']);
  assert.deepEqual(withdrawn.withdrawal.recipients.map(row => row.disposition), ['stopped', 'already in session']);
  assert.equal(f.cli('status').result.townHallBroadcasts, undefined);
});

test('a posted child refused after the source unbinds ends the broadcast', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, child] = discord.accepted;
  const packet = decodeTownHallChild(child.content, TOKEN, f.target);
  const [broadcast] = f.state.listTownHallBroadcasts();
  assert.equal(broadcast.plan.deadlineAt, null);
  assert.equal(f.cli('status').result.townHallBroadcasts[0].counts.posted, 1);

  f.state.unbind(SOURCE.channelId);
  const intake = f.state.acceptDiscordMessage(childEvent(child.id, f.target, packet), { agentToken: TOKEN });
  assert.equal(intake.reason, 'town-hall-child-refused');
  const refusal = JSON.parse(f.state.listReceiptsOfKind('intake-rejected').at(-1).detail);
  assert.equal(refusal.discordId, child.id);
  assert.equal(refusal.townHallRefusal, 'source-unbound');
  assert.equal(refusal.endedTownHallChildId, undefined);

  await t.test('progress keeps the reason and the posted message ID', () => {
    const progress = readTownHallProgress({ BindingError, StateCorruptError, discordNonce }, f.state, MESSAGE_STATES,
      broadcast, Date.now());
    const [recipient] = progress.recipients;
    assert.equal(recipient.state, 'ended');
    assert.equal(recipient.reason, 'refused');
    assert.equal(recipient.cause, 'source-unbound');
    assert.equal(recipient.messageId, child.id);
    assert.equal(recipient.posted, true);
  });
  await t.test('plain status omits the finished broadcast', () => {
    const { result, exit } = f.cli('status');
    assert.equal(exit, 0);
    assert.equal(result.townHallBroadcasts, undefined);
  });
});

async function postOneChild(f) {
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, child] = discord.accepted;
  const packet = decodeTownHallChild(child.content, TOKEN, f.target);
  const initial = f.cli('status').result.townHallBroadcasts[0];
  assert.equal(initial.deadlineAt, null);
  assert.equal(initial.counts.posted, 1);
  return childEvent(child.id, f.target, packet);
}

const finalRefusalCases = [
  ['recipient rebound', 'bot-source', (f, event) => {
    f.state.rebind({ ...f.state.getBinding(TARGET.channelId), nativeId: SUCCESSOR }, { intakeCutoff: '170' });
    return event;
  }],
  ['invalid event', 'invalid-event', (_f, event) => ({ ...event, authorId: '' })]
];

for (const [scenario, reason, prepareEvent] of finalRefusalCases) {
  test(`a posted child with a final intake refusal ends the broadcast: ${scenario}`, async t => {
    const f = fixture(t);
    const event = await postOneChild(f);
    const intake = f.state.acceptDiscordMessage(prepareEvent(f, event), { agentToken: TOKEN });
    assert.equal(intake.reason, reason);
    const refusal = JSON.parse(f.state.listReceiptsOfKind('intake-rejected').at(-1).detail);
    assert.equal(refusal.discordId, event.id);
    assert.equal(refusal.reason, reason);
    assert.equal(refusal.townHallRefusal, undefined);

    await t.test('town hall status shows the recorded cause and posted message ID', () => {
      const { result, exit } = f.cli('town-hall-status', f.base);
      assert.equal(exit, 0);
      const [recipient] = result.recipients;
      assert.deepEqual(
        { state: recipient.state, reason: recipient.reason, cause: recipient.cause, messageId: recipient.messageId },
        { state: 'ended', reason: 'refused', cause: refusal.reason, messageId: event.id }
      );
      assert.equal(recipient.posted, true);
    });
    await t.test('plain status omits the finished broadcast', () => {
      const { result, exit } = f.cli('status');
      assert.equal(exit, 0);
      assert.equal(result.townHallBroadcasts, undefined);
    });
  });
}

test('a posted child refused during an intake pause stays posted until accepted', async t => {
  const f = fixture(t);
  const event = await postOneChild(f);
  const binding = f.state.getBinding(TARGET.channelId);
  assert.ok(f.state.pauseOrdinaryHandoffIntake(binding.channelId, binding));
  // A partial event is rejected before the enrolled-thread intake can defer readiness.
  const paused = f.state.acceptDiscordMessage({ ...event, authorId: '' }, { agentToken: TOKEN });
  assert.equal(paused.accepted, false);
  const refusal = JSON.parse(f.state.listReceiptsOfKind('intake-rejected').at(-1).detail);
  assert.equal(refusal.discordId, event.id);
  assert.equal(refusal.reason, 'handoff-intake-paused');
  assert.equal(f.state.hasIntakeEvidence(event.id), false);
  const [posted] = f.cli('town-hall-status', f.base).result.recipients;
  assert.equal(posted.state, 'posted');
  assert.equal(posted.messageId, event.id);

  assert.ok(f.state.restoreOrdinaryHandoffIntake(binding.channelId, binding));
  assert.equal(f.state.acceptDiscordMessage(event, { agentToken: TOKEN }).accepted, true);
  const [accepted] = f.cli('town-hall-status', f.base).result.recipients;
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.messageId, event.id);
});

test('a permanent intake refusal appears in progress without changing the saved withdrawal answer', async t => {
  const f = fixture(t);
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, child] = discord.accepted;
  const packet = decodeTownHallChild(child.content, TOKEN, f.target);
  const intake = f.state.acceptDiscordMessage(childEvent(child.id, f.target, packet), { agentToken: TOKEN, machineId: 'machine-b' });
  assert.equal(intake.reason, 'town-hall-child-refused');
  const { result, exit } = f.cli('town-hall-withdraw', f.base);
  assert.equal(exit, 0);
  assert.equal(result.withdrawal.recorded, true);
  assert.equal(result.withdrawal.recipients[0].status, 'withdrawn');
  assert.equal(result.withdrawal.recipients[0].disposition, 'stopped');
  const [recipient] = result.recipients;
  assert.equal(recipient.state, 'ended');
  assert.equal(recipient.messageId, child.id);
  assert.equal(recipient.cause, 'machine-mismatch');
});

async function acceptPostedRecipients(f) {
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, first, second] = discord.accepted;
  for (const [call, target] of [[first, f.target], [second, f.extra]]) {
    const packet = decodeTownHallChild(call.content, TOKEN, target);
    const intake = f.state.acceptDiscordMessage(childEvent(call.id, target, packet), { agentToken: TOKEN });
    assert.equal(intake.accepted, true);
  }
  return first.id;
}

function corruptAttachments(f, messageId) {
  f.state.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?').run('{', messageId);
  assert.throws(() => f.state.getMessage(messageId), /message attachments are invalid/);
}

test('each progress command keeps reporting beside an unreadable accepted recipient', async t => {
  const f = fixture(t);
  const messageId = await acceptPostedRecipients(f);
  const show = () => f.cli('town-hall-status', f.base);
  const resend = () => f.run('town-hall-send');
  const before = await show();
  const beforeResend = await resend();
  const summaryBefore = f.cli('status');
  const allBefore = f.cli('status', ['--all']);
  assert.deepEqual(states(before.result), ['accepted', 'accepted']);
  assert.equal(summaryBefore.result.townHallBroadcasts[0].counts.accepted, 2);
  corruptAttachments(f, messageId);

  for (const [label, read, control] of [['town-hall-status', show, before], ['send rerun', resend, beforeResend]]) {
    await t.test(label, async () => {
      const { result, exit } = await read();
      assert.equal(exit, control.exit);
      assert.equal(result.allPosted, true);
      const [unreadable, other] = result.recipients;
      assert.equal(unreadable.state, 'possibly delivered');
      assert.equal(unreadable.messageId, messageId);
      assert.match(unreadable.cause, /message row is unreadable/);
      assert.deepEqual(other, control.result.recipients[1]);
    });
  }
  for (const [flags, control] of [[[], summaryBefore], [['--all'], allBefore]]) {
    await t.test(['status', ...flags].join(' '), () => {
      const { result, exit } = f.cli('status', flags);
      assert.equal(exit, control.exit);
      const [previous] = control.result.townHallBroadcasts;
      assert.deepEqual(result.townHallBroadcasts, [{ ...previous,
        counts: { ...previous.counts, accepted: 1, 'possibly delivered': 1 } }]);
    });
  }
});

test('withdraw prints the saved answer beside an unreadable recipient row', async t => {
  const f = fixture(t);
  const messageId = await acceptPostedRecipients(f);
  corruptAttachments(f, messageId);
  const { result, exit } = f.cli('town-hall-withdraw', f.base);
  const [{ journalKey }] = f.state.listTownHallBroadcasts();
  assert.equal(f.state.listReceiptsOfKind(`town-hall-withdrawal/v1:${journalKey}`).length, 1);
  assert.equal(exit, 0);
  assert.equal(result.withdrawn, true);
  assert.equal(result.withdrawal.recorded, true);
  assert.deepEqual(result.withdrawal.recipients.map(row => row.status), ['possibly-delivered', 'withdrawn']);
  assert.equal(result.withdrawal.recipients[0].messageId, messageId);
  assert.equal(result.recipients[0].state, 'possibly delivered');
});

test('withdraw prints the saved answer when room progress cannot be read', async t => {
  const f = fixture(t);
  await acceptPostedRecipients(f);
  const [{ journalKey }] = f.state.listTownHallBroadcasts();
  const before = f.cli('town-hall-status', f.base).result;
  f.state.receipt(null, `town-hall-publication-part/v1:${journalKey}:unexpected`, {});
  const kind = `town-hall-withdrawal/v1:${journalKey}`;
  const expectedRecipients = before.recipients.map(({ packetId, target, messageId }) =>
    ({ packetId, target, messageId, status: 'withdrawn' }));

  const first = f.cli('town-hall-withdraw', f.base);
  assert.equal(f.state.listReceiptsOfKind(kind).length, 1);
  const second = f.cli('town-hall-withdraw', f.base);
  assert.equal(f.state.listReceiptsOfKind(kind).length, 1);
  for (const [attempt, recorded] of [[first, true], [second, false]]) {
    assert.equal(attempt.exit, 1);
    assert.equal(attempt.result.withdrawn, true);
    assert.match(attempt.result.stopped, /progress could not be read.*town-hall publication journal is corrupt/i);
    assert.deepEqual(attempt.result.withdrawal, { recorded, recipients: expectedRecipients });
  }
});

test('room unknown prevents every child until a matching nonce and message id settle it', async t => {
  const f = fixture(t);
  const discord = transport(() => { throw new Error('response lost'); });
  const initial = await f.send(discord);
  assert.equal(initial.exit, 1);
  assert.equal(initial.result.stopped, 'room-outcome-unknown');
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId]);
  const { recover } = f.cli('town-hall-status', f.base).result.room.parts[0];
  assert.equal(f.cli('recover', recover.notSent).result.state, 'not_sent');
  const retry = await f.send(discord, []);
  const unknown = retry.result.room.parts[0];
  assertWrongNonceRefused(f, unknown.recover, '7000');
  assert.deepEqual(f.cli('town-hall-status', f.base).result.room.parts[0], unknown);
  const flags = sentFlags(unknown.recover, '7000');
  assert.equal(f.cli('recover', flags).result.state, 'sent');
  const next = transport();
  assert.equal((await f.send(next, [])).exit, 0);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.target.channelId, f.extra.channelId]);
  assert.equal(f.cli('recover', flags).exit, 1);
});

test('a simultaneous send stops at the live child claim without a duplicate request', { timeout: 8000 }, async t => {
  const f = fixture(t);
  const third = addThirdRecipient(f);
  assert.equal((await f.send(loseChildResponse(f.target))).result.stopped, 'child-outcome-unknown');
  let arrived;
  let release;
  const entered = new Promise(resolve => { arrived = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const deadline = setTimeout(release, 6000);
  const first = transport(async call => {
    if (call.channelId === f.extra.channelId) {
      arrived();
      await blocked;
    }
  }, 7100);
  const pending = f.send(first, []);
  try {
    await Promise.race([entered, pending.then(() => assert.fail('first send never reached its child'))]);
    const second = transport();
    const concurrent = await f.send(second, []);
    assert.equal(concurrent.exit, 1);
    assert.equal(concurrent.result.stopped, 'child-post-in-progress');
    assert.deepEqual(states(concurrent.result), ['outcome unknown', 'planned', 'planned']);
    assert.deepEqual(second.calls, []);
  } finally {
    clearTimeout(deadline);
    release();
    await pending;
  }
  assert.deepEqual(first.accepted.map(call => call.channelId), [f.extra.channelId, third.channelId]);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['outcome unknown', 'posted', 'posted']);
});

function startSender(f, args, env = {}) {
  const sender = spawn(process.execPath, [path.join(__dirname, 'helpers/town-hall-interrupted-send.cjs'), ...args],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(sender, 'exit');
  const started = Promise.race([once(sender, 'message').then(([message]) => message),
    exited.then(() => assert.fail('sender exited before reporting its attempt'))]);
  const pid = sender.pid;
  const owner = f.state.directPostOwnerIdentity(pid);
  return { sender, exited, started, pid, owner, async disconnect() {
    if (sender.connected) sender.disconnect();
    return exited;
  } };
}

function startInterruptedSender(f, channelId) {
  return startSender(f, ['town-hall-send', '--db', f.state.db.location(), ...f.base, ...f.plan, '--no-deadline'],
    { DISCORD_217_INTERRUPT_ROOM: channelId === ROOM.channelId ? '1' : '0' });
}

test('room recovery refuses both settlements while the sender is alive', { timeout: 18_000 }, async t => {
  const f = fixture(t);
  const live = startInterruptedSender(f, ROOM.channelId);
  try {
    const request = await live.started;
    assert.equal(request.channelId, ROOM.channelId);
    const [broadcast] = f.state.listTownHallBroadcasts();
    const { partId, publication } = f.state.getTownHallPublicationSet(broadcast.journalKey).parts[0];
    assert.equal(publication.status, 'in_flight');
    assert.ok(live.pid && live.owner?.ownerStartTime);
    assert.deepEqual(publication.owner, live.owner);
    const flags = ['--town-hall-broadcast-id', broadcast.plan.broadcastId, '--town-hall-journal-key', broadcast.journalKey,
      '--town-hall-part-id', partId, '--town-hall-attempt-id', publication.attemptId, '--resolution'];
    assertRecoveryRefused(f, [...flags, 'sent', '--town-hall-message-id', '7000', '--town-hall-nonce', request.nonce], /not admissible/);
    assertRecoveryRefused(f, [...flags, 'not_sent'], /not admissible/);
    assert.deepEqual(f.state.getTownHallPublication(broadcast.journalKey, partId), publication);
  } finally { assert.deepEqual(await live.disconnect(), [0, null]); }
});

test('a send stops at a child whose other sender exits during this run', { timeout: 18_000 }, async t => {
  const f = fixture(t);
  addThirdRecipient(f);
  const initial = await f.send(transport(call => call.channelId === f.target.channelId ? refused(401) : null));
  assert.equal(initial.result.stopped, 'credential-refused');
  const [broadcast] = f.state.listTownHallBroadcasts();
  const packetId = broadcast.recipients.find(({ target }) => target.channelId === f.extra.channelId).packetId;
  const other = startSender(f, ['hold-child', f.state.db.location(), broadcast.journalKey, packetId]);
  try {
    const attempt = await other.started;
    assert.equal(attempt.packetId, packetId);
    const posts = new TownHallChildPosts({ BindingError, StateCorruptError, discordNonce }, f.state, broadcast);
    assert.equal(posts.get(packetId).state, 'in_flight');
    const discord = transport(async call => {
      if (call.channelId === f.target.channelId) await other.disconnect();
    }, 7100);

    const run = await f.send(discord, []);

    assert.equal(run.result.stopped, 'child-outcome-unknown');
    assert.equal(run.exit, 1);
    assert.deepEqual(discord.calls.map(call => call.channelId), [f.target.channelId]);
    const [unknown] = run.result.recipients.filter(row => row.state === 'outcome unknown');
    assert.equal(unknown?.packetId, packetId);
    const flags = unknown.recover.notSent;
    assert.equal(flags[flags.indexOf('--town-hall-attempt-id') + 1], attempt.attemptId);
  } finally { assert.deepEqual(await other.disconnect(), [0, null]); }
});

async function interruptSender(f, channelId) {
  const { sender, exited, started, pid, owner } = startInterruptedSender(f, channelId);
  try {
    assert.ok(pid && owner?.ownerStartTime);
    const request = await started;
    assert.equal(request.channelId, channelId);
    assert.deepEqual(f.state.directPostOwnerIdentity(pid), owner);
    assert.equal(sender.kill('SIGKILL'), true);
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    return request;
  } finally { await exited; }
}

test('a sender killed after the request leaves unknown custody across a restart', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const request = await interruptSender(f, f.target.channelId);
  const next = transport();
  const repeated = await f.send(next, []);
  assert.equal(repeated.exit, 1);
  assert.equal(repeated.result.stopped, 'child-recovery-required');
  assert.deepEqual(states(repeated.result), ['outcome unknown', 'posted']);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
  const status = f.cli('town-hall-status', f.base).result;
  assert.deepEqual(states(status), ['outcome unknown', 'posted']);
  assert.equal(status.room.anchorMessageId, '7999');
  const sent = sentFlags(status.recipients[0].recover, '8000');
  assert.equal(sent.at(-1), request.nonce);
  assert.equal(f.cli('recover', sent).result.state, 'sent');
  assert.equal((await f.send(next, [])).exit, 0);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
});

test('refused room evidence leaves an orphaned in-flight attempt untouched', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const { nonce } = await interruptSender(f, ROOM.channelId);
  const [broadcast] = f.state.listTownHallBroadcasts();
  const { partId, publication } = f.state.getTownHallPublicationSet(broadcast.journalKey).parts[0];
  assert.equal(publication.status, 'in_flight');
  const flags = ['--town-hall-broadcast-id', broadcast.plan.broadcastId, '--town-hall-journal-key', broadcast.journalKey,
    '--town-hall-attempt-id', publication.attemptId, '--town-hall-part-id', partId,
    '--resolution', 'sent', '--town-hall-message-id', '7999', '--town-hall-nonce'];
  assertRecoveryRefused(f, [...flags, 'wrong-nonce'], /not admissible/);
  assert.deepEqual(f.state.getTownHallPublication(broadcast.journalKey, partId), publication);
  assert.equal(f.cli('recover', [...flags, nonce]).result.state, 'sent');
});
