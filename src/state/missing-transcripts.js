'use strict';

const path = require('node:path');

const PREFIX = 'missing-transcript:';
const ADVICE = 'Restore the original transcript at this root if available, since no recover command settles an already-submitted message from a lost session.';
const UNANSWERED_ADVICE = "This session's folder is not answering. Check that the folder is reachable from the Gateway host.";
const LEGACY_HELD_ADVICE = 'A session folder is not answering. Check that the folder is reachable from the Gateway host. The Gateway will retry automatically.';

function transcriptAdvice({ blockedBy, heldBack }) {
  if (blockedBy?.kind === 'folder') return UNANSWERED_ADVICE;
  if (blockedBy?.kind === 'capacity') {
    const sessions = blockedBy.sessions.map(({ nativeId, root }) => `${nativeId} at ${root}`).join(', ');
    return `This session's search is paused because two other session folders are not answering (${sessions}). ` +
      'Check that those folders are reachable from the Gateway host. The Gateway will retry automatically.';
  }
  return heldBack === true ? LEGACY_HELD_ADVICE : ADVICE;
}

function writeMissingTranscript(state, key, fact) {
  if (!state.db) return;
  if (fact) {
    state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(PREFIX + key, JSON.stringify(fact));
  } else {
    state.db.prepare('DELETE FROM meta WHERE key=?').run(PREFIX + key);
  }
}

function clearMissingTranscripts(state) {
  state.db?.prepare('DELETE FROM meta WHERE key GLOB ?').run(`${PREFIX}*`);
}

function listMissingTranscripts(state, bindings, submittedState, unreadable) {
  const rows = state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ? ORDER BY key').all(`${PREFIX}*`);
  if (!rows.length) return [];
  const activeBindings = bindings.filter(binding => binding.active);
  const countSubmitted = state.db.prepare(`SELECT count(*) AS count FROM messages
    WHERE channel_id=? AND generation=? AND provider=? AND native_id=? AND state=?`);
  return rows.flatMap(row => {
    try {
      const fact = JSON.parse(row.value);
      const { provider, nativeId, root, since, searches, nextSearchAt } = fact;
      const matching = activeBindings.filter(binding => binding.provider === provider &&
        binding.nativeId === nativeId && (!binding.sessionRoot || path.resolve(binding.sessionRoot) === root));
      const submitted = matching.reduce((count, binding) => count +
        countSubmitted.get(binding.channelId, binding.generation, provider, nativeId, submittedState).count, 0);
      if (!submitted) return [];
      return [{
        provider, nativeId, root, searches, submitted,
        since: new Date(since).toISOString(), nextSearchAt: nextSearchAt === null ? null : new Date(nextSearchAt).toISOString(),
        action: transcriptAdvice(fact)
      }];
    } catch (error) {
      const { caughtError } = require('../discord/recovery-fetch');
      unreadable?.push({ read: 'missing transcript', key: row.key, error: caughtError(error).message });
      return [];
    }
  });
}

module.exports = { clearMissingTranscripts, listMissingTranscripts, writeMissingTranscript };
