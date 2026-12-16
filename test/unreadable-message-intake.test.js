'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { main } = require('../src/cli');
const { DiscordGateway } = require('../src/discord');
const { createOwnerAdmission } = require('../src/discord/owner-admission');
const { fixture } = require('./issue-thread-fixture');
const { fixture: townHallFixture, transport } = require('./helpers/town-hall-sending');
const { GUILD, TARGET, TARGET_THREAD, TOKEN } = require('./helpers/town-hall-receiving');
const { MESSAGE_SET_ASIDE, listSetAsideMessages } = require('../src/state/unreadable-message');

const damage = (state, id) => state.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?').run('{', id);
const recordIds = state => listSetAsideMessages(state).map(row => row.messageId);

async function drain(gateway) {
  while (gateway.inFlight.size) await Promise.allSettled([...gateway.inFlight]);
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

function logGateway(gateway) {
  const lines = [];
  gateway.logger = line => lines.push(line);
  return lines;
}

async function status(t, dir, ...mode) {
  const argv = process.argv;
  let output = '';
  const writer = t.mock.method(process.stdout, 'write', data => { output += data; return true; });
  try {
    process.argv = [...argv.slice(0, 2), 'status', '--state-dir', dir, ...mode];
    await main();
  } finally {
    process.argv = argv;
    writer.mock.restore();
  }
  return JSON.parse(output);
}

test('history sets aside a reoffered town hall child and dispatches the later thread message', async t => {
  const f = townHallFixture(t, { ...TARGET, provider: 'codex' });
  const network = transport();
  assert.equal((await f.send({ fetchImpl: network.fetchImpl })).exit, 0);
  const post = network.accepted.find(call => call.channelId === TARGET_THREAD);
  assert.ok(post);
  const history = [];
  const parent = {
    id: TARGET.channelId, type: ChannelType.GuildText, guildId: GUILD,
    isThread: () => false, permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => [] }
  };
  const channel = {
    id: TARGET_THREAD, type: ChannelType.PublicThread, parentId: TARGET.channelId, guildId: GUILD,
    isThread: () => true, permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async options => typeof options === 'string' ? { react: async () => {} } :
      history.filter(message => !options.after || BigInt(message.id) > BigInt(options.after)) },
    send: async () => ({ id: '9999' })
  };
  const message = (id, content, author) => ({ id, content, author, channel, channelId: channel.id, guildId: GUILD });
  const bot = { id: '901', bot: true };
  const delivered = [];
  const gateway = new DiscordGateway({ state: f.state,
    client: { user: bot, on() {}, off() {},
      channels: { fetch: async id => [channel, parent].find(item => item.id === id) }, destroy: async () => {} },
    providers: { codex: { dispatch: async row => { delivered.push(row.id); return { status: 'submitted' }; },
      observe: async () => ({ text: 'fixture reply' }) } }
  });
  t.after(() => gateway.stop());
  gateway.discordToken = TOKEN;
  gateway.ready = true;
  const child = message(post.id, post.content, bot);
  const followUp = message('8001', 'Ordinary follow-up', { id: '900', bot: false });
  assert.equal((await gateway.consumer.intakeMessage(child)).accepted, true);
  damage(f.state, child.id);
  history.push(child, followUp);

  await gateway.catchUpLiveIntake(child);
  await drain(gateway);
  assert.deepEqual({
    thread: f.state.getThreadEnrollment(channel.id).state,
    cursor: f.state.getThreadEnrollment(channel.id).recoveredThroughId,
    laterStored: f.state.getMessage(followUp.id)?.id,
    setAside: recordIds(f.state)
  }, { thread: 'ready', cursor: followUp.id, laterStored: followUp.id, setAside: [child.id] });
  assert.deepEqual(delivered, [followUp.id]);
});

