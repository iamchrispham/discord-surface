'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { presentDecision } = require('../src/decision-present');
const { DiscordGateway } = require('../src/discord');
const { createDecisionConsumer } = require('../src/discord/decision');
const { encodeDecisionCustomId, parseComponentInteraction } = require('../src/discord-interaction');
const { READINESS, SurfaceState } = require('../src/state');

const NATIVE_ID = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OPERATOR_ID = '123456789012345678';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-click-timing-'));
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  state.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile });
  const binding = state.bindOrdinary({
    channelId: 'channel', guildId: 'guild', provider: 'codex', nativeId: NATIVE_ID, workspace: dir
  }, { sessionId: NATIVE_ID, threadId: NATIVE_ID }, '100');
  state.recordOrdinaryPreflight(binding, {
    file: path.join(dir, 'fixture.jsonl'), sessionId: NATIVE_ID, threadId: NATIVE_ID, workspace: dir
  });
  state.setBindingReadiness('channel', READINESS.READY);
  const presentation = await presentDecision({
    state,
    request: {
      namespace: 'click-timing',
      requestId: `timing-${path.basename(dir)}`,
      target: 'run:click-timing',
      head: '-',
      question: 'Choose',
      menu: ['approve', 'hold'],
      channelId: 'channel',
      provider: 'codex',
      nativeId: NATIVE_ID,
      generation: 1
    },
    token: 'fixture-token',
    canonical: {
      executable: path.join(__dirname, 'helpers/decision-question-fixture.mjs'),
      stateRoot: path.join(dir, 'canonical-state'),
      environment: { TELEGRAM_ROOT: path.join(dir, 'canonical-telegram'), TG_CANONICAL_STATE_ROOT: undefined }
    },
    authorizeOrdinary: async () => {},
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return { id: 'question-message' }; } })
  });
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, state, presentation };
}

function component(presentation, id, overrides = {}) {
  return {
    type: 3,
    id,
    applicationId: 'application',
    guildId: 'guild',
    channelId: 'channel',
    token: `token-${id}`,
    user: { id: OPERATOR_ID },
    message: { id: presentation.messageId },
    componentType: 2,
    customId: encodeDecisionCustomId(presentation.qid, 0),
    ...overrides
  };
}

test('a decision click records and logs click, handler, admission and callback times', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  let clock = 1_800_000_000_000;
  const clickAt = clock;
  clock += 200;
  const lines = [];
  const consumer = createDecisionConsumer({
    state: {
      ...Object.fromEntries(['getBinding', 'getMessageRoute', 'getDecisionPresentation', 'getDecisionClick', 'recordDecisionCallbackOutcome',
        'importDecisionWinner', 'recordDecisionProjectionOutcome', 'recordDecisionNativeReturnOutcome', 'getMessage',
        'listDecisionPendingWork'].map(name => [name, (...args) => f.state[name](...args)])),
      admitDecisionClickAndBeginCallback(input) {
        clock += 1500;
        return f.state.admitDecisionClickAndBeginCallback(input);
      }
    },
    now: () => clock,
    logger: line => lines.push(line),
    interactionFetch: async () => {
      clock += 400;
      return { ok: true, status: 204, body: { async cancel() {} } };
    },
    waitForDispatch: async () => false
  });
  const parsed = parseComponentInteraction(component(f.presentation, 'timed-click', { createdTimestamp: clickAt }), 'application');
  const result = await consumer.handleParsed(parsed, new AbortController().signal);

  assert.equal(result.accepted, true);
  assert.equal(result.callback.outcome, 'sent');
  assert.deepEqual(result.timing, {
    clickAt,
    handlerAt: clickAt + 200,
    admittedAt: clickAt + 1700,
    callbackAt: clickAt + 2100
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /timed-click/);
  assert.match(lines[0], new RegExp(new Date(clickAt).toISOString().replace(/[.]/g, '[.]')));
  assert.match(lines[0], /handler \+200ms, admission \+1700ms, callback \+2100ms sent 204/);
});

test('a refused or duplicate decision click logs that no callback was attempted', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lines = [];
  const consumer = createDecisionConsumer({
    state: f.state,
    logger: line => lines.push(line),
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } }),
    waitForDispatch: async () => false
  });
  const first = parseComponentInteraction(component(f.presentation, 'repeat-click'), 'application');
  await consumer.handleParsed(first, new AbortController().signal);
  const repeat = await consumer.handleParsed(first, new AbortController().signal);
  const forged = await consumer.handleParsed(parseComponentInteraction(
    component(f.presentation, 'forged-click', { user: { id: 'someone-else' } }), 'application'), new AbortController().signal);

  assert.equal(repeat.callback, undefined);
  assert.equal(forged.accepted, false);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /repeat-click.*callback - not attempted/);
  assert.match(lines[2], /forged-click.*callback - not attempted \(unauthorized-interaction\)/);
});

