export { observeCodexReply, readInitialCursor, waitForReply } from './native/observation';
export { readClaudeSessionIdentity, validateClaudeSessionIdentity, probeUnixSocket, probeClaudeChannel } from './native/claude-identity';
import { DISPATCH_STATUSES } from './native/contracts';
import { sleep } from './native/observation';
import { watchSubmittedRow } from './native/observation-reads';
import { caughtError, caughtMessage } from './discord/recovery-fetch';
import type {
  NativeStateExports,
  NativeProviderName,
  ObserverCursor,
  NativeMessage,
  DispatchClaim,
  NativeReplyInput,
  NativeState,
  DispatchOutcome,
  DispatchOptions,
  ObserveCodexOptions,
  ObserveOutcome,
  ProviderObservation,
  NativeProvider,
  DispatchReport
} from './native/contracts';
export { DISPATCH_STATUSES } from './native/contracts';
export type {
  NativeProviderName,
  MessageState,
  PersistedObserverCursor,
  ObserverCursor,
  NativeMessage,
  NativeBinding,
  CurrentBinding,
  DispatchClaim,
  NativeReplyInput,
  NativeState,
  NativeReplyReceipt,
  DispatchStatus,
  DispatchOutcome,
  DispatchOptions,
  CourierDispatchEnvelope,
  CourierDispatchOptions,
  CodexRunOptions,
  CodexRunResult,
  ObserveCodexOptions,
  CodexObservation,
  WaitForReplyOptions,
  WaitForReplyResult,
  ObserveOutcome,
  ProviderObservation,
  NativeProvider,
  ClaudeSessionIdentity,
  ClaudeBindingExpectation,
  ClaudeChannelIdentity,
  UnixJsonResponse,
  DispatchReport
} from './native/contracts';
export { finalText } from './native/final-answer';
export type { TranscriptPart, TranscriptItem, TranscriptPayload, TranscriptRow } from './native/final-answer';
import {
  CODEX_VALIDATION_KINDS,
  findCodexSessionFile,
  readCodexSessionIdentity,
  readCodexSessionIdentityAsync,
  sessionRoot,
  validateCodexSessionIdentity,
  validateCodexSessionIdentityAsync,
  walk,
  walkAsync
} from './native-transcript';
import {
  agentCompletionCommand,
  attachmentPrompt,
  claudeEvent,
  codexPrompt,
  courierForwardingPrompt,
  isCodexWatcherNotice,
  messageRequest,
  watcherNoticeCompletionCommand
} from './native/prompts';

export {
  CODEX_VALIDATION_KINDS,
  findCodexSessionFile,
  readCodexSessionIdentity,
  readCodexSessionIdentityAsync,
  sessionRoot,
  validateCodexSessionIdentity,
  validateCodexSessionIdentityAsync,
  walk,
  walkAsync
};

export {
  agentCompletionCommand,
  attachmentPrompt,
  claudeEvent,
  codexPrompt,
  courierForwardingPrompt,
  isCodexWatcherNotice,
  messageRequest,
  watcherNoticeCompletionCommand
};

const { MESSAGE_STATES, PROVIDERS, AuthorizationError, BindingError, StaleGenerationError, StateCorruptError } = require('../src/state') as NativeStateExports;
const { readStoreVersion } = require('../src/state/read-version') as {
  readStoreVersion: (db: NativeState['db']) => symbol | undefined;
};
const { MESSAGE_SET_ASIDE, readMessageForWork } = require('../src/state/unreadable-message') as {
  MESSAGE_SET_ASIDE: string;
  readMessageForWork: (state: NativeState, id: string, options: { logger?: ObserveCodexOptions['logger'] }) => { setAside?: boolean };
};
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff') as {
  HANDOFF_INITIAL_DELAY_MS: number;
  HANDOFF_MAX_DELAY_MS: number;
};

export { runCodex, CodexProvider } from './native/codex-provider';
export { postUnixJson, ClaudeProvider } from './native/claude-provider';

