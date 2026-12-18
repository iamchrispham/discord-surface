const discord = () => require('discord.js') as typeof import('discord.js');
const { withRequestSignal } = require('../../src/discord/rate-limit-wait') as {
  withRequestSignal<T>(signal: AbortSignal | null | undefined, call: () => T): T;
};
import { CODEX_VALIDATION_KINDS } from '../native-transcript';
import {
  classifyRecoveryFailure,
  classifyDiscordRecoveryResponse,
  caughtField,
  failedThreadLookupState,
  isDeletedChannelError,
  isInterruptedRetryBoundary,
  isRetryableFetchBoundary,
  isRetryableThreadBoundary,
  recoveryFetch,
  recoveryKind,
  refusesUnqualifiedBaseline,
  retryPendingBoundaryDetail
} from './recovery-fetch';
import {
  ADOPTION_REFUSAL_DETAILS,
  AdoptionRefusalError,
  historyPermission,
  readAdoptionCutoff
} from './history-access';
import type { RecoveryPolicy } from './recovery-policy';
import { DISCOVERED_THREAD_HISTORY_PENDING, isDiscoveredThreadHistoryPending, THREAD_REFUSAL_REASONS,
  type ThreadRefusalReason } from '../state/thread-enrollment/contracts';
import {
  THREAD_STATES,
  type ThreadBinding, type ThreadEnrollment, type ThreadEnrollmentInput, type ThreadRoute, type ThreadState
} from '../state/thread-enrollment';

export { ADOPTION_REFUSAL_DETAILS, AdoptionRefusalError, historyPermission, readAdoptionCutoff };

export interface ThreadChannel {
  id: string;
  guildId?: string;
  parentId?: string | null;
  type?: number;
  locked?: boolean;
  ownerId?: string | null;
  isThread?: () => boolean;
  permissionsFor?: (user: unknown) => { has: (permission: bigint) => boolean } | null;
  messages?: { fetch: (options: unknown, cacheOptions?: unknown) => Promise<unknown> };
}

export class ThreadQualificationError extends Error {
  constructor(message: string, readonly refusalReason: ThreadRefusalReason | null = null) { super(message); }
}

function isThreadQualificationError(error: unknown): error is ThreadQualificationError {
  try { return error instanceof ThreadQualificationError; } catch { return false; }
}

export function threadRefusalReason(error: unknown,
  response?: ReturnType<typeof classifyDiscordRecoveryResponse>): ThreadRefusalReason | null {
  if (isThreadQualificationError(error)) {
    const reason = caughtField(error, 'refusalReason');
    return Object.values(THREAD_REFUSAL_REASONS).find(value => value === reason) ?? null;
  }
  return (response ?? classifyDiscordRecoveryResponse(error)).refusedReason;
}

export function isConfirmedThreadMismatch(error: unknown): boolean {
  return isThreadQualificationError(error) && error.refusalReason === null;
}

export function assertPublicThreadMetadata(channel: ThreadChannel | null, binding: ThreadBinding, threadId: string): asserts channel is ThreadChannel {
  const { ChannelType } = discord();
  if (!channel || channel.id !== threadId || channel.type !== ChannelType.PublicThread ||
      channel.guildId !== binding.guildId || channel.parentId !== binding.channelId) {
    throw new ThreadQualificationError('Thread must be a public thread under the bound parent in the configured guild');
  }
  if (channel.locked === true) throw new ThreadQualificationError('Thread is locked', THREAD_REFUSAL_REASONS.LOCKED);
}

export function assertPublicThread(channel: ThreadChannel | null, binding: ThreadBinding, threadId: string, user: unknown): asserts channel is ThreadChannel {
  assertPublicThreadMetadata(channel, binding, threadId);
  const permission = historyPermission(channel, user, true);
  if (!permission.known || !permission.allowed) {
    throw new ThreadQualificationError('Thread requires view, history and thread-send permissions', THREAD_REFUSAL_REASONS.QUALIFICATION);
  }
}

