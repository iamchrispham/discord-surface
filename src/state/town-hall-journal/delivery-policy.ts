import {
  TOWN_HALL_CHILD_REFUSALS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  type TownHallBroadcastSnapshot,
  type TownHallJournalDatabase
} from './types';

export function isTownHallDeadlineExpired(deadlineAt: number | null, now: number): boolean {
  return deadlineAt !== null && now >= deadlineAt;
}

export function hasTownHallWithdrawal(state: { db: TownHallJournalDatabase }, journalKey: string): boolean {
  return state.db.prepare('SELECT 1 FROM receipts WHERE kind=? LIMIT 1')
    .all(TOWN_HALL_JOURNAL_RECEIPTS.WITHDRAWAL_PREFIX + journalKey).length > 0;
}

export function townHallDeliveryRefusal(
  state: { db: TownHallJournalDatabase },
  broadcast: TownHallBroadcastSnapshot,
  now: number
) {
  if (hasTownHallWithdrawal(state, broadcast.journalKey)) {
    return TOWN_HALL_CHILD_REFUSALS.WITHDRAWN;
  }
  return isTownHallDeadlineExpired(broadcast.plan.deadlineAt, now) ? TOWN_HALL_CHILD_REFUSALS.EXPIRED : null;
}
