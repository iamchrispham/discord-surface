'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { loadRuntimeBuild } = require('../runtime-build');

const maintenanceLockPath = dbPath => `${dbPath}.maintenance`;

const lockOwner = () => loadRuntimeBuild(require, __filename, '../../dist/claude/socket-ownership/lock-owner.js');

const unreadableLock = (reason, directory = false) => ({ pid: null, start: null, unreadable: reason, directory });

// A plain rm fails on a directory.
const removalCommand = holder => (holder?.directory ? ' with rm -r' : '');

// Null when absent. A lock this module publishes is always complete (written, synced, then linked), so a record
// without a pid and start never belonged to a running holder. A read error says nothing either way, so it is marked.
// Never blocks or throws: the non-blocking open returns at once on a pipe with no writer, and release() runs in a swap's finally.
function readLock(lockPath) {
  let descriptor;
  try { descriptor = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    return unreadableLock(error?.code || error?.message);
  }
  let text;
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) return unreadableLock('not a regular file', stat.isDirectory());
    text = fs.readFileSync(descriptor, 'utf8');
  } catch (error) {
    return unreadableLock(error?.code || error?.message);
  } finally {
    try { fs.closeSync(descriptor); } catch {}
  }
  let record = null;
  try { record = JSON.parse(text); } catch {}
  const pid = Number(record?.pid);
  const complete = Number.isSafeInteger(pid) && pid > 0 && typeof record?.start === 'string' && record.start.length > 0;
  return complete ? { pid, start: record.start } : { pid: null, start: null };
}

function holderIsLive(holder) {
  if (holder?.pid === null || holder?.pid === undefined) return false;
  return lockOwner().isSocketLockOwnerAlive({ pid: holder.pid, identity: holder.start });
}

function assertNoStoreMaintenance(dbPath) {
  const lockPath = maintenanceLockPath(dbPath);
  const holder = readLock(lockPath);
  if (holder?.unreadable) {
    throw new Error(`cannot read the store maintenance lock at ${lockPath} (${holder.unreadable}), so a compaction may be running. `
      + `The store itself is intact. If no compact-store is running, remove ${lockPath}${removalCommand(holder)} and retry`);
  }
  if (holderIsLive(holder)) throw new Error(`store maintenance is running (pid ${holder.pid}); retry after it finishes`);
}

// Cleanup never replaces the outcome it follows, so a failed removal is reported instead of thrown.
function removeOrReport(file) {
  try { fs.rmSync(file, { force: true }); }
  catch (error) { process.stderr.write(`discord-surface: could not remove ${file} (${error?.code || error?.message})\n`); }
}

function writeSynced(descriptor, text) {
  try {
    const bytes = Buffer.byteLength(text);
    const written = fs.writeSync(descriptor, text);
    if (written !== bytes) throw new Error(`wrote ${written} of ${bytes} bytes of the maintenance lock`);
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

function acquireMaintenanceLock(dbPath) {
  const lockPath = maintenanceLockPath(dbPath);
  const start = lockOwner().processIdentity(process.pid);
  if (!start) throw new Error('cannot read this process start time, so its maintenance lock could not be told from a reused pid');
  const staging = `${lockPath}.${process.pid}`;
  // Exclusive create refuses an existing pipe or link instead of blocking on or following it.
  const descriptor = fs.openSync(staging, 'wx', 0o600);
  try {
    writeSynced(descriptor, JSON.stringify({ pid: process.pid, start, startedAt: new Date().toISOString() }));
    fs.linkSync(staging, lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const holder = readLock(lockPath);
    if (holderIsLive(holder)) throw new Error(`store maintenance is already running (pid ${holder.pid})`);
    const left = holder?.pid ? `a maintenance lock left by pid ${holder.pid}` : 'an unreadable maintenance lock';
    throw new Error(`${left} remains at ${lockPath}; remove it${removalCommand(holder)} and any ${dbPath}.compact-* files, then retry`);
  } finally {
    removeOrReport(staging);
  }
  return {
    release() {
      const holder = readLock(lockPath);
      if (holder?.pid === process.pid && holder.start === start) removeOrReport(lockPath);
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

module.exports = { acquireMaintenanceLock, assertNoStoreMaintenance, maintenanceLockPath, otherStoreOpeners, removeOrReport };
