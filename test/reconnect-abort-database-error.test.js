'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCENARIO = path.join(__dirname, 'helpers', 'reconnect-abort-database-error.cjs');

test('a Discord disconnect that aborts reply delivery while the database is locked keeps the process running', { timeout: 60_000 }, () => {
  const result = spawnSync(process.execPath, [SCENARIO], { encoding: 'utf8', timeout: 45_000 });
  assert.equal(result.status, 0, `scenario exited ${result.status} ${result.signal || ''}: ${result.stderr}`);
  const report = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(report.ready, false, 'the disconnect still pauses the Gateway');
  assert.equal(report.outcome, 'rejected: database is locked', 'the recovery caller sees the failure');
  assert.deepEqual(report.lines.filter(line => / callback failed: /.test(line)).sort(), [
    'Discord shard disconnect callback failed: database is locked',
    'reply delivery abort callback failed: database is locked'
  ]);
});
