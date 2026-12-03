import { sameAddress, type AgentAddress } from '../../agent-message';
import { currentPeerDestination } from '../../peer/resolution';
import { TOWN_HALL_SCOPES } from '../../peer/town-hall-plan';
import type { TownHallChildPacket } from '../../town-hall-child';
import { readTownHallPublicationSetInTransaction } from '../town-hall-publication/repository';
import type { TownHallPublicationSet } from '../town-hall-publication/types';
import { machineTagMatches } from './machine-tag';
import { readTownHallBroadcastInTransaction } from './repository';
import {
  TOWN_HALL_CHILD_REFUSALS,
  type TownHallBroadcastSnapshot,
  type TownHallChildRefusal,
  type TownHallJournalDependencies,
  type TownHallJournalStateStore
} from './types';

function canonical(address: AgentAddress): AgentAddress {
  return { ...address, nativeId: address.nativeId.toLowerCase() };
}

function childMatchesPlan(child: TownHallChildPacket, broadcast: TownHallBroadcastSnapshot): boolean {
  const plan = broadcast.plan;
  const recipient = plan.recipients.find(entry => entry.packetId === child.id);
  return recipient !== undefined &&
    plan.fingerprint === child.planFingerprint &&
    plan.scope === child.scope &&
    plan.broadcastId === child.broadcastId &&
    plan.text === child.text &&
    plan.townHall.guildId === child.room.guildId &&
    plan.townHall.channelId === child.room.channelId &&
    sameAddress(plan.source, canonical(child.source)) &&
    sameAddress(recipient.target, canonical(child.target));
}

// Runs inside message intake's transaction, so it reads the journal without opening another.
export function authorizeTownHallChild(
  deps: TownHallJournalDependencies,
  state: TownHallJournalStateStore,
  child: TownHallChildPacket
): TownHallChildRefusal | null {
  if (child.scope !== TOWN_HALL_SCOPES.MACHINE) return TOWN_HALL_CHILD_REFUSALS.SCOPE_UNSUPPORTED;
  if (!machineTagMatches(state)) return TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH;
  let broadcast: TownHallBroadcastSnapshot | null;
  try {
    broadcast = readTownHallBroadcastInTransaction(deps, state, child.journalKey);
  } catch (error) {
    if (error instanceof deps.StateCorruptError) return TOWN_HALL_CHILD_REFUSALS.JOURNAL_UNREADABLE;
    throw error;
  }
  if (broadcast === null) return TOWN_HALL_CHILD_REFUSALS.JOURNAL_MISSING;
  if (!childMatchesPlan(child, broadcast)) return TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH;
  if (!currentPeerDestination(state, broadcast.plan.source)) return TOWN_HALL_CHILD_REFUSALS.SOURCE_UNBOUND;
  let publication: TownHallPublicationSet;
  try {
    publication = readTownHallPublicationSetInTransaction(deps, state, child.journalKey, broadcast.plan);
  } catch (error) {
    if (error instanceof deps.StateCorruptError) return TOWN_HALL_CHILD_REFUSALS.JOURNAL_UNREADABLE;
    throw error;
  }
  if (!publication.complete) return TOWN_HALL_CHILD_REFUSALS.PUBLICATION_INCOMPLETE;
  if (publication.anchorMessageId !== child.roomMessageId) return TOWN_HALL_CHILD_REFUSALS.ANCHOR_MISMATCH;
  return null;
}