interface ThreadStateOwner {
  getBinding(id: string): ThreadBinding | null;
  getMessageRoute(id: string): ThreadRoute | null;
  getThreadEnrollment(id: string): ThreadEnrollment | null;
  enrollThread(input: ThreadEnrollmentInput, binding: ThreadBinding): ThreadEnrollment | null;
  setThreadBaseline(id: string, latestId: string | null, binding: ThreadBinding, expectedEnrollment?: ThreadEnrollment | null): ThreadEnrollment | null;
  markThreadBoundary(id: string, state: ThreadState, detail: string, from: string | null, to: string | null, binding: ThreadBinding, coverageId?: string | null, lastSeenBaselineId?: string | null, expectedEnrollment?: ThreadEnrollment | null, refusalReason?: ThreadRefusalReason | null, refusalAttemptId?: string, inTransaction?: boolean, confirmedMismatch?: boolean): ThreadEnrollment | null;
  reconcileRefusedThread?(id: string, binding: ThreadBinding, attemptId: string): ThreadEnrollment | null;
  holdsRefusedThread?(enrollment: ThreadEnrollment, binding: ThreadBinding): boolean;
  hasStagedRefusedMessages?(id: string, generation: number): boolean;
  finishRefusedMessages?(id: string, binding: ThreadBinding, agentToken: string | null, through: string | null,
    finish: (through: string | null) => boolean, logger?: (line: string) => void): boolean;
  checkpointThread(id: string, coverage: string, binding: ThreadBinding, expectedEnrollment?: ThreadEnrollment | null): ThreadEnrollment | null;
  hasIntakeEvidence(id: string): boolean;
  retireDeletedThread(id: string): ThreadEnrollment | null;
}

const DISCORD_EPOCH_MS = 1420070400000n;

export function discordIdAt(milliseconds: number): string {
  return ((BigInt(Math.trunc(milliseconds)) - DISCORD_EPOCH_MS) << 22n).toString();
}

interface AutoEnrollmentTransition {
  intakeCutoff: string | null;
  previousMarkerId?: string | null;
}

export function autoEnrollmentBindingCutoff(transition: AutoEnrollmentTransition | null): string {
  const cutoff = transition?.intakeCutoff;
  return isAfterAutoEnrollmentCutoff(cutoff, '0') ? cutoff : '0';
}

export function isAfterAutoEnrollmentCutoff(id: unknown, cutoff: string): id is string {
  return typeof id === 'string' && /^\d+$/.test(id) && compareIds(id, cutoff) > 0;
}

export function autoEnrollmentCutoff(threadId: string, markerId: string, triggerId: string | null, transition: AutoEnrollmentTransition | null): string | null {
  const bindingCutoff = autoEnrollmentBindingCutoff(transition);
  // A successor's marker includes its own fence. Earlier discovery still applies, bounded by that fence.
  const previousMarker = transition?.previousMarkerId;
  const discoveryMarker = bindingCutoff !== '0' && isAfterAutoEnrollmentCutoff(previousMarker, '0') &&
    compareIds(previousMarker, markerId) < 0 ? previousMarker : markerId;
  if (compareIds(threadId, discoveryMarker) > 0) {
    return isAfterAutoEnrollmentCutoff(threadId, bindingCutoff) ? threadId : bindingCutoff;
  }
  return isAfterAutoEnrollmentCutoff(triggerId, bindingCutoff)
    ? (BigInt(triggerId) - 1n).toString()
    : null;
}

// A thread that was ever enrolled, retired included, only comes back through the explicit command.
export function isAutoEnrollableThread(state: Pick<ThreadStateOwner, 'getBinding' | 'getThreadEnrollment'>,
  thread: ThreadChannel | null | undefined, operatorId: string): thread is ThreadChannel & { parentId: string } {
  const { ChannelType } = discord();
  return Boolean(thread && typeof thread.id === 'string' && thread.type === ChannelType.PublicThread &&
    typeof operatorId === 'string' && thread.ownerId === operatorId && typeof thread.parentId === 'string' &&
    state.getBinding(thread.parentId)?.active && !state.getThreadEnrollment(thread.id));
}

