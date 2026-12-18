'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { finished: streamFinished } = require('node:stream/promises');
const { COLLECTOR_FAILURE_ORIGINS, COLLECTOR_TIMING_FIELDS, COLLECTOR_CHECKPOINTS } = require('./full-gate/watchdog-collector');

const SCRATCH_ROOT = 'DISCORD_SURFACE_GATE_SCRATCH';
const NO_VERDICT_SECRET = 'DISCORD_SURFACE_GATE_NO_VERDICT_SECRET';
const NO_VERDICT = 98;
const SUPERVISOR = Object.freeze({
  ENVIRONMENT: 'DISCORD_SURFACE_GATE_SUPERVISOR',
  LINUX_SUBREAPER: 'linux-subreaper-v1',
  RECEIPT: 'DISCORD_SURFACE_GATE_SUPERVISOR_RECEIPT',
  TOKEN: 'DISCORD_SURFACE_GATE_SUPERVISOR_TOKEN'
});
const MARKER = 'APERTURE-GATE-INDETERMINATE';
const WATCHDOG_STOP_EVENTS = Object.freeze({
  MONITOR_TABLE: 'monitor-table-unavailable', CHECK_DEADLINE: 'check-deadline',
  DRAIN_TABLE: 'drain-table-unavailable', DRAIN_PEERS: 'drain-peers', DRAIN_ESCAPES: 'drain-escapes',
  START_UNADMITTED: 'start-without-admission', BODY_TABLE: 'body-table-unavailable',
  BODY_SCAN_UNAVAILABLE: 'body-scan-unavailable', BODY_SCAN_SEND: 'body-scan-send-error',
  PARENT_STOP: 'parent-stop', PARENT_DISCONNECT: 'parent-disconnect', SIGTERM: 'SIGTERM', TIMER: 'deadline'
});
const WATCHDOG_OBSERVATION_FAILURE_EVENTS = new Set([
  WATCHDOG_STOP_EVENTS.MONITOR_TABLE, WATCHDOG_STOP_EVENTS.DRAIN_TABLE,
  WATCHDOG_STOP_EVENTS.BODY_TABLE, WATCHDOG_STOP_EVENTS.BODY_SCAN_UNAVAILABLE,
  WATCHDOG_STOP_EVENTS.BODY_SCAN_SEND
]);
const WORKER_STOP_EVENTS = Object.freeze({
  PARENT_STOP: 'parent-stop', SIGTERM: 'SIGTERM', PARENT_DISCONNECT: 'parent-disconnect',
  GUARD_EXIT: 'guard-exit', GUARD_ERROR: 'guard-error'
});
function gateErrorCode(value) {
  return typeof value === 'string' && /^[A-Z0-9_]{1,40}$/.test(value) ? value : null;
}
function workerStopObservation(value) {
  if (!value || !Object.values(WORKER_STOP_EVENTS).includes(value.event)) return null;
  return {
    event: value.event, errorCode: gateErrorCode(value.errorCode),
    guardCode: Number.isSafeInteger(value.guardCode) ? value.guardCode : null, upstreamOrigin: 'UNKNOWN'
  };
}
function gateSyscallObservation(value) {
  if (!value || !['command-failed', 'self-missing', 'subprocess-complete', 'parse-failed'].includes(value.outcome)) return null;
  const observation = {
    outcome: value.outcome,
    status: Number.isSafeInteger(value.status) ? value.status : null,
    signal: typeof value.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(value.signal) ? value.signal : null,
    errorCode: gateErrorCode(value.errorCode),
    failureOrigin: Object.values(COLLECTOR_FAILURE_ORIGINS).includes(value.failureOrigin) ? value.failureOrigin : null
  };
  if (value.outcome !== 'subprocess-complete') {
    observation.pid = Number.isSafeInteger(value.pid) && value.pid > 1 ? value.pid : null;
    observation.childErrorCode = gateErrorCode(value.childErrorCode);
  }
  const timing = value.timing;
  if (value.outcome !== 'subprocess-complete' && timing && typeof timing === 'object' && !Array.isArray(timing)
      && Object.keys(timing).length === COLLECTOR_TIMING_FIELDS.length
      && (timing.checkpoint === null || Object.values(COLLECTOR_CHECKPOINTS).includes(timing.checkpoint))
      && COLLECTOR_TIMING_FIELDS.every(field => Object.hasOwn(timing, field) && (timing[field] === null || Number.isSafeInteger(timing[field])))) {
    observation.timing = Object.fromEntries(COLLECTOR_TIMING_FIELDS.map(field => [field, timing[field]]));
  }
  return observation;
}
const SCAN_STOP_EVENTS = Object.freeze({
  monitor: WATCHDOG_STOP_EVENTS.MONITOR_TABLE,
  'body-complete': WATCHDOG_STOP_EVENTS.BODY_TABLE,
  drain: WATCHDOG_STOP_EVENTS.DRAIN_TABLE
});
function watchdogStopObservation(value) {
  if (!value || !Object.values(WATCHDOG_STOP_EVENTS).includes(value.event)) return null;
  const observation = {
    event: value.event, errorCode: gateErrorCode(value.errorCode), lastTable: gateSyscallObservation(value.lastTable),
    lastIdentity: gateSyscallObservation(value.lastIdentity), upstreamOrigin: 'UNKNOWN'
  };
  // gap is ms since the last complete table, one number because the diagnostic is bounded at 1 KiB.
  if (Object.values(SCAN_STOP_EVENTS).includes(value.event) && Number.isSafeInteger(value.gap) && value.gap >= 0) observation.gap = value.gap;
  const drain = value.drain;
  if (drain && /^[a-z-]{1,32}$/.test(drain.step) && /^\d+@\d+$/.test(drain.run)) {
    const processes = Array.isArray(drain.processes) ? drain.processes.filter(row => row
      && Number.isSafeInteger(row.pid) && row.pid > 1
      && Number.isSafeInteger(row.parent) && row.parent >= 0
      && Number.isSafeInteger(row.pgid) && row.pgid > 0
    ).map(({ pid, parent, pgid, startTime }) => ({
      pid, parent, pgid,
      startTime: typeof startTime === 'string' && /^[A-Za-z0-9: ]{1,32}$/.test(startTime) ? startTime : null
    })) : null;
    observation.drain = { step: drain.step, run: drain.run, processes };
  }
  return observation;
}
function gateDeclineDetail(detail, observed) {
  const drain = observed.watchdogStop?.drain;
  if (drain) {
    const { drain: _drain, ...watchdogStop } = observed.watchdogStop;
    observed = { ...observed, watchdogStop };
  }
  const suffix = ' observed=' + JSON.stringify(observed);
  const line = Buffer.byteLength(suffix, 'utf8') <= 1024 ? detail + suffix : detail;
  if (!drain) return line;
  // Readers match the line as it was before the drain report, so the report only ever follows it.
  const processes = drain.processes === null ? 'unknown (no completed process observation)' : JSON.stringify(drain.processes);
  return line + ' watchdog drain deadline expired before cleanup was confirmed, pending=' + drain.step
    + ' run=' + drain.run + ' last counted=' + processes;
}
function lateScanDetail(observed) {
  const stop = observed.firstStop?.event === 'watchdog-stop' ? observed.watchdogStop : null;
  const phase = stop?.gap === undefined ? undefined : Object.keys(SCAN_STOP_EVENTS).find(kind => SCAN_STOP_EVENTS[kind] === stop.event);
  return phase && 'process-table scan did not complete in time (' + phase + ')';
}
const MESSAGES = Object.freeze({ READY: 'ready', ADMIT: 'admit', ADMISSION_EXIT: 'admission-exit', START: 'start', BODY_COMPLETE: 'body-complete', BODY_SCAN_COMPLETE: 'body-scan-complete', BODY_EXIT: 'body-exit', CLOSE: 'close', DRAIN: 'drain', STOP: 'stop', CUSTODY: 'custody', CLEANUP_COMPLETE: 'cleanup-complete' });
const CUSTODY = Object.freeze({ BEGIN: 'begin', ACK: 'ack', CLEAR: 'clear' });
const DARWIN_LAUNCHD = 'darwin-launchd-v1';
const SUPERVISOR_PID_ENVIRONMENT = 'DISCORD_SURFACE_GATE_SUPERVISOR_PID';
const SUPERVISOR_HOLDER_ENVIRONMENTS = Object.freeze([
  SUPERVISOR_PID_ENVIRONMENT,
  'DISCORD_SURFACE_GATE_JOB_PID'
]);
const SETTINGS = Object.freeze({ COMMAND: 'APERTURE_GATE_ADMISSION_COMMAND', BUDGET: 'APERTURE_GATE_TIME_LEFT_S', SLOWEST: 'APERTURE_GATE_SLOWEST_RUN_S' });
const REASONS = Object.freeze({ CAPACITY: 'capacity', SETUP: 'queue-missing', ADMISSION: 'setup', STALE: 'stale', INTERRUPTED: 'interrupted', TIMEOUT: 'timeout', CLEANUP: 'cleanup' });

