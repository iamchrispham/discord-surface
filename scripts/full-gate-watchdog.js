'use strict';

const { spawn } = require('node:child_process');
const { createWatchdogCollector, COLLECTOR_CHECKPOINTS, COLLECTOR_CHECKPOINT_PREFIX, COLLECTOR_FAILURE_ORIGINS } = require('./full-gate/watchdog-collector');
const fs = require('node:fs');
const { MESSAGES, CUSTODY, WATCHDOG_STOP_EVENTS, SCAN_STOP_EVENTS, gateSyscallObservation, watchdogStopObservation, REASONS, NO_VERDICT, canFinish, NO_VERDICT_SECRET } = require('./full-gate');
const [deadline, callerDeadline, leader, entry, ...args] = process.argv.slice(2);
const group = Number(leader);
const PROCESS_MONITOR_INTERVAL_MS = 1000;
const PROCESS_OBSERVATION_CAP_MS = 1000;
const PROCESS_TABLE_WINDOW_MS = 6000;
const SCAN_TIMEOUT_ORIGINS = new Set([COLLECTOR_FAILURE_ORIGINS.PHASE_TIMER, COLLECTOR_FAILURE_ORIGINS.RUN_EXPIRED, COLLECTOR_FAILURE_ORIGINS.CLOSE_INVALID]);
const OBSERVATION_PHASE_BOUNDS = Object.freeze({
  monitor: 'work',
  drain: 'work',
  'body-complete': 'work',
  SIGTERM: 'cleanup',
  SIGKILL: 'cleanup',
  orphan: 'cleanup'
});
const DRAIN_STEPS = Object.freeze({
  PREVIOUS_SCAN: 'previous-scan',
  CUSTODY_ACK: 'custody-ack',
  PROCESS_TABLE: 'process-table',
  GROUP_PEERS: 'group-peers',
  ESCAPED_DESCENDANTS: 'escaped-descendants',
  CLEANUP_CONFIRMATION: 'cleanup-confirmation'
});
const DARWIN_PROCESS_IDENTITY_FLAGS = Object.freeze(['-I', '-S', '-B']);
const DARWIN_IDENTITY = /^darwin:[1-9]\d*:\d{1,6}:[1-9]\d*:[1-9]\d*$/;
const DARWIN_PROCESS_IDENTITY_SCRIPT = `
import sys
if sys.argv[1:2] == ['--table']:
    print('${COLLECTOR_CHECKPOINT_PREFIX}${COLLECTOR_CHECKPOINTS.ENTERED}', flush=True)
import ctypes
import errno
import json
import os
import struct

class ProcBsdInfo(ctypes.Structure):
    _fields_ = [
        ('pbi_flags', ctypes.c_uint32), ('pbi_status', ctypes.c_uint32),
        ('pbi_xstatus', ctypes.c_uint32), ('pbi_pid', ctypes.c_uint32),
        ('pbi_ppid', ctypes.c_uint32), ('pbi_uid', ctypes.c_uint32),
        ('pbi_gid', ctypes.c_uint32), ('pbi_ruid', ctypes.c_uint32),
        ('pbi_rgid', ctypes.c_uint32), ('pbi_svuid', ctypes.c_uint32),
        ('pbi_svgid', ctypes.c_uint32), ('rfu_1', ctypes.c_uint32),
        ('pbi_comm', ctypes.c_char * 16), ('pbi_name', ctypes.c_char * 32),
        ('pbi_nfiles', ctypes.c_uint32), ('pbi_pgid', ctypes.c_uint32),
        ('pbi_pjobc', ctypes.c_uint32), ('e_tdev', ctypes.c_uint32),
        ('e_tpgid', ctypes.c_uint32), ('pbi_nice', ctypes.c_int32),
        ('pbi_start_tvsec', ctypes.c_uint64), ('pbi_start_tvusec', ctypes.c_uint64),
    ]

libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
proc_pidinfo = libproc.proc_pidinfo
proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
proc_pidinfo.restype = ctypes.c_int
PROC_PPID_ONLY = 6

def unique_identity(pid):
    buffer = ctypes.create_string_buffer(56)
    if proc_pidinfo(pid, 17, 0, buffer, 56) != 56:
        return None
    unique_id = int.from_bytes(buffer.raw[16:24], byteorder=sys.byteorder)
    pid_version = int.from_bytes(buffer.raw[32:36], byteorder=sys.byteorder, signed=True)
    if unique_id <= 0 or pid_version <= 0:
        return None
    return unique_id, pid_version

def bsd_identity(pid):
    before = unique_identity(pid)
    if before is None:
        return None
    info = ProcBsdInfo()
    if proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info)) != ctypes.sizeof(info):
        return None
    after = unique_identity(pid)
    if (before != after or info.pbi_pid != pid or info.pbi_start_tvsec <= 0
            or info.pbi_start_tvusec >= 1000000):
        return None
    identity = ':'.join(map(str, (
        info.pbi_start_tvsec, info.pbi_start_tvusec, before[0], before[1]
    )))
    return info, identity

if sys.argv[1:2] == ['--table']:
    print('${COLLECTOR_CHECKPOINT_PREFIX}${COLLECTOR_CHECKPOINTS.IMPORTS}', flush=True)
    if len(sys.argv) < 4 or any(not value.isascii() or not value.isdecimal() for value in sys.argv[2:]):
        raise ValueError('invalid process scope')
    scope = [int(value) for value in sys.argv[2:]]
    unresolved_scope = set(scope[2:])
    if any(pid <= 1 or pid > 0x7fffffff for pid in scope) or scope[1] != os.getppid():
        raise ValueError('process scope does not match its caller')
    list_pids = libproc.proc_listallpids
    list_pids.argtypes = [ctypes.c_void_p, ctypes.c_int]
    list_pids.restype = ctypes.c_int
    ctypes.set_errno(0)
    capacity = list_pids(None, 0)
    if capacity <= 0:
        raise OSError(ctypes.get_errno() or errno.EIO, 'process enumeration failed')
    pids = (ctypes.c_int * (capacity * 2))()
    ctypes.set_errno(0)
    count = list_pids(pids, ctypes.sizeof(pids))
    if count <= 0 or count >= len(pids):
        raise OSError(ctypes.get_errno() or errno.EIO, 'process enumeration incomplete')
    all_pids = set()
    for pid in pids[:count]:
        if pid < 0:
            raise ValueError('invalid process identifier')
        if pid:
            all_pids.add(pid)
    list_children = libproc.proc_listpids
    list_children.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
    list_children.restype = ctypes.c_int
    children = (ctypes.c_int * len(pids))()
    pending = list(dict.fromkeys(scope[:2]))
    discovered = set(pending)
    candidates = set(scope[2:]) & all_pids
    while pending:
        parent = pending.pop()
        if parent in all_pids:
            candidates.add(parent)
        ctypes.set_errno(0)
        size = list_children(PROC_PPID_ONLY, parent, children, ctypes.sizeof(children))
        code = ctypes.get_errno()
        if size < 0 or (size == 0 and code) or size >= ctypes.sizeof(children) or size % ctypes.sizeof(ctypes.c_int):
            raise OSError(code or errno.EIO, 'child process enumeration incomplete')
        for pid in children[:size // ctypes.sizeof(ctypes.c_int)]:
            if pid < 0:
                raise ValueError('invalid child process identifier')
            if pid in all_pids and pid not in discovered:
                discovered.add(pid)
                pending.append(pid)
    print('${COLLECTOR_CHECKPOINT_PREFIX}${COLLECTOR_CHECKPOINTS.PID_LIST}', flush=True)
    rows = []
    for pid in sorted(candidates):
        info = ctypes.create_string_buffer(64)
        ctypes.set_errno(0)
        size = proc_pidinfo(pid, 13, 0, info, 64)
        if size != 64:
            code = ctypes.get_errno()
            if size <= 0 and code == errno.ESRCH:
                continue
            raise OSError(code or errno.EIO, 'process metadata unavailable')
        actual, parent, group, status = struct.unpack_from('=IIII', info.raw)
        if actual != pid:
            raise ValueError('process identifier changed')
        identity = None
        if pid != scope[1] and status != 5 and (group != scope[0] or pid in unresolved_scope):
            observed = bsd_identity(pid)
            if observed is not None:
                captured_info, captured = observed
                if (captured_info.pbi_pid, captured_info.pbi_ppid,
                        captured_info.pbi_pgid, captured_info.pbi_status) == (pid, parent, group, status):
                    identity = 'darwin:' + captured
        row = str(pid) + ' ' + str(parent) + ' ' + str(group) + ' ' + ('Z' if status == 5 else '?')
        rows.append(row + (' ' + identity if identity is not None else ''))
    print('${COLLECTOR_CHECKPOINT_PREFIX}${COLLECTOR_CHECKPOINTS.ROWS}', flush=True)
    print('\\n'.join(rows))
    sys.exit(0)

identities = {}
for raw_pid in sys.argv[1:]:
    pid = int(raw_pid)
    observed = bsd_identity(pid)
    if observed is not None:
        identities[raw_pid] = observed[1]
print(json.dumps(identities))
`;
let stopping = false;
let draining = false;
let body = false;
let admission = false;
let bodyScanned = false;
let bodyScanRequested = false;
let completionSent = false;
let admissionSucceeded = false;
let bodyExited = false;
let orphan = false;
const escapedDescendants = new Map();
let processMonitor;
let lastCompleteTable = null;
let lastScanKind = 'monitor';
let processTableObservation = null;
let lastTableExit;
let endOfRunRequest = null;
let identityObservation = null;
const collector = createWatchdogCollector({ spawn });
let observationGeneration = 0;
let boundaryRequest = 0;
let boundaryPending = false;
let terminationStage = null;
let custodySequence = 0;
let custodyWait;
const monotonicNow = () => performance.now();
function tableWindowLeft() {
  return lastCompleteTable === null ? Infinity : lastCompleteTable + PROCESS_TABLE_WINDOW_MS - monotonicNow();
}
function watchProcessTable() {
  lastCompleteTable = monotonicNow();
  processMonitor = setInterval(monitorDescendants, PROCESS_MONITOR_INTERVAL_MS);
  processMonitor.unref();
}
// The collector refuses a start in whole wall milliseconds, so a start refused within 2 ms of the end is late.
const REFUSED_START_MARGIN_MS = 2;
function windowShut(margin = 0) {
  return tableWindowLeft() <= margin;
}
function stopLate(kind) {
  stop(SCAN_STOP_EVENTS[kind], undefined, true);
}
// An end-of-run scan's deadline is fixed at its request: the window's end on the monotonic clock,
// or the work deadline on the wall clock. The collector's wall deadline is converted once, here, in
// whole milliseconds because the stop record keeps an attempt's timing only when every field is an integer.
function endOfRunDeadline() {
  const left = tableWindowLeft();
  return { windowEnd: monotonicNow() + left, at: Math.min(Number(deadline), Math.floor(Date.now() + left)) };
}
function endOfRunMissed(limit, margin = 0) {
  return limit.windowEnd - monotonicNow() <= margin || Date.now() >= Number(deadline);
}
// Only a timeout retries; a failure the scanner or the parent reported stops the run.
function scanTimedOut(phase) {
  return !phase.failed && (!phase.cancelOrigin || SCAN_TIMEOUT_ORIGINS.has(phase.cancelOrigin));
}
// Only the periodic scan retries a timeout; an end-of-run attempt times out at its fixed deadline.
function scanFailed(phase, kind, event = SCAN_STOP_EVENTS[kind]) {
  if (!scanTimedOut(phase)) stop(event);
  else if (kind !== 'monitor' || windowShut()) stopLate(kind);
}
function observationDeadline(kind) {
  const workEnd = Number(deadline);
  const cleanupEnd = Number(callerDeadline);
  if (!Number.isFinite(workEnd) || workEnd <= 0 || !Number.isFinite(cleanupEnd)
      || cleanupEnd <= workEnd || !Object.hasOwn(OBSERVATION_PHASE_BOUNDS, kind)) return null;
  const scope = OBSERVATION_PHASE_BOUNDS[kind];
  if (scope === 'work' && !stopping) return workEnd;
  if (scope === 'cleanup' && stopping) return cleanupEnd;
  return null;
}
function beginObservation(kind, phaseDeadline) {
  const end = observationDeadline(kind);
  const requestedEnd = phaseDeadline === undefined ? end : phaseDeadline;
  if (end === null || !Number.isFinite(requestedEnd)) return null;
  const scan = Object.hasOwn(SCAN_STOP_EVENTS, kind);
  if (scan) lastScanKind = kind;
  const periodic = kind === 'monitor';
  const windowEnd = periodic ? Math.floor(Date.now() + tableWindowLeft()) : Infinity;
  // End-of-run scans run uncapped to the deadline fixed at their request.
  const endOfRun = scan && !periodic;
  const capEnd = endOfRun ? Infinity : Date.now() + PROCESS_OBSERVATION_CAP_MS;
  const phase = collector.begin(Math.min(capEnd, requestedEnd, windowEnd, end, Number(callerDeadline)));
  if (phase) Object.assign(phase, { kind, generation: observationGeneration, custody: ++custodySequence });
  return phase;
}
function currentObservation(phase) {
  return collector.valid(phase) && phase.generation === observationGeneration;
}
async function freshObservation(kind, limit) {
  const request = ++boundaryRequest;
  boundaryPending = true;
  endOfRunRequest = { kind, limit };
  await collector.whenClosed();
  if (stopping || request !== boundaryRequest) return null;
  boundaryPending = true;
  ++observationGeneration;
  return beginObservation(kind, limit.at);
}
function finishObservation(phase) {
  if (custodyWait?.phase === phase) custodyWait.finish(false);
  if (phase?.custodyHeld && phase.tableComplete && currentObservation(phase) && !escapedDescendants.size) {
    try { if (process.connected) process.send({ kind: MESSAGES.CUSTODY, state: CUSTODY.CLEAR, phase: phase.custody }, () => {}); } catch {}
  }
  collector.finish(phase);
  if (endOfRunRequest?.kind === phase?.kind) endOfRunRequest = null;
  if (phase?.generation === observationGeneration) boundaryPending = false;
}
async function holdCustody(phase) {
  if (!currentObservation(phase)) return false;
  if (orphan || !process.connected) return true;
  if (phase.custodyHeld) return true;
  custodyWait?.finish(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(false), Math.max(0, phase.end - Date.now()));
    const finish = held => {
      clearTimeout(timer);
      if (custodyWait?.phase === phase) custodyWait = undefined;
      phase.custodyHeld = held && currentObservation(phase);
      phase.timing.custody = Date.now() - phase.startedAt;
      resolve(phase.custodyHeld);
    };
    custodyWait = { phase, finish };
    const lost = () => { phase.failed = true; finish(false); };
    try {
      process.send({ kind: MESSAGES.CUSTODY, state: CUSTODY.BEGIN, phase: phase.custody }, error => { if (error) lost(); });
    } catch { lost(); }
  });
}
async function readProcessIdentities(pids, phase) {
  identityObservation = null;
  const uniquePids = [...new Set(pids)];
  const identities = new Map();
  if (!uniquePids.length || !currentObservation(phase)) return identities;
  if (process.platform === 'linux') {
    for (const pid of uniquePids) {
      if (!currentObservation(phase)) return new Map();
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (fields[19]) identities.set(pid, 'linux:' + fields[19]);
      } catch {}
    }
    return currentObservation(phase) ? identities : new Map();
  }
  if (process.platform !== 'darwin') return identities;
  const result = await collector.run(phase, process.env.PYTHON || 'python3', [...DARWIN_PROCESS_IDENTITY_FLAGS, '-c', DARWIN_PROCESS_IDENTITY_SCRIPT, ...uniquePids.map(String)], { ...process.env, LC_ALL: 'C' });
  try {
    identityObservation = gateSyscallObservation({ outcome: result.status === 0 ? 'subprocess-complete' : 'command-failed', pid: result.pid, status: result.status, signal: result.signal, errorCode: result.error?.code, childErrorCode: result.childErrorCode, failureOrigin: result.failureOrigin, timing: result.timing });
  } catch {}
  if (result.status !== 0 || !currentObservation(phase)) return identities;
  try {
    for (const [rawPid, identity] of Object.entries(JSON.parse(result.stdout))) {
      const pid = Number(rawPid);
      if (uniquePids.includes(pid) && typeof identity === 'string' && DARWIN_IDENTITY.test('darwin:' + identity)) {
        identities.set(pid, 'darwin:' + identity);
      }
    }
  } catch { if (identityObservation) identityObservation.outcome = 'parse-failed'; }
  return identities;
}
function sameProcessIdentity(expected, actual) {
  return typeof expected === 'string' && expected.length > 0 && expected === actual;
}
async function readProcessTable(phase) {
  processTableObservation = lastTableExit = null;
  const nativeMonitor = process.platform === 'darwin' && phase.kind === 'monitor';
  const drain = phase.kind === 'drain';
  phase.nativeMonitor = nativeMonitor;
  // An identity read belongs to the table before it, so a stop never reports one from an earlier attempt.
  identityObservation = null;
  if (drain) drainStep = DRAIN_STEPS.CUSTODY_ACK;
  if (!await holdCustody(phase)) return null;
  if (drain) drainStep = DRAIN_STEPS.PROCESS_TABLE;
  const unresolvedScope = new Set([...escapedDescendants].filter(([, identity]) => identity === null).map(([pid]) => pid));
  const command = nativeMonitor ? process.env.PYTHON || 'python3' : 'ps';
  const args = nativeMonitor
    ? [...DARWIN_PROCESS_IDENTITY_FLAGS, '-c', DARWIN_PROCESS_IDENTITY_SCRIPT, '--table', String(group), String(process.pid),
      ...[...unresolvedScope].map(String)]
    : ['-A', '-o', drain ? 'pid=,ppid=,pgid=,stat=,lstart=' : 'pid=,ppid=,pgid=,stat='];
  const result = await collector.run(phase, command, args, { ...process.env, LC_ALL: 'C', ...(drain && { TZ: 'UTC0' }) });
  lastTableExit = phase.childExit;
  if (result.status !== 0 && !SCAN_TIMEOUT_ORIGINS.has(result.failureOrigin)) phase.failed = true;
  try {
    processTableObservation = gateSyscallObservation({ outcome: result.status === 0 ? 'subprocess-complete' : 'command-failed', pid: result.pid, status: result.status, signal: result.signal, errorCode: result.error?.code, childErrorCode: result.childErrorCode, failureOrigin: result.failureOrigin, timing: result.timing });
  } catch {}
  if (result.status !== 0 || !currentObservation(phase)) return null;
  const identities = new Map();
  const rows = result.stdout.split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/);
    if (match?.[5] && !drain && (!nativeMonitor || /\s/.test(match[5]))) return null;
    if (!match) return null;
    const row = { pid: Number(match[1]), parent: Number(match[2]), pgid: Number(match[3]), state: match[4] };
    if (drain) row.startTime = match[5] ?? null;
    const rememberedUnresolved = unresolvedScope.has(row.pid) && escapedDescendants.get(row.pid) === null;
    if (nativeMonitor && row.pid !== process.pid && row.pid !== result.pid && (row.pgid !== group || rememberedUnresolved) && !row.state.startsWith('Z')
        && DARWIN_IDENTITY.test(match[5] || '')) identities.set(row.pid, match[5]);
    return row;
  }).filter(Boolean).filter(row => row.pid !== result.pid);
  if (!rows.some(row => row.pid === process.pid)) {
    if (processTableObservation) processTableObservation.outcome = 'self-missing';
    phase.failed = true;
    return null;
  }
  // Native enumeration can truncate during churn, so only a full ps boundary may clear custody.
  phase.tableComplete = !nativeMonitor;
  const monitorIdentities = nativeMonitor ? Object.freeze({ phase, generation: phase.generation, rows, identities }) : undefined;
  phase.monitorIdentities = monitorIdentities;
  return { rows, scannerPid: result.pid, monitorIdentities };
}
async function rememberEscapedDescendants(rows, phase) {
  const freshEscapes = new Set();
  if (!currentObservation(phase)) return freshEscapes;
  const sample = phase.monitorIdentities;
  const identities = sample?.phase === phase && sample.generation === phase.generation && sample.rows === rows
    ? sample.identities : null;
  const descendants = new Set([group, process.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendants.has(row.parent) && !descendants.has(row.pid) && !row.state.startsWith('Z')) {
        descendants.add(row.pid);
        changed = true;
        if (row.pgid === group) continue;
        freshEscapes.add(row.pid);
        if (!escapedDescendants.has(row.pid)) {
          // Only the discovery sample can bind an identity to this ancestry.
          escapedDescendants.set(row.pid, identities?.get(row.pid) ?? null);
          try { if (process.connected) process.send({ kind: MESSAGES.CUSTODY, phase: phase.custody, escaped: true }, () => {}); } catch {}
        }
      }
    }
  }
  if (currentObservation(phase)) lastCompleteTable = monotonicNow();
  return freshEscapes;
}
function liveEscapedCandidates(rows) {
  const livePids = new Set(rows.filter(row => !row.state.startsWith('Z')).map(row => row.pid));
  return [...escapedDescendants].filter(([pid]) => livePids.has(pid));
}
async function hasLiveEscapedDescendants(rows, phase, freshEscapes) {
  if (!currentObservation(phase)) return true;
  const candidates = liveEscapedCandidates(rows);
  if (phase.kind === 'drain') recordDrainEscapes(rows, candidates);
  if (candidates.some(([pid, identity]) => identity === null || freshEscapes.has(pid))) return true;
  if (candidates.length === 0) return false;
  const observed = await readProcessIdentities(candidates.map(([pid]) => pid), phase);
  if (!currentObservation(phase)) return true;
  if (phase.kind === 'drain') recordDrainEscapes(rows, candidates.filter(([pid, expected]) =>
    !observed.has(pid) || sameProcessIdentity(expected, observed.get(pid))));
  for (const [pid, expected] of candidates) {
    if (!observed.has(pid) || sameProcessIdentity(expected, observed.get(pid))) return true;
    escapedDescendants.delete(pid);
  }
  return false;
}
async function monitorDescendants() {
  if (stopping) return;
  if (endOfRunRequest && endOfRunMissed(endOfRunRequest.limit)) return stopLate(endOfRunRequest.kind);
  if (windowShut() && !collector.live()) return stopLate(lastScanKind);
  if (!body || boundaryPending || collector.owned()) return;
  const phase = beginObservation('monitor');
  if (!phase) return windowShut(REFUSED_START_MARGIN_MS) ? stopLate('monitor') : stop(WATCHDOG_STOP_EVENTS.MONITOR_TABLE);
  try {
    const snapshot = await readProcessTable(phase);
    if (stopping || phase.generation !== observationGeneration) return;
    if (!snapshot) return scanFailed(phase, 'monitor');
    if (windowShut()) return stopLate('monitor');
    await rememberEscapedDescendants(snapshot.rows, phase);
    if (!stopping && phase.generation === observationGeneration && !currentObservation(phase)) scanFailed(phase, 'monitor');
  } catch (error) { stop(WATCHDOG_STOP_EVENTS.MONITOR_TABLE, error); }
  finally { finishObservation(phase); }
}
async function stopObservation(signal, phaseDeadline) {
  await collector.whenClosed();
  if (terminationStage !== signal) return;
  const phase = beginObservation(signal, phaseDeadline);
  try {
    const snapshot = phase ? await readProcessTable(phase) : null;
    if (snapshot) {
      await rememberEscapedDescendants(snapshot.rows, phase);
    }
  } catch {}
  finally { finishObservation(phase); }
  if (signal === 'SIGKILL') finishStop();
}
async function completeCleanup() {
  await collector.whenClosed();
  if (completionSent || stopping) return;
  const completionDeadline = observationDeadline('drain');
  if (completionDeadline === null) return process.exit(NO_VERDICT);
  if (Date.now() >= completionDeadline) {
    try {
      if (process.connected) {
        return process.send({ kind: MESSAGES.STOP, observation: stopObservationReport(WATCHDOG_STOP_EVENTS.CHECK_DEADLINE, null, false, true) },
          () => process.exit(NO_VERDICT));
      }
    } catch {}
    return process.exit(NO_VERDICT);
  }
  completionSent = true;
  clearTimeout(drainRecheckTimer);
  drainRecheckTimer = undefined;
  if (orphan || !process.connected) return process.exit(NO_VERDICT);
  try {
    process.send({ kind: MESSAGES.CLEANUP_COMPLETE, code: 0 }, error => process.exit(error ? NO_VERDICT : 0));
  } catch { process.exit(NO_VERDICT); }
}
let linuxFinishStopPending = false;
async function finishStop() {
  if (process.platform === 'linux') {
    if (linuxFinishStopPending) return;
    linuxFinishStopPending = true;
  }
  await collector.whenClosed();
  setTimeout(async () => {
    const phase = beginObservation('orphan');
    let complete = false;
    try {
      const table = phase ? await readProcessTable(phase) : null;
      const freshEscapes = table ? await rememberEscapedDescendants(table.rows, phase) : null;
      const groupHasLiveProcesses = !table || table.rows.some(row =>
        row.pgid === group && ![process.pid, group, table.scannerPid].includes(row.pid) && !row.state.startsWith('Z'));
      const escapedWriterIsLive = table ? await hasLiveEscapedDescendants(table.rows, phase, freshEscapes) : false;
      const observationIsCurrent = currentObservation(phase);
      complete = observationIsCurrent && !groupHasLiveProcesses && !escapedWriterIsLive;
    } catch {}
    finally { finishObservation(phase); }
    await collector.whenClosed();
    const cleanupDeadline = observationDeadline('orphan');
    if (cleanupDeadline === null || Date.now() >= cleanupDeadline) return process.exit(NO_VERDICT);
    if (!complete && process.platform === 'linux') {
      setTimeout(() => {
        linuxFinishStopPending = false;
        finishStop();
      }, 50);
      return;
    }
    process.exit(NO_VERDICT);
  }, 50);
}
function stopObservationReport(event, error, late, drainExpired) {
  const gap = late ? Math.round(monotonicNow() - lastCompleteTable) : undefined;
  // A cancelled scanner can exit after its attempt was reported; its exit is known only now.
  const lastTable = processTableObservation && { ...processTableObservation,
    status: processTableObservation.status ?? lastTableExit?.code ?? null, signal: processTableObservation.signal ?? lastTableExit?.signal ?? null };
  const drain = draining && !completionSent && drainExpired
    ? { step: drainStep, run: group + '@' + deadline, processes: drainProcesses }
    : undefined;
  return watchdogStopObservation({ event, errorCode: error?.code, lastTable, lastIdentity: identityObservation, gap, drain });
}
function stop(event, error, late = false, parentDeadline = false) {
  if (stopping) return;
  stopping = true;
  clearTimeout(drainRecheckTimer);
  drainRecheckTimer = undefined;
  drainRecheckRequested = false;
  const killAt = Date.now() + 2000;
  ++observationGeneration;
  boundaryPending = false;
  let observation;
  const drainExpired = parentDeadline || event === WATCHDOG_STOP_EVENTS.TIMER || event === WATCHDOG_STOP_EVENTS.CHECK_DEADLINE
    || (late && event === WATCHDOG_STOP_EVENTS.DRAIN_TABLE);
  try { observation = stopObservationReport(event, error, late, drainExpired); } catch {}
  clearInterval(processMonitor);
  process.on('SIGTERM', () => {});
  collector.cancel();
  terminationStage = 'SIGTERM';
  setTimeout(() => {
    ++observationGeneration;
    collector.cancel();
    terminationStage = 'SIGKILL';
    collector.escalate();
    stopObservation('SIGKILL');
  }, Math.max(0, killAt - Date.now()));
  stopObservation('SIGTERM', killAt);
  try { if (process.connected && observation) process.send({ kind: MESSAGES.STOP, observation }, () => {}); } catch {}
}
let drainRecheckTimer;
let drainCheckInFlight = false;
let drainRecheckRequested = false;
let drainStep = DRAIN_STEPS.PREVIOUS_SCAN;
let drainProcesses = null;
function recordDrainProcesses(rows) {
  drainProcesses = rows.map(({ pid, parent, pgid, startTime }) => ({ pid, parent, pgid, startTime }));
}
function recordDrainEscapes(rows, candidates, peers = []) {
  const pids = new Set(candidates.map(([pid]) => pid));
  for (const peer of peers) pids.delete(peer.pid);
  const escapes = rows.filter(row => pids.has(row.pid) && !row.state.startsWith('Z'));
  recordDrainProcesses([...peers, ...escapes]);
}
function scheduleDrainCheck(generation) {
  if (stopping || completionSent || !draining || generation !== observationGeneration) return;
  if (drainCheckInFlight) {
    drainRecheckRequested = true;
    return;
  }
  if (drainRecheckTimer) return;
  const remaining = Number(deadline) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  drainRecheckTimer = setTimeout(() => {
    drainRecheckTimer = undefined;
    if (stopping || completionSent || !draining || generation !== observationGeneration) return;
    void check();
  }, Math.min(PROCESS_MONITOR_INTERVAL_MS, remaining));
}
async function check() {
  if (!canFinish(stopping)) return;
  if (Date.now() >= Number(deadline)) return stop(WATCHDOG_STOP_EVENTS.CHECK_DEADLINE);
  if (!draining) return;
  if (drainCheckInFlight) {
    drainRecheckRequested = true;
    return;
  }
  drainCheckInFlight = true;
  let phase;
  const limit = endOfRunDeadline();
  try {
    drainStep = DRAIN_STEPS.PREVIOUS_SCAN;
    phase = await freshObservation('drain', limit);
    if (stopping) return;
    if (!phase) return endOfRunMissed(limit, REFUSED_START_MARGIN_MS) ? stopLate('drain') : stop(WATCHDOG_STOP_EVENTS.DRAIN_TABLE);
    const table = await readProcessTable(phase);
    if (stopping || phase.generation !== observationGeneration) return;
    if (!table) return scanFailed(phase, 'drain');
    if (endOfRunMissed(limit)) return stopLate('drain');
    const freshEscapes = await rememberEscapedDescendants(table.rows, phase);
    const peers = table.rows.filter(row => row.pgid === group && ![process.pid, group, table.scannerPid].includes(row.pid) && !row.state.startsWith('Z'));
    drainStep = DRAIN_STEPS.GROUP_PEERS;
    if (peers.length) {
      recordDrainEscapes(table.rows, liveEscapedCandidates(table.rows), peers);
      drainRecheckRequested = true;
      return;
    }
    recordDrainProcesses(peers);
    drainStep = DRAIN_STEPS.ESCAPED_DESCENDANTS;
    const liveEscapes = await hasLiveEscapedDescendants(table.rows, phase, freshEscapes);
    if (stopping || phase.generation !== observationGeneration) return;
    if (!currentObservation(phase)) return scanFailed(phase, 'drain', WATCHDOG_STOP_EVENTS.DRAIN_ESCAPES);
    if (liveEscapes) {
      drainRecheckRequested = true;
      return;
    }
    finishObservation(phase);
    phase = undefined;
    drainStep = DRAIN_STEPS.CLEANUP_CONFIRMATION;
    await completeCleanup();
  } catch (error) { stop(WATCHDOG_STOP_EVENTS.DRAIN_TABLE, error); }
  finally {
    if (phase) finishObservation(phase);
    drainCheckInFlight = false;
    if (drainRecheckRequested) {
      drainRecheckRequested = false;
      scheduleDrainCheck(observationGeneration);
    }
  }
}
async function scanBody() {
  if (bodyScanned || bodyScanRequested || stopping || draining || !body) return;
  bodyScanRequested = true;
  const limit = endOfRunDeadline();
  const phase = await freshObservation('body-complete', limit);
  if (stopping || draining) return;
  if (!phase) return endOfRunMissed(limit, REFUSED_START_MARGIN_MS) ? stopLate('body-complete') : stop(WATCHDOG_STOP_EVENTS.BODY_TABLE);
  try {
    const snapshot = await readProcessTable(phase);
    if (stopping || phase.generation !== observationGeneration) return;
    if (!snapshot) return scanFailed(phase, 'body-complete');
    if (endOfRunMissed(limit)) return stopLate('body-complete');
    await rememberEscapedDescendants(snapshot.rows, phase);
    if (stopping || draining || phase.generation !== observationGeneration) return;
    if (!process.connected) return stop(WATCHDOG_STOP_EVENTS.BODY_SCAN_UNAVAILABLE);
    if (!currentObservation(phase)) return scanFailed(phase, 'body-complete', WATCHDOG_STOP_EVENTS.BODY_SCAN_UNAVAILABLE);
    bodyScanned = true;
    process.send({ kind: MESSAGES.BODY_SCAN_COMPLETE }, error => { if (error) stop(WATCHDOG_STOP_EVENTS.BODY_SCAN_SEND, error); });
  } catch (error) { stop(WATCHDOG_STOP_EVENTS.BODY_SCAN_SEND, error); }
  finally { finishObservation(phase); }
}
process.on('message', message => {
  if (message.kind === MESSAGES.CUSTODY && message.state === CUSTODY.ACK && custodyWait?.phase.custody === message.phase) custodyWait.finish(true);
  if (message.kind === MESSAGES.ADMIT && !admission && !stopping && !draining) admission = true;
  if (message.kind === MESSAGES.ADMISSION_EXIT && admission && !body && !stopping && !draining) admissionSucceeded = message.code === 0;
  if (message.kind === MESSAGES.START && !body && !stopping && !draining) {
    if (!admissionSucceeded) return stop(WATCHDOG_STOP_EVENTS.START_UNADMITTED);
    body = true;
    try { process.send({ kind: MESSAGES.START }, error => { if (error) stop(WATCHDOG_STOP_EVENTS.PARENT_STOP, error); }); }
    catch (error) { stop(WATCHDOG_STOP_EVENTS.PARENT_STOP, error); }
    watchProcessTable();
  }
  if (message.kind === MESSAGES.BODY_COMPLETE) scanBody();
  if (message.kind === MESSAGES.BODY_EXIT && body) bodyExited = true;
  if (message.kind === MESSAGES.DRAIN && !draining && (!body || bodyExited)) {
    draining = true;
    if (!body) watchProcessTable();
    check();
  }
  if (message.kind === MESSAGES.STOP) {
    orphan ||= Boolean(message.orphan);
    stop(WATCHDOG_STOP_EVENTS.PARENT_STOP, undefined, false, message.reason === REASONS.TIMEOUT);
  }
});
process.on('disconnect', () => { orphan = true; custodyWait?.finish(true); stop(WATCHDOG_STOP_EVENTS.PARENT_DISCONNECT); });
process.on('SIGTERM', () => stop(WATCHDOG_STOP_EVENTS.SIGTERM));
setTimeout(() => stop(WATCHDOG_STOP_EVENTS.TIMER), Math.max(1, Number(deadline) - Date.now()));
process.send({ kind: MESSAGES.READY });
