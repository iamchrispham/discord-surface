'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { ChannelType } = require('discord.js');

const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { encodeAgentMessage } = require('../src/agent-message');
const { presentDecision } = require('../src/decision-present');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { RECOVERY_NETWORK_MARKER_PREFIX } = require('../src/discord/recovery-fetch');
const { dispatchAndObserve } = require('../src/native');
const { DECISION_RECEIPT_KINDS } = require('../src/state/decision');
const { LATE_DECISION_ACCEPT } = require('../src/state/decision-failure-notice');
const { MESSAGE_RECOVERY_RESOLUTIONS } = require('../src/state/message-recovery-resolutions');
const { HOLD_RELEASE } = require('../src/state/uncertain-hold-release');
const { INTERACTION_ORIGIN, MESSAGE_STATES, NATIVE_ACK_RECEIPT, READINESS, SurfaceState, discordNonce } = require('../src/state');
const { recordTicketThreadArchived, recordTicketThreadOpened } = require('../src/state/ticket-threads');
const { CHILD_SELF_EXIT_MS } = require('./child-process-limits');
const { target: agentTarget, packet: agentPacket, token: agentToken, enrollChild } = require('./agent-message-fixtures');
const { fixture: decisionFixture, closeFixture, presented, click: decisionClick, materializedWinner } = require('./decision-state-fixture');

const NATIVE_ID = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OTHER_NATIVE_ID = '1f4b6c2e-3d5a-4e7f-9a8b-0c1d2e3f4a5b';
const OPERATOR_ID = '123456789012345678';
const THREAD = '5551';

function bindReady(state, workspace, channelId, nativeId) {
  fs.mkdirSync(workspace, { recursive: true });
  const binding = state.bindOrdinary({ channelId, guildId: 'guild', provider: 'codex', nativeId, workspace },
    { sessionId: nativeId, threadId: nativeId }, '100');
  state.recordOrdinaryPreflight(binding, { file: path.join(workspace, 'fixture.jsonl'), sessionId: nativeId, threadId: nativeId, workspace });
  state.setBindingReadiness(channelId, READINESS.READY);
  return state.getBinding(channelId);
}

function enroll(state, threadId, parentChannelId, ready = true) {
  state.enrollThread({ threadId, parentChannelId, guildId: 'guild', adoptionCutoff: '100' }, state.getBinding(parentChannelId));
  if (ready) state.markThreadBoundary(threadId, 'ready');
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-thread-'));
  const db = path.join(dir, 'surface.sqlite');
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const f = { dir, db, state: new SurfaceState(db), gateways: [] };
  f.state.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile });
  f.binding = bindReady(f.state, path.join(dir, 'session'), 'channel', NATIVE_ID);
  enroll(f.state, THREAD, 'channel');
  f.request = {
    namespace: 'discord-thread', requestId: `thread-${path.basename(dir)}`, target: 'run:ticket-thread', head: '-',
    question: 'Close the ticket thread?', menu: ['close', 'keep-open'],
    channelId: 'channel', provider: 'codex', nativeId: NATIVE_ID, generation: 1
  };
  f.canonical = {
    executable: path.join(__dirname, 'helpers/decision-question-fixture.mjs'),
    stateRoot: path.join(dir, 'canonical-state'),
    environment: { TELEGRAM_ROOT: path.join(dir, 'canonical-telegram'), TG_CANONICAL_STATE_ROOT: undefined }
  };
  f.posts = [];
  f.fetchImpl = async (url, options) => {
    f.posts.push({ channelId: decodeURIComponent(url.split('/channels/')[1].split('/')[0]), body: JSON.parse(options.body) });
    return { ok: true, status: 200, async json() { return { id: `question-${f.posts.length}` }; } };
  };
  t.after(async () => {
    for (const gateway of f.gateways) await gateway.stop();
    f.state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function present(f, extra = {}) {
  return presentDecision({ state: f.state, request: { ...f.request, ...extra }, token: 'fixture-token', canonical: f.canonical,
    authorizeOrdinary: async () => {}, fetchImpl: f.fetchImpl });
}

// `answers` lists, per message, what the session's dispatch returns before it takes the message, or a function that returns it.
function gateway(f, { ready = true, answers = {}, editsWaitFor = null, beforeChannelFetch = null } = {}) {
  const g = { edits: [], callbacks: [], dispatches: [], fetched: [], lines: [], notices: [] };
  const questions = new Map();
  const channelFor = channelId => {
    const parentId = f.state.getThreadEnrollment(channelId)?.parentChannelId;
    return {
      id: channelId, guildId: 'guild', type: parentId ? ChannelType.PublicThread : ChannelType.GuildText,
      ...(parentId ? { parentId, locked: false, archived: false } : {}),
      isThread: () => Boolean(parentId),
      permissionsFor: () => ({ has: () => true }),
      messages: {
        async fetch(messageId) {
          if (typeof messageId !== 'string') return [];
          const post = f.posts.find((item, index) => item.channelId === channelId && `question-${index + 1}` === messageId);
          assert.ok(post, `no question ${messageId} in ${channelId}`);
          if (!questions.has(messageId)) {
            questions.set(messageId, { id: messageId, embeds: [], components: post.body.components,
              async edit(payload) {
                await editsWaitFor;
                g.edits.push({ channelId, messageId, payload });
                Object.assign(this, payload);
                return this;
              } });
          }
          return questions.get(messageId);
        }
      },
      async send(payload) {
        g.notices.push({ channelId, ...payload });
        return { id: `reply-${payload.nonce}` };
      }
    };
  };
  const client = {
    application: { id: 'application', commands: null }, user: { id: 'bot' },
    channels: { async fetch(channelId) {
      g.fetched.push(channelId);
      await beforeChannelFetch?.(channelId);
      return channelFor(channelId);
    } },
    on() {}, off() {}, async destroy() {}
  };
  g.gateway = new DiscordGateway({
    state: f.state, client, logger: line => g.lines.push(line),
    providers: { codex: { async dispatch(message) {
      g.dispatches.push(message);
      const next = answers[message.id]?.shift();
      return (typeof next === 'function' ? next(message) : next) ?? { status: 'submitted' };
    } } },
    interactionFetch: async (_url, options) => {
      g.callbacks.push(JSON.parse(options.body));
      return { ok: true, status: 204, body: { async cancel() {} } };
    }
  });
  g.gateway.started = true;
  g.gateway.transportReady = ready;
  g.gateway.ready = ready;
  f.gateways.push(g.gateway);
  return g;
}

function click(presentation, id, selectedIndex, channelId = presentation.channelId) {
  return {
    type: 3, id, applicationId: 'application', guildId: 'guild', channelId, token: `token-${id}`,
    user: { id: OPERATOR_ID }, message: { id: presentation.messageId }, componentType: 2,
    customId: encodeDecisionCustomId(presentation.qid, selectedIndex)
  };
}

const signal = () => new AbortController().signal;

test('B1 a request naming a connected thread posts the buttons in that thread and nothing in the bound channel', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  assert.equal(presentation.presentationOutcome, 'sent');
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD]);
  assert.equal(presentation.channelId, THREAD);
  assert.equal(presentation.binding.channelId, 'channel');
  assert.equal(presentation.binding.generation, 1);
  assert.deepEqual(f.posts[0].body.components.flatMap(row => row.components).map(button => button.label), presentation.keys);

  // A thread still finishing its intake recovery takes buttons, as it takes plain posts.
  enroll(f.state, '5553', 'channel', false);
  assert.equal(f.state.getMessageRoute('5553').ready, false);
  await present(f, { requestId: 'pending-thread', threadId: '5553' });
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD, '5553']);
});

test('B2 a thread that is unknown, under another binding, no longer connected or the bound channel is refused before anything is sent', { timeout: 30000 }, async t => {
  const f = fixture(t);
  bindReady(f.state, path.join(f.dir, 'other'), 'other-channel', OTHER_NATIVE_ID);
  enroll(f.state, '5552', 'other-channel');
  enroll(f.state, '5554', 'channel');
  f.state.retireDeletedThread('5554');
  for (const [threadId, reason] of [
    ['9999', 'decision thread 9999 is not enrolled under any binding'],
    ['5552', 'decision thread 5552 belongs to another binding'],
    ['5554', 'decision thread 5554 is no longer connected'],
    ['channel', 'decision thread must be a thread, not the bound channel']
  ]) {
    await assert.rejects(present(f, { requestId: `refused-${threadId}`, threadId }), { message: reason });
    assert.equal(f.state.findDecisionPresentation({ ...f.request, requestId: `refused-${threadId}` }), null);
  }
  // The caller's generation is checked against the binding before any thread is read.
  await assert.rejects(present(f, { requestId: 'stale-generation', threadId: THREAD, generation: 2 }),
    { message: 'no active ordinary codex binding matches the requested native owner' });
  assert.deepEqual(f.posts, []);
  assert.equal(fs.existsSync(f.canonical.stateRoot), false, 'a refused thread must not register the question');

  // A thread that stops being connected while the question registers is not posted to.
  const retiring = new Proxy(f.state, {
    get(target, name) {
      if (name === 'registerDecisionPresentation') return input => { target.retireDeletedThread(THREAD); return target.registerDecisionPresentation(input); };
      const value = target[name];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const late = await presentDecision({ state: retiring, request: { ...f.request, requestId: 'retired-mid-way', threadId: THREAD },
    token: 'fixture-token', canonical: f.canonical, authorizeOrdinary: async () => {}, fetchImpl: f.fetchImpl });
  assert.equal(late.presentationOutcome, 'not_sent');
  assert.deepEqual(f.posts, []);
});

test('B3 a click inside the thread is recorded against the owning binding and reaches the session like a bound-channel click', { timeout: 30000 }, async t => {
  // One session answers one decision at a time, so each click gets its own store.
  const threaded = fixture(t);
  const bound = fixture(t);
  const inThread = await present(threaded, { threadId: THREAD });
  const inChannel = await present(bound);
  const g = gateway(threaded);
  const h = gateway(bound);

  assert.equal((await g.gateway.handleInteraction(click(inThread, 'thread-close', 0), signal())).accepted, true);
  assert.equal((await h.gateway.handleInteraction(click(inChannel, 'channel-close', 0), signal())).accepted, true);
  assert.deepEqual(g.callbacks, [{ type: 6 }]);

  const recorded = threaded.state.getDecisionClick('thread-close');
  assert.equal(recorded.channelId, THREAD);
  assert.deepEqual(recorded.binding, threaded.state.getDecisionPresentation(inThread.presentationId).binding);
  assert.equal(recorded.binding.channelId, 'channel');
  assert.equal(recorded.binding.nativeId, NATIVE_ID);

  assert.deepEqual(g.dispatches.map(message => [message.id, message.channelId, message.deliveryChannelId, message.nativeId]),
    [['thread-close', 'channel', THREAD, NATIVE_ID]]);
  assert.deepEqual(h.dispatches.map(message => [message.id, message.channelId, message.deliveryChannelId, message.nativeId]),
    [['channel-close', 'channel', 'channel', NATIVE_ID]]);
  const threadAnswer = threaded.state.getMessage('thread-close');
  const channelAnswer = bound.state.getMessage('channel-close');
  assert.equal(threadAnswer.decisionResult.answer, 'close');
  assert.deepEqual(Object.keys(threadAnswer.decisionResult).sort(), Object.keys(channelAnswer.decisionResult).sort());
  assert.equal(threaded.state.interactionResponseTarget('thread-close'), inThread.messageId);
  assert.deepEqual(g.edits.map(edit => [edit.channelId, edit.payload.embeds]), [[THREAD, [{ description: 'close' }]]]);
  assert.deepEqual(h.edits.map(edit => [edit.channelId, edit.payload.embeds]), [['channel', [{ description: 'close' }]]]);

  // Replaying the native admission of a thread click is a duplicate of the saved answer, not a conflicting one.
  const c = threaded.state.getDecisionClick('thread-close');
  const replay = threaded.state.acceptDecisionInteraction({
    interactionId: c.interactionId, presentationId: c.presentationId, selectedKey: c.selectedKey, actorId: c.actorId,
    guildId: c.guildId, channelId: c.channelId, questionMessageId: c.messageId, binding: c.binding,
    qid: c.canonical.qid, questionGeneration: c.canonical.questionGeneration, target: c.canonical.target,
    canonicalSource: c.canonical.source, canonicalReference: c.canonical.reference, answer: c.canonical.answer
  });
  assert.deepEqual(replay, { accepted: false, duplicate: true, reason: 'duplicate-decision-interaction' });
});

test('B4 a request with no thread is presented, saved and answered exactly as before', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f);
  assert.deepEqual(f.posts.map(post => post.channelId), ['channel']);
  assert.equal(presentation.channelId, 'channel');
  assert.equal(f.posts[0].body.nonce,
    discordNonce(`decision-presentation:channel:${presentation.qid}:${presentation.questionGeneration}`, 0));
  const saved = JSON.parse(f.state.db.prepare('SELECT detail FROM receipts WHERE kind=?').get(DECISION_RECEIPT_KINDS.PRESENTATION).detail);
  assert.deepEqual(Object.keys(saved).sort(), ['binding', 'canonicalRoute', 'channelId', 'content', 'guildId', 'journal', 'keys',
    'messageId', 'namespace', 'operatorId', 'presentationId', 'qid', 'questionGeneration', 'requestId', 'target']);
  assert.equal(saved.channelId, 'channel');

  const g = gateway(f);
  assert.equal((await g.gateway.handleInteraction(click(presentation, 'bound-click', 1), signal())).accepted, true);
  const row = f.state.db.prepare('SELECT channel_id, delivery_channel_id FROM messages WHERE discord_id=?').get('bound-click');
  assert.deepEqual({ ...row }, { channel_id: 'channel', delivery_channel_id: null });
  assert.equal(f.state.getMessage('bound-click').decisionResult.answer, 'keep-open');
});

test('B5 presenting again in the same thread reuses the saved message and another channel is refused', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel');
  const first = await present(f, { threadId: THREAD });
  const again = await present(f, { threadId: THREAD });
  assert.equal(again.messageId, first.messageId);
  assert.equal(f.posts.length, 1);
  await assert.rejects(present(f), { message: `decision request was already presented in thread ${THREAD}` });
  await assert.rejects(present(f, { threadId: '5553' }), { message: `decision request was already presented in thread ${THREAD}` });

  await present(f, { requestId: 'bound-first' });
  await assert.rejects(present(f, { requestId: 'bound-first', threadId: THREAD }),
    { message: 'decision request was already presented in the bound channel' });
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD, 'channel']);
});

