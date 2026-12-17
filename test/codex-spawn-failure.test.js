'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { spawnSync } = childProcess;
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { getSystemErrorMap } = require('node:util');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider, runCodex } = require('../src/native');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { CODEX_ID, SUCCESSOR_ID, fixture, discordMessage, historyPermissions } = require('./surface-fixtures');

const CHANNEL = 'channel-codex';
const OTHER_CHANNEL = 'channel-codex-other';
const RETRY_KEY = 'not-submitted 101';
const STUB = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');

const uvErrno = code => [...getSystemErrorMap()].find(([, [name]]) => name === code)[0];

const thrownBySpawn = code => () => {
  throw Object.assign(new Error(`spawn ${code}`), { code, errno: uvErrno(code), syscall: 'spawn' });
};

// Node's own launch code around a system call that answers with this code: no pid, no pipes, the error on the next tick.
const refusedBySystem = code => (file, args) => {
  const child = new childProcess.ChildProcess();
  const { onexit } = child._handle;
  child._handle = { spawn: () => uvErrno(code), close() {}, onexit };
  child.spawn({ file, args: [file, ...args], stdio: 'pipe' });
  return child;
};

function replaceNextAppServerSpawn(t, command, launch) {
  const spawn = childProcess.spawn;
  let replaced = false;
  t.mock.method(childProcess, 'spawn', (file, ...rest) => {
    if (replaced || file !== command) return spawn(file, ...rest);
    replaced = true;
    return launch(file, ...rest);
  });
}

// Whatever reaches the process instead of a caller.
function processEscapes(t) {
  const reached = [];
  const record = error => reached.push(String(error?.stack ?? error));
  process.on('uncaughtExceptionMonitor', record);
  process.on('unhandledRejection', record);
  t.after(() => {
    process.off('uncaughtExceptionMonitor', record);
    process.off('unhandledRejection', record);
  });
  return reached;
}

async function waitFor(condition) {
  const deadline = performance.now() + 15_000;
  while (!condition() && performance.now() < deadline) await nextTurn();
  assert.ok(condition());
}

