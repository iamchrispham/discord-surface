'use strict';

const { READINESS_REPEAT_FENCE_KINDS } = require('./agent-completion');

const READINESS_RECEIPT_KIND = 'binding-readiness';
const READINESS_CAUSES = Object.freeze({ CODEX_APP_SERVER_START_FAILED: 'codex-app-server-start-failed' });
const FENCE_KIND_SQL = READINESS_REPEAT_FENCE_KINDS.map(kind => `'${kind}'`).join(', ');

// A binding-readiness row equal to the channel's previous fence-ordered row moves no readiness fence answer.
function isExactReadinessRepeat(previous, next) {
  return previous?.kind === READINESS_RECEIPT_KIND && next.kind === READINESS_RECEIPT_KIND &&
    previous.detail === next.detail && (previous.discord_id ?? null) === (next.discord_id ?? null);
}

function newestFenceReceipt(db, channelId) {
  return db.prepare(`SELECT kind, detail, discord_id FROM receipts
    WHERE kind IN (${FENCE_KIND_SQL}) AND json_extract(detail, '$.channelId')=?
    ORDER BY id DESC LIMIT 1`).get(channelId);
}

// Repeats keep the first row of each uninterrupted run: the last one can be the row a later fence lookup selects.
// Positions are one candidate id per fence interval left after removal, plus the end of each removed run.
function exactReadinessRepeats(db) {
  const previousByChannel = new Map();
  const repeats = [];
  const positions = [];
  const rows = db.prepare(`SELECT id, kind, detail, discord_id, json_extract(detail, '$.channelId') AS channel_id
    FROM receipts WHERE kind IN (${FENCE_KIND_SQL}) ORDER BY id`).iterate();
  for (const row of rows) {
    if (typeof row.channel_id !== 'string') continue;
    const previous = previousByChannel.get(row.channel_id);
    const repeat = isExactReadinessRepeat(previous?.row, row);
    if (repeat) {
      repeats.push(row.id);
    } else {
      if (previous?.repeat) positions.push({ channelId: row.channel_id, id: previous.row.id + 1 });
      positions.push({ channelId: row.channel_id, id: row.id + 1 });
    }
    previousByChannel.set(row.channel_id, { row, repeat });
  }
  for (const [channelId, previous] of previousByChannel) {
    if (previous.repeat) positions.push({ channelId, id: previous.row.id + 1 });
  }
  return { repeats, positions };
}

module.exports = { READINESS_RECEIPT_KIND, READINESS_CAUSES, isExactReadinessRepeat, newestFenceReceipt, exactReadinessRepeats };
