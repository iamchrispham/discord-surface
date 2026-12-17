'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { createDirectPostCommands } = require('../src/cli/direct-post-commands');
const { parseArgs } = require('../src/cli');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { SurfaceState } = require('../src/state');
const { decodeTownHallChild } = require('../src/town-hall-child');
const { TownHallChildPosts } = require('../dist/state/town-hall-journal/child-posts');
const { listTownHallHolds } = require('../dist/state/town-hall-journal/held-children');
const { enrollChild } = require('./agent-message-fixtures');
const { ROOM, SOURCE, TARGET, TOKEN, bindReady, childEvent } = require('./helpers/town-hall-receiving');
const { acceptChild, fixture, pickUpChild, refused, submitChild, transport } = require('./helpers/town-hall-sending');
const { runPrintedCommand } = require('./helpers/printed-cli-command.cjs');

const SOURCE_REFUSED = 'agent thread is not actively enrolled under the source binding';
const OTHER_NATIVE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function callerFlags(f, overrides) {
  const flags = [...f.base];
  for (const [flag, value] of Object.entries(overrides)) flags[flags.indexOf(`--${flag}`) + 1] = String(value);
  return flags;
}

test('the original source still reads and withdraws exactly once after deletion, with no send', async t => {
  const f = fixture(t);
  const discord = transport(call => call.channelId === f.extra.channelId ? refused(403) : null);
  await f.send(discord);
  const live = f.cli('town-hall-status', f.base).result;
  assert.deepEqual(live.recipients.map(row => row.state), ['posted', 'not sent']);
  f.state.retireDeletedThread(f.source.channelId);
  enrollChild(f.state, SOURCE, '110', null);
  const check = f.cli('town-hall-status', f.base);
  assert.equal(check.exit, 0, check.result?.stopped);
  assert.deepEqual(check.result, { ...live, sourceThreadDeleted: true });

  fs.writeFileSync(f.state.requireConfig().secretFile, '');
  const resend = transport();
  const refusal = await f.run('town-hall-send', [], resend);
  assert.equal(refusal.exit, 1);
  assert.deepEqual(resend.calls, []);
  assert.equal(f.cli('town-hall-status', callerFlags(f, { 'agent-thread-id': '110' })).result.stopped,
    'town-hall broadcast not found for this source');

  const [, first] = discord.accepted;
  const packet = decodeTownHallChild(first.content, TOKEN, f.target);
  const intake = f.state.acceptDiscordMessage(childEvent(first.id, f.target, packet), { agentToken: TOKEN });
  assert.equal(intake.reason, 'town-hall-child-refused');
  assert.equal(f.cli('town-hall-status', f.base).result.recipients[0].cause, 'source-unbound');
  const withdrawalCommands = [[], ['--all']].map(flags => {
    const [entry] = f.cli('status', flags).result.townHallBroadcasts;
    assert.equal(entry.sourceThreadDeleted, true);
    return entry.withdrawCommand;
  });
  assert.equal(withdrawalCommands[0], withdrawalCommands[1]);
  const { exit, output: withdrawn, error } = runPrintedCommand(withdrawalCommands[0], f.store.dir + '/unused-default');
  assert.equal(exit, 0, withdrawn?.stopped ?? error);
  assert.equal(refusal.result.stopped,
    'The town hall source thread was deleted. Check the status report before withdrawing the broadcast.');
  assert.equal(withdrawn.sourceThreadDeleted, true);
  assert.equal(withdrawn.withdrawal.recorded, true);
  assert.deepEqual(withdrawn.withdrawal.recipients.map(row => row.disposition), ['stopped', 'stopped']);
  const receipts = f.state.listReceipts();
  const repeated = f.cli('town-hall-withdraw', f.base);
  assert.equal(repeated.exit, 0);
  assert.deepEqual(repeated.result, { ...withdrawn, withdrawal: { ...withdrawn.withdrawal, recorded: false } });
  assert.deepEqual(f.state.listReceipts(), receipts);
});