test('B6 buttons go into an archived ticket thread, and a click after it archives again is recorded', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const opened = recordTicketThreadOpened(f.state, f.binding, { ticket: 'ISSUE-1', threadId: THREAD, created: true });
  recordTicketThreadArchived(f.state, f.binding, opened);
  const presentation = await present(f, { threadId: THREAD });
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD]);
  recordTicketThreadArchived(f.state, f.binding, opened);

  const g = gateway(f);
  const result = await g.gateway.handleInteraction(click(presentation, 'after-archive', 0), signal());
  assert.equal(result.accepted, true);
  assert.equal(f.state.getDecisionClick('after-archive').channelId, THREAD);
  assert.deepEqual(g.dispatches.map(message => message.id), ['after-archive']);

  // A click from a thread that is no longer connected is refused and the refusal is logged with its reason.
  const later = await present(f, { requestId: 'after-retire', threadId: THREAD });
  f.state.retireDeletedThread(THREAD);
  const refused = await g.gateway.handleInteraction(click(later, 'after-retire-click', 0), signal());
  assert.equal(refused.accepted, false);
  assert.equal(f.state.getDecisionClick('after-retire-click'), null);
  assert.ok(g.lines.some(line => line.startsWith('decision click after-retire-click ') && line.includes(`not attempted (${refused.reason})`)),
    g.lines.join('\n'));
});

test('a thread click whose thread is deleted before its answer is written settles like the thread\'s other owed messages', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const before = gateway(f, { ready: false });
  assert.equal((await before.gateway.handleInteraction(click(presentation, 'orphaned-click', 0), signal())).accepted, true);
  f.state.retireDeletedThread(THREAD);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  assert.equal(f.state.getMessage('orphaned-click'), null);
  const after = gateway(f);
  await reconcile(after, [THREAD]);
  await after.gateway.decisionRecoveryPromise;
  await Promise.all([...after.gateway.inFlight]);
  const answer = f.state.getMessage('orphaned-click');
  assert.deepEqual([answer.state, answer.error, answer.deliveryChannelId], ['reply_failed', `Discord thread ${THREAD} was deleted`, THREAD]);
  assert.equal(answer.decisionResult.answer, 'close');
  assert.equal(f.state.getDecisionClick('orphaned-click').nativeReturn.outcome, 'rejected');
  assert.equal(f.state.getDecisionClick('orphaned-click').projectionOutcome, 'unknown');
  assert.deepEqual(after.fetched.filter(channelId => channelId === THREAD), []);
  assert.deepEqual(after.edits, []);
  assert.deepEqual(after.dispatches, []);
  assert.ok(f.state.listReceipts().some(row => row.kind === 'thread-deleted-outcome' && row.discord_id === 'orphaned-click'));
  assert.deepEqual(after.notices.map(notice => [notice.channelId, notice.reply]), [['channel', undefined]]);
  assert.equal(after.notices[0].content, deliveryDetail('not_delivered'));
  assert.doesNotMatch(after.notices[0].content, /close|Close the ticket thread/);
  await reconcile(after, [THREAD]);
  await Promise.all([...after.gateway.inFlight]);
  assert.equal(after.notices.length, 1);
});

test('a deleted decision thread cannot publish into a parent rebound during its lookup', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const before = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  const id = 'changed-parent';
  await heldClick(f, before, presentation, id);
  f.state.retireDeletedThread(THREAD);
  const after = gateway(f, { beforeChannelFetch(channelId) {
    assert.equal(channelId, 'channel');
    f.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run(channelId);
  } });
  await reconcile(after, [THREAD]);
  await after.gateway.decisionRecoveryPromise;
  await Promise.all([...after.gateway.inFlight]);
  assert.deepEqual(after.fetched, ['channel']);
  assert.deepEqual(after.notices, []);
  assert.equal(f.state.getMessage(id).state, 'reply_failed');
});

test('Discord Unknown Channel on a failed answer redirects its notice to the original parent', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  let deleted = false;
  const id = 'missing-on-lookup';
  const g = gateway(f, {
    answers: { [id]: [() => {
      deleted = true;
      return { status: 'not_submitted', refused: true, error: new Error('refused test answer') };
    }] },
    beforeChannelFetch(channelId) {
      if (deleted && channelId === THREAD) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
    }
  });
  assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
  await Promise.all([...g.gateway.inFlight]);
  assert.equal(f.state.getMessage(id).state, 'dispatch_failed');
  assert.equal(f.state.getThreadEnrollment(THREAD).active, false);
  assert.deepEqual(g.notices.map(notice => [notice.channelId, notice.reply]), [['channel', undefined]]);
  assert.doesNotMatch(g.notices[0].content, /refused test answer|close/);
});

test('Unknown Channel on the fifth thread post leaves the parent a fresh notice budget', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const id = 'deleted-on-fifth-post';
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  g.gateway.client.rest = {};
  g.gateway.discordToken = 'fixture-token';
  const threadNonces = [];
  let threadPosts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    assert.equal(request.method, 'POST');
    const channelId = new URL(url).pathname.split('/').at(-2);
    const payload = JSON.parse(request.body);
    if (channelId === THREAD) {
      threadNonces.push(payload.nonce);
      threadPosts += 1;
      if (threadPosts < 5) return { ok: false, status: 403 };
      return { ok: false, status: 404, async json() { return { code: 10003 }; } };
    }
    g.notices.push({ channelId, ...payload });
    return { ok: true, async json() { return { id: 'parent-notice' }; } };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markDispatchFailed(id, new Error('session refused the answer'));
  await reconcile(g, [THREAD]);
  await Promise.all([...g.gateway.inFlight]);
  for (const wait of [60_000, 600_000, 3_600_000, 86_400_000]) {
    t.mock.timers.tick(wait);
    await Promise.all([...g.gateway.inFlight]);
  }
  await Promise.all([...g.gateway.inFlight]);
  assert.equal(threadPosts, 5);
  assert.deepEqual(g.notices.map(({ channelId, message_reference }) => [channelId, message_reference]), [['channel', undefined]]);
  assert.equal(new Set(threadNonces).size, 1);
  assert.notEqual(g.notices[0].nonce, threadNonces[0]);
  assert.equal(f.state.getThreadEnrollment(THREAD).active, false);
});

test('rapid recovery wakes preserve deleted-thread parent notice tries', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, await present(f, { threadId: THREAD }), 'paced-parent');
  g.gateway.client.rest = {};
  g.gateway.discordToken = 'fixture-token';
  let attempts = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { attempts += 1; return { ok: false, status: 403 }; };
  t.after(() => { globalThis.fetch = original; });
  g.gateway.retireDeletedThread(THREAD);
  await Promise.all([...g.gateway.inFlight]);
  for (let pass = 0; pass < 5; pass++) {
    await reconcile(g, [THREAD]);
    await Promise.all([...g.gateway.inFlight]);
  }
  assert.equal(attempts, 1);
  assert.deepEqual(f.state.listOwedFailureNoticeIds(), ['paced-parent']);
});

for (const [failure, error, terminal] of [
  ['Unknown Channel', { status: 404, code: 10003 }, true],
  ['server error', { status: 500 }, false],
  ['Missing Access', { status: 403, code: 50001 }, false]
]) {
  test(`deleted-thread parent lookup: ${failure}`, { timeout: 30000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const f = fixture(t);
    let parentLookups = 0;
    let failLookup = false;
    const g = gateway(f, { beforeChannelFetch: channelId => {
      if (channelId !== 'channel' || !failLookup) return;
      parentLookups += 1;
      throw Object.assign(new Error(failure), error);
    } });
    f.state.markThreadBoundary(THREAD, 'pending');
    const id = 'parent-lookup-failure';
    await heldClick(f, g, await present(f, { threadId: THREAD }), id);
    failLookup = true;
    g.gateway.retireDeletedThread(THREAD);
    await Promise.all([...g.gateway.inFlight]);
    const outcomes = () => f.state.listReceiptsOfKind('dispatch-failed-notice-outcome')
      .filter(row => row.discord_id === id).map(row => JSON.parse(row.detail));

    assert.deepEqual(outcomes().map(({ outcome, error }) => [outcome, error]), [[terminal ? 'stale' : 'not_sent', failure]]);
    if (terminal) assert.equal(outcomes()[0].reason, failure);
    t.mock.timers.tick(60_000);
    await Promise.all([...g.gateway.inFlight]);
    assert.deepEqual([parentLookups, outcomes().length, g.notices.length], terminal ? [1, 1, 0] : [2, 2, 0]);
  });
}

