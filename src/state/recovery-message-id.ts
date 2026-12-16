import type { DirectPostDatabase } from './direct-post/contracts';
import { DECISION_RECEIPT_KINDS } from './decision/types';
import { readGatewayBotUserId } from './gateway-bot-user-id';
import { TOWN_HALL_CHILD_POST_RECEIPTS } from './town-hall-journal/child-posts';
import { OPERATOR_TOWN_HALL_ORIGINAL_PREFIX, OPERATOR_TOWN_HALL_POST_PREFIX, readTownHallMeta } from './town-hall-journal/held-children';
import { hasOtherRoomPublicationMessageId } from './town-hall-publication/repository';

type RecoveredPost =
  | { kind: 'reply'; messageId: string; partIndex: number }
  | { kind: 'directPost'; requestId: string; attemptId: string }
  | { kind: 'townHallRoom' | 'townHallChild'; journalKey: string; postId: string; attemptId: string };

const MAX_DISCORD_MESSAGE_ID = 18446744073709551615n;
const DISCORD_MESSAGE_ID = /^[1-9][0-9]{0,19}(?![\s\S])/;
const FOREIGN_POST = 'This Discord message was written by someone else. Give the id of the post the bot sent.';

export function assertRecoveryMessageId(
  db: DirectPostDatabase,
  BindingError: new (message: string) => Error,
  messageId: unknown,
  post: RecoveredPost
): asserts messageId is string {
  if (typeof messageId !== 'string' || !DISCORD_MESSAGE_ID.test(messageId) || BigInt(messageId) > MAX_DISCORD_MESSAGE_ID) {
    throw new BindingError('Recovery requires a Discord message id of 1 to 20 digits, with no leading zero, at most 18446744073709551615');
  }
  if (readTownHallMeta({ db }, OPERATOR_TOWN_HALL_POST_PREFIX + messageId) ||
      readTownHallMeta({ db }, OPERATOR_TOWN_HALL_ORIGINAL_PREFIX + messageId)) {
    throw new BindingError(FOREIGN_POST);
  }

  const replyId = post.kind === 'reply' ? post.messageId : null;
  const partIndex = post.kind === 'reply' ? post.partIndex : null;
  const requestId = post.kind === 'directPost' ? post.requestId : null;
  const directAttempt = post.kind === 'directPost' ? post.attemptId : null;
  const room = post.kind === 'townHallRoom' ? post : null;
  const child = post.kind === 'townHallChild' ? post : null;
  const childPrefix = TOWN_HALL_CHILD_POST_RECEIPTS.PREFIX;
  const childKind = child ? `${childPrefix}${child.journalKey}:${child.postId}` : null;

  const conflicts = db.prepare(`
    SELECT 1 FROM reply_parts WHERE message_id = :id AND (discord_id IS NOT :replyId OR part_index IS NOT :partIndex)
    UNION ALL
    SELECT 1 FROM messages WHERE reply_message_id = :id AND (discord_id IS NOT :replyId OR NOT EXISTS (
      SELECT 1 FROM reply_parts WHERE discord_id = :replyId AND part_index = :partIndex AND message_id = :id
    ))
    UNION ALL
    SELECT 1 FROM receipts WHERE kind = 'direct-post-outcome' AND json_extract(detail, '$.messageId') = :id
      AND (:requestId IS NULL OR json_extract(detail, '$.requestId') IS NOT :requestId
        OR json_extract(detail, '$.attemptId') IS NOT :directAttempt)
    UNION ALL
    SELECT 1 FROM receipts WHERE kind GLOB :childPosts AND json_extract(detail, '$.messageId') = :id
      AND (kind IS NOT :childKind OR json_extract(detail, '$.attemptId') IS NOT :childAttempt)
    UNION ALL
    SELECT 1 FROM receipts WHERE kind IN (:presentation, :presentationOutcome) AND json_extract(detail, '$.messageId') = :id
    UNION ALL
    SELECT 1 FROM receipts WHERE kind IN ('not-submitted-notice-outcome', 'dispatch-failed-notice-outcome', 'uncertain-notice-outcome')
      AND json_extract(detail, '$.noticeMessageId') = :id
    UNION ALL
    SELECT 1 FROM receipts WHERE kind = 'transport-receipt-outcome'
      AND (json_extract(detail, '$.receiptMessageId') = :id OR json_extract(detail, '$.responseMessageId') = :id)
    LIMIT 1
  `).all({
    ':id': messageId, ':replyId': replyId, ':partIndex': partIndex, ':requestId': requestId,
    ':directAttempt': directAttempt, ':childPosts': `${childPrefix}*`, ':childKind': childKind,
    ':childAttempt': child?.attemptId ?? null, ':presentation': DECISION_RECEIPT_KINDS.PRESENTATION,
    ':presentationOutcome': DECISION_RECEIPT_KINDS.PRESENTATION_OUTCOME
  });

  if (conflicts.length || hasOtherRoomPublicationMessageId(db, messageId, room)) {
    throw new BindingError('Discord message id already belongs to another post in this store');
  }

  const botUserId = readGatewayBotUserId(db);
  if (botUserId && db.prepare('SELECT 1 FROM messages WHERE discord_id = ? AND author_id IS NOT ?').all(messageId, botUserId).length) {
    throw new BindingError(FOREIGN_POST);
  }
}
