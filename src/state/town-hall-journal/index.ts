import type { TownHallBroadcastInput } from '../../peer/town-hall-plan';
import type { TownHallChildPacket } from '../../town-hall-child';
import { authorizeTownHallChild as authorizeChild } from './authorization';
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
  TownHallJournalHandlers,
  TownHallJournalStateStore
} from './types';

export function createTownHallJournalHandlers(deps: TownHallJournalDependencies): TownHallJournalHandlers {
  return {
    createTownHallBroadcast: (state: TownHallJournalStateStore, input: TownHallBroadcastInput) =>
      createBroadcast(deps, state, input),
    getTownHallBroadcast: (state: TownHallJournalStateStore, journalKey: string) =>
      getBroadcast(deps, state, journalKey),
    listTownHallBroadcasts: (state: TownHallJournalStateStore) =>
      listBroadcasts(deps, state),
    authorizeTownHallChild: (state: TownHallJournalStateStore, child: TownHallChildPacket, machineId?: string | null) =>
      authorizeChild(deps, state, child, machineId)
  };
}

export {
  TOWN_HALL_CHILD_INTAKE_REASON,
  TOWN_HALL_CHILD_REFUSALS,
  TOWN_HALL_JOURNAL_RECEIPTS,
  TOWN_HALL_JOURNAL_STATES,
  readOsMachineId,
  recordMachineTag
};

export * from './types';
