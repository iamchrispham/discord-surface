'use strict';

const assert = require('node:assert/strict');
const { REST, Routes } = require('discord.js');
const { splitReply } = require('../../src/reply-text');
const { stateTableFixture, PARENT, THREAD, IDS, IMMEDIATE } = require('./thread-retry-state-fixture');

const replyOrigins = ['live', 'already submitted', 'resumed from store'];
const replyLengths = ['one part', 'several parts'];
const replyTimings = ['before deadline', 'after deadline'];
const [first, ...successors] = IDS;

async function exerciseReplyTurn(t, route, origin, length, timing, cells) {
  const firstText = length === 'one part'
    ? 'answer 101'
    : 'first reply beginning. '.repeat(88) + 'first reply ending. '.repeat(88);
  const parts = splitReply(firstText);
  assert.equal(parts.length, length === 'one part' ? 1 : 2);
  const labels = parts.map((_, index) => `101 part ${index + 1}`);
  const expected = [...labels, ...successors.map(id => `answer ${id}`)];
  let answer;
  const predecessor = origin === 'live' ? undefined : async ({ f, holdAnswer }) => {
    answer = holdAnswer(first);
    if (origin === 'resumed from store') {
      assert.equal(f.state.claimDispatch(first).claimed, true);
      f.state.markSubmitted(first);
      return;
    }
    await f.gateway.consumer.handleStoredMessage({
      ...f.state.getMessage(first), channelId: THREAD, channel: f.channels.get(THREAD)
    }, undefined, { handoff: true, awaitDispatchOutcome: true });
    await answer.started;
    assert.equal(f.state.getMessage(first).state, 'submitted');
  };
  const h = await stateTableFixture(t, route, IDS, { predecessor, firstText });
  const priorRecords = h.records();
  answer ??= h.holdAnswer(first);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const posts = [];
  const requests = [];
  const rest = new REST({
    api: 'https://fixture.invalid',
    async makeRequest(url, request) {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      const { content } = JSON.parse(request.body);
      const index = parts.indexOf(content);
      const label = index < 0 ? content : labels[index];
      requests.push(label);
      if (index === 0) {
        started.resolve();
        await release.promise;
      }
      posts.push(label);
      return Response.json({ id: String(posts.length) });
    }
  }).setToken('fixture');
  h.f.channels.get(THREAD).send = body => rest.post(Routes.channelMessages('123456789012345678'), { body });
  const expectedFirstDispatch = origin === 'resumed from store' ? [] : [first];
  const snapshot = () => [h.ids(), [...posts], h.states()];
  const sendAlreadyStarted = timing === 'send began before retry';
  const expired = timing !== 'before deadline';
  let held;
  let during;
  let fallback;
  let ownership;
  let failures;
  const beginSend = async () => {
    await answer.started;
    held = [h.ids(), h.states()];
    answer.release();
    await started.promise;
  };
  try {
    if (sendAlreadyStarted) await beginSend();
    await h.runDue();
    if (!sendAlreadyStarted) await beginSend();
    await h.advance(1);
    if (expired) await h.expireDelivery();
    during = [snapshot(), [...requests]];
    fallback = h.dueIn();
    ownership = h.owner();
    failures = h.count();
  } finally {
    answer.release();
    release.resolve();
  }
  await h.advance(0);
  await h.advance(1);
  await h.advance(IMMEDIATE - 1);
  const early = snapshot();
  if (h.due()) await h.runDue();
  await h.drain();
  await h.f.gateway.consumer.waitForNativeWork();
  const delivered = [[...expectedFirstDispatch, ...successors], expected, ['replied', 'replied', 'replied']];
  const owner = [[THREAD, PARENT, h.binding.generation]];
  cells(t, {
    owner: [[ownership, h.owner()], [owner, []]],
    count: [[failures, h.count()], [[0], []]],
    wake: [[expired ? fallback > IMMEDIATE : fallback === null, early],
      [true, delivered]],
    observer: [h.observations.map(({ id, startedAborted, ended }) => [id, startedAborted, ended]),
      IDS.map(id => [id, false, true])],
    'timeout record': [h.records(), priorRecords],
    'queued messages': [[held, during, snapshot()], [
      [expectedFirstDispatch, ['submitted', 'accepted', 'accepted']],
      [[expectedFirstDispatch, [], ['replying', 'accepted', 'accepted']], [labels[0]]],
      delivered
    ]]
  });
}

module.exports = { exerciseReplyTurn, replyOrigins, replyLengths, replyTimings };