test('ordinary reoffers create one record and log until the stored row can be read again', async t => {
  const f = fixture(t);
  f.ready('2000');
  const logs = logGateway(f.gateway);
  const event = f.message('2001');
  assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
  damage(f.state, event.id);
  for (let offer = 0; offer < 2; offer++) {
    f.gateway.boundMessage(event);
    await drain(f.gateway);
  }
  assert.equal(f.gateway.recoveryHandoff.isPending('live intake 2000'), false);
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, 'ready');
  assert.deepEqual(recordIds(f.state), [event.id]);
  assert.equal(logs.filter(line => line.startsWith('Set aside unreadable message 2001 ')).length, 1);
  assert.equal(f.dispatched.length, 0);

  const expected = listSetAsideMessages(f.state);
  for (const mode of [[], ['--all']]) {
    const report = await status(t, f.dir, ...mode);
    assert.deepEqual(report.setAsideMessages, { count: 1, messages: expected });
    assert.equal(report.setAsideMessages.messages[0].channelId, f.child.id);
    assert.match(report.setAsideMessages.messages[0].reason, /message attachments are invalid/);
  }
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id=?").run(event.id);
  const dataVersion = f.state.db.prepare('PRAGMA data_version');
  const beforeStatus = dataVersion.get();
  const reports = [await status(t, f.dir), await status(t, f.dir, '--all')];
  assert.deepEqual(dataVersion.get(), beforeStatus);
  assert.deepEqual(listSetAsideMessages(f.state), expected);
  assert.deepEqual(reports.map(({ setAsideMessages, setAsideMessageBindings }) =>
    [setAsideMessages.count, setAsideMessages.messages, setAsideMessageBindings]),
  [[0, [], undefined], [0, [], undefined]]);
  f.gateway.boundMessage(event);
  await drain(f.gateway);
  await f.gateway.reconcilePending(undefined, { readyOnly: true });
  await drain(f.gateway);
  f.gateway.boundMessage(event);
  await drain(f.gateway);
  assert.deepEqual((await status(t, f.dir, '--all')).setAsideMessages, { count: 0, messages: [] });
  assert.deepEqual(f.dispatched.map(row => row.id), [event.id]);
});

test('a set-aside message with a damaged stored ID is never rebuilt from its Discord offer', async t => {
  const f = fixture(t);
  f.ready('2000');
  const event = f.message('2001');
  assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
  damage(f.state, event.id);
  assert.equal((await f.gateway.consumer.handleMessage(event)).reason, MESSAGE_SET_ASIDE);
  const before = listSetAsideMessages(f.state);
  const rowid = f.state.getMessageRowId(event.id);
  f.state.db.prepare('DELETE FROM receipts WHERE discord_id=?').run(event.id);
  f.state.db.prepare('UPDATE messages SET discord_id=NULL WHERE rowid=?').run(rowid);

  const reoffered = await f.gateway.consumer.handleMessage(event);
  f.gateway.boundMessage(f.message('2002'));
  await drain(f.gateway);
  assert.deepEqual({
    reason: reoffered.reason,
    restored: f.state.getMessage(event.id),
    dispatched: f.dispatched.map(row => row.id),
    records: listSetAsideMessages(f.state)
  }, { reason: MESSAGE_SET_ASIDE, restored: null, dispatched: ['2002'], records: before });
});

