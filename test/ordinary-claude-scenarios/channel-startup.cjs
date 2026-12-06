const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { attachOrdinaryListener, detachOrdinaryListener, servedOrdinaryBinding } = require('../../src/cli');
const { ClaudeChannel } = require('../../dist/claude-channel.js');
const { READINESS, SurfaceState } = require('../../src/state');
const { CLAUDE, CLI_PATH, fixture } = require('./fixture.cjs');
const { expectWithin, readinessReceipts, spawnChannel, spawnGateway } = require('./channel-fixture.cjs');

test('public ClaudeChannel.start preserves a transport close failure after connect fails', async t => {
  const f = fixture(t);
  const startupError = new Error('MCP connect failed');
  const cleanupError = new Error('MCP close failed');
  let closeCalls = 0;
  const mcp = {
    transportFactory() { return {}; },
    async connect() { throw startupError; },
    async close() {
      closeCalls += 1;
      if (closeCalls === 1) throw cleanupError;
    }
  };
  const channel = new ClaudeChannel({ state: f.state, nativeId: CLAUDE, socketPath: f.socketPath, mcp });

  await assert.rejects(channel.start(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'Claude channel startup cleanup failed');
    assert.deepEqual(error.errors.map(item => item.message), [startupError.message, cleanupError.message]);
    return true;
  });
  await assert.rejects(channel.start(), /Claude channel startup cleanup is pending; stop the channel first/);

  await channel.stop();
  assert.equal(closeCalls, 2);
});

test('public ClaudeChannel.start preserves transport close failure after listener startup fails', async t => {
  const f = fixture(t);
  const cleanupError = new Error('MCP close failed after listener startup');
  let closeCalls = 0;
  let failPostListenBinding = true;
  const state = Object.create(f.state);
  const readBinding = f.state.getBinding.bind(f.state);
  state.getBinding = channelId => failPostListenBinding && fs.existsSync(f.socketPath)
    ? null
    : readBinding(channelId);
  const mcp = {
    transportFactory() { return {}; },
    async connect() {},
    async close() {
      closeCalls += 1;
      if (closeCalls === 1) throw cleanupError;
    }
  };
  const channel = new ClaudeChannel({ state, nativeId: CLAUDE, socketPath: f.socketPath, mcp });

  await assert.rejects(channel.start(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'Claude channel startup cleanup failed');
    assert.match(error.errors[0].message, /binding changed during startup recovery/);
    assert.equal(error.errors[1], cleanupError);
    return true;
  });
  assert.equal(fs.existsSync(f.socketPath), true, 'failed transport cleanup must retain listener ownership');
  await assert.rejects(channel.start(), /Claude channel startup cleanup is pending; stop the channel first/);

  failPostListenBinding = false;
  await channel.stop();
  assert.equal(closeCalls, 2);
  assert.equal(fs.existsSync(f.socketPath), false);
});

test('ordinary Claude channel startup reopens an endpoint-unavailable watermark, wakes the Gateway, and revokes readiness on stop', async t => {
  const f = fixture(t);
  f.state.markIntakeBoundary(f.binding.channelId, 'unavailable', 'Claude endpoint unavailable before event write: connect ENOENT', null, null, f.binding);
  f.state.close();
  const observed = new SurfaceState(f.db);
  t.after(() => { try { observed.close(); } catch {} });
  const listener = spawnChannel(t, f);
  await expectWithin(() => fs.existsSync(f.socketPath), 'Claude channel socket', [listener]);
  await expectWithin(() => observed.getIntakeWatermark(f.binding.channelId)?.state === READINESS.PENDING,
    'Claude channel startup reconciling the endpoint-unavailable watermark', [listener]);
  assert.equal(observed.getBinding(f.binding.channelId).readiness, READINESS.PENDING);
  await expectWithin(() => listener.stderr().includes('could not wake Gateway'),
    'Claude channel startup requesting a Gateway wake', [listener]);
  assert.match(listener.stderr(), /discord-surface: Claude channel startup could not wake Gateway \(gateway-not-running\)/);

  await listener.terminate();
  assert.equal(observed.getBinding(f.binding.channelId).readiness, READINESS.UNAVAILABLE);
  assert.deepEqual(readinessReceipts(observed, f.binding.channelId).at(-1), {
    channelId: f.binding.channelId, conductorId: null, readiness: READINESS.UNAVAILABLE, detail: 'Claude channel unavailable',
    guildId: f.binding.guildId, provider: f.binding.provider, nativeId: f.binding.nativeId, generation: f.binding.generation
  });
});