function cloneHeldDecisionRows(state, source, total) {
  const columns = state.db.prepare('PRAGMA table_info(messages)').all().map(column => column.name)
    .filter(name => name !== 'discord_id');
  state.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i+1<?)
    INSERT INTO messages(discord_id,${columns.join(',')}) SELECT 'batch-' || i, ${columns.join(',')}
    FROM messages CROSS JOIN seq WHERE discord_id=?`).run(total - 1, source);
  state.db.prepare(`INSERT INTO receipts(discord_id,kind,detail,created_at)
    SELECT m.discord_id,r.kind,json_set(r.detail,'$.interactionId',m.discord_id),r.created_at
    FROM messages m CROSS JOIN receipts r WHERE m.discord_id LIKE 'batch-%' AND r.discord_id=? AND r.kind='interaction-origin'`)
    .run(source);
  state.db.prepare(`INSERT INTO receipts(discord_id,kind,detail,created_at)
    SELECT NULL,r.kind,json_set(r.detail,'$.interactionId',m.discord_id),r.created_at
    FROM messages m CROSS JOIN receipts r WHERE m.discord_id LIKE 'batch-%' AND r.kind='decision-native-return'
      AND json_extract(r.detail,'$.interactionId')=?`).run(source);
}

for (const entry of ['deletion', 'reconciliation', 'projection']) {
  test(`45 owed parent notices drain in one ${entry} pass`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const g = gateway(f);
    f.state.markThreadBoundary(THREAD, 'pending');
    const p = await present(f, { threadId: THREAD });
    const id = 'live-answer';
    let finishOriginal;
    if (entry === 'projection') {
      let release;
      const editing = new Promise(resolve => { release = resolve; });
      const before = gateway(f, { editsWaitFor: editing });
      const controller = new AbortController();
      const work = before.gateway.handleInteraction(click(p, id, 0), controller.signal);
      finishOriginal = async () => { controller.abort(); release(); await work; };
      t.after(finishOriginal);
      const deadline = performance.now() + 5000;
      while (!f.state.getMessage(id) && performance.now() < deadline) await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.state.getMessage(id)?.state, 'accepted');
      assert.equal(f.state.getDecisionClick(id).projectionOutcome, null);
    } else {
      await heldClick(f, g, p, id);
    }
    cloneHeldDecisionRows(f.state, id, 45);
    if (entry === 'deletion') g.gateway.retireDeletedThread(THREAD);
    else {
      f.state.retireDeletedThread(THREAD);
      if (entry === 'projection') {
        // An older Gateway retired the answer before recording the button edit outcome.
        f.state.db.prepare("DELETE FROM receipts WHERE kind=? AND json_extract(detail, '$.interactionId')=?")
          .run(DECISION_RECEIPT_KINDS.PROJECTION_OUTCOME, id);
        const listOwed = f.state.listOwedFailureNotices.bind(f.state);
        f.state.listOwedFailureNotices = (...args) => listOwed(...args).filter(message => message.id !== id);
      }
      await reconcile(g, [THREAD]);
      await g.gateway.decisionRecoveryPromise;
    }
    await Promise.all([...g.gateway.inFlight]);
    assert.equal(g.notices.length, 45);
    assert.equal(new Set(g.notices.map(notice => notice.nonce)).size, 45);
    assert.ok(g.notices.every(notice => notice.channelId === 'channel' && !notice.reply));
    assert.deepEqual(f.state.listOwedFailureNoticeIds(), []);
    await finishOriginal?.();
  });
}

test('twenty unreadable notices are logged and cannot block the next parent notice', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, await present(f, { threadId: THREAD }), 'readable-decision');
  cloneHeldDecisionRows(f.state, 'readable-decision', 21);
  f.state.db.prepare("UPDATE messages SET attachments='{}', created_at='2020-01-01T00:00:00Z' WHERE discord_id LIKE 'batch-%'").run();
  g.gateway.retireDeletedThread(THREAD);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices.map(notice => notice.channelId), ['channel']);
  for (let pass = 0; pass < 2; pass++) await reconcile(g, [THREAD]);
  const unreadable = run => run.lines.filter(line => line.startsWith('Could not read delivery notice for batch-'));
  assert.equal(unreadable(g).filter(line => line.startsWith('Could not read delivery notice for batch-0:')).length, 1);
  assert.equal(unreadable(g).length, 20);
  await g.gateway.stop();
  const restarted = gateway(f, { ready: false });
  restarted.gateway.started = false;
  restarted.gateway.client.login = async () => {};
  restarted.gateway.registerApplicationCommand = async () => {};
  restarted.gateway.recoverTransport = async () => ({ ready: true, state: 'ready' });
  await restarted.gateway.start(f.state.getConfig().secretFile);
  await reconcile(restarted, [THREAD]);
  assert.equal(unreadable(restarted).length, 20, 'a fresh Gateway logs each unreadable row again');
});

test('a notice read error after deletion leaves the thread retired and the notice owed', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const g = gateway(f);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, 'deleted-read-error');
  const listOwed = f.state.listOwedFailureNotices;
  f.state.listOwedFailureNotices = () => { throw new Error('notice read failed'); };
  assert.doesNotThrow(() => g.gateway.retireDeletedThread(THREAD));
  assert.equal(f.state.getThreadEnrollment(THREAD).active, false);
  assert.match(g.lines.join('\n'), /notice read failed/);
  f.state.listOwedFailureNotices = listOwed;
  await reconcile(g, [THREAD]);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices.map(notice => notice.channelId), ['channel']);
});

test('a pending thread click holds a conductor handoff of the parent channel on both handoff paths', t => {
  const { fixture: surfaceFixture, CODEX_ID, SUCCESSOR_ID } = require('./surface-fixtures');
  const { dir, state } = surfaceFixture();
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  state.bind({ channelId: '101', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir,
    conductorId: 'conductor-101', repoKey: 'repo:alpha' }, { intakeCutoff: '100' });
  state.setIntakeBaseline('101', '100', 'previous completed recovery');
  state.markIntakeBoundary('101', 'ready');
  state.enrollThread({ threadId: '103', parentChannelId: '101', guildId: 'guild-1', adoptionCutoff: '100' }, state.getBinding('101'));
  const binding = state.getBinding('101');
  state.registerDecisionPresentation({ presentationId: 'qid-103', namespace: 'n', requestId: 'r-103', qid: 'qid-103',
    questionGeneration: 'g1', target: 't', guildId: 'guild-1', channelId: '103', binding, keys: ['close', 'keep-open'] });
  state.recordDecisionPresentationOutcome('qid-103', 'sent', 'question-103');
  assert.equal(state.admitDecisionClick({ interactionId: 'click-103', presentationId: 'qid-103', selectedKey: 'close',
    actorId: 'operator-1', guildId: 'guild-1', channelId: '103', messageId: 'question-103', binding }).accepted, true);
  for (const carryAcceptedHuman of [false, true]) {
    assert.throws(() => state.handoffConductor({ channelId: '101', provider: 'codex', conductorId: 'conductor-101', repoKey: 'repo:alpha',
      fromNativeId: CODEX_ID, fromGeneration: 1, nativeId: SUCCESSOR_ID, workspace: dir, handoffId: `handoff-${carryAcceptedHuman}`,
      intakeCutoff: '200', carryAcceptedHuman }), /cannot handoff while work is unresolved/);
  }
  assert.equal(state.getBinding('101').nativeId, CODEX_ID);
});

// The pass that follows a thread's recovery. It starts decision recovery and delivers held messages, in either order.
async function reconcile(g, channelIds) {
  await g.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds });
  await g.gateway.consumer.waitForNativeWork();
}

// Keeps decision recovery waiting until released, so the pass for held messages reaches the answer first.
function holdDecisionRecovery(g) {
  const recover = g.gateway.decisionConsumer.recover;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  g.gateway.decisionConsumer.recover = async (...args) => { await gate; return recover(...args); };
  return release;
}

async function heldClick(f, g, presentation, id, selectedIndex = 0) {
  assert.equal((await g.gateway.handleInteraction(click(presentation, id, selectedIndex), signal())).accepted, true);
  assert.equal(f.state.getMessage(id).state, 'accepted');
}

test('D1 a click in a thread still recovering records its answer at once and settles when the pass for held messages delivers it', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const parentId = '601';
  const g = gateway(f, { answers: { [parentId]: [message => {
    recordNativeAcknowledgment(f.state, { provider: message.provider, nativeId: message.nativeId,
      generation: message.generation, messageId: message.id });
    return { status: 'submitted' };
  }] } });
  await heldClick(f, g, presentation, 'recovering-click');
  assert.deepEqual(g.callbacks, [{ type: 6 }]);
  assert.equal(f.state.getMessage('recovering-click').decisionResult.answer, 'close');
  assert.deepEqual(g.edits.map(edit => [edit.channelId, edit.payload.embeds]), [['5553', [{ description: 'close' }]]]);
  assert.deepEqual([g.dispatches, f.state.listDecisionPendingWork().map(pending => pending.interactionId)], [[], ['recovering-click']]);

  assert.equal(f.state.acceptDiscordMessage({
    id: parentId, channelId: 'channel', guildId: 'guild', authorId: OPERATOR_ID, content: 'parent message', isBot: false
  }, { ready: true }).accepted, true);
  await g.gateway.consumer.handleStoredMessage(f.state.getMessage(parentId), signal(), { handoff: true });
  await g.gateway.consumer.waitForNativeWork();
  assert.deepEqual(g.dispatches.map(message => message.id), [parentId]);
  assert.equal(f.state.getMessage('recovering-click').state, 'accepted');

  f.state.markThreadBoundary('5553', 'ready');
  const release = holdDecisionRecovery(g);
  try {
    await reconcile(g, ['channel', '5553']);
    assert.deepEqual(g.dispatches.map(message => [message.id, message.deliveryChannelId]),
      [[parentId, 'channel'], ['recovering-click', '5553']]);
    assert.equal(f.state.getDecisionClick('recovering-click').state, 'terminal');
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  } finally {
    release();
  }
  await g.gateway.decisionRecoveryPromise;
  assert.equal(g.dispatches.filter(message => message.id === 'recovering-click').length, 1);
});

test('D1 two sessions that each hold a thread click are both settled by one reconciliation', { timeout: 30000 }, async t => {
  const f = fixture(t);
  bindReady(f.state, path.join(f.dir, 'other'), 'channel-2', OTHER_NATIVE_ID);
  enroll(f.state, '5553', 'channel', false);
  enroll(f.state, '5554', 'channel-2', false);
  const first = await present(f, { threadId: '5553' });
  const second = await present(f, { requestId: 'second-session', channelId: 'channel-2', nativeId: OTHER_NATIVE_ID, threadId: '5554' });
  const g = gateway(f);
  await heldClick(f, g, first, 'first-click');
  await heldClick(f, g, second, 'second-click');

  f.state.markThreadBoundary('5553', 'ready');
  f.state.markThreadBoundary('5554', 'ready');
  const release = holdDecisionRecovery(g);
  try {
    await reconcile(g, ['channel', '5553', 'channel-2', '5554']);
    assert.deepEqual(g.dispatches.map(message => message.id).sort(), ['first-click', 'second-click']);
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  } finally {
    release();
  }
  await g.gateway.decisionRecoveryPromise;
  assert.equal(g.dispatches.length, 2);
});

test('D1 a held thread click settles when a decision recovery is already running as the reconciliation starts', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const g = gateway(f);
  await heldClick(f, g, presentation, 'busy-click');
  f.state.markThreadBoundary('5553', 'ready');
  const release = holdDecisionRecovery(g);
  const running = g.gateway.startDecisionRecovery(signal(), null);
  try {
    await reconcile(g, ['channel', '5553']);
    assert.deepEqual(g.dispatches.map(message => message.id), ['busy-click']);
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  } finally {
    release();
  }
  await running;
  assert.equal(g.dispatches.length, 1);
});

test('D1 a held answer the session keeps refusing until its retries end settles its click', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const refusal = () => ({ status: 'not_submitted', refusal: { status: 409, limit: 2 }, error: new Error('Claude channel rejected event: 409') });
  const g = gateway(f, { answers: { 'refused-click': [refusal(), refusal()] } });
  await heldClick(f, g, presentation, 'refused-click');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    f.state.markThreadBoundary('5553', 'ready');
    await reconcile(g, ['channel', '5553']);
    assert.equal(f.state.getMessage('refused-click').state, 'accepted');
    for (let tick = 0; f.state.getMessage('refused-click').state !== 'dispatch_failed'; tick += 1) {
      assert.ok(tick < 400, 'the retry timer never ended the answer');
      t.mock.timers.tick(250);
      await new Promise(resolve => setImmediate(resolve));
    }
    await g.gateway.consumer.waitForNativeWork();
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(g.dispatches.length, 2);
  assert.deepEqual([f.state.getDecisionClick('refused-click').state, f.state.getDecisionClick('refused-click').nativeReturn.outcome],
    ['terminal', 'rejected']);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

// The session writes its reply while the hand-off call is still out, which moves the answer straight to reply_ready.
const replyFirst = (f, then) => message => {
  f.state.recordNativeReply({ provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation, text: 'done' });
  return then;
};

test('D1 a main channel click whose session replies before the hand-off returns settles', { timeout: 30000 }, async t => {
  for (const [id, returned] of [['reply-then-submitted', { status: 'submitted' }], ['reply-then-uncertain', { status: 'uncertain', error: new Error('lost') }]]) {
    const f = fixture(t);
    const presentation = await present(f);
    const g = gateway(f, { answers: { [id]: [replyFirst(f, returned)] } });
    assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
    assert.ok(['reply_ready', 'replying', 'replied'].includes(f.state.getMessage(id).state), `${id}: ${f.state.getMessage(id).state}`);
    assert.deepEqual([f.state.getDecisionClick(id).state, f.state.listDecisionPendingWork()], ['terminal', []], id);
  }
});

test('D1 a thread click whose session replies before the pass for held messages finishes the hand-off settles', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const g = gateway(f, { answers: { 'thread-reply-first': [replyFirst(f, { status: 'submitted' })] } });
  await heldClick(f, g, presentation, 'thread-reply-first');
  f.state.markThreadBoundary('5553', 'ready');
  const release = holdDecisionRecovery(g);
  try {
    await reconcile(g, ['channel', '5553']);
    assert.deepEqual(g.dispatches.map(message => message.id), ['thread-reply-first']);
    assert.deepEqual([f.state.getDecisionClick('thread-reply-first').state, f.state.listDecisionPendingWork()], ['terminal', []]);
  } finally {
    release();
  }
});

test('restart settles an acknowledged answer before decision recovery', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const before = gateway(f);
  await heldClick(f, before, presentation, 'acknowledged-at-restart');
  f.state.markThreadBoundary('5553', 'ready');
  assert.equal(f.state.claimDispatch('acknowledged-at-restart').claimed, true);
  f.state.receipt('acknowledged-at-restart', NATIVE_ACK_RECEIPT, { provider: 'codex', nativeId: NATIVE_ID, generation: 1, source: 'native-ack' });
  await before.gateway.stop();
  f.gateways.length = 0;
  f.state.close();

  f.state = new SurfaceState(f.db);
  f.state.recoverAfterRestart();
  assert.equal(f.state.getMessage('acknowledged-at-restart').state, 'submitted');
  const settled = f.state.getDecisionClick('acknowledged-at-restart');
  assert.deepEqual([settled.state, settled.nativeReturn.outcome], ['terminal', 'submitted']);
  const after = gateway(f);
  await after.gateway.startDecisionRecovery(signal(), null);
  assert.deepEqual([f.state.getDecisionClick('acknowledged-at-restart').state, f.state.listDecisionPendingWork()], ['terminal', []]);
  assert.deepEqual(after.dispatches, []);
});

const ownerIdentity = messageId => ({ messageId, provider: 'codex', nativeId: NATIVE_ID, generation: 1 });

const acknowledgmentAndReplyTransitions = [
  ['claim finds an acknowledgment', 'submitted', (state, id) => {
    state.receipt(id, NATIVE_ACK_RECEIPT, { ...ownerIdentity(id), source: 'native-ack' });
    const claim = state.claimDispatch(id);
    assert.deepEqual([claim.claimed, claim.reason], [false, 'native-already-acknowledged']);
  }],
  ['an explicit acknowledgment', 'submitted', (state, id) => {
    assert.equal(state.claimDispatch(id).claimed, true);
    assert.equal(recordNativeAcknowledgment(state, ownerIdentity(id)).recorded, true);
  }],
  ['an empty native reply', 'replied', (state, id) => {
    assert.equal(state.claimDispatch(id).claimed, true);
    state.recordNativeReply({ ...ownerIdentity(id), text: '', parts: [] });
  }],
  ['a native reply with content', 'reply_ready', (state, id) => {
    assert.equal(state.claimDispatch(id).claimed, true);
    state.recordNativeReply({ ...ownerIdentity(id), text: 'The answer arrived' });
  }]
];

for (const [entry, reached, transition] of acknowledgmentAndReplyTransitions) {
  test(`${entry} settles the click in the message transaction`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    const id = 'ack-or-reply';
    f.state.markThreadBoundary(THREAD, 'pending');
    await heldClick(f, gateway(f), presentation, id);
    f.state.markThreadBoundary(THREAD, 'ready');
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, null);

    transition(f.state, id);
    assert.equal(f.state.getMessage(id).state, reached);
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  });
}

for (const reconcileSent of [false, true]) {
  const entry = reconcileSent ? 'sent reply reconciliation' : 'reply failure';
  test(`${entry} settles a click left owed by an older release`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    const id = 'legacy-reply';
    f.state.markThreadBoundary(THREAD, 'pending');
    await heldClick(f, gateway(f), presentation, id);
    f.state.markThreadBoundary(THREAD, 'ready');
    assert.equal(f.state.claimDispatch(id).claimed, true);
    f.state.recordNativeReply({ ...ownerIdentity(id), text: 'The answer arrived' });
    f.state.beginReply(id);
    if (reconcileSent) f.state.markReplyFailure(id, new Error('post response lost'), true, 0);

    // Older releases could advance the message and its reply part without writing the click outcome.
    assert.equal(f.state.db.prepare("DELETE FROM receipts WHERE kind=? AND json_extract(detail, '$.interactionId')=?")
      .run(DECISION_RECEIPT_KINDS.NATIVE_OUTCOME, id).changes, 1);
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, null);

    const message = reconcileSent
      ? f.state.reconcileReplyDelivery(id, 'sent', { partIndex: 0, replyMessageId: 'observed-post' })
      : f.state.markReplyFailure(id, new Error('post failed'), false, 0);
    assert.equal(message.state, reconcileSent ? 'replied' : 'reply_failed');
    assert.equal(f.state.listReplyParts(id)[0].state, reconcileSent ? 'sent' : 'failed');
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  });
}

test('confirming submission through recover settles the click before the CLI returns', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f);
  const id = 'resolved-submitted';
  const g = gateway(f, { answers: { [id]: [{ status: 'uncertain', error: new Error('lost') }] } });
  assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
  assert.equal(f.state.getMessage(id).state, 'uncertain');
  assert.equal(f.state.getDecisionClick(id).state, 'native_return_pending');
  assert.throws(() => f.state.reconcileUncertain(id, 'failed'), /delivery is still uncertain/);
  let woke = false;
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key],
    openState: () => ({ state: new SurfaceState(f.db) }),
    GATEWAY_CAPABILITIES: { ordinaryBindWake: 'ordinary-bind-wake' },
    gatewayProcessStatus: () => ({ state: 'running', pid: 42, capabilities: ['ordinary-bind-wake'] }),
    print: message => {
      assert.equal(message.state, 'submitted');
      assert.equal(woke, true);
    },
    requestGatewayRecovery: () => {
      assert.equal(f.state.getDecisionClick(id).state, 'terminal');
      woke = true;
      return { requested: true };
    }
  });
  recover({ 'message-id': id, resolution: 'submitted' });
  const settled = f.state.getDecisionClick(id);
  assert.deepEqual([settled.state, settled.nativeReturn.outcome, f.state.listDecisionPendingWork()], ['terminal', 'submitted', []]);
  assert.equal(g.dispatches.length, 1);
});

test('deleting a thread settles its undelivered answer and posts one parent notice', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  const id = 'deleted-owed-answer';
  await heldClick(f, g, presentation, id);
  g.gateway.retireDeletedThread(THREAD);
  assert.equal(f.state.getMessage(id).state, 'reply_failed');
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'rejected');
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  await Promise.all([...g.gateway.inFlight]);
  await reconcile(g, ['channel']);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices.map(notice => notice.channelId), ['channel']);
  assert.equal(g.notices[0].content, deliveryDetail('not_delivered'));
  assert.deepEqual(g.dispatches, []);
  await g.gateway.stop();
  f.state.close();
  f.state = new SurfaceState(f.db);
  f.state.recoverAfterRestart();
  const restarted = gateway(f);
  for (let pass = 0; pass < 2; pass += 1) {
    await reconcile(restarted, ['channel', THREAD]);
    await Promise.all([...restarted.gateway.inFlight]);
  }
  assert.deepEqual(restarted.notices, []);
  assert.equal((await cliResult(t, f, 'status', '--message-id', id)).answerDelivery.outcome, 'not_delivered');
});

test('W1 the delete event settles a held click even while its button edit is in flight', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const editing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const g = gateway(f, { editsWaitFor: {
    then(resolve) {
      editing.resolve();
      return release.promise.then(resolve);
    }
  } });
  const id = 'deleted-during-edit';
  const clicking = g.gateway.handleInteraction(click(presentation, id, 0), signal());
  try {
    await Promise.race([editing.promise, clicking.then(() => assert.fail('the edit never started'))]);
    assert.equal(f.state.getMessage(id).state, 'accepted');
    assert.deepEqual(f.state.listDecisionPendingWork().map(work => work.interactionId), [id]);

    g.gateway.boundThreadDelete({ id: THREAD });
    assert.equal(f.state.getMessage(id).state, 'reply_failed');
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'rejected');
    assert.deepEqual(f.state.listDecisionPendingWork().map(work => work.interactionId), []);
    assert.equal(f.state.getDecisionClick(id).projectionOutcome, 'unknown');
    assert.deepEqual(g.dispatches, []);
  } finally {
    release.resolve();
    await clicking;
  }
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  assert.equal(f.state.getDecisionClick(id).projectionOutcome, 'unknown');
  assert.deepEqual(g.notices.map(notice => notice.channelId), ['channel']);
  assert.deepEqual(g.dispatches, []);
});

test('marking an accepted answer not executed settles the click in the custody transaction', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  const id = 'not-executed-answer';
  await heldClick(f, g, presentation, id);
  const done = f.state.reconcileAcceptedNotExecuted({ messageId: id, nativeId: NATIVE_ID, generation: 1, evidenceScope: 'no attempt or reply' });
  assert.equal(done.message.state, 'rejected');
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'rejected');
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  assert.deepEqual(g.dispatches, []);
});

for (const [previous, next] of [['not_submitted', 'submitted'], ['in_flight', 'rejected']]) {
  test(`recovers a legacy ${previous} click as ${next}`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    const id = `legacy-${previous}`;
    const uncertain = previous === 'in_flight';
    const g = gateway(f, { answers: { [id]: [uncertain
      ? { status: 'uncertain', error: new Error('lost') }
      : { status: 'not_submitted', error: new Error('not accepted') }] } });
    assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
    assert.equal(f.state.getMessage(id).state, uncertain ? 'uncertain' : 'accepted');
    // The old decision consumer recorded this outcome after dispatch returned.
    assert.equal(f.state.recordDecisionNativeReturnOutcome(id, previous).accepted, true);
    if (uncertain) {
      // An old failed resolution kept the error and recorded this receipt.
      f.state.transaction(() => {
        f.state.db.prepare("UPDATE messages SET state='dispatch_failed' WHERE discord_id=?").run(id);
        f.state.receipt(id, 'uncertain-reconciled-failed', {});
      });
    }
    await g.gateway.stop();
    f.gateways.length = 0;
    f.state.close();
    f.state = new SurfaceState(f.db);
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, previous);
    const after = gateway(f);
    await after.gateway.startDecisionRecovery(signal(), null);
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, next);
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
    assert.equal(after.dispatches.length, uncertain ? 0 : 1);
  });
}

test('only proven answer outcomes can complete legacy outcomes beyond the public transition rule', () => {
  const outcomes = ['not_submitted', 'in_flight', 'submitted', 'rejected', 'unknown'];
  for (const previous of outcomes) {
    for (const outcome of outcomes) {
      const f = decisionFixture();
      try {
        const id = 'interaction-1';
        const { state } = f;
        presented(state);
        assert.equal(state.admitDecisionClick(decisionClick(state)).accepted, true);
        assert.equal(state.importDecisionWinner(id, materializedWinner()).accepted, true);
        assert.equal(state.recordDecisionNativeReturnOutcome(id, previous).accepted, true);
        const result = state.recordDecisionNativeReturnOutcome(id, outcome);
        const allowedPublicly = previous === 'in_flight' && outcome === 'submitted';
        assert.equal(result.accepted, allowedPublicly, `public transition ${previous} to ${outcome}`);
        assert.equal(result.duplicate === true, previous === outcome);
        assert.equal(result.click.nativeReturn.outcome, allowedPublicly ? outcome : previous);

        if (!['submitted', 'rejected'].includes(outcome) || allowedPublicly) continue;
        assert.equal(state.claimDispatch(id).claimed, true);
        if (outcome === 'submitted') state.markSubmitted(id);
        else state.markDispatchFailed(id, new Error('refused'));
        const canSettle = previous === 'not_submitted' || previous === 'in_flight';
        assert.equal(state.getDecisionClick(id).nativeReturn.outcome, canSettle ? outcome : previous,
          `message evidence ${previous} to ${outcome}`);
      } finally {
        closeFixture(f);
      }
    }
  }
});

function deliveryDetail(outcome) {
  const sentences = {
    delivered: 'The session received your recorded answer.',
    not_delivered: 'The session did not receive your recorded answer.',
    unknown: 'Your recorded answer may or may not have reached the session. Check the session before answering again.'
  };
  return `Discord thread ${THREAD} was deleted. ${sentences[outcome]}`;
}

async function cliResult(t, f, ...args) {
  const argv = process.argv;
  const output = [];
  const stdout = t.mock.method(process.stdout, 'write', chunk => { output.push(String(chunk)); return true; });
  try {
    process.argv = [...argv.slice(0, 2), ...args, '--state-dir', f.dir, '--db', f.db];
    await require('../src/cli').main();
    return JSON.parse(output.join(''));
  } finally {
    process.argv = argv;
    stdout.mock.restore();
  }
}

async function assertDeletedDelivery(t, f, id, handOff, outcome) {
  const status = await cliResult(t, f, 'status', '--message-id', id);
  assert.equal(status.state, 'reply_failed');
  assert.equal(status.replyMessageId, null);
  assert.deepEqual(status.answerDelivery, { threadId: THREAD, outcome, detail: deliveryDetail(outcome) });
  assert.deepEqual(f.state.statusHistory().messages.find(message => message.id === id).answerDelivery, status.answerDelivery);
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, handOff);
  assert.equal(f.state.getDecisionClick(id).state, 'terminal');
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
}

async function claimThreadAnswer(t, id, f = fixture(t)) {
  const g = gateway(f);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  return { f, g };
}

for (const previous of ['dispatching', 'uncertain']) {
  for (const timing of ['before event', 'during retirement', 'after retirement', 'after reopen']) {
    test(`696 late accept ${timing} from ${previous}`, { timeout: 30000 }, async t => {
      const id = 'late-accept-order';
      const { f, g } = await claimThreadAnswer(t, id);
      let peer = new SurfaceState(f.db);
      t.after(() => peer.close());
      if (previous === 'uncertain') peer.recoverAfterRestart();
      if (timing === 'before event') f.state.markSubmitted(id);
      if (timing === 'during retirement') {
        const retire = peer.retireDeletedThread.bind(peer);
        peer.retireDeletedThread = threadId => {
          f.state.markSubmitted(id);
          return retire(threadId);
        };
      }
      g.gateway.state = peer;
      g.gateway.boundThreadDelete({ id: THREAD });
      g.gateway.state = f.state;
      if (timing === 'after reopen') {
        peer.close();
        peer = new SurfaceState(f.db);
        peer.recoverAfterRestart();
      }
      if (timing.startsWith('after')) f.state.markSubmitted(id);
      await Promise.all([...g.gateway.inFlight]);
      await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
      assert.deepEqual(g.dispatches, []);
      assert.equal(g.notices.length, 1);
    });
  }
}

test('696 late accept during retirement uses a single store', { timeout: 30000 }, async t => {
  const id = 'late-accept-single-store';
  const { f, g } = await claimThreadAnswer(t, id);
  f.state.recoverAfterRestart();
  const retire = f.state.retireDeletedThread.bind(f.state);
  f.state.retireDeletedThread = threadId => {
    f.state.markSubmitted(id);
    return retire(threadId);
  };
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
  assert.deepEqual(g.dispatches, []);
  assert.equal(g.notices.length, 1);
});

test('696 late accept from an exited process survives until deletion', { timeout: 30000 }, async t => {
  const id = 'late-accept-process-exit';
  const { f, g } = await claimThreadAnswer(t, id);
  const child = path.join(f.dir, '696-accept-child.cjs');
  fs.writeFileSync(child, `
    setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS}).unref();
    const { SurfaceState } = require(${JSON.stringify(require.resolve('../src/state'))});
    const state = new SurfaceState(process.argv[2]);
    state.recoverAfterRestart();
    process.stdout.write(state.markSubmitted(process.argv[3]).state);
    state.close();
  `);
  const completed = spawnSync(process.execPath, [child, f.db, id], { encoding: 'utf8' });
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.stdout, 'uncertain');
  await g.gateway.stop();
  f.state.close();
  f.state = new SurfaceState(f.db);
  const after = gateway(f);
  after.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...after.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
  assert.deepEqual(after.dispatches, []);
  assert.equal(after.notices.length, 1);
});

test('696 a late accept after not_submitted recovery confirms delivery on deletion', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'recovered-before-accept';
  const presentation = await present(f, { threadId: THREAD });
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');

  const started = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const dispatches = [];
  const delivery = dispatchAndObserve(f.state, id, { codex: { dispatch(message) {
    dispatches.push(message.id);
    started.resolve();
    return accepted.promise;
  } } }, { signal: signal() });
  await started.promise;
  try {
    f.state.recoverAfterRestart();
    assert.equal(f.state.getMessage(id).state, 'uncertain');
    await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
    assert.equal(f.state.getMessage(id).state, 'accepted');
  } finally {
    accepted.resolve({ status: 'submitted' });
    await delivery;
  }
  assert.equal(f.state.getMessage(id).state, 'accepted');
  assert.deepEqual(g.notices, []);
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
  assert.deepEqual(dispatches, [id]);
  assert.deepEqual(g.dispatches, []);
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('delivered')]);
});

test('696 an accept after not_submitted recovery survives the accepting process', { timeout: 30000 }, async t => {
  const id = 'recovered-accept-process-exit';
  const { f, g } = await claimThreadAnswer(t, id);
  f.state.recoverAfterRestart();
  await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
  const child = path.join(f.dir, '696-recovered-accept-child.cjs');
  fs.writeFileSync(child, `
    setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS}).unref();
    const { SurfaceState } = require(${JSON.stringify(require.resolve('../src/state'))});
    const state = new SurfaceState(process.argv[2]);
    try {
      process.stdout.write(state.markSubmitted(process.argv[3]).state);
    } finally {
      state.close();
    }
  `);
  const completed = spawnSync(process.execPath, [child, f.db, id], { encoding: 'utf8' });
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.stdout, 'accepted');
  assert.deepEqual(g.notices, []);
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
  assert.deepEqual(g.dispatches, []);
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('delivered')]);
});

for (const [field, json, type] of [
  ['generation', 'true', 'true'],
  ['generation', '"1"', 'text'],
  ['generation', '1.0', 'real'],
  ['generation', 'null', 'null'],
  ['nativeId', '1', 'integer'],
  ['provider', '1', 'integer']
]) {
  test(`696 ignores late accept evidence with ${field} of JSON type ${type}`, { timeout: 30000 }, async t => {
    const id = 'invalid-late-evidence';
    const { f, g } = await claimThreadAnswer(t, id);
    f.state.markUncertain(id, 'lost response');
    f.state.receipt(id, LATE_DECISION_ACCEPT, ownerIdentity(id));
    const fieldPath = `$.${field}`;
    const inserted = f.state.db.prepare(`UPDATE receipts SET detail=json_set(detail, ?, json(?))
      WHERE discord_id=? AND kind=? RETURNING json_type(detail, ?) AS type`)
      .get(fieldPath, json, id, LATE_DECISION_ACCEPT, fieldPath);
    assert.equal(inserted.type, type);

    g.gateway.boundThreadDelete({ id: THREAD });
    await Promise.all([...g.gateway.inFlight]);
    await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
    assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);
  });
}

test('696 ignores late accept evidence from an earlier binding generation', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'old-generation-late-evidence';
  const { channelId, workspace } = f.binding;
  const identity = { sessionId: NATIVE_ID, threadId: NATIVE_ID };
  f.state.unbind(channelId);
  const binding = f.state.rebindOrdinary(f.binding, identity, null, '100');
  f.state.recordOrdinaryPreflight(binding, { ...identity, file: path.join(workspace, 'fixture.jsonl'), workspace });
  f.state.setBindingReadiness(channelId, READINESS.READY);
  enroll(f.state, THREAD, channelId);
  f.request.generation = binding.generation;
  const { g } = await claimThreadAnswer(t, id, f);
  assert.equal(f.state.getMessage(id).generation, 2);
  f.state.markUncertain(id, 'lost response');
  f.state.receipt(id, LATE_DECISION_ACCEPT, ownerIdentity(id));

  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);
});

test('696 Gateway late accept records one private receipt on a live thread', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'late-accept-native-return';
  const presentation = await present(f, { threadId: THREAD });
  const changes = () => f.state.db.prepare('SELECT total_changes() AS count').get().count;
  const receipt = () => f.state.listReceiptsOfKind('decision-answer-late-accepted', undefined, id);
  const snapshot = () => ({
    message: f.state.getMessage(id),
    click: f.state.getDecisionClick(id),
    notices: g.notices.slice(), channels: g.fetched.slice(), dispatches: g.dispatches.slice(),
    current: f.state.statusHistory(), all: f.state.statusHistory({ all: true })
  });
  let before, writes;
  const g = gateway(f, {
    answers: { [id]: [() => {
      assert.equal(f.state.getMessage(id).state, 'dispatching');
      f.state.recoverAfterRestart();
      g.gateway.transportReady = false;
      before = snapshot();
      writes = changes();
      return { status: 'submitted' };
    }] }
  });
  assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
  await g.gateway.consumer.waitForNativeWork();
  await Promise.all([...g.gateway.inFlight]);
  assert.equal(f.state.getMessage(id).state, 'uncertain');
  assert.deepEqual(receipt().map(row => JSON.parse(row.detail)), [{ provider: 'codex', nativeId: NATIVE_ID, generation: 1 }]);
  assert.equal(changes() - writes, 1);
  assert.deepEqual(snapshot(), before);
  f.state.markSubmitted(id);
  assert.equal(changes() - writes, 1);
  assert.deepEqual(snapshot(), before);
});

test('696 an earlier accept gets one receipt after a later dispatch was accepted and replied to', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const g = gateway(f);
  const id = 'earlier-accept';
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');

  const entered = Promise.withResolvers();
  const accept = Promise.withResolvers();
  const first = dispatchAndObserve(f.state, id, { codex: { dispatch() {
    entered.resolve();
    return accept.promise;
  } } }, { signal: signal() });
  const late = () => f.state.listReceiptsOfKind(LATE_DECISION_ACCEPT, undefined, id);
  try {
    await entered.promise;
    f.state.recoverAfterRestart();
    await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
    await dispatchAndObserve(f.state, id, { codex: { dispatch: () => ({ status: 'submitted' }) } }, { signal: signal() });
    assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.SUBMITTED);
    f.state.recordNativeReply({ ...ownerIdentity(id), text: 'reply from the later dispatch' });
    f.state.beginReply(id);
    f.state.markReplySent(id, 'reply-from-later-dispatch');
    assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.REPLIED);
    assert.equal(f.state.listReceiptsOfKind('submitted', undefined, id).length, 1);
    assert.deepEqual(late(), []);
  } finally {
    accept.resolve({ status: 'submitted' });
    await first;
  }
  assert.deepEqual(late().map(({ detail }) => JSON.parse(detail)), [{ provider: 'codex', nativeId: NATIVE_ID, generation: 1 }]);
  const receipts = late();
  f.state.markSubmitted(id);
  assert.deepEqual(late(), receipts);
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.REPLIED);
});

test('696 late accept writes no evidence for an ordinary message or an agent request', t => {
  const { state, dir } = fixture(t);
  const ordinaryId = '105';
  assert.equal(state.acceptDiscordMessage({ id: ordinaryId, channelId: 'channel', guildId: 'guild',
    authorId: OPERATOR_ID, content: 'Message', isBot: false }, { ready: true }).accepted, true);
  assert.equal(state.claimDispatch(ordinaryId).claimed, true);
  state.markUncertain(ordinaryId, 'lost response');

  const agentState = new SurfaceState(path.join(dir, 'agent.sqlite'));
  t.after(() => agentState.close());
  agentState.setConfig({ operatorId: '900', guildId: agentTarget.guildId, secretFile: path.join(dir, 'discord.secret') });
  agentState.bind({ ...agentTarget, workspace: dir, endpoint: path.join(dir, 'agent.sock') }, { intakeCutoff: '100' });
  const destination = enrollChild(agentState, agentTarget, '103', null);
  const requestId = '1001';
  const request = encodeAgentMessage({ ...agentPacket, target: destination }, agentToken);
  assert.equal(agentState.acceptDiscordMessage({ id: requestId, guildId: destination.guildId, channelId: destination.channelId,
    authorId: '901', isBot: true, attachments: [], content: request }, { agentToken }).accepted, true);
  assert.equal(agentState.getMessage(requestId).agentMessage.kind, 'request');
  assert.equal(agentState.claimDispatch(requestId).claimed, true);
  agentState.markUncertain(requestId, 'lost response');

  for (const [store, id] of [[state, ordinaryId], [agentState, requestId]]) {
    const changes = () => store.db.prepare('SELECT total_changes() AS count').get().count;
    const before = changes();
    assert.equal(store.markSubmitted(id).state, 'uncertain');
    assert.equal(changes(), before);
  }
});

test('696 reply_not_sent refuses a deleted answer and preserves confirmed delivery', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'deleted-answer-recovery';
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, await present(f, { threadId: THREAD }), id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markSubmitted(id);
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');

  const deadline = path.join(f.dir, 'recover-deadline.cjs');
  fs.writeFileSync(deadline, `setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS}).unref();\n`);
  const { status, stderr } = spawnSync(process.execPath, [
    '--require', deadline,
    path.join(__dirname, '../src/cli.js'), 'recover', '--state-dir', f.dir, '--db', f.db,
    '--message-id', id, '--resolution', 'reply_not_sent'
  ], { encoding: 'utf8' });
  const after = await cliResult(t, f, 'status', '--message-id', id);
  assert.deepEqual([status, stderr.trim(), after.answerDelivery?.outcome],
    [1, `discord-surface: ${deliveryDetail('delivered')}`, 'delivered']);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
});

test('696 every message recovery resolution preserves each deleted answer outcome', { timeout: 30000 }, async t => {
  const resolutionArgs = {
    submitted: [],
    not_submitted: [],
    [HOLD_RELEASE.resolution]: [],
    failed: [],
    not_executed: ['--native-id', NATIVE_ID, '--generation', '1', '--evidence-scope', 'fixture'],
    resend_refused: ['--dispatch-number', '2'],
    reply_sent: ['--part-index', '0', '--reply-message-id', '12345'],
    reply_not_sent: []
  };
  const resolutions = [...Object.values(MESSAGE_RECOVERY_RESOLUTIONS), HOLD_RELEASE.resolution];
  assert.deepEqual(Object.keys(resolutionArgs).sort(), resolutions.slice().sort());

  for (const [handOff, outcome] of [['submitted', 'delivered'], ['rejected', 'not_delivered'], ['unknown', 'unknown']]) {
    await t.test(outcome, async t => {
      const f = fixture(t);
      const id = 'deleted-recovery-matrix';
      const g = gateway(f);
      f.state.markThreadBoundary(THREAD, 'pending');
      await heldClick(f, g, await present(f, { threadId: THREAD }), id);
      f.state.markThreadBoundary(THREAD, 'ready');
      if (handOff !== 'rejected') assert.equal(f.state.claimDispatch(id).claimed, true);
      if (handOff === 'submitted') {
        f.state.markSubmitted(id);
        f.state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: NATIVE_ID, generation: 1, text: 'recorded reply' });
      }
      g.gateway.boundThreadDelete({ id: THREAD });
      await Promise.all([...g.gateway.inFlight]);
      await assertDeletedDelivery(t, f, id, handOff, outcome);
      const before = f.state.listReceipts();

      for (const resolution of resolutions) {
        await assert.rejects(cliResult(t, f, 'recover', '--message-id', id, '--resolution', resolution,
          ...resolutionArgs[resolution]), { message: deliveryDetail(outcome) }, resolution);
        await assertDeletedDelivery(t, f, id, handOff, outcome);
      }
      assert.deepEqual(f.state.listReceipts(), before);
      await cliResult(t, f, 'recover');
      await assertDeletedDelivery(t, f, id, handOff, outcome);
    });
  }
});

test('696 a failed parent notice retry uses later delivery evidence once', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'deleted-updated-notice';
  const g = gateway(f);
  const fetchChannel = g.gateway.client.channels.fetch.bind(g.gateway.client.channels);
  const attempts = [];
  g.gateway.client.channels.fetch = async channelId => {
    const channel = await fetchChannel(channelId);
    if (channelId !== 'channel') return channel;
    return { ...channel, async send(payload) {
      attempts.push(payload.content);
      if (attempts.length === 1) throw new Error('fixture post failed');
      return channel.send(payload);
    } };
  };

  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, await present(f, { threadId: THREAD }), id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(attempts, [deliveryDetail('unknown')]);
  assert.deepEqual(g.notices, []);

  f.state.markSubmitted(id);
  const due = Date.now() + 2 * 86_400_000;
  t.mock.method(Date, 'now', () => due);
  for (let pass = 0; pass < 2; pass++) {
    await reconcile(g, ['channel', THREAD]);
    await Promise.all([...g.gateway.inFlight]);
  }
  assert.deepEqual(attempts, [deliveryDetail('unknown'), deliveryDetail('delivered')]);
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('delivered')]);
  await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
});

const nativeRefusal = { status: 'not_submitted', refused: true, error: new Error('listener refused') };

for (const [previousState, result, handOff, outcome, priorAccept = false] of [
  ['dispatching', { status: 'submitted' }, 'submitted', 'delivered'],
  ['uncertain', { status: 'submitted' }, 'submitted', 'delivered'],
  ['dispatching', nativeRefusal, 'rejected', 'not_delivered'],
  ['uncertain', nativeRefusal, 'unknown', 'unknown'],
  ['uncertain', nativeRefusal, 'submitted', 'delivered', true],
  ['dispatching', { status: 'uncertain', error: new Error('listener response lost') }, 'unknown', 'unknown']
]) {
  test(`696 ${result.status} after deletion from ${previousState}${priorAccept ? ' with a recorded accept' : ''}`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    const id = 'dispatch-at-deletion';
    const releaseLookup = Promise.withResolvers();
    let atDeletion;
    const g = gateway(f, {
      beforeChannelFetch: channelId => channelId === 'channel' ? releaseLookup.promise : undefined,
      answers: { [id]: [() => {
        if (previousState === 'uncertain') f.state.markUncertain(id, 'listener response lost');
        if (priorAccept) f.state.markSubmitted(id);
        assert.equal(f.state.getMessage(id).state, previousState);
        g.gateway.retireDeletedThread(THREAD);
        atDeletion = [f.state.getMessage(id).state, f.state.getDecisionClick(id).nativeReturn.outcome];
        return result;
      }] }
    });
    const interaction = click(presentation, id, 0);
    try {
      assert.equal((await g.gateway.handleInteraction(interaction, signal())).accepted, true);
      assert.deepEqual(atDeletion, ['reply_failed', priorAccept ? 'submitted' : 'unknown']);
      await assertDeletedDelivery(t, f, id, handOff, outcome);
    } finally { releaseLookup.resolve(); }
    await Promise.all([...g.gateway.inFlight]);
    await g.gateway.handleInteraction(interaction, signal());
    await reconcile(g, ['channel', THREAD]);
    await Promise.all([...g.gateway.inFlight]);
    assert.deepEqual(g.dispatches.map(message => message.id), [id]);
    assert.deepEqual(g.notices.map(({ channelId, content, reply }) => [channelId, content, reply]),
      [['channel', deliveryDetail(outcome), undefined]]);
  });
}

test('696 a previous uncertain dispatch remains evidence after a new claim and late refusal', { timeout: 30000 }, async t => {
  const id = 'claimed-again-after-uncertainty';
  const { f, g } = await claimThreadAnswer(t, id);
  f.state.markUncertain(id, 'lost response');
  f.state.reconcileUncertain(id, 'not_submitted');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  g.gateway.boundThreadDelete({ id: THREAD });
  f.state.markDispatchFailed(id, 'listener refused');
  await Promise.all([...g.gateway.inFlight]);
  await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);
});

for (const command of ['native-ack', 'native-reply']) {
  test(`696 ${command} after deletion records only the original owner's evidence`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const id = 'late-owner-evidence';
    const presentation = await present(f, { threadId: THREAD });
    const g = gateway(f);
    f.state.markThreadBoundary(THREAD, 'pending');
    await heldClick(f, g, presentation, id);
    f.state.markThreadBoundary(THREAD, 'ready');
    assert.equal(f.state.claimDispatch(id).claimed, true);
    g.gateway.retireDeletedThread(THREAD);
    await Promise.all([...g.gateway.inFlight]);
    await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
    assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);

    const textFile = path.join(f.dir, 'reply.txt');
    fs.writeFileSync(textFile, 'private native reply');
    const invoke = (nativeId, generation) => cliResult(t, f, command, '--provider', 'codex', '--message-id', id,
      '--native-id', nativeId, '--generation', String(generation), ...(command === 'native-reply' ? ['--text-file', textFile] : []));
    await assert.rejects(invoke(OTHER_NATIVE_ID, 1), /stale/);
    await assert.rejects(invoke(NATIVE_ID, 2), /stale/);
    await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
    const reply = await invoke(NATIVE_ID, 1);
    assert.deepEqual([reply.recorded, reply.deletedThreadId, reply.detail],
      [true, THREAD, `Discord thread ${THREAD} was deleted. The answer was recorded as received.`]);
    assert.equal((await invoke(NATIVE_ID, 1)).duplicate, true);
    await assertDeletedDelivery(t, f, id, 'submitted', 'delivered');
    assert.deepEqual(f.state.listReplyParts(id), []);
    await reconcile(g, ['channel', THREAD]);
    await Promise.all([...g.gateway.inFlight]);
    assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);
  });
}