function nodeOptionTokens(value) {
  const tokens = [];
  let quoted = false;
  let fresh = true;
  for (let index = 0; index < value.length; index += 1) {
    let character = value[index];
    if (character === '\\' && quoted) {
      if (++index === value.length) throw new Error('invalid escape in NODE_OPTIONS');
      character = value[index];
    } else if (character === ' ' && !quoted) {
      fresh = true;
      continue;
    } else if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (fresh) { tokens.push(character); fresh = false; }
    else tokens[tokens.length - 1] += character;
  }
  if (quoted) throw new Error('unterminated string in NODE_OPTIONS');
  return tokens;
}

function hasNodePreload(value) {
  const preloadOptions = ['--require', '--import', '-r', '--experimental-loader', '--loader'];
  return nodeOptionTokens(value).some(token => preloadOptions.some(option => token === option || token.startsWith(option + '=')));
}

function noVerdict(reason, detail, scratch, output = 2, secret) {
  if (scratch && secret) {
    const sentinel = path.join(scratch, 'declined-' + crypto.createHmac('sha256', secret).update('gate-no-verdict').digest('hex'));
    try { fs.closeSync(fs.openSync(sentinel, 'wx', 0o600)); }
    catch (error) { if (error.code === 'EEXIST') return NO_VERDICT; }
  }
  try { fs.writeSync(output, '\n' + MARKER + ' reason=' + reason + ': ' + String(detail).replace(/[\r\n]+/g, ' ') + '\n'); } catch {}
  return NO_VERDICT;
}

function canFinish(stopping) {
  return !stopping;
}

