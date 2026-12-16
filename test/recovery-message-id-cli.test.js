'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { COMMAND_FLAGS, RECOVER_FLAGS } = require('../src/cli/flag-policy');
const { createOperatorTownHall } = require('../src/discord/operator-town-hall');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { READINESS } = require('../src/state');
const { runDirectPost } = require('../src/direct-post');
const { fixture: directFixture, response } = require('./direct-post-fixture');
const { ROOM, SOURCE } = require('./helpers/town-hall-receiving');
const { acceptChild, fixture: townHallFixture, transport } = require('./helpers/town-hall-sending');

const CLI = path.resolve(__dirname, '../src/cli.js');
const CHILD_DEADLINE = 'data:text/javascript,setTimeout(() => process.exit(124), 15000).unref()';
const FORM = /requires a Discord message id/;
const CONFLICT = /already belongs to another post/;
const FOREIGN = /Give the id of the post the bot sent/;
const BOT_KEY = 'gateway.bot-user-id';

function recover(state, flags) {
  const db = state.db.location();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', CHILD_DEADLINE, CLI, 'recover',
      '--state-dir', path.dirname(db), '--db', db, ...flags], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function snapshot(state) {
  const tables = state.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
  return tables.map(({ name }) => [name, state.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
    .map(row => JSON.stringify(row)).sort()]);
}

async function refused(state, flags, reason) {
  const before = snapshot(state);
  const result = await recover(state, flags);
  assert.equal(result.code, 1, JSON.stringify({ flags, ...result }));
  assert.match(result.stderr, reason);
  assert.equal(result.stdout, '');
  assert.deepEqual(snapshot(state), before);
}

async function settled(state, flags) {
  const result = await recover(state, flags);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function accept(state, id, guildId, channelId, authorId) {
  const accepted = state.acceptDiscordMessage({ id, guildId, channelId, authorId, isBot: false, content: 'original' });
  assert.equal(accepted.accepted, true, accepted.reason);
}

function reply(state, id, route, parts = ['reply']) {
  accept(state, id, route.guildId, route.channelId, route.operatorId);
  assert.equal(state.claimDispatch(id).claimed, true);
  state.markSubmitted(id);
  state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: route.nativeId, generation: 1, text: parts.join(''), parts });
  state.beginReply(id);
}

const directRoute = f => ({ guildId: 'guild', channelId: 'channel', nativeId: f.nativeId, operatorId: 'operator' });
const townHallRoute = { ...SOURCE, operatorId: '900' };

function ready(f) {
  f.state.setBindingReadiness('channel', READINESS.READY, 'fixture ready', f.state.getBinding('channel'));
  f.state.upsertIntakeWatermark({ id: '150', guildId: 'guild', channelId: 'channel' }, true, '150');
}

async function unknownDirectPost(f, requestId) {
  writeFileSync(f.textFile, 'direct recovery');
  const result = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: f.textFile, requestId, fetchImpl: async () => response('lost', 500) });
  assert.equal(result.status, 'unknown');
  const attempt = f.state.directPostRows(requestId).find(row => row.kind === 'direct-post-attempt').detail;
  const flags = ['--direct-post-request-id', requestId, '--direct-post-attempt-id', attempt.attemptId,
    '--resolution', 'sent', '--evidence-scope', 'observed in fixture'];
  return { attempt, flags, withId: id => [...flags, '--direct-post-message-id', id] };
}

function existingPosts(state, route) {
  reply(state, '6000', route);
  state.markReplySent('6000', '8001');
  state.db.prepare('UPDATE messages SET reply_message_id=? WHERE discord_id=?').run('8002', '6000');
  state.receipt(null, 'direct-post-outcome', { journal: 'direct-post-v1', outcome: 'sent',
    requestId: 'other', attemptId: 'other', partIndex: 1, messageId: '8003' });
  state.receipt(null, 'town-hall-publication-part/v1:other-broadcast:room-part', { messageId: '8004' });
  state.receipt(null, 'town-hall-child-post/v1:other-broadcast:child', { messageId: '8005' });
  state.receipt(null, 'decision-presentation-outcome', { messageId: '8006' });
}

async function checkRefusals(state, withId) {
  for (const id of ['not-an-id', '0008001', '0', '123456789012345678901', '18446744073709551616',
    '800 1', '8001\n', 'https://discord.com/channels/100/101/8001']) {
    await refused(state, withId(id), FORM);
  }
  for (const id of ['8001', '8002', '8003', '8004', '8005', '8006']) await refused(state, withId(id), CONFLICT);
}

