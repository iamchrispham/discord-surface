'use strict';

// A session's listener keeps running the release it was started with, so the Gateway meets listeners older than itself.
// These tests run a listener built from OLDEST_LISTENER against the current Gateway and store.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ChannelType } = require('discord.js');

const { presentDecision } = require('../src/decision-present');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { ClaudeChannel } = require('../src/claude-channel');
const { ClaudeProvider, agentCompletionCommand, postUnixJson, probeClaudeChannel, watcherNoticeCompletionCommand } = require('../src/native');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { KINDS, encodeAgentMessage } = require('../src/agent-message');
const { runWatcherNoticePost } = require('../src/direct-post');
const { attachmentMetadata } = require('./surface-fixtures');
const { listenerWakeFixture } = require('./helpers/claude-reoffer-fixture.cjs');
const { readListenerCapabilities } = require('../dist/claude/listener-capabilities');
const { CLAUDE_ALREADY_HANDED_TO_HEADER } = require('../dist/native/contracts');

// The listener a live session ran on December 9, 2026, when a thread button answer blocked its channel.
const OLDEST_LISTENER = 'a8c4e504';
const LISTENER_WITHOUT_INSTANCE = 'f39ddb8c';
const THREAD_DECISION_ANSWER = 'thread-decision-answer-v1';
const ROOT = path.resolve(__dirname, '..');
const NATIVE_ID = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const CODEX_ID = '1f4b6c2e-3d5a-4e7f-9a8b-0c1d2e3f4a5b';
const OPERATOR_ID = '123456789012345678';
const GUILD = '100';
const CHANNEL = '101';
const THREAD = '102';
const AGENT_TOKEN = 'listener-skew-credential';
const RESTART_REFUSAL = /point the session's channel configuration at the current release, then relaunch the session to use buttons in a thread/;

const listenerBuilds = new Map();
const buildRoots = [];
test.after(() => {
  for (const root of buildRoots) fs.rmSync(root, { recursive: true, force: true });
});

