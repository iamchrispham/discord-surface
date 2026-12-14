import { validAddress } from '../../agent-message';
import { PEER_DESTINATION_STATES, peerDestinationState } from '../../peer/resolution';
import type { TownHallAddress } from '../../peer/town-hall-plan';
import { hasTownHallWithdrawal, townHallDeliveryRefusal } from './delivery-policy';
import { endTownHallHold, listTownHallHolds, TOWN_HALL_HOLD_END, TOWN_HALL_HOLD_RECEIPT } from './held-children';
import { deriveTownHallJournalKey } from './key';
import { readTownHallBroadcastInTransaction } from './repository';
import {
  TOWN_HALL_CHILD_REFUSALS, TOWN_HALL_JOURNAL_RECEIPTS,
  type TownHallDeliveryEnd, type TownHallJournalDependencies, type TownHallJournalStateStore
} from './types';

type Message = { id: string; state: string };
type DeliveryStore = TownHallJournalStateStore & {
  readMessages(ids: string[], unreadable: { messageId: string }[]): Message[];
  getAgentMessage(id: string): { townHallChild?: { journalKey: string } } | null;
  hasNativeAcknowledgment(message: Message): boolean;
  hasCourierForwardClaim(id: string): boolean;
};
type MessageStates = Record<'ACCEPTED' | 'REJECTED' | 'DISPATCHING' | 'UNCERTAIN' | 'SUBMITTED' |
  'REPLY_READY' | 'REPLYING' | 'REPLIED' | 'REPLY_FAILED' | 'REPLY_UNKNOWN' | 'AGENT_HANDLED_WITHOUT_POST', string>;
type SavedHold = ReturnType<typeof listTownHallHolds>[number];

export const WITHDRAWAL_STATES = {
  STOPPED: 'withdrawn',
  POSSIBLY_DELIVERED: 'possibly-delivered',
  IN_SESSION: 'in-session',
  ENDED: 'ended'
} as const;
type WithdrawalState = typeof WITHDRAWAL_STATES[keyof typeof WITHDRAWAL_STATES];

function checkTownHallDeliveryInTransaction(deps: TownHallJournalDependencies, state: TownHallJournalStateStore, key: string, now: number) {
  let broadcast;
  try {
    broadcast = readTownHallBroadcastInTransaction(deps, state, key);
  } catch (error) {
    if (error instanceof deps.StateCorruptError) return TOWN_HALL_CHILD_REFUSALS.JOURNAL_UNREADABLE;
    throw error;
  }
  return broadcast ? townHallDeliveryRefusal(state, broadcast, now) : TOWN_HALL_CHILD_REFUSALS.JOURNAL_MISSING;
}

export function checkTownHallDelivery(deps: TownHallJournalDependencies, state: TownHallJournalStateStore, key: string) {
  return state.transaction(() => checkTownHallDeliveryInTransaction(deps, state, key, Date.now()));
}

export function expireTownHallHolds(deps: TownHallJournalDependencies, state: TownHallJournalStateStore, holds: SavedHold[]) {
  const now = Date.now();
  const due = holds.flatMap(hold => {
    const { journalKey, deadlineAt, nextTryAt } = hold.record;
    return journalKey && deadlineAt != null && nextTryAt <= now ? [{ hold, journalKey }] : [];
  });
  if (due.length === 0) return new Set<string>();
  return state.transaction(() => {
    const ended = new Set<string>();
    const reasons = new Map<string, ReturnType<typeof checkTownHallDeliveryInTransaction>>();
    for (const { hold, journalKey: key } of due) {
      if (!reasons.has(key)) reasons.set(key, checkTownHallDeliveryInTransaction(deps, state, key, now));
      const reason = reasons.get(key);
      if (reason === TOWN_HALL_HOLD_END.EXPIRED || reason === TOWN_HALL_HOLD_END.WITHDRAWN) {
        endTownHallHold(state, hold, reason, reason);
        ended.add(hold.key);
      }
    }
    return ended;
  });
}

function endAccepted(
  state: DeliveryStore, states: MessageStates, messageId: string, key: string, reason: TownHallDeliveryEnd, now: number
): void {
  state.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=? AND state=?')
    .run(states.REJECTED, reason, new Date(now).toISOString(), messageId, states.ACCEPTED);
  state.receipt(messageId, TOWN_HALL_JOURNAL_RECEIPTS.DELIVERY_ENDED, { journalKey: key, reason });
}

export function stopTownHallDispatch(
  deps: TownHallJournalDependencies, state: DeliveryStore, states: MessageStates, messageId: string
) {
  const key = state.getAgentMessage(messageId)?.townHallChild?.journalKey;
  if (!key) return null;
  const broadcast = readTownHallBroadcastInTransaction(deps, state, key);
  if (!broadcast) return TOWN_HALL_CHILD_REFUSALS.JOURNAL_MISSING;
  const now = Date.now();
  const reason = townHallDeliveryRefusal(state, broadcast, now);
  if (reason) endAccepted(state, states, messageId, key, reason, now);
  return reason;
}

