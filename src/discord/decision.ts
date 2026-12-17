import { PROVIDERS, type AgentProvider } from '../agent-message';
import {
  decisionTransportFailure, decodeDecisionCustomId,
  parseComponentInteraction,
  sendComponentCallback,
  sendInteractionCallback,
  type InteractionCallbackResult,
  type InteractionFetch,
  type ParsedComponentInteraction
} from '../discord-interaction';
import {
  CANONICAL_OPERATIONS,
  CANONICAL_RUN_STATUSES,
  resolveCanonicalRoute,
  runCanonicalOperation,
  type CanonicalOperationResult,
  type CanonicalRoute
} from '../decision-canonical';
import { QuestionModuleChangedError } from '../decision-canonical/module-loader';
import {
  DECISION_NATIVE_OUTCOMES,
  DECISION_REASONS,
  DECISION_STATES,
  DECISION_TRANSPORT_OUTCOMES,
  DECISION_WINNER_SOURCES,
  type DecisionBinding,
  type DecisionBindingInput,
  type DecisionCanonicalResult,
  type DecisionClick,
  type DecisionReason,
  type DecisionPresentation,
  type DecisionTransportOutcome
} from '../state/decision';
import { PENDING_STATES, owesDeletedAnswer } from '../state/decision/reducer';
import type { DecisionAnswerAttempt, DecisionRecoveryClicks } from '../state/decision/types';
import {
  decisionAnswerWindowEnded, decisionFailureLocation, decisionFailureText, type DeletedAnswerFailureReport, type DeletedAnswerRetirement
} from '../state/decision/deleted-answer-failures';
import { activeBindingMatches } from '../state/interaction/origin';
import { THREAD_STATES, type ThreadEnrollment } from '../state/thread-enrollment';
import type { Readiness } from '../topic';
import type { createDeletedAnswerAttempts } from './deleted-answer-attempts';
import { caughtError, isRetryableThreadBoundary } from './recovery-fetch';

export { createDeletedAnswerAttempts } from './deleted-answer-attempts';

const { MESSAGE_STATES } = require('../../src/state') as {
  MESSAGE_STATES: Readonly<{ ACCEPTED: string; REPLY_FAILED: string }>;
};
const { printedCommand } = require('../../src/cli/printed-command') as { printedCommand(command: string): string };

export interface DecisionMessage {
  id: string;
  guildId: string;
  channelId: string;
  provider: string;
  nativeId: string;
  workspace: string;
  generation: number;
  state: string;
  decisionResult?: unknown;
}

export interface DecisionConsumerState {
  getBinding(channelId: string): DecisionBinding | null;
  getMessageRoute(channelId: string): {
    binding: DecisionBinding;
    ready?: boolean;
    enrollment?: ThreadEnrollment | null;
  } | null;
  getDecisionPresentation(presentationId: string): DecisionPresentation | null;
  admitDecisionClickAndBeginCallback(input: {
    interactionId: string;
    presentationId: string;
    selectedKey: string;
    actorId: string;
    guildId: string;
    channelId: string;
    messageId: string;
    binding: DecisionBindingInput;
  }): {
    accepted: boolean;
    duplicate?: boolean;
    continuing?: boolean;
    reason?: DecisionReason;
    click: DecisionClick | null;
  };
  getDecisionClick(interactionId: string): DecisionClick | null;
  hasEndedDecisionAnswer?(interactionId: string): boolean;
  decisionAnswerFailureWasSuperseded?(interactionId: string): boolean;
  recordDecisionCallbackOutcome(interactionId: string, outcome: DecisionTransportOutcome): unknown;
  importDecisionWinner(interactionId: string, result: DecisionCanonicalResult): {
    accepted: boolean;
    duplicate?: boolean;
    reason?: DecisionReason;
    click: DecisionClick | null;
    recordedFailureLine?: string;
  };
  recordDecisionProjectionOutcome(interactionId: string, outcome: DecisionTransportOutcome, reason?: string): unknown;
  getMessage(messageId: string): DecisionMessage | null;
  listDecisionPendingWork(): DecisionClick[];
  listDecisionAnswersFromRetiredThreads?(): DecisionClick[];
  decisionRecoveryWork?(channelIds: Set<string> | null, retiredOnly: boolean, retryHas?: (id: string) => boolean): DecisionRecoveryClicks;
  recordDeletedAnswerFailure?(answer: DecisionAnswerAttempt, error: unknown, now: number): DeletedAnswerFailureReport;
  endDeletedAnswerRecovery?(click: DecisionClick, now: number): DeletedAnswerRetirement | null;
  endExpiredDecisionAnswer?(click: DecisionClick, now: number): DeletedAnswerRetirement | null;
  retireDeletedAnswerFailures?(channelId?: string, onUnreadableNotice?: () => void,
    inFlight?: (id: string) => boolean): DeletedAnswerRetirement[];
}

