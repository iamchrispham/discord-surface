'use strict';

const { THREAD_RECEIPT_KINDS } = require('../../dist/state/thread-enrollment/contracts');

const INTAKE_REJECTED = 'intake-rejected';

function recordIntakeRejection(state, { id, channelId, deliveryChannelId, reason, ready }) {
  state.receipt(null, INTAKE_REJECTED, {
    discordId: id, channelId, ...(deliveryChannelId ? { deliveryChannelId } : {}), reason, ready
  });
}

function readHeldMessageRejections(state, channelId, threadId) {
  return state.db.prepare(`SELECT json_extract(detail, '$.discordId') AS first,
      json_extract(detail, '$.heldThroughId') AS last, json_extract(detail, '$.reason') AS reason
    FROM receipts
    WHERE json_extract(detail, '$.channelId') = ? AND kind = ?
      AND json_extract(detail, '$.deliveryChannelId') = ?
    ORDER BY id`).all(channelId, THREAD_RECEIPT_KINDS.HELD_DROP, threadId);
}

function findHeldMessageRejection(rows, id, throughId = id) {
  return rows.find(row => (row.first === id && throughId === id) || (
    typeof row.first === 'string' && typeof row.last === 'string' &&
    /^\d+$/.test(row.first) && /^\d+$/.test(row.last) && /^\d+$/.test(id) && /^\d+$/.test(throughId) &&
    BigInt(row.first) <= BigInt(id) && BigInt(throughId) <= BigInt(row.last)
  ))?.reason ?? null;
}

function heldMessageRejection(state, channelId, threadId, id) {
  return findHeldMessageRejection(readHeldMessageRejections(state, channelId, threadId), id);
}

module.exports = { INTAKE_REJECTED, findHeldMessageRejection, heldMessageRejection, readHeldMessageRejections, recordIntakeRejection };
