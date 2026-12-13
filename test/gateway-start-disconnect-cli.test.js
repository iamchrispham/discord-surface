'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLI_PATH, CODEX_ID, fixture, processStartTime, waitForCondition } = require('./surface-fixtures');
const { READINESS } = require('../src/state');

for (const mode of ['early ready', 'late ready', 'no ready', 'before wake attaches']) {
  test(`run stays up after startup disconnect with ${mode}`, { timeout: 25_000 }, async t => {
    const { dir, state } = fixture();
    const { secretFile } = state.requireConfig();
    fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    state.bind({ channelId: '1000', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    state.setIntakeBaseline('1000', '100', 'fixture');
    state.markIntakeBoundary('1000', READINESS.READY);
    state.close();

    const env = { ...process.env, DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_692_CLI_MODE: mode,
      NODE_OPTIONS: `--require=${path.join(__dirname, 'helpers', 'start-disconnect-cli.cjs')}` };
    const child = spawn(process.execPath, [CLI_PATH, 'run', '--state-dir', dir], {
      env, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    const pid = child.pid;
    const startTime = processStartTime(pid);
    const exited = once(child, 'exit');
    const events = [];
    let stderr = '';
    child.on('message', event => events.push(event));
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const waitFor = async (phase, reason) => {
      const event = () => events.find(item => item.phase === phase && (!reason || item.reason === reason));
      await waitForCondition(() => event() || child.exitCode !== null || child.signalCode !== null, 8000);
      assert.ok(event(), `run never reached ${phase}: ${stderr}`);
      return event();
    };
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        assert.equal(processStartTime(pid), startTime);
        child.kill('SIGTERM');
      }
      const deadline = AbortSignal.timeout(10_000);
      const limit = once(deadline, 'abort').then(() => { throw new Error('run did not exit within the stop bound'); });
      return Promise.race([exited, limit]);
    };
    t.after(async () => {
      try { await stop(); }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    const status = () => JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'status', '--state-dir', dir], { env, encoding: 'utf8' }));
    await waitFor('recover', 'startup');
    if (mode !== 'before wake attaches') child.send(mode === 'early ready' ? 'early' : 'down');
    assert.deepEqual(await waitFor('started'), { phase: 'started', started: true, transport: false });
    const down = status();
    assert.equal(down.gateway.state, 'running');
    assert.equal(down.gateway.pid, pid);
    assert.equal(down.gateway.connection, 'unverified-live');
    assert.equal(down.bindings[0].readiness, READINESS.RECOVERING);
    await waitFor('wake');
    assert.deepEqual(events.filter(event => event.phase === 'reconcile'), []);
    if (mode !== 'no ready') {
      if (mode !== 'early ready') child.send('ready');
      await waitFor('recover', 'reconnect');
      child.send('release');
      assert.equal((await waitFor('ready')).transport, true);
      assert.equal(status().bindings[0].readiness, READINESS.READY);
      assert.equal(events.filter(event => event.phase === 'recover' && event.reason === 'reconnect').length, 1);
    }
    assert.deepEqual(await stop(), [0, null]);
    assert.ok(events.some(event => event.phase === 'destroy'));
    assert.equal(status().gateway.state, 'stopped');
  });
}
