import type { TownHallBroadcastInput } from '../../peer/town-hall-plan';
import type { TownHallChildPacket } from '../../town-hall-child';
import { authorizeTownHallChild as authorizeChild } from './authorization';
import { checkTownHallDelivery, expireTownHallHolds, stopTownHallDispatch, withdrawTownHallBroadcast } from './delivery';
import { readOsMachineId, recordMachineTag } from './machine-tag';
import {
  createTownHallBroadcast as createBroadcast,
  getTownHallBroadcast as getBroadcast,
  listTownHallBroadcasts as listBroadcasts
} from './repository';
import {
  TOWN_HALL_CHILD_INTAKE_REASON,
  TOWN_HALL_CHILD_REFUSALS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  TOWN_HALL_JOURNAL_STATES
} from './types';
import type {
  TownHallJournalDependencies,
  TownHallJournalStateStore
} from './types';

export function createTownHallJournalHandlers(deps: TownHallJournalDependencies) {
  return {
    createTownHallBroadcast: (state: TownHallJournalStateStore, input: TownHallBroadcastInput) =>
      createBroadcast(deps, state, input),
    getTownHallBroadcast: (state: TownHallJournalStateStore, journalKey: string) =>
      getBroadcast(deps, state, journalKey),
    listTownHallBroadcasts: (state: TownHallJournalStateStore) =>
      listBroadcasts(deps, state),
    checkTownHallDelivery: (...args: Tail<Parameters<typeof checkTownHallDelivery>>) => checkTownHallDelivery(deps, ...args),
    expireTownHallHolds: (...args: Tail<Parameters<typeof expireTownHallHolds>>) => expireTownHallHolds(deps, ...args),
    stopTownHallDispatch: (...args: Tail<Parameters<typeof stopTownHallDispatch>>) => stopTownHallDispatch(deps, ...args),
    withdrawTownHallBroadcast: (...args: Tail<Parameters<typeof withdrawTownHallBroadcast>>) => withdrawTownHallBroadcast(deps, ...args),
    authorizeTownHallChild: (state: TownHallJournalStateStore, child: TownHallChildPacket, machineId?: string | null) =>
      authorizeChild(deps, state, child, machineId)
  };
}

type Tail<Args extends unknown[]> = Args extends [TownHallJournalDependencies, ...infer Rest] ? Rest : never;

export {
  TOWN_HALL_CHILD_INTAKE_REASON,
  TOWN_HALL_CHILD_REFUSALS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  TOWN_HALL_JOURNAL_STATES,
  readOsMachineId,
  recordMachineTag
};

export * from './types';
