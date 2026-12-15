'use strict';

const { ORDINARY_RECEIPT_KINDS } = require('../../ordinary/constants');
const { THREAD_RECEIPT_KINDS } = require('../../../dist/state/thread-enrollment/contracts');

function threadBindingTransition(db, binding) {
  const transition = db.prepare(`SELECT json_extract(detail, '$.intakeCutoff') AS intakeCutoff
    FROM receipts
    WHERE kind IN ('rebound', 'conductor-handoff', ?)
      AND json_extract(detail, '$.channelId')=?
      AND CAST(json_extract(detail, '$.generation') AS INTEGER)=?
    ORDER BY id DESC LIMIT 1`).get(ORDINARY_RECEIPT_KINDS.HANDOFF, binding.channelId, binding.generation) ?? null;
  if (!transition?.intakeCutoff) return transition;
  const previous = db.prepare(`SELECT json_extract(detail, '$.markerId') AS markerId
    FROM receipts WHERE kind=? AND json_extract(detail, '$.channelId')=?
      AND CAST(json_extract(detail, '$.generation') AS INTEGER)<?
    ORDER BY id ASC LIMIT 1`).get(THREAD_RECEIPT_KINDS.AUTO_ENROLLMENT_MARKER, binding.channelId, binding.generation);
  return { ...transition, previousMarkerId: previous?.markerId ?? null };
}

module.exports = { threadBindingTransition };
