'use strict';

const { REFUSED_MESSAGE_PREFIX, hasStagedRefusedMessages } = require('../../../dist/state/thread-enrollment/refusals');

const prefix = (threadId, generation) => `${REFUSED_MESSAGE_PREFIX}${threadId}:${generation}:`;

function stageRefusedMessage(state, enrollment, binding, event) {
  const key = prefix(enrollment.threadId, binding.generation) + event.id;
  state.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(event));
}

function keptMessage(row, threadId, generation) {
  const id = row.key.slice(prefix(threadId, generation).length);
  let event;
  try { event = JSON.parse(row.value); } catch {}
  return { key: row.key, id: /^\d+$/.test(id) ? BigInt(id) : null,
    event: event?.id === id && event.channelId === threadId ? event : null };
}

function finishRefusedMessages(state, threadId, binding, agentToken, through, finish) {
  const unreadable = [];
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
      }
      if (id !== null && (covered === null || id > covered)) covered = id;
      state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    }
    const enrollment = state.getThreadEnrollment(threadId);
    const cursor = enrollment.recoveredThroughId;
    return finish(through ?? (covered !== null && (!cursor || covered > BigInt(cursor)) ? String(covered) : cursor));
  });
  for (const key of unreadable) console.warn(`Skipped unreadable kept message for thread ${threadId} at key ${key}`);
  return finished;
}

module.exports = { stageRefusedMessage, hasStagedRefusedMessages, finishRefusedMessages };
