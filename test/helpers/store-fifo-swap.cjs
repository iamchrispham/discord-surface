'use strict';
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

const SWAP_ENV = 'DISCORD_SURFACE_TEST_FIFO_SWAP';
const AT_ENV = 'DISCORD_SURFACE_TEST_FIFO_SWAP_AT';
const target = process.env[SWAP_ENV];

const swapForFifo = (file, mode = '600') => {
  fs.rmSync(file, { force: true });
  execFileSync('mkfifo', ['-m', mode, file]);
};

// Set by a run that checks afterwards that every process the tests started has ended.
const recordPid = pid => {
  if (process.env.DISCORD_SURFACE_TEST_PID_LOG && pid) fs.appendFileSync(process.env.DISCORD_SURFACE_TEST_PID_LOG, `${pid}\n`);
};

// Preloaded into a process whose environment names a store, this turns that store into a FIFO
// just before the process first opens it with SQLite, so every check on the path has already run.
// With an AT (see fifoSwapEnvironment) it swaps at the open the AT names instead, by SQLite or fs.openSync.
// Workers run the preload too, so only the main thread acts, or each worker would start another.
if (target && isMainThread) {
  const sqlite = require('node:sqlite');
  // A blocked open stops this thread's timers, so the exit deadline runs on a thread of its own.
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), 25000);`, { eval: true }).unref();
  const { DatabaseSync } = sqlite;
  const at = process.env[AT_ENV] ? JSON.parse(process.env[AT_ENV]) : null;
  let seen = 0;
  const swapAt = (file, readOnly) => {
    const named = at?.prefix ? String(file).startsWith(target) : file === target;
    if (seen >= (at?.nth ?? 1) || !named || (at && readOnly === Boolean(at.readWrite)) || !fs.existsSync(file)) return;
    if (++seen === (at?.nth ?? 1)) swapForFifo(`${file}${at?.suffix ?? ''}`, at?.mode);
  };
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(file, ...rest) {
      swapAt(file, rest[0]?.readOnly === true);
      super(file, ...rest);
    }
  };
  if (at) {
    const { openSync } = fs;
    fs.openSync = (file, flags = 'r', ...rest) => {
      swapAt(file, flags === 'r' || (typeof flags === 'number' && (flags & 3) === fs.constants.O_RDONLY));
      return openSync(file, flags, ...rest);
    };
  }
}

// at: { nth, prefix, readWrite, mode, suffix } swaps the nth read-only (or read-write) open of db, or with prefix of any
// path starting with db, for a FIFO of mode (600 by default); with suffix the FIFO goes at that path plus suffix instead.
function fifoSwapEnvironment(db, at) {
  return { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(__filename)}`, [SWAP_ENV]: db,
    ...(at ? { [AT_ENV]: JSON.stringify(at) } : {}) };
}

// Waits for the swap, holds, then makes the FIFO writable and opens it to write without blocking: success frees a
// reader that was still blocked on it ('freed-reader'), ENXIO means none was ('no-reader'). It exits by itself within 30 s.
// A file ending in * waits for a FIFO whose name starts with the rest.
const PROBE = `
const fs = require('node:fs');
const path = require('node:path');
let [file, hold, wait] = process.argv.slice(1);
setTimeout(() => process.exit(3), 30000).unref();
const finish = word => { fs.writeSync(1, word); process.exit(0); };
const fifoAt = name => { try { return fs.lstatSync(name).isFIFO(); } catch { return false; } };
const prefix = file.endsWith('*') ? file.slice(0, -1) : null;
const isFifo = () => {
  if (!prefix) return fifoAt(file);
  const found = fs.readdirSync(path.dirname(prefix)).map(name => path.join(path.dirname(prefix), name))
    .find(name => name.startsWith(prefix) && fifoAt(name));
  if (found) file = found;
  return Boolean(found);
};
const write = () => {
  let fd;
  if (prefix) isFifo();
  try {
    fs.chmodSync(file, 0o600);
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
  }
  catch (error) { finish(error.code === 'ENXIO' ? 'no-reader' : 'error ' + error.code); }
  fs.closeSync(fd);
  finish('freed-reader');
};
// A writer told on stdin that its command has ended writes then instead of waiting out the hold.
if (process.argv[4] === 'early') process.stdin.once('data', write).resume();
const started = Date.now();
const poll = setInterval(() => {
  if (isFifo()) {
    clearInterval(poll);
    setTimeout(write, Number(hold));
  } else if (Date.now() - started > Number(wait)) {
    clearInterval(poll);
    finish('no-fifo');
  }
}, 20);
`;

// waitMs bounds the wait for the FIFO itself, for a swap that is refused and removed before the probe can see it.
function startFifoProbe(file, holdMs, waitMs = 20000) {
  const probe = spawn(process.execPath, ['-e', PROBE, file, String(holdMs), String(waitMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  recordPid(probe.pid);
  let output = '';
  probe.stdout.on('data', chunk => { output += chunk; });
  return new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.once('close', () => resolve(output));
  });
}

// startFifoProbe that also opens the FIFO to write at once after writeNow(), so a test whose command has ended need not
// wait out the hold. It exits by itself within 30 s.
function startFifoWriter(file, holdMs, waitMs = 0) {
  const writer = spawn(process.execPath, ['-e', PROBE, file, String(holdMs), String(waitMs), 'early'], { stdio: ['pipe', 'pipe', 'inherit'] });
  recordPid(writer.pid);
  let output = '';
  writer.stdout.on('data', chunk => { output += chunk; });
  writer.stdin.on('error', () => {});
  const result = new Promise((resolve, reject) => {
    writer.once('error', reject);
    writer.once('close', () => resolve(output));
  });
  return { result, writeNow: () => writer.stdin.end('now') };
}

// Promise.all would end the test at the first failing case, and its cleanup would then remove folders that the commands
// still running in the other cases create again.
async function settleAll(cases) {
  const failed = (await Promise.allSettled(cases)).find(outcome => outcome.status === 'rejected');
  if (failed) throw failed.reason;
}

module.exports = { fifoSwapEnvironment, recordPid, settleAll, startFifoProbe, startFifoWriter };