function run(command, args, options) {
  const result = spawnSync(command, args, { timeout: 120_000, maxBuffer: 512 * 1024 * 1024, ...options });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed: ${result.error?.message || result.stderr}`);
  return result;
}

// The listener is built from git history, the way a session's install was built from its release.
function historicalListener(release) {
  if (listenerBuilds.has(release)) return listenerBuilds.get(release);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listener-skew-build-'));
  buildRoots.push(root);
  const archive = run('git', ['archive', '--format=tar', release, 'src', 'tsconfig.json', 'package.json'], { cwd: ROOT });
  run('tar', ['-x', '-C', root], { input: archive.stdout });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'));
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.json')]);
  const build = {
    SurfaceState: require(path.join(root, 'src/state')).SurfaceState,
    ClaudeChannel: require(path.join(root, 'dist/claude-channel')).ClaudeChannel
  };
  listenerBuilds.set(release, build);
  return build;
}

function writeTranscript(dir, workspace) {
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'custom-title', sessionId: NATIVE_ID }),
    JSON.stringify({ type: 'attachment', sessionId: NATIVE_ID, cwd: workspace, entrypoint: 'cli', version: '1.0.0', attachment: { hookEvent: 'SessionStart' } })
  ].join('\n') + '\n');
  return file;
}

// An ordinary Claude session bound to CHANNEL with THREAD connected, served by a listener of the named release.
async function fixture(t, { listener }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listener-skew-'));
  const db = path.join(dir, 'surface.sqlite');
  const socketPath = path.join(dir, 'claude.sock');
  const workspace = path.join(dir, 'session');
  fs.mkdirSync(workspace);
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const state = new SurfaceState(db);
  state.setConfig({ operatorId: OPERATOR_ID, guildId: GUILD, secretFile });
  const bound = state.bindOrdinaryClaude({ channelId: CHANNEL, guildId: GUILD, provider: 'claude', nativeId: NATIVE_ID, workspace, endpoint: socketPath },
    { sessionId: NATIVE_ID, threadId: NATIVE_ID, harness: 'claude-code' }, '100');
  state.recordOrdinaryPreflight(bound, { file: writeTranscript(dir, workspace), sessionId: NATIVE_ID, threadId: NATIVE_ID, workspace, endpoint: socketPath, harness: 'claude-code' });
  state.setBindingReadiness(CHANNEL, READINESS.READY);
  state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: GUILD, adoptionCutoff: '100' }, state.getBinding(CHANNEL));
  state.markThreadBoundary(THREAD, THREAD_STATES.READY);
  const build = listener === 'old' ? historicalListener(OLDEST_LISTENER) : { SurfaceState, ClaudeChannel };
  const listenerState = new build.SurfaceState(db);
  const notifications = [];
  const channel = new build.ClaudeChannel({ state: listenerState, nativeId: NATIVE_ID, socketPath, mcp: { notification: async event => notifications.push(event) } });
  await channel.start();
  const f = { dir, db, state, listenerState, channel, notifications, socketPath, workspace, posts: [], gateways: [] };
  t.after(async () => {
    for (const gateway of f.gateways) await gateway.stop().catch(() => {});
    await channel.stop().catch(() => {});
    listenerState.close();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function presentIn(f, extra = {}, dependencies = {}) {
  const fetchImpl = async (url, options) => {
    f.posts.push({ channelId: decodeURIComponent(url.split('/channels/')[1].split('/')[0]), body: JSON.parse(options.body) });
    return { ok: true, status: 200, async json() { return { id: `question-${f.posts.length}` }; } };
  };
  return presentDecision({
    state: f.state, token: 'fixture-token', fetchImpl, authorizeOrdinary: async () => {},
    canonical: { executable: path.join(__dirname, 'helpers/decision-question-fixture.mjs'), stateRoot: path.join(f.dir, 'canonical-state'),
      environment: { TELEGRAM_ROOT: path.join(f.dir, 'canonical-telegram'), TG_CANONICAL_STATE_ROOT: undefined } },
    request: {
      namespace: 'listener-skew', requestId: `request-${f.posts.length}`, target: 'run:listener-skew', head: '-', question: 'Close the ticket?',
      menu: ['close', 'keep-open'], channelId: CHANNEL, provider: 'claude', nativeId: NATIVE_ID, generation: 1, ...extra
    },
    ...dependencies
  });
}

// The Gateway with the production Claude provider, recording each status its listener answers.
function gateway(t, f) {
  const answers = [];
  const notices = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    notices.push({ channelId: String(url).split('/channels/')[1].split('/')[0], ...JSON.parse(request.body) });
    return { ok: true, status: 200, json: async () => ({ id: `notice-${notices.length}` }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const questions = new Map();
  const client = {
    application: { id: 'application', commands: null },
    user: { id: 'bot' },
    rest: {},
    channels: {
      async fetch(channelId) {
        const thread = channelId === THREAD;
        return {
          id: channelId,
          guildId: GUILD,
          type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
          ...(thread ? { parentId: CHANNEL, locked: false, archived: false } : {}),
          isThread: () => thread,
          permissionsFor: () => ({ has: () => true }),
          messages: {
            async fetch(messageId) {
              const post = f.posts.find((item, index) => item.channelId === channelId && `question-${index + 1}` === messageId);
              if (!questions.has(messageId)) {
                questions.set(messageId, { id: messageId, embeds: [], components: post.body.components, async edit(payload) { Object.assign(this, payload); return this; } });
              }
              return questions.get(messageId);
            }
          },
          async send(payload) { return { id: `reply-${payload.nonce}` }; }
        };
      }
    },
    on() {}, off() {}, async destroy() {}
  };
  const provider = new ClaudeProvider({
    post: async (socketPath, body) => {
      const response = await postUnixJson(socketPath, body);
      answers.push([body.messageId, response.statusCode]);
      return response;
    }
  });
  const g = new DiscordGateway({
    state: f.state, client, providers: { claude: provider },
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } })
  });
  g.started = true;
  g.transportReady = true;
  g.ready = true;
  g.discordToken = 'fake-token';
  f.gateways.push(g);
  return { gateway: g, answers, notices };
}

function click(presentation, id, channelId) {
  return {
    type: 3, id, applicationId: 'application', guildId: GUILD, channelId, token: `token-${id}`,
    user: { id: OPERATOR_ID }, message: { id: presentation.messageId }, componentType: 2,
    customId: encodeDecisionCustomId(presentation.qid, 0)
  };
}

const signal = () => new AbortController().signal;

// Waits on the condition itself; the limit is for a hang, not for timing the work.
async function until(predicate, label, limitMs = 60_000) {
  const deadline = Date.now() + limitMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('V1 a listener from a8c4e504 refuses a button answer from a thread because its reader expects the click in the parent channel', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'old' });
  // Buttons posted in the thread before this listener's limits were known, as PR 643's release did.
  const presentation = await presentIn(f, { threadId: THREAD }, { listenerCapabilities: async () => [THREAD_DECISION_ANSWER] });
  assert.equal(presentation.channelId, THREAD);
  const g = gateway(t, f);
  const result = await g.gateway.handleInteraction(click(presentation, 'thread-click', THREAD), signal());
  assert.equal(result.accepted, true);
  assert.deepEqual(g.answers, [['thread-click', 400]]);
  assert.deepEqual(f.notifications, []);
  // The listener reads the row with the reader it was started with. That reader compares the click's channel,
  // the thread, with the message's channel, the parent, and throws; the listener answers any such error with 400.
  assert.throws(() => f.listenerState.getMessage('thread-click'), /decision interaction origin does not match message identity/);
  const stored = f.state.getMessage('thread-click');
  assert.deepEqual([stored.channelId, stored.deliveryChannelId, stored.decisionResult.answer], [CHANNEL, THREAD, 'close']);
});

test('V4 a thread button answer an older listener refuses settles failed at its second refusal, tells the operator, keeps its answer and frees the channel', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'old' });
  const presentation = await presentIn(f, { threadId: THREAD }, { listenerCapabilities: async () => [THREAD_DECISION_ANSWER] });
  const g = gateway(t, f);
  await g.gateway.handleInteraction(click(presentation, 'thread-click', THREAD), signal());
  // The second try waits one second on the Gateway's own retry timer.
  await until(() => f.state.getMessage('thread-click').state === MESSAGE_STATES.DISPATCH_FAILED, 'the second refusal');
  await g.gateway.consumer.waitForNativeWork();
  const failed = f.state.getMessage('thread-click');
  assert.equal(failed.state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(failed.error, 'Claude channel rejected event: 400');
  assert.equal(failed.decisionResult.answer, 'close');

  f.state.acceptDiscordMessage({ id: '300', guildId: GUILD, channelId: CHANNEL, authorId: OPERATOR_ID, isBot: false, content: 'next' }, { ready: true });
  await g.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await g.gateway.consumer.waitForNativeWork();
  await g.gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
  await g.gateway.consumer.waitForNativeWork();
  assert.deepEqual(g.answers, [['thread-click', 400], ['thread-click', 400], ['300', 202]]);
  assert.equal(f.state.getMessage('300').state, MESSAGE_STATES.SUBMITTED);
  assert.equal(f.notifications.length, 1);
  // The answer stays on record, so the reply says so under the question instead of asking for the answer again.
  await until(() => g.notices.length > 0, 'the failure reply');
  assert.deepEqual(g.notices.map(notice => [notice.channelId, notice.message_reference?.message_id, notice.content]), [[THREAD, presentation.messageId,
    'Your answer "close" is recorded, but the session did not receive it: Claude channel rejected event: 400. ' +
    'It will not be sent again, and you do not need to click or type it again: the session can read the recorded answer. ' +
    "If the session's listener is older than the Gateway, relaunch the session on the current release so later answers reach it."]]);
});

test('V2 buttons in a thread are refused before anything is sent when the listener does not take a thread answer', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'old' });
  await assert.rejects(presentIn(f, { threadId: THREAD }), RESTART_REFUSAL);
  assert.deepEqual(f.posts, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'canonical-state')), false, 'a refused request must not register the question');

  // The same listener takes a button answer from the bound channel, so those buttons are still posted.
  const bound = await presentIn(f);
  assert.equal(bound.channelId, CHANNEL);
  const g = gateway(t, f);
  assert.equal((await g.gateway.handleInteraction(click(bound, 'bound-click', CHANNEL), signal())).accepted, true);
  assert.deepEqual(g.answers, [['bound-click', 202]]);
  assert.equal(f.notifications.length, 1);
});

test('V2 presenting the same thread request again returns the saved presentation without asking the listener', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'current' });
  const first = await presentIn(f, { threadId: THREAD });
  await f.channel.stop();
  let asked = 0;
  const again = await presentIn(f, { threadId: THREAD, requestId: 'request-0' }, { listenerCapabilities: async () => { asked += 1; return []; } });
  assert.equal(again.messageId, first.messageId);
  assert.equal(asked, 0);
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD]);
});

test('V2 a listener that takes a thread answer gets buttons in the thread and receives the click', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'current' });
  const presentation = await presentIn(f, { threadId: THREAD });
  assert.deepEqual(f.posts.map(post => post.channelId), [THREAD]);
  const g = gateway(t, f);
  assert.equal((await g.gateway.handleInteraction(click(presentation, 'thread-click', THREAD), signal())).accepted, true);
  assert.deepEqual(g.answers, [['thread-click', 202]]);
  assert.equal(f.notifications.length, 1);
});

test('V2 a thread presentation whose listener does not answer is refused before anything is sent', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'current' });
  await f.channel.stop();
  await assert.rejects(presentIn(f, { threadId: THREAD }), /Claude channel identity probe|ECONNREFUSED|ENOENT/);
  assert.deepEqual(f.posts, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'canonical-state')), false);
});

test('V3 the readiness reply names what the listener takes, and a listener that names nothing reads as the oldest kind', { timeout: 120_000 }, async t => {
  for (const [listener, expected] of [['current', [THREAD_DECISION_ANSWER, 'addressed-offer-v1']], ['old', []]]) {
    const f = await fixture(t, { listener });
    const proof = await probeClaudeChannel(f.socketPath, { nativeId: NATIVE_ID, generation: 1, workspace: f.workspace, endpoint: f.socketPath });
    assert.deepEqual(proof.capabilities, expected, listener);
  }
  // A list it cannot read names nothing, so that listener is the oldest kind too.
  for (const unreadable of [null, 'thread-decision-answer-v1', { 0: 'thread-decision-answer-v1' }, Array(65).fill('x')]) {
    assert.deepEqual(readListenerCapabilities(unreadable), [], JSON.stringify(unreadable));
  }
  assert.deepEqual(readListenerCapabilities([THREAD_DECISION_ANSWER, 'Not A Name', 7, THREAD_DECISION_ANSWER]), [THREAD_DECISION_ANSWER]);
});

// Every event kind the Gateway sends a Claude listener, sent as the Gateway sends it, to the oldest listener.
// The thread button answer is the one kind it refuses: V2 stops those buttons and V4 settles one already posted.
test('V6 the oldest listener takes every other event kind the Gateway sends', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'old' });
  const { state } = f;
  const binding = state.getBinding(CHANNEL);
  state.setThreadBaseline(THREAD, '1000', binding);
  const provider = new ClaudeProvider({
    completionFor: message => {
      if (message.watcherNotice) return watcherNoticeCompletionCommand(message, state.dbPath);
      if (message.agentMessage) return agentCompletionCommand(message, state.dbPath);
      return null;
    }
  });
  const human = (id, channelId, extra = {}) => state.acceptDiscordMessage({
    id, guildId: GUILD, channelId, authorId: OPERATOR_ID, isBot: false, attachments: [], content: `human ${id}`, ...extra
  }, { ready: true });
  const agent = (id, kind) => state.acceptDiscordMessage({
    id, guildId: GUILD, channelId: THREAD, authorId: '901', isBot: true, attachments: [],
    content: encodeAgentMessage({
      id: `skew-${kind}-${id}`, kind,
      source: { guildId: GUILD, channelId: '201', provider: 'codex', nativeId: CODEX_ID, generation: 1 },
      target: { guildId: GUILD, channelId: THREAD, provider: 'claude', nativeId: NATIVE_ID, generation: binding.generation },
      replyTo: kind === KINDS.RESULT ? 'skew-remote-request' : null,
      text: 'Agent body.'
    }, AGENT_TOKEN)
  }, { agentToken: AGENT_TOKEN });
  const watcher = async id => {
    const armKey = `skew-arm-${id}`;
    const textFile = path.join(f.dir, `${id}.txt`);
    fs.writeFileSync(textFile, 'Watcher notice body.');
    assert.equal(state.armWatcherNotice({
      armKey, parentChannelId: CHANNEL, childChannelId: THREAD, provider: 'claude', nativeId: NATIVE_ID, generation: binding.generation,
      caller: { harness: 'claude-code', sessionId: NATIVE_ID, threadId: NATIVE_ID }
    }).armed, true);
    let content = null;
    const sent = await runWatcherNoticePost({
      state, token: AGENT_TOKEN, armKey, triggerKey: `skew-trigger-${id}`, textFile,
      fetchImpl: async (_url, options) => {
        if (options.method === 'GET') return { ok: true, status: 200, json: async () => ({ id: THREAD, guild_id: GUILD }) };
        content = JSON.parse(options.body).content;
        return { ok: true, status: 200, json: async () => ({ id }) };
      }
    });
    assert.equal(sent.status, 'sent');
    return state.acceptDiscordMessage({ id, guildId: GUILD, channelId: THREAD, authorId: '901', isBot: true, attachments: [], content }, { agentToken: AGENT_TOKEN });
  };
  const kinds = [
    ['human message in the bound channel', '401', id => human(id, CHANNEL)],
    ['human message in a connected thread', '402', id => human(id, THREAD)],
    ['human message with an attachment', '403', id => human(id, CHANNEL, { content: '', attachments: [attachmentMetadata()] })],
    ['agent request', '404', id => agent(id, KINDS.REQUEST)],
    ['agent result', '405', id => agent(id, KINDS.RESULT)],
    ['watcher notice', '406', id => watcher(id)]
  ];
  for (const [kind, id, accept] of kinds) {
    const accepted = await accept(id);
    assert.equal(accepted.accepted, true, `${kind} intake: ${accepted.reason}`);
    assert.equal(state.claimDispatch(id).claimed, true, kind);
    const outcome = await provider.dispatch(state.getMessage(id));
    assert.equal(outcome.status, 'submitted', `${kind}: ${outcome.error?.message}`);
  }
  assert.equal(f.notifications.length, kinds.length);
});

test('the oldest listener accepts a re-offer carrying the same-wake recipient header', { timeout: 120_000 }, async t => {
  const f = await fixture(t, { listener: 'old' });
  const binding = f.state.getBinding(CHANNEL);
  const proof = await probeClaudeChannel(f.socketPath, {
    nativeId: NATIVE_ID, generation: binding.generation, workspace: f.workspace, endpoint: f.socketPath
  });
  const alreadyHandedTo = proof.listenerInstanceId ?? NATIVE_ID;
  const accepted = f.state.acceptDiscordMessage({
    id: '401', guildId: GUILD, channelId: CHANNEL, authorId: OPERATOR_ID, isBot: false,
    content: 'Waiting work.', attachments: []
  }, { ready: true });
  assert.equal(accepted.accepted, true);
  assert.equal(f.state.claimDispatch('401').claimed, true);
  f.state.markSubmitted('401');

  let heardHint;
  f.channel.server.prependOnceListener('request', request => {
    heardHint = request.headers[CLAUDE_ALREADY_HANDED_TO_HEADER];
  });
  const provider = new ClaudeProvider();
  const result = await provider.dispatch(f.state.getMessage('401'), { alreadyHandedTo });

  assert.equal(heardHint, alreadyHandedTo);
  assert.equal(result.status, 'submitted');
  assert.equal(result.duplicateSuppressed, undefined);
  assert.deepEqual(f.notifications.map(event => event.params.meta.messageId), ['401']);
});

test('a replacement without instance identity accepts an offer after a capable check', { timeout: 120_000 }, async t => {
  const { ClaudeChannel: LegacyListener } = historicalListener(LISTENER_WITHOUT_INSTANCE);
  const namespace = fs.mkdtempSync(path.join(os.tmpdir(), 'listener-skew-locks-'));
  const home = path.join(namespace, 'home');
  const shared = path.join(namespace, 'shared');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o1777);
  t.after(() => fs.rmSync(namespace, { recursive: true, force: true }));
  const userInfo = os.userInfo;
  const realpathSync = fs.realpathSync;
  t.mock.method(os, 'userInfo', (...args) => ({ ...userInfo(...args), homedir: home }));
  t.mock.method(fs, 'realpathSync', (file, ...args) => realpathSync(file === '/tmp' ? shared : file, ...args));

  for (const loseReply of [false, true]) {
    await t.test(loseReply ? 'the HTTP 202 reply is lost' : 'the HTTP 202 reply arrives', async subtest => {
      const offers = [];
      const replies = [];
      const received = [];
      let probes = 0;
      const f = listenerWakeFixture(subtest, {
        async probe(...args) {
          probes += 1;
          return probeClaudeChannel(...args);
        },
        async post(endpoint, event, options) {
          offers.push(options.offerTarget);
          await f.replaceListener(async notification => received.push(notification.params.meta.messageId), LegacyListener);
          const reply = await postUnixJson(endpoint, event, options);
          replies.push([reply.statusCode, reply.listenerInstanceId, reply.offerAddressRefused]);
          if (loseReply) throw Object.assign(new Error('response lost'), { wrote: true });
          return reply;
        }
      });
      const selected = [];
      await f.replaceListener(async notification => selected.push(notification.params.meta.messageId));
      const identity = await f.listenerIdentity();
      assert.ok(identity.capabilities.includes('addressed-offer-v1'));
      f.enqueue('102');
      assert.equal(f.state.claimDispatch('102').claimed, true);
      f.state.markSubmitted('102');

      await f.trigger();
      assert.equal(probes, 1);
      assert.deepEqual(replies, [[202, undefined, undefined]]);
      assert.equal((await f.listenerIdentity()).listenerInstanceId, undefined);
      assert.deepEqual(f.reofferOutcomes().map(row => row.outcome), [loseReply ? 'uncertain' : 'submitted']);
      await f.trigger();
      await f.restartScan();
      assert.deepEqual(offers, [identity.listenerInstanceId]);
      assert.deepEqual(selected, []);
      assert.deepEqual(received, ['102']);
    });
  }
});