function withdrawalMessages(state: DeliveryStore, key: string) {
  const rows = state.db.prepare(`SELECT discord_id, json_extract(detail, '$.packet.id') AS packet_id
    FROM receipts WHERE kind='agent-message' AND json_extract(detail, '$.townHallChild.journalKey')=? ORDER BY id`)
    .all<{ packet_id: string; discord_id: string }>(key);
  const idsByPacket = new Map(rows.map(row => [row.packet_id, row.discord_id]));
  const unreadable: { messageId: string }[] = [];
  const messagesById = new Map(state.readMessages([...idsByPacket.values()], unreadable).map(message => [message.id, message]));
  const unreadableIds = new Set(unreadable.map(row => row.messageId));
  return { idsByPacket, messagesById, unreadableIds };
}

function withdrawalEndings(state: DeliveryStore, packetIds: string[]) {
  const recipients = JSON.stringify(packetIds);
  const rows = state.db.prepare(`SELECT json_extract(detail, '$.childId') AS packetId,
      json_extract(detail, '$.messageId') AS messageId, json_extract(detail, '$.ending') AS ending, id
    FROM receipts WHERE kind=? AND json_valid(detail)
      AND json_extract(detail, '$.ending')<>?
      AND json_extract(detail, '$.childId') IN (SELECT value FROM json_each(?))
    UNION ALL
    SELECT json_extract(detail, '$.endedTownHallChildId'), json_extract(detail, '$.discordId'), ?, id
    FROM receipts WHERE kind='intake-rejected' AND json_valid(detail)
      AND json_extract(detail, '$.townHallRefusal')=?
      AND json_extract(detail, '$.endedTownHallChildId') IN (SELECT value FROM json_each(?))
    ORDER BY id`).all<{ packetId: string; messageId: string | null; ending: string }>(
    TOWN_HALL_HOLD_RECEIPT, TOWN_HALL_HOLD_END.DELIVERED, recipients,
    TOWN_HALL_CHILD_REFUSALS.EXPIRED, TOWN_HALL_CHILD_REFUSALS.EXPIRED, recipients
  );
  return new Map(rows.map(row => [row.packetId, row]));
}

export function withdrawTownHallBroadcast(
  deps: TownHallJournalDependencies, state: DeliveryStore, states: MessageStates, source: TownHallAddress, id: string
) {
  if (!validAddress(source) || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new deps.BindingError('invalid town-hall withdrawal identity');
  }
  const key = deriveTownHallJournalKey(source, id);
  return state.transaction(() => {
    const broadcast = readTownHallBroadcastInTransaction(deps, state, key);
    if (!broadcast || peerDestinationState(state, broadcast.plan.source, null, null, true) === PEER_DESTINATION_STATES.UNBOUND) {
      throw new deps.BindingError('town-hall withdrawal requires the current broadcast source');
    }
    const recorded = !hasTownHallWithdrawal(state, key);
    const now = Date.now();
    if (recorded) state.receipt(null, TOWN_HALL_JOURNAL_RECEIPTS.WITHDRAWAL_PREFIX + key,
      { version: 1, journalKey: key, withdrawnAt: now });
    const holds = new Map(listTownHallHolds(state).map(hold => [hold.record.childId, hold]));
    const { idsByPacket, messagesById, unreadableIds } = withdrawalMessages(state, key);
    const endings = withdrawalEndings(state, broadcast.recipients.map(({ packetId }) => packetId));
    const inSession = [states.SUBMITTED, states.REPLY_READY, states.REPLYING, states.REPLIED,
      states.REPLY_FAILED, states.REPLY_UNKNOWN, states.AGENT_HANDLED_WITHOUT_POST];
    const recipients = broadcast.recipients.map(({ packetId, target }) => {
      const hold = holds.get(packetId);
      if (recorded && hold) endTownHallHold(state, hold, TOWN_HALL_HOLD_END.WITHDRAWN, TOWN_HALL_HOLD_END.WITHDRAWN);
      const messageId = idsByPacket.get(packetId);
      const message = messageId === undefined ? undefined : messagesById.get(messageId);
      const ending = endings.get(packetId);
      let status: WithdrawalState = WITHDRAWAL_STATES.STOPPED;
      if (messageId !== undefined && unreadableIds.has(messageId)) {
        status = WITHDRAWAL_STATES.POSSIBLY_DELIVERED;
      } else if (message) {
        if (inSession.includes(message.state) || state.hasNativeAcknowledgment(message)) status = WITHDRAWAL_STATES.IN_SESSION;
        else if ([states.DISPATCHING, states.UNCERTAIN].includes(message.state) || state.hasCourierForwardClaim(message.id)) {
          status = WITHDRAWAL_STATES.POSSIBLY_DELIVERED;
        } else if (message.state === states.ACCEPTED) {
          if (recorded) endAccepted(state, states, message.id, key, TOWN_HALL_CHILD_REFUSALS.WITHDRAWN, now);
        } else if (!state.db.prepare('SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND json_extract(detail, \'$.reason\')=?')
          .all(message.id, TOWN_HALL_JOURNAL_RECEIPTS.DELIVERY_ENDED, TOWN_HALL_CHILD_REFUSALS.WITHDRAWN).length) {
          status = WITHDRAWAL_STATES.ENDED;
        }
      } else if (!hold && ending && ending.ending !== TOWN_HALL_HOLD_END.WITHDRAWN) {
        status = WITHDRAWAL_STATES.ENDED;
      }
      return { packetId, target, messageId: messageId ?? hold?.record.messageId ?? ending?.messageId ?? null, status };
    });
    return { recorded, recipients };
  });
}
