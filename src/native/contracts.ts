import type { Attachment } from '../attachments';
import type { AgentMessage } from '../agent-message';
import type { AgentPresentation } from '../agent-presentation';
import type { WatcherNotice } from '../watcher-notice';
import type { DecisionResult } from '../state/decision';
import type { ENVELOPE_TYPE } from '../state/courier-route/constants';
import type { ReplyContext } from '../reply-context';
import type { ForwardedMessage } from '../forwarded-message';
import type { TranscriptBinding, TranscriptSearch } from './transcript-search';

export type NativeStateExports = {
  MESSAGE_STATES: {
    ACCEPTED: 'accepted';
    DISPATCHING: 'dispatching';
    UNCERTAIN: 'uncertain';
    SUBMITTED: 'submitted';
    REPLY_READY: 'reply_ready';
    REPLYING: 'replying';
    REPLIED: 'replied';
    DISPATCH_FAILED: 'dispatch_failed';
    REPLY_FAILED: 'reply_failed';
    REPLY_UNKNOWN: 'reply_unknown';
    AGENT_HANDLED_WITHOUT_POST: 'agent_handled_without_post';
    REJECTED: 'rejected';
  };
  PROVIDERS: {
    CODEX: 'codex';
    CLAUDE: 'claude';
  };
  validateNativeId: (value: unknown) => unknown;
  LISTENER_REFUSAL_PREFIX: string;
  AuthorizationError: new (message?: string) => Error;
  BindingError: new (message?: string) => Error;
  StaleGenerationError: new (message?: string) => Error;
  StateCorruptError: new (message?: string) => Error;
};

export type NativeProviderName = NativeStateExports['PROVIDERS'][keyof NativeStateExports['PROVIDERS']];
export type MessageState = NativeStateExports['MESSAGE_STATES'][keyof NativeStateExports['MESSAGE_STATES']];

export interface PersistedObserverCursor {
  file: string | null;
  offset: number;
  since?: number;
  tail?: string;
  tailBytes?: string;
}

export interface ObserverCursor extends PersistedObserverCursor {
  since: number;
  tail: string;
}

export interface NativeMessage {
  id: string;
  channelId: string;
  guildId: string;
  provider: NativeProviderName;
  nativeId: string;
  generation: number;
  workspace: string;
  sessionRoot?: string | null;
  endpoint?: string | null;
  content: string;
  attachments?: readonly Attachment[] | null;
  agentMessage?: AgentMessage | null;
  agentRoute?: string | null;
  agentPresentation?: AgentPresentation;
  watcherNotice?: WatcherNotice | null;
  watcherNoticeProvenance?: unknown;
  decisionResult?: DecisionResult | null;
  state: MessageState;
  replyText?: string | null;
  observerCursor?: PersistedObserverCursor | null;
  replyContext?: ReplyContext | null;
  forwarded?: ForwardedMessage | null;
  operatorTownHall?: { channelId: string; messageId: string };
  voiceMessage?: unknown;
  voiceTranscript?: string;
}

export interface NativeBinding {
  sessionRoot?: string | null;
}

export interface CurrentBinding {
  current: boolean;
  ready?: boolean;
  identity?: boolean;
  binding?: NativeBinding | null;
}

export interface DispatchClaim {
  claimed?: boolean;
  message?: NativeMessage | null;
  reason?: string;
  claimReceiptId?: number;
  refusedDispatchResend?: true;
}

interface DispatchRefusal {
  claimReceiptId: number;
  logger?: (line: string) => void;
  unwrittenResend?: true;
}

export interface NativeReplyInput {
  provider: NativeProviderName;
  messageId: string;
  nativeId: string;
  generation: number;
  text: string;
  parts?: readonly string[];
}

