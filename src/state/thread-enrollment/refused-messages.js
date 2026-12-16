'use strict';

const { THREAD_STATES } = require('../thread-enrollment');
const { REFUSED_MESSAGE_PREFIX, REFUSED_MESSAGE_LIMITS, hasStagedRefusedMessages, isReturningRefusal } =
  require('../../../dist/state/thread-enrollment/refusals');

const prefix = (threadId, generation) => `${REFUSED_MESSAGE_PREFIX}${threadId}:${generation}:`;

function stageRefusedMessage(state, enrollment, binding, event) {
  const key = prefix(enrollment.threadId, binding.generation) + event.id;
  state.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(event));
}

function stageLiveRefusedMessage(state, enrollment, binding, event) {
  const { threadId } = enrollment;
  const key = prefix(threadId, binding.generation) + event.id;
  const counts = state.db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN key=? THEN 1 END) AS duplicate,
    COUNT(CASE WHEN key >= ? AND key < ? THEN 1 END) AS thread FROM meta WHERE key GLOB ?`)
    .get(key, `${REFUSED_MESSAGE_PREFIX}${threadId}:`, `${REFUSED_MESSAGE_PREFIX}${threadId};`, `${REFUSED_MESSAGE_PREFIX}*`);
  if (counts.duplicate) return null;
  const threadFull = counts.thread >= REFUSED_MESSAGE_LIMITS.thread;
  const storeFull = counts.total >= REFUSED_MESSAGE_LIMITS.store;
  if (enrollment.state === THREAD_STATES.UNAVAILABLE && (threadFull || storeFull) && !isReturningRefusal(state, threadId)) {
    return threadFull ? 'thread' : 'store';
  }
  stageRefusedMessage(state, enrollment, binding, event);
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

function keptMessage(row, threadId, generation) {
  const id = row.key.slice(prefix(threadId, generation).length);
  let event;
  try { event = JSON.parse(row.value); } catch {}
  return { key: row.key, id: /^\d+$/.test(id) ? BigInt(id) : null,
    event: event?.id === id && event.channelId === threadId ? event : null };
}

function finishRefusedMessages(state, threadId, binding, agentToken, through, finish, logger) {
  const unreadable = [];
  const setAside = [];
  const finished = state.transaction(() => {
    const route = state.getMessageRoute(threadId);
    if (!route?.enrollment || route.enrollment.state !== 'pending' ||
        route.binding.channelId !== binding.channelId || route.binding.generation !== binding.generation) return false;
    const staged = state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?')
      .all(prefix(threadId, binding.generation) + '*')
      .map(row => keptMessage(row, threadId, binding.generation))
      .sort((a, b) => (a.id ?? 0n) < (b.id ?? 0n) ? -1 : 1);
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
        if (result.newSetAside) setAside.push(result);
      }
      if (id !== null && (covered === null || id > covered)) covered = id;
      state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    }
    const enrollment = state.getThreadEnrollment(threadId);
    const cursor = enrollment.recoveredThroughId;
    return finish(through ?? (covered !== null && (!cursor || covered > BigInt(cursor)) ? String(covered) : cursor));
  });
  for (const key of unreadable) console.warn(`Skipped unreadable kept message for thread ${threadId} at key ${key}`);
  const { logSetAsideMessage } = require('../unreadable-message');
  for (const result of setAside) logSetAsideMessage(result, logger);
  return finished;
}

module.exports = { stageRefusedMessage, stageLiveRefusedMessage, hasStagedRefusedMessages, finishRefusedMessages, refusedMessageStatus };