export async function observeSubmitted(
  state: NativeState,
  message: NativeMessage,
  provider: NativeProvider,
  options: ObserveCodexOptions = {}
): Promise<DispatchReport> {
  if (message.state === MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST) {
    return { status: message.state, message: state.getMessage(message.id) };
  }
  if (!provider?.observe) {
    const unavailable = state.markObservationUnavailable(message.id, 'native observer is unavailable');
    return { status: unavailable?.state || message.state, message: unavailable || state.getMessage(message.id) };
  }
  const marker = `[[discord-surface:${message.id}]]`;
  const outcome: ObserveOutcome = { cursor: message.observerCursor };
  let observedCursor: ObserverCursor | null = null;
  let reply: ProviderObservation | null = null;
  let snapshot: ReturnType<typeof loadOwner>;
  function loadOwner(version?: symbol) {
    const currentMessage = state.getMessage(message.id);
    let checked = false;
    let check: ReturnType<NonNullable<NativeState['currentMessageBinding']>>;
    return {
      version,
      currentMessage,
      get check() {
        if (!checked) {
          check = currentMessage && state.currentMessageBinding?.(currentMessage);
          checked = true;
        }
        return check;
      }
    };
  }
  const readOwner = (observedVersion?: symbol) => {
    let version = observedVersion;
    if (version === undefined) {
      try { version = readStoreVersion(state.db); } catch {}
    }
    if (version !== undefined && snapshot?.version === version) return snapshot;
    snapshot = loadOwner(version);
    return snapshot;
  };
  const isCurrent = (version?: symbol) => {
    try {
      const { currentMessage, check } = readOwner(version);
      if (!currentMessage || currentMessage.state !== MESSAGE_STATES.SUBMITTED) return false;
      if (!check) return false;
      return check.current && currentMessage.provider === message.provider && currentMessage.nativeId === message.nativeId && currentMessage.generation === message.generation;
    } catch {
      return false;
    }
  };
  let watched: ReturnType<typeof watchSubmittedRow>;
  const readSubmitted = async () => {
    watched ??= watchSubmittedRow(state, message.id, options.signal);
    const row = await watched?.read();
    if (!row) return undefined;
    return {
      submitted: row.submitted,
      readMessage: () => readOwner(row.version).currentMessage,
      isCurrent: () => isCurrent(row.version),
      resolveRoot: () => readOwner(row.version).check?.binding?.sessionRoot || undefined
    };
  };
  try {
    try {
      reply = await provider.observe(providerMessageForBinding(state, message), outcome, {
        ...options,
        isCurrent: () => isCurrent(),
        resolveRoot: () => readOwner().check?.binding?.sessionRoot || undefined,
        readSubmitted,
        onCursor: cursor => { observedCursor = cursor; }
      });
    } catch (caught) {
      const error = caughtError(caught);
      state.markObservationUnavailable(message.id, error);
      return { status: state.getMessage(message.id)?.state || message.state, message: state.getMessage(message.id), error };
    }
    if (reply && typeof reply.text === 'string') {
      try {
        const nativeReply: NativeReplyInput = { provider: message.provider, messageId: message.id, nativeId: message.nativeId, generation: message.generation, text: reply.text };
        if (reply.parts) nativeReply.parts = reply.parts;
        state.recordNativeReply(nativeReply);
        const cursor = reply.cursor || observedCursor;
        if (cursor) state.setObserverCursor(message.id, cursor, marker);
      } catch (error) {
        return { status: 'stale-reply', message: state.getMessage(message.id), error: caughtError(error) };
      }
    } else if (reply?.cursor || observedCursor) {
      const cursor = reply?.cursor || observedCursor;
      if (cursor) state.setObserverCursor(message.id, cursor, marker);
    } else if (!reply?.stopped) {
      state.markObservationUnavailable(message.id, 'native reply was not observed before the bounded window');
    }
    return { status: state.getMessage(message.id)?.state || message.state, message: state.getMessage(message.id) };
  } catch (error) {
    if (error instanceof StateCorruptError && readMessageForWork(state, message.id, { logger: options.logger }).setAside) {
      return { status: MESSAGE_SET_ASIDE, message: null };
    }
    throw error;
  } finally { watched?.close(); }
}

function providerMessageForBinding(state: NativeState, message: NativeMessage): NativeMessage {
  if (typeof state?.currentMessageBinding !== 'function') return message;
  try {
    const binding = state.currentMessageBinding(message)?.binding;
    if (!binding || binding.sessionRoot == null) return message;
    return { ...message, sessionRoot: binding.sessionRoot };
  } catch {
    return message;
  }
}

function assertCurrentCodexDispatch(state: NativeState, message: NativeMessage): void {
  if (message.provider === 'codex' && state.currentMessageBinding) {
    const check = state.currentMessageBinding(message);
    if (!check?.current || check.ready === false || (check.binding?.sessionRoot || null) !== (message.sessionRoot || null)) {
      throw new BindingError('Codex binding changed while preparing the transcript cursor');
    }
    if (state.getMessage(message.id)?.state !== MESSAGE_STATES.DISPATCHING || state.hasCourierForwardClaim?.(message.id)) {
      throw new BindingError('Codex dispatch custody changed while preparing the transcript cursor');
    }
  }
}

function isDispatchOutcome(value: unknown): value is DispatchOutcome {
  const status = value && typeof value === 'object' ? (value as { status?: unknown }).status : undefined;
  return typeof status === 'string' && (Object.values(DISPATCH_STATUSES) as readonly string[]).includes(status);
}

