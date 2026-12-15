'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType, PermissionFlagsBits, SnowflakeUtil } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { noticeWait } = require('../src/state/notice-retries');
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
  const reads = [];
  const history = [];
  const gateways = [];
  const reopened = [];
  const h = { state, id, sourceIds, posts, reads, history, accepts: true, historyPermission: true };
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
    permissionsFor: () => ({ has: bit => h.historyPermission || bit !== PermissionFlagsBits.ReadMessageHistory }) });
  h.gateway = (store = state) => {
    const gateway = new DiscordGateway({ state: store, providers: {}, recoveryOptions: { timeoutMs: 1000 }, client: {
      user: { id: BOT }, rest: {}, on() {}, off() {}, async destroy() {}, channels: { async fetch(id) {
        if (h.lookupError) throw h.lookupError;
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
    assert.equal(request.pathname, `/api/v10/channels/${channelId}/messages`);
    assert.ok(destinations.has(channelId));
    if (options.method === 'POST') {
      const post = JSON.parse(options.body);
      posts.push(post);
      if (!h.accepts || h.acceptPost?.(post) === false) throw new Error('simulated failure before acceptance');
      const id = SnowflakeUtil.generate({ timestamp: Date.now(), increment: posts.length }).toString();
      history.unshift({ id, author: { id: BOT }, content: post.content,
        channelId, ...(post.message_reference ? { message_reference: post.message_reference } : { nonce: post.nonce }) });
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

for (const route of ['parent', 'dispatch', 'uncertain', 'decision']) {
  test(`${route} notice finds the accepted post after a two-day restart`, { timeout: 5000 }, async t => {
    const h = setup(t, route);
    await h.loseFirstOutcome();
    const [first] = h.history;
    if (route === 'parent') h.state.markSubmitted(h.id);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 1);
    assert.equal(h.reads.length, 1);
    assert.deepEqual(h.outcomes().map(row => [row.outcome, row.noticeMessageId]), [['sent', first.id]]);
  });

  test(`${route} history cannot settle one source with another source's notice`, { timeout: 5000 }, async t => {
    const h = setup(t, route, undefined, 2);
    const [firstSource, secondSource] = h.sourceIds;
    const gateway = h.gateway();
    h.acceptPost = () => h.posts.length !== 1;
    const loss = t.mock.method(h.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost outcome write'); });
    await reconcile(gateway);
    loss.mock.restore();
    await gateway.stop();
    assert.equal(h.posts.length, 2);
    assert.equal(h.posts[0].nonce, h.attempts(firstSource)[0].nonce);
    const [second] = h.history;
    if (route === 'uncertain') {
      assert.notEqual(second.content, h.posts[0].content);
      h.readStatus = read => {
        if (h.reads.length === 1) read.snapshot = [{ ...second, content: h.posts[0].content }];
      };
    } else {
      assert.equal(second.content, h.posts[0].content);
    }
    t.mock.timers.setTime(START + 2 * DAY);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 3);
    assert.equal(h.posts[2].nonce, h.posts[0].nonce);
    assert.deepEqual(h.outcomes(firstSource).map(row => row.noticeMessageId), [h.history[0].id]);
    assert.deepEqual(h.outcomes(secondSource).map(row => row.noticeMessageId), [second.id]);
  });
}

for (const candidate of ['never reached', 'other author', 'before attempt', 'outside 500', 'permission refused', 'edited', 'deleted', 'rewritten', 'saved time in future', 'wrong nonce', 'missing parent nonce']) {
  test(`unresolved notice posts again when history is ${candidate}`, { timeout: 5000 }, async t => {
    const h = candidate === 'rewritten' ? setup(t, 'dispatch', 'listener\0refused') : setup(t, candidate === 'wrong nonce' ? 'dispatch' : 'parent');
    h.accepts = candidate !== 'never reached';
    await h.loseFirstOutcome();
    h.accepts = true;
    if (candidate === 'other author') h.history[0].author.id = 'other';
    if (candidate === 'before attempt') h.history[0].id = SnowflakeUtil.generate({ timestamp: START - 1 }).toString();
    if (candidate === 'outside 500') {
      const noise = Array.from({ length: 500 }, (_, i) => ({
        id: SnowflakeUtil.generate({ timestamp: START + 600 - i }).toString(), author: { id: 'other' }, content: 'noise'
      }));
      h.history.unshift(...noise);
    }
    if (candidate === 'permission refused') {
      h.historyPermission = false;
      h.readStatus = () => 403;
    }
    if (candidate === 'edited') h.history[0].content += ' edited';
    if (candidate === 'wrong nonce') h.history[0].nonce = 'another-notice';
    if (candidate === 'missing parent nonce') delete h.history[0].nonce;
    if (candidate === 'rewritten') h.history[0].content = h.history[0].content.replace('\0', '\uFFFD');
    if (candidate === 'deleted') h.history.pop();
    if (candidate === 'saved time in future') {
      h.state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.noticeHistory.since', ?) WHERE kind='dispatch-failed-notice-attempt'")
        .run(new Date(START + 3 * DAY).toISOString());
    }
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 2);
    assert.equal(h.reads.length, candidate === 'outside 500' ? 5 : 1);
    assert.deepEqual(h.outcomes().map(row => [row.outcome, row.noticeMessageId]), [['sent', h.history[0].id]]);
  });
}

test('saved outcome avoids history on both first send and the scheduled retry', { timeout: 5000 }, async t => {
  const h = setup(t);
  const gateway = h.gateway();
  h.accepts = false;
  await reconcile(gateway);
  assert.deepEqual(h.outcomes().map(row => row.outcome), ['unknown']);
  h.accepts = true;
  t.mock.timers.setTime(START + 2 * DAY);
  await reconcile(gateway);
  await reconcile(gateway);
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.outcomes().map(row => row.outcome), ['unknown', 'sent']);
});

test('legacy attempts use their saved time and a returned nonce identifies the original parent post', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  h.state.db.exec("UPDATE receipts SET detail=json_remove(detail, '$.noticeHistory') WHERE kind='dispatch-failed-notice-attempt'");
  const [first] = h.history;
  first.nonce = h.posts[0].nonce;
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [first.id]);
});

test('failed history tries run on the existing schedule and post on the fifth try', { timeout: 5000 }, async t => {
  const h = setup(t);
  h.accepts = false;
  await h.loseFirstOutcome();
  h.accepts = true;
  h.readStatus = () => 503;
  const gateway = h.reopen();
  await reconcile(gateway);
  for (const gap of [600_000, 3_600_000, DAY]) {
    const reads = h.reads.length;
    t.mock.timers.tick(gap - 1);
    await Promise.all([...gateway.inFlight]);
    assert.equal(h.reads.length, reads);
    t.mock.timers.tick(1);
    await Promise.all([...gateway.inFlight]);
    assert.equal(h.reads.length, reads + 1);
  }
  t.mock.timers.tick(2 * DAY);
  await reconcile(gateway);
  assert.equal(h.posts.length, 2);
  assert.equal(h.reads.length, 4);
  assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.noticeMessageId]), [[5, 'sent', h.history[0].id]]);
  assert.equal(h.attempts().length, 5);
});

