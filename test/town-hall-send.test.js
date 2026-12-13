'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { READINESS, SurfaceState } = require('../src/state');
const { issueAgentAddress } = require('../src/agent-message');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { decodeTownHallChild } = require('../src/town-hall-child');
const { createTownHallCommands } = require('../src/cli/town-hall-commands');
const { createDirectPostCommands } = require('../src/cli/direct-post-commands');
const { parseArgs } = require('../src/cli');
const { enrollChild } = require('./agent-message-fixtures');
const { TOKEN, ROOM, SOURCE, TARGET, openStore, bindReady, bindTarget, broadcastInput, childEvent } = require('./helpers/town-hall-receiving');

const CLI = path.resolve(__dirname, '../src/cli.js');
const EXTRA = { ...TARGET, channelId: '104', nativeId: '33333333-3333-4333-8333-333333333333' };
const SUCCESSOR = '44444444-4444-4444-8444-444444444444';

function transport(respond = () => null) {
  const calls = [];
  const accepted = [];
  const fetchImpl = async (url, options) => {
    assert.equal(options.method, 'POST');
    const channelId = /\/channels\/(\d+)\/messages$/.exec(url)?.[1];
    const payload = JSON.parse(options.body);
    assert.equal(payload.enforce_nonce, true);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    const call = { channelId, ...payload, id: String(7000 + calls.length) };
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
  fs.writeFileSync(f.recipientsFile, JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ ...f.target,
    nativeId: `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`, channelId: String(1000 + index) }))));
  assert.match((await f.send(discord)).result.stopped, /recipients file is too large/);
  assert.deepEqual(discord.calls, []);
  assert.deepEqual(f.state.listTownHallBroadcasts(), []);
});

test('unknown child stops the send and needs recovering before the rerun can post again', async t => {
  const f = fixture(t);
  const discord = transport(call => { if (call.channelId === f.target.channelId) throw new Error('lost response'); });
  const first = await f.send(discord);
  assert.equal(first.exit, 1);
  assert.deepEqual(states(first.result), ['outcome unknown', 'planned']);
  assert.deepEqual(discord.accepted.map(call => call.channelId), [ROOM.channelId]);
  const next = transport();
  assert.equal((await f.send(next, [])).result.stopped, 'child-outcome-unknown');
  assert.deepEqual(next.calls, []);
  const unknown = f.cli('town-hall-status', f.base).result.recipients[0];
  const wrong = unknown.recover.sent.map(value => value === '<message-id>' ? '7001' : value);
  wrong[wrong.length - 1] = 'wrong';
  assert.equal(f.cli('recover', wrong).exit, 1);
  assert.equal(f.cli('recover', unknown.recover.notSent).result.state, 'not_sent');
  assert.equal(f.cli('recover', unknown.recover.notSent).exit, 1);
  f.state.rebind({ ...f.state.getBinding(TARGET.channelId), nativeId: SUCCESSOR }, { intakeCutoff: '170' });
  const rerun = await f.send(next, []);
  assert.equal(rerun.exit, 1);
  assert.deepEqual(rerun.result.recipients.map(row => [row.state, row.reason]), [['ended', 'recipient changed'], ['posted', undefined]]);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['ended', 'posted']);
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
    const flags = scenario === 'deadline' ? [...f.plan, '--deadline', new Date(start + 20_000).toISOString()] : undefined;
    const settled = await f.send({ ...discord, now: () => now, wait: async delay => { waits.push(delay); now += delay; } }, flags);
    assert.equal(settled.exit, 1);
    const expected = {
      'over-budget': ['rate-limit-wait-exceeded', ['not sent', 'planned'], [ROOM.channelId], []],
      'shared-budget': ['rate-limit-wait-exceeded', ['not sent', 'planned'], [ROOM.channelId], [35_000]],
      deadline: ['expired', ['ended', 'ended'], [ROOM.channelId], [30_000]],
      global: ['global-rate-limit', ['posted', 'not sent'], [ROOM.channelId, f.target.channelId], []],
      'room-401': ['credential-refused', ['planned', 'planned'], [], []]
    }[scenario];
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
  const sentFlags = retry.result.room.parts[0].recover.sent.map(value => value === '<message-id>' ? '7000' : value);
  assert.equal(f.cli('recover', sentFlags).result.state, 'sent');
  const next = transport();
  assert.equal((await f.send(next, [])).exit, 0);
  assert.deepEqual(next.calls.map(call => call.channelId), [f.target.channelId, f.extra.channelId]);
  assert.equal(f.cli('recover', sentFlags).exit, 1);
});

test('a simultaneous send stops at the live child claim without a duplicate request', { timeout: 8000 }, async t => {
  const f = fixture(t);
  let arrived;
  let release;
  const entered = new Promise(resolve => { arrived = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const deadline = setTimeout(release, 6000);
  const first = transport(async call => {
    if (call.channelId === f.target.channelId) {
      arrived();
      await blocked;
    }
  });
  const pending = f.send(first);
  try {
    await Promise.race([entered, pending.then(() => assert.fail('first send never reached its child'))]);
    const second = transport();
    const concurrent = await f.send(second, []);
    assert.equal(concurrent.exit, 1);
    assert.equal(concurrent.result.stopped, 'child-post-in-progress');
    assert.deepEqual(states(concurrent.result), ['planned', 'planned']);
    assert.deepEqual(second.calls, []);
  } finally {
    clearTimeout(deadline);
    release();
    await pending;
  }
  assert.deepEqual(first.accepted.map(call => call.channelId), [ROOM.channelId, f.target.channelId, f.extra.channelId]);
  assert.deepEqual(states(f.cli('town-hall-status', f.base).result), ['posted', 'posted']);
});

test('a sender killed after the request leaves unknown custody across a restart', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const sender = spawn(process.execPath, [path.join(__dirname, 'helpers/town-hall-interrupted-send.cjs'),
    'town-hall-send', '--db', f.state.db.location(), ...f.base, ...f.plan, '--no-deadline'],
  { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(sender, 'exit');
  try {
    const spawnedPid = sender.pid;
    const owner = f.state.directPostOwnerIdentity(spawnedPid);
    assert.ok(spawnedPid && owner?.ownerStartTime);
    const [request] = await Promise.race([once(sender, 'message'), exited.then(() => assert.fail('sender exited before request'))]);
    assert.equal(request.channelId, f.target.channelId);
    assert.deepEqual(f.state.directPostOwnerIdentity(spawnedPid), owner);
    assert.equal(sender.kill('SIGKILL'), true);
    assert.deepEqual(await exited, [null, 'SIGKILL']);

    const next = transport();
    const repeated = await f.send(next, []);
    assert.equal(repeated.exit, 1);
    assert.deepEqual(states(repeated.result), ['outcome unknown', 'planned']);
    assert.deepEqual(next.calls, []);
    const status = f.cli('town-hall-status', f.base).result;
    assert.deepEqual(states(status), ['outcome unknown', 'planned']);
    assert.equal(status.room.anchorMessageId, '7999');
    const sent = status.recipients[0].recover.sent.map(value => value === '<message-id>' ? '8000' : value);
    assert.equal(sent.at(-1), request.nonce);
    assert.equal(f.cli('recover', sent).result.state, 'sent');
    assert.equal((await f.send(next, [])).exit, 0);
    assert.deepEqual(next.calls.map(call => call.channelId), [f.extra.channelId]);
  } finally { await exited; }
});
