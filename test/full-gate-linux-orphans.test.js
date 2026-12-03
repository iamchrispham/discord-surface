'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const PROJECT = path.resolve(__dirname, '..');
const GATE = path.join(PROJECT, 'scripts/full-gate.js');
const SUPERVISOR_SCRIPT = path.join(PROJECT, 'scripts/full-gate/supervisor.py');
const LINUX_ONLY = {
  skip: process.platform !== 'linux' && 'the orphan collection pass runs only in the Linux supervisor, which adopts orphans as a subreaper',
  timeout: 180000
};
// The exit-code test rewrites these exact supervisor lines; the pin below checks them on every platform.
const COLLECTION_PROBE = Object.freeze({
  entry: 'def reap_exited_orphans(body_pid):\n',
  bodySkip: '        if pid == body_pid:\n            continue\n'
});
// Holds the pass until the body and a still-uncollected orphan have both exited, so that one pass meets both.
const EXIT_INSIDE_PASS = [
  '    exiting = os.environ["FIXTURE_BODY_EXITING"]',
  '    if os.path.exists(exiting) and not os.path.exists(exiting + ".ack"):',
  '        orphan = int(open(exiting).read())',
  '        os.kill(orphan, signal.SIGKILL)',
  '        open(exiting + ".ack", "w").close()',
  '        while any(os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None for pid in (orphan, body_pid)):',
  '            time.sleep(0.005)',
  ''
].join('\n');

// The intermediate exits at once, so the kernel hands its detached child to the supervisor.
const INTERMEDIATE = "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'ignore'});c.unref();process.stdout.write(String(c.pid));";
const ORPHAN = [
  "const cp = require('node:child_process');",
  "const fs = require('node:fs');",
  "const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
  'const started = cp.spawnSync(process.execPath, ["-e", ' + JSON.stringify(INTERMEDIATE) + "], { encoding: 'utf8' });",
  'const pid = Number(started.stdout);',
  "if (!Number.isSafeInteger(pid) || pid <= 1) { console.error('no descendant: ' + started.stdout + started.stderr); process.exit(3); }",
  "const parent = Number(fs.readFileSync('/proc/' + pid + '/stat', 'latin1').split(')').pop().trim().split(' ')[1]);",
  "if (parent !== Number(process.env.DISCORD_SURFACE_GATE_SUPERVISOR_PID)) { console.error('descendant parent ' + parent + ' is not the supervisor'); process.exit(3); }"
].join('\n');

function repository(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-linux-orphans-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'repo');
  fs.mkdirSync(root);
  const env = { ...process.env, NODE_OPTIONS: '', APERTURE_GATE_TIME_LEFT_S: '120', APERTURE_GATE_SLOWEST_RUN_S: '2' };
  const local = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
  for (const key of local.stdout.trim().split('\n')) delete env[key];
  const git = args => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
  };
  git(['init', '--initial-branch=main']);
  fs.writeFileSync(path.join(root, 'input'), 'source\n');
  git(['add', 'input']);
  git(['-c', 'user.name=Gate fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return { scratch, root, env };
}

function supervise(repo, script, body, env = {}) {
  return spawnSync('python3', ['-I', script, '--', process.execPath, '-e', body], {
    cwd: repo.root, env: { ...repo.env, ...env }, encoding: 'utf8', timeout: 150000
  });
}

function probeSupervisor(directory, source) {
  const scripts = path.join(directory, 'scripts');
  fs.mkdirSync(path.join(scripts, 'full-gate'), { recursive: true });
  fs.symlinkSync(GATE, path.join(scripts, 'full-gate.js'));
  const file = path.join(scripts, 'full-gate', 'supervisor.py');
  fs.writeFileSync(file, source, { mode: 0o600 });
  return file;
}

test('the exit-code test still finds the supervisor lines it rewrites', () => {
  const source = fs.readFileSync(SUPERVISOR_SCRIPT, 'utf8');
  for (const fragment of Object.values(COLLECTION_PROBE)) {
    assert.equal(source.split(fragment).length - 1, 1, 'supervisor.py must hold exactly one ' + JSON.stringify(fragment));
  }
});

test('a body sees a killed detached descendant gone before it exits', LINUX_ONLY, t => {
  const repo = repository(t);
  const body = ORPHAN + '\n' + [
    "process.kill(pid, 'SIGKILL');",
    "const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };",
    'const until = Date.now() + 60000;',
    'while (!gone() && Date.now() < until) pause(10);',
    "if (!gone()) { console.error('killed descendant ' + pid + ' remained'); process.exit(1); }",
    "console.log('killed descendant was gone before the body exited');"
  ].join('\n');
  const result = supervise(repo, SUPERVISOR_SCRIPT, body);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /killed descendant was gone before the body exited/);
});

test('a failing body keeps its exit code when it exits in the same pass that collects an orphan', LINUX_ONLY, t => {
  const repo = repository(t);
  const source = fs.readFileSync(SUPERVISOR_SCRIPT, 'utf8');
  const held = source.replace(COLLECTION_PROBE.entry, COLLECTION_PROBE.entry + EXIT_INSIDE_PASS);
  assert.ok(held !== source, 'the supervisor has no orphan collection pass to hold');
  const unskipped = held.replace(COLLECTION_PROBE.bodySkip, '');
  assert.ok(unskipped !== held, 'the collection pass has no body skip to remove');
  const body = ORPHAN + '\n' + [
    'const exiting = process.env.FIXTURE_BODY_EXITING;',
    "fs.writeFileSync(exiting + '.pid', String(pid));",
    "fs.renameSync(exiting + '.pid', exiting);",
    'const until = Date.now() + 60000;',
    "while (!fs.existsSync(exiting + '.ack') && Date.now() < until) pause(5);",
    "process.exit(fs.existsSync(exiting + '.ack') ? 7 : 4);"
  ].join('\n');
  const run = (label, script) => supervise(repo, probeSupervisor(path.join(repo.scratch, label), script), body, {
    FIXTURE_BODY_EXITING: path.join(repo.scratch, label + '-exiting')
  });

  const kept = run('kept', held);
  assert.equal(kept.status, 7, kept.stderr + kept.stdout);

  const lost = run('lost', unskipped);
  assert.equal(lost.status, 0, 'without the body skip the pass must take the failing exit code: ' + lost.stderr + lost.stdout);
});
