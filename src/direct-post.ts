import { TransportRejection } from './direct-post/transport-rejection';
import { generationValue, resolveDirectBinding, resolveDedupeKey, requestIdFor, canonicalAddress, resolveAgentAddress, verifyAgentDestination, partMeta } from './direct-post/delivery-identity';
import { readTextFile, prepareFileSource, mentionedParts } from './direct-post/source';
import { operatorMention, type AllowedMentions } from './operator-mention';
import { hash, requiredString, inReplyToValue, errorMessage } from './direct-post/request-values';
import {
  AGENT_ROUTING_VERSION,
  assertLegacyParentSourcedIdentity,
  isLegacyRetryableOutcome,
  isAgentSourcePromotion,
  legacyParentSourcedReceipt,
  resolveAgentReplyRequest,
  type LegacyParentSourcedReceipt
} from './state/agent-routing';

type AgentAddress = import('./agent-message').AgentAddress;
type LegacyAgentAddressEnvelope = import('./agent-message').LegacyAgentAddressEnvelope;
type AgentMessage = import('./agent-message').AgentMessage;
type AgentMessageKind = import('./agent-message').AgentMessageKind;
type AgentProvider = import('./agent-message').AgentProvider;
type AgentPresentation = import('./agent-presentation').AgentPresentation;
type DirectPostFileManifest = import('./direct-post-file').DirectPostFileManifest;
type WatcherNotice = import('./watcher-notice').WatcherNotice;
type WatcherAddress = import('./watcher-notice').WatcherAddress;

import { DIRECT_POST_OUTCOMES } from './direct-post/contracts';
import { isDirectPostOutcome } from './state/direct-post/contracts';
import type {
  DirectPostOutcome,
  DirectPostBinding,
  DirectPostState,
  DirectPostSource,
  DirectPostPartResult,
  DirectPostResult,
  FetchImplementation,
  DirectPostInput,
  DiscordMessage
} from './direct-post/contracts';

export { DIRECT_POST_OUTCOMES, DIRECT_POST_PART_STATUSES } from './direct-post/contracts';
export type {
  DirectPostOutcome,
  DirectPostPartStatus,
  DirectPostBinding,
  DirectPostReceiptRow,
  DirectPostReceiptDetail,
  DirectPostState,
  DirectPostSource,
  DirectPostPartResult,
  DirectPostResult,
  FetchSuccessResponse,
  FetchFailureResponse,
  FetchResponse,
  FetchOptions,
  FetchImplementation,
  DirectPostInput
} from './direct-post/contracts';

const { encodeAgentMessage, isLegacyAgentAddressEnvelope, sameAddress, verifyAgentAddress, verifyLegacyAgentAddress, KINDS } = require('../src/agent-message') as {
  encodeAgentMessage: (packet: AgentMessage, token: string) => string;
  isLegacyAgentAddressEnvelope: (value: unknown) => value is LegacyAgentAddressEnvelope;
  sameAddress: (left: unknown, right: unknown) => boolean;
  verifyAgentAddress: (envelope: unknown, token: string) => AgentAddress;
  verifyLegacyAgentAddress: (envelope: unknown, token: string) => AgentAddress;
  KINDS: Readonly<{ REQUEST: 'request'; RESULT: 'result' }>;
};
const { createWatcherNotice, encodeWatcherNotice, isWatcherNoticeProvider, sameWatcherAddress } = require('../src/watcher-notice') as {
  createWatcherNotice: (input: { armKey: string; triggerKey: string; source: WatcherAddress; target: WatcherAddress; text: string }) => WatcherNotice;
  encodeWatcherNotice: (packet: WatcherNotice, token: string) => string;
  sameWatcherAddress: (left: unknown, right: unknown) => boolean;
  isWatcherNoticeProvider: (value: unknown) => boolean;
};
const { AGENT_PRESENTATIONS, agentMessagePreview } = require('../src/agent-presentation') as {
  AGENT_PRESENTATIONS: Readonly<{ LEGACY: 'legacy'; ATTACHMENT: 'attachment-v1' }>;
  agentMessagePreview: (packet: AgentMessage) => string;
};
const { DirectPostFileSnapshotError, readDirectPostFileSnapshots } = require('../src/direct-post-file') as {
  DirectPostFileSnapshotError: new (message: string, options?: { cause?: unknown }) => Error;
  readDirectPostFileSnapshots: (manifest: DirectPostFileManifest) => { bytes: Buffer; filename: string }[];
};
const path = require('node:path') as typeof import('node:path');
const {
  BindingError,
  StaleGenerationError,
} = require('../src/state') as {
  BindingError: new (message?: string) => Error;
  StaleGenerationError: new (message?: string) => Error;
};
const { sendDiscordMessage } = require('../src/discord') as {
  sendDiscordMessage: (options: {
    token: string;
    channelId: string;
    content: string;
    nonce: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: FetchImplementation;
    messageReference?: {
      message_id: string;
      channel_id: string;
      fail_if_not_exists: boolean;
    } | null;
    agentAttachment?: Buffer | null;
    fileAttachments?: { bytes: Buffer; filename: string }[] | null;
    allowedMentions?: AllowedMentions;
  }) => Promise<DiscordMessage>;
};

