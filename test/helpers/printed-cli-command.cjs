'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const cli = path.resolve(__dirname, '../../src/cli.js');
const deadline = 'data:text/javascript,setTimeout(() => process.exit(124), 5000).unref()';

function runPrintedCommand(command, defaultStore) {
  assert.match(command, /^discord-surface /);
  const script = 'node="$1"; cli="$2"; deadline="$3";\n' +
    'discord-surface() { exec "$node" --import "$deadline" "$cli" "$@"; }\n' + command;
  const result = spawnSync('/bin/bash', ['-c', script, 'printed-command', process.execPath, cli, deadline], {
    encoding: 'utf8', timeout: 6000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, BASH_ENV: '', DISCORD_SURFACE_DIR: defaultStore }
  });
  assert.ifError(result.error);
  return { exit: result.status, output: result.stdout ? JSON.parse(result.stdout) : null, error: result.stderr };
}

module.exports = { runPrintedCommand };
