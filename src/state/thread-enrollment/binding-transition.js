'use strict';

const { ORDINARY_RECEIPT_KINDS } = require('../../ordinary/constants');

function threadBindingTransition(db, binding) {
  return db.prepare(`SELECT created_at AS createdAt, json_extract(detail, '$.intakeCutoff') AS intakeCutoff
    FROM receipts
    WHERE kind IN ('rebound', 'conductor-handoff', ?)
      AND json_extract(detail, '$.channelId')=?
      AND CAST(json_extract(detail, '$.generation') AS INTEGER)=?
    ORDER BY id DESC LIMIT 1`).get(ORDINARY_RECEIPT_KINDS.HANDOFF, binding.channelId, binding.generation) ?? null;
}

module.exports = { threadBindingTransition };
