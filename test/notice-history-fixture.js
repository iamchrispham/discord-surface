'use strict';

const assert = require('node:assert/strict');
const { ChannelType, SnowflakeUtil } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { fixture, closeFixture, presentation, click, materializedWinner } = require('./decision-state-fixture');

const DAY = 86_400_000;
const START = 1_765_000_000_000;
const BOT = 'bot';
const THREAD = '12345';

function setup(t, route = 'parent', failure = 'listener refused', sourceCount = 1) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture();
  const { state } = f;
  const decision = route === 'parent' || route === 'decision';
  const sourceIds = Array.from({ length: sourceCount }, (_, index) => decision ? `interaction-${index + 1}` : String(200 + index));
  const [id] = sourceIds;
  const destination = route === 'decision' ? THREAD : 'channel';
  if (decision) {
    const binding = state.getBinding('channel');
    state.enrollThread({ threadId: THREAD, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
    state.markThreadBoundary(THREAD, 'ready');
  }
  for (const [index, sourceId] of sourceIds.entries()) {
    if (decision) {
      const suffix = index + 1;
      const question = index === 0 ? 'question' : `question-${suffix}`;
      const input = presentation(state, { channelId: THREAD, presentationId: `presentation-${suffix}`,
        requestId: `request-${suffix}`, qid: `qid-${suffix}` });
      assert.equal(state.registerDecisionPresentation(input).created, true);
      state.recordDecisionPresentationOutcome(input.presentationId, 'sent', question);
      assert.equal(state.admitDecisionClick(click(state, { channelId: THREAD, messageId: question,
        interactionId: sourceId, presentationId: input.presentationId })).accepted, true);
      assert.equal(state.importDecisionWinner(sourceId, materializedWinner({ qid: input.qid })).accepted, true);
    } else {
      assert.equal(state.acceptDiscordMessage({ id: sourceId, channelId: 'channel', guildId: 'guild', authorId: 'operator',
        isBot: false, content: 'request' }).accepted, true);
    }
    assert.equal(state.claimDispatch(sourceId).claimed, true);
    if (route === 'uncertain') state.markUncertain(sourceId, new Error('no response'));
    else if (route !== 'parent') state.markDispatchFailed(sourceId, new Error(failure));
  }
  if (route === 'parent') state.retireDeletedThread(THREAD);

  const posts = [];
  const postTimes = [];
  const reads = [];
  const requests = [];
  const history = [];
  const gateways = [];
  const reopened = [];
  const h = { state, dbPath: f.dbPath, id, sourceIds, posts, postTimes, reads, requests, history, destination, accepts: true };
  const destinations = new Set([destination]);
  h.addFailedSource = (messageId, channelId) => {
    if (!destinations.has(channelId)) {
      state.bind({ channelId, guildId: 'guild', provider: 'codex',
        nativeId: '0aabb10d-2169-429d-918b-5f08651b5dbd', workspace: f.dir }, { intakeCutoff: '100' });
      state.setBindingReadiness(channelId, 'ready');
      destinations.add(channelId);
    }
    assert.equal(state.acceptDiscordMessage({ id: messageId, channelId, guildId: 'guild', authorId: 'operator',
      isBot: false, content: 'request' }).accepted, true);
    assert.equal(state.claimDispatch(messageId).claimed, true);
    state.markDispatchFailed(messageId, new Error(failure));
  };
  const channel = channelId => ({ id: channelId, guildId: 'guild', parentId: channelId === THREAD ? 'channel' : null,
    type: channelId === THREAD ? ChannelType.PublicThread : ChannelType.GuildText,
    isThread: () => channelId === THREAD,
    permissionsFor: () => ({ has: () => true }) });
  h.gateway = (store = state) => {
    const gateway = new DiscordGateway({ state: store, providers: {}, recoveryOptions: { timeoutMs: 1000 }, client: {
      user: { id: BOT }, rest: {}, on() {}, off() {}, async destroy() {}, channels: { async fetch(id) {
        requests.push({ method: 'lookup', channelId: id, at: Date.now() });
        if (h.lookupError) throw h.lookupError;
        await h.lookup?.(id);
        return channel(id);
      } }
    } });
    gateway.discordToken = 'test-token';
    gateway.started = gateway.ready = gateway.transportReady = true;
    gateways.push(gateway);
    return gateway;
  };
  h.reopen = () => {
    const store = new SurfaceState(f.dbPath);
    reopened.push(store);
    return h.gateway(store);
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new URL(url);
    const channelId = request.pathname.split('/')[4];
    assert.ok(destinations.has(channelId));
    if (request.pathname === `/api/v10/channels/${channelId}`) {
      assert.equal(options.method, 'GET');
      requests.push({ method: 'history lookup', channelId, at: Date.now() });
      if (h.lookupError) throw h.lookupError;
      await h.lookup?.(channelId);
      const target = channel(channelId);
      return { ok: true, json: async () => ({
        id: target.id, guild_id: target.guildId, parent_id: target.parentId, type: target.type
      }) };
    }
    assert.equal(request.pathname, `/api/v10/channels/${channelId}/messages`);
    requests.push({ method: options.method, channelId, at: Date.now() });
    if (options.method === 'POST') {
      const post = JSON.parse(options.body);
      posts.push(post);
      postTimes.push(Date.now());
      const response = await h.postResult?.(post, options.signal);
      if (response) return response;
      if (!h.accepts || h.acceptPost?.(post) === false) throw new Error('simulated failure before acceptance');
      const id = SnowflakeUtil.generate({ timestamp: Date.now(), increment: posts.length }).toString();
      history.unshift({ id, author: { id: BOT }, content: post.content, channelId,
        ...(post.message_reference ? { message_reference: post.message_reference } : {}),
        ...(!post.message_reference || route === 'uncertain' ? { nonce: post.nonce } : {}) });
      return { ok: true, json: async () => ({ id }) };
    }
    const before = request.searchParams.get('before');
    const limit = Number(request.searchParams.get('limit'));
    const read = { at: Date.now(), before, limit, signal: options.signal };
    reads.push(read);
    const status = await h.readStatus?.(read);
    if (typeof status === 'object' && status !== null) return status;
    if (status) return { ok: false, status };
    const entries = read.snapshot ?? history.filter(item => !item.channelId || item.channelId === channelId);
    return { ok: true, json: async () => entries.filter(item => !before || BigInt(item.id) < BigInt(before)).slice(0, limit) };
  });
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    for (const store of reopened) store.close();
    closeFixture(f);
  });
  const receipts = route === 'uncertain' ? 'uncertain-notice' : 'dispatch-failed-notice';
  h.savedRows = () => state.db.prepare('SELECT * FROM receipts WHERE discord_id=? AND kind IN (?, ?) ORDER BY id')
    .all(id, `${receipts}-attempt`, `${receipts}-outcome`);
  h.attempts = sourceId => state.listReceiptsOfKind(`${receipts}-attempt`, undefined, sourceId).map(row => JSON.parse(row.detail));
  h.outcomes = sourceId => state.listReceiptsOfKind(`${receipts}-outcome`, undefined, sourceId).map(row => JSON.parse(row.detail));
  h.loseFirstOutcome = async () => {
    const gateway = h.gateway();
    const loss = t.mock.method(state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost outcome write'); });
    await reconcile(gateway);
    loss.mock.restore();
    assert.equal(posts.length, 1);
    assert.equal(reads.length, 0);
    assert.deepEqual(h.outcomes(), []);
    await gateway.stop();
    t.mock.timers.setTime(START + 2 * DAY);
  };
  return h;
}

async function reconcile(gateway) {
  await gateway.reconcilePending();
  await Promise.all([...gateway.inFlight]);
}

module.exports = { setup, reconcile, DAY, START, THREAD };