test('restart retains both damaged records and resumes taking in later messages in order', async t => {
  const f = fixture(t);
  f.ready('2000');
  const secret = f.state.requireConfig().secretFile;
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.client.rest = { get: async () => ({ threads: [] }) };
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const logs = logGateway(f.gateway);
  const damaged = ['2001', '2002'].map(id => f.message(id));
  for (const event of damaged) {
    assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
    damage(f.state, event.id);
  }
  const later = ['2003', '2004'].map(id => f.message(id));
  f.histories.set(f.child.id, [...damaged, ...later].reverse());
  await f.gateway.catchUpLiveIntake(damaged[0]);
  await drain(f.gateway);
  const before = listSetAsideMessages(f.state);
  assert.deepEqual(before.map(row => row.messageId), ['2001', '2002']);
  assert.deepEqual(f.dispatched.map(row => row.id), ['2003', '2004']);
  assert.equal(logs.filter(line => line.startsWith('Set aside unreadable message ')).length, 2);

  await f.gateway.stop();
  const restarted = f.replaceStoppedGateway();
  const restartedLogs = logGateway(restarted);
  await restarted.start(secret);
  const after = f.message('2005');
  restarted.boundMessage(damaged[0]);
  restarted.boundMessage(after);
  await drain(restarted);
  assert.equal(restarted.transportReady, true);
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, 'ready');
  assert.deepEqual(listSetAsideMessages(f.state), before);
  assert.equal(restartedLogs.filter(line => line.startsWith('Set aside unreadable message ')).length, 0);
  assert.deepEqual(f.dispatched.map(row => row.id), ['2003', '2004', '2005']);
});

test('readable duplicates and a thread unavailable for another reason keep their intake behavior', async t => {
  const f = fixture(t);
  f.ready('2000');
  const event = f.message('2001');
  f.gateway.boundMessage(event);
  await drain(f.gateway);
  f.gateway.boundMessage(event);
  await drain(f.gateway);
  assert.deepEqual(f.dispatched.map(row => row.id), [event.id]);
  assert.equal(f.gateway.recoveryHandoff.isPending('live intake 2000'), false);
  assert.deepEqual(recordIds(f.state), []);

  const binding = f.state.getBinding(f.parent.id);
  f.state.markThreadBoundary(f.child.id, 'unavailable', 'fixture permission loss', null, null, binding);
  const later = f.message('2002');
  f.gateway.boundMessage(later);
  await drain(f.gateway);
  assert.equal(f.state.getThreadEnrollment(f.child.id).detail, 'fixture permission loss');
  assert.equal(f.state.getMessage(later.id), null);
  assert.deepEqual(recordIds(f.state), []);
});

test('the dispatch claim declines the unreadable row and can claim its readable sibling', async t => {
  const f = fixture(t);
  f.ready('2000');
  for (const id of ['2001', '2002']) {
    assert.equal((await f.gateway.consumer.intakeMessage(f.message(id))).accepted, true);
  }
  damage(f.state, '2001');
  const declined = f.state.claimDispatch('2001');
  assert.equal(declined.claimed, false);
  assert.equal(declined.reason, MESSAGE_SET_ASIDE);
  assert.equal(f.state.claimDispatch('2002').claimed, true);
  assert.deepEqual(recordIds(f.state), ['2001']);
});

test('an owner queue skips a row that became unreadable while waiting for an earlier message', async t => {
  const f = fixture(t);
  f.ready('2000');
  for (const id of ['2001', '2002', '2003']) {
    assert.equal((await f.gateway.consumer.intakeMessage(f.message(id))).accepted, true);
  }
  const started = [];
  const retried = [];
  const admission = createOwnerAdmission({ state: f.state,
    compareDiscordIds: (left, right) => BigInt(left) < BigInt(right) ? -1 : Number(left !== right),
    onUnsettledHold: key => retried.push(key) });
  const release = Promise.withResolvers();
  let finishFirst;
  const first = admission.enqueueOwnerWork(f.state.getMessage('2001'), null, finish => {
    finishFirst = finish;
    return release.promise;
  });
  const second = admission.enqueueOwnerWork(f.state.getMessage('2002'), null, () => started.push('2002'));
  const third = admission.enqueueOwnerWork(f.state.getMessage('2003'), null, finish => {
    started.push('2003');
    finish();
  });
  damage(f.state, '2002');
  f.state.claimDispatch('2001');
  f.state.markDispatchFailed('2001', new Error('fixture terminal dispatch'));
  finishFirst();
  release.resolve();

  assert.deepEqual({ started, retried }, { started: ['2003'], retried: [] });
  assert.equal((await second).status, MESSAGE_SET_ASIDE);
  await Promise.all([first, third]);
  assert.deepEqual(recordIds(f.state), ['2002']);
});