function setup(t, { otherSession = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 16) });
  const { state, dir, db } = fixture();
  const stores = [state];
  const gateways = [];
  const attempts = [];
  const notices = [];
  const history = [];
  const home = path.join(dir, '.codex');
  const root = path.join(home, 'sessions');
  fs.mkdirSync(root, { recursive: true });
  const secretFile = state.getConfig().secretFile;
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.bind({ channelId: CHANNEL, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.markIntakeBoundary(CHANNEL, READINESS.READY);
  if (otherSession) {
    state.bind({ channelId: OTHER_CHANNEL, guildId: 'guild-1', provider: 'codex', nativeId: SUCCESSOR_ID, workspace: dir }, { intakeCutoff: '100' });
    state.markIntakeBoundary(OTHER_CHANNEL, READINESS.READY);
  }
  t.after(async () => {
    t.mock.timers.reset();
    for (const gateway of gateways) await gateway.stop();
    for (const store of stores) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const channel = {
    id: CHANNEL, guildId: 'guild-1', topic: '', permissionsFor: () => historyPermissions(),
    messages: { fetch: async () => ({ react: async () => {} }) },
    async send(payload) { notices.push(payload.content); return { id: 'fixture-reply' }; }
  };
  const otherChannel = { ...channel, id: OTHER_CHANNEL };
  const channelFor = id => id === OTHER_CHANNEL ? otherChannel : channel;
  const command = path.join(dir, 'app-server-fixture-550');
  const installFixtureApp = mode => {
    fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(STUB)});\n`, { mode: 0o700 });
    fs.chmodSync(command, 0o700);
    fs.writeFileSync(path.join(home, 'fake-codex-mode'), mode);
  };
  const createGateway = (store, app = command) => {
    const client = {
      user: { id: 'fixture-bot' }, channels: { fetch: async id => channelFor(id) },
      on() {}, off() {}, async login() {}, async destroy() {}
    };
    const provider = new CodexProvider({ command: app, root, run: (file, submission, options) => {
      attempts.push(submission.text.match(/\[\[discord-surface:(\d+)\]\]/)?.[1]);
      return runCodex(file, submission, options);
    } });
    const gateway = new DiscordGateway({ state: store, stateDir: dir, client, recoveryOptions: { codexSessionRoot: root },
      fetchHistory: async (source, { after }) =>
        history.filter(message => message.channelId === source.id && BigInt(message.id) > BigInt(after ?? 0)),
      providers: { codex: { dispatch: provider.dispatch.bind(provider), observe: async () => ({ text: 'fixture reply' }) } }
    });
    gateways.push(gateway);
    return gateway;
  };
  const message = (id, channelId) => ({ ...discordMessage({ id, channelId }), channel: channelFor(channelId) });
  const deliver = (gateway, id, channelId = CHANNEL) => {
    const input = message(id, channelId);
    history.push(input);
    return gateway.consumer.handleMessage(input, undefined, state.getBinding(channelId));
  };
  // A message behind a held one waits for it, so only its intake is awaited.
  const accept = async (gateway, id) => {
    deliver(gateway, id).catch(() => {});
    for (let turn = 0; turn < 200 && gateway.state.getMessage(id)?.state !== MESSAGE_STATES.ACCEPTED; turn++) await nextTurn();
    assert.equal(gateway.state.getMessage(id)?.state, MESSAGE_STATES.ACCEPTED);
  };
  const advance = async ms => {
    for (let elapsed = 0; elapsed < ms; elapsed += 10_000) {
      t.mock.timers.tick(10_000);
      for (let turn = 0; turn < 20; turn++) await nextTurn();
    }
  };
  const status = () => {
    const deadline = path.join(dir, '550-status-deadline.cjs');
    fs.writeFileSync(deadline, 'setTimeout(() => process.exit(124), 15000).unref();');
    const proc = spawnSync(process.execPath, ['--require', deadline, require.resolve('../src/cli'), 'status', '--db', db, '--state-dir', dir], {
      cwd: dir, env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir }, encoding: 'utf8'
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  return { state, dir, db, root, stores, attempts, notices, command, installFixtureApp, createGateway, deliver, accept, advance, status, secretFile };
}

const permanentErrors = [
  ['ENOENT', /Gateway PATH/, fixture => fixture.command],
  ['EACCES', /permission to run the executable/, fixture => {
    fs.writeFileSync(fixture.command, 'Non-executable file', { mode: 0o600 });
    return fixture.command;
  }],
  ['ENOTDIR', /parent components are directories/, fixture => {
    fs.writeFileSync(fixture.command, 'Regular file', { mode: 0o600 });
    return path.join(fixture.command, 'app-server');
  }]
];

for (const [code, fix, commandPath] of permanentErrors) {
  test(`${code} holds the session after one launch attempt and reports how to fix it`, async t => {
    const h = setup(t);
    const gateway = h.createGateway(h.state, commandPath(h));
    await gateway.start(h.secretFile);
    const bindingStatus = () => h.status().bindings.find(binding => binding.channelId === CHANNEL);
    const bindingBefore = bindingStatus();
    await h.deliver(gateway, '101');
    assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
    await Promise.all([...gateway.inFlight]);

    assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), false,
      `${code} must not arm the delivery retry: ${h.state.getMessage('101').error}`);
    await h.advance(10 * 60_000);
    assert.deepEqual(h.attempts, ['101']);
    await h.accept(gateway, '102');
    await h.advance(10 * 60_000);
    assert.deepEqual(h.attempts, ['101']);
    assert.deepEqual(['101', '102'].map(id => h.state.getMessage(id).state), [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.ACCEPTED]);
    const status = h.status();
    assert.deepEqual(status.bindings.find(binding => binding.channelId === CHANNEL), bindingBefore);
    const held = status.held.find(message => message.messageId === '101');
    assert.match(held.error, new RegExp(code));
    assert.match(held.error, fix);
    assert.ok(held.heldSince);
    const notices = h.notices.filter(text => text.startsWith('A delivery attempt'));
    assert.deepEqual(notices, []);
  });
}

test('courier delivery keeps its original launch error', async t => {
  const { dir, root, command } = setup(t);
  const provider = new CodexProvider({ command, root });
  const recipientId = '33333333-3333-4333-8333-333333333333';
  const outcome = await provider.dispatchCourier({
    type: 'discord-surface:courier:v1', attemptId: '550-courier', messageId: '101', prompt: 'fixture', payloadHash: 'fixture',
    parent: { nativeId: recipientId }, recipient: { threadId: recipientId },
    courier: { provider: 'codex', nativeId: CODEX_ID, workspace: dir, recipientThreadId: recipientId }
  });
  assert.equal(outcome.status, 'not_submitted');
  assert.match(outcome.error.message, /ENOENT$/);
  assert.equal(outcome.appServerStartFailed, undefined);
});

test('an early exit leaves the binding ready and the timed retry delivers', async t => {
  const h = setup(t);
  h.installFixtureApp('exit-before-init');
  const gateway = h.createGateway(h.state);
  await gateway.start(h.secretFile);
  await h.deliver(gateway, '101');
  assert.equal(h.state.getBinding(CHANNEL).readiness, READINESS.READY);
  assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), true);
  assert.equal(h.notices.filter(text => text.includes('The Gateway will retry it on its own.')).length, 1);

  h.installFixtureApp('ok');
  t.mock.timers.tick(1000);
  const submitted = () => h.state.listReceiptsOfKind('submitted').map(receipt => receipt.discord_id);
  const deadline = performance.now() + 15_000;
  while (!submitted().length && performance.now() < deadline) await nextTurn();
  assert.deepEqual(submitted(), ['101']);
  assert.deepEqual(h.attempts, ['101', '101']);
});

test('a launch failure cancels an already queued retry for the same message', async t => {
  const h = setup(t);
  h.installFixtureApp('exit-before-init');
  const gateway = h.createGateway(h.state);
  await gateway.start(h.secretFile);
  await h.deliver(gateway, '101');
  assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), true);

  fs.chmodSync(h.command, 0o600);
  await gateway.reconcilePending();
  await gateway.consumer.waitForNativeWork();
  assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), false);
  assert.deepEqual(h.attempts, ['101', '101']);
  assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
});

test('a working Gateway restart submits both held messages once in intake order', async t => {
  const h = setup(t);
  const gateway = h.createGateway(h.state);
  await gateway.start(h.secretFile);
  await h.deliver(gateway, '101');
  assert.equal(h.state.getBinding(CHANNEL).readiness, READINESS.READY);
  await h.accept(gateway, '102');
  await gateway.stop();

  h.installFixtureApp('ok');
  const reopened = new SurfaceState(h.db);
  h.stores.push(reopened);
  reopened.recoverAfterRestart();
  const restarted = h.createGateway(reopened);
  await restarted.start(h.secretFile);
  assert.equal(reopened.getBinding(CHANNEL).readiness, READINESS.READY);
  await restarted.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await restarted.consumer.waitForNativeWork();
  assert.deepEqual(reopened.listReceiptsOfKind('submitted').map(receipt => receipt.discord_id), ['101', '102']);
  assert.deepEqual(h.attempts, ['101', '101', '102']);
});

const passingLaunchFailures = [
  ...['EMFILE', 'ENFILE', 'EAGAIN'].map(code => [`${code} thrown by the spawn`, code, thrownBySpawn(code)]),
  ...['EMFILE', 'ENFILE'].map(code => [`${code} reported on a child with no pipes`, code, refusedBySystem(code)])
];

for (const [name, code, launch] of passingLaunchFailures) {
  test(`${name}: the Gateway keeps running, retries on its timer and delivers another session meanwhile`, async t => {
    const reached = processEscapes(t);
    const h = setup(t, { otherSession: true });
    h.installFixtureApp('ok');
    replaceNextAppServerSpawn(t, h.command, launch);
    const gateway = h.createGateway(h.state);
    await gateway.start(h.secretFile);
    await h.deliver(gateway, '101');
    for (let turn = 0; turn < 20; turn++) await nextTurn();

    assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
    assert.match(h.state.getMessage('101').error, new RegExp(code));
    assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), true);
    assert.equal(h.notices.filter(text => text.includes('The Gateway will retry it on its own.')).length, 1);

    const submitted = () => h.state.listReceiptsOfKind('submitted').map(receipt => receipt.discord_id);
    await h.deliver(gateway, '201', OTHER_CHANNEL);
    await waitFor(() => submitted().includes('201'));
    assert.deepEqual(submitted(), ['201']);

    t.mock.timers.tick(1000);
    await waitFor(() => submitted().includes('101'));
    assert.deepEqual(submitted(), ['201', '101']);
    assert.deepEqual(h.attempts, ['101', '201', '101']);
    assert.deepEqual(reached, []);
  });
}

test('ENOENT thrown by the spawn holds the session as an ENOENT reported later does', async t => {
  const reached = processEscapes(t);
  const h = setup(t);
  replaceNextAppServerSpawn(t, h.command, thrownBySpawn('ENOENT'));
  const gateway = h.createGateway(h.state);
  await gateway.start(h.secretFile);
  await h.deliver(gateway, '101');
  await Promise.all([...gateway.inFlight]);

  assert.equal(h.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(gateway.recoveryHandoff.isPending(RETRY_KEY), false);
  await h.advance(10 * 60_000);
  assert.deepEqual(h.attempts, ['101']);
  const held = h.status().held.find(message => message.messageId === '101');
  assert.match(held.error, /ENOENT/);
  assert.match(held.error, /Gateway PATH/);
  assert.deepEqual(h.notices.filter(text => text.startsWith('A delivery attempt')), []);
  assert.deepEqual(reached, []);
});
