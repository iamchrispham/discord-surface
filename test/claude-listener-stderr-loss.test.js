'use strict';

const {
  test, assert, fs, path, spawn, once, socketOwnership, socketPath, requestOverSocket,
  SUITE_HOME_ROOT, SUITE_SHARED_TEMP_ROOT
} = require('./claude-socket-recovery-fixture');
const { fixture, CLAUDE } = require('./ordinary-claude-scenarios/fixture.cjs');
const { READINESS } = require('../src/state');

// A backstop only: a healthy child exits in well under a second, and a loaded machine still has room.
const CHILD_DEADLINE_MS = 60000;

const CHILD_SCRIPT = `
  const fs = require('node:fs');
  const os = require('node:os');
  const [listenersPath, statePath, cliPath, command, dbPath, stateDir, nativeId, socketPath, homeRoot, tempRoot, mode, deadlineMs] = process.argv.slice(1);
  setTimeout(() => process.exit(124), Number(deadlineMs)).unref();
  const report = line => fs.writeSync(1, line + '\\n');
  process.on('uncaughtExceptionMonitor', error => report('uncaught ' + error.code + ' ' + error.syscall));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ ...originalUserInfo(), homedir: homeRoot });
  const originalRealpath = fs.realpathSync;
  fs.realpathSync = (target, ...args) => String(target) === '/tmp' ? tempRoot : originalRealpath(target, ...args);
  const { SurfaceState, READINESS } = require(statePath);
  const state = new SurfaceState(dbPath);
  const commands = require(listenersPath)({
    openState: () => ({ paths: { stateDir, db: dbPath }, state }),
    required: (args, key) => args[key],
    requestGatewayRecovery: () => ({ requested: true }),
    cliPath
  });
  commands[command]({ 'native-id': nativeId, socket: socketPath }).then(() => {
    const binding = state.findNativeBinding(nativeId, 'claude');
    // What the Gateway's recovery check does once the listener answers its identity probe.
    state.setBindingReadiness(binding.channelId, READINESS.READY, null, binding);
    const getBinding = state.getBinding;
    state.getBinding = () => {
      state.getBinding = getBinding;
      throw new Error('simulated binding read failure');
    };
    if (mode === 'revoke-fails') {
      state.setBindingReadiness = () => {
        report('revoke attempt');
        throw new Error('simulated readiness revoke failure');
      };
    }
    if (mode === 'close-fails') {
      state.close = () => {
        report('close attempt');
        throw new Error('simulated state close failure');
      };
    }
    report('attached');
  }, error => {
    report('rejected ' + error.message);
    process.exit(3);
  });
`;

function startListener(t, command, f, mode) {
  const child = spawn(process.execPath, ['-e', CHILD_SCRIPT, path.resolve('src/cli/claude-listeners.js'), path.resolve('src/state.js'),
    path.resolve('src/cli.js'), command, f.db, f.dir, CLAUDE, f.socketPath, SUITE_HOME_ROOT, SUITE_SHARED_TEMP_ROOT, mode,
    String(CHILD_DEADLINE_MS)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
  });
  let reported = '';
  child.stdout.setEncoding('utf8');
  const attached = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      reported += chunk;
      if (reported.includes('attached\n')) resolve();
    });
    exited.then(([code, signal]) => reject(new Error(`listener exited before attaching: ${JSON.stringify({ code, signal, reported })}`)));
  });
  child.stderr.resume();
  return { child, exited, attached, lines: () => reported.split('\n').filter(Boolean) };
}

// Forces the shipping write: the identity handler logs a failed binding read through the listener's stderr logger.
async function failIdentityReadWithStderrGone(listener, socket) {
  await listener.attached;
  listener.child.stderr.destroy();
  await requestOverSocket(socket).catch(() => {});
}

async function outcome(listener, f) {
  const [code, signal] = await listener.exited;
  return {
    code,
    signal,
    lines: listener.lines(),
    readiness: f.state.getBinding(f.binding.channelId).readiness,
    readinessDetail: f.state.getBindingReadinessReceipt(f.binding.channelId)?.detail ?? null,
    lockHeld: socketOwnership.readSocketLockOwnerSnapshot(socketOwnership.lockPathForSocket(f.socketPath)) !== undefined,
    socketExists: fs.existsSync(f.socketPath)
  };
}

// The channel's transport-close hook (beforeTransportClose) revokes once more inside the same stop.
const COMMANDS = [['claudeMonitor', 'Claude Monitor', 1], ['claudeChannel', 'Claude channel', 2]];

for (const [command, label, revokeAttempts] of COMMANDS) {
  const released = { code: 1, signal: null, readiness: READINESS.UNAVAILABLE, readinessDetail: `${label} unavailable`, lockHeld: false, socketExists: false };

  test(`${command} that loses its stderr reader after attaching revokes readiness and releases its socket and lock`, { timeout: 90000 }, async t => {
    const f = fixture(t, { endpoint: socketPath(t) });
    const listener = startListener(t, command, f, 'read-fails');
    await failIdentityReadWithStderrGone(listener, f.socketPath);
    assert.deepEqual(await outcome(listener, f), { ...released, lines: ['attached'] });
  });

  test(`${command} whose stop fails while its stderr reader is gone stops once and exits`, { timeout: 90000 }, async t => {
    const f = fixture(t, { endpoint: socketPath(t) });
    const listener = startListener(t, command, f, 'close-fails');
    await failIdentityReadWithStderrGone(listener, f.socketPath);
    assert.deepEqual(await outcome(listener, f), { ...released, lines: ['attached', 'close attempt'] });
  });

  test(`${command} whose readiness revoke fails while its stderr reader is gone still releases its socket and lock`, { timeout: 90000 }, async t => {
    const f = fixture(t, { endpoint: socketPath(t) });
    const listener = startListener(t, command, f, 'revoke-fails');
    await failIdentityReadWithStderrGone(listener, f.socketPath);
    assert.deepEqual(await outcome(listener, f),
      { ...released, readiness: READINESS.READY, readinessDetail: null, lines: ['attached', ...Array(revokeAttempts).fill('revoke attempt')] });
  });
}