export interface DecisionProjectionInput {
  click: DecisionClick;
  presentation: DecisionPresentation;
  answer: string;
}

export interface DecisionConsumerOptions {
  state: DecisionConsumerState;
  interactionFetch?: InteractionFetch;
  callbackTimeoutMs?: number;
  decisionAttemptTimeoutMs?: number;
  waitForDecisionOperation?<T>(work: () => Promise<T>, timeoutMs: number, abort: () => void, timeoutError: Error): Promise<T>;
  waitForDispatch?: (channelId: string, signal?: AbortSignal) => Promise<boolean>;
  processAccepted?: (message: DecisionMessage, signal?: AbortSignal, options?: Record<string, unknown>) => Promise<unknown>;
  onReplyFailed?: (message: DecisionMessage) => void;
  project?: (input: DecisionProjectionInput, signal?: AbortSignal) => Promise<unknown>;
  resolveRoute?: typeof resolveCanonicalRoute;
  runCanonical?: typeof runCanonicalOperation;
  now?: () => number;
  logger?: (line: string) => void;
  deletedAnswerAttempts?: ReturnType<typeof createDeletedAnswerAttempts>;
  deletedAnswerRetry?: {
    has?(interactionId: string): boolean;
    ready(interactionId: string): boolean;
    paused(interactionId: string): void;
    bindingReady(interactionId: string): boolean;
    failed(interactionId: string, live: boolean): void;
    forget(interactionId: string): void;
    retain(ids: Set<string>): void;
  };
}

export interface DecisionClickTiming {
  clickAt: number | null;
  handlerAt: number;
  admittedAt: number | null;
  callbackAt: number | null;
}

export interface DecisionConsumerResult {
  handled: true;
  accepted: boolean;
  duplicate?: boolean;
  continuing?: boolean;
  reason?: DecisionReason;
  click?: DecisionClick | null;
  callback?: InteractionCallbackResult;
  canonical?: DecisionCanonicalResult | null;
  message?: DecisionMessage | null;
  native?: unknown;
  timing?: DecisionClickTiming;
}

interface CanonicalPayload {
  [key: string]: unknown;
}

interface CanonicalWinner {
  source: string;
  materialized: boolean;
}

interface CanonicalRead {
  source: 'current' | 'history';
  reference: string;
  answer: string;
}

const DECISION_ANSWER_LIMIT = 10000;
const DECISION_REFERENCE_LIMIT = 512;

// Thread states that refuse plain messages at intake refuse clicks too, except an outage the thread recovers from by itself.
function threadClickRefusal(enrollment: ThreadEnrollment | null | undefined): DecisionReason | null {
  if (!enrollment || isRetryableThreadBoundary(enrollment)) return null;
  if (enrollment.state === THREAD_STATES.GAP) return DECISION_REASONS.THREAD_GAP;
  return enrollment.state === THREAD_STATES.UNAVAILABLE ? DECISION_REASONS.THREAD_UNAVAILABLE : null;
}

function threadRefusalReply(reason: DecisionReason, threadId: string): string {
  const recover = `\`${printedCommand(`recover --intake-channel-id ${threadId}`)}\``;
  return reason === DECISION_REASONS.THREAD_GAP
    ? `Not recorded: this thread's history has a gap. Recover it with ${recover}, then click again.`
    : `Not recorded: this thread is locked or out of reach. Unlock it or restore access, recover it with ${recover}, then click again.`;
}

function record(value: unknown): CanonicalPayload | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as CanonicalPayload
    : null;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000\u007f]/.test(value);
}

function provider(value: unknown): value is AgentProvider {
  return Object.values(PROVIDERS).includes(value as AgentProvider);
}

function bindingInput(value: DecisionBinding | null): DecisionBindingInput | null {
  if (!value || value.active !== true || value.readiness !== 'ready' || !provider(value.provider)) return null;
  return { ...value, provider: value.provider, readiness: value.readiness as Readiness };
}

function transportOutcome(value: unknown): DecisionTransportOutcome {
  return Object.values(DECISION_TRANSPORT_OUTCOMES).includes(value as DecisionTransportOutcome)
    ? value as DecisionTransportOutcome
    : DECISION_TRANSPORT_OUTCOMES.UNKNOWN;
}

function canonicalReference(value: unknown, qid: string, generation: string): string | null {
  const candidate = record(value);
  const evidenceName = candidate?.evidence_name;
  if (!text(evidenceName, 256) || candidate?.qid !== qid || candidate?.question_generation !== generation) return null;
  const serialized = JSON.stringify({ qid, question_generation: generation, evidence_name: evidenceName });
  return serialized.length <= DECISION_REFERENCE_LIMIT ? serialized : null;
}