const replyFlags = (original, part) => id => ['--message-id', original, '--resolution', 'reply_sent',
  '--part-index', String(part), '--reply-message-id', id];

async function unknownTownHallPost(f, mode, { second = false } = {}) {
  const lostChannel = mode === 'room' ? ROOM.channelId : f.target.channelId;
  const discord = transport(call => {
    if (call.channelId === lostChannel) throw new Error('lost response');
  }, second ? 7500 : 7000);
  const { result } = second
    ? await f.run('town-hall-send', [...f.plan, '--no-deadline'], discord,
      [...f.base.slice(0, -1), 'second-broadcast'])
    : await f.send(discord);
  const post = mode === 'room' ? result.room.parts[0] : result.recipients[0];
  return {
    withId: id => post.recover.sent.map(value => value === '<message-id>' ? id : value),
    lostPost: discord.calls.find(call => call.channelId === lostChannel)
  };
}

async function recoveryWithInboundChild(t, mode) {
  const f = townHallFixture(t);
  const child = await unknownTownHallPost(f, 'child');
  acceptChild(f.state, child.lostPost, f.target);
  const childId = child.lostPost.id;
  assert.equal(f.state.getMessage(childId).authorId, '901');
  accept(f.state, '6101', SOURCE.guildId, SOURCE.channelId, townHallRoute.operatorId);
  accept(f.state, '6102', SOURCE.guildId, SOURCE.channelId, townHallRoute.operatorId);
  f.state.db.prepare('UPDATE messages SET author_id=? WHERE discord_id=?').run('902', '6102');

  let withId;
  let resultKey = 'messageId';
  switch (mode) {
    case 'reply':
      reply(f.state, '6103', townHallRoute);
      f.state.markReplyFailure('6103', 'lost reply', true, 0);
      withId = replyFlags('6103', 0);
      resultKey = 'replyMessageId';
      break;
    case 'direct post':
      ({ withId } = await unknownDirectPost({ ...f, nativeId: SOURCE.nativeId }, 'foreign-id-case'));
      break;
    case 'room':
      ({ withId } = await unknownTownHallPost(f, 'room', { second: true }));
      break;
    case 'child':
      ({ withId } = child);
      break;
    default:
      throw new Error(`unexpected recovery mode: ${mode}`);
  }
  return { state: f.state, withId, resultKey, childId };
}

async function observeLateTownHallPosts(state, kind) {
  state.setConfig({ townHallChannelId: ROOM.channelId });
  const copyChannel = '206';
  const binding = state.bind({ ...SOURCE, channelId: copyChannel, nativeId: '66666666-6666-4666-8666-666666666666',
    workspace: state.getBinding(SOURCE.channelId).workspace, conductorId: 'town-hall-test', repoKey: 'repo:town-hall-test' },
  { intakeCutoff: '0' });
  state.setBindingReadiness(copyChannel, READINESS.READY, 'fixture ready', binding);
  const bot = { id: '901', bot: true };
  const original = { ...ROOM, id: (BigInt(discordIdAt(Date.now())) + 1n).toString(), author: { id: '900' }, content: 'Town Hall note' };
  const posts = [];
  const gateway = {
    state, connectionEpoch: 0, readyConnection: 0, inFlight: new Set(),
    client: { user: bot, channels: { fetch: async id => ({ ...ROOM, id }) } },
    canSendDeliveryNotice: () => true, recoveryTimeoutMs: 1000, historyMaxPages: 1, historyPageLimit: 1,
    isCurrentBinding: copy => state.getBinding(copy.channelId)?.generation === copy.generation,
    historyMessages: messages => messages,
    fetchHistory: async () => []
  };
  const townHall = createOperatorTownHall(gateway, {
    readyBinding: READINESS.READY, eventToInput: () => ({ attachments: [] }),
    waitForRecoveryOperation: operation => operation(),
    async sendDiscordMessage({ channelId, nonce }) {
      posts.push({ channelId, nonce, id: (BigInt(original.id) + BigInt(posts.length + 1)).toString(),
        guildId: ROOM.guildId, author: bot });
      throw new Error('POST response lost');
    }
  });
  assert.equal(townHall.accept(original), true);
  await Promise.all(gateway.inFlight);
  const record = () => JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?')
    .get(`operator-town-hall:original:${original.id}`).value);
  const before = record();
  assert.equal(before.reply.stage, 'outcome unknown');
  assert.equal(before.recipients.find(copy => copy.channelId === copyChannel).stage, 'outcome unknown');
  state.rebind({ ...binding, nativeId: '99999999-9999-4999-8999-999999999999' });
  const post = posts.find(post => post.channelId === (kind === 'answer' ? ROOM.channelId : copyChannel));
  assert.equal(townHall.observeEcho(post), true);
  assert.equal(state.getMessage(post.id), null);
  assert.deepEqual(record(), before);
  return post.id;
}

