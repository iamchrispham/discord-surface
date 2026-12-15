'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const missing = 'discord-surface agent message build is missing; run npm run build before starting';
const incomplete = 'discord-surface build is out of date or incomplete; run npm run build before starting';

function startHook(t, { omit, nodeOptions, maintenance = false } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-740-hook-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const pkg = path.join(scratch, 'package');
  fs.cpSync(path.join(root, 'src'), path.join(pkg, 'src'), { recursive: true });
  if (omit) {
    const dist = path.join(root, 'dist');
    const absent = path.join(dist, omit);
    assert.ok(fs.statSync(absent).isFile(), `fixture must omit a built file: ${omit}`);
    fs.cpSync(dist, path.join(pkg, 'dist'), { recursive: true, filter: source => source !== absent });
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(pkg, 'node_modules'), 'dir');
  const database = path.join(scratch, 'surface.sqlite');
  if (maintenance) {
    const db = new DatabaseSync(database);
    db.exec('CREATE TABLE hook_fixture(value TEXT)');
    db.close();
    fs.writeFileSync(database + '.maintenance', JSON.stringify({ pid: process.pid, start: 'fixture' }));
  } else {
    fs.writeFileSync(database, 'placeholder');
  }
  const deadline = path.join(scratch, 'deadline.cjs');
  fs.writeFileSync(deadline, 'setTimeout(() => process.exit(124), 5000).unref();');

  return spawnSync(process.execPath, [
    '--no-warnings', '--require', deadline, path.join(pkg, 'src/cli.js'), 'courier-guard',
    '--state-dir', scratch, '--db', database, '--courier-route-id', 'test'
  ], {
    cwd: scratch,
    env: {
      HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
      ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {})
    },
    input: '{}',
    encoding: 'utf8'
  });
}

function assertDenial(result, reason) {
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr.trim(), reason);
  assert.deepEqual(JSON.parse(result.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  });
}

test('the public hook keeps its exit status and advice when there is no build', t => {
  assertDenial(startHook(t), missing);
});

test('the public hook advises rebuilding when the nested refusal module is missing', t => {
  assertDenial(startHook(t, { omit: 'state/thread-enrollment/refusals.js', nodeOptions: '--no-warnings' }), incomplete);
});

for (const file of ['state/agent-request-withdrawal.js', 'agent-presentation.js']) {
  test(`the public hook advises rebuilding when its first load of ${file} is missing`, t => {
    assertDenial(startHook(t, { omit: file }), incomplete);
  });
}

test('the public hook advises rebuilding when the maintenance check first needs a missing built file', t => {
  const result = startHook(t, { omit: 'claude/socket-ownership/lock-owner.js', maintenance: true });
  assertDenial(result, `state database is not usable: ${incomplete}`);
});