function releaseScratch(scratch, deadline) {
  if (!scratch) return true;
  const endTime = Number(deadline);
  const remaining = endTime - Date.now();
  if (!Number.isFinite(endTime) || remaining <= 0) {
    try { fs.writeSync(2, 'GATE_SCRATCH_CLEANUP_FAILED ETIMEDOUT\n'); } catch {}
    return false;
  }
  let result;
  try {
    result = spawnSync(process.execPath, ['-e', "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })", scratch], {
      encoding: 'utf8', timeout: Math.max(1, Math.floor(remaining)), killSignal: 'SIGKILL'
    });
  } catch (error) { result = { error }; }
  if (!result.error && result.status === 0) return true;
  let code = 'UNKNOWN';
  if (result.error?.code) code = result.error.code;
  else if (result.status === null || result.signal === 'SIGKILL') code = 'ETIMEDOUT';
  else if (result.status !== undefined) code = String(result.status);
  try { fs.writeSync(2, 'GATE_SCRATCH_CLEANUP_FAILED ' + code + '\n'); } catch {}
  return false;
}

function wholeSeconds(env, key, fallback) {
  const raw = Object.prototype.hasOwnProperty.call(env, key) ? env[key] : String(fallback);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(key + ' must be a positive whole number');
  return Number(raw);
}

function supervisorSnapshot(root, phase) {
  const budget = wholeSeconds(process.env, SETTINGS.BUDGET, 7200);
  const slowest = wholeSeconds(process.env, SETTINGS.SLOWEST, 3600);
  const deadline = Date.now() + budget * 1000;
  if (phase !== 'before' && phase !== 'after') throw new Error('unknown supervisor snapshot phase');
  const snapshot = JSON.parse(revision(root, deadline));
  // The admitted run records origin/main itself, so a fetch after it starts must not void the run.
  delete snapshot.target;
  return JSON.stringify({ snapshot, budget, slowest });
}

function supervisorReceiptValid() {
  const receiptPath = process.env[SUPERVISOR.RECEIPT];
  const token = process.env[SUPERVISOR.TOKEN];
  if (!receiptPath || !token) return false;
  try {
    const stat = fs.lstatSync(receiptPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    return fs.readFileSync(receiptPath, 'utf8') === token + '\n';
  } catch {
    return false;
  }
}

function deadlineError() {
  const error = new Error('source verification exceeded the gate deadline');
  error.code = 'ETIMEDOUT';
  return error;
}

function repositoryEnvironment(deadline) {
  const env = { ...process.env };
  const options = { encoding: 'utf8' };
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw deadlineError();
    options.timeout = Math.ceil(remaining);
  }
  const names = spawnSync('git', ['rev-parse', '--local-env-vars'], options);
  if (names.error?.code === 'ETIMEDOUT') throw names.error;
  if (names.status !== 0) throw new Error('cannot isolate repository environment');
  if (deadline !== undefined && Date.now() >= deadline) throw deadlineError();
  for (const name of names.stdout.trim().split('\n')) delete env[name];
  return env;
}

function git(root, args, optional = false, deadline, rawOutput = false) {
  const env = { ...repositoryEnvironment(deadline), LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  const options = { env };
  if (!rawOutput) options.encoding = 'utf8';
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw deadlineError();
    options.timeout = Math.ceil(remaining);
  }
  const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], options);
  if (result.error?.code === 'ETIMEDOUT') throw result.error;
  if (result.status !== 0) {
    if (optional && !result.error) return null;
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : result.stderr;
    throw new Error('cannot read the gate repository: ' + (stderr || result.error?.message || '').trim());
  }
  if (deadline !== undefined && Date.now() >= deadline) throw deadlineError();
  return result.stdout;
}