for (const route of ['dispatch', 'uncertain']) {
  for (const failure of [401, 503, 'hang', 'deadline']) {
    test(`${route} posts by the last try after repeated history ${failure}`, { timeout: 5000 }, async t => {
      const h = setup(t, route);
      h.accepts = false;
      await h.loseFirstOutcome();
      h.accepts = true;
      const restartedAt = Date.now();
      const gateway = h.reopen();
      for (const elapsed of [0, 600_000, 4_200_000, 4_200_000 + DAY]) {
        const entered = Promise.withResolvers();
        h.readStatus = ({ signal }) => {
          entered.resolve(signal);
          if (failure === 'hang') return new Promise(() => {});
          if (failure === 'deadline') {
            return new Promise(resolve => signal.addEventListener('abort', () => resolve(503), { once: true }));
          }
          return failure;
        };
        t.mock.timers.setTime(restartedAt + elapsed);
        const work = reconcile(gateway);
        if (typeof failure === 'string') {
          const signal = await Promise.race([entered.promise, work]);
          if (signal) {
            t.mock.timers.tick(1000);
            assert.equal(signal.aborted, true);
          }
        }
        await work;
      }
      const status = h.state.statusHistory({ all: true });
      assert.equal(h.posts.length, 2);
      assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.noticeMessageId]), [[5, 'sent', h.history[0].id]]);
      assert.deepEqual(status.endedFailureNotices, []);
      assert.equal(status.held.find(hold => hold.messageId === h.id)?.noticeOutcome, route === 'uncertain' ? 'sent' : undefined);
      assert.equal(h.reads.length, 4);
    });
  }
}

test('stopping a final history read leaves the final try available after restart', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  h.readStatus = () => 503;
  const restartedAt = Date.now();
  for (const elapsed of [0, 600_000, 4_200_000]) {
    t.mock.timers.setTime(restartedAt + elapsed);
    await reconcile(gateway);
  }
  const entered = Promise.withResolvers();
  h.readStatus = ({ signal }) => {
    entered.resolve();
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(503), { once: true }));
  };
  t.mock.timers.setTime(restartedAt + 4_200_000 + DAY);
  const work = reconcile(gateway);
  await entered.promise;
  await gateway.stop();
  await work;
  assert.equal(h.posts.length, 1);
  h.readStatus = undefined;
  const [original] = h.history;
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.equal(h.reads.length, 5);
  assert.deepEqual(h.outcomes().at(-1)?.noticeMessageId, original.id);
});