export interface NativeState {
  db?: object | null;
  getMessage: (messageId: string) => NativeMessage | null | undefined;
  claimDispatch: (messageId: string, logger?: (line: string) => void) => DispatchClaim;
  markSubmitted: (messageId: string, cursor?: PersistedObserverCursor | null, marker?: string | null, listenerInstanceId?: string) => NativeMessage | null | undefined;
  markNotSubmitted: (messageId: string, error?: unknown, refusal?: DispatchRefusal) => NativeMessage | null | undefined;
  markDispatchFailed: (messageId: string, error?: unknown, refusal?: DispatchRefusal) => NativeMessage | null | undefined;
  countListenerRefusals?: (messageId: string, status: number) => number;
  markUncertain: (messageId: string, error?: unknown) => NativeMessage | null | undefined;
  markObservationUnavailable: (messageId: string, detail?: unknown) => NativeMessage | null | undefined;
  recordNativeReply: (input: NativeReplyInput) => NativeReplyReceipt;
  setObserverCursor: (messageId: string, cursor: PersistedObserverCursor, marker?: string | null) => NativeMessage | null | undefined;
  currentMessageBinding?: (message: NativeMessage) => CurrentBinding | null | undefined;
  hasCourierForwardClaim?: (messageId: string) => boolean;
}

export interface NativeReplyReceipt {
  duplicate: boolean;
  message: NativeMessage | null | undefined;
}

export const DISPATCH_STATUSES = {
  SUBMITTED: 'submitted',
  NOT_SUBMITTED: 'not_submitted',
  UNCERTAIN: 'uncertain'
} as const;

export type DispatchStatus = typeof DISPATCH_STATUSES[keyof typeof DISPATCH_STATUSES];

export const CLAUDE_LISTENER_INSTANCE_HEADER = 'x-discord-surface-listener-instance';
export const CLAUDE_ALREADY_HANDED_TO_HEADER = 'x-discord-surface-already-handed-to';
export const CLAUDE_DUPLICATE_SUPPRESSED_HEADER = 'x-discord-surface-duplicate-suppressed';
export const CLAUDE_OFFER_TARGET_HEADER = 'x-discord-surface-offer-target';
export const CLAUDE_OFFER_ADDRESS_REFUSED_HEADER = 'x-discord-surface-offer-address-refused';
export const CLAUDE_OFFER_ADDRESS_REFUSED_STATUS = 409;
export const CLAUDE_EVENT_MAX_LENGTH = 20000;
// The longest serialized transcript handed over: the smallest limit, the listener's, less room for the event's other
// fields, about 1,650 characters for a voice note.
export const VOICE_TRANSCRIPT_MAX_SERIALIZED = CLAUDE_EVENT_MAX_LENGTH - 4000;

export interface ClaudeOfferOptions {
  alreadyHandedTo?: string;
  offerTarget?: string;
}

export interface DispatchOutcome {
  status: DispatchStatus;
  error?: Error;
  cursor?: PersistedObserverCursor | null;
  listenerInstanceId?: string;
  duplicateSuppressed?: true;
  offerAddressRefused?: true;
  endpointUnavailable?: boolean;
  noAnswer?: boolean;
  appServerStartFailed?: true;
  // Set only for a parsed error reply to the Gateway's own request, or its checks before the app server starts.
  refused?: boolean;
  // Some refusals are permanent even though the message was never written.
  beforeWrite?: true;
  // A listener's refusal: the message is tried again on a timer and ends at `limit` refusals of this status's kind,
  // this one included.
  refusal?: { status: number; limit: number };
  // Set only when a stop ended the dispatch before its queue request was written.
  stopped?: boolean;
}

export interface DispatchOptions {
  transcriptSearch?: TranscriptSearch;
  assertCurrent?: () => void;
  // A promise it returns settles once the cursor is stored. The message is not sent before then, nor at all if it rejects.
  onCursor?: (cursor: ObserverCursor) => unknown;
  signal?: AbortSignal;
  // Aborts only when the Gateway stops. A disconnect or a recovery pass ending leaves an app-server attempt to finish.
  stopSignal?: AbortSignal;
  repeatOffer?: boolean;
}

export interface CourierDispatchEnvelope {
  type: typeof ENVELOPE_TYPE;
  attemptId: string;
  messageId: string;
  prompt: string;
  route: { routeId: string; routeGeneration: number };
  parent: {
    guildId: string;
    channelId: string;
    provider: NativeProviderName;
    nativeId: string;
    generation: number;
  };
  deliveryChannelId: string;
  sourceDestination: { guildId: string; channelId: string };
  source: Record<string, unknown>;
  packet: AgentMessage | null;
  wire: string;
  payloadHash: string;
  observerCursor: PersistedObserverCursor | null;
  recipient: {
    threadId: string;
    hostId: string | null;
  };
  courier: {
    provider: NativeProviderName;
    nativeId: string;
    workspace: string;
    sessionRoot: string | null;
    recipientThreadId: string;
    hostId: string | null;
  };
}