for (const [name, change, expected] of [
  ['the same native ID on another channel', f => {
    f.state.unbind(SOURCE.channelId);
    const binding = bindReady(f.store, { ...SOURCE, channelId: '300', conductorId: 'other', repoKey: 'repo:other' }, '160');
    assert.equal(binding.generation, f.source.generation);
    return { 'channel-id': binding.channelId };
  }, SOURCE_REFUSED],
  ['the same channel at a new generation', f => rebind(f, SOURCE.nativeId), SOURCE_REFUSED],
  ['another native ID on the same channel', f => rebind(f, OTHER_NATIVE), SOURCE_REFUSED],
  ['an inactive enrollment for a different reason', f => {
    f.state.db.prepare('UPDATE thread_enrollments SET detail=? WHERE thread_id=?').run('fixture: unavailable', f.source.channelId);
    return {};
  }, SOURCE_REFUSED],
  ['a deleted thread with no saved broadcast', f => {
    const next = enrollChild(f.state, SOURCE, '110', null);
    f.state.retireDeletedThread(next.channelId);
    return { 'agent-thread-id': next.channelId };
  }, SOURCE_REFUSED]
]) {
  test(`deleted-source commands refuse ${name}`, async t => {
    const f = fixture(t);
    assert.equal((await f.send(transport())).exit, 0);
    f.state.retireDeletedThread(f.source.channelId);
    const flags = callerFlags(f, change(f));
    const receipts = f.state.listReceipts();
    for (const command of ['town-hall-status', 'town-hall-withdraw']) {
      const { exit, result } = f.cli(command, flags);
      assert.equal(exit, 1);
      assert.equal(result.stopped, expected);
      assert.deepEqual(result.recipients, []);
    }
    const discord = transport();
    const { exit, result } = await f.run('town-hall-send', [], discord, flags);
    assert.equal(exit, 1);
    assert.equal(result.stopped, expected);
    assert.deepEqual(discord.calls, []);
    assert.deepEqual(f.state.listReceipts(), receipts);
    const threadId = flags[flags.indexOf('--agent-thread-id') + 1];
    const summary = f.cli('status').result.townHallBroadcasts?.find(entry => entry.source?.channelId === threadId);
    assert.equal(summary?.withdrawCommand, undefined);
  });
}

function rebind(f, nativeId) {
  const binding = f.state.getBinding(SOURCE.channelId);
  const next = f.state.rebind({ ...binding, nativeId }, { expectedBinding: binding, intakeCutoff: '200' });
  assert.ok(next.generation > f.source.generation);
  return { 'native-id': nativeId, generation: next.generation };
}

test('a deletion during a child post stops the next child before any request', async t => {
  const f = fixture(t);
  const discord = transport(call => {
    if (call.channelId === f.target.channelId) f.state.retireDeletedThread(f.source.channelId);
  });
  const { exit, result } = await f.send(discord);
  assert.equal(exit, 1);
  assert.match(result.stopped, /source thread was deleted/);
  assert.equal(result.sourceThreadDeleted, true);
  assert.deepEqual(result.recipients.map(row => row.state), ['posted', 'planned']);
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId, f.target.channelId]);
});

test('a deletion after a child reservation still stops the request', async t => {
  const f = fixture(t);
  const reserve = TownHallChildPosts.prototype.reserve;
  let reservations = 0;
  t.mock.method(TownHallChildPosts.prototype, 'reserve', function (packetId) {
    const claim = reserve.call(this, packetId);
    if (++reservations === 2) f.state.retireDeletedThread(f.source.channelId);
    return claim;
  });
  const discord = transport();
  const { exit, result } = await f.send(discord);
  assert.equal(reservations, 2);
  assert.equal(exit, 1);
  assert.match(result.stopped, /source thread was deleted/);
  assert.deepEqual(result.recipients.map(row => row.state), ['posted', 'not sent']);
  assert.deepEqual(discord.calls.map(call => call.channelId), [ROOM.channelId, f.target.channelId]);
});

test('a kept child is refused after deletion while an accepted child can still reach its session', async t => {
  const f = fixture(t);
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [first, second] = discord.accepted.slice(1);
  const kept = decodeTownHallChild(first.content, TOKEN, f.target);
  f.store.machineId = null;
  assert.equal(f.state.acceptDiscordMessage(childEvent(first.id, f.target, kept), { agentToken: TOKEN }).accepted, false);
  f.store.machineId = 'machine-a';
  const [hold] = listTownHallHolds(f.state);
  assert.ok(hold);
  acceptChild(f.state, second, f.extra);
  f.state.retireDeletedThread(f.source.channelId);

  const retried = f.state.acceptDiscordMessage(hold.record.event, { agentToken: TOKEN, townHallReplay: hold, machineId: 'machine-a' });
  assert.equal(retried.reason, 'town-hall-child-refused');
  assert.deepEqual(listTownHallHolds(f.state), []);
  assert.equal(f.state.claimDispatch(second.id).claimed, true);
  assert.deepEqual(f.cli('town-hall-status', f.base).result.recipients.map(row => [row.state, row.cause]), [
    ['ended', 'source-unbound'], ['possibly delivered', undefined]
  ]);
});

