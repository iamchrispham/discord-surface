'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { runLiaisonDraft } = require('../src/liaison');
const { CLI_PATH, liaisonReceiptFixture, waitForFile, waitForChild } = require('./surface-fixtures');
const { CHILD_SELF_EXIT_MS, CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

const pendingTimers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;

// No pid, so a kill reaches only this object. It exits a tick after a signal it obeys, as a real child does.
class FakeChild extends EventEmitter {
  constructor(exitsOn) {
    super();
    this.exitsOn = exitsOn;
    this.signals = [];
    this.exitCode = null;
    this.signalCode = null;
    this.stdin = { end() {} };
  }

  kill(signal) {
    this.signals.push(signal);
    if (this.exitsOn.includes(signal)) setImmediate(() => { this.signalCode = signal; this.emit('exit', null, signal); });
    return true;
  }
}

async function cancelDraft(child, terminationGraceMs) {
  const { state } = liaisonReceiptFixture();
  const controller = new AbortController();
  const before = pendingTimers();
  const pending = runLiaisonDraft({ state, receiptId: '101', signal: controller.signal, timeoutMs: CHILD_KILL_MS, terminationGraceMs, spawnProcess: () => child });
  controller.abort();
  const result = await pending;
  const leftover = pendingTimers() - before;
  state.close();
  return { result, leftover };
}

test('simulated: liaison cancel leaves no grace timer once the child exits on SIGTERM', async () => {
  const child = new FakeChild(['SIGTERM']);
  const { result, leftover } = await cancelDraft(child, CHILD_KILL_MS);
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.equal(leftover, 0, 'a timer was still pending after the draft returned');
});

test('simulated: liaison cancel leaves no post-kill timer once the child exits on SIGKILL', async () => {
  const child = new FakeChild(['SIGKILL']);
  const { result, leftover } = await cancelDraft(child, 1);
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(leftover, 0, 'a timer was still pending after the draft returned');
});

test('simulated: public liaison cancel exits once its child is gone, not when the grace ends', async () => {
  const { state, dir } = liaisonReceiptFixture();
  state.close();
  const preloadPath = path.join(dir, 'liaison-grace-preload.cjs');
  const childPidPath = path.join(dir, 'liaison-grace-child.pid');
  fs.writeFileSync(preloadPath, `
const childProcess = require('node:child_process');
const { publishFixtureFile } = require(${JSON.stringify(path.join(__dirname, 'fixture-publication.js'))});
const originalSpawn = childProcess.spawn;
childProcess.spawn = (_command, _args, options) => {
  const child = originalSpawn(process.execPath, ['-e', 'process.stdin.resume(); setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS});'], options);
  publishFixtureFile(process.env.DISCORD_SURFACE_TEST_CHILD_PID, String(child.pid));
  return child;
};
const liaison = require(${JSON.stringify(path.join(__dirname, '../src/liaison.js'))});
const runLiaisonDraft = liaison.runLiaisonDraft;
liaison.runLiaisonDraft = options => runLiaisonDraft({ ...options, terminationGraceMs: ${CHILD_TEST_TIMEOUT_MS} });
`, { mode: 0o600 });
  const cli = spawn(process.execPath, [CLI_PATH, 'liaison', 'draft', '--state-dir', dir, '--receipt-id', '101'], {
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--require ${preloadPath}`,
      DISCORD_SURFACE_TEST_CHILD_PID: childPidPath
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', chunk => { stdout += chunk; });
  cli.stderr.on('data', chunk => { stderr += chunk; });
  const exited = waitForChild(cli);
  let childPid = null;
  let deadline;
  try {
    await waitForFile(childPidPath);
    childPid = Number(fs.readFileSync(childPidPath, 'utf8'));
    process.kill(cli.pid, 'SIGTERM');
    const exit = await Promise.race([exited, new Promise(resolve => { deadline = setTimeout(resolve, CHILD_KILL_MS, null); })]);
    assert.ok(exit, `the CLI was still running ${CHILD_KILL_MS} ms after the cancel, short of its ${CHILD_TEST_TIMEOUT_MS} ms grace`);
    assert.equal(exit.code, 143, stderr);
    assert.equal(JSON.parse(stdout).reason, 'cancelled');
  } finally {
    clearTimeout(deadline);
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
    if (childPid) {
      try { process.kill(-childPid, 'SIGKILL'); } catch {}
    }
  }
});
