const SQLITE_CONSTRAINT_UNIQUE = 2067;

// The two multi-line targets keep their spacing inside the parentheses: stores built by earlier releases hold that text.
const INDEX_DEFINITIONS = Object.freeze([
  { name: 'bindings_native_id_unique', unique: true, target: 'bindings(provider, native_id) WHERE active=1' },
  { name: 'bindings_conductor_unique', unique: true, target: 'bindings(provider, conductor_id) WHERE active=1 AND conductor_id IS NOT NULL' },
  { name: 'messages_state_idx', target: 'messages(state)' },
  { name: 'messages_delivery_backfill_idx', target: 'messages(delivery_channel_id) WHERE delivery_channel_id IS NULL' },
  { name: 'thread_enrollments_parent_idx', target: 'thread_enrollments(parent_channel_id, active)' },
  { name: 'provision_conductor_unique', unique: true, target: 'provision_intents(provider, conductor_id) WHERE conductor_id IS NOT NULL' },
  { name: 'topic_publications_channel_idx', target: 'topic_publications(channel_id, updated_at)' },
  { name: 'topic_publications_unresolved_idx', target: "topic_publications(channel_id) WHERE status IN ('in_flight', 'unknown')" },
  { name: 'direct_post_outcome_message_idx', target: "receipts(json_extract(detail, '$.messageId')) WHERE kind='direct-post-outcome'" },
  { name: 'direct_post_outcome_nonce_idx', target: "receipts(json_extract(detail, '$.nonce')) WHERE kind='direct-post-outcome'" },
  { name: 'acknowledgment_receipt_idx', target: 'receipts(kind, discord_id, id)' },
  { name: 'agent_message_packet_idx', target: "receipts(json_extract(detail, '$.packet.id')) WHERE kind='agent-message'" },
  { name: 'receipts_channel_kind_idx', target: "receipts(json_extract(detail, '$.channelId'), kind)" },
  {
    name: 'ordinary_bound_identity_idx',
    target: `receipts(
      json_extract(detail, '$.channelId'),
      json_extract(detail, '$.nativeId'),
      json_extract(detail, '$.workspace'),
      json_extract(detail, '$.generation')
    ) WHERE kind='ordinary-bound'`
  },
  {
    name: 'ordinary_preflight_identity_idx',
    target: `receipts(
      json_extract(detail, '$.channelId'),
      json_extract(detail, '$.nativeId'),
      json_extract(detail, '$.workspace'),
      json_extract(detail, '$.generation'),
      json_extract(detail, '$.sessionRoot'),
      json_extract(detail, '$.outcome')
    ) WHERE kind='ordinary-native-preflight'`
  }
].map(Object.freeze));

const collapseWhitespace = sql => sql.replace(/\s+/g, ' ').trim();
const definitionSql = ({ name, unique, target }) => `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${target}`;

function duplicateRows(db, { target }) {
  const [, table, keyList, where] = /^(\w+)\(([^)]*)\)(?: WHERE (.+))?$/.exec(collapseWhitespace(target)) ?? [];
  // shortcut: rows are listed only for a plain column key, extend this when a unique index keys on an expression.
  if (!table) return 'the rows could not be listed';
  const keys = keyList.split(',').map(key => key.trim());
  const filter = [where ?? '1', ...keys.map(key => `${key} IS NOT NULL`)].map(clause => `(${clause})`).join(' AND ');
  const groups = db.prepare(`SELECT ${keys.join(', ')}, group_concat(rowid, ', ') AS rowids FROM ${table}
    WHERE ${filter} GROUP BY ${keys.join(', ')} HAVING count(*) > 1 LIMIT 5`).all();
  return groups.map(row => `${table} (${keys.join(', ')}) = (${keys.map(key => JSON.stringify(row[key])).join(', ')}) in rowids ${row.rowids}`).join('; ');
}

// RELEASE of the outermost savepoint is the commit, and a commit refused as busy stays open after ROLLBACK TO.
function rollBackRebuild(db, failure) {
  try {
    db.exec('ROLLBACK TO schema_index_rebuild');
    try {
      db.exec('RELEASE schema_index_rebuild');
    } catch {
      db.exec('ROLLBACK');
    }
  } catch (error) {
    // The savepoint is gone only when SQLite already rolled the whole transaction back, as it does on an I/O error.
    if (error?.message === 'no such savepoint: schema_index_rebuild') return;
    throw new Error(`${failure.message}; rolling the index rebuild back also failed: ${error.message}`, { cause: failure });
  }
}

const logRebuiltIndex = name => process.stderr.write(`discord-surface: rebuilt index ${name} because its stored definition did not match\n`);

// Lines go last so a failed write cannot skip what the open still owes, and a failed write reaches the caller only when nothing else failed.
function logRebuiltAfter(rebuilt, remaining) {
  let failure = null;
  try {
    remaining();
  } catch (error) {
    failure = { error };
  }
  for (const name of rebuilt) {
    try {
      logRebuiltIndex(name);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

// Any BEGIN failure counts as an open transaction, so the check fails closed. Outside one, a deferred BEGIN and its COMMIT take no lock and write nothing.
function transactionOpen(db) {
  try {
    db.exec('BEGIN');
  } catch {
    return true;
  }
  // A write statement still running on the connection refuses this COMMIT. The rollback drops its writes, which a BEGIN left open would drop at close.
  try {
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  return false;
}

// An index is derived from its table, so a stored definition that differs is rebuilt rather than refused.
// `uncommitted` is the array a caller inside a transaction logs after its COMMIT, or null when no transaction is open and the release is the commit.
function ensureSchemaIndex(db, name, uncommitted) {
  const releaseIsCommit = uncommitted === null && !transactionOpen(db);
  if (!releaseIsCommit && !Array.isArray(uncommitted)) {
    throw new TypeError(`ensureSchemaIndex ${name}: pass an array inside a transaction, or null when no transaction is open`);
  }
  const definition = INDEX_DEFINITIONS.find(candidate => candidate.name === name);
  const sql = definitionSql(definition);
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
  if (stored && collapseWhitespace(String(stored.sql)) === collapseWhitespace(sql)) return;
  db.exec('SAVEPOINT schema_index_rebuild');
  try {
    if (stored) db.exec(`DROP INDEX ${name}`);
    db.exec(sql);
    db.exec('RELEASE schema_index_rebuild');
  } catch (error) {
    rollBackRebuild(db, error);
    if (definition.unique && error?.errcode === SQLITE_CONSTRAINT_UNIQUE) {
      throw new Error(`unique index ${name} cannot be built because existing rows repeat its key: ${duplicateRows(db, definition)}`);
    }
    throw error;
  }
  if (!stored) return;
  if (uncommitted) uncommitted.push(name);
  else logRebuiltIndex(name);
}

function ensureSchemaIndexes(db, uncommitted) {
  for (const { name } of INDEX_DEFINITIONS) ensureSchemaIndex(db, name, uncommitted);
}

module.exports = { INDEX_DEFINITIONS, ensureSchemaIndex, ensureSchemaIndexes, logRebuiltAfter };
