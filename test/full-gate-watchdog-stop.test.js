'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const test = require('node:test');
const { MESSAGES, CUSTODY, NO_VERDICT } = require('../scripts/full-gate');
const roleFixture = require('./successor-authority/process-identity');

const WATCHDOG = path.join(__dirname, '..', 'scripts', 'full-gate-watchdog.js');
const FIXTURE_LIFETIME_S = 30;
const STOP_ESCALATION_MS = 2000;

// Scans 1 and 2 ignore SIGTERM. Scan 1 can only close by the escalation's SIGKILL, so scan 2 starts after it.
// A stand-in ignores SIGTERM and records itself with shell builtins only, so no second process start can push the record past its kill.
function stubbornPs(scratch) {
  const bin = path.join(scratch, 'bin');
  const records = path.join(scratch, 'scans');
  fs.mkdirSync(bin);
  fs.mkdirSync(records);
  fs.writeFileSync(path.join(bin, 'ps'), [
    '#!/bin/sh',
    "trap '' TERM",
    'count=0',
    '[ -f "$FIXTURE_SCAN_COUNT" ] && read -r count < "$FIXTURE_SCAN_COUNT"',
    'count=$((count + 1))',
    'echo "$count" > "$FIXTURE_SCAN_COUNT"',
    'if [ "$count" -gt 2 ]; then trap - TERM; exec /bin/ps "$@"; fi',
    ': > "$FIXTURE_SCAN_RECORDS/$count-$$"',
    'exec /bin/sleep ' + FIXTURE_LIFETIME_S,
    ''
  ].join('\n'), { mode: 0o700 });
  return {
    env: { PATH: bin + path.delimiter + process.env.PATH, FIXTURE_SCAN_COUNT: path.join(scratch, 'scan-count'), FIXTURE_SCAN_RECORDS: records },
    scans: () => fs.readdirSync(records).map(name => {
      const [count, pid] = name.split('-').map(Number);
      return { count, pid, at: fs.statSync(path.join(records, name)).mtimeMs };
    }).sort((a, b) => a.count - b.count)
  };
}

test('a scan after the stop escalation that ignores SIGTERM cannot hold the watchdog past its cleanup deadline', { skip: process.platform === 'win32', timeout: 60000 }, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-stop-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const ps = stubbornPs(scratch);
  const leader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + FIXTURE_LIFETIME_S * 1000 + ')'], { detached: true, stdio: 'ignore' });
  t.after(() => leader.kill('SIGKILL'));
  const started = Date.now();
  // Scaled for a loaded machine: the stop path needs about 3.2 s of its own timers.
  const cleanupDeadline = started + 15000;
  const watchdog = fork(WATCHDOG, [String(started + 10000), String(cleanupDeadline), String(leader.pid), 'fixture'], {
    detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, ...ps.env }
  });
  t.after(() => watchdog.kill('SIGKILL'));
  let stderr = '';
  watchdog.stderr.on('data', chunk => { stderr += chunk; });
  let stopSent;
  const exited = new Promise(resolve => watchdog.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() })));
  watchdog.on('message', message => {
    if (message.kind === MESSAGES.READY) {
      // Read from a file timestamp, the clock the scan records use, which can be coarser than Date.now().
      const stopMarker = path.join(scratch, 'stop-sent');
      fs.writeFileSync(stopMarker, '');
      stopSent = fs.statSync(stopMarker).mtimeMs;
      watchdog.send({ kind: MESSAGES.STOP });
    }
    if (message.kind === MESSAGES.CUSTODY && message.state === CUSTODY.BEGIN) {
      watchdog.send({ kind: MESSAGES.CUSTODY, state: CUSTODY.ACK, phase: message.phase });
    }
  });
  let deadlineTimer;
  const exit = await Promise.race([exited, new Promise(resolve => { deadlineTimer = setTimeout(resolve, cleanupDeadline - Date.now(), null); })]);
  clearTimeout(deadlineTimer);
  // The manager kills the watchdog at the cleanup deadline; its scan child is not in the body's group.
  if (!exit) watchdog.kill('SIGKILL');
  const scans = ps.scans();
  const survivors = scans.map(scan => roleFixture.captureIdentity(scan.pid)).filter(identity => identity.kind !== 'absent');
  t.after(() => { for (const identity of survivors) roleFixture.signalOwned(identity, 'SIGKILL'); });

  assert.equal(scans.length, 2, 'both stubborn scans ran; stderr=' + stderr);
  assert.ok(scans[1].at - stopSent >= STOP_ESCALATION_MS, 'the second stubborn scan started after the SIGKILL escalation');
  assert.deepEqual({
    exitedOnItsOwn: Boolean(exit),
    code: exit?.code,
    beforeCleanupDeadline: Boolean(exit) && exit.at < cleanupDeadline,
    liveScans: survivors.map(identity => identity.pid)
  }, { exitedOnItsOwn: true, code: NO_VERDICT, beforeCleanupDeadline: true, liveScans: [] }, 'stderr=' + stderr);
});
