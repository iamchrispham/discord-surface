'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLI_PATH, CODEX_ID, fixture, lockfRun } = require('./surface-fixtures');
const { READINESS } = require('../src/state');

function run(t, mode) {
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
  const child = spawnSync(process.execPath, ['--require', preloader, CLI_PATH, 'run', '--state-dir', dir], {
    encoding: 'utf8', env: { ...process.env, DISCORD_SURFACE_LOCK_HELD: '1', GATEWAY_START_CLOSE_FIXTURE: mode }
  });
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
  return child;
}

test('run reports the terminal startup close and exits nonzero', { timeout: 25_000 }, t => {
  const child = run(t, 'terminal');
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr.trim(), 'discord-surface: Discord refused Gateway startup (4014: disallowed intents)');
});

test('run stays up through a reconnectable startup close and recovers on ready', { timeout: 25_000 }, t => {
  const child = run(t, 'reconnectable');
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), 'recovered after disconnected startup');
  assert.equal(child.stderr.trim(), 'discord-surface: Discord Gateway is up and waiting for the connection to be ready');
});

test('run reports the startup disconnect once, exits nonzero and releases the bind lock', { timeout: 25_000 }, t => {
  const child = run(t, 'reported');
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.deepEqual(child.stderr.trim().split('\n').map(line =>
    line.replace(/^discord-surface: \d{4}-\S+ /, 'discord-surface: ')), [
    'discord-surface: Discord Gateway ready',
    'discord-surface: Discord Gateway disconnected',
    'discord-surface: Discord Gateway ready',
    'discord-surface: Discord disconnected during startup intake recovery'
  ]);
});
