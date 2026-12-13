import { sameAddress, type AgentAddress } from '../../agent-message';
import { PEER_DESTINATION_STATES, peerDestinationState } from '../../peer/resolution';
import { TOWN_HALL_SCOPES, townHallRecipientsDigest } from '../../peer/town-hall-plan';
import type { TownHallChildPacket } from '../../town-hall-child';
import { readTownHallPublicationSetInTransaction } from '../town-hall-publication/repository';
import type { TownHallPublicationSet } from '../town-hall-publication/types';
import { townHallDeliveryRefusal } from './delivery-policy';
import { machineTagRefusal } from './machine-tag';
import { readTownHallBroadcastInTransaction } from './repository';
import {
  TOWN_HALL_CHILD_REFUSALS,
  type TownHallBroadcastSnapshot,
  type TownHallChildAuthorization,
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
    townHallRecipientsDigest(plan.recipients.map(entry => entry.target)) === child.recipientsDigest &&
    plan.townHall.guildId === child.room.guildId &&
    plan.townHall.channelId === child.room.channelId &&
    sameAddress(plan.source, canonical(child.source)) &&
    sameAddress(recipient.target, canonical(child.target));
}

// Runs inside message intake's transaction, so it reads the journal without opening another.
export function authorizeTownHallChild(
  deps: TownHallJournalDependencies,
  state: TownHallJournalStateStore,
  child: TownHallChildPacket,
  machineId?: string | null
): TownHallChildAuthorization {
  if (child.scope !== TOWN_HALL_SCOPES.MACHINE) return { refusal: TOWN_HALL_CHILD_REFUSALS.SCOPE_UNSUPPORTED };
  const machineRefusal = machineTagRefusal(state, machineId);
  if (machineRefusal === TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH) return { refusal: machineRefusal };
  let broadcast: TownHallBroadcastSnapshot | null;
  try {
    broadcast = readTownHallBroadcastInTransaction(deps, state, child.journalKey);
  } catch (error) {
    if (error instanceof deps.StateCorruptError) return { refusal: TOWN_HALL_CHILD_REFUSALS.JOURNAL_UNREADABLE };
    throw error;
  }
  if (broadcast === null) return { refusal: TOWN_HALL_CHILD_REFUSALS.JOURNAL_MISSING };
  if (!childMatchesPlan(child, broadcast)) return { refusal: TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH };
  const terminal = townHallDeliveryRefusal(state, broadcast, Date.now());
  if (terminal) return { refusal: terminal };
  const { deadlineAt } = broadcast.plan;
  const source = peerDestinationState(state, broadcast.plan.source);
  if (source === PEER_DESTINATION_STATES.UNBOUND) return { refusal: TOWN_HALL_CHILD_REFUSALS.SOURCE_UNBOUND };
  let publication: TownHallPublicationSet;
  try {
    publication = readTownHallPublicationSetInTransaction(deps, state, child.journalKey, broadcast.plan);
  } catch (error) {
    if (error instanceof deps.StateCorruptError) return { refusal: TOWN_HALL_CHILD_REFUSALS.JOURNAL_UNREADABLE };
    throw error;
  }
  if (publication.complete && publication.anchorMessageId !== child.roomMessageId) return { refusal: TOWN_HALL_CHILD_REFUSALS.ANCHOR_MISMATCH };
  if (machineRefusal) return { refusal: machineRefusal, deadlineAt };
  if (source === PEER_DESTINATION_STATES.NOT_READY) return { refusal: TOWN_HALL_CHILD_REFUSALS.SOURCE_NOT_READY, deadlineAt };
  return publication.complete ? { refusal: null, text: broadcast.plan.text } :
    { refusal: TOWN_HALL_CHILD_REFUSALS.PUBLICATION_INCOMPLETE, deadlineAt };
}
