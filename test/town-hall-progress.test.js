'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { KINDS, encodeAgentMessage } = require('../src/agent-message');
const { BindingError, MESSAGE_STATES, StateCorruptError, discordNonce } = require('../src/state');
const { AGENT_PRESENTATIONS } = require('../src/agent-presentation');
const { runDirectPost } = require('../src/direct-post');
const { decodeTownHallChild } = require('../src/town-hall-child');
const { currentPeerDestination } = require('../dist/peer/resolution');
const { listUnfinishedTownHalls, readTownHallProgress } = require('../dist/state/town-hall-journal/progress');
const { TARGET, TOKEN, bindSource, bindTarget, broadcastInput, childEvent, openStore, publishRoom } = require('./helpers/town-hall-receiving');
const { acceptChild, fixture, pickUpChild, refused, submitChild, transport } = require('./helpers/town-hall-sending');

const RESULT_TEXT = 'Result text belongs in the sender session.';
const REPLYING_TARGET = { ...TARGET, conductorId: 'target', repoKey: 'repo:target' };

async function postChildren(f, flags) {
  const discord = transport();
  const sent = await f.send(discord, flags);
  assert.equal(sent.exit, 0, sent.result.stopped);
  assert.ok(sent.result.recipients.every(row => row.state === 'posted'));
  return discord.accepted.slice(1);
}

function view(f) {
  const { exit, result } = f.cli('town-hall-status', f.base);
  assert.equal(exit, 0);
  return result.recipients;
}

function status(f, flags = []) {
  const { exit, result } = f.cli('status', flags);
  assert.equal(exit, 0);
  return result.townHallBroadcasts ?? [];
}

function acceptResult(state, target, messageId, content) {
  return state.acceptDiscordMessage({ id: messageId, guildId: target.guildId, channelId: target.channelId,
    authorId: '901', isBot: true, content, attachments: [] }, { agentToken: TOKEN });
}

function resultWire(messageId, source, target, replyTo) {
  return encodeAgentMessage({ id: `217-result-${messageId}`, kind: KINDS.RESULT, source, target,
    replyTo, routingVersion: 2, text: RESULT_TEXT }, TOKEN);
}

function result(f, messageId, recipient, packetId) {
  const intake = acceptResult(f.state, f.source, messageId, resultWire(messageId, recipient, f.source, packetId));
  assert.equal(intake.accepted, true, intake.reason);
}

async function sendResult(store, recipient, packetId, resultId) {
  const state = store.state;
  const parent = state.getMessageRoute(recipient.channelId).binding.channelId;
  const textFile = path.join(store.dir, '217-result.txt');
  fs.writeFileSync(textFile, RESULT_TEXT);
  const destinations = [];
  let content;
  const publication = await runDirectPost({
    state, token: TOKEN, provider: recipient.provider, channelId: parent,
    nativeId: recipient.nativeId, generation: recipient.generation, agentThreadId: recipient.channelId,
    textFile, dedupeKey: `217-result-${resultId}`, agentKind: KINDS.RESULT, agentReplyTo: packetId,
    agentPresentation: AGENT_PRESENTATIONS.LEGACY,
    agentDestinationCurrent: candidate => currentPeerDestination(state, candidate),
    fetchImpl: async (url, request) => {
      const channelId = /\/channels\/(\d+)/.exec(url)?.[1];
      if (request.method === 'GET') {
        return { ok: true, json: async () => ({ id: channelId, guild_id: recipient.guildId }) };
      }
      assert.equal(request.method, 'POST');
      destinations.push(channelId);
      content = JSON.parse(request.body).content;
      return { ok: true, json: async () => ({ id: resultId }) };
    }
  });
  assert.equal(publication.status, 'sent');
  assert.equal(destinations.length, 1);
  return { channelId: destinations[0], content };
}

test('only the right recipient completes, with the first accepted result ID and no result text', async t => {
  const f = fixture(t, { ...TARGET, nativeId: 'abcdefab-abcd-4abc-8abc-ababcdefabcd' });
  const [first, second] = await postChildren(f);
  const firstPacket = acceptChild(f.state, first, f.target);
  const secondPacket = acceptChild(f.state, second, f.extra);
  pickUpChild(f.state, first.id, f.target);
  submitChild(f.state, second.id, f.extra);
  const other = f.state.createTownHallBroadcast(broadcastInput(f.source, f.target, { broadcastId: 'other' })).broadcast;
  result(f, '9100', f.target, other.recipients[0].packetId);
  result(f, '9101', f.extra, firstPacket.id);
  assert.deepEqual(view(f).map(row => row.state), ['acknowledged', 'submitted']);
  assert.deepEqual(view({ ...f, base: [...f.base.slice(0, -1), 'other'] }).map(row => row.state), ['completed']);

  result(f, '9102', { ...f.target, nativeId: f.target.nativeId.toUpperCase() }, firstPacket.id);
  assert.equal(view(f)[0].messageId, '9102');
  result(f, '9103', f.target, firstPacket.id);
  const rows = view(f);
  assert.deepEqual(rows.map(row => [row.state, row.messageId]), [['completed', '9102'], ['submitted', second.id]]);
  assert.equal(JSON.stringify(rows).includes(RESULT_TEXT), false);
  assert.equal(status(f).find(row => row.broadcastId === '217').counts.completed, 1);

  result(f, '9104', f.extra, secondPacket.id);
  assert.equal(f.state.hasNativeAcknowledgment(f.state.getMessage(second.id)), false);
  assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['completed', '9102'], ['completed', '9104']]);
  assert.deepEqual(status(f, ['--all']), []);
});