async function sendDeletedAnswerEvidence(t, f, id, evidence, nativeId = NATIVE_ID, generation = 1) {
  if (evidence === 'accept') return f.state.markSubmitted(id);
  const args = [evidence === 'acknowledgment' ? 'native-ack' : 'native-reply',
    '--provider', 'codex', '--message-id', id, '--native-id', nativeId, '--generation', String(generation)];
  if (evidence !== 'acknowledgment') {
    const file = path.join(f.dir, 'late-reply.txt');
    fs.writeFileSync(file, 'private late reply');
    args.push('--text-file', file);
    if (evidence === 'reply with attachment') args.push('--attachment-file', path.join(f.dir, 'no-staging-required.png'));
  }
  return cliResult(t, f, ...args);
}

for (const deletionFirst of [false, true]) {
  test(`734 ${deletionFirst ? 'deletion before evidence' : 'evidence before deletion'} shows late evidence in status`, { timeout: 30000 }, async t => {
    for (const [evidence, recordedState] of [['acknowledgment', 'submitted'], ['reply', 'reply_ready']]) {
      await t.test(evidence, async t => {
        const id = 'answered-around-deletion';
        const { f, g } = await claimThreadAnswer(t, id);
        f.state.markUncertain(id, 'lost dispatch response');
        await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
        const deleteThread = async () => {
          g.gateway.boundThreadDelete({ id: THREAD });
          await Promise.all([...g.gateway.inFlight]);
        };

        if (deletionFirst) {
          await deleteThread();
          const before = await cliResult(t, f, 'status', '--message-id', id);
          assert.equal(before.lateNativeEvidence, undefined);
        }
        const result = await sendDeletedAnswerEvidence(t, f, id, evidence).catch(error => ({ refusal: error.message }));
        assert.deepEqual([result.recorded, result.refusal], [true, undefined]);
        assert.equal(f.state.getMessage(id).state, deletionFirst ? 'reply_failed' : recordedState);
        if (!deletionFirst) await deleteThread();

        const status = await cliResult(t, f, 'status', '--message-id', id);
        assert.deepEqual([status.state, status.answerDelivery?.outcome, f.state.getDecisionClick(id).nativeReturn.outcome],
          ['reply_failed', 'delivered', 'submitted']);
        assert.deepEqual(status.lateNativeEvidence, { resolution: 'not_submitted', evidence });
        assert.deepEqual(g.dispatches, []);
        assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail(deletionFirst ? 'unknown' : 'delivered')]);
      });
    }
  });
}