function routeEnvironment(route: DecisionPresentation['canonicalRoute']): NodeJS.ProcessEnv | null {
  if (!route || !text(route.executable, 4096) || !text(route.stateRoot, 4096) || !text(route.telegramRoot, 4096)) return null;
  return { TELEGRAM_ROOT: route.telegramRoot, TG_CANONICAL_STATE_ROOT: undefined };
}

function routeMatchesSaved(route: CanonicalRoute, saved: NonNullable<DecisionPresentation['canonicalRoute']>): boolean {
  return route.replay.executable === saved.executable && route.replay.stateRoot === saved.stateRoot &&
    route.replay.telegramRoot === saved.telegramRoot;
}

function canonicalWinner(payload: CanonicalPayload): CanonicalWinner | null {
  const winner = record(payload.winner);
  if (!winner || typeof winner.source !== 'string' || typeof winner.materialized !== 'boolean') return null;
  return { source: winner.source, materialized: winner.materialized };
}

function safeMessage(state: DecisionConsumerState, messageId: string): DecisionMessage | null {
  try { return state.getMessage(messageId); } catch { return null; }
}

function validatedRead(payload: CanonicalPayload, presentation: DecisionPresentation): CanonicalRead | null {
  if (payload.ok !== true || payload.operation !== CANONICAL_OPERATIONS.READ ||
    payload.qid !== presentation.qid || payload.question_generation !== presentation.questionGeneration) return null;
  const source = payload.source === DECISION_WINNER_SOURCES.CURRENT
    ? DECISION_WINNER_SOURCES.CURRENT
    : payload.source === DECISION_WINNER_SOURCES.HISTORY
      ? DECISION_WINNER_SOURCES.HISTORY
      : null;
  if (!source) return null;
  const reference = canonicalReference({
    qid: payload.qid,
    question_generation: payload.question_generation,
    evidence_name: payload.evidence_name
  }, presentation.qid, presentation.questionGeneration);
  const answerRecord = record(payload.answer);
  const answer = answerRecord?.answer;
  if (!reference || !text(answer, DECISION_ANSWER_LIMIT) || answerRecord?.qid !== presentation.qid ||
    answerRecord?.question_generation !== presentation.questionGeneration || answerRecord?.target !== presentation.target) return null;
  return { source, reference, answer };
}

function invalidResult(reason: DecisionReason = DECISION_REASONS.INVALID_DECISION_INTERACTION): DecisionConsumerResult {
  return { handled: true, accepted: false, reason };
}

// Offsets run from the click's own timestamp, the clock Discord's 3-second reply limit uses.
function timingLine(interactionId: string, timing: DecisionClickTiming, callback?: InteractionCallbackResult, refusal?: string): string {
  const origin = timing.clickAt ?? timing.handlerAt;
  const offset = (mark: number | null) => mark === null ? '-' : `+${mark - origin}ms`;
  const clicked = timing.clickAt === null ? 'at an unknown time (offsets from handler start)' : new Date(timing.clickAt).toISOString();
  const outcome = callback
    ? [callback.outcome, callback.statusCode, callback.reason && `(${callback.reason})`, refusal && `refused (${refusal})`].filter(Boolean).join(' ')
    : `not attempted${refusal ? ` (${refusal})` : ''}`;
  return `decision click ${interactionId} clicked ${clicked}: handler ${offset(timing.handlerAt)}, ` +
    `admission ${offset(timing.admittedAt)}, callback ${offset(timing.callbackAt)} ${outcome}`;
}

export function parseDecisionComponent(input: unknown, expectedApplicationId: string | null = null): ParsedComponentInteraction | null {
  return parseComponentInteraction(input, expectedApplicationId);
}

const DECISION_ATTEMPT_TIMEOUT_MS = 30_000;