test('a result for another session does not complete the acknowledged recipient', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const [post] = await postChildren(f);
  const packet = acceptChild(f.state, post, f.target);
  pickUpChild(f.state, post.id, f.target);

  const wrongTarget = resultWire('9100', f.target, f.extra, packet.id);
  const intake = acceptResult(f.state, f.extra, '9100', wrongTarget);
  assert.equal(intake.accepted, true, intake.reason);
  assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['acknowledged', post.id]]);

  result(f, '9101', f.target, packet.id);
  assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['completed', '9101']]);
});

test('two stores show posted to completed from the accepted result, even when its message row is unreadable', async t => {
  const sender = fixture(t);
  fs.writeFileSync(sender.recipientsFile, JSON.stringify([sender.target]));
  const [post] = await postChildren(sender);
  const receiver = openStore(t, '217-result-receiver', 'machine-b');
  const receiverSource = bindSource(receiver);
  const recipient = bindTarget(receiver, REPLYING_TARGET);
  const { broadcast } = receiver.state.createTownHallBroadcast(broadcastInput(receiverSource, recipient, { broadcastId: '217' }));
  publishRoom(receiver.state, broadcast.journalKey, '7000');
  const packet = acceptChild(receiver.state, post, recipient);
  const owner = pickUpChild(receiver.state, post.id, recipient);
  assert.equal(sender.state.getMessage(post.id), null);
  assert.deepEqual(view(sender).map(row => [row.state, row.messageId]), [['posted', post.id]]);

  const sent = await sendResult(receiver, recipient, packet.id, '9100');
  assert.equal(sent.channelId, sender.source.channelId);
  assert.equal(receiver.state.completeAgentHandledWithoutPost(owner).completed, true);
  assert.equal(acceptResult(sender.state, sender.source, '9100', sent.content).accepted, true);
  sender.state.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?').run('{', '9100');
  assert.throws(() => sender.state.getMessage('9100'), /message attachments are invalid/);
  assert.deepEqual(view(sender).map(row => [row.state, row.messageId]), [['completed', '9100']]);
  assert.deepEqual(status(sender), []);
});

test('local native completion with no accepted result shows a null message ID until the result arrives', async t => {
  const f = fixture(t, REPLYING_TARGET);
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const [post] = await postChildren(f);
  const packet = acceptChild(f.state, post, f.target);
  const owner = pickUpChild(f.state, post.id, f.target);
  const sent = await sendResult(f.store, f.target, packet.id, '9100');
  assert.equal(f.state.completeAgentHandledWithoutPost(owner).completed, true);
  assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['completed', null]]);
  assert.deepEqual(status(f), []);
  assert.equal(acceptResult(f.state, f.source, '9100', sent.content).accepted, true);
  assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['completed', '9100']]);
});

test('retiring an acknowledged child through agent withdrawal ends it and keeps its late result out', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const [post] = await postChildren(f);
  const packet = acceptChild(f.state, post, f.target);
  pickUpChild(f.state, post.id, f.target);
  const hallWithdrawal = f.cli('town-hall-withdraw', f.base);
  assert.equal(hallWithdrawal.exit, 0);
  assert.equal(hallWithdrawal.result.recipients[0].state, 'acknowledged');
  assert.equal(status(f)[0]?.counts.acknowledged, 1);

  assert.equal(f.state.withdrawAgentRequest({ messageId: post.id, packetId: packet.id, provider: f.source.provider,
    nativeId: f.source.nativeId, generation: f.source.generation }).withdrawn, true);
  const intake = acceptResult(f.state, f.source, '9100', resultWire('9100', f.target, f.source, packet.id));
  assert.equal(intake.reason, 'agent-request-withdrawn');
  const [row] = view(f);
  assert.deepEqual([row.state, row.reason, row.messageId], ['ended', 'agent request withdrawn', post.id]);
  assert.deepEqual(status(f), []);
});