for (const mode of ['reply', 'direct post', 'room', 'child']) {
  test(`${mode} recovery refuses foreign authors and accepts the bot's inbound child`, async t => {
    const { state, withId, resultKey, childId } = await recoveryWithInboundChild(t, mode);
    state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(BOT_KEY, '901');
    await refused(state, withId('6101'), FOREIGN);
    await refused(state, withId('6102'), FOREIGN);
    assert.equal((await settled(state, withId(childId)))[resultKey], childId);
  });

  test(`${mode} recovery keeps accepting an inbound ID when the store has no bot identity`, async t => {
    const { state, withId, resultKey } = await recoveryWithInboundChild(t, mode);
    assert.equal((await settled(state, withId('6101')))[resultKey], '6101');
  });

  test(`${mode} recovery keeps accepting an ID absent from intake with a saved bot identity`, async t => {
    const { state, withId, resultKey } = await recoveryWithInboundChild(t, mode);
    state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(BOT_KEY, '901');
    assert.equal(state.getMessage('6200'), null);
    assert.equal((await settled(state, withId('6200')))[resultKey], '6200');
  });

  for (const [kind, index] of [['answer', null], ['copy', 0]]) {
    test(`${mode} recovery refuses the operator Town Hall ${kind} ID`, async t => {
      const { state, withId } = await recoveryWithInboundChild(t, mode);
      state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('operator-town-hall:post:6200', JSON.stringify({
        key: 'operator-town-hall:original:6210', index, guildId: SOURCE.guildId,
        channelId: index === null ? ROOM.channelId : SOURCE.channelId, botId: '901'
      }));
      await refused(state, withId('6200'), FOREIGN);
      if (mode === 'reply') assert.equal(state.getMessage('6103').state, 'reply_unknown');
    });
  }

  for (const kind of ['answer', 'old-generation copy']) {
    test(`${mode} recovery refuses an observed late Town Hall ${kind} ID`, async t => {
      const { state, withId } = await recoveryWithInboundChild(t, mode);
      const postId = await observeLateTownHallPosts(state, kind);
      await refused(state, withId(postId), FOREIGN);
      if (mode === 'reply') assert.equal(state.getMessage('6103').state, 'reply_unknown');
    });
  }

  test(`${mode} recovery refuses a saved operator Town Hall original`, async t => {
    const { state, withId } = await recoveryWithInboundChild(t, mode);
    state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('operator-town-hall:original:6200', JSON.stringify({
      id: '6200', authorId: townHallRoute.operatorId, guildId: SOURCE.guildId, channelId: ROOM.channelId
    }));
    assert.equal(state.getMessage('6200'), null);
    await refused(state, withId('6200'), FOREIGN);
    if (mode === 'reply') assert.equal(state.getMessage('6103').state, 'reply_unknown');
  });
}

test('an unreadable bot identity behaves like an absent row', async t => {
  const { state, withId, resultKey } = await recoveryWithInboundChild(t, 'reply');
  state.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(BOT_KEY, '901\n');
  assert.equal((await settled(state, withId('6101')))[resultKey], '6101');
});

test('recover checks each reply part before replacing unknown custody', { timeout: 45_000 }, async t => {
  const f = directFixture(t);
  ready(f);
  const route = directRoute(f);
  existingPosts(f.state, route);
  reply(f.state, '6001', route, ['first', 'second']);
  f.state.markReplyFailure('6001', 'lost first', true, 0);
  f.state.markReplyFailure('6001', 'lost second', true, 1);
  const first = replyFlags('6001', 0);
  const second = replyFlags('6001', 1);
  await checkRefusals(f.state, first);
  f.state.db.prepare('UPDATE reply_parts SET message_id=? WHERE discord_id=? AND part_index=0').run('9001', '6001');
  assert.equal((await settled(f.state, first('9001'))).state, 'reply_unknown');
  await refused(f.state, second('9001'), CONFLICT);
  const message = await settled(f.state, second('18446744073709551615'));
  assert.equal(message.state, 'replied');
  assert.equal(message.replyMessageId, '18446744073709551615');
});