test('ordinary Claude channel startup delivers held intake through successful Gateway recovery', async t => {
  const f = fixture(t);
  const messageId = '900401';
  const content = 'deliver through the Claude channel';
  const accepted = f.state.acceptDiscordMessage({
    id: messageId, guildId: 'guild', channelId: f.binding.channelId,
    authorId: 'operator', isBot: false, content, attachments: []
  }, { ready: false });
  assert.equal(accepted.accepted, true);
  assert.equal(f.state.claimDispatch(messageId).reason, 'binding-not-ready');
  f.state.close();

  const gateway = spawnGateway(t, f, { messageId, content });
  await expectWithin(() => fs.existsSync(path.join(f.dir, 'runtime.pid')), 'Gateway runtime pid', [gateway]);
  const listener = spawnChannel(t, f);
  await expectWithin(() => fs.existsSync(f.socketPath), 'Claude channel socket', [gateway, listener]);
  await expectWithin(() => listener.stdout().includes(messageId) && listener.stdout().includes(content), 'held message delivery through Claude channel',
    [gateway, listener]);
  assert.match(listener.stdout(), new RegExp(messageId));
  assert.match(listener.stdout(), new RegExp(content));
  const observed = new SurfaceState(f.db);
  t.after(() => { try { observed.close(); } catch {} });
  assert.equal(observed.getBinding(f.binding.channelId).readiness, READINESS.READY);
  await listener.terminate();
  await gateway.terminate();
});

test('ordinary Claude channel startup with no held intake still wakes the Gateway and revokes readiness on stop', async t => {
  const f = fixture(t);
  const initialWatermark = f.state.getIntakeWatermark(f.binding.channelId);
  f.state.close();
  const observed = new SurfaceState(f.db);
  t.after(() => { try { observed.close(); } catch {} });
  const listener = spawnChannel(t, f);
  await expectWithin(() => fs.existsSync(f.socketPath), 'Claude channel socket', [listener]);
  await expectWithin(() => listener.stderr().includes('could not wake Gateway'),
    'Claude channel startup requesting a Gateway wake', [listener]);
  assert.match(listener.stderr(), /discord-surface: Claude channel startup could not wake Gateway \(gateway-not-running\)/);
  assert.deepEqual(observed.getIntakeWatermark(f.binding.channelId), initialWatermark);

  await listener.terminate();
  assert.equal(observed.getBinding(f.binding.channelId).readiness, READINESS.UNAVAILABLE);
  assert.equal(readinessReceipts(observed, f.binding.channelId).at(-1).detail, 'Claude channel unavailable');
});

test('Claude channel leaves a conductor binding untouched on start and stop', async t => {
  const f = fixture(t, { bind: false });
  const conductor = f.state.bind({
    channelId: 'claude-channel', guildId: 'guild', provider: 'claude', nativeId: CLAUDE,
    workspace: f.dir, endpoint: f.socketPath, conductorId: 'conductor-1', repoKey: 'repo-1'
  }, { intakeCutoff: '100' });
  assert.equal(f.state.isOrdinaryBinding(conductor), false);
  f.state.setBindingReadiness(conductor.channelId, READINESS.READY, 'conductor ready', conductor);
  const initialWatermark = f.state.getIntakeWatermark(conductor.channelId);
  f.state.close();
  const observed = new SurfaceState(f.db);
  t.after(() => { try { observed.close(); } catch {} });
  const before = readinessReceipts(observed, conductor.channelId).length;
  const listener = spawnChannel(t, f);
  await expectWithin(() => fs.existsSync(f.socketPath), 'Claude channel socket', [listener]);
  await expectWithin(() => listener.stderr().includes('could not wake Gateway (gateway-not-running)'),
    'Claude conductor channel startup requesting a Gateway wake', [listener]);
  assert.equal(observed.getBinding(conductor.channelId).readiness, READINESS.READY);
  assert.equal(listener.stderr().includes('could not wake Gateway (gateway-not-running)'), true);
  assert.deepEqual(observed.getIntakeWatermark(conductor.channelId), initialWatermark);

  await listener.terminate();
  assert.equal(observed.getBinding(conductor.channelId).readiness, READINESS.READY);
  assert.equal(readinessReceipts(observed, conductor.channelId).length, before);
});

