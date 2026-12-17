import { KINDS, sameAddress, validAddress } from '../../agent-message';
import { DIRECT_POST_OUTCOMES, DIRECT_POST_PART_STATUSES } from '../../direct-post/contracts';
import { caughtError } from '../../discord/recovery-fetch';
import { AGENT_WITHDRAWAL_RECEIPTS } from '../agent-request-withdrawal';
import { OWNER_EVIDENCE, OWNER_EVIDENCE_REASON } from '../process-owner-evidence';
import { readTownHallPublicationSetInTransaction } from '../town-hall-publication/repository';
import type { TownHallPublication } from '../town-hall-publication/types';
import { CHILD_POST, TownHallChildPosts, type ChildPostStore } from './child-posts';
import { townHallDeliveryRefusal } from './delivery-policy';
import { listTownHallHolds, TOWN_HALL_HOLD_END, TOWN_HALL_HOLD_RECEIPT } from './held-children';
import { deletedSourceWithdrawalCommand, isTownHallSourceDeleted, type TownHallSourceStore } from './source-access';
import { TOWN_HALL_CHILD_REFUSALS, TOWN_HALL_JOURNAL_RECEIPTS, type TownHallBroadcastRecipient,
  type TownHallBroadcastSnapshot, type TownHallJournalDependencies } from './types';

const { FINAL_INTAKE_REFUSAL_REASONS } = require('../../../src/state/intake') as {
  FINAL_INTAKE_REFUSAL_REASONS: readonly string[];
};

export const TOWN_HALL_PROGRESS = {
  PLANNED: 'planned', POSTED: 'posted', NOT_SENT: 'not sent', UNKNOWN: 'outcome unknown', HELD: 'held',
  ACCEPTED: 'accepted', POSSIBLY_DELIVERED: 'possibly delivered', SUBMITTED: 'submitted',
  ACKNOWLEDGED: 'acknowledged', COMPLETED: 'completed', ENDED: 'ended'
} as const;

const END_REASON = {
  EXPIRED: TOWN_HALL_CHILD_REFUSALS.EXPIRED, WITHDRAWN: TOWN_HALL_CHILD_REFUSALS.WITHDRAWN,
  REFUSED: 'refused', RECIPIENT_CHANGED: 'recipient changed', REQUEST_WITHDRAWN: 'agent request withdrawn'
} as const;
const UNREADABLE_MESSAGE_CAUSE = 'message row is unreadable';

type Message = { id: string; state: string; error: string | null };
type ProgressStore = ChildPostStore & {
  getTownHallBroadcast(key: string): TownHallBroadcastSnapshot | null;
  readMessages(ids: string[]): Message[];
  hasNativeAcknowledgment(message: Message): boolean;
  hasCourierForwardClaim(id: string): boolean;
};
type MessageStates = Record<'ACCEPTED' | 'DISPATCHING' | 'UNCERTAIN' | 'SUBMITTED' | 'REJECTED' | 'DISPATCH_FAILED' |
  'REPLY_READY' | 'REPLYING' | 'REPLIED' | 'REPLY_FAILED' | 'REPLY_UNKNOWN' | 'AGENT_HANDLED_WITHOUT_POST', string>;
type EndReason = typeof END_REASON[keyof typeof END_REASON];
type ProgressRow = {
  state: typeof TOWN_HALL_PROGRESS[keyof typeof TOWN_HALL_PROGRESS];
  reason?: string;
  status?: number;
  messageId?: string | null;
  cause?: string;
  nextTryAt?: string;
};
type BroadcastSummary = { broadcastId: string; source: TownHallBroadcastSnapshot['plan']['source'];
  deadlineAt: number | null; counts: Record<string, number>; needsRecovery: boolean;
  sourceThreadDeleted?: true; withdrawCommand?: string }
  | { journalKey: string; state: 'unreadable'; error: string };

type Recoverable = { attemptId: string | null; nonce: string };

