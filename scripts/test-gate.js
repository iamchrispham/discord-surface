'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { runFullGate, nodeOptionTokens } = require('./full-gate');

const root = path.resolve(__dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// test/test-registration.test.js imports this, so registration and the runner agree on which test files run.
const RUNNABLE_TEST_FILE = /^test\/.+\.(?:js|cjs)$/;

function unrunnableTestFile(file) {
  if (RUNNABLE_TEST_FILE.test(file)) return null;
  const fromRoot = path.relative(root, path.resolve(root, file));
  if (RUNNABLE_TEST_FILE.test(fromRoot)) return `${file} cannot run as written: pass it as ${fromRoot}`;
  return `${file} cannot run: the test runner runs only .js and .cjs files under test/, so rename or move it`;
}

function selectionRefusal(suites, projectRoot = root) {
  const unrunnable = suites.find(file => !file.startsWith('-') && unrunnableTestFile(file));
  if (unrunnable) return unrunnableTestFile(unrunnable);
  const registered = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).scripts.test.split(/\s+/).slice(2);
  const selectionOption = /^--test(?:-name-pattern|-skip-pattern|-only|-shard)(?:=|$)/;
  const explicitFiles = suites.every(file => RUNNABLE_TEST_FILE.test(file));
  const completeList = suites.length > 0 && explicitFiles && new Set(suites).size === suites.length && JSON.stringify(suites) === JSON.stringify(registered);
  const selectionRequested = nodeOptionTokens(process.env.NODE_OPTIONS || '').some(token => selectionOption.test(token.replace(/_/g, '-')));
  return completeList && !selectionRequested ? null : 'test gate requires the complete registered suite list without selection options';
}

function pythonTestEnvironment(environment = process.env) {
  const isolated = { ...environment, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of ['PYTHONPATH', 'PYTHONUSERBASE', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONEXECUTABLE', 'PYTHONINSPECT']) {
    delete isolated[name];
  }
  delete isolated.PYTHONPYCACHEPREFIX;
  if (environment.DISCORD_SURFACE_GATE_SCRATCH) {
    isolated.PYTHONPYCACHEPREFIX = path.join(environment.DISCORD_SURFACE_GATE_SCRATCH, 'python-pycache');
  }
  return isolated;
}

async function body(suites) {
  const refusal = selectionRefusal(suites);
  if (refusal) {
    process.stderr.write(refusal + '\n');
    return 4;
  }
  const commands = [
    [npm, ['run', 'build']],
    [npm, ['run', 'typecheck']],
    [process.execPath, ['--test', '--test-concurrency=1', ...suites]]
  ];
  for (const [command, args] of commands) {
    if (command === process.execPath) process.stdout.write('FULL_GATE_TEST_ARGUMENTS=' + JSON.stringify(suites) + '\n');
    const env = { ...process.env };
    if (command === process.execPath) {
      delete env.NODE_TEST_CONTEXT;
      Object.assign(env, pythonTestEnvironment(env));
    }
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env });
    if (result.error) throw result.error;
    if (result.signal) return 128 + os.constants.signals[result.signal];
    if (result.status !== 0) return result.status;
  }
  return 0;
}

function main(suites = process.argv.slice(2)) {
  const refusal = selectionRefusal(suites);
  if (refusal) {
    process.stderr.write(refusal + '\n');
    process.exitCode = 4;
    return;
  }
  runFullGate(root, 'test', __filename, suites)
    .then(code => { process.exitCode = code; })
    .catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}

if (require.main === module) main();

module.exports = { runBody: body, pythonTestEnvironment, selectionRefusal, unrunnableTestFile };
