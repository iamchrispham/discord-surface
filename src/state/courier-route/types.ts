import type { Attachment } from '../../attachments';
import type { AgentAddress, AgentMessage, AgentProvider } from '../../agent-message';
import type { WatcherNotice } from '../../watcher-notice';
import type {
  COURIER_ATTEMPT_STATES,
  COURIER_DELIVERY_STATUSES,
  COURIER_OUTCOMES,
  COURIER_RECOVERY_REASONS,
  COURIER_RECOVERY_TRIGGERS,
  COURIER_RESULT_STATUSES,
  COURIER_ROUTE_STATES,
  COURIER_SOURCE_KINDS,
  ENVELOPE_TYPE
} from './constants';

export interface CourierRoute {
  schema: `${typeof ENVELOPE_TYPE}:route`;
  routeId: string;
  routeGeneration: number;
  status: typeof COURIER_ROUTE_STATES[keyof typeof COURIER_ROUTE_STATES];
  guildId: string;
  parentChannelId: string;
  deliveryChannelId: string;
  target: AgentAddress;
  courier: CourierIdentity;
  receiptId?: number;
  createdAt?: string;
  reason?: string;
}

export interface CourierIdentity {
  provider: AgentProvider;
  nativeId: string;
  workspace: string;
  sessionRoot: string | null;
  recipientThreadId: string;
  hostId: string | null;
}

export interface CourierObserverCursor {
  file: string | null;
  offset: number;
  since?: number;
  tail?: string;
  tailBytes?: string;
}

export interface CourierAgentSource {
  kind: typeof COURIER_SOURCE_KINDS.AGENT;
  authorId: string | null;
  packet: AgentMessage;
  wire: string;
}

export interface CourierHumanSource {
  kind: typeof COURIER_SOURCE_KINDS.HUMAN;
  authorId: string;
  isBot: false;
  content: string;
  attachments: readonly Attachment[];
}

export interface CourierWatcherSource {
  kind: typeof COURIER_SOURCE_KINDS.WATCHER_NOTICE;
  authorId: string;
  packet: WatcherNotice;
  wire: string;
}

export type CourierSource = CourierAgentSource | CourierHumanSource | CourierWatcherSource;

export interface CourierMessage {
  id: string;
  guildId: string;
  channelId: string;
  deliveryChannelId: string;
  provider: AgentProvider;
  nativeId: string;
  generation: number;
  content: string;
  attachments?: readonly Attachment[] | null;
  agentMessage?: AgentMessage | null;
  watcherNotice?: WatcherNotice | null;
  watcherNoticeProvenance?: { packet: WatcherNotice; authorId: string } | null;
  state: string;
  authorId?: string;
  decisionResult?: unknown;
}

export interface CourierDispatchInput {
  routeId?: string | null;
  prompt: string;
  observerCursor?: CourierObserverCursor | null;
}

export interface CourierEnvelope {
  type: typeof ENVELOPE_TYPE;
  predecessorAttemptId?: string;
  attemptId: string;
  messageId: string;
  route: { routeId: string; routeGeneration: number };
  recipient: { threadId: string; hostId: string | null };
  courier: CourierIdentity;
  parent: {
    guildId: string;
    channelId: string;
    provider: AgentProvider;
    nativeId: string;
    generation: number;
  };
  deliveryChannelId: string;
  sourceDestination: { guildId: string; channelId: string };
  source: CourierSource;
  packet: AgentMessage | null;
  wire: string;
  payloadHash: string;
  prompt: string;
  observerCursor: CourierObserverCursor | null;
}

