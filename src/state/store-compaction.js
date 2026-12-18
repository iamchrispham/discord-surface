'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { KINDS } = require('../agent-message');
const { printedCommand } = require('../cli/printed-command');
const { readinessFence } = require('./agent-completion');
const { READINESS_RECEIPT_KIND, exactReadinessRepeats } = require('./readiness-receipts');
const { acquireMaintenanceLock, otherStoreOpeners, removeOrReport } = require('./maintenance-lock');
const { copyStore, createCopyTarget, openStore, refuseNonRegularStoreFiles, vacuumStoreInto } = require('./store-open');

const JOURNAL_SUFFIXES = Object.freeze(['-journal', '-wal', '-shm']);
// A discord id after every cutoff, so each candidate is also judged as if it arrived after recovery.
const LATEST_DISCORD_ID = '99999999999999999999';

function fileIdentity(file) {
  const stat = fs.statSync(file);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

function assertAlone(dbPath) {
  const openers = otherStoreOpeners(dbPath);
  if (openers.length) throw new Error(`the store is open in process ${openers.join(', ')}; stop it first`);
}

function assertGatewayStopped(gateway) {
  if (gateway?.state === 'running') throw new Error(`the Gateway is running (pid ${gateway.pid}); stop it first`);
  if (gateway?.state === 'unknown') throw new Error(`the Gateway state is unknown (${gateway.reason}); stop it first`);
}

function receiptCounts(db) {
  return db.prepare(`SELECT COUNT(*) AS receipts, COALESCE(SUM(kind=?), 0) AS bindingReadiness FROM receipts`).get(READINESS_RECEIPT_KIND);
}

// Each agent result against every channel, and each fence interval left after removal, judged as received before and after recovery.
function fenceAnswers(db, { candidates, positions }) {
  const channels = [...new Set(positions.map(position => position.channelId))];
  const questions = [
    ...candidates.flatMap(candidate => channels.map(channelId => ({ channelId, id: candidate.id, discordId: candidate.discord_id }))),
    ...positions.map(position => ({ ...position, discordId: null }))
  ];
  return questions.flatMap(({ channelId, id, discordId }) => [discordId, LATEST_DISCORD_ID].map(candidateDiscordId => {
    const decision = readinessFence(db, channelId, id, candidateDiscordId);
    return `${decision.allowed}:${decision.cutoffFollowsExplicitDemotion}`;
  }));
}

function agentResultCandidates(db) {
  return db.prepare(`SELECT id, discord_id FROM receipts WHERE kind='agent-message'
    AND json_extract(detail, '$.packet.kind')=? AND discord_id IS NOT NULL ORDER BY id`).all(KINDS.RESULT);
}

function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`).get().count]));
}

function sameReceipt(left, right) {
  return left.id === right.id && left.discord_id === right.discord_id && left.kind === right.kind &&
    left.detail === right.detail && left.created_at === right.created_at;
}

// Walks both stores by id: every kept row is byte-equal and every missing row is one the compaction chose to remove.
function survivingReceiptsMatch(original, compacted, removed) {
  const removedIds = new Set(removed);
  const kept = compacted.prepare('SELECT id, discord_id, kind, detail, created_at FROM receipts ORDER BY id').iterate();
  let next = kept.next();
  for (const row of original.prepare('SELECT id, discord_id, kind, detail, created_at FROM receipts ORDER BY id').iterate()) {
    if (removedIds.has(row.id)) {
      if (row.kind !== READINESS_RECEIPT_KIND) return false;
      continue;
    }
    if (next.done || !sameReceipt(row, next.value)) return false;
    next = kept.next();
  }
  return next.done === true;
}

// Only the opens and their first reads are bounded: the checks after them read whole stores, and their time grows with the store.
function verifyCompacted({ dbPath, outputPath, removed, before, inputs, readTimeoutMs }) {
  const failures = [];
  const readDeadline = { command: 'compact-store', timeoutMs: readTimeoutMs };
  const original = openStore(dbPath, { readOnly: true, readDeadline });
  let compacted;
  try { compacted = openStore(outputPath, { readOnly: true, readDeadline }); }
  catch (error) { original.close(); throw error; }
  try {
    const integrity = compacted.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
    if (integrity.length !== 1 || integrity[0] !== 'ok') failures.push(`integrity_check: ${integrity.slice(0, 3).join('; ')}`);
    const orphans = compacted.prepare('PRAGMA foreign_key_check').all().slice(0, 3);
    if (orphans.length) failures.push(`foreign_key_check: ${orphans.map(row => `${row.table} row ${row.rowid} names a missing ${row.parent} row`).join('; ')}`);
    const after = fenceAnswers(compacted, inputs);
    const changed = after.filter((answer, index) => answer !== before[index]).length;
    if (after.length !== before.length || changed) failures.push(`readiness fence answers changed: ${changed} of ${before.length}`);
    if (!survivingReceiptsMatch(original, compacted, removed)) failures.push('surviving receipts differ from the original');
    const sequence = db => JSON.stringify(db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all());
    if (sequence(original) !== sequence(compacted)) failures.push('sqlite_sequence differs from the original');
    const expectedCounts = tableCounts(original);
    expectedCounts.receipts -= removed.length;
    if (JSON.stringify(tableCounts(compacted)) !== JSON.stringify(expectedCounts)) failures.push('table row counts differ from the original');
    const schema = db => db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value;
    if (schema(original) !== schema(compacted)) failures.push('schema version differs from the original');
    try {
      const { SurfaceState } = require('../state');
      new SurfaceState(outputPath, { readOnly: true, requireCurrentSchema: true,
        readDeadline: { command: 'compact-store', timeoutMs: readTimeoutMs } }).close();
    } catch (error) { failures.push(`store open check: ${error?.message}`); }
    if (failures.length) throw new Error(`compacted store failed its checks: ${failures.join('; ')}`);
    return { integrity: 'ok', fenceAnswersCompared: before.length, schema: schema(compacted) };
  } finally {
    original.close();
    compacted.close();
  }
}

function onCopy(file, step, call) {
  try { return call(); }
  catch (error) { throw new Error(`${file} could not be ${step} (${error?.code || error?.message}); nothing was replaced`, { cause: error }); }
}

// Non-blocking and type-checked, so a pipe or directory swapped in for the copy is refused rather than waited on or renamed over the store.
function syncedDescriptor(file, allowDirectory = false) {
  const open = () => fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  // The folder is synced after the rename, when the store has been replaced.
  const descriptor = allowDirectory ? open() : onCopy(file, 'opened for its sync', open);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() && !(allowDirectory && stat.isDirectory())) throw new Error(`${file} is not a regular file; nothing was replaced`);
    fs.fsyncSync(descriptor);
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function fsyncPath(file) {
  fs.closeSync(syncedDescriptor(file, true));
}

function sameInode(left, right) {
  try {
    const [a, b] = [fs.lstatSync(left), fs.lstatSync(right)];
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}

function putOriginalBack(dbPath, backupPath, changed) {
  try { fs.renameSync(backupPath, dbPath); }
  catch (error) {
    throw new Error(`${changed} and putting the original store back failed (${error?.code || error?.message}): the original is intact at ${backupPath}; `
      + `stop every process that uses the store and rename it over ${dbPath}`, { cause: error });
  }
  try { fs.linkSync(dbPath, backupPath); }
  catch (error) {
    throw new Error(`${changed}, so the original store is back in place, but keeping its backup at ${backupPath} failed (${error?.code || error?.message})`,
      { cause: error });
  }
  throw new Error(`${changed}, so the original store is back in place; its backup is kept at ${backupPath}`);
}

function swapIn({ dbPath, outputPath, identity, stamp }) {
  assertAlone(dbPath);
  if (fileIdentity(dbPath) !== identity) throw new Error('the store changed during compaction; nothing was replaced');
  const journal = JOURNAL_SUFFIXES.map(suffix => `${dbPath}${suffix}`).find(file => fs.existsSync(file));
  if (journal) throw new Error(`${journal} exists; nothing was replaced`);
  onCopy(outputPath, 'set to mode 600', () => fs.chmodSync(outputPath, 0o600));
  // Held open to the comparison, so the synced copy's inode cannot be reused by whatever replaces its name.
  const synced = syncedDescriptor(outputPath);
  const backupPath = `${dbPath}.before-compact-${stamp}`;
  try {
    fs.linkSync(dbPath, backupPath);
    try { fs.renameSync(outputPath, dbPath); }
    catch (error) {
      const failed = `replacing the store with ${outputPath} failed (${error?.code || error?.message})`;
      // Removed only while it is a second name for the store, so it is never the last name of the original.
      if (!sameInode(dbPath, backupPath)) throw new Error(`${failed}; the original store is kept at ${backupPath}`, { cause: error });
      removeOrReport(backupPath);
      throw new Error(`${failed}; nothing was replaced`, { cause: error });
    }
    const copy = fs.fstatSync(synced);
    let placed;
    try { placed = fs.lstatSync(dbPath); }
    catch (error) { putOriginalBack(dbPath, backupPath, `the store path could not be read after the swap (${error?.code || error?.message})`); }
    if (placed.dev !== copy.dev || placed.ino !== copy.ino) {
      putOriginalBack(dbPath, backupPath, 'what is at the store path after the swap is not the compacted copy that was checked');
    }
  } finally { fs.closeSync(synced); }
  try { fsyncPath(path.dirname(dbPath)); }
  catch (error) {
    // Still a failure for scripts, but worded so the operator neither swaps again nor restores.
    throw new Error(`the swap is done but not yet durable: the compacted store is in place and the original is kept at ${backupPath}, `
      + `but syncing ${path.dirname(dbPath)} failed (${error?.code || error?.message}), so a crash before the next successful sync `
      + `could bring back the previous file. Do not run the swap again. Run the Gateway as usual, and check with ${printedCommand('status')} after the next restart`,
    { cause: error });
  }
  return backupPath;
}

async function compactStore({ dbPath, swap = false, gatewayStatus, readTimeoutMs }) {
  if (!fs.existsSync(dbPath)) throw new Error(`state database is missing: ${dbPath}`);
  // Before the lock, so a refused store gets no maintenance lock, even for a moment.
  refuseNonRegularStoreFiles(dbPath);
  const lock = acquireMaintenanceLock(dbPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const copyPath = `${dbPath}.compact-copy-${stamp}`;
  const outputPath = `${dbPath}.compact-${stamp}`;
  // Only names this run created are removed, so a refused target is left as it was found.
  const created = [];
  const createTarget = file => {
    onCopy(file, 'created', () => createCopyTarget(file));
    created.push(file);
  };
  try {
    assertGatewayStopped(gatewayStatus());
    assertAlone(dbPath);
    const readDeadline = { command: 'compact-store', timeoutMs: readTimeoutMs };
    // Its first read rolls back a hot journal before the identity is read or the copy reads any page.
    const source = openStore(dbPath, { readDeadline });
    let identity;
    try {
      identity = fileIdentity(dbPath);
      createTarget(copyPath);
      await copyStore(source, copyPath);
    } finally { source.close(); }
    const beforeBytes = fs.statSync(dbPath).size;
    const copy = openStore(copyPath, { readDeadline });
    let removed;
    let before;
    let inputs;
    let beforeCounts;
    try {
      const { repeats, positions } = exactReadinessRepeats(copy);
      removed = repeats;
      inputs = { candidates: agentResultCandidates(copy), positions };
      before = fenceAnswers(copy, inputs);
      beforeCounts = receiptCounts(copy);
      const remove = copy.prepare('DELETE FROM receipts WHERE id=?');
      copy.exec('BEGIN IMMEDIATE');
      try {
        for (const id of removed) remove.run(id);
        copy.exec('COMMIT');
      } catch (error) {
        copy.exec('ROLLBACK');
        throw error;
      }
      createTarget(outputPath);
      vacuumStoreInto(copy, outputPath);
    } finally { copy.close(); }
    fs.rmSync(copyPath, { force: true });
    const checks = verifyCompacted({ dbPath, outputPath, removed, before, inputs, readTimeoutMs });
    const afterBytes = onCopy(outputPath, 'read for its size', () => fs.statSync(outputPath).size);
    const report = {
      db: dbPath,
      before: { bytes: beforeBytes, ...beforeCounts },
      after: { bytes: afterBytes, receipts: beforeCounts.receipts - removed.length,
        bindingReadiness: beforeCounts.bindingReadiness - removed.length },
      removedRepeats: removed.length,
      checks,
      swapped: false,
      backup: null
    };
    if (!swap) return report;
    report.backup = swapIn({ dbPath, outputPath, identity, stamp });
    report.swapped = true;
    return report;
  } finally {
    for (const file of created) {
      for (const suffix of ['', ...JOURNAL_SUFFIXES]) removeOrReport(`${file}${suffix}`);
    }
    lock.release();
  }
}

function compactReofferAttempt(state, messageId, detail, supersededReceiptIds) {
  state.transaction(() => {
    state.receipt(messageId, 'claude-reoffer-attempt', detail);
    const remove = state.db.prepare(`
      DELETE FROM receipts WHERE id=? AND discord_id=?
      AND (kind='claude-reoffer-attempt' OR
        (kind='claude-reoffer-outcome' AND json_extract(detail, '$.outcome')='not_submitted'))
      AND json_extract(detail, '$.nativeId')=? AND json_extract(detail, '$.generation')=?
      AND json_extract(detail, '$.listenerInstanceId')=?
    `);
    for (const id of supersededReceiptIds) {
      remove.run(id, messageId, detail.nativeId, detail.generation, detail.listenerInstanceId);
    }
  });
}

module.exports = { compactStore, compactReofferAttempt };