const declinedClaimedAnswers = [
  ['dispatch_failed', (_t, f, id) => f.state.markDispatchFailed(id, 'refused').state],
  ['rejected after confirmed refusal', (_t, f, id) => {
    f.state.markNotSubmitted(id, new Error('Claude channel rejected event: 409'));
    return f.state.reconcileAcceptedNotExecuted({ ...ownerIdentity(id), evidenceScope: 'listener refused the only attempt' }).message.state;
  }]
];

const ownerEvidence = ['acknowledgment', 'reply'];
const claimedAnswerBeforeDeletion = [
  ['accepted after not_submitted recovery', async (t, f, id) => {
    f.state.markUncertain(id, 'lost dispatch response');
    await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_submitted');
    return MESSAGE_STATES.ACCEPTED;
  }, [...ownerEvidence, 'reply with attachment']],
  ['accepted after listener refusal', (_t, f, id) => {
    f.state.markNotSubmitted(id, new Error('Claude channel rejected event: 409'));
    return MESSAGE_STATES.ACCEPTED;
  }, ownerEvidence],
  ['uncertain', (_t, f, id) => f.state.markUncertain(id, new Error('lost response')).state, ownerEvidence],
  ['submitted', (_t, f, id) => f.state.markSubmitted(id).state, ownerEvidence],
  ...declinedClaimedAnswers,
  ...[MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLYING, MESSAGE_STATES.REPLY_UNKNOWN,
    MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLY_FAILED].map(previous => [previous, (_t, f, id) => {
    f.state.markSubmitted(id);
    f.state.recordNativeReply({ ...ownerIdentity(id), text: 'original reply' });
    if (previous === MESSAGE_STATES.REPLY_READY) return f.state.getMessage(id).state;
    f.state.beginReply(id);
    if (previous === MESSAGE_STATES.REPLYING) return f.state.getMessage(id).state;
    if (previous === MESSAGE_STATES.REPLIED) return f.state.markReplySent(id, 'original-reply-id').state;
    return f.state.markReplyFailure(id, 'Discord did not confirm the reply', previous === MESSAGE_STATES.REPLY_UNKNOWN).state;
  }, [MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLY_FAILED].includes(previous) ? ['accept', ...ownerEvidence] : ownerEvidence])
];

