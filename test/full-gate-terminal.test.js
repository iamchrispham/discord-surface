'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { pythonTestEnvironment } = require('../scripts/test-gate');

const root = path.resolve(__dirname, '..');
for (const scenario of [
  'reason-order', 'required-hold', 'replacement-failure', 'blocked-delivery', 'phase-reserve',
  'large-publish-memory', 'large-required-files', 'expired-range-delivery', 'marker-delivery-error',
  'scratch-retirement-deadline',
  'finalizer-receipt', 'finalizer-handler', 'finalizer-creation', 'finalizer-clock',
  'linux-0', 'linux-17', 'linux-98', 'linux-marked', 'linux-multiple-markers', 'linux-journal-short-write',
  'linux-adopted-child-drain', 'linux-final-relay-reserve', 'linux-incomplete-marker', 'linux-post-exit-cancel',
  'linux-permanent-relay-failure', 'linux-verifier-cleanup', 'linux-setup-verifier-cleanup',
  'linux-child-marker-stderr-failure', 'linux-raw-marker-retirement-failure', 'linux-raw-marker-reason-withheld',
  'blocked-stderr-stdout-recoverable',
  'darwin-bootstrap', 'darwin-exception', 'darwin-large', 'darwin-job-priority',
  'public-rewrite-everywhere', 'public-darwin-tail', 'public-token-split', 'public-selection',
  'public-one-line-declaration', 'public-no-token',
  'public-replay-partial-write', 'public-replay-deadline', 'public-replay-short-read',
  'public-fallback-error', 'public-fallback-partial', 'public-fallback-blocked', 'public-fallback-expired',
  'public-run-exception', 'public-mid-run-exception',
  'cancel-window-linux', 'cancel-window-darwin', 'cancel-second-signal', 'cancel-real-signals', 'declaration-size',
  'guardian-exit-retired', 'guardian-exit-running', 'guardian-exit-missing', 'guardian-exit-unreadable',
  'prior-reason-linux-undrained', 'prior-reason-publication-fallback',
  'after-run-check-cancelled-released', 'after-run-check-cancelled-drain-refused', 'after-run-check-unexpected-state',
  'after-run-retirement-cancelled-guardian-lost',
  'cancel-during-declaration', 'cancel-after-window', 'cancel-scratch-failure', 'promoted-declaration-size',
  'cancel-during-staging', 'cancel-during-fallback-staging', 'cancel-slow-scratch-removal', 'cancel-group-signal'
]) {
  test('terminal output owner: ' + scenario, {
    timeout: 30000,
    skip: ['large-publish-memory', 'linux-post-exit-cancel'].includes(scenario) && process.platform !== 'linux'
  }, () => {
    const result = spawnSync(process.env.DISCORD_SURFACE_PYTHON || 'python3', [
      '-I', '-B', path.join(__dirname, 'helpers/full-gate-terminal.py'),
      path.join(root, 'scripts/full-gate/supervisor.py'), scenario
    ], {
      cwd: root, env: pythonTestEnvironment({ PATH: process.env.PATH }),
      encoding: 'utf8', timeout: 25000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