test('a result for an acknowledged child targets the deleted source and is recorded not sent', async t => {
  const f = fixture(t, { ...TARGET, conductorId: 'recipient', repoKey: 'repo:recipient' });
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [post] = discord.accepted.slice(1);
  const packet = acceptChild(f.state, post, f.target);
  pickUpChild(f.state, post.id, f.target);
  f.state.retireDeletedThread(f.source.channelId);
  const db = f.state.db.location();
  const { agentSend } = createDirectPostCommands({ required: (args, name) => args[name],
    openState: () => ({ state: new SurfaceState(db), paths: { stateDir: f.store.dir } }), print: () => {} });
  const parent = f.state.getMessageRoute(f.target.channelId).binding;
  const { args } = parseArgs(['agent-send', '--provider', parent.provider, '--channel-id', parent.channelId,
    '--native-id', parent.nativeId, '--generation', String(parent.generation), '--agent-thread-id', f.target.channelId,
    '--agent-reply-to', packet.id, '--text-file', f.textFile, '--dedupe-key', '744-result']);
  const requests = [];
  const exitCode = process.exitCode;
  try {
    await agentSend(args, { print: () => {}, fetchImpl: async (url, options) => {
      requests.push([options.method, new URL(url).pathname]);
      return refused(404);
    } });
  } finally { process.exitCode = exitCode; }
  assert.deepEqual(requests, [['GET', `/api/v10/channels/${f.source.channelId}`]]);
  const receipts = f.state.db.prepare("SELECT detail FROM receipts WHERE kind='direct-post-outcome'").all().map(row => JSON.parse(row.detail));
  const outcome = receipts.find(row => row.outcome === 'not_sent');
  assert.equal(outcome?.status, 404);
});

test('withdrawal while a recipient takes custody preserves acknowledgment and clears the stopped list', async t => {
  const f = fixture(t);
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, first, second] = discord.accepted;
  acceptChild(f.state, first, f.target);
  acceptChild(f.state, second, f.extra);
  f.state.retireDeletedThread(f.source.channelId);
  const owner = submitChild(f.state, first.id, f.target);
  const { withdrawal } = f.cli('town-hall-withdraw', f.base).result;
  assert.deepEqual(withdrawal.recipients.map(row => row.disposition), ['already in session', 'stopped']);
  recordNativeAcknowledgment(f.state, owner);
  assert.deepEqual(f.cli('town-hall-status', f.base).result.recipients.map(row => row.state), ['acknowledged', 'ended']);
  assert.equal(f.cli('status').result.townHallBroadcasts, undefined);
});

test('both status windows retain every unreadable child while its stopped broadcast leaves the list', async t => {
  const f = fixture(t);
  const discord = transport();
  assert.equal((await f.send(discord)).exit, 0);
  const [, first, second] = discord.accepted;
  acceptChild(f.state, first, f.target);
  acceptChild(f.state, second, f.extra);
  f.state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id IN (?, ?)").run(first.id, second.id);
  const readRows = () => f.state.db.prepare('SELECT discord_id, state, attachments FROM messages ORDER BY discord_id').all();
  const before = readRows();
  f.state.retireDeletedThread(f.source.channelId);
  assert.equal(f.cli('status').result.townHallBroadcasts[0].counts['possibly delivered'], 2);
  assert.equal(f.cli('town-hall-withdraw', f.base).exit, 0);
  const detailed = f.cli('town-hall-status', f.base).result;
  assert.equal(detailed.sourceThreadDeleted, true);
  assert.deepEqual(detailed.recipients.map(row => [row.messageId, row.state, row.cause]), [
    [first.id, 'possibly delivered', 'message row is unreadable'],
    [second.id, 'possibly delivered', 'message row is unreadable']
  ]);
  for (const flags of [[], ['--all']]) {
    const { result, exit } = f.cli('status', flags);
    assert.equal(exit, 0);
    assert.equal(result.townHallBroadcasts, undefined);
    assert.deepEqual(result.window.unreadable.map(row => row.messageId).sort(), [first.id, second.id]);
  }
  assert.deepEqual(readRows(), before);
});