for (const [previous, reachState, evidenceKinds = ['accept', ...ownerEvidence]] of claimedAnswerBeforeDeletion) {
  for (const evidence of evidenceKinds) {
    test(`696 late evidence ${evidence} for a claimed answer ${previous}`, { timeout: 30000 }, async t => {
      const id = 'claimed-answer';
      const { f, g } = await claimThreadAnswer(t, id);
      const previousState = await reachState(t, f, id);
      assert.equal(f.state.getMessage(id).state, previousState);
      g.gateway.retireDeletedThread(THREAD);
      await Promise.all([...g.gateway.inFlight]);
      const posted = g.notices.slice();
      const originalParts = f.state.listReplyParts(id);
      if (evidence !== 'accept') {
        await assert.rejects(sendDeletedAnswerEvidence(t, f, id, evidence, OTHER_NATIVE_ID), /stale/);
        await assert.rejects(sendDeletedAnswerEvidence(t, f, id, evidence, NATIVE_ID, 2), /stale/);
      }
      let received;
      try { received = await sendDeletedAnswerEvidence(t, f, id, evidence); }
      catch (error) { received = error.message; }
      const status = await cliResult(t, f, 'status', '--message-id', id);
      assert.deepEqual([status.answerDelivery?.outcome, f.state.getDecisionClick(id).nativeReturn.outcome],
        ['delivered', 'submitted'], typeof received === 'string' ? received : evidence);
      assert.deepEqual(status.answerDelivery, { threadId: THREAD, outcome: 'delivered', detail: deliveryDetail('delivered') });
      if (evidence !== 'accept') {
        assert.equal(received.deletedThreadId, THREAD);
        assert.equal(received.detail, `Discord thread ${THREAD} was deleted. The answer was recorded as received.`);
      }
      const receipts = f.state.listReceipts();
      const repeated = await sendDeletedAnswerEvidence(t, f, id, evidence);
      if (evidence !== 'accept') assert.equal(repeated.duplicate, true);
      f.state.markDispatchFailed(id, 'late listener refusal');
      assert.deepEqual(f.state.listReceipts(), receipts);
      assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
      assert.deepEqual(f.state.listReplyParts(id), originalParts);
      await reconcile(g, ['channel', THREAD]);
      await Promise.all([...g.gateway.inFlight]);
      assert.deepEqual(g.notices, posted);
    });
  }
}

for (const [previous, reachState] of declinedClaimedAnswers) {
  test(`696 late evidence accept before deletion of a claimed answer ${previous}`, { timeout: 30000 }, async t => {
    const id = 'late-accept-before-deletion';
    const { f, g } = await claimThreadAnswer(t, id);
    const stateBeforeDeletion = await reachState(t, f, id);
    f.state.markSubmitted(id);
    assert.equal(f.state.getMessage(id).state, stateBeforeDeletion);
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'rejected');
    g.gateway.boundThreadDelete({ id: THREAD });
    await Promise.all([...g.gateway.inFlight]);
    const status = await cliResult(t, f, 'status', '--message-id', id);
    assert.deepEqual([status.answerDelivery?.outcome, f.state.getDecisionClick(id).nativeReturn.outcome], ['delivered', 'submitted']);
    assert.equal(status.state, stateBeforeDeletion);
  });
}

test('696 late evidence cannot convert a deleted unclaimed answer into delivery', { timeout: 30000 }, async t => {
  const id = 'unclaimed-answer';
  const f = fixture(t);
  const g = gateway(f);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  g.gateway.boundThreadDelete({ id: THREAD });
  await Promise.all([...g.gateway.inFlight]);
  assert.equal(f.state.hasMessageDispatchClaim(id), false);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'acknowledgment', OTHER_NATIVE_ID), /stale/);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'acknowledgment', NATIVE_ID, 2), /stale/);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'reply', OTHER_NATIVE_ID), /stale/);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'reply', NATIVE_ID, 2), /stale/);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'acknowledgment'), /stale/);
  await assert.rejects(sendDeletedAnswerEvidence(t, f, id, 'reply'), /authorization/);
  const receipts = f.state.listReceipts();
  f.state.markSubmitted(id);
  f.state.markDispatchFailed(id, 'late listener refusal');
  assert.deepEqual(f.state.listReceipts(), receipts);
  await assertDeletedDelivery(t, f, id, 'rejected', 'not_delivered');
  assert.deepEqual(g.dispatches, []);
  assert.deepEqual(g.notices.map(({ channelId, content }) => [channelId, content]), [['channel', deliveryDetail('not_delivered')]]);
});

test('696 deletion preserves a never-dispatched not_executed answer without a parent notice', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'not-executed-before-deletion';
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, await present(f, { threadId: THREAD }), id);
  const resolved = await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'not_executed',
    '--native-id', NATIVE_ID, '--generation', '1', '--evidence-scope', 'fixture');
  assert.equal(resolved.state, 'rejected');
  assert.equal(f.state.hasMessageDispatchClaim(id), false);

  const assertStillRejected = async current => {
    await Promise.all([...current.gateway.inFlight]);
    const status = await cliResult(t, f, 'status', '--message-id', id);
    assert.deepEqual([status.state, status.answerDelivery, f.state.getDecisionClick(id).nativeReturn.outcome,
      current.notices.map(({ channelId, content }) => [channelId, content])], ['rejected', undefined, 'rejected', []]);
  };
  for (let event = 0; event < 2; event++) {
    g.gateway.boundThreadDelete({ id: THREAD });
    await assertStillRejected(g);
  }
  await g.gateway.stop();
  f.state.close();
  f.state = new SurfaceState(f.db);
  f.state.recoverAfterRestart();
  const restarted = gateway(f);
  await reconcile(restarted, ['channel', THREAD]);
  await assertStillRejected(restarted);
});

test('696 hold release retires on deletion and does not change how delivery evidence settles the answer', { timeout: 30000 }, async t => {
  for (const released of [true, false]) {
    for (const evidence of ['accept', 'acknowledgment', 'reply', null]) {
      await t.test(`${released ? 'released' : 'held'} with ${evidence ?? 'no evidence'}`, async t => {
        const id = '601';
        const laterId = '602';
        const { f, g } = await claimThreadAnswer(t, id);
        f.state.markUncertain(id, new Error('lost dispatch response'));
        const releaseRows = () => [HOLD_RELEASE.activeReceipt, HOLD_RELEASE.replyReceipt]
          .flatMap(kind => f.state.listReceiptsOfKind(kind, undefined, id));
        const hasHold = () => f.state.statusHistory().heldSessions.some(hold => hold.messageId === id);
        assert.equal(hasHold(), true);
        if (released) {
          const release = await cliResult(t, f, 'recover', '--message-id', id, '--resolution', 'hold_released');
          assert.ok(release.holdReleasedAt);
          assert.equal(releaseRows().length, 1);
          assert.equal(hasHold(), false);
        }
        g.gateway.boundThreadDelete({ id: THREAD });
        await Promise.all([...g.gateway.inFlight]);
        await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');

        if (evidence) await sendDeletedAnswerEvidence(t, f, id, evidence);
        await assertDeletedDelivery(t, f, id, evidence ? 'submitted' : 'unknown', evidence ? 'delivered' : 'unknown');
        assert.deepEqual(releaseRows(), []);
        assert.equal(hasHold(), false);
        const deletion = f.state.listReceiptsOfKind('thread-deleted-outcome', undefined, id);
        assert.deepEqual(deletion.map(({ detail }) => JSON.parse(detail)),
          [{ threadId: THREAD, parentChannelId: 'channel', previousState: 'uncertain' }]);

        assert.equal(f.state.acceptDiscordMessage({
          id: laterId, channelId: 'channel', guildId: 'guild', authorId: OPERATOR_ID, content: 'Later message', isBot: false
        }, { ready: true }).accepted, true);
        await g.gateway.consumer.handleStoredMessage(f.state.getMessage(laterId), signal(), { handoff: true });
        await g.gateway.consumer.waitForNativeWork();
        assert.deepEqual(g.dispatches.map(message => message.id), [laterId]);
        assert.equal(f.state.getMessage(laterId).state, MESSAGE_STATES.SUBMITTED);
      });
    }
  }
});

test('696 deletion and restart keep each answer independent and late accept monotonic', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const accepted = await present(f, { threadId: THREAD });
  const neverSent = await present(f, { requestId: 'never-sent', threadId: THREAD });
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, accepted, 'late-accept');
  await heldClick(f, g, neverSent, 'never-sent');
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch('late-accept').claimed, true);
  g.gateway.retireDeletedThread(THREAD);
  g.gateway.retireDeletedThread(THREAD);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices.map(({ content }) => content).sort(), [deliveryDetail('unknown'), deliveryDetail('not_delivered')].sort());
  await g.gateway.stop();
  f.state.close();
  f.state = new SurfaceState(f.db);
  f.state.recoverAfterRestart();

  f.state.markSubmitted('late-accept');
  f.state.markSubmitted('late-accept');
  f.state.markDispatchFailed('late-accept', new Error('delayed refusal'));
  assert.throws(() => recordNativeAcknowledgment(f.state, { ...ownerIdentity('late-accept'), generation: 2 }), /stale/);
  await assertDeletedDelivery(t, f, 'late-accept', 'submitted', 'delivered');
  await assertDeletedDelivery(t, f, 'never-sent', 'rejected', 'not_delivered');
  const restarted = gateway(f);
  await reconcile(restarted, ['channel', THREAD]);
  await Promise.all([...restarted.gateway.inFlight]);
  assert.deepEqual([restarted.dispatches, restarted.notices], [[], []]);
});

test('696 parent rebind refuses old-owner evidence and suppresses the parent notice', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const g = gateway(f);
  const id = 'rebound-owner';
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.retireDeletedThread(THREAD);
  assert.throws(() => f.state.unbind('channel'), /work is unresolved/);
  f.state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run('channel');

  assert.throws(() => recordNativeAcknowledgment(f.state, ownerIdentity(id)), /stale/);
  assert.throws(() => f.state.recordNativeReply({ ...ownerIdentity(id), text: 'private reply' }), /stale/);
  await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
  await reconcile(g, ['channel', THREAD]);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices, []);
});

test('696 a deletion receipt without evidence cannot confirm the answer', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const id = 'unreadable-previous-state';
  const presentation = await present(f, { threadId: THREAD });
  const g = gateway(f);
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.retireDeletedThread(THREAD);
  f.state.db.prepare("UPDATE receipts SET detail=json_remove(detail, '$.previousState') WHERE discord_id=? AND kind='thread-deleted-outcome'").run(id);

  await assertDeletedDelivery(t, f, id, 'unknown', 'unknown');
  await reconcile(g, ['channel', THREAD]);
  await Promise.all([...g.gateway.inFlight]);
  assert.deepEqual(g.notices.map(({ content }) => content), [deliveryDetail('unknown')]);
});

test('a failed click journal write rolls back the message and thread retirement', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  const id = 'retirement-write-error';
  await heldClick(f, g, presentation, id);
  const originalReceipt = f.state.receipt.bind(f.state);
  const receipt = t.mock.method(f.state, 'receipt', (messageId, kind, detail) => {
    if (kind === DECISION_RECEIPT_KINDS.NATIVE_OUTCOME) throw new Error('write refused');
    return originalReceipt(messageId, kind, detail);
  });
  assert.throws(() => f.state.retireDeletedThread(THREAD), /write refused/);
  assert.equal(f.state.getThreadEnrollment(THREAD).active, true);
  assert.equal(f.state.getMessage(id).state, 'accepted');
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, null);
  receipt.mock.restore();
  f.state.retireDeletedThread(THREAD);
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'rejected');
});

test('an unreadable choice logs the click once at the hand-off', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  const id = 'unreadable-click';
  await heldClick(f, g, presentation, id);
  f.state.markThreadBoundary(THREAD, 'ready');
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.outcome', 'corrupt') WHERE kind=?").run(DECISION_RECEIPT_KINDS.PROJECTION_OUTCOME);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try {
    assert.equal(f.state.markSubmitted(id).state, 'submitted');
    assert.equal(f.state.markSubmitted(id).state, 'submitted');
    const messages = stderr.mock.calls.map(call => String(call.arguments[0]));
    assert.equal(messages.filter(line => line.includes(id)).length, 1);
  } finally {
    stderr.mock.restore();
  }
});

async function holdAnswerForDeletion(t, id) {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  await heldClick(f, gateway(f), presentation, id);
  return f;
}

function damageAnswerAttachments(state, id) {
  state.db.prepare("UPDATE messages SET attachments='{}' WHERE discord_id=?").run(id);
}

function retireWithDiagnostics(t, state) {
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try {
    state.retireDeletedThread(THREAD);
    const first = stderr.mock.calls.map(call => String(call.arguments[0]));
    state.retireDeletedThread(THREAD);
    const repeated = stderr.mock.calls.slice(first.length).map(call => String(call.arguments[0]));
    return { first, repeated };
  } finally {
    stderr.mock.restore();
  }
}

