'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { CUSTODY, MESSAGES, NO_VERDICT, REASONS, SCRATCH_ROOT, SUPERVISOR, gateDeclineDetail, noVerdict, watchdogStopObservation } = require('../scripts/full-gate');

const watchdog = path.join(__dirname, '..', 'scripts', 'full-gate-watchdog.js');
const source = fs.readFileSync(watchdog, 'utf8');
const manager = path.join(__dirname, '..', 'scripts', 'full-gate.js');
const startTime = 'Wed Dec 16 23:59:01 2026';
const worker = 20;
const watchdogPid = 21;
const scanner = 22;
const live = [
  { pid: 23, parent: worker, pgid: worker, state: 'S', startTime },
  { pid: 24, parent: 23, pgid: worker, state: 'R', startTime }
];
const escaped = { pid: 27, parent: 24, pgid: 27, state: 'S', startTime };

function fixture(drainTable, { collectorResult } = {}) {
  const clock = Date.now();
  const deadline = clock + 60_000;
  const ipc = new EventEmitter();
  const packets = [];
  const timers = [];
  let now = clock;
  Object.assign(ipc, {
    argv: ['node', watchdog, String(deadline), String(deadline + 5_000), String(worker)],
    env: {},
    pid: watchdogPid,
    connected: true,
    send(packet, callback) {
      packets.push(packet);
      if (packet.kind === MESSAGES.CUSTODY && packet.state === CUSTODY.BEGIN) {
        ipc.emit('message', { kind: MESSAGES.CUSTODY, state: CUSTODY.ACK, phase: packet.phase });
      }
      callback?.();
    }
  });
  const context = vm.createContext({
    require: createRequire(watchdog), process: ipc, Date: { now: () => now },
    performance: { now: () => now - clock },
    setTimeout(fn, delay) { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimeout() {},
    setInterval() { return { unref() {} }; }, clearInterval() {},
    table: async phase => phase.kind === 'drain' ? drainTable(phase) : null,
    collect: async phase => phase.kind === 'drain' ? collectorResult : { status: 1 }
  });
  vm.runInContext(source, context, { timeout: 1_000 });
  vm.runInContext(collectorResult ? 'collector.run = collect' : 'readProcessTable = table', context, { timeout: 1_000 });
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
      return watchdogStopObservation(structuredClone(packet.observation));
    }
  };
}