function recoveryFor(broadcast: TownHallBroadcastSnapshot, identityFlag: string, identity: string, post: Recoverable) {
  const flags = ['--town-hall-broadcast-id', broadcast.plan.broadcastId, '--town-hall-journal-key', broadcast.journalKey,
    identityFlag, identity, '--town-hall-attempt-id', post.attemptId as string];
  return { command: 'recover', notSent: [...flags, '--resolution', 'not_sent'],
    sent: [...flags, '--resolution', 'sent', '--town-hall-message-id', '<message-id>', '--town-hall-nonce', post.nonce] };
}

function roomStatus(state: ProgressStore, part: TownHallPublication) {
  if (!part.owner || ![DIRECT_POST_PART_STATUSES.CLAIMED, DIRECT_POST_PART_STATUSES.IN_FLIGHT].some(status => status === part.status)) {
    return part.status;
  }
  const { status, reason } = state.directPostOwnerEvidence(part.owner.ownerPid, part.owner);
  if (status === OWNER_EVIDENCE.MATCHING_LIVE) return part.status;
  if (part.status === DIRECT_POST_PART_STATUSES.IN_FLIGHT) return DIRECT_POST_OUTCOMES.UNKNOWN;
  if (status === OWNER_EVIDENCE.ABSENT && reason !== OWNER_EVIDENCE_REASON.IDENTITY_MISMATCH) return DIRECT_POST_OUTCOMES.NOT_SENT;
  return part.status;
}

function ended(reason: EndReason, messageId?: string, cause?: string): ProgressRow {
  return { state: TOWN_HALL_PROGRESS.ENDED, reason, ...(messageId ? { messageId } : {}), ...(cause ? { cause } : {}) };
}

function endReason(value: unknown): EndReason {
  switch (value) {
    case TOWN_HALL_HOLD_END.EXPIRED: return END_REASON.EXPIRED;
    case TOWN_HALL_HOLD_END.WITHDRAWN: return END_REASON.WITHDRAWN;
    case TOWN_HALL_HOLD_END.UNBOUND:
    case TOWN_HALL_HOLD_END.REBOUND:
    case TOWN_HALL_HOLD_END.HANDOFF:
    case TOWN_HALL_HOLD_END.DELETED: return END_REASON.RECIPIENT_CHANGED;
    default: return END_REASON.REFUSED;
  }
}

function fromMessage(state: ProgressStore, states: MessageStates, message: Message): ProgressRow {
  const messageId = message.id;
  if (message.state === states.AGENT_HANDLED_WITHOUT_POST) return { state: TOWN_HALL_PROGRESS.COMPLETED, messageId: null };
  if (state.hasNativeAcknowledgment(message)) return { state: TOWN_HALL_PROGRESS.ACKNOWLEDGED, messageId };
  if ([states.SUBMITTED, states.REPLY_READY, states.REPLYING, states.REPLIED, states.REPLY_FAILED,
    states.REPLY_UNKNOWN].includes(message.state)) {
    return { state: TOWN_HALL_PROGRESS.SUBMITTED, messageId };
  }
  if ([states.DISPATCHING, states.UNCERTAIN].includes(message.state) || state.hasCourierForwardClaim(messageId)) {
    return { state: TOWN_HALL_PROGRESS.POSSIBLY_DELIVERED, messageId };
  }
  if (message.state === states.ACCEPTED) return { state: TOWN_HALL_PROGRESS.ACCEPTED, messageId };
  return ended(endReason(message.error), messageId, message.error ?? undefined);
}

function matchesPlanAddress(expected: unknown, encoded: string): boolean {
  const address: unknown = JSON.parse(encoded);
  return validAddress(address) && sameAddress(expected, { ...address, nativeId: address.nativeId.toLowerCase() });
}