export interface CourierAttempt {
  attemptId: string;
  predecessorAttemptId?: string;
  inputPrompt?: string;
  attemptKey: string;
  state: typeof COURIER_ATTEMPT_STATES[keyof typeof COURIER_ATTEMPT_STATES];
  messageId: string;
  route: { routeId: string; routeGeneration: number };
  payloadHash: string;
  courier: CourierIdentity;
  recipient: { threadId: string; hostId: string | null };
  parent: CourierEnvelope['parent'];
  deliveryChannelId: string;
  sourceDestination: CourierEnvelope['sourceDestination'];
  source: CourierSource;
  packet: AgentMessage | null;
  wire: string;
  prompt: string;
  observerCursor: CourierObserverCursor | null;
  envelope: CourierEnvelope;
  receiptId?: number;
  createdAt?: string;
}

export type CourierOutcome = typeof COURIER_OUTCOMES[keyof typeof COURIER_OUTCOMES];
export type CourierResultStatus = typeof COURIER_RESULT_STATUSES[keyof typeof COURIER_RESULT_STATUSES];
export type CourierRouteState = typeof COURIER_ROUTE_STATES[keyof typeof COURIER_ROUTE_STATES];
export type CourierDeliveryStatus = typeof COURIER_DELIVERY_STATUSES[keyof typeof COURIER_DELIVERY_STATUSES];
export type CourierRecoveryReason = typeof COURIER_RECOVERY_REASONS[keyof typeof COURIER_RECOVERY_REASONS];
export type CourierRecoveryTrigger = typeof COURIER_RECOVERY_TRIGGERS[keyof typeof COURIER_RECOVERY_TRIGGERS];

// Issue128 public projection result. `retired` means only "this attempt can no
// longer gain forwarding permission"; it is never a native-completion claim.
// The CLI adds `gatewayWake` after the retirement transaction commits.
export interface CourierRecoveryResult {
  message: CourierMessage | null;
  attemptId: string;
  retired: boolean;
  duplicate: boolean;
  released?: boolean;
}

export interface CourierDeliveryStatusRow {
  messageId: string;
  attemptId: string;
  status: CourierDeliveryStatus;
  recoveryEligible: boolean;
  recoveryReason: CourierRecoveryReason;
}

export interface CourierOutcomeRecord {
  attemptId: string;
  outcome: CourierOutcome;
  receiptId?: number;
  createdAt?: string;
  [key: string]: unknown;
}

export interface CourierAttemptRecord {
  attempt: CourierAttempt;
  outcome: CourierOutcomeRecord | null;
}

export interface SqlRow {
  [key: string]: unknown;
}

export interface SqlStatement {
  all<T extends SqlRow = SqlRow>(...parameters: unknown[]): T[];
  get<T extends SqlRow = SqlRow>(...parameters: unknown[]): T | undefined;
  run(...parameters: unknown[]): unknown;
}

export interface CourierState {
  db: { prepare(sql: string): SqlStatement };
  transaction<T>(operation: () => T): T;
  receipt(discordId: string | null, kind: string, detail: Record<string, unknown>): void;
  getBinding(channelId: string): any;
  getThreadEnrollment(threadId: string): any;
  getMessage(messageId: string): CourierMessage | null;
  hasNativeAcknowledgment(message: CourierMessage): boolean;
  getMessageRoute(deliveryChannelId: string): any;
  currentMessageBinding(message: CourierMessage): any;
  getWatcherNoticeArm?(armKey: string): any;
  isInteractionMessage(messageId: string): boolean;
  requireConfig(): Record<string, string>;
}

export interface CourierDependencies {
  BindingError: new (message: string) => Error;
  DISPATCH_CLAIM_RECEIPT: string;
  MESSAGE_STATES: { ACCEPTED: string; DISPATCHING: string; SUBMITTED: string; UNCERTAIN: string };
  PROVIDERS: Record<string, AgentProvider>;
  READINESS: { READY: string };
  THREAD_STATES: { READY: string };
  assertText(value: unknown, name: string, max?: number): string;
  assertUuid(value: unknown, name?: string): string;
  assertProvider(value: unknown): AgentProvider;
  parseJson(value: unknown, fallback: null): Record<string, any> | null;
  now(): string;
}