async function runManagerWithWatchdogStop(observation, scratch) {
  const declaration = [];
  const processFixture = Object.assign(new EventEmitter(), {
    platform: 'linux',
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    env: {
      [SUPERVISOR.ENVIRONMENT]: SUPERVISOR.LINUX_SUBREAPER,
      [SCRATCH_ROOT]: scratch,
      DISCORD_SURFACE_GATE_SUPERVISOR_PID: String(scanner),
      APERTURE_GATE_ADMISSION_COMMAND: 'fixture-admission',
      APERTURE_GATE_TIME_LEFT_S: '20',
      APERTURE_GATE_SLOWEST_RUN_S: '1'
    }
  });

  function ipcChild(file) {
    const isWatchdog = file === watchdog;
    const child = Object.assign(new EventEmitter(), {
      pid: isWatchdog ? watchdogPid : worker,
      connected: true,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      send(message) {
        queueMicrotask(() => {
          if (isWatchdog && message.kind === MESSAGES.START) child.emit('message', { kind: MESSAGES.START });
          if (isWatchdog && message.kind === MESSAGES.DRAIN) {
            child.emit('message', { kind: MESSAGES.STOP, observation });
            child.connected = false;
            child.emit('exit', NO_VERDICT, null);
            child.emit('close', NO_VERDICT, null);
          }
          if (!isWatchdog && message.kind === MESSAGES.ADMIT) child.emit('message', { kind: MESSAGES.ADMISSION_EXIT, code: 0 });
          if (!isWatchdog && message.kind === MESSAGES.START) child.emit('message', { kind: MESSAGES.BODY_EXIT, code: 0 });
          if (!isWatchdog && message.kind === MESSAGES.STOP && child.connected) {
            child.connected = false;
            child.emit('exit', NO_VERDICT, null);
          }
        });
      }
    });
    queueMicrotask(() => child.emit('message', { kind: MESSAGES.READY }));
    return child;
  }

  const load = createRequire(manager);
  const module = { exports: {} };
  const context = vm.createContext({
    __dirname: path.dirname(manager), module, process: processFixture, Buffer, setTimeout, clearTimeout,
    require(specifier) {
      if (specifier === 'node:child_process') return { fork: ipcChild };
      if (specifier === 'node:fs') return { ...fs, writeSync: (fd, line) => declaration.push({ fd, line }) };
      return load(specifier);
    }
  });
  vm.runInContext(fs.readFileSync(manager, 'utf8'), context, { timeout: 1_000 });
  vm.runInContext(`
    supervisorReceiptValid = () => true;
    revision = () => '{"kind":"archive","repository":"fixture","files":"unchanged","head":null}';
    repositoryEnvironment = () => ({ ...process.env });
    groupPeers = () => [];
  `, context, { timeout: 1_000 });
  const code = await module.exports.runFullGate(scratch, 'fixture', 'fixture', []);
  return { code, declaration };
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
  assert.equal(fs.readFileSync(report, 'utf8'), '\nAPERTURE-GATE-INDETERMINATE reason=cleanup: owned writer completion is unknown'
    + ' watchdog drain deadline expired before cleanup was confirmed, pending=group-peers run=' + run + ' last counted=' + JSON.stringify(expected) + '\n');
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

test('drain expiry lists group peers and an escaped child in the same observation', async () => {
  const gate = fixture(() => ({ rows: [...live, escaped], scannerPid: scanner }));
  await gate.drain();
  assert.deepEqual(gate.expire().drain, {
    step: 'group-peers', run: worker + '@' + gate.deadline,
    processes: [...live, escaped].map(({ state, ...fields }) => fields)
  });
});

test('the drain parser takes the start time from raw process table output', async () => {
  const stdout = [
    '    21   20   20 S    Wed Dec 16 23:59:00 2026',
    '    22   21   20 R    Wed Dec 16 23:59:02 2026',
    '    23   20   20 S+   ' + startTime,
    '    24   23   20 Z    Wed Dec 16 23:59:02 2026'
  ].join('\n');
  const gate = fixture(null, { collectorResult: { status: 0, pid: scanner, stdout } });
  await gate.drain();
  assert.deepEqual(gate.expire().drain, {
    step: 'group-peers', run: worker + '@' + gate.deadline,
    processes: [{ pid: 23, parent: worker, pgid: worker, startTime }]
  });
});

test('the manager writes the watchdog drain deadline report after the body exits', async t => {
  const gate = fixture(() => ({ rows: [...live, escaped], scannerPid: scanner }));
  await gate.drain();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-806-manager-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { code, declaration } = await runManagerWithWatchdogStop(gate.expire(), scratch);
  assert.equal(code, NO_VERDICT);
  assert.equal(declaration.length, 1);
  const [{ fd, line }] = declaration;
  const processes = [...live, escaped].map(({ state, ...fields }) => fields);
  assert.equal(fd, 2);
  const report = ' watchdog drain deadline expired before cleanup was confirmed, pending=group-peers run=' + worker + '@' + gate.deadline
    + ' last counted=' + JSON.stringify(processes) + '\n';
  assert.ok(line.endsWith(report), line);
  const before = line.slice(0, -report.length);
  assert.match(before, /^\nAPERTURE-GATE-INDETERMINATE reason=cleanup: owned writer completion is unknown; scratch custody retained observed=\{/);
  const observed = JSON.parse(before.slice(before.indexOf(' observed=') + ' observed='.length));
  assert.equal(observed.watchdogStop.event, 'deadline');
  assert.equal('drain' in observed.watchdogStop, false, 'the observed record keeps the shape it had before the drain report');
});