function acceptedResultIds(state: ProgressStore, broadcast: TownHallBroadcastSnapshot, packetIdsJson: string) {
  const targets = new Map(broadcast.recipients.map(({ packetId, target }) => [packetId, target]));
  const results = new Map<string, string>();
  const receipts = state.db.prepare(`SELECT discord_id, json_extract(detail, '$.packet.replyTo') AS reply_to,
      detail -> '$.packet.source' AS source, detail -> '$.packet.target' AS target
    FROM receipts WHERE kind='agent-message' AND json_extract(detail, '$.packet.kind')=?
    AND json_extract(detail, '$.packet.replyTo') IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .all(KINDS.RESULT, packetIdsJson);
  for (const row of receipts) {
    if (typeof row.reply_to !== 'string' || typeof row.discord_id !== 'string' || !row.discord_id ||
        typeof row.source !== 'string' || typeof row.target !== 'string' || results.has(row.reply_to)) continue;
    if (matchesPlanAddress(targets.get(row.reply_to), row.source) &&
        matchesPlanAddress(broadcast.plan.source, row.target)) results.set(row.reply_to, row.discord_id);
  }
  return results;
}

function decodedReceiptFacts(state: ProgressStore, broadcast: TownHallBroadcastSnapshot) {
  const packetIdsJson = JSON.stringify(broadcast.recipients.map(entry => entry.packetId));
  const receipts = state.db.prepare(`SELECT request.discord_id, json_extract(request.detail, '$.packet.id') AS packet_id,
      EXISTS (SELECT 1 FROM receipts AS withdrawal WHERE withdrawal.discord_id=request.discord_id AND withdrawal.kind=?
        AND json_extract(withdrawal.detail, '$.packetId')=json_extract(request.detail, '$.packet.id')) AS withdrawn
      FROM receipts AS request WHERE request.kind='agent-message'
        AND json_extract(request.detail, '$.townHallChild.journalKey')=? ORDER BY request.id`)
    .all(AGENT_WITHDRAWAL_RECEIPTS.REQUEST_WITHDRAWN, broadcast.journalKey);
  const acceptedIds = new Map(receipts.map(row => [String(row.packet_id), String(row.discord_id)]));
  const withdrawals = new Set(receipts.filter(row => Number(row.withdrawn) === 1).map(row => String(row.discord_id)));
  const messages = new Map(state.readMessages([...acceptedIds.values()]).map(message => [message.id, message]));
  const holdEnds = new Map<string, { reason: EndReason; messageId: string; cause: string }>();
  for (const row of state.db.prepare(`SELECT json_extract(detail, '$.childId') AS packet_id,
      json_extract(detail, '$.ending') AS ending, json_extract(detail, '$.messageId') AS message_id,
      json_extract(detail, '$.cause') AS cause FROM receipts WHERE kind=?
      AND json_extract(detail, '$.childId') IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .all(TOWN_HALL_HOLD_RECEIPT, packetIdsJson)) {
    if (row.ending !== TOWN_HALL_HOLD_END.DELIVERED) {
      holdEnds.set(String(row.packet_id), { reason: endReason(row.ending), messageId: String(row.message_id), cause: String(row.cause) });
    }
  }
  return { acceptedIds, messages, holdEnds, withdrawals, results: acceptedResultIds(state, broadcast, packetIdsJson) };
}

function refusedAtIntake(state: ProgressStore, packetId: string, messageId: string | undefined) {
  const [row] = state.db.prepare(`SELECT COALESCE(json_extract(detail, '$.discordId'), discord_id) AS message_id,
      COALESCE(json_extract(detail, '$.townHallRefusal'), json_extract(detail, '$.reason')) AS reason
    FROM receipts WHERE kind='intake-rejected' AND (
      ((discord_id=? OR json_extract(detail, '$.discordId')=?)
        AND json_extract(detail, '$.reason') IN (SELECT value FROM json_each(?)))
      OR (json_extract(detail, '$.endedTownHallChildId')=? AND json_extract(detail, '$.townHallRefusal') IS NOT NULL)
    )
    ORDER BY id DESC LIMIT 1`).all(messageId ?? null, messageId ?? null, JSON.stringify(FINAL_INTAKE_REFUSAL_REASONS), packetId);
  return row ? ended(endReason(row.reason), row.message_id == null ? undefined : String(row.message_id), String(row.reason)) : null;
}