interface HistoryMessage { id: string; [key: string]: unknown }
interface ThreadGateway {
  state: ThreadStateOwner;
  threadDeadlineRetry?: {
    foreground(enrollment: ThreadEnrollment, signal: AbortSignal): void;
    ownsDelivery(id: string, enrollment: ThreadEnrollment): boolean;
  };
  logger?: (line: string) => void;
  retireDeletedThread?: (id: string) => ThreadEnrollment | null;
  client: { user: unknown; channels: { fetch(id: string): Promise<ThreadChannel | null> } };
  recoveryTimeoutMs: number;
  historyMaxPages: number;
  historyMaxMessages: number;
  historyPageLimit: number;
  fetchHistoryInjected: boolean;
  discordToken?: string | null;
  isCurrentLifecycle(epoch: number): boolean;
  isCurrentBinding(binding: ThreadBinding): boolean;
  recoverTransport?: (reason: string, epoch: number, channelIds: Set<string>, recoveryDeadline?: number | null) => Promise<{ error?: unknown }>;
  handOffFailedRecovery(reason: string, epoch: number, channelIds: Set<string>, recoveryPolicy?: RecoveryPolicy, ...failure: unknown[]): void;
  fetchHistory(channel: ThreadChannel, options: { limit: number; after?: string; signal: AbortSignal }): Promise<unknown>;
  historyMessages(value: unknown): HistoryMessage[];
  readForwardedPage(page: unknown, signal: AbortSignal): Promise<unknown> | null;
  normalizeFetchedMessage(message: HistoryMessage, channel: ThreadChannel): unknown;
  consumer: {
    intakeMessage(message: unknown, ready: boolean, coverage: string | null, binding: ThreadBinding,
      emitReceipt?: boolean, signal?: AbortSignal | null, deadline?: number | null, bypassBarrier?: boolean): Promise<{ stale?: boolean }>;
  };
}