function digestField(digest, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const length = Buffer.allocUnsafe(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  digest.update(length);
  digest.update(bytes);
}

function revision(root, deadline) {
  const checkDeadline = () => {
    if (deadline !== undefined && Date.now() >= deadline) throw deadlineError();
  };
  checkDeadline();
  const digest = crypto.createHash('sha256');
  const realRoot = fs.realpathSync(root);
  checkDeadline();
  const repositoryRoot = git(root, ['rev-parse', '--show-toplevel'], true, deadline);
  const isRepositoryRoot = repositoryRoot !== null
    && fs.realpathSync(repositoryRoot.replace(/(?:\r?\n)+$/, '')) === realRoot;
  checkDeadline();
  const rawPaths = process.platform !== 'win32';
  const listed = isRepositoryRoot ? git(root, ['ls-files', '-c', '--others', '--exclude-standard', '-z'], true, deadline, rawPaths) : null;
  const ignoredBytecode = isRepositoryRoot
    ? git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ':(glob)**/__pycache__/*.pyc'], true, deadline, rawPaths)
    : null;
  const archiveFiles = (directory, prefix = rawPaths ? Buffer.alloc(0) : '') => fs.readdirSync(directory, {
    withFileTypes: true,
    ...(rawPaths ? { encoding: 'buffer' } : {})
  }).flatMap(item => {
    checkDeadline();
    const itemName = rawPaths ? item.name.toString('ascii') : item.name;
    if (!prefix.length && ['.git', 'node_modules', 'dist'].includes(itemName)) return [];
    const name = rawPaths
      ? Buffer.concat(prefix.length ? [prefix, Buffer.from('/'), item.name] : [item.name])
      : prefix + item.name;
    const child = rawPaths
      ? Buffer.concat([Buffer.isBuffer(directory) ? directory : Buffer.from(directory), Buffer.from(path.sep), item.name])
      : path.join(directory, item.name);
    return item.isDirectory() ? archiveFiles(child, rawPaths ? name : name + '/') : [name];
  });
  const listedFiles = listed === null
    ? archiveFiles(rawPaths ? Buffer.from(realRoot) : root)
    : rawPaths
      ? listed.toString('binary').split('\0').filter(Boolean).map(file => Buffer.from(file, 'binary'))
      : listed.split('\0').filter(Boolean);
  if (ignoredBytecode !== null) {
    const bytecodeFiles = rawPaths
      ? ignoredBytecode.toString('binary').split('\0').filter(Boolean).map(file => Buffer.from(file, 'binary'))
      : ignoredBytecode.split('\0').filter(Boolean);
    listedFiles.push(...bytecodeFiles);
  }
  const uniqueFiles = new Map();
  for (const file of listedFiles) uniqueFiles.set(rawPaths ? file.toString('hex') : file, file);
  const files = [...uniqueFiles.values()].sort(rawPaths ? Buffer.compare : undefined);
  const fileKey = file => rawPaths ? file.toString('hex') : file;
  const fileSet = new Set(files.map(fileKey));
  const realRootPrefix = rawPaths ? Buffer.from(realRoot + path.sep) : null;
  for (const file of files) {
    checkDeadline();
    const absolute = rawPaths ? Buffer.concat([realRootPrefix, file]) : path.join(root, file);
    digestField(digest, 'entry');
    digestField(digest, file);
    let stat;
    try { stat = fs.lstatSync(absolute); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      digestField(digest, 'missing');
      continue;
    }
    digestField(digest, String(stat.mode));
    if (stat.isSymbolicLink()) {
      let resolved;
      let targetStat;
      try {
        resolved = rawPaths ? fs.realpathSync(absolute, { encoding: 'buffer' }) : fs.realpathSync(absolute);
        targetStat = fs.statSync(absolute);
      } catch {
        throw new Error('unsupported source symlink: ' + String(file));
      }
      const relativeTarget = rawPaths
        ? resolved.subarray(0, realRootPrefix.length).equals(realRootPrefix) ? resolved.subarray(realRootPrefix.length) : null
        : path.relative(realRoot, resolved);
      const targetName = rawPaths ? relativeTarget?.toString('hex') : relativeTarget.split(path.sep).join('/');
      const remainsInside = rawPaths
        ? relativeTarget !== null && relativeTarget.length > 0
        : relativeTarget !== ''
          && relativeTarget !== '..'
          && !relativeTarget.startsWith('..' + path.sep)
          && !path.isAbsolute(relativeTarget);
      if (!remainsInside || !targetStat.isFile() || !fileSet.has(targetName)) {
        throw new Error('unsupported source symlink: ' + String(file));
      }
      digestField(digest, 'symlink');
      digestField(digest, rawPaths ? fs.readlinkSync(absolute, { encoding: 'buffer' }) : fs.readlinkSync(absolute));
      digestField(digest, rawPaths ? relativeTarget : targetName);
    } else if (stat.isFile()) {
      digestField(digest, 'file');
      digestField(digest, fs.readFileSync(absolute));
    } else throw new Error('unsupported source path: ' + file);
  }
  const branch = isRepositoryRoot
    ? git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true, deadline)?.trim() || null
    : null;
  const commonDirectory = isRepositoryRoot
    ? git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], true, deadline)?.trim()
    : null;
  const repository = commonDirectory ? fs.realpathSync(commonDirectory) : realRoot;
  return JSON.stringify({
    kind: isRepositoryRoot ? 'git' : 'archive',
    head: isRepositoryRoot ? git(root, ['rev-parse', '--verify', 'HEAD'], true, deadline)?.trim() || null : null,
    target: isRepositoryRoot ? git(root, ['rev-parse', '--verify', 'origin/main'], true, deadline)?.trim() || null : null,
    index: isRepositoryRoot ? git(root, ['ls-files', '--stage', '-z'], true, deadline) : null,
    branch,
    repository,
    files: digest.digest('hex')
  });
}

function sameSource(before, after) {
  const expected = JSON.parse(before);
  const actual = JSON.parse(after);
  return ['kind', 'head', 'index', 'branch', 'repository', 'files'].every(key => expected[key] === actual[key]);
}

function groupPeers(group, deadline) {
  const table = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: Math.max(1, deadline - Date.now())
  });
  if (table.status !== 0) throw new Error('cannot inspect owned process group');
  return table.stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(([pid, pgid, state]) =>
    Number(pgid) === group && Number(pid) !== table.pid && !state?.startsWith('Z'));
}

function relay(source, sink) {
  let held = '';
  return new Promise(resolve => {
    let ended = false;
    let waitingForDrain = false;
    let failed = false;
    let settled = false;
    const settle = result => {
      if (settled) return;
      settled = true;
      source.removeListener('error', fail);
      source.removeListener('close', sourceClosed);
      sink.removeListener('error', fail);
      sink.removeListener('close', sinkClosed);
      resolve(result);
    };
    const finish = () => { if (ended && !waitingForDrain) settle(!failed); };
    const fail = () => { failed = true; settle(false); };
    const resume = () => {
      waitingForDrain = false;
      source.resume();
      finish();
    };
    const write = text => {
      if (!text) return;
      if (sink.destroyed) { failed = true; return; }
      try {
        if (!sink.write(text)) {
          waitingForDrain = true;
          source.pause();
          sink.once('drain', resume);
        }
      } catch { fail(); }
    };
    const sourceClosed = () => { if (!ended) fail(); };
    const sinkClosed = () => { if (!ended || waitingForDrain) fail(); };
    source.setEncoding('utf8');
    source.on('data', chunk => {
      const text = held + chunk;
      let suffix = Math.min(text.length, MARKER.length - 1);
      while (suffix && !MARKER.startsWith(text.slice(-suffix))) suffix -= 1;
      held = suffix ? text.slice(-suffix) : '';
      write(text.slice(0, text.length - suffix).split(MARKER).join('CHILD-GATE-INDETERMINATE'));
    });
    source.on('end', () => {
      ended = true;
      if (held) write(held);
      held = '';
      finish();
    });
    source.on('error', fail);
    source.on('close', sourceClosed);
    sink.on('error', fail);
    sink.on('close', sinkClosed);
  });
}

