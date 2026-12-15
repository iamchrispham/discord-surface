'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');
const { StateCorruptError, StoreRecoveryRequiredError } = require('./errors');
const { withinStoreReadDeadline } = require('./store-read-deadline');

// SQLite opens or reads each of these when it exists, and on a FIFO that open or read can wait for a writer without end.
const STORE_FILE_SUFFIXES = Object.freeze(['', '-journal', '-wal']);
// The first read runs before SurfaceState sets its busy_timeout, so it waits on another writer's lock as long.
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_READONLY_ROLLBACK = 776;
// SQLite follows at most this many links to the store's real name, and the kernel's realpath stops at a few dozen.
const MAX_STORE_LINKS = 201;

function fileKind(stat) {
  if (stat.isFIFO()) return 'a FIFO';
  if (stat.isDirectory()) return 'a directory';
  if (stat.isSocket()) return 'a socket';
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return 'a device';
  return 'something else';
}

// The name SQLite opens and puts -journal and -wal beside. The kernel resolves each `..` after the link before it, which
// text never can; past its link limit the folder is resolved the same way, a last name that does not exist yet keeps
// its name, and links that never end give none.
function storeRealPath(dbPath) {
  let file = dbPath;
  for (let links = 0; links < MAX_STORE_LINKS; links += 1) {
    try { return fs.realpathSync.native(file); } catch {}
    const dir = path.dirname(file) === file ? null : storeRealPath(path.dirname(file));
    if (dir === null) return null;
    const name = path.join(dir, path.basename(file));
    let target;
    try { target = fs.readlinkSync(name); } catch { return name; }
    file = path.isAbsolute(target) ? target : `${dir}/${target}`;
  }
  return null;
}

// stat follows links, so a -journal or -wal that links to a FIFO is refused too; a path stat cannot read is left to SQLite.
function refuseNonRegularStoreFiles(dbPath) {
  const store = storeRealPath(dbPath);
  if (store === null) return;
  for (const suffix of STORE_FILE_SUFFIXES) {
    const file = `${store}${suffix}`;
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile()) throw new StateCorruptError(`the store could not be opened: ${file} is ${fileKind(stat)}, not a regular file`);
  }
}

// SQLite takes mode=rw, which never creates the store, only in a URI. Each name is encoded as it stands, because
// pathToFileURL resolves `..` as text, so SQLite opens the path the check named.
const existingStoreUri = dbPath => `file://${dbPath.split('/').map(encodeURIComponent).join('/')}?mode=rw`;

// A read-only connection may not roll back a journal left by an interrupted write, so that refusal names the journal.
// Called by whoever makes a read-only connection's first read. Null for any other error.
function storeRecoveryRequired(error, dbPath) {
  if (error instanceof StoreRecoveryRequiredError) return error;
  if (error?.code !== 'ERR_SQLITE_ERROR' || error?.errcode !== SQLITE_READONLY_ROLLBACK) return null;
  return new StoreRecoveryRequiredError(`the store could not be opened: ${storeRealPath(dbPath) ?? dbPath}-journal was left by `
    + 'an interrupted write. Run `discord-surface status` on the same store to recover it '
    + '(the store file must be writable)', { cause: error });
}

// With a deadline the first read runs inside it too, because SQLite reads -journal and -wal there, not in the open.
function openStore(dbPath, { readOnly = false, readDeadline = null, existingOnly = false } = {}) {
  refuseNonRegularStoreFiles(dbPath);
  const filename = existingOnly && !readOnly ? existingStoreUri(dbPath) : dbPath;
  if (!readDeadline) return new DatabaseSync(filename, { readOnly });
  return withinStoreReadDeadline(readDeadline.command, () => {
    const db = new DatabaseSync(filename, { readOnly, timeout: BUSY_TIMEOUT_MS });
    try { db.prepare('SELECT COUNT(*) FROM sqlite_master').get(); }
    catch (error) { db.close(); throw (readOnly && storeRecoveryRequired(error, dbPath)) || error; }
    return db;
  }, readDeadline.timeoutMs);
}

// A copy step opens its target and copies in one call with no limit, so the target is made first as this command's own
// empty file: anything already at the name is refused, and nothing is created when it is.
function createCopyTarget(file) {
  refuseNonRegularStoreFiles(file);
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
}

// Each target must be a file createCopyTarget made.
const copyStore = (source, target) => backup(source, target);
const vacuumStoreInto = (db, target) => db.prepare('VACUUM INTO ?').run(target);

module.exports = { BUSY_TIMEOUT_MS, copyStore, createCopyTarget, openStore, refuseNonRegularStoreFiles, storeRecoveryRequired, vacuumStoreInto };
