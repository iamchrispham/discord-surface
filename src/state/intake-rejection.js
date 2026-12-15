'use strict';

const INTAKE_REJECTED = 'intake-rejected';

function recordIntakeRejection(state, { id, channelId, deliveryChannelId, reason, ready, held }) {
  state.receipt(null, INTAKE_REJECTED, {
    discordId: id, channelId, ...(deliveryChannelId ? { deliveryChannelId } : {}), reason, ready, ...held
  });
}

function heldMessageRejection(state, channelId, threadId, id, throughId = id) {
  const rows = state.db.prepare(`SELECT json_extract(detail, '$.discordId') AS first,
      json_extract(detail, '$.heldThroughId') AS last, json_extract(detail, '$.reason') AS reason
    FROM receipts
    WHERE json_extract(detail, '$.channelId') = ? AND kind = ?
      AND json_extract(detail, '$.deliveryChannelId') = ?
      AND json_type(detail, '$.heldGeneration') IS NOT NULL
      AND (json_extract(detail, '$.discordId') = ? OR json_type(detail, '$.heldThroughId') IS NOT NULL)`)
    .all(channelId, INTAKE_REJECTED, threadId, id);
  return rows.find(row => (row.first === id && throughId === id) || (
    typeof row.first === 'string' && typeof row.last === 'string' &&
    /^\d+$/.test(row.first) && /^\d+$/.test(row.last) && /^\d+$/.test(id) && /^\d+$/.test(throughId) &&
    BigInt(row.first) <= BigInt(id) && BigInt(throughId) <= BigInt(row.last)
  ))?.reason ?? null;
}

module.exports = { INTAKE_REJECTED, heldMessageRejection, recordIntakeRejection };