async function runFullGate(root, label, entry, args) {
  let scratch;
  let sentinelSecret;
  let declined = false;
  const observed = { stage: 'setup', firstStop: null, workerError: false, workerErrorCode: null, workerExit: null, bodyExit: null, watchdogStop: null, workerStop: null, initialGroupProbe: null, finalGroupProbe: null, upstreamOrigin: 'UNKNOWN' };
  let deferredCapacity;
  const decline = (reason, detail) => {
    if (!declined) {
      declined = true;
      let diagnostic = detail;
      try { diagnostic = gateDeclineDetail(detail, observed); } catch {}
      noVerdict(reason, diagnostic, scratch, reason === REASONS.TIMEOUT ? 1 : 2, sentinelSecret);
    }
    return NO_VERDICT;
  };
  const started = Date.now();
  const supervisorKind = process.env[SUPERVISOR.ENVIRONMENT];
  if (supervisorKind !== SUPERVISOR.LINUX_SUBREAPER && supervisorKind !== DARWIN_LAUNCHD) {
    return decline(REASONS.ADMISSION, 'full gates require a verified pre-Node process supervisor; admission and body did not start');
  }
  if (!supervisorReceiptValid()) {
    return decline(REASONS.ADMISSION, 'full gate supervisor could not verify this launch; admission and body did not start');
  }
  if (hasNodePreload(process.env.NODE_OPTIONS || '')) return decline(REASONS.ADMISSION, 'NODE_OPTIONS loaders and module preloads are unsupported for full gates; admission and body did not start');
  const command = process.env[SETTINGS.COMMAND];
  if (!command) return decline(REASONS.SETUP, SETTINGS.COMMAND + ' is unset; nothing ran');
  if (process.platform === 'win32') return decline(REASONS.SETUP, 'a process-group gate supervisor is required on this host');
  let budget;
  let slowest;
  try {
    budget = wholeSeconds(process.env, SETTINGS.BUDGET, 7200);
    slowest = wholeSeconds(process.env, SETTINGS.SLOWEST, 3600);
  } catch (error) { process.stderr.write(error.message + '\n'); return 4; }
  const callerDeadline = started + budget * 1000;
  const deadline = callerDeadline - 5000;
  let worker;
  let workerExit;
  let guardian;
  let guardianExit;
  let guardianEnded = false;
  let guardianCompletion;
  let custodyPhase = 0;
  let cleanupVerified = false;
  let scratchIsPlatformOwned = false;
  const finishScratchCustody = () => (!worker || cleanupVerified)
    && (scratchIsPlatformOwned || releaseScratch(scratch, callerDeadline));
  const send = (child, message) => {
    try { if (child?.connected) child.send(message, () => {}); } catch {}
  };
  const untilCallerDeadline = promise => new Promise(resolve => {
    const timeout = setTimeout(() => resolve({ timedOut: true }), Math.max(0, callerDeadline - Date.now()));
    promise.then(value => { clearTimeout(timeout); resolve(value); });
  });
  let bodyStarted = false;
  let bodyFinished = false;
  let stopped;
  let timer;
  let outputDrain;
  let outputTimer;
  let finishOutputWait;
  let ticket;
  let premise;
  let bodyResult;
  let bodyLaunchError;
  let finalSnapshotRequired = false;
  const stop = (signal, event) => {
    observed.firstStop ||= { event, stage: observed.stage, reason: signal };
    stopped ||= signal;
    if (signal !== REASONS.TIMEOUT) finishOutputWait?.(false);
    send(guardian, { kind: MESSAGES.STOP, reason: signal });
    send(worker, { kind: MESSAGES.STOP, reason: signal });
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => {
    const handler = () => stop(REASONS.INTERRUPTED, signal); process.on(signal, handler); return [signal, handler];
  });
  const onDisconnect = () => stop(REASONS.INTERRUPTED, 'parent-disconnect');
  process.on('disconnect', onDisconnect);
  const observePendingInterrupts = async () => {
    // Cross a poll turn before classifying a synchronous source read.
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    if (process.connected === false) onDisconnect();
  };
  const removeInterruptHandlers = () => {
    process.removeListener('disconnect', onDisconnect);
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  timer = setTimeout(() => stop(REASONS.TIMEOUT, 'deadline'), Math.max(1, deadline - Date.now()));
  const runAdmission = guardianPid => new Promise(resolve => {
    const received = message => {
      if (message.kind === MESSAGES.ADMISSION_EXIT) {
        worker.removeListener('message', received);
        resolve(message);
      }
    };
    worker.on('message', received);
    Promise.race([workerExit, guardianExit]).then(() => { worker.removeListener('message', received); resolve({ code: NO_VERDICT, interrupted: true }); });
    const maxWait = Math.floor((deadline - Date.now()) / 1000) - slowest;
    if (maxWait < 1) {
      worker.removeListener('message', received);
      resolve({ capacity: true });
      return;
    }
    const holders = [worker.pid, guardianPid];
    if (supervisorKind === SUPERVISOR.LINUX_SUBREAPER) {
      const holder = Number(process.env[SUPERVISOR_PID_ENVIRONMENT]);
      if (Number.isSafeInteger(holder) && holder > 1 && !holders.includes(holder)) holders.push(holder);
    } else if (supervisorKind === DARWIN_LAUNCHD) {
      for (const name of SUPERVISOR_HOLDER_ENVIRONMENTS) {
        const holder = Number(process.env[name]);
        if (Number.isSafeInteger(holder) && holder > 1 && !holders.includes(holder)) holders.push(holder);
      }
    }
    if (supervisorKind === SUPERVISOR.LINUX_SUBREAPER && holders.length < 3) {
      worker.removeListener('message', received);
      resolve({ error: 'Linux supervisor holder is incomplete' });
      return;
    }
    if (supervisorKind === DARWIN_LAUNCHD && holders.length < 4) {
      worker.removeListener('message', received);
      resolve({ error: 'launchd supervisor holders are incomplete' });
      return;
    }
    const args = ['discord-surface-' + label, '--full-gate'];
    for (const holder of holders) args.push('--holder', String(holder));
    args.push('--max-wait', String(maxWait), '--ticket', ticket);
    send(guardian, { kind: MESSAGES.ADMIT });
    worker.send({
      kind: MESSAGES.ADMIT,
      command,
      args
    });
  });
  try {
    if (stopped) return decline(stopped === REASONS.TIMEOUT ? REASONS.TIMEOUT : REASONS.INTERRUPTED, stopped + ' before admission; nothing ran');
    if (Math.floor((deadline - Date.now()) / 1000) - slowest < 1) {
      return decline(REASONS.CAPACITY, 'caller budget leaves no time for admission plus execution');
    }
    try { premise = revision(root, deadline); }
    catch (error) {
      if (error.code === 'ETIMEDOUT' || Date.now() >= deadline) return decline(REASONS.TIMEOUT, 'source snapshot exceeded the gate deadline');
      throw error;
    }
    const snapshot = JSON.parse(premise);
    const branchIdentity = snapshot.kind === 'archive'
      ? 'archive'
      : snapshot.branch === null ? 'detached' : 'branch:' + snapshot.branch;
    ticket = 'discord:' + label + ':' + crypto.createHash('sha256').update(snapshot.repository + '\0' + branchIdentity + '\0' + (snapshot.head || snapshot.files)).digest('hex').slice(0, 32);
    sentinelSecret = crypto.randomBytes(32).toString('hex');
    const platformScratch = process.env[SCRATCH_ROOT];
    if (platformScratch) delete process.env[SCRATCH_ROOT];
    scratchIsPlatformOwned = Boolean(platformScratch);
    scratch = platformScratch || fs.mkdtempSync(path.join(os.tmpdir(), 'discord-gate-'));
    const workerEnvironment = repositoryEnvironment(deadline);
    delete workerEnvironment[NO_VERDICT_SECRET];
    delete workerEnvironment[SUPERVISOR.RECEIPT];
    delete workerEnvironment[SUPERVISOR.TOKEN];
    workerEnvironment[SCRATCH_ROOT] = scratch;
    observed.stage = 'worker-start';
    worker = fork(path.join(__dirname, 'full-gate-worker.js'), [String(deadline), entry, ...args], {
      cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc', 'ignore'], env: workerEnvironment
    });
    outputDrain = Promise.all([
      relay(worker.stdout, process.stdout),
      relay(worker.stderr, process.stderr),
      streamFinished(worker.stdout, { cleanup: true }),
      streamFinished(worker.stderr, { cleanup: true })
    ]).then(results => results[0] && results[1], () => false);
    worker.on('message', message => {
      if ([MESSAGES.ADMISSION_EXIT, MESSAGES.BODY_COMPLETE, MESSAGES.BODY_EXIT].includes(message.kind)) send(guardian, message);
      if (message.kind === MESSAGES.STOP) {
        try { observed.workerStop ||= workerStopObservation(message.workerObservation); } catch {}
      }
    });
    workerExit = new Promise(resolve => {
      worker.once('error', error => { observed.workerError = true; observed.workerErrorCode = gateErrorCode(error.code); resolve({ error }); });
      worker.once('exit', (code, signal) => {
        observed.workerExit = { code: Number.isSafeInteger(code) ? code : null, signal, stage: observed.stage };
        resolve({ code, signal });
      });
    });
    guardian = fork(path.join(__dirname, 'full-gate-watchdog.js'), [String(deadline), String(callerDeadline), String(worker.pid), entry, ...args], {
      cwd: root, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc', 'ignore'], env: workerEnvironment
    });
    guardian.on('message', message => {
      if (message.kind === MESSAGES.STOP) {
        try { observed.watchdogStop ||= watchdogStopObservation(message.observation); } catch {}
        const event = message.observation?.event;
        const escapedWriterDetected = process.platform === 'linux' && event === WATCHDOG_STOP_EVENTS.DRAIN_ESCAPES;
        if (!stopped && (escapedWriterDetected || event === WATCHDOG_STOP_EVENTS.DRAIN_PEERS || WATCHDOG_OBSERVATION_FAILURE_EVENTS.has(event))) {
          stop(escapedWriterDetected ? REASONS.CLEANUP : REASONS.INTERRUPTED, 'watchdog-stop');
        }
      }
      if (message.kind === MESSAGES.CUSTODY && Number.isSafeInteger(message.phase) && message.phase > 0) {
        if (message.state === CUSTODY.BEGIN && message.phase > custodyPhase) {
          custodyPhase = message.phase;
          send(guardian, { kind: MESSAGES.CUSTODY, state: CUSTODY.ACK, phase: message.phase });
        }
      }
      if (message.kind === MESSAGES.CLEANUP_COMPLETE && !guardianEnded && !guardianCompletion && message.code === 0 && Date.now() < callerDeadline) {
        guardianCompletion = { code: message.code };
      }
      if (message.kind === MESSAGES.START && bodyStarted && !stopped) send(worker, { kind: MESSAGES.START });
      if (message.kind === MESSAGES.BODY_SCAN_COMPLETE && bodyStarted && !stopped) send(worker, { kind: MESSAGES.BODY_SCAN_COMPLETE });
    });
    guardianExit = new Promise(resolve => {
      guardian.once('error', () => { stop(REASONS.INTERRUPTED, 'guardian-error'); });
      guardian.once('exit', (code, signal) => {
        guardianEnded = true;
        if (!guardianCompletion) stop(REASONS.INTERRUPTED, 'guardian-exit');
      });
      guardian.once('close', (code, signal) => resolve({ code, signal }));
    });
    const ready = await Promise.race([
      Promise.all([
        new Promise(resolve => worker.on('message', message => { if (message.kind === MESSAGES.READY) resolve(message); })),
        new Promise(resolve => guardian.on('message', message => { if (message.kind === MESSAGES.READY) resolve(message); }))
      ]),
      workerExit.then(() => null), guardianExit.then(() => null)
    ]);
    if (!ready || stopped) {
      const reason = stopped === REASONS.TIMEOUT ? REASONS.TIMEOUT : REASONS.INTERRUPTED;
      return decline(reason, stopped || 'watchdog unavailable; nothing ran');
    }
    if (!Number.isSafeInteger(guardian.pid) || guardian.pid < 1) {
      return decline(REASONS.SETUP, 'watchdog did not identify its admission holder; nothing ran');
    }
    observed.stage = 'admission';
    const admitted = await runAdmission(guardian.pid);
    if (stopped) return decline(stopped === REASONS.TIMEOUT ? REASONS.TIMEOUT : REASONS.INTERRUPTED, stopped + ' before admission; nothing ran');
    if (admitted.capacity) {
      deferredCapacity = 'caller budget leaves no time for admission plus execution';
      return NO_VERDICT;
    }
    if (admitted.interrupted) return decline(REASONS.INTERRUPTED, 'worker exited during admission; nothing ran');
    if (admitted.code === 4) return 4;
    if (admitted.error) return decline(REASONS.SETUP, admitted.error + '; nothing ran');
    if (admitted.code === 3) {
      deferredCapacity = 'not admitted; nothing ran';
      return NO_VERDICT;
    }
    if (admitted.code !== 0) {
      const reason = admitted.code == null ? REASONS.INTERRUPTED : REASONS.ADMISSION;
      const outcome = admitted.code == null ? 'signal' : 'exit ' + admitted.code;
      return decline(reason, 'admission ended unexpectedly (' + outcome + '); nothing ran');
    }
    if (revision(root, deadline) !== premise) return decline(REASONS.STALE, 'source changed during admission; nothing ran');
    const captured = JSON.parse(premise);
    process.stdout.write('FULL_GATE_SOURCE=' + JSON.stringify({ head: captured.head, target: captured.target, source: captured.files }) + '\n');
    const finished = new Promise(resolve => worker.on('message', message => {
      if (message.kind === MESSAGES.BODY_EXIT) {
        observed.bodyExit = { code: Number.isSafeInteger(message.code) ? message.code : null, stage: observed.stage };
        bodyFinished = true; resolve(message);
      }
    }));
    bodyStarted = true; send(guardian, { kind: MESSAGES.START });
    observed.stage = 'body';
    const result = await Promise.race([finished, workerExit.then(value => ({ workerExited: true, signal: value.signal })), guardianExit.then(value => ({ workerExited: true, signal: value.signal }))]);
    if (stopped || result.workerExited) return decline(stopped === REASONS.TIMEOUT ? REASONS.TIMEOUT : REASONS.INTERRUPTED, lateScanDetail(observed) || stopped || result.signal || 'worker exited before reporting the body result');
    bodyResult = result.code;
    bodyLaunchError = result.error;
    finalSnapshotRequired = true;
  } catch (error) {
    if (error.code === 'ETIMEDOUT' || Date.now() >= deadline) return decline(REASONS.TIMEOUT, 'gate work exceeded the caller deadline');
    return decline(REASONS.SETUP, error.message);
  }
  finally {
    observed.stage = 'cleanup';
    if (worker) {
      if (bodyStarted && !bodyFinished) stop(stopped || REASONS.INTERRUPTED, 'cleanup-stop');
      else send(guardian, { kind: MESSAGES.DRAIN });
      const guardianClosed = guardianExit ? await untilCallerDeadline(guardianExit) : { code: 0 };
      if (guardianClosed.timedOut) {
        stop(REASONS.TIMEOUT, 'guardian-cleanup-deadline');
        try { guardian.kill('SIGKILL'); } catch {}
      }
      if ((!guardian || guardianCompletion?.code === 0) && !stopped) send(worker, { kind: MESSAGES.CLOSE });
      else send(worker, { kind: MESSAGES.STOP, reason: stopped || REASONS.INTERRUPTED });
      const closed = await untilCallerDeadline(workerExit);
      let peers;
      try {
        peers = groupPeers(worker.pid, callerDeadline);
        observed.initialGroupProbe = { ok: true, count: peers.length, errorCode: null };
      } catch (error) {
        peers = [null];
        try { observed.initialGroupProbe = { ok: false, count: null, errorCode: gateErrorCode(error?.code) }; } catch {}
      }
      const hadPeers = peers.length > 0;
      if (!observed.initialGroupProbe.ok) {
        worker.stdout.destroy(); worker.stderr.destroy();
        const code = decline(REASONS.CLEANUP, 'owned process group could not be inspected');
        clearTimeout(timer);
        removeInterruptHandlers();
        return code;
      }
      if (peers.length) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(100, callerDeadline - Date.now()))));
        try {
          peers = groupPeers(worker.pid, callerDeadline);
          observed.finalGroupProbe = { ok: true, count: peers.length, errorCode: null };
        } catch (error) {
          peers = [null];
          try { observed.finalGroupProbe = { ok: false, count: null, errorCode: gateErrorCode(error?.code) }; } catch {}
        }
      }
      if (peers.length) {
        worker.stdout.destroy(); worker.stderr.destroy();
        const code = decline(REASONS.CLEANUP, 'owned process group could not be verified as drained');
        clearTimeout(timer);
        removeInterruptHandlers();
        return code;
      }
      cleanupVerified = !guardian || (Boolean(guardianCompletion) && guardianCompletion.code === guardianClosed.code && !guardianClosed.signal);
      if (!cleanupVerified) {
        worker.stdout.destroy(); worker.stderr.destroy();
        clearTimeout(timer);
        removeInterruptHandlers();
        return decline(REASONS.CLEANUP, lateScanDetail(observed) || 'owned writer completion is unknown; scratch custody retained');
      }
      if (closed.code !== 0 || hadPeers || guardianClosed.code !== 0) {
        worker.stdout.destroy(); worker.stderr.destroy();
        const cleanupReason = stopped === REASONS.CLEANUP;
        const code = decline(
          cleanupReason ? REASONS.CLEANUP : REASONS.INTERRUPTED,
          cleanupReason ? 'owned writer cleanup completed without a successful gate result' : 'owned process group was drained after interruption'
        );
        finishScratchCustody();
        clearTimeout(timer);
        removeInterruptHandlers();
        return code;
      }
      if (!finishScratchCustody()) {
        worker.stdout.destroy(); worker.stderr.destroy();
        clearTimeout(timer);
        removeInterruptHandlers();
        return decline(REASONS.CLEANUP, 'owned scratch removal failed; teardown completed');
      }
      const drained = await Promise.race([outputDrain, new Promise(resolve => {
        finishOutputWait = resolve;
        outputTimer = setTimeout(() => resolve(false), Math.max(1, callerDeadline - Date.now()));
        if (stopped && stopped !== REASONS.TIMEOUT) resolve(false);
      })]);
      clearTimeout(outputTimer); finishOutputWait = undefined;
      if (!drained || Date.now() >= deadline) {
        worker.stdout.destroy(); worker.stderr.destroy();
        const reason = stopped && stopped !== REASONS.TIMEOUT ? REASONS.INTERRUPTED : REASONS.TIMEOUT;
        const code = decline(reason, 'owned output did not finish within the gate deadline');
        finishScratchCustody();
        clearTimeout(timer);
        removeInterruptHandlers();
        return code;
      }
    }
    const released = finishScratchCustody();
    if (!released) {
      clearTimeout(timer);
      removeInterruptHandlers();
      return decline(REASONS.CLEANUP, 'owned scratch removal failed; teardown completed');
    }
    if (!finalSnapshotRequired) {
      clearTimeout(timer);
      removeInterruptHandlers();
    }
    if (deferredCapacity) {
      const reason = deferredCapacity;
      deferredCapacity = undefined;
      return decline(REASONS.CAPACITY, reason);
    }
  }
  if (finalSnapshotRequired) {
    observed.stage = 'source-verification';
    try {
      const finalRevision = revision(root, deadline);
      await observePendingInterrupts();
      const sourceChanged = !sameSource(premise, finalRevision);
      if (stopped === REASONS.TIMEOUT || Date.now() >= deadline) return decline(REASONS.TIMEOUT, 'source verification exceeded the gate deadline');
      if (stopped) return decline(REASONS.INTERRUPTED, 'source verification was interrupted');
      if (sourceChanged) return decline(REASONS.STALE, 'source changed during execution');
    } catch (error) {
      await observePendingInterrupts();
      if (error.code === 'ETIMEDOUT' || stopped === REASONS.TIMEOUT || Date.now() >= deadline) {
        return decline(REASONS.TIMEOUT, 'source verification exceeded the gate deadline');
      }
      if (stopped) return decline(REASONS.INTERRUPTED, 'source verification was interrupted');
      return decline(REASONS.STALE, 'unable to verify source after execution: ' + error.message);
    } finally {
      clearTimeout(timer);
      removeInterruptHandlers();
    }
  }
  if (bodyLaunchError) return decline(REASONS.ADMISSION, 'gate body could not start: ' + bodyLaunchError);
  return bodyResult;
}

module.exports = { WORKER_STOP_EVENTS, workerStopObservation, WATCHDOG_STOP_EVENTS, SCAN_STOP_EVENTS, gateSyscallObservation, watchdogStopObservation, gateDeclineDetail, canFinish, releaseScratch, noVerdict, REASONS, runFullGate, SCRATCH_ROOT, NO_VERDICT_SECRET, NO_VERDICT, MESSAGES, CUSTODY, revision, relay, groupPeers, nodeOptionTokens, supervisorSnapshot, SUPERVISOR };