function outcomeFor(error: unknown): DirectPostOutcome {
  const outcome = (error as { outcome?: unknown } | null | undefined)?.outcome;
  return isDirectPostOutcome(outcome)
    ? outcome
    : 'unknown';
}

function errorStatus(error: unknown): unknown {
  return (error as { status?: unknown }).status;
}

// A reply follows the replied message into its thread, and an explicit thread must agree with it.
function plainPostThread(state: DirectPostState, binding: DirectPostBinding, threadId: string | null, replyTarget: string | null): string | null {
  const replyChannel = replyTarget === null ? null : state.getMessage?.(replyTarget)?.deliveryChannelId ?? null;
  if (threadId !== null && replyChannel !== null && replyChannel !== threadId) {
    throw new BindingError('thread-id does not match the channel of the replied message');
  }
  if (threadId !== null) return threadId;
  return replyChannel !== null && replyChannel !== binding.channelId ? replyChannel : null;
}

async function runDirectPost(input: DirectPostInput): Promise<DirectPostResult> {
  let { state, token, nativeId, generation, channelId = null, provider = null, threadId = null, textFile,
    agentThreadId = null, agentMode = false,
    dedupeKey, requestId: legacyRequestId, inReplyTo, signal, fetchImpl, timeoutMs, ordinary = false,
    agentTarget = null, agentKind = KINDS.REQUEST, agentReplyTo = null,
    agentPresentation = AGENT_PRESENTATIONS.LEGACY, attachmentFile, resume = false, page = false, stateDir, watcherNotice = null,
    preparedTextSource, agentDestinationCurrent = null, bindingCurrent = null, custodyKey, peerRouting = false,
    assertCallerCurrent = null } =
    input as DirectPostInput & { agentThreadId?: string | null };
  // Peer caller revalidation belongs outside every transport catch. Absent
  // assertion keeps non-peer CLI behavior unchanged.
  const revalidateCaller = async () => {
    if (typeof assertCallerCurrent !== 'function') return;
    await assertCallerCurrent(signal);
  };
  const callerBindingCurrent = () => {
    if (typeof bindingCurrent !== 'function') return true;
    try { return bindingCurrent(); }
    catch { return false; }
  };
  const isAgentMessage = agentMode || watcherNotice !== null || agentThreadId !== null || agentTarget !== null || agentKind === KINDS.RESULT;
  if (page && (isAgentMessage || peerRouting)) throw new BindingError('the page marker is not accepted on agent, peer or watcher sends');
  if (threadId !== null && isAgentMessage) throw new BindingError('thread-id is for plain posts, and agent messages use agent-thread-id');
  const binding = watcherNotice
    ? watcherNotice.binding
    : resolveDirectBinding(state, { nativeId, generation: generationValue(generation), channelId, provider, ordinary });
  if (watcherNotice) {
    if (!isWatcherNoticeProvider(watcherNotice.binding.provider) || (provider !== null && provider !== watcherNotice.binding.provider)) {
      throw new BindingError('watcher notice provider does not match its frozen arm');
    }
    if (nativeId !== binding.nativeId || Number(generation) !== binding.generation ||
        !sameWatcherAddress(watcherNotice.packet.source, canonicalAddress(binding))) {
      throw new BindingError('watcher notice does not match its frozen arm');
    }
    if (typeof state.authorizeWatcherNoticeSend !== 'function') throw new BindingError('watcher notice custody is unavailable');
    state.authorizeWatcherNoticeSend(watcherNotice.packet);
  }
  const operatorId = state.requireConfig().operatorId;
  const requestedMention = page ? operatorMention(operatorId) : null;
  const replyTarget = inReplyToValue(inReplyTo);
  const fileRequested = attachmentFile !== undefined || resume;
  if (!Object.values(AGENT_PRESENTATIONS).includes(agentPresentation)) {
    throw new BindingError(`unsupported agent presentation: ${agentPresentation}`);
  }
  if (fileRequested && isAgentMessage) throw new BindingError('local file posts are only supported for ordinary direct posts');
  if (!isAgentMessage && agentPresentation !== AGENT_PRESENTATIONS.LEGACY) {
    throw new BindingError('attachment presentation is only supported for agent messages');
  }
  const requestedRequestId = watcherNotice
    ? resolveDedupeKey({ dedupeKey, requestId: legacyRequestId }, { required: false })
    : resolveDedupeKey({ dedupeKey, requestId: legacyRequestId }, { required: isAgentMessage });
  const explicitRequestId = watcherNotice ? requestedRequestId || watcherNotice.packet.id : requestedRequestId;
  const explicitCustodyKey = custodyKey === undefined ? null : requiredString(custodyKey, 'custody-key', 256);
  if (watcherNotice && explicitRequestId !== watcherNotice.packet.id) {
    throw new BindingError('watcher notice dedupe key must match its frozen identity');
  }
  if (fileRequested && explicitRequestId === undefined) throw new BindingError('file posts require an explicit dedupe-key');
  if (fileRequested && preparedTextSource !== undefined) {
    throw new BindingError('prepared text source cannot be combined with file or resume input');
  }
  let legacy: LegacyParentSourcedReceipt | null = null;
  if (!watcherNotice && isAgentMessage && explicitRequestId !== undefined) {
    state.recoverDirectPostReceipts();
    const allowLegacyChildRoute = isLegacyAgentAddressEnvelope(agentTarget) || agentThreadId !== null ||
      (agentKind === KINDS.RESULT && agentReplyTo !== null);
    legacy = legacyParentSourcedReceipt(state, binding, explicitRequestId, Object.values(DIRECT_POST_OUTCOMES),
      false, binding.channelId);
    if (!legacy && allowLegacyChildRoute && agentThreadId !== null) {
      legacy = legacyParentSourcedReceipt(state, binding, explicitRequestId, Object.values(DIRECT_POST_OUTCOMES),
        allowLegacyChildRoute, agentThreadId);
    }
    if (!legacy && allowLegacyChildRoute && agentThreadId === null) {
      legacy = legacyParentSourcedReceipt(state, binding, explicitRequestId, Object.values(DIRECT_POST_OUTCOMES),
        allowLegacyChildRoute, null);
    }
  }
  const requestedThreadId = isAgentMessage ? null : plainPostThread(state, binding, threadId, replyTarget);
  let source: DirectPostSource;
  try {
    source = fileRequested
      ? prepareFileSource({ state, requestId: explicitRequestId as string, textFile, attachmentFile, resume, stateDir,
        binding, operatorId, inReplyTo, threadId: requestedThreadId, mention: requestedMention })
      : preparedTextSource !== undefined
        ? {
          sourcePath: preparedTextSource.sourcePath,
          text: preparedTextSource.text,
          textHash: preparedTextSource.textHash,
          parts: [...preparedTextSource.parts]
        }
        : readTextFile(textFile);
  } catch (error) {
    const legacySourcePath = legacy?.attempt.sourcePath;
    const requestedSourcePath = typeof textFile === 'string' ? path.resolve(textFile) : null;
    if (!legacy || fileRequested || requestedSourcePath === null || legacySourcePath !== requestedSourcePath ||
        typeof legacy.packet.text !== 'string' || !errorMessage(error).startsWith('text file is unavailable')) throw error;
    source = { sourcePath: requestedSourcePath, text: legacy.packet.text, textHash: hash(legacy.packet.text), parts: [legacy.packet.text] };
  }
  const effectiveReplyTarget = source.filePreparation?.inReplyTo ?? replyTarget;
  const postThreadId = source.filePreparation ? source.filePreparation.threadId ?? null : requestedThreadId;
  const postChannelId = postThreadId ?? binding.channelId;
  const marked = source.filePreparation ? source.filePreparation.page === true : page;
  const mention = marked ? requestedMention ?? operatorMention(operatorId) : null;
  if (mention !== null) source = { ...source, parts: mentionedParts(mention, source.text) };
  let deliveryTarget: AgentAddress | null = null;
  let agentPacket: AgentMessage | null = null;
  let agentRequestTarget: AgentAddress | null = null;
  let legacyPacket: AgentMessage | null = null;
  const legacyChildAddress = legacy && !sameAddress(legacy.packet.source, canonicalAddress(binding))
    ? legacy.packet.source
    : null;
  const currentDestination = () => {
    if (typeof agentDestinationCurrent !== 'function') return true;
    try {
      let target = deliveryTarget;
      if (target === null && agentTarget !== null) {
        if (isLegacyAgentAddressEnvelope(agentTarget)) target = verifyLegacyAgentAddress(agentTarget, token);
        else if (Object.hasOwn(agentTarget, 'proof')) target = verifyAgentAddress(agentTarget, token);
        else target = agentTarget as AgentAddress;
      }
      if (target === null) return true;
      return agentDestinationCurrent(target);
    }
    catch { return false; }
  };
  let address = postThreadId === null ? canonicalAddress(binding) : resolveAgentAddress(state, binding, postThreadId);
  let allowUnreadyAgentRoute = agentKind === KINDS.RESULT && address.channelId !== binding.channelId;
  const currentBinding = () => {
    if (!watcherNotice) return state.directPostBindingCurrent(binding, operatorId, address.channelId, allowUnreadyAgentRoute);
    try {
      state.authorizeWatcherNoticeSend?.(watcherNotice.packet);
      return true;
    } catch {
      return false;
    }
  };
  const currentReady = () => {
    if (!currentBinding()) return false;
    return callerBindingCurrent();
  };
  // Only peer and watcher callers re-check the route after a wait. A command line retry returns stored sent or unknown
  // custody even while its route is recovering.
  const effectCheckRequired = Boolean(assertCallerCurrent || watcherNotice);
  const storedResultCurrent = () => !effectCheckRequired || (currentReady() && currentDestination());
  const assertPostEffectCurrent = () => {
    if (!effectCheckRequired) return;
    if (!currentReady() || !currentDestination()) throw new BindingError('binding changed after direct post');
  };
  if (legacy) {
    if (legacyChildAddress !== null && agentThreadId !== null && agentThreadId !== legacyChildAddress.channelId) {
      throw new BindingError('direct post request identity conflicts with existing custody');
    }
    assertLegacyParentSourcedIdentity({ state, binding, token, requestId: explicitRequestId as string, packet: legacy.packet, sourceText: source.text,
      agentKind, agentTarget, agentReplyTo, sourceAddress: legacy.packet.source,
      allowRecordedTarget: legacyChildAddress !== null,
      verifyLegacyProof: isLegacyRetryableOutcome(legacy.outcome), BindingError });
    if (legacy.outcome === DIRECT_POST_OUTCOMES.SENT || legacy.outcome === DIRECT_POST_OUTCOMES.UNKNOWN) {
      const legacyMarker = legacy.detail.legacyAgentPacket;
      const migratedPacket = legacy.detail.agentPacket;
      if (!legacyMarker || typeof legacyMarker !== 'object' || Array.isArray(legacyMarker) ||
          !migratedPacket || typeof migratedPacket !== 'object' || Array.isArray(migratedPacket)) {
        await revalidateCaller();
        if (!storedResultCurrent()) throw new BindingError('direct post binding is no longer current');
        return legacy.result;
      }
      if (!isAgentSourcePromotion(legacy.packet, migratedPacket, binding.channelId) ||
          (agentThreadId !== null && agentThreadId !== (migratedPacket as AgentMessage).source.channelId)) {
        throw new BindingError('direct post request identity conflicts with existing custody');
      }
      await revalidateCaller();
      if (!storedResultCurrent()) throw new BindingError('direct post binding is no longer current');
      return legacy.result;
    }
    if (!isLegacyRetryableOutcome(legacy.outcome)) {
      throw new BindingError('direct post legacy custody has an unsupported retry outcome');
    }
    legacyPacket = legacy.packet;
  }

  if (!watcherNotice && isAgentMessage) {
    const resolvedAddress = resolveAgentAddress(state, binding, agentThreadId);
    if (legacyChildAddress !== null && !sameAddress(resolvedAddress, legacyChildAddress)) {
      throw new BindingError('direct post request identity conflicts with existing custody');
    }
    address = resolvedAddress;
  }
  // A plain thread post, like a parent post, does not wait for the thread's intake recovery.
  allowUnreadyAgentRoute = postThreadId !== null || (agentKind === KINDS.RESULT && address.channelId !== binding.channelId);
  if (legacyPacket?.kind === KINDS.REQUEST) verifyAgentAddress(agentTarget, token);
  if (watcherNotice) {
    if (agentThreadId !== null || agentTarget !== null || agentKind === KINDS.RESULT || agentReplyTo !== null) {
      throw new BindingError('watcher notices do not accept agent message options');
    }
    deliveryTarget = watcherNotice.packet.target as unknown as AgentAddress;
    if (source.text !== watcherNotice.packet.text) throw new BindingError('watcher notice content changed while reading custody');
    if (typeof state.recordWatcherNoticeTrigger !== 'function') throw new BindingError('watcher notice trigger custody is unavailable');
    state.recordWatcherNoticeTrigger(watcherNotice.packet);
    const wire = encodeWatcherNotice(watcherNotice.packet, token);
    source = {
      ...source,
      textHash: hash(JSON.stringify(watcherNotice.packet)),
      parts: [wire],
      displayParts: [wire]
    };
  } else if (isAgentMessage && legacyPacket !== null) {
    deliveryTarget = legacyPacket.target;
    agentTarget = deliveryTarget;
    agentReplyTo = legacyPacket.replyTo;
    agentPacket = legacyPacket.kind === KINDS.RESULT
      ? { ...legacyPacket, source: address, routingVersion: AGENT_ROUTING_VERSION, sourceParentChannelId: binding.channelId }
      : { ...legacyPacket, source: address };
    if (legacyPacket.kind === KINDS.RESULT) {
      const request = resolveAgentReplyRequest(state, legacyPacket.replyTo, address, legacyPacket.target,
        canonicalAddress(binding), BindingError, false, true);
      agentRequestTarget = sameAddress(request.target, address) ? null : request.target;
    }
    const wire = encodeAgentMessage(agentPacket, token);
    const unchangedLegacyChild = legacyChildAddress !== null && sameAddress(legacyPacket.source, address);
    const legacyTextHash = unchangedLegacyChild && typeof legacy?.attempt.textHash === 'string'
      ? legacy.attempt.textHash
      : null;
    source = {
      ...source,
      textHash: legacyTextHash ?? hash(agentPacket),
      parts: [wire],
      displayParts: [agentPresentation === AGENT_PRESENTATIONS.ATTACHMENT ? agentMessagePreview(agentPacket) : wire]
    };
  } else if (isAgentMessage) {
    if (replyTarget !== null) throw new BindingError('agent messages use agent reply correlation, not Discord reply targets');
    if (agentKind === KINDS.RESULT) {
      const replyTo = requiredString(agentReplyTo, 'agent-reply-to', 128);
      const hasProof = agentTarget !== null && typeof agentTarget === 'object' && Object.hasOwn(agentTarget, 'proof');
      const legacyTargetEnvelope = agentTarget !== null && isLegacyAgentAddressEnvelope(agentTarget) ? agentTarget : null;
      let resolvedTarget = agentTarget as AgentAddress | null;
      if (legacyTargetEnvelope !== null) resolvedTarget = verifyLegacyAgentAddress(legacyTargetEnvelope, token);
      else if (hasProof) resolvedTarget = verifyAgentAddress(agentTarget, token);
      const request = resolveAgentReplyRequest(state, replyTo, address,
        resolvedTarget, canonicalAddress(binding), BindingError, legacyTargetEnvelope !== null, true);
      agentTarget = resolvedTarget;
      agentRequestTarget = sameAddress(request.target, address) ? null : request.target;
      deliveryTarget = request.source;
      agentTarget = deliveryTarget;
      agentReplyTo = request.id;
    } else {
      deliveryTarget = verifyAgentAddress(agentTarget, token);
      agentTarget = deliveryTarget;
    }
    const packetTarget = deliveryTarget as AgentAddress;
    const packet = {
      id: explicitRequestId as string,
      kind: agentKind,
      source: address,
      target: packetTarget,
      replyTo: (agentReplyTo ?? null) as string | null,
      routingVersion: AGENT_ROUTING_VERSION,
      ...(agentKind === KINDS.RESULT ? { sourceParentChannelId: binding.channelId } : {}),
      text: source.text
    } as unknown as AgentMessage;
    agentPacket = packet;
    const wire = encodeAgentMessage(packet, token);
    source = {
      ...source,
      textHash: hash(JSON.stringify(packet)),
      parts: [wire],
      displayParts: [agentPresentation === AGENT_PRESENTATIONS.ATTACHMENT ? agentMessagePreview(packet) : wire]
    };
  }
  const legacyMigration = legacyChildAddress === null || legacyPacket?.kind === KINDS.RESULT ? legacyPacket : null;
  const requestId = explicitCustodyKey ?? requestIdFor(binding, operatorId, source.sourcePath, source.textHash, explicitRequestId, effectiveReplyTarget, postThreadId);
  state.recoverDirectPostReceipts();
  const parts: DirectPostPartResult[] = [];
  let claimedAny = false;
  let recorded = false;
  for (let partIndex = 0; partIndex < source.parts.length; partIndex += 1) {
    if (signal?.aborted) {
      parts.push({ index: partIndex, status: 'not_sent', messageId: null });
      break;
    }
    const meta = partMeta(binding, operatorId, requestId, effectiveReplyTarget, source.sourcePath, source.textHash, source.parts, partIndex, address, deliveryTarget, agentPresentation, agentPacket, source.fileManifest || null, watcherNotice?.packet || null,
      legacyMigration, agentRequestTarget,
      legacy === null && isAgentMessage ? AGENT_ROUTING_VERSION : null, peerRouting);
    if (deliveryTarget !== null) meta.deliveryChannelId = deliveryTarget.channelId;
    else if (postThreadId !== null) meta.deliveryChannelId = postThreadId;
    if (mention !== null) meta.page = true;
    if (deliveryTarget !== null) {
      let existing;
      try { existing = state.inspectDirectPostPart(meta); }
      catch (error) {
        if (!(error instanceof StaleGenerationError)) throw error;
        parts.push({ index: partIndex, status: 'stale', messageId: null });
        break;
      }
      if (existing) {
        // A stored duplicate or historical result performs no network effect,
        // but the authenticated caller must still be current before disclosure.
        await revalidateCaller();
        if (!storedResultCurrent()) {
          parts.push({ index: partIndex, status: 'stale', messageId: null });
          break;
        }
        parts.push({ index: partIndex, status: existing.status, messageId: existing.outcome?.messageId || null });
        if (existing.status !== 'sent') break;
        continue;
      }
      await revalidateCaller();
      const destinationRejection = new TransportRejection();
      try {
        await verifyAgentDestination({ token, agentTarget: deliveryTarget, fetchImpl, signal, timeoutMs });
      } catch (error) {
        destinationRejection.capture(error);
      }
      if (destinationRejection.rejected) {
        let preflightResult: ReturnType<typeof state.recordDirectPostPreflight>;
        if (!currentBinding() || !currentDestination()) {
          preflightResult = state.recordDirectPostPreflight(meta, 'stale', { reason: 'binding changed during destination lookup' });
        } else {
          preflightResult = state.recordDirectPostPreflight(meta, outcomeFor(destinationRejection.reason), {
            status: errorStatus(destinationRejection.reason) || null, error: errorMessage(destinationRejection.reason).slice(0, 300)
          });
        }
        // The transport classification above is already persisted. The caller
        // assertion is deliberately outside that classification path, so its
        // refusal escapes instead of being rewritten as a transport outcome.
        await revalidateCaller();
        if (!currentReady() || !currentDestination()) {
          const stale = state.recordDirectPostPreflight(meta, 'stale', { reason: 'binding changed during destination lookup' });
          parts.push({ index: partIndex, status: stale.outcome, messageId: null });
        } else {
          parts.push({ index: partIndex, status: preflightResult.outcome, messageId: null });
        }
        break;
      }
      await revalidateCaller();
      if (!currentBinding() || !currentDestination()) {
        const stale = state.recordDirectPostPreflight(meta, 'stale', { reason: 'binding changed during destination lookup' });
        parts.push({ index: partIndex, status: stale.outcome, messageId: null });
        break;
      }
      if (signal?.aborted) {
        const stopped = state.recordDirectPostPreflight(meta, 'not_sent', { reason: 'direct post stopped before custody' });
        parts.push({ index: partIndex, status: stopped.outcome, messageId: null });
        break;
      }
    }
    let claim;
    if (deliveryTarget === null && !currentReady()) {
      parts.push({ index: partIndex, status: 'stale', messageId: null });
      break;
    }
    try { claim = state.beginDirectPostPart(meta); }
    catch (error) {
      if (!(error instanceof StaleGenerationError)) throw error;
      if (deliveryTarget !== null) {
        const stale = state.recordDirectPostPreflight(meta, 'stale', { reason: 'binding changed before custody' });
        parts.push({ index: partIndex, status: stale.outcome, messageId: null });
      } else {
        parts.push({ index: partIndex, status: 'stale', messageId: null });
      }
      break;
    }
    if (!claim.claimed) {
      // A stored duplicate or historical claim performs no network effect, but
      // the authenticated caller must still be current before disclosure.
      await revalidateCaller();
      if (!storedResultCurrent()) {
        parts.push({ index: partIndex, status: 'stale', messageId: null });
        break;
      }
      parts.push({ index: partIndex, status: claim.status, messageId: claim.outcome?.messageId || null });
      if (claim.status !== 'sent') break;
      continue;
    }
    claimedAny = true;
    if (!currentReady() || !currentDestination()) {
      const stale = state.recordDirectPostOutcome(requestId, claim.attemptId, 'stale', { reason: 'binding changed before network' });
      parts.push({ index: partIndex, status: stale.outcome });
      break;
    }
    // Assert immediately before the mutation, after admission and readiness.
    // A refusal records the existing known-unsent stale outcome for this claimed
    // attempt (retaining its nonce) and then escapes with no network request.
    try {
      await revalidateCaller();
    } catch (error) {
      state.recordDirectPostOutcome(requestId, claim.attemptId, 'stale', { reason: 'native caller changed before send' });
      throw error;
    }
    const mutationRejection = new TransportRejection();
    try {
      if (!currentReady() || !currentDestination()) {
        const stale = state.recordDirectPostOutcome(requestId, claim.attemptId, 'stale', { reason: 'binding changed before send' });
        parts.push({ index: partIndex, status: stale.outcome });
        break;
      }
      const sent = await sendDiscordMessage({ token, channelId: deliveryTarget?.channelId || postChannelId,
        content: source.displayParts?.[partIndex] ?? source.parts[partIndex],
        agentAttachment: isAgentMessage && agentPresentation === AGENT_PRESENTATIONS.ATTACHMENT
          ? Buffer.from(source.parts[partIndex], 'utf8')
          : null,
        fileAttachments: source.fileManifest ? readDirectPostFileSnapshots(source.fileManifest) : null,
        nonce: claim.nonce,
        messageReference: effectiveReplyTarget === null ? null : { message_id: effectiveReplyTarget, channel_id: postChannelId, fail_if_not_exists: true },
        allowedMentions: partIndex === 0 ? mention?.allowedMentions : undefined,
        signal, fetchImpl, timeoutMs });
      const outcome = state.recordDirectPostOutcome(requestId, claim.attemptId, 'sent', { messageId: String(sent.id), status: 200 });
      parts.push({ index: partIndex, status: outcome.outcome, messageId: outcome.messageId });
      recorded = true;
    } catch (error) {
      mutationRejection.capture(error);
    }
    if (mutationRejection.rejected) {
      // Persist the existing failure or unknown classification first, then
      // revalidate outside the transport catch. A refusal never rewrites the
      // saved outcome and never starts a retry.
      const outcome = source.fileManifest && mutationRejection.reason instanceof DirectPostFileSnapshotError ? 'not_sent' : outcomeFor(mutationRejection.reason);
      const recordedOutcome = state.recordDirectPostOutcome(requestId, claim.attemptId, outcome, { status: errorStatus(mutationRejection.reason) || null, error: errorMessage(mutationRejection.reason).slice(0, 300) });
      parts.push({ index: partIndex, status: recordedOutcome.outcome, messageId: recordedOutcome.messageId || null });
      await revalidateCaller();
      assertPostEffectCurrent();
      break;
    }
    // The sent receipt is persisted above. The post-effect assertion runs
    // outside the transport catch so a refusal cannot overwrite sent evidence,
    // drop the message ID, resend or continue multipart.
    await revalidateCaller();
    assertPostEffectCurrent();
  }
  const status = parts.every(part => part.status === 'sent') ? 'sent' : parts.find(part => part.status !== 'sent')?.status || 'not_sent';
  const duplicate = !claimedAny && parts.length > 0 && parts.every(part => part.status === 'sent');
  const publicRequestId = explicitRequestId ?? requestId;
  return { requestId: publicRequestId, dedupeKey: publicRequestId, inReplyTo: effectiveReplyTarget, channelId: deliveryTarget?.channelId || postChannelId, provider: binding.provider,
    nativeId: binding.nativeId, generation: binding.generation, status, state: status, recorded, duplicate,
    ...(source.fileManifest ? { filePreparationId: source.fileManifest.preparationId } : {}),
    messageIds: parts.filter((part): part is DirectPostPartResult & { messageId: string } => typeof part.messageId === 'string')
      .map(part => part.messageId), parts };
}

