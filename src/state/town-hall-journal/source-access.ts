import { sameAgentSession } from '../../agent-message';
import type { TownHallAddress } from '../../peer/town-hall-plan';
import { THREAD_DEACTIVATION_DETAILS, type ThreadBinding, type ThreadEnrollment } from '../thread-enrollment/contracts';
import { deriveTownHallJournalKey } from './key';
import { readTownHallBroadcastInTransaction } from './repository';
import type { TownHallJournalDependencies, TownHallJournalStateStore } from './types';

const { printedCommand } = require('../../../src/cli/printed-command') as { printedCommand(command: string): string };

type Enrollment = Pick<ThreadEnrollment, 'parentChannelId' | 'guildId' | 'active' | 'detail'>;
type EnrollmentReader = { getThreadEnrollment(threadId: string): Enrollment | null };
export type TownHallSourceStore = TownHallJournalStateStore & EnrollmentReader & {
  getBinding(channelId: string): Pick<ThreadBinding, keyof TownHallAddress | 'active'> | null;
};

export const TOWN_HALL_SOURCE_ACTION = { SEND: 'send', READ: 'read', WITHDRAW: 'withdraw' } as const;
type SourceAction = typeof TOWN_HALL_SOURCE_ACTION[keyof typeof TOWN_HALL_SOURCE_ACTION];

export const TOWN_HALL_WITHDRAW_SOURCE_REQUIRED = 'town-hall withdrawal requires the current broadcast source';
export const TOWN_HALL_SOURCE_DELETED_MESSAGE =
  `The town hall source thread was deleted. Use ${printedCommand('town-hall-status')} or ${printedCommand('town-hall-withdraw')} with the broadcast ID.`;

function isDeletedEnrollment(enrollment: Enrollment | null, source: TownHallAddress): boolean {
  return enrollment?.guildId === source.guildId && !enrollment.active && enrollment.detail === THREAD_DEACTIVATION_DETAILS.DELETED;
}

export function isTownHallSourceDeleted(state: EnrollmentReader, source: TownHallAddress): boolean {
  return isDeletedEnrollment(state.getThreadEnrollment(source.channelId), source);
}

function sameSourceSession(left: TownHallAddress, right: TownHallAddress): boolean {
  return left.guildId === right.guildId && left.generation === right.generation && sameAgentSession(left, right);
}

export function readTownHallSourceInTransaction(
  deps: TownHallJournalDependencies,
  state: TownHallSourceStore,
  source: TownHallAddress,
  broadcastId: string,
  action: SourceAction,
  callerParentChannelId?: string
) {
  const refusal = action === TOWN_HALL_SOURCE_ACTION.WITHDRAW ? TOWN_HALL_WITHDRAW_SOURCE_REQUIRED
    : 'agent thread is not actively enrolled under the source binding';
  const enrollment = state.getThreadEnrollment(source.channelId);
  const deleted = isDeletedEnrollment(enrollment, source);
  // The broadcast key contains the source thread ID but omits its parent channel.
  const parentChannelId = callerParentChannelId ?? enrollment?.parentChannelId;
  if (!enrollment || !parentChannelId || enrollment.parentChannelId !== parentChannelId ||
      enrollment.guildId !== source.guildId || (!enrollment.active && !deleted)) throw new deps.BindingError(refusal);
  const binding = state.getBinding(parentChannelId);
  if (!binding?.active || !sameSourceSession(binding, source) || state.requireConfig().guildId !== source.guildId) {
    throw new deps.BindingError(refusal);
  }

  const key = deriveTownHallJournalKey(source, broadcastId);
  const broadcast = readTownHallBroadcastInTransaction(deps, state, key);
  if (broadcast && (broadcast.plan.source.channelId !== source.channelId || !sameSourceSession(broadcast.plan.source, source))) {
    throw new deps.BindingError(refusal);
  }
  if (deleted) {
    if (!broadcast) throw new deps.BindingError(refusal);
    if (action === TOWN_HALL_SOURCE_ACTION.SEND) throw new deps.BindingError(TOWN_HALL_SOURCE_DELETED_MESSAGE);
  }
  return broadcast;
}
