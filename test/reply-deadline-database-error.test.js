'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCENARIO = path.join(__dirname, 'helpers', 'reply-deadline-database-error.cjs');

test('a database error at the reply deadline keeps the process running and fails the caller', { timeout: 60_000 }, () => {
  const result = spawnSync(process.execPath, [SCENARIO], { encoding: 'utf8', timeout: 45_000 });
  assert.equal(result.status, 0, `scenario exited ${result.status} ${result.signal || ''}: ${result.stderr}`);
  const report = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(report.outcome, 'rejected: database is locked', 'reconcilePending must reject, not hang');
  assert.notEqual(report.state, 'replied');
  assert.match(result.stderr, /Discord recovery deadline callback failed: database is locked/);
});
