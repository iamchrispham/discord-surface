import * as crypto from 'node:crypto';
import { KINDS } from '../../agent-message';
import { sameWatcherNotice } from '../../watcher-notice';
import { COURIER_PROMPT_MAX_LENGTH, COURIER_SOURCE_KINDS, ENVELOPE_TYPE } from './constants';
import type {
  CourierDispatchInput,
  CourierEnvelope,
  CourierMessage,
  CourierRoute,
  CourierSource
} from './types';
const { sessionAttachments } = require('../../../src/voice-message') as {
  sessionAttachments<T>(message: { attachments?: readonly T[] | null }): readonly T[];
};

export class CourierPromptLimitError extends Error {}

const ATTEMPT_ID_PREFIX = 'courier-';
const ATTEMPT_HASH_LENGTH = 48;
const SUCCESSOR_MARKER_PREFIX = '\n\n[discord-courier-delivery-attempt:';
const SUCCESSOR_MARKER_LENGTH = SUCCESSOR_MARKER_PREFIX.length + ATTEMPT_ID_PREFIX.length + ATTEMPT_HASH_LENGTH + 1;

export function courierPromptLimit(hasPredecessor: boolean): number {
  return COURIER_PROMPT_MAX_LENGTH - (hasPredecessor ? SUCCESSOR_MARKER_LENGTH : 0);
}

function sourceFor(message: CourierMessage): CourierSource {
  if (message.watcherNotice) {
    const provenance = message.watcherNoticeProvenance;
    if (!provenance || typeof provenance.authorId !== 'string' || provenance.authorId.length === 0 ||
        !sameWatcherNotice(provenance.packet, message.watcherNotice)) {
      throw new Error('courier watcher notice provenance is invalid');
    }
    return {
      kind: COURIER_SOURCE_KINDS.WATCHER_NOTICE,
      authorId: provenance.authorId,
      packet: { ...message.watcherNotice },
      wire: message.content
    };
  }
  if (message.agentMessage) {
    return {
      kind: COURIER_SOURCE_KINDS.AGENT,
      authorId: message.authorId || null,
      packet: { ...message.agentMessage },
      wire: message.content
    };
  }
  return {
    kind: COURIER_SOURCE_KINDS.HUMAN,
    authorId: message.authorId || '',
    isBot: false,
    content: message.content,
    attachments: [...sessionAttachments(message)]
  };
}

function sourceDestination(message: CourierMessage): { guildId: string; channelId: string } {
  return { guildId: message.guildId, channelId: message.deliveryChannelId };
}

function payloadBody(message: CourierMessage, input: CourierDispatchInput): Record<string, unknown> {
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    deliveryChannelId: message.deliveryChannelId,
    sourceDestination: sourceDestination(message),
    source: sourceFor(message),
    wire: message.content,
    packet: message.agentMessage ? { ...message.agentMessage } : null,
    prompt: input.prompt,
    observerCursor: input.observerCursor || null
  };
}

export function payloadHash(message: CourierMessage, input: CourierDispatchInput): string {
  return crypto.createHash('sha256').update(JSON.stringify(payloadBody(message, input))).digest('hex');
}

export function attemptKey(message: CourierMessage, route: CourierRoute, hash: string, predecessorAttemptId: string | null = null): string {
  const watcherSource = message.watcherNotice ? sourceFor(message) : null;
  return JSON.stringify({
    messageId: message.id,
    routeId: route.routeId,
    routeGeneration: route.routeGeneration,
    payloadHash: hash,
    sourceKind: watcherSource?.kind || (message.agentMessage ? COURIER_SOURCE_KINDS.AGENT : COURIER_SOURCE_KINDS.HUMAN),
    source: watcherSource || message.agentMessage?.source || { authorId: message.authorId, channelId: message.deliveryChannelId },
    target: message.agentMessage?.target || null,
    destination: sourceDestination(message),
    ...(predecessorAttemptId ? { predecessorAttemptId } : {})
  });
}

export function attemptId(key: string): string {
  return ATTEMPT_ID_PREFIX + crypto.createHash('sha256').update(key).digest('hex').slice(0, ATTEMPT_HASH_LENGTH);
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

export function createEnvelope(
  message: CourierMessage,
  route: CourierRoute,
  id: string,
  hash: string,
  input: CourierDispatchInput,
  predecessorAttemptId: string | null = null
): CourierEnvelope {
  if (message.agentMessage && ![KINDS.REQUEST, KINDS.RESULT].includes(message.agentMessage.kind)) {
    throw new Error('courier packet kind is unsupported');
  }
  if (typeof input.prompt !== 'string' || input.prompt.length === 0) {
    throw new Error('courier forwarded prompt is missing');
  }
  const source = sourceFor(message);
  const prompt = predecessorAttemptId
    ? `${input.prompt}${SUCCESSOR_MARKER_PREFIX}${id}]`
    : input.prompt;
  if (prompt.length > COURIER_PROMPT_MAX_LENGTH) throw new CourierPromptLimitError(`courier forwarded prompt exceeds ${COURIER_PROMPT_MAX_LENGTH} characters`);
  const body = {
    type: ENVELOPE_TYPE,
    attemptId: id,
    messageId: message.id,
    route: { routeId: route.routeId, routeGeneration: route.routeGeneration },
    recipient: { threadId: route.courier.recipientThreadId, hostId: route.courier.hostId },
    courier: { ...route.courier },
    parent: {
      guildId: message.guildId,
      channelId: message.channelId,
      provider: message.provider,
      nativeId: message.nativeId,
      generation: message.generation
    },
    deliveryChannelId: message.deliveryChannelId,
    sourceDestination: sourceDestination(message),
    source,
    packet: message.agentMessage ? { ...message.agentMessage } : null,
    wire: message.content,
    payloadHash: hash,
    prompt,
    observerCursor: input.observerCursor ? { ...input.observerCursor } : null,
    ...(predecessorAttemptId ? { predecessorAttemptId } : {})
  } satisfies CourierEnvelope;
  return deepFreeze(body);
}