export async function runWatcherNoticePost({ state, token, armKey, triggerKey, textFile, signal, fetchImpl, timeoutMs, stateDir }: {
  state: DirectPostState;
  token: string;
  armKey: string;
  triggerKey: string;
  textFile: unknown;
  signal?: AbortSignal;
  fetchImpl?: FetchImplementation;
  timeoutMs?: number;
  stateDir?: string;
}): Promise<DirectPostResult> {
  if (typeof state.getWatcherNoticeArm !== 'function') throw new BindingError('watcher notice arm custody is unavailable');
  const arm = state.getWatcherNoticeArm(armKey);
  if (!arm) throw new BindingError('watcher notice arm is unknown');
  const source = readTextFile(textFile);
  const packet = createWatcherNotice({ armKey, triggerKey, source: arm.source, target: arm.target, text: source.text });
  const binding: DirectPostBinding = {
    active: true,
    guildId: arm.source.guildId,
    channelId: arm.source.channelId,
    provider: arm.provider,
    nativeId: arm.source.nativeId,
    generation: arm.generation,
    conductorId: arm.conductorId,
    repoKey: arm.repoKey
  };
  return runDirectPost({
    state,
    token,
    nativeId: arm.source.nativeId,
    generation: arm.generation,
    channelId: arm.source.channelId,
    provider: arm.provider,
    textFile,
    dedupeKey: packet.id,
    signal,
    fetchImpl,
    timeoutMs,
    stateDir,
    watcherNotice: { packet, binding }
  });
}

export { readTextFile, resolveAgentAddress, resolveDedupeKey, resolveDirectBinding, requestIdFor, runDirectPost };
