'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const maintenanceLockPath = dbPath => `${dbPath}.maintenance`;

function processStart(pid) {
  return require('../../dist/claude/socket-ownership/lock-owner.js').processIdentity(pid);
}

function processGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

// Null when absent. A lock this module publishes is always complete (written, synced, then linked), so a record
// without a pid and start never belonged to a running holder.
function readLock(lockPath) {
  let record = null;
  try { record = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
  }
  const pid = Number(record?.pid);
  const complete = Number.isSafeInteger(pid) && pid > 0 && typeof record?.start === 'string' && record.start.length > 0;
  return complete ? { pid, start: record.start } : { pid: null, start: null };
}

// A pid whose start cannot be read keeps the lock unless the pid is gone, since a wrong release would admit a writer.
function holderIsLive(holder) {
  if (holder?.pid === null || holder?.pid === undefined) return false;
  const start = processStart(holder.pid);
  return start === undefined ? !processGone(holder.pid) : start === holder.start;
}

function liveMaintenanceHolder(dbPath) {
  const holder = readLock(maintenanceLockPath(dbPath));
  return holderIsLive(holder) ? holder : null;
}

function assertNoStoreMaintenance(dbPath) {
  const holder = liveMaintenanceHolder(dbPath);
  if (holder) throw new Error(`store maintenance is running (pid ${holder.pid}); retry after it finishes`);
}

function writeSynced(file, text) {
  const descriptor = fs.openSync(file, 'w', 0o600);
  try {
    fs.writeSync(descriptor, text);
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

function acquireMaintenanceLock(dbPath) {
  const lockPath = maintenanceLockPath(dbPath);
  const start = processStart(process.pid);
  if (!start) throw new Error('cannot read this process start time, so its maintenance lock could not be told from a reused pid');
  const staging = `${lockPath}.${process.pid}`;
  writeSynced(staging, JSON.stringify({ pid: process.pid, start, startedAt: new Date().toISOString() }));
  try {
    fs.linkSync(staging, lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const holder = readLock(lockPath);
    if (holderIsLive(holder)) throw new Error(`store maintenance is already running (pid ${holder.pid})`);
    const left = holder?.pid ? `a maintenance lock left by pid ${holder.pid}` : 'an unreadable maintenance lock';
    throw new Error(`${left} remains at ${lockPath}; remove it and any ${dbPath}.compact-* files, then retry`);
  } finally {
    fs.rmSync(staging, { force: true });
  }
  return {
    release() {
      const holder = readLock(lockPath);
      if (holder?.pid === process.pid && holder.start === start) fs.rmSync(lockPath, { force: true });
    }
  };
}

function otherStoreOpeners(dbPath) {
  const files = ['', '-journal', '-wal', '-shm'].map(suffix => `${dbPath}${suffix}`).filter(file => fs.existsSync(file));
  const listed = spawnSync('lsof', ['-t', '--', ...files], { encoding: 'utf8', timeout: 60000 });
  if (listed.error) throw new Error(`cannot list processes holding the store: ${listed.error.message}`);
  // lsof exits 1 both when a listed file has no holder and when it fails; only a failure writes to stderr.
  const failure = listed.stderr.trim();
  if (listed.status !== 0 && (listed.status !== 1 || failure)) {
    throw new Error(`cannot list processes holding the store: lsof exited ${listed.status}${failure ? `: ${failure}` : ''}`);
  }
  const pids = listed.stdout.split('\n').map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  return [...new Set(pids)];
}

module.exports = { acquireMaintenanceLock, assertNoStoreMaintenance, liveMaintenanceHolder, maintenanceLockPath, otherStoreOpeners };