test('recover keeps direct-post nonce evidence and compares earlier IDs as text', { timeout: 45_000 }, async t => {
  const f = directFixture(t);
  ready(f);
  const route = directRoute(f);
  existingPosts(f.state, route);
  const current = await unknownDirectPost(f, 'current');
  await checkRefusals(f.state, current.withId);
  f.state.receipt(null, 'direct-post-outcome', { journal: 'direct-post-v1', outcome: 'sent',
    requestId: 'old', attemptId: 'old', messageId: '0009001' });
  const previous = f.state.directPostRows('current').find(row => row.kind === 'direct-post-outcome');
  f.state.db.prepare('UPDATE receipts SET detail=? WHERE id=?').run(JSON.stringify({ ...previous.detail, messageId: '9001' }), previous.id);
  assert.equal((await settled(f.state, current.withId('9001'))).messageId, '9001');
  const nonceOnly = await unknownDirectPost(f, 'nonce-only');
  await refused(f.state, nonceOnly.withId('9001'), CONFLICT);
  const result = await settled(f.state, [...nonceOnly.flags, '--direct-post-nonce', nonceOnly.attempt.nonce]);
  assert.equal(result.outcome, 'sent');
  assert.equal(result.messageId, undefined);
});

test('two recover processes cannot claim the same ID for different posts', { timeout: 20_000 }, async t => {
  const f = directFixture(t);
  const left = await unknownDirectPost(f, 'left');
  const right = await unknownDirectPost(f, 'right');
  const results = await Promise.all([recover(f.state, left.withId('9002')), recover(f.state, right.withId('9002'))]);
  const [winner, loser] = results.map((result, i) => ({ ...result, requestId: ['left', 'right'][i] })).sort((a, b) => a.code - b.code);
  assert.equal(winner.code, 0, JSON.stringify(results));
  assert.equal(JSON.parse(winner.stdout).messageId, '9002');
  assert.equal(loser.code, 1, JSON.stringify(results));
  assert.match(loser.stderr, CONFLICT);
  assert.equal(f.state.directPostRows(loser.requestId).at(-1).detail.outcome, 'unknown');
});

for (const mode of ['room', 'child']) {
  test(`recover checks town hall ${mode} IDs against posts across the store`, { timeout: 45_000 }, async t => {
    const f = townHallFixture(t);
    existingPosts(f.state, townHallRoute);
    const lostChannel = mode === 'room' ? ROOM.channelId : f.target.channelId;
    const discord = transport(call => {
      if (call.channelId === lostChannel) throw new Error('lost response');
    });
    const { result } = await f.send(discord);
    const post = mode === 'room' ? result.room.parts[0] : result.recipients[0];
    const sent = id => post.recover.sent.map(value => value === '<message-id>' ? id : value);
    await checkRefusals(f.state, sent);
    const lostPost = discord.calls.find(call => call.channelId === lostChannel);
    if (mode === 'child') {
      acceptChild(f.state, lostPost, f.target);
      assert.equal(f.state.getMessage(lostPost.id).authorId, '901');
    }
    assert.equal((await settled(f.state, sent(lostPost.id))).messageId, lostPost.id);
    await refused(f.state, sent(lostPost.id), /not admissible/);
  });
}

test('every CLI message ID flag has an explicit recovery or lookup classification', () => {
  const saving = new Set(['recover:reply --reply-message-id', 'recover:directPost --direct-post-message-id',
    'recover:townHallRoom --town-hall-message-id', 'recover:townHallChild --town-hall-message-id']);
  const lookup = [
    'agent-complete --message-id', 'agent-withdraw --message-id', 'board-refresh --message-id',
    'claude-reply --message-id', 'courier-input --message-id', 'native-ack --message-id',
    'native-reply --message-id', 'native-reply-file-cleanup --message-id', 'status --message-id',
    'watcher-consume --message-id', 'recover:accepted --message-id', 'recover:board --board-message-id',
    'recover:courier --courier-message-id', 'recover:message --message-id',
    'recover:refusedDispatch --message-id', 'recover:reply --message-id'
  ];
  const reference = ['post', 'ordinary-post', 'ordinary-claude-post', 'claude-post', 'agent-send']
    .map(command => `${command} --in-reply-to`);
  const modes = Object.entries(RECOVER_FLAGS).map(([mode, flags]) => [`recover:${mode}`, flags]);
  const actual = [...Object.entries(COMMAND_FLAGS), ...modes].flatMap(([command, flags]) => flags
    .filter(flag => /(?:^|-)message-(?:id|ids)$/.test(flag) || flag === 'in-reply-to')
    .map(flag => `${command} --${flag}`));
  assert.deepEqual(actual.sort(), [...saving, ...lookup, ...reference].sort());
});