export async function dispatchAndObserve(
  state: NativeState,
  messageId: string,
  providers: Partial<Record<NativeProviderName, NativeProvider>>,
  options: ObserveCodexOptions & {
    stopSignal?: AbortSignal;
    repeatOffer?: boolean;
    stopping?: () => boolean;
    dispatch?: (message: NativeMessage, provider: NativeProvider, options: DispatchOptions) => Promise<DispatchOutcome>;
    onProviderDispatch?: () => void;
    onDispatchOutcome?: (outcome: unknown) => void;
    onNativeUnavailable?: (message: NativeMessage, error: unknown, outcome: DispatchOutcome) => void;
    onSubmitted?: (message: NativeMessage | null | undefined, listenerInstanceId?: string) => void;
    logger?: (line: string) => void;
  } = {}
): Promise<DispatchReport> {
  let refusalLogged = false;
  const logRefusal = (error: unknown) => { refusalLogged ||= logFinalRefusal(messageId, error, options.logger); };
  const reportOutcome = (outcome: DispatchReport): DispatchReport => {
    logRefusal(outcome.error);
    try { options.onDispatchOutcome?.(outcome); } catch {}
    return outcome;
  };
  // A refused write can end the dispatch before any report, so it is logged as it leaves.
  const logRefused = <T>(stored: T | Promise<T>): T | Promise<T> => stored instanceof Promise
    ? stored.catch((error: unknown) => { logRefusal(error); throw error; })
    : stored;
  let claimed: DispatchClaim;
  try {
    const claim = logRefused(untilStored(() => state.claimDispatch(messageId, options.logger), options));
    claimed = claim instanceof Promise ? await claim : claim;
  } catch (error) {
    return reportOutcome({ status: 'rejected', message: state.getMessage(messageId), error: caughtError(error) });
  }
  if (!claimed.claimed) return reportOutcome({ status: claimed.reason || claimed.message?.state || 'ignored', message: claimed.message });
  const message = claimed.message as NativeMessage;
  const markUncertain = (error: unknown): DispatchReport | Promise<DispatchReport> => {
    const report = (marked: NativeMessage | null | undefined) => reportOutcome({ status: DISPATCH_STATUSES.UNCERTAIN, message: marked, error });
    const stored = logRefused(untilStored(() => state.markUncertain(message.id, error), options));
    return stored instanceof Promise ? stored.then(report) : report(stored);
  };
  const provider = providers[message.provider];
  if (!provider) return markUncertain(new Error(`provider is not configured: ${message.provider}`));
  const marker = `[[discord-surface:${message.id}]]`;
  let outcome: unknown;
  let attempted = false;
  let usedCustomDispatch = false;
  try {
    const dispatchMessage = providerMessageForBinding(state, message);
    const assertCurrent = () => {
      if (options.stopping?.() || options.stopSignal?.aborted) throw new BindingError('native dispatch stopped');
      assertCurrentCodexDispatch(state, dispatchMessage);
    };
    const checkedCursor = (cursor: ObserverCursor) => {
      if (message.provider === 'codex') assertCurrent();
      return cursor;
    };
    const dispatchOptions = {
      signal: options.signal,
      stopSignal: options.stopSignal,
      transcriptSearch: options.transcriptSearch,
      assertCurrent,
      ...(options.repeatOffer ? { repeatOffer: true } : {}),
      onCursor: (cursor: ObserverCursor) => untilStored(() => state.setObserverCursor(
        message.id, checkedCursor(cursor), marker
      ), options)
    };
    if (options.dispatch) {
      usedCustomDispatch = true;
      outcome = await options.dispatch(dispatchMessage, provider, dispatchOptions);
    } else if (isCodexWatcherNotice(dispatchMessage)) {
      outcome = {
        status: DISPATCH_STATUSES.NOT_SUBMITTED,
        error: new Error('Codex watcher notice requires a matching courier route')
      };
    } else {
      attempted = true;
      options.onProviderDispatch?.();
      outcome = await provider.dispatch(dispatchMessage, dispatchOptions);
    }
  } catch (caught) {
    return markUncertain(caughtError(caught));
  }
  if (!isDispatchOutcome(outcome)) return markUncertain(new Error('native dispatcher returned an invalid outcome'));
  const { error, cursor } = outcome;
  if (outcome.status === DISPATCH_STATUSES.NOT_SUBMITTED) {
    try { options.onNativeUnavailable?.(message, error, outcome); } catch {}
    // Only the provider's own dispatch can refuse: a hold or a stand-in outcome leaves the message for a later attempt.
    // A stopping Gateway sends no notice, so a refusal then leaves the message for the next start to try.
    const counted = outcome.refusal !== undefined;
    const refused = outcome.refused === true || (outcome.refusal !== undefined && refusalsExhausted(state, message.id, outcome.refusal));
    const unwrittenResend = claimed.refusedDispatchResend && (outcome.beforeWrite === true ||
      (!usedCustomDispatch && outcome.refused !== true && !counted && outcome.offerAddressRefused !== true));
    const failed = attempted && refused && !unwrittenResend && options.stopping?.() !== true;
    const refusal = claimed.claimReceiptId !== undefined && (unwrittenResend || (attempted && (outcome.refused === true || counted)))
      ? { claimReceiptId: claimed.claimReceiptId, logger: options.logger, ...(unwrittenResend ? { unwrittenResend } : {}) }
      : undefined;
    const stored = logRefused(failed
      ? untilStored(() => state.markDispatchFailed(message.id, error, refusal), options)
      : untilStored(() => state.markNotSubmitted(message.id, error, refusal), options));
    const marked = stored instanceof Promise ? await stored : stored;
    return reportOutcome({
      status: DISPATCH_STATUSES.NOT_SUBMITTED,
      message: marked,
      error,
      ...(attempted ? {
        attempted, noAnswer: outcome.noAnswer === true,
        ...(outcome.appServerStartFailed === true ? { appServerStartFailed: true } : {}),
        ...(counted && !failed ? { retryRefusal: true } : {})
      } : {})
    });
  }
  if (outcome.status === DISPATCH_STATUSES.UNCERTAIN) return markUncertain(error);
  const stored = logRefused(untilStored(() => state.markSubmitted(message.id, cursor || null, marker, outcome.listenerInstanceId), options));
  const submitted = stored instanceof Promise ? await stored : stored;
  reportOutcome({ status: DISPATCH_STATUSES.SUBMITTED, message: submitted });
  try { options.onSubmitted?.(submitted, outcome.listenerInstanceId); } catch {}
  const observation = await observeSubmitted(state, submitted as NativeMessage, provider, options);
  return observation;
}

