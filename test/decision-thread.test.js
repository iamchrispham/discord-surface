'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { presentDecision } = require('../src/decision-present');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { RECOVERY_NETWORK_MARKER_PREFIX } = require('../src/discord/recovery-fetch');
const { DECISION_RECEIPT_KINDS } = require('../src/state/decision');
const { READINESS, SurfaceState, discordNonce } = require('../src/state');
const { recordTicketThreadArchived, recordTicketThreadOpened } = require('../src/state/ticket-threads');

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

function gateway(f, { ready = true } = {}) {
  const g = { edits: [], callbacks: [], dispatches: [], fetched: [], lines: [] };
  const questions = new Map();
  const channelFor = channelId => ({
    id: channelId,
    messages: {
      async fetch(messageId) {
        const post = f.posts.find((item, index) => item.channelId === channelId && `question-${index + 1}` === messageId);
        assert.ok(post, `no question ${messageId} in ${channelId}`);
        if (!questions.has(messageId)) {
          questions.set(messageId, { id: messageId, embeds: [], components: post.body.components,
            async edit(payload) { g.edits.push({ channelId, messageId, payload }); Object.assign(this, payload); return this; } });
        }
        return questions.get(messageId);
      }
    },
    async send(payload) { return { id: `reply-${payload.nonce}` }; }
  });
  const client = {
    application: { id: 'application', commands: null },
    channels: { async fetch(channelId) { g.fetched.push(channelId); return channelFor(channelId); } },
    on() {}, off() {}, async destroy() {}
  };
  g.gateway = new DiscordGateway({
    state: f.state, client, logger: line => g.lines.push(line),
    providers: { codex: { async dispatch(message) { g.dispatches.push(message); return { status: 'submitted' }; } } },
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
  const after = gateway(f);
  await after.gateway.decisionConsumer.recover(signal());
  const answer = f.state.getMessage('orphaned-click');
  assert.deepEqual([answer.state, answer.error, answer.deliveryChannelId], ['reply_failed', `Discord thread ${THREAD} was deleted`, THREAD]);
  assert.equal(answer.decisionResult.answer, 'close');
  assert.deepEqual(after.dispatches, []);
  assert.ok(f.state.listReceipts().some(row => row.kind === 'thread-deleted-outcome' && row.discord_id === 'orphaned-click'));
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

// Every reconciliation starts this recovery, so the one after a thread's recovery reaches the thread's held clicks.
const recoverDecisions = g => g.gateway.startDecisionRecovery(signal(), new Set(['channel', '5553']));

test('D1 a click in a thread still recovering records its answer at once and settles once the thread is ready and the answer is delivered', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const g = gateway(f);
  const held = await g.gateway.handleInteraction(click(presentation, 'recovering-click', 0), signal());
  assert.equal(held.accepted, true);
  assert.deepEqual(g.callbacks, [{ type: 6 }]);
  assert.equal(f.state.getMessage('recovering-click').decisionResult.answer, 'close');
  assert.deepEqual(g.edits.map(edit => [edit.channelId, edit.payload.embeds]), [['5553', [{ description: 'close' }]]]);
  assert.deepEqual(g.dispatches, []);
  assert.deepEqual(f.state.listDecisionPendingWork().map(pending => pending.interactionId), ['recovering-click']);

  f.state.markThreadBoundary('5553', 'ready');
  await recoverDecisions(g);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
  assert.equal(f.state.getDecisionClick('recovering-click').state, 'terminal');
  assert.deepEqual(g.dispatches.map(message => [message.id, message.deliveryChannelId]), [['recovering-click', '5553']]);
  assert.equal(g.edits.length, 1);
});

test('D1 a click accepted while its thread recovers keeps its recorded answer when the thread then drops to a gap', { timeout: 30000 }, async t => {
  const f = fixture(t);
  enroll(f.state, '5553', 'channel', false);
  const presentation = await present(f, { threadId: '5553' });
  const g = gateway(f);
  assert.equal((await g.gateway.handleInteraction(click(presentation, 'gapped-click', 1), signal())).accepted, true);
  f.state.markThreadBoundary('5553', 'gap', 'history gap');
  await recoverDecisions(g);
  const answer = f.state.getMessage('gapped-click');
  assert.deepEqual([answer.state, answer.decisionResult.answer, answer.deliveryChannelId], ['accepted', 'keep-open', '5553']);
  assert.deepEqual(g.edits.map(edit => [edit.channelId, edit.payload.components]), [['5553', []]]);
  assert.deepEqual(g.dispatches, []);

  f.state.markThreadBoundary('5553', 'ready');
  await recoverDecisions(g);
  assert.deepEqual(g.dispatches.map(message => message.id), ['gapped-click']);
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

test('D2 a thread unavailable only after a network failure takes the click like a recovering thread', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const presentation = await present(f, { threadId: THREAD });
  f.state.markThreadBoundary(THREAD, 'unavailable', `${RECOVERY_NETWORK_MARKER_PREFIX}socket hang up`);
  const g = gateway(f);
  assert.equal((await g.gateway.handleInteraction(click(presentation, 'outage-click', 0), signal())).accepted, true);
  assert.deepEqual(g.callbacks, [{ type: 6 }]);
  assert.equal(f.state.getMessage('outage-click').decisionResult.answer, 'close');
  assert.deepEqual(g.dispatches, []);

  f.state.markThreadBoundary(THREAD, 'ready');
  await g.gateway.startDecisionRecovery(signal(), new Set(['channel', THREAD]));
  assert.deepEqual(g.dispatches.map(message => message.id), ['outage-click']);
  assert.deepEqual(f.state.listDecisionPendingWork(), []);
});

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
