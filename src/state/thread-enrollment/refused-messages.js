'use strict';

const { REFUSED_MESSAGE_PREFIX, REFUSED_MESSAGE_LIMITS, hasStagedRefusedMessages } = require('../../../dist/state/thread-enrollment/refusals');

const prefix = (threadId, generation) => `${REFUSED_MESSAGE_PREFIX}${threadId}:${generation}:`;

function stageRefusedMessage(state, enrollment, binding, event) {
  const { threadId } = enrollment;
  const key = prefix(threadId, binding.generation) + event.id;
  if (state.db.prepare('SELECT 1 FROM meta WHERE key=?').get(key)) return null;
  const counts = state.db.prepare(`SELECT COUNT(*) AS total,
    COUNT(CASE WHEN key >= ? AND key < ? THEN 1 END) AS thread FROM meta WHERE key GLOB ?`)
    .get(`${REFUSED_MESSAGE_PREFIX}${threadId}:`, `${REFUSED_MESSAGE_PREFIX}${threadId};`, `${REFUSED_MESSAGE_PREFIX}*`);
  if (counts.thread >= REFUSED_MESSAGE_LIMITS.thread) return 'thread';
  if (counts.total >= REFUSED_MESSAGE_LIMITS.store) return 'store';
  state.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(event));
  return null;
}

function refusedMessageStatus({ db }) {
  const threads = db.prepare(`WITH keys AS (
      SELECT substr(key, ?) AS suffix FROM meta WHERE key GLOB ?
    ) SELECT substr(suffix, 1, instr(suffix, ':') - 1) AS threadId, COUNT(*) AS count
    FROM keys GROUP BY threadId ORDER BY threadId`)
    .all(REFUSED_MESSAGE_PREFIX.length + 1, `${REFUSED_MESSAGE_PREFIX}*`);
  return { threads, total: threads.reduce((total, thread) => total + thread.count, 0), limits: REFUSED_MESSAGE_LIMITS };
}

function refusedMessageReceiptCursor({ db }) {
  return db.prepare('SELECT MAX(id) AS id FROM receipts').get().id ?? 0;
}

function unkeptRefusedMessageCoverage({ db }, threadId, parentChannelId, after, boundaryReceiptId) {
  const cursor = after ?? '0';
  return db.prepare(`SELECT json_extract(detail, '$.discordId') AS discordId,
    MAX(id) OVER () AS latestReceiptId FROM receipts NOT INDEXED
    WHERE id > ? AND kind='intake-rejected' AND json_valid(detail)
    AND json_extract(detail, '$.channelId')=? AND json_extract(detail, '$.deliveryChannelId')=?
    AND json_type(detail, '$.refusedMessageLimit')='text'
    AND (length(discordId), discordId) > (length(?), ?)
    ORDER BY length(discordId) DESC, discordId DESC LIMIT 1`)
    .get(boundaryReceiptId, parentChannelId, threadId, cursor, cursor) ?? null;
}

function keptMessage(row, threadId, generation) {
  const id = row.key.slice(prefix(threadId, generation).length);
  let event;
  try { event = JSON.parse(row.value); } catch {}
  return { key: row.key, id: /^\d+$/.test(id) ? BigInt(id) : null,
    event: event?.id === id && event.channelId === threadId ? event : null };
}

function finishRefusedMessages(state, threadId, binding, agentToken, through, finish, historyOverflow = []) {
  const unreadable = [];
  const finished = state.transaction(() => {
    const route = state.getMessageRoute(threadId);
    if (!route?.enrollment || route.enrollment.state !== 'pending' ||
        route.binding.channelId !== binding.channelId || route.binding.generation !== binding.generation) return false;
    const staged = state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?')
      .all(prefix(threadId, binding.generation) + '*')
      .map(row => keptMessage(row, threadId, binding.generation));
    const savedIds = new Set(staged.filter(row => row.event).map(row => row.event.id));
    // A live copy saved during the history read still wins over Discord's copy.
    for (const event of historyOverflow) {
      if (savedIds.has(event.id)) continue;
      staged.push({ key: null, id: BigInt(event.id), event });
      savedIds.add(event.id);
    }
    staged.sort((a, b) => (a.id ?? 0n) < (b.id ?? 0n) ? -1 : 1);
    const limit = through === null ? null : BigInt(through);
    let covered = null;
    for (const { key, id, event } of staged) {
      if (limit !== null && (id === null || id > limit)) continue;
      if (id === null || !event) {
        unreadable.push(key);
      } else {
        const result = state.acceptDiscordMessage(event, {
          ready: false, coverageId: event.id, expectedBinding: binding, agentToken, replayRefused: true
        });
        if (result.stale) throw new Error('Refused thread binding changed during history commit');
      }
      if (id !== null && (covered === null || id > covered)) covered = id;
      if (key !== null) state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    }
    const enrollment = state.getThreadEnrollment(threadId);
    const cursor = enrollment.recoveredThroughId;
    return finish(through ?? (covered !== null && (!cursor || covered > BigInt(cursor)) ? String(covered) : cursor));
  });
  for (const key of unreadable) console.warn(`Skipped unreadable kept message for thread ${threadId} at key ${key}`);
  return finished;
}

module.exports = { stageRefusedMessage, hasStagedRefusedMessages, finishRefusedMessages, refusedMessageStatus,
  refusedMessageReceiptCursor, unkeptRefusedMessageCoverage };