export function createDecisionConsumer(options: DecisionConsumerOptions) {
  const state = options.state;
  const interactionFetch = options.interactionFetch;
  const callbackTimeoutMs = options.callbackTimeoutMs;
  const attemptTimeoutMs = options.decisionAttemptTimeoutMs ?? DECISION_ATTEMPT_TIMEOUT_MS;
  const attemptSeconds = attemptTimeoutMs / 1000;
  const resolveRoute = options.resolveRoute || resolveCanonicalRoute;
  const runCanonical = options.runCanonical || runCanonicalOperation;
  const now = options.now || (() => Date.now());
  const retry = options.deletedAnswerRetry;

  function withDecisionDeadline<T>(signal: AbortSignal | undefined, timeout: Error,
    work: (phaseSignal?: AbortSignal) => Promise<T>): Promise<T> {
    if (!options.waitForDecisionOperation) return work(signal);
    const controller = new AbortController();
    const phaseSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    return options.waitForDecisionOperation(() => work(phaseSignal), attemptTimeoutMs, () => controller.abort(), timeout);
  }

  function log(line: string): void {
    try { options.logger?.(line); } catch {}
  }

  function logTiming(interactionId: string, timing: DecisionClickTiming, callback?: InteractionCallbackResult, refusal?: string): void {
    log(timingLine(interactionId, timing, callback, refusal));
  }

  function refused(parsed: ParsedComponentInteraction, timing: DecisionClickTiming, result: DecisionConsumerResult,
    callback?: InteractionCallbackResult): DecisionConsumerResult {
    logTiming(parsed.id, timing, callback, result.reason);
    return { ...result, ...(callback ? { callback } : {}), timing };
  }

  async function routeFor(presentation: DecisionPresentation, signal?: AbortSignal): Promise<CanonicalRoute | null> {
    const saved = presentation.canonicalRoute;
    const environment = routeEnvironment(saved);
    if (!saved || !environment) return null;
    const route = await resolveRoute({ executable: saved.executable, stateRoot: saved.stateRoot, environment, signal });
    return routeMatchesSaved(route, saved) ? route : null;
  }

  async function settleAndRead(click: DecisionClick, presentation: DecisionPresentation, signal?: AbortSignal, readOnly = false):
  Promise<{ click: DecisionClick; failure?: string; recordedFailureLine?: string; winner?: CanonicalRead }> {
    function attemptEnded() {
      return signal?.aborted || !activeBindingMatches(state.getBinding(click.binding.channelId), click.binding);
    }
    let current = click;
    const unfinished = (failure?: string) => ({ click: current, failure });
    if (signal?.aborted) return unfinished();
    const route = await routeFor(presentation, signal);
    if (attemptEnded()) return unfinished();
    if (!route) return unfinished('The answer store route does not match the saved route. Restore the saved route.');
    if (!readOnly && (!current.canonical || current.canonical.source === DECISION_WINNER_SOURCES.CLAIM)) {
      const settle = await runCanonical(route, CANONICAL_OPERATIONS.SETTLE, {
        qid: presentation.qid,
        generation: presentation.questionGeneration,
        target: presentation.target,
        selected: current.selectedKey,
        provenance: `discord:${current.interactionId}`
      }, { signal, environment: route.replay.environment });
      if (attemptEnded()) return unfinished();
      if (settle.status === CANONICAL_RUN_STATUSES.UNKNOWN) throw settle.error ?? new Error('canonical settle failed');
      if (settle.status !== CANONICAL_RUN_STATUSES.COMPLETE || settle.payload?.ok !== true) {
        return unfinished('The answer store refused settlement. Check that the saved question can accept this answer.');
      }
      const winner = canonicalWinner(settle.payload);
      const reference = canonicalReference(settle.payload.canonical_reference, presentation.qid, presentation.questionGeneration);
      if (winner?.source === DECISION_WINNER_SOURCES.CLAIM && winner?.materialized === false && reference && !current.canonical) {
        const claim = state.importDecisionWinner(current.interactionId, {
          qid: presentation.qid,
          questionGeneration: presentation.questionGeneration,
          target: presentation.target,
          source: DECISION_WINNER_SOURCES.CLAIM,
          materialized: false,
          reference
        });
        if (!claim.accepted && !claim.duplicate) return unfinished(`Could not save the answer claim (${claim.reason}). Check the saved question identity.`);
        current = state.getDecisionClick(current.interactionId) || current;
      }
    }
    const read = await runCanonical(route, CANONICAL_OPERATIONS.READ, {
      qid: presentation.qid,
      generation: presentation.questionGeneration
    }, { signal, environment: route.replay.environment });
    if (attemptEnded()) return unfinished();
    if (read.status === CANONICAL_RUN_STATUSES.UNKNOWN) throw read.error ?? new Error('canonical read failed');
    if (read.status !== CANONICAL_RUN_STATUSES.COMPLETE || read.payload?.ok !== true) {
      return unfinished('The answer store did not return a valid answer. Check its record for the saved question.');
    }
    const winner = validatedRead(read.payload, presentation);
    if (!winner) return unfinished('The answer store returned an invalid answer. Check its record for the saved question and generation.');
    return readOnly ? { click: current, winner } : importRead(current, presentation, winner);
  }

  function importRead(click: DecisionClick, presentation: DecisionPresentation, winner: CanonicalRead) {
    const imported = state.importDecisionWinner(click.interactionId, {
      qid: presentation.qid,
      questionGeneration: presentation.questionGeneration,
      target: presentation.target,
      source: winner.source,
      materialized: true,
      reference: winner.reference,
      answer: winner.answer
    });
    if (!imported.accepted && !imported.duplicate) {
      return { click, failure: `Could not save the answer (${imported.reason}). Check the saved question identity.` };
    }
    return { click: imported.click ?? click, recordedFailureLine: imported.recordedFailureLine };
  }

  async function project(click: DecisionClick, presentation: DecisionPresentation, signal?: AbortSignal): Promise<void> {
    const answer = click.canonical?.answer;
    if (click.projectionOutcome || !click.canonical?.materialized || !answer) return;
    const projectMessage = options.project;
    if (typeof projectMessage !== 'function') {
      state.recordDecisionProjectionOutcome(click.interactionId, DECISION_TRANSPORT_OUTCOMES.NOT_SENT, 'Discord decision edit is unavailable');
      return;
    }
    try {
      const timeout = Object.assign(new Error(`The question message edit did not finish within ${attemptSeconds} seconds and may still appear.`),
        { outcome: DECISION_TRANSPORT_OUTCOMES.UNKNOWN });
      await withDecisionDeadline(signal, timeout,
        phaseSignal => projectMessage.call(options, { click, presentation, answer }, phaseSignal));
      state.recordDecisionProjectionOutcome(click.interactionId, DECISION_TRANSPORT_OUTCOMES.SENT);
    } catch (error) {
      const failure = decisionTransportFailure(error);
      state.recordDecisionProjectionOutcome(click.interactionId, transportOutcome(failure.outcome), failure.reason);
    }
  }

  async function native(click: DecisionClick, signal?: AbortSignal, launchRelease?: Set<string> | null): Promise<unknown> {
    const message = safeMessage(state, click.interactionId);
    if (message?.state === MESSAGE_STATES.REPLY_FAILED) {
      if (!signal?.aborted) options.onReplyFailed?.(message);
      return message;
    }
    if (!message || !options.processAccepted || click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.SUBMITTED ||
      (click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.NOT_SUBMITTED && message.state !== MESSAGE_STATES.ACCEPTED) ||
      click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.REJECTED) return message;
    // The message transitions that end the hand-off write the click's outcome, whichever pass delivered the answer.
    return options.processAccepted(message, signal, { continueUntilFinal: false, awaitDispatchOutcome: true, ...(launchRelease ? { launchRelease } : {}) });
  }

  function forgetAnswerRetry(id: string) {
    options.deletedAnswerAttempts?.forget(id);
    retry?.forget(id);
  }

  function canExpire(click: DecisionClick, at: number): boolean {
    return Boolean(state.endExpiredDecisionAnswer) && owesDeletedAnswer(click) && decisionAnswerWindowEnded(click.interactionId, at);
  }

  async function expireOwedAnswer({ click, presentation }: DecisionAnswerAttempt, at: number,
    signal?: AbortSignal): Promise<DecisionConsumerResult> {
    const id = click.interactionId;
    const expired = invalidResult(DECISION_REASONS.CANONICAL_RESULT_CONFLICT);
    if (signal?.aborted || state.hasEndedDecisionAnswer?.(id)) return expired;
    if (presentation && !state.decisionAnswerFailureWasSuperseded?.(id)) {
      let read;
      try {
        if (activeBindingMatches(state.getBinding(click.binding.channelId), click.binding)) {
          const timeout = new Error(`The final answer store read did not finish within ${attemptSeconds} seconds.`);
          read = await withDecisionDeadline(signal, timeout, phaseSignal => settleAndRead(click, presentation, phaseSignal, true));
        }
      } catch {
        // An unreadable store ends the click under the same rule as an empty store.
      }
      if (read?.winner && !signal?.aborted && activeBindingMatches(state.getBinding(click.binding.channelId), click.binding)) {
        const imported = importRead(click, presentation, read.winner);
        if (imported.failure) throw new Error(imported.failure);
        return finishRecordedAnswer(imported.click, presentation, imported.recordedFailureLine, signal);
      }
    }
    if (!signal?.aborted) {
      const retirement = state.endExpiredDecisionAnswer?.(click, Math.max(at, now()));
      if (retirement) log(retirement.line);
      forgetAnswerRetry(id);
    }
    return expired;
  }

  function recordFailedAnswer(answer: DecisionAnswerAttempt, failure: unknown, at: number, signal?: AbortSignal): boolean {
    if (signal?.aborted) return false;
    const { click, threadDeletedAt } = answer;
    const id = click.interactionId;
    const live = threadDeletedAt === null;
    try {
      const report = state.recordDeletedAnswerFailure?.(answer, failure, at);
      if (report?.line) log(report.line);
      if (report?.retirement) log(report.retirement.line);
      if (report?.owed === false) {
        forgetAnswerRetry(id);
        return Boolean(report.retirement);
      }
      if (report?.owed) {
        retry?.failed(id, live);
        return true;
      }
    } catch (error) {
      const location = decisionFailureLocation({ threadId: click.channelId, parentChannelId: click.binding.channelId, threadDeletedAt });
      log(`Decision click ${id} in ${location}: could not save its failed try: ${decisionFailureText(error)}`);
    }
    retry?.failed(id, live);
    return false;
  }

  async function continueClick(answer: DecisionAnswerAttempt, signal?: AbortSignal,
    launchRelease?: Set<string> | null): Promise<DecisionConsumerResult> {
    const { click, presentation } = answer;
    if (!presentation) {
      const at = now();
      if (canExpire(click, at)) return expireOwedAnswer(answer, at, signal);
      if (owesDeletedAnswer(click)) recordFailedAnswer(answer, 'The saved presentation is missing. Check the decision journal.', at, signal);
      return invalidResult(DECISION_REASONS.UNKNOWN_PRESENTATION);
    }
    let current = click;
    let failure: string | undefined;
    let recordedFailureLine: string | undefined;
    try {
      current = state.getDecisionClick(click.interactionId) || click;
      if (signal?.aborted) return { ...invalidResult(DECISION_REASONS.CANONICAL_RESULT_CONFLICT), click: current };
      const at = now();
      if (canExpire(current, at)) return expireOwedAnswer({ ...answer, click: current }, at, signal);
      if (!current.canonical?.materialized || current.canonical.source === DECISION_WINNER_SOURCES.CLAIM) {
        const pending = current;
        const timeout = new Error(`The answer store did not respond within ${attemptSeconds} seconds. The answer will be retried.`);
        ({ click: current, failure, recordedFailureLine } = await withDecisionDeadline(signal, timeout,
          phaseSignal => settleAndRead(pending, presentation, phaseSignal)));
      }
    } catch (error) {
      if (!owesDeletedAnswer(current)) throw error;
      const reason = error instanceof QuestionModuleChangedError
        ? `Question module at ${error.displayedPath} changed while processing the click. The click is kept and will be retried automatically.`
        : caughtError(error);
      if (!state.recordDeletedAnswerFailure) throw error;
      const at = now();
      if (canExpire(current, at)) return expireOwedAnswer({ ...answer, click: current }, at, signal);
      recordFailedAnswer(answer, reason, at, signal);
      return { ...invalidResult(DECISION_REASONS.CANONICAL_RESULT_CONFLICT), click: current };
    }
    if (!current.canonical?.materialized) {
      const at = now();
      if (canExpire(current, at)) return expireOwedAnswer({ ...answer, click: current }, at, signal);
      recordFailedAnswer(answer, failure ?? 'The answer was not recorded. Check the saved question and its answer store.', at, signal);
      if (current.canonical?.source === DECISION_WINNER_SOURCES.CLAIM) {
        return { handled: true, accepted: true, click: current, canonical: current.canonical, message: null };
      }
      return { ...invalidResult(DECISION_REASONS.CANONICAL_RESULT_CONFLICT), click: current };
    }
    return finishRecordedAnswer(current, presentation, recordedFailureLine, signal, launchRelease);
  }

  async function finishRecordedAnswer(current: DecisionClick, presentation: DecisionPresentation,
    recordedFailureLine?: string, signal?: AbortSignal, launchRelease?: Set<string> | null): Promise<DecisionConsumerResult> {
    const id = current.interactionId;
    retry?.forget(id);
    if (recordedFailureLine) log(recordedFailureLine);
    await project(current, presentation, signal);
    current = state.getDecisionClick(id) || current;
    // The answer is recorded and shown first, and only its hand-off waits for the click's own thread to be ready.
    if (state.getMessageRoute(current.channelId)?.ready === false) {
      return { handled: true, accepted: true, click: current, canonical: current.canonical, message: safeMessage(state, id) };
    }
    const nativeResult = await native(current, signal, launchRelease);
    return { handled: true, accepted: true, click: state.getDecisionClick(id) || current, canonical: current.canonical, message: safeMessage(state, id), native: nativeResult };
  }

  async function continuePending(click: DecisionClick, signal?: AbortSignal, ready = true,
    startDueExpiry = false, launchRelease?: Set<string> | null): Promise<DecisionConsumerResult> {
    let presentation: DecisionPresentation | null = null;
    let presentationFailure: Error | undefined;
    try {
      presentation = state.getDecisionPresentation(click.presentationId);
    } catch (error) {
      if (!owesDeletedAnswer(click)) throw error;
      presentationFailure = caughtError(error);
    }
    const attempt = { click, threadDeletedAt: null, presentation };
    const run = async (attemptSignal?: AbortSignal) => {
      const at = now();
      if (presentationFailure !== undefined) {
        if (canExpire(click, at)) return expireOwedAnswer(attempt, at, attemptSignal);
        recordFailedAnswer(attempt, presentationFailure, at, attemptSignal);
        return { ...invalidResult(DECISION_REASONS.UNKNOWN_PRESENTATION), click };
      }
      if (canExpire(click, at) || (ready && retry?.ready(click.interactionId) !== false)) return continueClick(attempt, attemptSignal, launchRelease);
    };
    const attempts = options.deletedAnswerAttempts;
    if (!startDueExpiry || !attempts) {
      const result = attempts ? await attempts.run(attempt, signal, run) : await run(signal);
      if (result) return result;
    } else if (!attempts.skipInFlight(click.interactionId)) {
      attempts.start(attempt, signal, async attemptSignal => {
        await run(attemptSignal);
        return !attemptSignal.aborted;
      });
    }
    return { handled: true, accepted: true, click, message: safeMessage(state, click.interactionId) };
  }

  async function handleParsed(parsed: ParsedComponentInteraction, signal?: AbortSignal): Promise<DecisionConsumerResult> {
    const timing: DecisionClickTiming = { clickAt: parsed.createdTimestamp ?? null, handlerAt: now(), admittedAt: null, callbackAt: null };
    const decoded = decodeDecisionCustomId(parsed.customId);
    if (!decoded) return refused(parsed, timing, invalidResult(DECISION_REASONS.INVALID_DECISION_INTERACTION));
    const presentation = state.getDecisionPresentation(decoded.presentationId);
    if (!presentation) return refused(parsed, timing, invalidResult(DECISION_REASONS.UNKNOWN_PRESENTATION));
    const route = state.getMessageRoute(parsed.channelId);
    const binding = bindingInput(route?.binding ?? null);
    const selectedKey = presentation.keys[decoded.selectedIndex];
    if (!binding || !selectedKey) return refused(parsed, timing, invalidResult(DECISION_REASONS.PRESENTATION_IDENTITY_MISMATCH));
    const threadRefusal = threadClickRefusal(route?.enrollment);
    if (threadRefusal) {
      const reply = await sendInteractionCallback(parsed, { signal, fetchImpl: interactionFetch, ephemeral: true,
        content: threadRefusalReply(threadRefusal, parsed.channelId), timeoutMs: callbackTimeoutMs });
      timing.callbackAt = now();
      return refused(parsed, timing, invalidResult(threadRefusal), reply);
    }
    const admission = state.admitDecisionClickAndBeginCallback({
      interactionId: parsed.id,
      presentationId: presentation.presentationId,
      selectedKey,
      actorId: parsed.userId,
      guildId: parsed.guildId,
      channelId: parsed.channelId,
      messageId: parsed.messageId,
      binding
    });
    timing.admittedAt = now();
    if (!admission.accepted && !(admission.duplicate && admission.continuing && admission.click)) {
      return refused(parsed, timing, { ...invalidResult(admission.reason || DECISION_REASONS.INVALID_DECISION_INTERACTION), duplicate: admission.duplicate, click: admission.click });
    }
    let callback: InteractionCallbackResult | undefined;
    if (admission.accepted) {
      callback = await sendComponentCallback(parsed, { signal, fetchImpl: interactionFetch, timeoutMs: callbackTimeoutMs });
      timing.callbackAt = now();
    }
    logTiming(parsed.id, timing, callback, admission.duplicate ? 'duplicate' : undefined);
    if (callback) state.recordDecisionCallbackOutcome(parsed.id, transportOutcome(callback.outcome));
    const click = state.getDecisionClick(parsed.id) || admission.click;
    if (!click) return { ...invalidResult(DECISION_REASONS.UNKNOWN_INTERACTION), timing };
    if (options.waitForDispatch && !await options.waitForDispatch(click.binding.channelId, signal)) {
      return {
        handled: true,
        accepted: true,
        duplicate: admission.duplicate,
        continuing: admission.continuing,
        click,
        message: safeMessage(state, click.interactionId),
        ...(callback ? { callback } : {}),
        timing
      };
    }
    const continuation = await continuePending(click, signal);
    return { ...continuation, duplicate: admission.duplicate, continuing: admission.continuing, ...(callback ? { callback } : {}), timing };
  }

  async function handle(input: unknown, expectedApplicationId: string | null = null, signal?: AbortSignal): Promise<DecisionConsumerResult | null> {
    const parsed = parseDecisionComponent(input, expectedApplicationId);
    return parsed ? handleParsed(parsed, signal) : null;
  }

  async function recoverOwed(answer: DecisionAnswerAttempt, signal: AbortSignal | undefined, due: boolean,
    launchRelease?: Set<string> | null): Promise<boolean> {
    const { click } = answer;
    const id = click.interactionId;
    if (signal?.aborted) return false;
    const at = now();
    if (canExpire(click, at)) {
      await expireOwedAnswer(answer, at, signal);
      return !signal?.aborted;
    }
    let current: DecisionClick | null;
    try {
      const binding = state.getBinding(click.binding.channelId);
      if (!activeBindingMatches(binding, click.binding)) {
        const retirement = state.endDeletedAnswerRecovery?.(click, now());
        if (retirement) log(retirement.line);
        retry?.forget(id);
        return Boolean(retirement);
      }
      if (!bindingInput(binding)) {
        if (due) retry?.paused(id);
        return false;
      }
      const resumed = retry?.bindingReady(id);
      const attempts = options.deletedAnswerAttempts;
      if (!due && resumed && attempts) {
        attempts.start(answer, signal, attemptSignal => recoverOwed(answer, attemptSignal, true, launchRelease));
        return false;
      }
      due = due || resumed === true;
      if (!due) return false;
      current = state.getDecisionClick(id);
      if (!current || !owesDeletedAnswer(current) || state.decisionAnswerFailureWasSuperseded?.(id)) {
        retry?.forget(id);
        return false;
      }
    } catch (error) {
      if (!due) return false;
      const failedAt = now();
      if (canExpire(click, failedAt)) {
        await expireOwedAnswer(answer, failedAt, signal);
        return !signal?.aborted;
      }
      return recordFailedAnswer(answer, caughtError(error), failedAt, signal);
    }
    await continueClick({ ...answer, click: current }, signal, launchRelease);
    return true;
  }

  async function recover(signal?: AbortSignal, channelIds: Set<string> | null = null, retiredOnly = false,
    launchRelease: Set<string> | null = null): Promise<DecisionClick[]> {
    if (signal?.aborted) return [];
    const recovery = state.decisionRecoveryWork?.(channelIds, retiredOnly, retry?.has);
    const inScope = (click: DecisionClick) => !channelIds || channelIds.has(click.channelId) || channelIds.has(click.binding.channelId);
    const work = retiredOnly ? [] : recovery?.pending ?? state.listDecisionPendingWork().filter(inScope);
    const retired = recovery?.retired ?? state.listDecisionAnswersFromRetiredThreads?.()
      .map(click => ({ click, threadDeletedAt: click.updatedAt, presentation: state.getDecisionPresentation(click.presentationId) })) ?? [];
    const owed = [...retired, ...(recovery?.owed ?? [])];
    const attempts = options.deletedAnswerAttempts;
    if (!channelIds) {
      const ids = new Set(owed.map(({ click }) => click.interactionId));
      attempts?.retain(ids);
      retry?.retain(ids);
    }
    const remaining: DecisionClick[] = [];
    let failed = false;
    let failure: unknown;
    for (const pendingClick of work) {
      if (signal?.aborted) { remaining.push(pendingClick); continue; }
      const ready = Boolean(bindingInput(state.getBinding(pendingClick.binding.channelId)));
      const expiryDue = canExpire(pendingClick, now());
      if (!ready && (attempts?.inFlight(pendingClick.interactionId) || !expiryDue)) {
        remaining.push(pendingClick);
        continue;
      }
      try {
        const result = await continuePending(pendingClick, signal, ready, expiryDue, launchRelease);
        if (result.click && PENDING_STATES.has(result.click.state)) {
          remaining.push(result.click);
        }
      } catch (error) {
        remaining.push(pendingClick);
        if (!signal?.aborted && !failed) {
          failed = true;
          failure = error;
        }
      }
    }
    try {
      const retirements = state.retireDeletedAnswerFailures?.(undefined, () => log('Some unrecorded answer notice reservations were unreadable'),
        attempts?.inFlight) ?? [];
      for (const { interactionId, line } of retirements) {
        forgetAnswerRetry(interactionId);
        log(line);
      }
    } catch (error) { log(`Could not clear retired decision answer failures: ${decisionFailureText(error)}`); }
    for (const item of owed) {
      if (signal?.aborted) break;
      const id = item.click.interactionId;
      if (!inScope(item.click) || attempts?.skipInFlight(id)) continue;
      const due = retry?.ready(id) !== false;
      if (attempts && (due || canExpire(item.click, now()))) {
        attempts.start(item, signal, attemptSignal => recoverOwed(item, attemptSignal, due, launchRelease));
      } else await recoverOwed(item, signal, due, launchRelease);
    }
    // The saved click stays pending, so the caller's hand-off runs the recovery again once every other click had its turn.
    if (failed) throw failure;
    return remaining;
  }

  return { handle, handleParsed, recover };
}