export function readTownHallProgress(deps: TownHallJournalDependencies, state: ProgressStore, states: MessageStates,
  broadcast: TownHallBroadcastSnapshot, now: number, stopped: string | null = null) {
  return state.transaction(() => {
    const { plan, journalKey } = broadcast;
    const deliveryStop = townHallDeliveryRefusal(state, broadcast, now);
    const { acceptedIds, messages, holdEnds, withdrawals, results } = decodedReceiptFacts(state, broadcast);
    const holds = new Map(listTownHallHolds(state).filter(entry => entry.record.journalKey === journalKey)
      .map(({ record }) => [record.childId, record]));
    const posts = new TownHallChildPosts(deps, state, broadcast);
    const publication = readTownHallPublicationSetInTransaction(deps, state, journalKey, plan);
    const room = {
      complete: publication.complete, anchorMessageId: publication.anchorMessageId,
      parts: publication.parts.map(({ partId, index, publication: part }) => {
        const status = roomStatus(state, part);
        return { partId, index, state: status, messageId: part.messageId, ...(status === DIRECT_POST_OUTCOMES.UNKNOWN
          ? { recover: recoveryFor(broadcast, '--town-hall-part-id', partId, part) } : {}) };
      })
    };

    function project({ packetId, target }: TownHallBroadcastRecipient) {
      const post = posts.get(packetId);
      const acceptedId = acceptedIds.get(packetId);
      const message = acceptedId === undefined ? undefined : messages.get(acceptedId);
      const hold = holds.get(packetId);
      const holdEnd = holdEnds.get(packetId);
      const refused = acceptedId === undefined && !hold && refusedAtIntake(state, packetId, post?.messageId);
      const recover = post?.state === CHILD_POST.UNKNOWN ? recoveryFor(broadcast, '--town-hall-recipient-id', packetId, post) : null;
      const resultId = results.get(packetId);
      let progress: ProgressRow;
      if (acceptedId !== undefined && withdrawals.has(acceptedId)) {
        progress = ended(END_REASON.REQUEST_WITHDRAWN, acceptedId);
      } else if (resultId !== undefined) {
        progress = { state: TOWN_HALL_PROGRESS.COMPLETED, messageId: resultId };
      } else if (message) {
        progress = fromMessage(state, states, message);
        if (deliveryStop && progress.state === TOWN_HALL_PROGRESS.ACCEPTED) progress = ended(deliveryStop, message.id);
      } else if (acceptedId !== undefined) {
        progress = { state: TOWN_HALL_PROGRESS.POSSIBLY_DELIVERED, messageId: acceptedId, cause: UNREADABLE_MESSAGE_CAUSE };
      } else if (hold && !deliveryStop) {
        progress = { state: TOWN_HALL_PROGRESS.HELD, messageId: hold.messageId, cause: hold.cause,
          nextTryAt: new Date(hold.nextTryAt).toISOString() };
      } else if (holdEnd) {
        progress = ended(holdEnd.reason, holdEnd.messageId, holdEnd.cause);
      } else if (refused) {
        progress = refused;
      } else if (post?.state === CHILD_POST.UNKNOWN) {
        progress = { state: TOWN_HALL_PROGRESS.UNKNOWN, reason: post.reason, status: post.status };
      } else if (post?.state === CHILD_POST.IN_FLIGHT && deliveryStop) {
        progress = { state: TOWN_HALL_PROGRESS.POSSIBLY_DELIVERED, reason: 'Discord request is in flight' };
      } else if (post?.state === CHILD_POST.RECIPIENT_CHANGED) {
        progress = ended(END_REASON.RECIPIENT_CHANGED);
      } else if (deliveryStop) {
        progress = ended(deliveryStop, post?.messageId ?? hold?.messageId);
      } else if (post?.state === CHILD_POST.SENT) {
        progress = { state: TOWN_HALL_PROGRESS.POSTED, messageId: post.messageId };
      } else if (post?.state === CHILD_POST.NOT_SENT) {
        progress = { state: TOWN_HALL_PROGRESS.NOT_SENT, reason: post.reason, status: post.status };
      } else {
        progress = { state: TOWN_HALL_PROGRESS.PLANNED };
      }
      const posted = Boolean(post?.state === CHILD_POST.SENT || acceptedId !== undefined || hold || holdEnd || refused);
      return { packetId, target, ...progress, posted, ...(recover ? { recover } : {}) };
    }

    const recipients = broadcast.recipients.map(project);
    return { broadcastId: plan.broadcastId, source: plan.source, deadlineAt: plan.deadlineAt,
      ...(isTownHallSourceDeleted(state, plan.source) ? { sourceThreadDeleted: true as const } : {}),
      withdrawn: deliveryStop === END_REASON.WITHDRAWN, expired: plan.deadlineAt !== null && now >= plan.deadlineAt,
      room, stopped: stopped ?? deliveryStop, recipients, allPosted: recipients.every(row => row.posted), postedIsDelivered: false };
  });
}

