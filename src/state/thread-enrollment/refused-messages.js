'use strict';

const { REFUSED_MESSAGE_PREFIX } = require('../../../dist/state/thread-enrollment/refusals');

const prefix = (threadId, generation) => `${REFUSED_MESSAGE_PREFIX}${threadId}:${generation}:`;

function stageRefusedMessage(state, enrollment, binding, event) {
  const key = prefix(enrollment.threadId, binding.generation) + event.id;
  state.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, JSON.stringify(event));
}

function stagedRefusedMessages(state, threadId, generation) {
  return state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ?').all(prefix(threadId, generation) + '*');
}

function hasStagedRefusedMessages(state, threadId, generation) {
  return Boolean(state.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').get(prefix(threadId, generation) + '*'));
}

function finishRefusedMessages(state, threadId, binding, agentToken, through, finish) {
  return state.transaction(() => {
    const route = state.getMessageRoute(threadId);
    if (!route?.enrollment || route.enrollment.state !== 'pending' ||
        route.binding.channelId !== binding.channelId || route.binding.generation !== binding.generation) return false;
    const staged = stagedRefusedMessages(state, threadId, binding.generation)
      .map(({ key, value }) => ({ key, event: JSON.parse(value) }))
      .sort((a, b) => BigInt(a.event.id) < BigInt(b.event.id) ? -1 : 1);
    for (const { key, event } of staged) {
      if (through !== null && BigInt(event.id) > BigInt(through)) break;
      const result = state.acceptDiscordMessage(event, {
        ready: false, coverageId: event.id, expectedBinding: binding, agentToken, replayRefused: true
      });
      if (result.stale) throw new Error('Refused thread binding changed during history commit');
      state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    }
    const enrollment = state.getThreadEnrollment(threadId);
    return finish(through ?? enrollment.recoveredThroughId);
  });
}

module.exports = { stageRefusedMessage, hasStagedRefusedMessages, finishRefusedMessages };
