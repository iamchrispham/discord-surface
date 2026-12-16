'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLI_PATH, CODEX_ID, fixture, lockfRun, processStartTime } = require('./surface-fixtures');
const { READINESS } = require('../src/state');

function prepare(t, mode) {
  const { dir, state } = fixture();
  const { secretFile } = state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.bind({ channelId: '1000', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir },
    { intakeCutoff: '100' });
  state.setIntakeBaseline('1000', '100', 'fixture');
  state.markIntakeBoundary('1000', READINESS.READY);
  state.close();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const preloader = path.join(__dirname, 'helpers', 'start-disconnect-cli.cjs');
  return { dir, args: ['--require', preloader, CLI_PATH, 'run', '--state-dir', dir],
    env: { ...process.env, DISCORD_SURFACE_LOCK_HELD: '1', GATEWAY_START_CLOSE_FIXTURE: mode } };
}

function assertStopped(t, dir, child) {
  const bindLock = path.join(dir, 'runtime-bind.lock');
  const pidPresent = fs.existsSync(path.join(dir, 'runtime.pid'));
  t.diagnostic(JSON.stringify({ exit: child.status, stderr: child.stderr?.trim(),
    pidFile: pidPresent, bindLockFile: fs.existsSync(bindLock) }));
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.ok(fs.existsSync(bindLock));
  const lock = lockfRun(bindLock, 'process.stdout.write("acquired")');
  assert.equal(lock.status, 0, lock.stderr);
  assert.equal(lock.stdout, 'acquired');
  assert.equal(pidPresent, false);
  t.diagnostic(JSON.stringify({ lockReacquired: true }));
}

function run(t, mode) {
  const { dir, args, env } = prepare(t, mode);
  const child = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  assertStopped(t, dir, child);
  return child;
}

function logLines(child) {
  return child.stderr.trim().split('\n').map(line =>
    line.replace(/^discord-surface: \d{4}-\S+ /, 'discord-surface: '));
}

test('run stays up through a reconnectable startup close and recovers on ready', { timeout: 25_000 }, t => {
  const child = run(t, 'reconnectable');
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), 'recovered after disconnected startup');
  assert.deepEqual(logLines(child), [
    'discord-surface: Discord Gateway ready',
    'discord-surface: Discord Gateway disconnected',
    'discord-surface: Discord Gateway ready'
  ]);
});

const finalLog = 'discord-surface: Discord shard disconnected (close code 4014, shard 7): Disallowed intents';
const finalError = 'discord-surface: Discord Gateway cannot reconnect (close code 4014, shard 7): Disallowed intents';
const destroyed = 'client destroyed after listeners were removed';

test('run reports the startup disconnect once, exits nonzero and releases the bind lock', { timeout: 25_000 }, t => {
  const child = run(t, 'terminal');
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.deepEqual(logLines(child), [
    'discord-surface: Discord Gateway ready',
    'discord-surface: Discord Gateway disconnected',
    finalLog,
    'discord-surface: Discord Gateway ready',
    `discord-surface: Discord disconnected during startup intake recovery. ${finalError.replace('discord-surface: ', '')}`
  ]);
});

for (const [mode, scenario, suffix] of [
  ['registration-signal', 'a later signal', ''],
  ['registration-stop-error', 'a failing cleanup', '. Gateway stop failed: simulated destroy failure']
]) {
  test(`a final close during registration keeps exit 1 through ${scenario}`, { timeout: 25_000 }, t => {
    const child = run(t, mode);
    const reason = `Blocked\\u000a${'x'.repeat(187)}`;
    const detail = `(close code 4014, shard 7): ${reason}`;
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout.trim(), destroyed);
    assert.deepEqual(logLines(child), [
      'discord-surface: Discord Gateway ready',
      'discord-surface: Discord Gateway disconnected',
      `discord-surface: Discord shard disconnected ${detail}`,
      `discord-surface: Discord Gateway cannot reconnect ${detail}${suffix}`
    ]);
  });
}

test('a running final close exits 1 after ordered stop and keeps the first close through later events', { timeout: 25_000 }, t => {
  const child = run(t, 'running-final');
  assert.equal(child.status, 1, child.stderr);
  assert.equal(child.stdout.trim(), destroyed);
  assert.deepEqual(logLines(child), [
    'discord-surface: Discord Gateway ready', 'discord-surface: Discord Gateway disconnected', finalLog, finalError
  ]);
});

test('signal stop exits 0 even with a final close during shutdown and a close from destroy', { timeout: 25_000 }, async t => {
  const { dir, args, env } = prepare(t, 'running-signal');
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = once(child, 'close');
  t.after(() => exited);
  const startedAt = processStartTime(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [notice] = await Promise.race([once(child, 'message'), exited.then(() => [])]);
  assert.equal(notice, 'running', stderr);
  assert.equal(processStartTime(child.pid), startedAt);
  assert.equal(child.kill('SIGTERM'), true);
  const [status, signal] = await exited;
  assertStopped(t, dir, { status, signal, stderr });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), destroyed);
  assert.deepEqual(logLines({ stderr }), ['discord-surface: Discord Gateway ready']);
});

test('a failed stop still exits 1 with both the first final close and the cleanup error', { timeout: 25_000 }, t => {
  const child = run(t, 'running-stop-error');
  assert.equal(child.status, 1, child.stderr);
  assert.equal(child.stdout.trim(), destroyed);
  assert.deepEqual(logLines(child), [
    'discord-surface: Discord Gateway ready', 'discord-surface: Discord Gateway disconnected', finalLog,
    `${finalError}. Gateway stop failed: simulated destroy failure`
  ]);
});