export interface CourierDispatchOptions {
  signal?: AbortSignal;
}

export interface CodexQueueSubmission {
  threadId: string;
  text: string;
}

export interface CodexRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  reportLastingSpawnFailure?: true;
}

export type CodexRunResult =
  | { status: typeof DISPATCH_STATUSES.SUBMITTED }
  | { status: typeof DISPATCH_STATUSES.NOT_SUBMITTED | typeof DISPATCH_STATUSES.UNCERTAIN; error: Error; noAnswer?: boolean; appServerStartFailed?: true; refused?: boolean; beforeWrite?: true; stopped?: boolean };

export interface SubmittedObservation {
  submitted: boolean;
  readMessage: () => NativeMessage | null | undefined;
  isCurrent: () => boolean;
  resolveRoot: () => string | undefined;
}

interface SubmittedObservationOptions {
  readSubmitted?: () => Promise<SubmittedObservation | undefined>;
}

export interface ObserveCodexOptions extends SubmittedObservationOptions {
  transcriptSearch?: TranscriptSearch;
  logger?: (line: string) => void;
  binding?: TranscriptBinding;
  marker?: string;
  timeoutMs?: number;
  root?: string;
  resolveRoot?: () => string | null | undefined;
  pollMs?: number;
  signal?: AbortSignal;
  onCursor?: (cursor: ObserverCursor) => void;
  continueUntilFinal?: boolean;
  isCurrent?: () => boolean;
}

export interface CodexObservation {
  text?: string;
  parts?: readonly string[];
  stopped?: boolean;
  cursor: ObserverCursor;
}

export interface WaitForReplyOptions extends SubmittedObservationOptions {
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  continueUntilFinal?: boolean;
  isCurrent?: () => boolean;
}

export interface WaitForReplyResult {
  text?: string | null;
  stopped?: boolean;
  cursor?: PersistedObserverCursor | null;
}

export interface ObserveOutcome {
  cursor?: PersistedObserverCursor | null;
  status?: DispatchStatus;
}

export interface ProviderObservation {
  text?: string | null;
  parts?: readonly string[];
  stopped?: boolean;
  cursor?: PersistedObserverCursor | null;
}

export interface NativeProvider {
  dispatch: (message: NativeMessage, options?: DispatchOptions) => Promise<DispatchOutcome>;
  dispatchCourier?: (envelope: CourierDispatchEnvelope, options?: CourierDispatchOptions) => Promise<DispatchOutcome>;
  observe?: (message: NativeMessage, outcome: ObserveOutcome, options?: ObserveCodexOptions) => Promise<ProviderObservation | null> | ProviderObservation | null;
}

export interface ClaudeSessionIdentity {
  file: string;
  sessionId: string;
  threadId: string;
  workspace: string;
}

export interface ClaudeMetadataRow {
  sessionId?: unknown;
  payload?: { session_id?: unknown } | null;
  entrypoint?: unknown;
  version?: unknown;
  cwd?: unknown;
}

export interface ClaudeBindingExpectation {
  nativeId: string;
  generation: number;
  endpoint: string;
  workspace: string;
}

export interface ClaudeChannelIdentity extends ClaudeSessionIdentity {
  endpoint: string;
  harness: 'claude-code';
  generation: number;
  channelReady: true;
  listenerInstanceId?: string;
  capabilities: string[];
}

export interface UnixJsonResponse {
  statusCode?: number;
  body: string;
  wrote: boolean;
  listenerInstanceId?: string;
  duplicateSuppressed?: true;
  offerAddressRefused?: true;
}

export interface NativeError extends Error {
  code?: string | number;
  wrote?: boolean;
}

export interface DispatchReport {
  status: string;
  message: NativeMessage | null | undefined;
  error?: unknown;
  // Set only when the provider's own dispatch produced a not_submitted outcome, never for a hold or a stand-in.
  attempted?: boolean;
  noAnswer?: boolean;
  appServerStartFailed?: true;
  // A listener refusal below its limit, which the follow-up tries again on a timer.
  retryRefusal?: boolean;
}