test('the Gateway interaction entry logs each decision click through its logger', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const listeners = new Map();
  const lines = [];
  const callbacks = [];
  const gateway = new DiscordGateway({
    state: f.state,
    client: {
      application: { id: 'application', commands: null },
      channels: { async fetch() { return null; } },
      on(name, listener) { listeners.set(name, listener); },
      off() {},
      async destroy() {}
    },
    providers: { codex: { async dispatch() { return { status: 'submitted' }; } } },
    logger: line => lines.push(line),
    interactionFetch: async (url, options) => {
      callbacks.push(JSON.parse(options.body));
      return { ok: true, status: 204, body: { async cancel() {} } };
    }
  });
  t.after(() => gateway.stop());
  listeners.get('interactionCreate')(component(f.presentation, 'gateway-click', { createdTimestamp: Date.now() }));
  await Promise.all([...gateway.inFlight]);
  assert.equal(callbacks.length, 1);
  const line = lines.find(item => item.includes('gateway-click'));
  assert.match(line || '', /handler \+\d+ms, admission \+\d+ms, callback \+\d+ms sent 204/);
});

test('a click that arrives while the Gateway dispatches accepted work gets its callback within the limit', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const history = 3000;
  const insert = f.state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content,
    provider, native_id, workspace, generation, state, created_at, updated_at)
    SELECT ?, guild_id, channel_id, channel_id, ?, 'history', provider, native_id, workspace, generation, ?, ?, ? FROM bindings WHERE channel_id='channel'`);
  const stamp = new Date().toISOString();
  for (let i = 0; i < history; i++) insert.run(String(1100000000000000000n + BigInt(i)), OPERATOR_ID, 'replied', stamp, stamp);
  insert.run('1200000000000000000', OPERATOR_ID, 'accepted', stamp, stamp);

  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const readMessage = f.state.getMessage.bind(f.state);
  f.state.getMessage = messageId => {
    t.mock.timers.tick(1);
    return readMessage(messageId);
  };
  const listeners = new Map();
  const lines = [];
  const gateway = new DiscordGateway({
    state: f.state,
    client: {
      application: { id: 'application', commands: null },
      channels: { async fetch() { return null; } },
      on(name, listener) { listeners.set(name, listener); },
      off() {},
      async destroy() {}
    },
    providers: { codex: { async dispatch() { return { status: 'submitted' }; } } },
    logger: line => lines.push(line),
    interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } })
  });
  const dispatchController = new AbortController();
  t.after(async () => {
    dispatchController.abort();
    await gateway.stop();
  });
  gateway.started = true;
  gateway.transportReady = true;
  gateway.ready = true;

  const clickAt = Date.now();
  setImmediate(() => listeners.get('interactionCreate')(component(f.presentation, 'click-during-dispatch', { createdTimestamp: clickAt })));
  gateway.consumer.processAccepted(readMessage('1200000000000000000'), dispatchController.signal).catch(() => null);
  for (let turn = 0; turn < 10000 && !lines.some(item => item.includes('click-during-dispatch')); turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }

  const line = lines.find(item => item.includes('click-during-dispatch')) || '';
  const callbackOffset = Number(/callback \+(\d+)ms sent/.exec(line)?.[1]);
  assert.ok(callbackOffset < 3000, `callback ${callbackOffset}ms after the click: ${line}`);
});

test('the runtime Gateway logger writes to stderr', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-click-runtime-'));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  state.setConfig({ guildId: '100', operatorId: 'operator', secretFile: path.join(dir, 'unused') });
  state.close();
  const sentinel = `runtime-logger-probe-${process.pid}`;
  const preload = path.join(dir, 'preload.cjs');
  fs.writeFileSync(preload, `
    setTimeout(() => process.exit(97), 20000).unref();
    const target = require.resolve(${JSON.stringify(path.resolve(__dirname, '../src/discord.js'))});
    const loaded = require(target);
    class FixtureGateway {
      constructor(options) { this.timer = setInterval(() => {}, 1000); options.logger?.(${JSON.stringify(sentinel)}); }
      async start() {}
      async reconcilePending() {}
      async recoverTransport() { return { ready: true }; }
      async stop() { clearInterval(this.timer); }
    }
    require.cache[target].exports = { ...loaded, DiscordGateway: FixtureGateway };
  `);
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/cli.js'), 'run', '--state-dir', dir], {
    env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, DISCORD_SURFACE_LOCK_HELD: '1' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  await Promise.race([
    new Promise(resolve => {
      const check = () => { if (stderr.includes(sentinel)) resolve(); };
      child.stderr.on('data', check);
      check();
    }),
    exited
  ]);
  assert.match(stderr, new RegExp(`discord-surface: ${sentinel}`));
});
