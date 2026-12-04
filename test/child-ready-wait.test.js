'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { waitForChildReady, waitForChild } = require('./surface-fixtures');
const { CHILD_SELF_EXIT_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

function child(t, script) {
  const started = spawn(process.execPath, ['-e', `setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS}).unref(); ${script}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (started.exitCode === null && started.signalCode === null) started.kill('SIGKILL');
    await waitForChild(started);
  });
  let stdout = '';
  let stderr = '';
  started.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  started.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return { child: started, ready: () => stdout.includes('ready'), stderr: () => stderr };
}

test('a child that exits before its sign of life fails the wait with its exit and stderr', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const dying = child(t, "process.stderr.write('could not start'); process.exit(3)");
  const started = Date.now();
  await assert.rejects(waitForChildReady(dying.child, dying.ready, 'dying child', { stderr: dying.stderr }),
    /dying child exited before it was ready \(exit code 3, signal null\); stderr: could not start/);
  assert.ok(Date.now() - started < CHILD_SELF_EXIT_MS, 'the wait ran out its limit instead of seeing the exit');
});

test('a child that writes its sign of life and exits at once counts as ready', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const quick = child(t, "process.stdout.write('ready'); process.exit(0)");
  await waitForChild(quick.child);
  await waitForChildReady(quick.child, quick.ready, 'quick child');
});

test('a live child with no sign of life fails the wait at its limit', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const silent = child(t, 'setInterval(() => {}, 1000)');
  await assert.rejects(waitForChildReady(silent.child, silent.ready, 'silent child', { timeoutMs: 0 }),
    /timed out after 0 ms waiting for silent child to be ready/);
});