test('an ordinary listener refuses to attach when its binding changed during startup', t => {
  const f = fixture(t);
  const identity = {
    channelId: f.binding.channelId, guildId: 'guild', provider: 'claude', nativeId: CLAUDE,
    workspace: f.dir, endpoint: f.socketPath, generation: f.binding.generation
  };
  const startupBinding = servedOrdinaryBinding(f.state, identity);
  assert.ok(startupBinding);
  f.state.unbind(f.binding.channelId);
  f.state.rebindOrdinaryClaude({
    channelId: f.binding.channelId, guildId: 'guild', provider: 'claude', nativeId: CLAUDE, workspace: f.dir, endpoint: f.socketPath
  }, { sessionId: CLAUDE, threadId: CLAUDE, harness: 'claude-code' });
  for (const label of ['Claude channel', 'Claude Monitor']) {
    assert.throws(() => attachOrdinaryListener({
      state: f.state, paths: { stateDir: f.dir, db: f.db }, startupBinding, identity, label,
      requestRecovery: () => { throw new Error('must not wake the Gateway for a changed binding'); },
      stderr: { write() { throw new Error('must not report a wake for a changed binding'); } }
    }), new RegExp(`^Error: ${label} binding changed during startup$`));
  }
  assert.equal(detachOrdinaryListener({ state: f.state, startupBinding, reason: 'Claude channel unavailable' }), false);
  assert.equal(f.state.getBinding(f.binding.channelId).readiness, READINESS.PENDING);
});

test('every CLI listener that serves a Claude binding routes through the ordinary lifecycle owner', () => {
  const source = fs.readFileSync(CLI_PATH, 'utf8');
  const ownerPath = path.resolve(__dirname, '../../src/cli/claude-listeners.js');
  const owner = fs.readFileSync(ownerPath, 'utf8');
  const commands = [...source.matchAll(/case '([a-z-]+)': return (\w+)\(args\)/g)].map(match => ({ command: match[1], fn: match[2] }));
  assert.ok(commands.length > 10, 'CLI command table must be readable');
  const constructions = /new\s+ClaudeChannel\s*\(|createClaudeMonitor\s*\(/g;
  const cliConstructions = source.match(constructions)?.length || 0;
  const ownerConstructions = owner.match(constructions)?.length || 0;
  assert.equal(cliConstructions, 0, 'listener construction must live in the ordinary lifecycle owner');
  assert.equal(ownerConstructions, 2, 'the ordinary lifecycle owner must build exactly two listeners');
  const functionBody = (text, fn) => {
    const start = ['async function', 'function']
      .map(keyword => text.indexOf(`\n${keyword} ${fn}(args`))
      .find(index => index >= 0);
    return start === undefined ? null : text.slice(start, text.indexOf('\n}\n', start));
  };
  const listeners = [];
  let examined = 0;
  for (const { command, fn } of commands) {
    const body = functionBody(owner, fn);
    if (!body) continue;
    const found = body.match(constructions)?.length || 0;
    if (!found) continue;
    examined += found;
    listeners.push(command);
    assert.match(body, /attachOrdinaryListener\(/, `${command} must attach through the ordinary lifecycle owner`);
    assert.match(body, /detachOrdinaryListener\(/, `${command} must detach through the ordinary lifecycle owner`);
    if (command === 'claude-channel') assert.match(body, /beforeTransportClose: detach/, `${command} must revoke before transport close releases its socket`);
  }
  assert.deepEqual(listeners.sort(), ['claude-channel', 'claude-monitor']);
  assert.match(functionBody(owner, 'claudeChannel'), /new ClaudeChannel\(/, 'claude-channel must build ClaudeChannel');
  assert.doesNotMatch(functionBody(owner, 'claudeChannel'), /createClaudeMonitor\(/, 'claude-channel must not build ClaudeMonitor');
  assert.match(functionBody(owner, 'claudeMonitor'), /createClaudeMonitor\(/, 'claude-monitor must build ClaudeMonitor');
  assert.doesNotMatch(functionBody(owner, 'claudeMonitor'), /new ClaudeChannel\(/, 'claude-monitor must not build ClaudeChannel');
  // A listener built anywhere but the examined command functions would escape the checks above.
  assert.equal(examined, cliConstructions + ownerConstructions, 'every listener must be built by an examined CLI command function');
});
