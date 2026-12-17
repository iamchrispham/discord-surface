'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { MESSAGES, NO_VERDICT, REASONS, gateDeclineDetail, noVerdict, watchdogStopObservation } = require('../scripts/full-gate');

const watchdog = path.join(__dirname, '..', 'scripts', 'full-gate-watchdog.js');
const source = fs.readFileSync(watchdog, 'utf8');
const startTime = 'Wed Dec 16 23:59:01 2026';
const worker = 20;
const watchdogPid = 21;
const scanner = 22;
const live = [
  { pid: 23, parent: worker, pgid: worker, state: 'S', startTime },
  { pid: 24, parent: 23, pgid: worker, state: 'R', startTime }
];

function fixture(drainTable) {
  const clock = Date.now();
  const deadline = clock + 60_000;
  const ipc = new EventEmitter();
  const packets = [];
  const timers = [];
  let now = clock;
  Object.assign(ipc, {
    argv: ['node', watchdog, String(deadline), String(deadline + 5_000), String(worker)],
    pid: watchdogPid,
    connected: true,
    send(packet, callback) { packets.push(packet); callback?.(); }
  });
  const context = vm.createContext({
    require: createRequire(watchdog), process: ipc, Date: { now: () => now },
    performance: { now: () => now - clock },
    setTimeout(fn, delay) { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimeout() {},
    setInterval() { return { unref() {} }; }, clearInterval() {},
    table: async phase => phase.kind === 'drain' ? drainTable(phase) : null
  });
  vm.runInContext(source, context, { timeout: 1_000 });
  vm.runInContext('readProcessTable = table', context, { timeout: 1_000 });
  return {
    deadline,
    async drain() {
      ipc.emit('message', { kind: MESSAGES.DRAIN });
      await new Promise(resolve => setImmediate(resolve));
    },
    expire(byManager = false) {
      now = deadline;
      if (byManager) ipc.emit('message', { kind: MESSAGES.STOP, reason: REASONS.TIMEOUT });
      else timers.find(timer => timer.delay === 60_000).fn();
      const packet = packets.find(message => message.kind === MESSAGES.STOP);
      assert.ok(packet, 'the watchdog reports the stop through IPC');
      return watchdogStopObservation(packet.observation);
    }
  };
}

test('drain expiry declares every counted peer and the step still pending', async t => {
  const excluded = [
    { pid: worker, parent: 1, pgid: worker, state: 'S' },
    { pid: watchdogPid, parent: 1, pgid: worker, state: 'S' },
    { pid: scanner, parent: watchdogPid, pgid: worker, state: 'S' },
    { pid: 25, parent: worker, pgid: worker, state: 'Z' },
    { pid: 26, parent: 1, pgid: 26, state: 'S' }
  ];
  const gate = fixture(async () => ({ rows: [...excluded, ...live], scannerPid: scanner }));
  await gate.drain();
  const watchdogStop = gate.expire();
  const run = worker + '@' + gate.deadline;
  const expected = live.map(({ state, ...fields }) => fields);
  assert.deepEqual(watchdogStop.drain, { step: 'group-peers', run, processes: expected });

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-806-report-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const report = path.join(scratch, 'declaration');
  const fd = fs.openSync(report, 'w');
  try {
    const detail = gateDeclineDetail('owned writer completion is unknown', { watchdogStop, other: 'x'.repeat(1024) });
    assert.equal(noVerdict(REASONS.CLEANUP, detail, null, fd), NO_VERDICT);
  } finally { fs.closeSync(fd); }
  const line = fs.readFileSync(report, 'utf8').trim();
  assert.match(line, /^APERTURE-GATE-INDETERMINATE reason=cleanup: watchdog drain deadline expired before cleanup was confirmed/);
  assert.ok(line.includes('pending=group-peers run=' + run + ' last counted=' + JSON.stringify(expected)));
});

test('a manager deadline before the first drain observation reports unknown processes', async () => {
  const gate = fixture(() => null);
  const draining = gate.drain();
  const watchdogStop = gate.expire(true);
  await draining;
  assert.deepEqual(watchdogStop.drain, { step: 'previous-scan', run: worker + '@' + gate.deadline, processes: null });
});

test('drain expiry reports an escaped writer without changing what the scan counts', async () => {
  const row = { pid: 23, parent: worker, pgid: 23, state: 'S', startTime };
  const gate = fixture(() => ({ rows: [row], scannerPid: scanner }));
  await gate.drain();
  const watchdogStop = gate.expire();
  assert.deepEqual(watchdogStop.drain, {
    step: 'escaped-descendants', run: worker + '@' + gate.deadline,
    processes: [{ pid: 23, parent: worker, pgid: 23, startTime }]
  });
});