for (const scope of ['destination', 'global', 'deadline after headers']) {
  test(`history 429 preserves the ${scope} wait and retries the unspent read`, { timeout: 5000 }, async t => {
    const h = setup(t, 'dispatch');
    await h.loseFirstOutcome();
    const gateway = h.reopen();
    const startedAt = Date.now();
    const [original] = h.history;
    if (scope === 'global') {
      h.readStatus = () => 503;
      for (const elapsed of [0, 600_000, 4_200_000]) {
        t.mock.timers.setTime(startedAt + elapsed);
        await reconcile(gateway);
      }
      t.mock.timers.setTime(startedAt + 4_200_000 + DAY);
    }
    const response = Promise.withResolvers();
    h.readStatus = () => ({ ok: false, status: 429, headers: { 'retry-after': '2' }, json: () => {
      response.resolve();
      if (scope === 'deadline after headers') return new Promise(() => {});
      return { retry_after: 7.25, global: scope === 'global' };
    } });
    const work = reconcile(gateway);
    if (scope === 'deadline after headers') {
      await Promise.race([response.promise, work]);
      t.mock.timers.tick(1000);
    }
    await work;
    const dueAt = Date.now() + (scope === 'deadline after headers' ? 2000 : 7250);
    const tryNumber = scope === 'global' ? 5 : 2;
    assert.equal(noticeWait(h.state, 'channel'), dueAt);
    assert.equal(noticeWait(h.state, 'other'), scope === 'global' ? dueAt : 0);
    assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.unspent]), [[tryNumber, 'rate_limited', true]]);
    assert.equal(h.posts.length, 1);
    const readsBeforeWait = h.reads.length;
    await gateway.stop();
    h.addFailedSource('201', 'channel');
    h.addFailedSource('202', 'other');
    h.readStatus = undefined;
    t.mock.timers.setTime(dueAt - 1);
    const restarted = h.reopen();
    await reconcile(restarted);
    assert.equal(h.reads.length, readsBeforeWait);
    assert.equal(h.attempts('201').length, 0);
    assert.equal(h.attempts('202').length, scope === 'global' ? 0 : 1);
    t.mock.timers.setTime(dueAt);
    await reconcile(restarted);
    assert.equal(h.reads.length, readsBeforeWait + 1);
    assert.deepEqual(h.outcomes(h.id).map(row => [row.try, row.outcome, row.noticeMessageId]), [
      [tryNumber, 'rate_limited', undefined], [tryNumber, 'sent', original.id]
    ]);
    assert.equal(h.attempts('201').length, 1);
    assert.equal(h.attempts('202').length, 1);
    assert.equal(h.posts.length, 3);
  });
}

for (const interruption of ['deadline', 'stop', 'channel deleted']) {
  test(`${interruption} leaves the lost outcome for the next history read`, { timeout: 5000 }, async t => {
    const h = setup(t);
    await h.loseFirstOutcome();
    const entered = Promise.withResolvers();
    h.readStatus = ({ signal }) => {
      entered.resolve(signal);
      if (interruption === 'channel deleted') return 404;
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(503), { once: true }));
    };
    const gateway = h.reopen();
    const work = reconcile(gateway);
    const signal = await entered.promise;
    if (interruption === 'deadline') t.mock.timers.tick(1000);
    if (interruption === 'stop') await gateway.stop();
    await work;
    if (interruption !== 'channel deleted') assert.equal(signal.aborted, true);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.outcomes(), []);
    h.readStatus = undefined;
    const [first] = h.history;
    if (interruption === 'channel deleted') h.lookupError = Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 });
    t.mock.timers.setTime(START + 3 * DAY);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.outcomes().map(row => [row.outcome, row.noticeMessageId]),
      interruption === 'channel deleted' ? [['stale', undefined]] : [['sent', first.id]]);
  });
}

test('another Gateway respects the reservation across a backward clock step', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = () => {
    if (h.reads.length === 1) { entered.resolve(); return release.promise; }
  };
  const first = reconcile(h.reopen());
  await entered.promise;
  t.mock.timers.setTime(START + 2 * DAY - 1);
  await reconcile(h.reopen());
  release.resolve();
  await first;
  assert.equal(h.posts.length, 1);
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [h.history[0].id]);
});

test('an original acceptance that becomes visible while history is in flight settles the attempt', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const first = h.history.pop();
  h.readStatus = () => { h.history.push(first); };
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [first.id]);
});

test('a superseded Gateway cannot post after its history response', { timeout: 5000 }, async t => {
  const h = setup(t);
  h.accepts = false;
  await h.loseFirstOutcome();
  h.accepts = true;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = read => {
    read.snapshot = [];
    if (h.reads.length === 1) { entered.resolve(); return release.promise; }
  };
  const first = reconcile(h.reopen());
  await entered.promise;
  t.mock.timers.setTime(START + 2 * DAY + 600_000);
  await reconcile(h.reopen());
  release.resolve();
  await first;
  assert.equal(h.reads.length, 2);
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [h.history[0].id]);
});

test('all durable notice reservations use the reconciled sender', () => {
  const root = path.join(__dirname, '..', 'src');
  const callers = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.[jt]s$/.test(file.name))
    .flatMap(file => {
      const location = path.join(file.parentPath, file.name);
      const source = fs.readFileSync(location, 'utf8');
      return Array.from(source.matchAll(/\.beginNotSubmittedNotice\(/g), () => path.relative(root, location));
    });
  assert.deepEqual(callers, ['discord/not-submitted-follow-up.js']);
});