test('a result, a final intake refusal and request withdrawal finish a broadcast together', async t => {
  const f = fixture(t);
  const third = bindTarget(f.store, { ...TARGET, channelId: '106',
    nativeId: '99999999-9999-4999-8999-999999999999' }, '107');
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target, f.extra, third]));
  const [completed, refusedPost, retired] = await postChildren(f);
  assert.deepEqual(status(f).map(row => row.broadcastId), ['217']);

  const completion = acceptChild(f.state, completed, f.target);
  pickUpChild(f.state, completed.id, f.target);
  result(f, '9100', f.target, completion.id);

  const refusedPacket = decodeTownHallChild(refusedPost.content, TOKEN, f.extra);
  const { binding } = f.state.getMessageRoute(f.extra.channelId);
  f.state.rebind({ ...binding, nativeId: '44444444-4444-4444-8444-444444444444' },
    { intakeCutoff: '170' });
  const intake = f.state.acceptDiscordMessage(childEvent(refusedPost.id, f.extra, refusedPacket), { agentToken: TOKEN });
  assert.equal(intake.reason, 'bot-source');

  const request = acceptChild(f.state, retired, third);
  pickUpChild(f.state, retired.id, third);
  assert.equal(f.state.withdrawAgentRequest({ messageId: retired.id, packetId: request.id, provider: f.source.provider,
    nativeId: f.source.nativeId, generation: f.source.generation }).withdrawn, true);

  assert.deepEqual(view(f).map(({ state, reason, cause, messageId }) => [state, reason, cause, messageId]), [
    ['completed', undefined, undefined, '9100'],
    ['ended', 'refused', 'bot-source', refusedPost.id],
    ['ended', 'agent request withdrawn', undefined, retired.id]
  ]);
  assert.deepEqual(status(f), []);
});

for (const stop of ['withdrawal', 'deadline']) {
  test(`a result after ${stop} completes and clears an in-session obligation`, async t => {
    const f = fixture(t);
    const expiredInRealTime = Date.now() - 60_000;
    const flags = stop === 'deadline' ? [...f.plan, '--deadline', new Date(expiredInRealTime).toISOString()] : undefined;
    const clock = stop === 'deadline' ? t.mock.method(Date, 'now', () => expiredInRealTime - 1) : null;
    try {
      const [first, second] = await postChildren(f, flags);
      const firstPacket = acceptChild(f.state, first, f.target);
      const secondPacket = acceptChild(f.state, second, f.extra);
      pickUpChild(f.state, first.id, f.target);
      submitChild(f.state, second.id, f.extra);
      if (stop === 'withdrawal') {
        for (const flags of [[], ['--all']]) assert.equal(status(f, flags)[0]?.counts.submitted, 1);
      }
      clock?.mock.restore();
      if (stop === 'withdrawal') assert.equal(f.cli('town-hall-withdraw', f.base).exit, 0);
      assert.deepEqual(view(f).map(row => row.state), ['acknowledged', 'submitted']);
      for (const flags of [[], ['--all']]) assert.equal(status(f, flags)[0]?.counts.acknowledged, 1);
      result(f, '9100', f.target, firstPacket.id);
      assert.deepEqual(view(f).map(row => row.state), ['completed', 'submitted']);
      for (const flags of [[], ['--all']]) assert.deepEqual(status(f, flags).map(row => row.broadcastId), []);
      result(f, '9101', f.extra, secondPacket.id);
      assert.deepEqual(view(f).map(row => [row.state, row.messageId]), [['completed', '9100'], ['completed', '9101']]);
      assert.deepEqual(status(f), []);
    } finally { clock?.mock.restore(); }
  });
}

