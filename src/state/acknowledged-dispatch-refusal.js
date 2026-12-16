'use strict';

const RECEIPT_KIND = 'dispatch-refused-after-acknowledgment';

function latestDispatchRefusal(state, message, claimKind, parseJson) {
  const { UNWRITTEN_RESEND_CLAIM } = require('../../dist/state/not-submitted-evidence');
  const row = state.db.prepare(`SELECT id, detail FROM receipts
    WHERE discord_id=? AND kind=? AND id > (
      SELECT id FROM receipts claim WHERE discord_id=? AND kind=?
        AND NOT ${UNWRITTEN_RESEND_CLAIM} ORDER BY id DESC LIMIT 1
    ) ORDER BY id DESC LIMIT 1`).get(message.id, RECEIPT_KIND, message.id, claimKind);
  const detail = parseJson(row?.detail, null);
  if (detail?.generation !== message.generation || !Number.isSafeInteger(detail.dispatchNumber) ||
      detail.dispatchNumber < 2 || typeof detail.reason !== 'string') return null;
  return { receiptId: row.id, dispatchNumber: detail.dispatchNumber, reason: detail.reason };
}

function recordDispatchRefusal(state, message, claimReceiptId, error, claimKind, parseJson) {
  const { claimId, dispatchNumber } = state.db.prepare(
    'SELECT MAX(id) AS claimId, COUNT(*) AS dispatchNumber FROM receipts WHERE discord_id=? AND kind=?'
  ).get(message.id, claimKind);
  if (claimId !== claimReceiptId || dispatchNumber < 2 || latestDispatchRefusal(state, message, claimKind, parseJson)) return null;
  const reason = (error ? require('../discord/recovery-fetch').caughtText(error) : 'listener refused the dispatch').slice(0, 200);
  state.receipt(message.id, RECEIPT_KIND, { generation: message.generation, dispatchNumber, reason });
  return { dispatchNumber, reason };
}

function hasRefusedDispatchResendApproval(state, message, claimKind, approvalKind, parseJson) {
  const refusal = latestDispatchRefusal(state, message, claimKind, parseJson);
  return Boolean(refusal && state.db.prepare(
    "SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND id>? AND detail='{}' LIMIT 1"
  ).get(message.id, approvalKind, refusal.receiptId));
}

module.exports = { latestDispatchRefusal, recordDispatchRefusal, hasRefusedDispatchResendApproval };