for (const [damage, previousState, acknowledgmentGeneration, expected] of [
  ['missing origin', 'accepted', null, 'rejected'],
  ['wrong origin source', 'accepted', null, 'rejected'],
  ['mismatched native custody', 'accepted', null, 'rejected'],
  ['invalid origin shape', 'accepted', null, 'rejected'],
  ['damaged attachments', 'dispatching', null, 'unknown'],
  ['damaged attachments', 'dispatching', 2, 'unknown'],
  ['damaged attachments', 'dispatching', 1, 'submitted'],
  ['damaged attachments', 'submitted', null, 'submitted']
]) {
  test(`deletion settles ${damage} from ${previousState}, ack ${acknowledgmentGeneration}: ${expected}`, { timeout: 30000 }, async t => {
    const id = 'damaged-answer';
    const { state } = await holdAnswerForDeletion(t, id);
    if (previousState === 'dispatching') {
      state.markThreadBoundary(THREAD, 'ready');
      assert.equal(state.claimDispatch(id).claimed, true);
    } else if (previousState === 'submitted') {
      state.db.prepare("UPDATE messages SET state='submitted' WHERE discord_id=?").run(id);
    }
    if (acknowledgmentGeneration !== null) {
      state.receipt(id, NATIVE_ACK_RECEIPT, { ...ownerIdentity(id), generation: acknowledgmentGeneration, source: 'native-ack' });
    }
    if (damage === 'missing origin') {
      state.db.prepare('DELETE FROM receipts WHERE kind=? AND discord_id=?').run(INTERACTION_ORIGIN, id);
      damageAnswerAttachments(state, id);
    } else if (damage === 'wrong origin source') {
      state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.source', 'wrong') WHERE kind=? AND discord_id=?")
        .run(INTERACTION_ORIGIN, id);
      assert.equal(state.getMessage(id).decisionResult, undefined);
    } else if (damage === 'mismatched native custody') {
      state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.generation', 2) WHERE kind=? AND json_extract(detail, '$.interactionId')=?")
        .run(DECISION_RECEIPT_KINDS.NATIVE_RETURN, id);
    } else if (damage === 'invalid origin shape') {
      state.db.prepare("UPDATE receipts SET detail='[]' WHERE kind=? AND discord_id=?").run(INTERACTION_ORIGIN, id);
    } else {
      damageAnswerAttachments(state, id);
    }
    if (damage !== 'wrong origin source') assert.throws(() => state.getMessage(id));
    assert.equal(state.getDecisionClick(id).nativeReturn.outcome, null);
    const { first, repeated } = retireWithDiagnostics(t, state);
    assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
    assert.equal(state.getDecisionClick(id).nativeReturn.outcome, expected);
    assert.deepEqual(state.listDecisionPendingWork(), []);
    assert.deepEqual([first, repeated], [[], []]);
  });
}

test('deletion is quiet when a damaged answer already has a settled click', { timeout: 30000 }, async t => {
  const id = 'settled-before-deletion';
  const { state } = await holdAnswerForDeletion(t, id);
  state.markThreadBoundary(THREAD, 'ready');
  assert.equal(state.claimDispatch(id).claimed, true);
  assert.equal(state.markSubmitted(id).state, 'submitted');
  assert.equal(state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
  damageAnswerAttachments(state, id);

  const { first, repeated } = retireWithDiagnostics(t, state);
  assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
  assert.equal(state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
  assert.deepEqual(state.listDecisionPendingWork(), []);
  assert.deepEqual([first, repeated], [[], []]);
});

test('deletion ignores a damaged ordinary message with a malformed decision native return', { timeout: 30000 }, t => {
  const { state } = fixture(t);
  const id = '200';
  assert.equal(state.acceptDiscordMessage({ id, guildId: 'guild', channelId: THREAD, authorId: OPERATOR_ID,
    isBot: false, content: 'ordinary message' }).accepted, true);
  state.receipt(id, INTERACTION_ORIGIN, []);
  state.receipt(null, DECISION_RECEIPT_KINDS.NATIVE_RETURN, { interactionId: id, journal: 'unrelated' });
  damageAnswerAttachments(state, id);

  const { first, repeated } = retireWithDiagnostics(t, state);
  assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
  assert.equal(state.getDecisionClick(id), null);
  assert.equal(state.listReceipts().some(row => row.kind === DECISION_RECEIPT_KINDS.NATIVE_OUTCOME), false);
  assert.deepEqual([first, repeated], [[], []]);
});

test('deletion names an unreadable click once when its answer is also damaged', { timeout: 30000 }, async t => {
  const id = 'unreadable-click-on-deletion';
  const { state } = await holdAnswerForDeletion(t, id);
  damageAnswerAttachments(state, id);
  state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.outcome', 'corrupt') WHERE kind=?")
    .run(DECISION_RECEIPT_KINDS.PROJECTION_OUTCOME);

  const { first, repeated } = retireWithDiagnostics(t, state);
  assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
  assert.deepEqual(first, [`discord-surface: could not read decision click "${id}" while recording its answer hand-off\n`]);
  assert.deepEqual(repeated, []);
});

test('W9 deletion names an unreadable click from its callback attempt when the admission ID is missing', { timeout: 30000 }, async t => {
  const id = 'missing-admission-id';
  const { state } = await holdAnswerForDeletion(t, id);
  damageAnswerAttachments(state, id);
  state.db.prepare("UPDATE receipts SET detail=json_remove(detail, '$.interactionId') WHERE kind=? AND json_extract(detail, '$.interactionId')=?")
    .run(DECISION_RECEIPT_KINDS.CLICK, id);

  const { first, repeated } = retireWithDiagnostics(t, state);
  assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
  assert.deepEqual(first, [`discord-surface: could not read decision click "${id}" while recording its answer hand-off\n`]);
  assert.deepEqual(repeated, []);
  assert.equal(state.getDecisionClick(id), null);
  assert.equal(state.listReceipts().some(row => row.kind === DECISION_RECEIPT_KINDS.NATIVE_OUTCOME), false);
});

for (const transition of ['submission', 'deletion']) {
  test(`a readable choice without a queued hand-off logs that evidence once on ${transition}`, { timeout: 30000 }, async t => {
    const id = 'no-queued-hand-off';
    const { state } = await holdAnswerForDeletion(t, id);

    // Keep the stored native receipt readable but put it before the click in replay order.
    const select = state.db.prepare("SELECT id, kind, detail FROM receipts WHERE kind=? AND json_extract(detail, '$.interactionId')=?");
    const native = select.get(DECISION_RECEIPT_KINDS.NATIVE_RETURN, id);
    const choice = select.get(DECISION_RECEIPT_KINDS.CLICK, id);
    const replace = state.db.prepare('UPDATE receipts SET kind=?, detail=? WHERE id=?');
    state.transaction(() => {
      replace.run(native.kind, native.detail, choice.id);
      replace.run(choice.kind, choice.detail, native.id);
    });
    assert.equal(state.getDecisionClick(id).nativeReturn, null);

    const expected = [`discord-surface: decision click "${id}" has no queued answer hand-off.\n`];
    if (transition === 'deletion') {
      damageAnswerAttachments(state, id);
      const { first, repeated } = retireWithDiagnostics(t, state);
      assert.equal(state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(id).state, 'reply_failed');
      assert.deepEqual(first, expected);
      assert.deepEqual(repeated, []);
      return;
    }
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    try {
      state.markThreadBoundary(THREAD, 'ready');
      assert.equal(state.claimDispatch(id).claimed, true);
      assert.equal(state.markSubmitted(id).state, 'submitted');
      state.markSubmitted(id);
      const lines = stderr.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes(id));
      assert.deepEqual(lines, expected);
    } finally {
      stderr.mock.restore();
    }
  });
}

test('a process exit during reply posting leaves delivery unknown but settles the click', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const id = 'interrupted-reply';
  const g = gateway(f, { answers: { [id]: [{ status: 'uncertain', error: new Error('lost') }] } });
  assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
  assert.equal(f.state.getMessage(id).state, 'uncertain');
  await g.gateway.stop();
  f.gateways.length = 0;
  f.state.close();
  const child = spawnSync(process.execPath, [path.join(__dirname, 'helpers/decision-reply-interruption.cjs'), f.db, id], {
    encoding: 'utf8', timeout: 10000
  });
  f.state = new SurfaceState(f.db);
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.equal(child.stdout, 'reply post started\n');
  assert.equal(f.state.getMessage(id).state, 'replying');
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, null);
  f.state.recoverAfterRestart();
  assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
  const after = gateway(f);
  await after.gateway.startDecisionRecovery(signal(), null);
  assert.equal(f.state.getMessage(id).state, 'reply_unknown');
  assert.equal(f.state.getReadiness().unknownDelivery, 1);
  assert.deepEqual(f.state.listReplyParts(id).map(part => part.state), ['unknown']);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  assert.deepEqual([after.dispatches, after.notices], [[], []]);
});

function completeDecisionReads(prepare) {
  return prepare.mock.calls.filter(({ arguments: [sql] }) =>
    /^SELECT id, kind, detail, created_at FROM receipts WHERE kind IN \([?, ]+\) ORDER BY id$/.test(sql)).length;
}

test('recovering handed-over answers uses one complete journal read without a deletion receipt', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const ids = Array.from({ length: 3 }, (_, index) => `already-handed-over-${index}`);
  const presentations = [];
  for (const id of ids) {
    presentations.push(await present(f, { requestId: id, target: `run:${id}`, threadId: THREAD }));
  }
  f.state.markThreadBoundary(THREAD, 'pending');
  const g = gateway(f);
  for (const [index, id] of ids.entries()) await heldClick(f, g, presentations[index], id);
  f.state.markThreadBoundary(THREAD, 'ready');
  for (const id of ids) {
    assert.equal(f.state.claimDispatch(id).claimed, true);
    f.state.markUncertain(id, new Error('lost'));
    // A previous release moved the answer without settling the click.
    assert.equal(f.state.getMessage(id).state, 'uncertain');
    f.state.db.prepare("UPDATE messages SET state='submitted' WHERE discord_id=?").run(id);
    f.state.receipt(id, 'uncertain-reconciled-submitted', {});
  }
  const journalReads = t.mock.method(f.state.db, 'prepare');
  await g.gateway.startDecisionRecovery(signal(), null);
  assert.equal(completeDecisionReads(journalReads), 1, 'complete journal reads');
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  assert.deepEqual(ids.map(id => f.state.getDecisionClick(id).nativeReturn.outcome), ids.map(() => 'submitted'));
});

test('recovering an unanswered click in a deleted thread uses one complete journal read', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const before = gateway(f, { ready: false });
  const id = 'deleted-click-journal-read';
  assert.equal((await before.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);
  f.state.retireDeletedThread(THREAD);
  const after = gateway(f);
  const read = t.mock.method(f.state.db, 'prepare');
  await after.gateway.startDecisionRecovery(signal(), new Set([THREAD]));
  await Promise.all([...after.gateway.inFlight]);
  assert.equal(completeDecisionReads(read), 1, 'complete journal reads while importing the deleted answer');
  assert.equal(f.state.getMessage(id).decisionResult.answer, 'close');
  const previous = completeDecisionReads(read);
  await after.gateway.startDecisionRecovery(signal(), null);
  assert.equal(completeDecisionReads(read) - previous, 1, 'complete journal reads after importing the deleted answer');
});

test('D1 a main channel click a reconciliation recovers, whose session replies first, stays settled across a restart', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f);
  const g = gateway(f, { ready: false, answers: { 'recovered-reply-first': [replyFirst(f, { status: 'submitted' })] } });
  assert.equal((await g.gateway.handleInteraction(click(presentation, 'recovered-reply-first', 0), signal())).accepted, true);
  assert.equal(f.state.getMessage('recovered-reply-first'), null);
  g.gateway.ready = true;
  g.gateway.transportReady = true;
  await reconcile(g, ['channel']);
  await g.gateway.decisionRecoveryPromise;
  assert.deepEqual([f.state.getDecisionClick('recovered-reply-first').state, f.state.listDecisionPendingWork()], ['terminal', []]);
  await g.gateway.stop();
  f.gateways.length = 0;
  f.state.close();

  f.state = new SurfaceState(f.db);
  f.state.recoverAfterRestart();
  const after = gateway(f);
  await after.gateway.startDecisionRecovery(signal(), null);
  assert.deepEqual([f.state.getDecisionClick('recovered-reply-first').state, f.state.listDecisionPendingWork()], ['terminal', []]);
  assert.deepEqual([g.dispatches.length, after.dispatches.length], [1, 0]);
});

test('D1 a click whose answer is handed over during its button edit is edited after a restart, then settles', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f);
  let releaseEdit;
  const before = gateway(f, { editsWaitFor: new Promise(resolve => { releaseEdit = resolve; }) });
  const clicking = before.gateway.handleInteraction(click(presentation, 'edit-race', 0), signal());
  // The canonical command runs as a child process, so wait on the row it leads to, up to the test's own limit.
  const deadline = Date.now() + 20000;
  while (!f.state.getMessage('edit-race')) {
    assert.ok(Date.now() < deadline, 'the answer row was never written');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const releaseRecovery = holdDecisionRecovery(before);
  const stopped = path.join(f.dir, 'stopped.sqlite');
  try {
    await reconcile(before, ['channel']);
    assert.deepEqual([before.dispatches.length, before.edits], [1, []]);
    assert.equal(f.state.getDecisionClick('edit-race').state, 'materialized_projection_pending');
    assert.deepEqual(f.state.listDecisionPendingWork().map(pending => pending.interactionId), ['edit-race']);
    // The store as a process stopped at this moment would leave it.
    f.state.db.exec(`VACUUM INTO '${stopped}'`);
  } finally {
    releaseEdit();
    releaseRecovery();
  }
  await clicking;
  await before.gateway.stop();
  f.gateways.length = 0;
  f.state.close();

  f.state = new SurfaceState(stopped);
  f.state.recoverAfterRestart();
  const after = gateway(f);
  await after.gateway.startDecisionRecovery(signal(), null);
  const settled = f.state.getDecisionClick('edit-race');
  assert.deepEqual([settled.state, settled.projectionOutcome, f.state.listDecisionPendingWork()], ['terminal', 'sent', []]);
  assert.deepEqual([after.edits.length, before.dispatches.length + after.dispatches.length], [1, 1]);
});