// The refusal in hand plus the ones stored for the message. A count that cannot be read leaves the message for a later try.
function refusalsExhausted(state: NativeState, messageId: string, { status, limit }: { status: number; limit: number }): boolean {
  try {
    return (state.countListenerRefusals?.(messageId, status) ?? 0) + 1 >= limit;
  } catch {
    return false;
  }
}

// A refused message keeps holding its session, so this line is how an operator learns which message and why.
function logFinalRefusal(messageId: string, error: unknown, logger: ((line: string) => void) | undefined): boolean {
  if (typeof error !== 'object' || error === null || !refusedWrites.has(error)) return false;
  try { logger?.(`dispatch of message ${messageId} ended on a store refusal: ${caughtMessage(error)}`); } catch {}
  return true;
}

// A provider raises the same error classes for its own refusals, so only a write's refusal is marked here.
const refusedWrites = new WeakSet<object>();

function refusedWrite(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) refusedWrites.add(error);
  return error;
}

type StoreRetryOptions = { signal?: AbortSignal; stopSignal?: AbortSignal };

// Only this run knows what its claim, cursor or outcome write was for, so a store call here that fails is tried again until
// it lands or the run stops, and the session stays held on the message meanwhile. A refusal of the message itself is final.
// A call that succeeds returns at once, so a run whose store works keeps the timing it had.
export function untilStored<T>(call: () => T, options: StoreRetryOptions): T | Promise<T> {
  try {
    return call();
  } catch (error) {
    return storeAgain(call, error, options);
  }
}

async function storeAgain<T>(call: () => T, failure: unknown, options: StoreRetryOptions): Promise<T> {
  if (refusedByState(failure)) throw refusedWrite(failure);
  const stopped = AbortSignal.any([options.signal, options.stopSignal].filter(signal => signal !== undefined));
  for (let delay = HANDOFF_INITIAL_DELAY_MS; ; delay = Math.min(delay * 2, HANDOFF_MAX_DELAY_MS)) {
    await sleep(delay, stopped);
    if (stopped.aborted) throw failure;
    try {
      return call();
    } catch (error) {
      if (refusedByState(error)) throw refusedWrite(error);
    }
  }
}

// Primary SQLite result codes a retry can clear; every other SQLite error fails the same way on every try. CANTOPEN is
// the journal open failing while file descriptors run out, SCHEMA another connection's migration between prepare and run.
const RECOVERABLE_SQLITE_CODES = Object.freeze({ BUSY: 5, LOCKED: 6, NOMEM: 7, READONLY: 8, IOERR: 10, FULL: 13, CANTOPEN: 14, SCHEMA: 17 } as const);

function refusedByState(error: unknown): boolean {
  return error instanceof BindingError || error instanceof AuthorizationError || error instanceof StaleGenerationError ||
    error instanceof StateCorruptError || finalSqliteError(error);
}

function finalSqliteError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, errcode } = error as { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' &&
    !(typeof errcode === 'number' && (Object.values(RECOVERABLE_SQLITE_CODES) as number[]).includes(errcode & 0xff));
}