test('unfinished status follows each recipient state before and after a broadcast stops', async t => {
  // Null cells project to ended after a stop.
  const visibility = [
    // Recipient state       Active / withdrawn / expired for live and deleted sources
    ['planned',              [true, null, null],    [true, null, null]],
    ['posted',               [true, null, null],    [true, null, null]],
    ['not sent',             [true, null, null],    [true, null, null]],
    ['outcome unknown',      [true, true, true],    [true, true, true]],
    ['held',                 [true, null, null],    [true, null, null]],
    ['accepted',             [true, null, null],    [true, null, null]],
    ['possibly delivered',   [true, true, true],    [true, true, true]],
    ['unreadable',           [true, false, false],  [true, false, false]],
    ['submitted',            [true, false, false],  [true, false, false]],
    ['acknowledged',         [true, true, true],    [true, false, false]],
    ['completed',            [false, false, false], [false, false, false]],
    ['ended',                [false, false, false], [false, false, false]]
  ];
  const deps = { BindingError, StateCorruptError, discordNonce };
  for (const [recipientState, live, deleted] of visibility) {
    for (const [sourceDeleted, [active, withdrawn, expired]] of [[false, live], [true, deleted]]) {
      await t.test(`${recipientState}, ${sourceDeleted ? 'deleted' : 'live'} source`, async t => {
        const f = fixture(t);
        const now = Date.now();
        const deadline = now + 60_000;
        const discord = transport(call => {
          if (recipientState === 'planned') return refused(401);
          if (call.channelId !== f.target.channelId) return null;
          if (recipientState === 'not sent') return refused(403);
          if (recipientState === 'outcome unknown') throw new Error('response lost');
          return null;
        });
        await f.send(discord, [...f.plan, '--deadline', new Date(deadline).toISOString()]);
        const [broadcast] = f.state.listTownHallBroadcasts();
        const [focus, other] = broadcast.recipients;
        result(f, '9100', f.extra, other.packetId);

        const post = discord.accepted.find(call => call.channelId === f.target.channelId);
        if (recipientState === 'held') {
          const packet = decodeTownHallChild(post.content, TOKEN, f.target);
          const event = childEvent(post.id, f.target, packet);
          assert.equal(f.state.acceptDiscordMessage(event, { agentToken: TOKEN, machineId: null }).accepted, false);
        } else if (['accepted', 'possibly delivered', 'unreadable', 'submitted', 'acknowledged', 'completed', 'ended'].includes(recipientState)) {
          acceptChild(f.state, post, f.target);
          if (recipientState === 'possibly delivered') assert.equal(f.state.claimDispatch(post.id).claimed, true);
          if (recipientState === 'unreadable') f.state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(post.id);
          if (recipientState === 'submitted') submitChild(f.state, post.id, f.target);
          if (['acknowledged', 'ended'].includes(recipientState)) pickUpChild(f.state, post.id, f.target);
          if (recipientState === 'completed') result(f, '9101', f.target, focus.packetId);
          if (recipientState === 'ended') {
            assert.equal(f.state.withdrawAgentRequest({ messageId: post.id, packetId: focus.packetId,
              provider: f.source.provider, nativeId: f.source.nativeId, generation: f.source.generation }).withdrawn, true);
          }
        }

        if (sourceDeleted) f.state.retireDeletedThread(f.source.channelId);
        function check(listed, at, phase) {
          const progress = readTownHallProgress(deps, f.state, MESSAGE_STATES, broadcast, at);
          const projected = recipientState === 'unreadable' ? 'possibly delivered' : recipientState;
          assert.deepEqual(progress.recipients.map(row => row.state), [listed === null ? 'ended' : projected, 'completed'], phase);
          if (recipientState === 'unreadable') assert.equal(progress.recipients[0].cause, 'message row is unreadable');
          const summaries = listUnfinishedTownHalls(deps, f.state, MESSAGE_STATES, at);
          assert.deepEqual(summaries.map(row => row.broadcastId), listed ? ['217'] : [], phase);
          if (listed) assert.equal(summaries[0].sourceThreadDeleted, sourceDeleted ? true : undefined, phase);
        }
        check(active, now, 'active');
        check(expired, deadline, 'expired');
        assert.equal(f.cli('town-hall-withdraw', f.base).exit, 0);
        check(withdrawn, now, 'withdrawn');
      });
    }
  }
});

test('a result received while rerun posts another child appears in send progress without changing its exit', async t => {
  const f = fixture(t);
  const initial = transport(call => call.channelId === f.extra.channelId ? refused(403) : null);
  assert.equal((await f.send(initial)).exit, 1);
  const first = initial.accepted[1];
  const packet = acceptChild(f.state, first, f.target);
  submitChild(f.state, first.id, f.target);
  const retry = transport(() => result(f, '9100', f.target, packet.id), 7100);
  const rerun = await f.send(retry, []);
  assert.equal(rerun.exit, 0);
  assert.deepEqual(retry.calls.map(call => call.channelId), [f.extra.channelId]);
  assert.deepEqual(rerun.result.recipients.map(row => [row.state, row.messageId]), [['completed', '9100'], ['posted', '7100']]);
});

test('status shows one unfinished broadcast behind fifty finished broadcasts', async t => {
  const f = fixture(t);
  for (let i = 0; i < 50; i += 1) {
    const id = `finished-${i}`;
    f.state.createTownHallBroadcast(broadcastInput(f.source, f.target, { broadcastId: id }));
    f.state.withdrawTownHallBroadcast(f.source, id);
  }
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
  const [post] = await postChildren(f);
  acceptChild(f.state, post, f.target);
  pickUpChild(f.state, post.id, f.target);
  for (const flags of [[], ['--all']]) {
    const rows = status(f, flags);
    assert.deepEqual(rows.map(row => [row.broadcastId, row.counts.acknowledged]), [['217', 1]]);
  }
});
