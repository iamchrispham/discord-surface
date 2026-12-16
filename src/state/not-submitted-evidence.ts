import { ACK, DISPATCH_CLAIM_RECEIPT, MESSAGE_STATES, REPLY_READY_RECEIPTS } from '../acknowledgment/constants';
import type { AcknowledgmentMessage, AcknowledgmentState } from '../acknowledgment/contracts';
import { COURIER_RECEIPT_KINDS } from './courier-route/constants';
import { DECISION_NATIVE_OUTCOMES } from './decision/types';

type ReceiptReader = Pick<AcknowledgmentState, 'db'>;

export const UNWRITTEN_RESEND_CLAIM = `EXISTS (
  SELECT 1 FROM receipts outcome WHERE outcome.discord_id=claim.discord_id
    AND outcome.kind='dispatch-not-submitted' AND outcome.id>claim.id
    AND CASE WHEN json_valid(outcome.detail) THEN json_extract(outcome.detail, '$.unwrittenResendClaimId')=claim.id END
)`;

// Courier retirement shares the resolution kind but includes its attempt identity.
const UNRETRIED_RESOLUTION = `WITH unretried_resolution AS (
  SELECT resolution.id FROM (
    SELECT id, detail FROM receipts WHERE discord_id=:messageId AND kind=:resolution ORDER BY id DESC LIMIT 1
  ) resolution JOIN (
    SELECT id, detail FROM receipts claim WHERE discord_id=:messageId AND kind=:claim
      AND NOT ${UNWRITTEN_RESEND_CLAIM} ORDER BY id DESC LIMIT 1
  ) claim ON claim.id < resolution.id
  WHERE resolution.detail='{}' AND CASE WHEN json_valid(claim.detail) THEN
    json_type(claim.detail, '$.generation')='integer' AND json_extract(claim.detail, '$.generation')=:generation END
)`;

function windowParameters(message: AcknowledgmentMessage) {
  return { ':messageId': message.id, ':resolution': COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED,
    ':claim': DISPATCH_CLAIM_RECEIPT, ':generation': message.generation };
}

export function acceptsLateNativeEvidence(state: ReceiptReader, message: AcknowledgmentMessage): boolean {
  return message.state === MESSAGE_STATES.ACCEPTED && Boolean(state.db.prepare(
    `${UNRETRIED_RESOLUTION} SELECT 1 FROM unretried_resolution`
  ).get(windowParameters(message)));
}

export function readLateNativeEvidence(state: ReceiptReader, message: AcknowledgmentMessage) {
  return state.db.prepare(`${UNRETRIED_RESOLUTION}
    SELECT 'reply' AS evidence FROM unretried_resolution resolution
    WHERE EXISTS (SELECT 1 FROM receipts WHERE discord_id=:messageId AND kind=:reply AND id>resolution.id
      AND CASE WHEN json_valid(detail) THEN json_extract(detail, '$.generation')=:generation END)
    UNION ALL
    SELECT 'acknowledgment' AS evidence
    FROM unretried_resolution resolution
    WHERE EXISTS (SELECT 1 FROM receipts WHERE discord_id=:messageId AND kind=:ack AND id>resolution.id
      AND CASE WHEN json_valid(detail) THEN json_extract(detail, '$.provider')=:provider
        AND json_extract(detail, '$.nativeId')=:nativeId AND json_extract(detail, '$.generation')=:generation END)
    UNION ALL
    SELECT CASE json_extract(receipt.detail, '$.source') WHEN :reply THEN 'reply' ELSE 'acknowledgment' END
    FROM unretried_resolution resolution JOIN receipts receipt ON receipt.id>resolution.id
    WHERE receipt.discord_id=:messageId AND receipt.kind='deleted-decision-hand-off'
      AND CASE WHEN json_valid(receipt.detail) THEN json_extract(receipt.detail, '$.outcome')=:submitted
        AND json_extract(receipt.detail, '$.source') IN ('native-acknowledgment', :reply) END
    LIMIT 1
  `).get<{ evidence: 'reply' | 'acknowledgment' }>({ ...windowParameters(message), ':reply': REPLY_READY_RECEIPTS.REPLY,
    ':ack': ACK.RECEIVED, ':provider': message.provider, ':nativeId': message.nativeId,
    ':submitted': DECISION_NATIVE_OUTCOMES.SUBMITTED })?.evidence;
}