type WaitOperation = <T>(operation: (waitSignal?: AbortSignal) => Promise<T>, signal: AbortSignal, deadline: number) => Promise<T>;
interface ThreadDeadlineAttempt {
  channel: ThreadChannel | null;
  deadlineReached: boolean;
  delivery: boolean;
  deliveryFailed: boolean;
}
const compareIds = (a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;

// Discord.js's channel manager drops a request signal, so a cache miss reads REST directly to stay abortable.
async function lookupChannel(client: ThreadGateway['client'], id: string, signal?: AbortSignal): Promise<ThreadChannel | null> {
  const { Client, Routes } = discord();
  if (!(client instanceof Client)) return client.channels.fetch(id);
  const cached = client.channels.cache.get(id);
  if (cached && !cached.partial) return cached as unknown as ThreadChannel;
  const data = await client.rest.get(Routes.channel(id), { signal });
  return (client.channels as unknown as { _add(data: unknown): ThreadChannel | null })._add(data);
}

interface RefusalAttempt {
  id: string;
  fetchChannel(id: string): Promise<ThreadChannel | null>;
  refreshPermissions(): void;
  fetchHistory(channel: ThreadChannel, options: { limit: number; after?: string; signal: AbortSignal }): Promise<unknown>;
  prepareHistoryMessage(message: unknown): unknown;
  ownsRefusal(): boolean;
  reconciled: boolean;
  recordError(error: unknown, response: ReturnType<typeof classifyDiscordRecoveryResponse>): void;
}

interface ThreadEnrollmentSnapshot {
  binding: ThreadBinding;
  parent?: ThreadChannel;
  thread?: ThreadChannel;
  discoveryHistory?: boolean;
  operatorId?: string;
  refreshAutomaticCutoff?: () => string | null;
}

export async function enrollPublicThread(state: ThreadStateOwner, client: ThreadGateway['client'], parentId: string, threadId: string, signal?: AbortSignal,
  automaticCutoff: string | null = null, snapshot?: ThreadEnrollmentSnapshot) {
  if (signal?.aborted) throw new Error('Thread enrollment stopped');
  const binding = snapshot?.binding ?? state.getBinding(parentId);
  if (!binding?.active) throw new Error('Thread parent requires an active binding');
  const existing = state.getThreadEnrollment(threadId);
  // Already-active reuse performs no new history read and no rebaseline. It still
  // converges on the single authoritative enrollment transaction below so the state
  // owner revalidates parent/guild identity and the captured binding generation
  // atomically instead of the public helper short-circuiting those checks.
  let adoptionCutoff: string | null = null;
  if (!existing?.active) {
    const { ChannelType } = discord();
    const parent = snapshot?.parent ?? await lookupChannel(client, parentId, signal);
    if (parent?.type !== ChannelType.GuildText || parent.guildId !== binding.guildId) {
      throw new Error('Thread parent must be the bound public text channel');
    }
    const thread = snapshot?.thread ?? await lookupChannel(client, threadId, signal);
    if (!thread && snapshot?.operatorId) throw new Error('Automatic thread enrollment could not resolve the thread');
    assertPublicThread(thread, binding, threadId, client.user);
    if (snapshot?.operatorId && thread.ownerId !== snapshot.operatorId) {
      throw new ThreadQualificationError('Thread is no longer owned by the operator');
    }
    if (signal?.aborted) throw new Error('Thread enrollment stopped');
    // The child must acquire its OWN permission-qualified history boundary before the
    // enrollment transaction can insert an active binding.
    adoptionCutoff = snapshot?.refreshAutomaticCutoff
      ? snapshot.refreshAutomaticCutoff()
      : automaticCutoff ?? await readAdoptionCutoff(thread, threadId, client.user, signal);
  }
  const enrollment = state.enrollThread(
    {
      threadId, parentChannelId: parentId, guildId: binding.guildId, adoptionCutoff,
      ...(snapshot?.discoveryHistory ? { discoveryHistory: true } : {})
    },
    binding
  );
  if (!enrollment) throw new Error('Thread parent binding changed during enrollment');
  return enrollment;
}

export async function recoverThread(gateway: ThreadGateway, enrollment: ThreadEnrollment, signal: AbortSignal,
  epoch: number, wait: WaitOperation, checkpointOnly = false, deadline = Date.now() + gateway.recoveryTimeoutMs,
  closingRetry = false, refusalAttempt?: RefusalAttempt, deadlineAttempt?: ThreadDeadlineAttempt): Promise<boolean> {
  const currentEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
  if (!currentEnrollment?.active) return false;
  enrollment = currentEnrollment;
  if (!deadlineAttempt && !refusalAttempt && !signal.aborted && gateway.isCurrentLifecycle(epoch)) {
    if (gateway.threadDeadlineRetry?.ownsDelivery(enrollment.threadId, enrollment)) return false;
    gateway.threadDeadlineRetry?.foreground(enrollment, signal);
  }
  const parent = gateway.state.getMessageRoute(enrollment.parentChannelId);
  if (!parent?.ready) return false;
  const binding = parent.binding;
  if (!refusalAttempt && gateway.state.holdsRefusedThread?.(enrollment, binding)) return false;
  const retryableHold = isRetryableThreadBoundary(enrollment);
  const keepsRetryMarker = (boundary: ThreadEnrollment) => deadlineAttempt?.delivery && isInterruptedRetryBoundary(boundary);
  const discoveryHistory = isDiscoveredThreadHistoryPending(enrollment);
  const recoveryInProgress = discoveryHistory ? DISCOVERED_THREAD_HISTORY_PENDING : 'Thread history recovery in progress';
  const beforeRefusalReturn = () => Boolean(refusalAttempt && !refusalAttempt.reconciled);
  if (!checkpointOnly && [THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].some(state => state === enrollment.state) &&
      !retryableHold && !beforeRefusalReturn()) return false;
  let ownedEnrollment = enrollment;
  const current = () => !signal.aborted && gateway.isCurrentLifecycle(epoch) && gateway.isCurrentBinding(binding) &&
    (!refusalAttempt || refusalAttempt.ownsRefusal());
  const stale = () => Object.assign(new Error('Thread enrollment changed during recovery'), { recoveryKind: 'stale' });
  const threadIds = new Set([enrollment.threadId]);
  // A retry pass that fails or rejects leaves the thread held, so it goes to the hand-off.
  const handOffFailure = (retry: Promise<{ error?: unknown }>) => {
    const handOff = (...failure: unknown[]) => gateway.handOffFailedRecovery('thread recovery', epoch, threadIds, undefined, ...failure);
    void retry.then(recovery => { if (recovery?.error) handOff(); }, handOff);
  };
  const boundary = (
    state: ThreadState,
    detail: string,
    after: string | null,
    coverageId: string | null | undefined = undefined,
    lastSeenBaselineId: string | null | undefined = undefined,
    refusalReason: ThreadRefusalReason | null = null,
    inTransaction = false,
    confirmedMismatch = false
  ) => {
    if (!current()) return null;
    if (state === THREAD_STATES.READY) refusalAttempt?.refreshPermissions();
    const next = gateway.state.markThreadBoundary(
      enrollment.threadId,
      state,
      detail,
      ownedEnrollment.recoveredThroughId,
      after,
      binding,
      coverageId,
      lastSeenBaselineId,
      ownedEnrollment,
      refusalReason,
      beforeRefusalReturn() ? refusalAttempt?.id : undefined,
      inTransaction,
      confirmedMismatch
    );
    if (next) ownedEnrollment = next;
    return next;
  };
  if (!current()) return false;
  let after = enrollment.recoveredThroughId;
  const startingAfter = after;
  const startingLastSeenId = enrollment.lastSeenId;
  let recoveryAttempted = false;
  let channelResolved = false;
  let fetchingHistory = false;
  const deferredHistory: HistoryMessage[] = [];
  const reconcileRefusal = () => {
    if (!refusalAttempt || refusalAttempt.reconciled) return true;
    const pending = gateway.state.reconcileRefusedThread?.(enrollment.threadId, binding, refusalAttempt.id);
    if (!pending) return false;
    refusalAttempt.reconciled = true;
    ownedEnrollment = pending;
    return true;
  };
  try {
    // Once the wait gives up, nobody reads this lookup, so its request stops too.
    const lookup = new AbortController();
    const channel = await wait(() => {
      if (!current()) throw stale();
      if (!checkpointOnly && !refusalAttempt) {
        const detail = retryableHold || keepsRetryMarker(enrollment)
          ? retryPendingBoundaryDetail('thread history recovery', enrollment)
          : recoveryInProgress;
        const pending = boundary(THREAD_STATES.PENDING, detail, null);
        if (!pending) throw stale();
      }
      recoveryAttempted = true;
      return recoveryFetch(() => refusalAttempt ? refusalAttempt.fetchChannel(enrollment.threadId)
        : lookupChannel(gateway.client, enrollment.threadId, lookup.signal));
    }, signal, deadline).finally(() => lookup.abort());
    channelResolved = true;
    if (!current()) return false;
    assertPublicThread(channel, binding, enrollment.threadId, gateway.client.user);
    if (deadlineAttempt) deadlineAttempt.channel = channel;
    if (!gateway.fetchHistoryInjected && typeof channel.messages?.fetch !== 'function') throw new Error('Thread history fetch is unavailable');
    const readHistory = async (options: { limit: number; after?: string; signal: AbortSignal }) => {
      fetchingHistory = true;
      const result = await wait(waitSignal => {
        if (!current()) throw stale();
        return recoveryFetch(() => refusalAttempt ? refusalAttempt.fetchHistory(channel, options)
          : withRequestSignal(waitSignal, () => gateway.fetchHistory(channel, options)));
      }, signal, deadline);
      if (!result || (!Array.isArray(result) && typeof (result as { values?: unknown }).values !== 'function')) {
        fetchingHistory = false;
        throw new Error('Thread history result is unavailable');
      }
      const forwardReads = gateway.readForwardedPage(result, options.signal);
      if (forwardReads) await wait(() => forwardReads, signal, deadline);
      fetchingHistory = false;
      return gateway.historyMessages(result);
    };
    if (!enrollment.adoptedAt) {
      if (checkpointOnly) return false;
      const baseline = await readHistory({ limit: 1, signal });
      if (!current()) return false;
      if (baseline.some(message => !/^\d+$/.test(message.id))) throw new Error('Thread history message has no stable ID');
      const fetchedEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
      if (!fetchedEnrollment?.active || fetchedEnrollment.state === THREAD_STATES.GAP ||
          (fetchedEnrollment.state === THREAD_STATES.UNAVAILABLE && !beforeRefusalReturn())) return false;
      ownedEnrollment = fetchedEnrollment;
      const fetchedNewest = baseline.sort((a, b) => compareIds(b.id, a.id))[0]?.id || null;
      const liveLastSeenId = gateway.state.getThreadEnrollment(enrollment.threadId)?.lastSeenId || null;
      let newest = fetchedNewest || liveLastSeenId;
      if (fetchedNewest && liveLastSeenId && compareIds(liveLastSeenId, fetchedNewest) > 0) newest = liveLastSeenId;
      if (newest && refusesUnqualifiedBaseline({ coveredCursor: enrollment.recoveredThroughId })) {
        // Gate the baseline COMMIT, not just retry eligibility: the failed attempt
        // left no covered historical cursor and the candidate cutoff would exclude
        // unadmitted history, so keep the route visibly held pending instead of
        // adopting a fresh history-only message as the newest exclusion cutoff.
        if (reconcileRefusal()) boundary(THREAD_STATES.PENDING,
          retryPendingBoundaryDetail('thread baseline refused without historical coverage', ownedEnrollment), null);
        return false;
      }
      const baselineEnrollment = gateway.state.setThreadBaseline(enrollment.threadId, newest, binding, ownedEnrollment);
      if (!baselineEnrollment) return false;
      ownedEnrollment = baselineEnrollment;
      after = baselineEnrollment.recoveredThroughId;
    } else if (enrollment.adoptedThroughId === null && enrollment.recoveredThroughId === null) {
      const detail = 'Thread history recovery pending before first fetch';
      const pending = beforeRefusalReturn() ? ownedEnrollment
        : boundary(THREAD_STATES.PENDING, keepsRetryMarker(ownedEnrollment)
          ? retryPendingBoundaryDetail(detail, ownedEnrollment) : detail, null);
      if (!pending) return false;
      const baselineEnrollment = gateway.state.setThreadBaseline(enrollment.threadId, '0', binding, pending);
      if (!baselineEnrollment) return false;
      ownedEnrollment = baselineEnrollment;
      after = baselineEnrollment.recoveredThroughId;
      checkpointOnly = false;
    }
    let pages = 0;
    let total = 0;
    let complete = false;
    while (pages < gateway.historyMaxPages && total < gateway.historyMaxMessages) {
      if (!current()) return false;
      const options = { limit: gateway.historyPageLimit, signal, ...(after ? { after } : {}) };
      const page = await readHistory(options);
      if (!current()) return false;
      const fetchedEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
      if (!fetchedEnrollment?.active || fetchedEnrollment.state === THREAD_STATES.GAP ||
          (fetchedEnrollment.state === THREAD_STATES.UNAVAILABLE && !beforeRefusalReturn())) return false;
      ownedEnrollment = fetchedEnrollment;
      pages += 1;
      if (!page.length) { complete = true; break; }
      if (page.some(message => !/^\d+$/.test(message.id))) throw new Error('Thread history message has no stable ID');
      page.sort((a, b) => compareIds(a.id, b.id));
      const fresh = after ? page.filter(message => compareIds(message.id, after!) > 0) : page;
      if (!fresh.length) { complete = true; break; }
      for (const message of fresh) {
        if (!current()) return false;
        if (total >= gateway.historyMaxMessages) break;
        if (checkpointOnly) {
          if (!gateway.state.hasIntakeEvidence(message.id)) {
            const fenced = boundary(THREAD_STATES.PENDING, 'Thread history custody gap detected', message.id);
            return fenced ? recoverThread(gateway, fenced, signal, epoch, wait, false, deadline) : false;
          }
        } else if (refusalAttempt) {
          deferredHistory.push(message);
        } else {
          const intake = await gateway.consumer.intakeMessage(
            gateway.normalizeFetchedMessage(message, channel), false, message.id, binding, false, signal, deadline, true
          );
          if (intake?.stale || !current()) return false;
          const afterIntake = gateway.state.getThreadEnrollment(enrollment.threadId);
          if (!afterIntake?.active || afterIntake.state === THREAD_STATES.GAP || afterIntake.state === THREAD_STATES.UNAVAILABLE) return false;
          ownedEnrollment = afterIntake;
        }
        after = message.id;
        total += 1;
      }
      if (total >= gateway.historyMaxMessages) {
        const consumedPage = after === fresh[fresh.length - 1].id;
        if (page.length < gateway.historyPageLimit && consumedPage) complete = true;
        break;
      }
      if (fresh.length < page.length && page.length === gateway.historyPageLimit) throw new Error('Thread history overlapped cursor without complete coverage');
      if (page.length < gateway.historyPageLimit) { complete = true; break; }
    }
    if (!current()) return false;
    if (refusalAttempt) {
      const lastSeen = ownedEnrollment.lastSeenId;
      if (complete && lastSeen && (!after || compareIds(lastSeen, after) > 0) && !closingRetry &&
          !gateway.state.hasStagedRefusedMessages?.(enrollment.threadId, binding.generation)) {
        return recoverThread(gateway, ownedEnrollment, signal, epoch, wait, false, deadline, true, refusalAttempt);
      }
      if (!reconcileRefusal()) return false;
      for (const message of deferredHistory) {
        if (!current()) return false;
        const intake = await gateway.consumer.intakeMessage(
          refusalAttempt.prepareHistoryMessage(gateway.normalizeFetchedMessage(message, channel)),
          false, message.id, binding, false, signal, deadline, true
        );
        if (intake?.stale || !current()) return false;
        const updated = gateway.state.getThreadEnrollment(enrollment.threadId);
        if (!updated?.active || updated.state !== THREAD_STATES.PENDING) return false;
        ownedEnrollment = updated;
      }
    }
    if (!checkpointOnly && gateway.state.finishRefusedMessages &&
        (refusalAttempt || gateway.state.hasStagedRefusedMessages?.(enrollment.threadId, binding.generation))) {
      return gateway.state.finishRefusedMessages(enrollment.threadId, binding, gateway.discordToken ?? null,
        complete ? null : after, covered => {
          ownedEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId) ?? ownedEnrollment;
          const limitReached = !complete || Boolean(ownedEnrollment.lastSeenId &&
            (!covered || compareIds(ownedEnrollment.lastSeenId, covered) > 0) &&
            (!after || compareIds(ownedEnrollment.lastSeenId, after) > 0));
          if (limitReached) {
            boundary(THREAD_STATES.GAP, 'Thread history recovery bound reached', covered, undefined, undefined, null, true);
            return false;
          }
          return boundary(THREAD_STATES.READY, 'Thread history recovered', null, covered ?? after,
            startingLastSeenId, null, true)?.state === THREAD_STATES.READY;
        }, line => gateway.logger?.(line));
    }
    if (!complete) {
      if (checkpointOnly) {
        const advanced = Boolean(after && (!startingAfter || compareIds(after, startingAfter) > 0));
        const checkpointed = advanced ? gateway.state.checkpointThread(enrollment.threadId, after!, binding, ownedEnrollment) : null;
        if (!checkpointed || checkpointed.recoveredThroughId !== after) {
          boundary(THREAD_STATES.GAP, 'Thread history recovery bound reached', after);
        }
      } else {
        boundary(THREAD_STATES.GAP, 'Thread history recovery bound reached', after);
      }
      return false;
    }
    if (checkpointOnly) {
      const advanced = Boolean(after && (!startingAfter || compareIds(after, startingAfter) > 0));
      const checkpointed = advanced ? gateway.state.checkpointThread(enrollment.threadId, after!, binding, ownedEnrollment) : null;
      return Boolean(checkpointed?.recoveredThroughId === after && checkpointed.recoveredThroughId !== startingAfter);
    }
    const liveEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
    if (!liveEnrollment?.active) return false;
    const liveCustodyAhead = Boolean(liveEnrollment.lastSeenId &&
      (!after || compareIds(liveEnrollment.lastSeenId, after) > 0));
    if (liveCustodyAhead) {
      if (liveEnrollment.state !== THREAD_STATES.PENDING && liveEnrollment.state !== THREAD_STATES.READY) return false;
      // Custody accepted during the close is still in Discord history, so re-read it once under the same deadline.
      if (!closingRetry) return recoverThread(gateway, liveEnrollment, signal, epoch, wait, false, deadline, true, refusalAttempt, deadlineAttempt);
      gateway.state.markThreadBoundary(
        enrollment.threadId,
        THREAD_STATES.GAP,
        'live Discord custody arrived while thread recovery was closing',
        liveEnrollment.recoveredThroughId,
        liveEnrollment.lastSeenId,
        binding,
        undefined,
        undefined,
        liveEnrollment
      );
      return false;
    }
    const readyBoundary = boundary(THREAD_STATES.READY, 'Thread history recovered', null, after, startingLastSeenId);
    return readyBoundary?.state === THREAD_STATES.READY;
  } catch (error) {
    const response = classifyDiscordRecoveryResponse(error);
    refusalAttempt?.recordError(error, response);
    if (!current()) return false;
    if ((!channelResolved || refusalAttempt) && response.rateLimit) {
      if (!retryableHold && keepsRetryMarker(enrollment)) {
        boundary(THREAD_STATES.PENDING, recoveryInProgress, null);
      }
      return false;
    }
    if (isDeletedChannelError(error)) {
      if (gateway.retireDeletedThread) gateway.retireDeletedThread(enrollment.threadId);
      else gateway.state.retireDeletedThread(enrollment.threadId);
      return false;
    }
    if (!checkpointOnly) {
      const kind = recoveryKind(error);
      const deadlineReached = kind === CODEX_VALIDATION_KINDS.DEADLINE;
      if (beforeRefusalReturn()) {
        if (isThreadQualificationError(error) || response.accessRefusal) {
          const latest = gateway.state.getThreadEnrollment(enrollment.threadId);
          if (latest?.active) ownedEnrollment = latest;
          const reason = threadRefusalReason(error, response);
          boundary(THREAD_STATES.UNAVAILABLE, classifyRecoveryFailure(error).detail, after, undefined, undefined, reason, false,
            isConfirmedThreadMismatch(error));
        } else if (!response.invalidRequest && !deadlineReached && kind !== 'stale') {
          console.warn(`Return failed for refused thread ${enrollment.threadId}: ${classifyRecoveryFailure(error).detail}`);
        }
        return false;
      }
      if (deadlineReached && !recoveryAttempted) {
        if (!retryableHold) {
          const detail = discoveryHistory ? DISCOVERED_THREAD_HISTORY_PENDING : 'Thread history recovery pending before first fetch';
          const pending = boundary(THREAD_STATES.PENDING, detail, null);
          if (!pending) return false;
        }
        if (retryableHold && gateway.recoverTransport && !deadlineAttempt) {
          handOffFailure(gateway.recoverTransport('thread history recovery deadline retry', epoch, threadIds));
        }
        return false;
      }
      if (kind === 'stale') {
        const currentEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
        if (!deadlineAttempt && isRetryableThreadBoundary(currentEnrollment) && gateway.recoverTransport) {
          handOffFailure(gateway.recoverTransport('thread boundary retry', epoch, threadIds, deadline));
        }
        return false;
      }
      const { detail } = classifyRecoveryFailure(error);
      const currentEnrollment = gateway.state.getThreadEnrollment(enrollment.threadId);
      if (!currentEnrollment?.active || currentEnrollment.state === THREAD_STATES.GAP || currentEnrollment.state === THREAD_STATES.UNAVAILABLE || currentEnrollment.state === THREAD_STATES.READY) {
        return false;
      }
      ownedEnrollment = currentEnrollment;
      if (isThreadQualificationError(error) || response.accessRefusal) {
        const reason = threadRefusalReason(error, response);
        boundary(THREAD_STATES.UNAVAILABLE, detail, after, undefined, undefined, reason, false, isConfirmedThreadMismatch(error));
      } else if (discoveryHistory && (!channelResolved || fetchingHistory || deadlineReached)) {
        boundary(THREAD_STATES.PENDING, `${DISCOVERED_THREAD_HISTORY_PENDING}: ${detail}`, after);
      } else {
        const deliveryFailed = deadlineAttempt?.delivery && isRetryableFetchBoundary(THREAD_STATES.UNAVAILABLE, detail);
        const updated = boundary(deliveryFailed ? THREAD_STATES.UNAVAILABLE : failedThreadLookupState(currentEnrollment, detail),
          detail, after);
        if (deadlineAttempt && updated?.state === THREAD_STATES.UNAVAILABLE) {
          deadlineAttempt.deadlineReached = deadlineReached;
          deadlineAttempt.deliveryFailed = Boolean(deliveryFailed);
        }
      }
    }
    return false;
  }
}