test('D1 a click accepted while its thread recovers keeps its recorded answer when the thread then drops to a gap', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const g = gateway(f);
  await heldClick(f, g, presentation, 'gapped-click', 1);
  f.state.markThreadBoundary('5553', 'gap', 'history gap');
  await reconcile(g, ['channel', '5553']);
  await g.gateway.decisionRecoveryPromise;
  const answer = f.state.getMessage('gapped-click');
  assert.deepEqual([answer.state, answer.decisionResult.answer, answer.deliveryChannelId], ['accepted', 'keep-open', '5553']);
  assert.deepEqual(g.edits.map(edit => [edit.channelId, edit.payload.components]), [['5553', []]]);
  assert.deepEqual(g.dispatches, []);

  f.state.markThreadBoundary('5553', 'ready');
  await reconcile(g, ['channel', '5553']);
  await g.gateway.decisionRecoveryPromise;
  assert.deepEqual(g.dispatches.map(message => message.id), ['gapped-click']);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

test('W3 the next recovery delivers a click held when its thread became pending before dispatch', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const g = gateway(f);
  const id = 'pending-after-ready-read';
  const processAccepted = g.gateway.consumer.processAccepted;
  let crossedHandoff = false;
  g.gateway.consumer.processAccepted = (message, ...args) => {
    if (!crossedHandoff) {
      assert.equal(f.state.getMessageRoute(THREAD).ready, true);
      crossedHandoff = true;
      f.state.markThreadBoundary(THREAD, 'pending');
    }
    return processAccepted(message, ...args);
  };
  await heldClick(f, g, presentation, id);
  assert.equal(crossedHandoff, true);
  assert.deepEqual(f.state.listDecisionPendingWork().map(work => work.interactionId), [id]);
  assert.deepEqual(g.dispatches, []);

  const recovered = await g.gateway.recoverTransport('decision fixture', g.gateway.lifecycleEpoch, new Set([THREAD]));
  assert.equal(recovered.ready, true);
  assert.equal(f.state.getMessageRoute(THREAD).ready, true);
  await reconcile(g, [THREAD]);
  await g.gateway.decisionRecoveryPromise;
  assert.deepEqual(g.dispatches.map(message => message.id), [id]);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

test('D2 a click in a locked thread or one with a history gap is refused with a reply only the clicker sees, and nothing is stored', { timeout: 30000 }, async t => {
  for (const [state, detail, reason, named] of [
    ['unavailable', 'thread is locked', 'thread-unavailable', /locked or out of reach/],
    ['gap', 'history gap', 'thread-gap', /gap/]
  ]) {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    f.state.markThreadBoundary(THREAD, state, detail);
    const g = gateway(f);
    const id = `${state}-click`;
    const refused = await g.gateway.handleInteraction(click(presentation, id, 0), signal());
    assert.deepEqual([refused.accepted, refused.reason], [false, reason]);
    assert.deepEqual(g.callbacks.map(reply => [reply.type, reply.data.flags]), [[4, 64]]);
    assert.match(g.callbacks[0].data.content, named);
    assert.ok(g.callbacks[0].data.content.includes(`recover --intake-channel-id ${THREAD}`), g.callbacks[0].data.content);
    assert.ok(g.lines.some(line => line.startsWith(`decision click ${id} `) && line.includes(`refused (${reason})`)), g.lines.join('\n'));
    assert.deepEqual([f.state.getDecisionClick(id), f.state.getMessage(id), g.edits, g.dispatches], [null, null, [], []]);
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
    assert.equal(f.state.hasUnresolved('channel'), false);
    assert.equal(f.state.unbind('channel'), true);
  }
});

for (const [state, detail] of [
  ['unavailable', `${RECOVERY_NETWORK_MARKER_PREFIX}socket hang up`],
  ['unavailable', 'other side closed'],
  ['gap', 'Discord recovery deadline exceeded']
]) {
  test(`W6 an automatically retried thread holds its click: ${detail}`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const presentation = await present(f, { threadId: THREAD });
    f.state.markThreadBoundary(THREAD, state, detail);
    const g = gateway(f);
    const id = 'outage-click';
    await heldClick(f, g, presentation, id);
    assert.deepEqual(g.callbacks, [{ type: 6 }]);
    assert.equal(f.state.getMessage(id).decisionResult.answer, 'close');
    assert.deepEqual(g.dispatches, []);

    const recovered = await g.gateway.recoverTransport('decision fixture', g.gateway.lifecycleEpoch, new Set([THREAD]));
    assert.equal(recovered.ready, true);
    assert.equal(f.state.getMessageRoute(THREAD).ready, true);
    await reconcile(g, [THREAD]);
    await g.gateway.decisionRecoveryPromise;
    assert.deepEqual(g.dispatches.map(message => message.id), [id]);
    assert.deepEqual(f.state.listDecisionPendingWork(), []);
  });
}

test('D3 a request whose buttons were not sent says so when it is presented again', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel');
  const attempts = [];
  f.fetchImpl = async url => {
    attempts.push(url);
    return { ok: false, status: 403, body: { async cancel() {} } };
  };
  const first = await present(f, { threadId: THREAD });
  assert.deepEqual([first.presentationOutcome, first.messageId], ['not_sent', null]);
  // The same thread gets the saved outcome back and nothing is posted again.
  const again = await present(f, { threadId: THREAD });
  assert.deepEqual([again.presentationOutcome, again.messageId, attempts.length], ['not_sent', null, 1]);
  const notSent = `decision request was not presented: its buttons were not sent to thread ${THREAD}, and it cannot be presented again`;
  await assert.rejects(present(f), { message: notSent });
  await assert.rejects(present(f, { threadId: '5553' }), { message: notSent });

  f.fetchImpl = async url => {
    attempts.push(url);
    throw new Error('connection reset after the request was written');
  };
  const unknown = await present(f, { requestId: 'unknown-send', threadId: THREAD });
  assert.equal(unknown.presentationOutcome, 'unknown');
  await assert.rejects(present(f, { requestId: 'unknown-send' }),
    { message: `decision request may already be presented in thread ${THREAD}: whether its buttons were posted is unknown` });
  assert.equal(attempts.length, 2);
});

test('B7 a thread click still pending at a restart is recovered at the next start', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  const before = gateway(f, { ready: false });
  const pending = await before.gateway.handleInteraction(click(presentation, 'pending-thread-click', 1), signal());
  assert.equal(pending.accepted, true);
  assert.deepEqual(before.dispatches, []);
  assert.equal(f.state.hasUnresolved('channel'), true);
  // Projecting a click that has no answer message yet is authorized by the binding that owns the thread.
  await before.gateway.projectDecisionMessage({ click: f.state.getDecisionClick('pending-thread-click'), answer: 'keep-open' }, signal());
  assert.deepEqual(before.edits.map(edit => edit.channelId), [THREAD]);
  await before.gateway.stop();
  f.gateways.length = 0;
  f.state.close();

  f.state = new SurfaceState(f.db);
  const after = gateway(f);
  assert.deepEqual(await after.gateway.decisionConsumer.recover(signal(), new Set(['other-channel'])), []);
  assert.deepEqual(after.dispatches, []);
  const remaining = await after.gateway.decisionConsumer.recover(signal(), new Set(['channel']));
  assert.deepEqual(remaining, []);
  assert.deepEqual(after.dispatches.map(message => [message.id, message.channelId, message.deliveryChannelId]),
    [['pending-thread-click', 'channel', THREAD]]);
  assert.equal(f.state.getMessage('pending-thread-click').decisionResult.answer, 'keep-open');
});

test('W1 deletion settles a replied answer while the button edit is in flight', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'pending');
  const editing = Promise.withResolvers();
  const releaseEdit = Promise.withResolvers();
  const id = 'audit-replied-before-delete';
  const g = gateway(f, {
    editsWaitFor: { then(resolve) { editing.resolve(); return releaseEdit.promise.then(resolve); } },
    answers: { [id]: [replyFirst(f, { status: 'submitted' })] }
  });
  const clicking = g.gateway.handleInteraction(click(presentation, id, 0), signal());
  const releaseRecovery = holdDecisionRecovery(g);
  let afterDelete;
  let restartedFetches;
  try {
    await Promise.race([editing.promise, clicking.then(() => assert.fail('edit never entered'))]);
    assert.equal(f.state.getMessage(id).state, 'accepted');
    f.state.markThreadBoundary(THREAD, 'ready');
    await reconcile(g, [THREAD]);
    const answer = f.state.getMessage(id);
    assert.equal(answer.state, 'replied');
    assert.equal(f.state.getDecisionClick(id).nativeReturn.outcome, 'submitted');
    assert.equal(f.state.getDecisionClick(id).projectionOutcome, null);
    g.gateway.boundThreadDelete({ id: THREAD });
    afterDelete = f.state.listDecisionPendingWork().map(work => work.interactionId);
    assert.equal(f.state.getMessage(id).state, 'replied');
    const snapshot = path.join(f.dir, 'exited-at-delete.sqlite');
    f.state.db.exec(`VACUUM INTO '${snapshot}'`);
    const restarted = new SurfaceState(snapshot);
    const original = f.state;
    f.state = restarted;
    try {
      restarted.recoverAfterRestart();
      const after = gateway(f, { beforeChannelFetch: channelId => {
        if (channelId === THREAD) throw Object.assign(new Error('Discord thread deleted'), { code: 10003, status: 404 });
      } });
      try {
        await after.gateway.startDecisionRecovery(signal(), new Set([THREAD]));
        restartedFetches = after.fetched.filter(channelId => channelId === THREAD).length;
      } finally {
        await after.gateway.stop();
      }
    } finally {
      f.state = original;
      restarted.close();
    }
  } finally {
    releaseEdit.resolve();
    releaseRecovery();
    await clicking;
    await g.gateway.decisionRecoveryPromise;
  }
  t.diagnostic(JSON.stringify({ afterDelete, restartedFetches, dispatches: g.dispatches.length }));
  assert.deepEqual({ afterDelete, restartedFetches }, { afterDelete: [], restartedFetches: 0 });
  assert.equal(g.edits.length, 1);
  assert.equal(f.state.getDecisionClick(id).projectionOutcome, 'unknown');
});

test('W1 thread deletion settles clicks in every answer state without replaying them', { timeout: 60000 }, async t => {
  const S = MESSAGE_STATES;
  const expected = {
    [S.ACCEPTED]: [S.REPLY_FAILED, 'rejected'],
    [S.DISPATCHING]: [S.REPLY_FAILED, 'unknown'],
    [S.UNCERTAIN]: [S.REPLY_FAILED, 'unknown'],
    [S.SUBMITTED]: [S.REPLY_FAILED, 'submitted'],
    [S.REPLY_READY]: [S.REPLY_FAILED, 'submitted'],
    [S.REPLYING]: [S.REPLY_FAILED, 'submitted'],
    [S.REPLIED]: [S.REPLIED, 'submitted'],
    [S.DISPATCH_FAILED]: [S.DISPATCH_FAILED, 'rejected'],
    [S.REPLY_FAILED]: [S.REPLY_FAILED, 'submitted'],
    [S.REPLY_UNKNOWN]: [S.REPLY_FAILED, 'submitted'],
    [S.AGENT_HANDLED_WITHOUT_POST]: [S.AGENT_HANDLED_WITHOUT_POST, 'submitted'],
    [S.REJECTED]: [S.REJECTED, 'rejected']
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.values(S).sort());

  for (const [answerState, outcomes] of [...Object.entries(expected), [null, [null, null]]]) {
    for (const edit of [null, 'sent', ...(answerState === null ? ['unknown'] : [])]) {
      const id = `click-${answerState ?? 'no-answer'}-${edit ?? 'unconfirmed'}`;
      await t.test(id, async row => {
        const f = fixture(row);
        const presentation = await present(f, { threadId: THREAD });
        f.state.markThreadBoundary(THREAD, 'pending');
        const g = gateway(f, { ready: answerState !== null || edit !== null });
        if (answerState === null && edit !== null) await heldClick(f, g, presentation, 'original-choice');
        assert.equal((await g.gateway.handleInteraction(click(presentation, id, 0), signal())).accepted, true);

        if (answerState !== null) {
          assert.equal(f.state.getMessage(id).state, S.ACCEPTED);
          // Seed the stored state left by earlier releases without settling the click.
          f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(answerState, id);
        } else {
          assert.equal(f.state.getMessage(id), null);
          assert.equal(f.state.getDecisionClick(id).nativeReturn, null);
        }
        if (edit !== 'sent') {
          f.state.db.prepare(`DELETE FROM receipts WHERE kind=? AND json_extract(detail, '$.interactionId')=?`)
            .run(DECISION_RECEIPT_KINDS.PROJECTION_OUTCOME, id);
        }
        if (edit === 'unknown') assert.equal(f.state.recordDecisionProjectionOutcome(id, edit, 'earlier edit response lost').accepted, true);
        const editReceipts = () => f.state.db.prepare(`SELECT id, detail FROM receipts
          WHERE kind=? AND json_extract(detail, '$.interactionId')=?`).all(DECISION_RECEIPT_KINDS.PROJECTION_OUTCOME, id);
        const beforeEdit = editReceipts();
        assert.equal(f.state.getDecisionClick(id).projectionOutcome, edit);

        g.gateway.boundThreadDelete({ id: THREAD });
        const pending = f.state.listDecisionPendingWork().map(work => work.interactionId);
        const after = f.state.getDecisionClick(id);
        assert.deepEqual([f.state.getMessage(id)?.state ?? null, after.nativeReturn?.outcome ?? null], outcomes);
        const changeCount = () => f.state.db.prepare('SELECT total_changes() AS count').get().count;
        const beforeRepeat = [changeCount(), ...g.lines];
        const stderr = row.mock.method(process.stderr, 'write', () => true);
        try {
          g.gateway.boundThreadDelete({ id: THREAD });
          assert.deepEqual([changeCount(), ...g.lines], beforeRepeat);
          assert.equal(stderr.mock.callCount(), 0);
        } finally {
          stderr.mock.restore();
        }
        await g.gateway.stop();
        f.state.close();
        f.state = new SurfaceState(f.db);
        f.state.recoverAfterRestart();
        const restarted = gateway(f, { beforeChannelFetch(channelId) {
          if (channelId === THREAD) throw Object.assign(new Error('Discord thread deleted'), { code: 10003, status: 404 });
        } });
        await restarted.gateway.startDecisionRecovery(signal(), new Set([THREAD]));
        await Promise.all([...restarted.gateway.inFlight]);
        assert.deepEqual({
          pending,
          fetches: restarted.fetched.filter(channelId => channelId === THREAD),
          edits: restarted.edits,
          dispatches: restarted.dispatches
        }, { pending: [], fetches: [], edits: [], dispatches: [] });
        assert.equal(after.projectionOutcome, edit ?? 'unknown');
        const recovered = f.state.getDecisionClick(id);
        const answerAfterRecovery = answerState === null && edit === null ? [S.REPLY_FAILED, 'rejected'] : outcomes;
        assert.deepEqual([f.state.getMessage(id)?.state ?? null, recovered.nativeReturn?.outcome ?? null], answerAfterRecovery);
        assert.deepEqual(f.state.listDecisionPendingWork(), []);
        if (edit) assert.deepEqual(editReceipts(), beforeEdit);
      });
    }
  }
});