function keepsBroadcastListed(recipient: ProgressRow, stopped: boolean, sourceThreadDeleted: boolean) {
  const { state, cause } = recipient;
  if (!stopped) return state !== TOWN_HALL_PROGRESS.COMPLETED && state !== TOWN_HALL_PROGRESS.ENDED;
  return state === TOWN_HALL_PROGRESS.UNKNOWN ||
    (state === TOWN_HALL_PROGRESS.POSSIBLY_DELIVERED && cause !== UNREADABLE_MESSAGE_CAUSE) ||
    (state === TOWN_HALL_PROGRESS.ACKNOWLEDGED && !sourceThreadDeleted);
}

export function listUnfinishedTownHalls(deps: TownHallJournalDependencies, state: ProgressStore & TownHallSourceStore,
  states: MessageStates, now: number, storeFlags = '') {
  const prefix = TOWN_HALL_JOURNAL_RECEIPTS.MANIFEST_PREFIX;
  return state.db.prepare('SELECT DISTINCT kind FROM receipts WHERE kind GLOB ? ORDER BY kind').all(`${prefix}*`).flatMap<BroadcastSummary>(row => {
    const journalKey = String(row.kind).slice(prefix.length);
    try {
      const broadcast = state.getTownHallBroadcast(journalKey);
      if (!broadcast) return [];
      const { broadcastId, source, deadlineAt, withdrawn, expired, room, recipients, sourceThreadDeleted = false } =
        readTownHallProgress(deps, state, states, broadcast, now);
      const stopped = withdrawn || expired;
      if (!recipients.some(row => keepsBroadcastListed(row, stopped, sourceThreadDeleted))) return [];
      const counts = Object.fromEntries(Object.values(TOWN_HALL_PROGRESS).map(status => [status, 0]));
      for (const recipient of recipients) counts[recipient.state] += 1;
      const needsRecovery = room.parts.some(part => part.recover) || recipients.some(recipient => recipient.recover);
      const withdrawCommand = sourceThreadDeleted && !stopped
        ? deletedSourceWithdrawalCommand(state, source, broadcastId, storeFlags) : undefined;
      return [{ broadcastId, source, deadlineAt, counts, needsRecovery,
        ...(sourceThreadDeleted ? { sourceThreadDeleted: true } : {}), ...(withdrawCommand ? { withdrawCommand } : {}) }];
    } catch (error) {
      const failure: unknown = caughtError(error);
      if (!(failure instanceof deps.StateCorruptError || failure instanceof deps.BindingError ||
          (failure instanceof Error && 'code' in failure && failure.code === 'ERR_OUT_OF_RANGE'))) throw failure;
      return [{ journalKey, state: 'unreadable', error: failure.message }];
    }
  });
}
