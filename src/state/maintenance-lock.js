'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const maintenanceLockPath = dbPath => `${dbPath}.maintenance`;

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readHolder(lockPath) {
  let text;
  try { text = fs.readFileSync(lockPath, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let pid = null;
  try { pid = Number(JSON.parse(text).pid); } catch {}
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
}

// An unreadable lock counts as held. A holder that died never left the store half swapped: the swap is one rename.
function liveMaintenanceHolder(dbPath) {
  const holder = readHolder(maintenanceLockPath(dbPath));
  if (!holder) return null;
  return holder.pid === null || processAlive(holder.pid) ? holder : null;
}

function assertNoStoreMaintenance(dbPath) {
  const holder = liveMaintenanceHolder(dbPath);
  if (holder) throw new Error(`store maintenance is running (pid ${holder.pid ?? 'unknown'}); retry after it finishes`);
}

function acquireMaintenanceLock(dbPath) {
  const lockPath = maintenanceLockPath(dbPath);
  const staging = `${lockPath}.${process.pid}`;
  fs.writeFileSync(staging, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
  try {
    fs.linkSync(staging, lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const holder = readHolder(lockPath);
    if (holder && (holder.pid === null || processAlive(holder.pid))) {
      throw new Error(`store maintenance is already running (pid ${holder.pid ?? 'unknown'})`);
    }
    throw new Error(`a maintenance lock left by pid ${holder?.pid} remains at ${lockPath}; remove it and any ${dbPath}.compact-* files, then retry`);
  } finally {
    fs.rmSync(staging, { force: true });
  }
  return {
    release() {
      if (readHolder(lockPath)?.pid === process.pid) fs.rmSync(lockPath, { force: true });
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
