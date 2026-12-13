import {
  TOWN_HALL_CHILD_REFUSALS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  type TownHallBroadcastSnapshot,
  type TownHallJournalDatabase
} from './types';

export function isTownHallDeadlineExpired(deadlineAt: number | null, now: number): boolean {
  return deadlineAt !== null && now >= deadlineAt;
}

export function townHallDeliveryRefusal(
  state: { db: TownHallJournalDatabase },
  broadcast: TownHallBroadcastSnapshot,
  now: number
) {
  if (state.db.prepare('SELECT 1 FROM receipts WHERE kind=? LIMIT 1')
    .all(TOWN_HALL_JOURNAL_RECEIPTS.WITHDRAWAL_PREFIX + broadcast.journalKey).length > 0) {
    return TOWN_HALL_CHILD_REFUSALS.WITHDRAWN;
  }
  return isTownHallDeadlineExpired(broadcast.plan.deadlineAt, now) ? TOWN_HALL_CHILD_REFUSALS.EXPIRED : null;
}
