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
import type { DecisionRecoveryClicks, RetiredDecisionAnswer } from '../state/decision/types';
import {
  decisionFailureText, deletedAnswerRetirement, takeUnbindRetirements, UNRECORDED_ANSWER_NOTICE_DELAY_MS,
  type listDeletedAnswerFailures, type readUnrecordedAnswerNoticeWake,
  type DeletedAnswerFailureReport, type DeletedAnswerRetirement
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
  decisionRecoveryWork?(channelIds: Set<string> | null, retiredOnly: boolean): DecisionRecoveryClicks;
  recordDeletedAnswerFailure?(answer: RetiredDecisionAnswer, error: unknown, now: number): DeletedAnswerFailureReport;
  retireDeletedAnswerFailures?(channelId?: string, onUnreadableNotice?: () => void): DeletedAnswerRetirement[];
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
  waitForDispatch?: (channelId: string, signal?: AbortSignal) => Promise<boolean>;
  processAccepted?: (message: DecisionMessage, signal?: AbortSignal, options?: Record<string, unknown>) => Promise<unknown>;
  onReplyFailed?: (message: DecisionMessage) => void;
  project?: (input: DecisionProjectionInput, signal?: AbortSignal) => Promise<unknown>;
  resolveRoute?: typeof resolveCanonicalRoute;
  runCanonical?: typeof runCanonicalOperation;
  now?: () => number;
  logger?: (line: string) => void;
  notifyUnrecordedAnswer?: (click: DecisionClick, now: number, signal?: AbortSignal) => Promise<void> | void;
  readUnrecordedAnswerNoticeWake?: (click: DecisionClick) => ReturnType<typeof readUnrecordedAnswerNoticeWake>;
  readDeletedAnswerFailures?: () => ReturnType<typeof listDeletedAnswerFailures>;
  deletedAnswerAttempts?: ReturnType<typeof createDeletedAnswerAttempts>;
  deletedAnswerRetry?: {
    ready(interactionId: string): boolean;
    failed(interactionId: string): void;
    forget(interactionId: string): void;
    retain(ids: Set<string>): void;
    noticeAt?(id: string, due: number, notice: {
      send: (now: number, signal?: AbortSignal) => Promise<void> | void;
      read: () => ReturnType<typeof readUnrecordedAnswerNoticeWake>;
    }, failedAt?: number): void;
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
  const recover = `\`recover --intake-channel-id ${threadId}\``;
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

export function createDecisionConsumer(options: DecisionConsumerOptions) {
  const state = options.state;
  const interactionFetch = options.interactionFetch;
  const callbackTimeoutMs = options.callbackTimeoutMs;
  const resolveRoute = options.resolveRoute || resolveCanonicalRoute;
  const runCanonical = options.runCanonical || runCanonicalOperation;
  const now = options.now || (() => Date.now());
  const retry = options.deletedAnswerRetry;
  const loggedRetirements = new Set<string>();
  let restoredNoticeTimes: Map<string, number> | undefined;

  function log(line: string): void {
    try { options.logger?.(line); } catch {}
  }

  function logRetirement({ interactionId, line }: DeletedAnswerRetirement): void {
    for (const id of takeUnbindRetirements(state) ?? []) loggedRetirements.add(id);
    if (loggedRetirements.has(interactionId)) return;
    loggedRetirements.add(interactionId);
    log(line);
  }

  function scheduleFirstNotice(click: DecisionClick, due: number, failedAt?: number, signal?: AbortSignal): void {
    const { notifyUnrecordedAnswer, readUnrecordedAnswerNoticeWake } = options;
    if (!notifyUnrecordedAnswer) return;
    if (retry?.noticeAt && readUnrecordedAnswerNoticeWake) {
      retry.noticeAt(click.interactionId, due, {
        send: (time, signal) => notifyUnrecordedAnswer(click, time, signal),
        read: () => readUnrecordedAnswerNoticeWake(click)
      }, failedAt);
    } else if (failedAt !== undefined && failedAt >= due) {
      notifyUnrecordedAnswer(click, failedAt, signal);
    }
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

  async function settleAndRead(click: DecisionClick, presentation: DecisionPresentation, signal?: AbortSignal,
    diagnose?: (reason: string) => void): Promise<DecisionCanonicalResult | null> {
    function retiredAttemptEnded() {
      return diagnose !== undefined &&
        (signal?.aborted || !activeBindingMatches(state.getBinding(click.binding.channelId), click.binding));
    }
    function refused(reason: string, fallback: DecisionCanonicalResult | null = null) {
      diagnose?.(reason);
      return fallback;
    }
    let current = click;
    if (current.canonical?.materialized && current.canonical.source !== DECISION_WINNER_SOURCES.CLAIM) return current.canonical;
    const route = await routeFor(presentation, signal);
    if (retiredAttemptEnded()) return null;
    if (!route) return refused('The answer store route does not match the saved route. Restore the saved route.');
    if (!current.canonical || current.canonical.source === DECISION_WINNER_SOURCES.CLAIM) {
      const settle = await runCanonical(route, CANONICAL_OPERATIONS.SETTLE, {
        qid: presentation.qid,
        generation: presentation.questionGeneration,
        target: presentation.target,
        selected: current.selectedKey,
        provenance: `discord:${current.interactionId}`
      }, { signal, environment: route.replay.environment });
      if (retiredAttemptEnded()) return null;
      // A canonical run that failed answers nothing, so the click stays pending for the hand-off to run it again.
      if (settle.status === CANONICAL_RUN_STATUSES.UNKNOWN) throw settle.error ?? new Error('canonical settle failed');
      if (settle.status !== CANONICAL_RUN_STATUSES.COMPLETE || settle.payload?.ok !== true) {
        return refused('The answer store refused settlement. Check that the saved question can accept this answer.', current.canonical);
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
        if (!claim.accepted && !claim.duplicate) return refused(`Could not save the answer claim (${claim.reason}). Check the saved question identity.`);
        current = state.getDecisionClick(current.interactionId) || current;
      }
    }
    const read = await runCanonical(route, CANONICAL_OPERATIONS.READ, {
      qid: presentation.qid,
      generation: presentation.questionGeneration
    }, { signal, environment: route.replay.environment });
    if (retiredAttemptEnded()) return null;
    if (read.status === CANONICAL_RUN_STATUSES.UNKNOWN) throw read.error ?? new Error('canonical read failed');
    if (read.status !== CANONICAL_RUN_STATUSES.COMPLETE || read.payload?.ok !== true) {
      return refused('The answer store did not return a valid answer. Check its record for the saved question.', current.canonical);
    }
    const winner = validatedRead(read.payload, presentation);
    if (!winner) return refused('The answer store returned an invalid answer. Check its record for the saved question and generation.');
    const imported = state.importDecisionWinner(current.interactionId, {
      qid: presentation.qid,
      questionGeneration: presentation.questionGeneration,
      target: presentation.target,
      source: winner.source,
      materialized: true,
      reference: winner.reference,
      answer: winner.answer
    });
    if (!imported.accepted && !imported.duplicate) return refused(`Could not save the answer (${imported.reason}). Check the saved question identity.`);
    if (imported.recordedFailureLine) log(imported.recordedFailureLine);
    return imported.click?.canonical || state.getDecisionClick(current.interactionId)?.canonical || null;
  }

  async function project(click: DecisionClick, presentation: DecisionPresentation, signal?: AbortSignal): Promise<void> {
    if (click.projectionOutcome || !click.canonical?.materialized || !click.canonical.answer) return;
    if (typeof options.project !== 'function') {
      state.recordDecisionProjectionOutcome(click.interactionId, DECISION_TRANSPORT_OUTCOMES.NOT_SENT, 'Discord decision edit is unavailable');
      return;
    }
    try {
      await options.project({ click, presentation, answer: click.canonical.answer }, signal);
      state.recordDecisionProjectionOutcome(click.interactionId, DECISION_TRANSPORT_OUTCOMES.SENT);
    } catch (error) {
      const failure = decisionTransportFailure(error);
      state.recordDecisionProjectionOutcome(click.interactionId, transportOutcome(failure.outcome), failure.reason);
    }
  }

  async function native(click: DecisionClick, signal?: AbortSignal): Promise<unknown> {
    const message = safeMessage(state, click.interactionId);
    if (message?.state === MESSAGE_STATES.REPLY_FAILED) {
      if (!signal?.aborted) options.onReplyFailed?.(message);
      return message;
    }
    if (!message || !options.processAccepted || click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.SUBMITTED ||
      (click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.NOT_SUBMITTED && message.state !== MESSAGE_STATES.ACCEPTED) ||
      click.nativeReturn?.outcome === DECISION_NATIVE_OUTCOMES.REJECTED) return message;
    // The message transitions that end the hand-off write the click's outcome, whichever pass delivered the answer.
    return options.processAccepted(message, signal, { continueUntilFinal: false, awaitDispatchOutcome: true });
  }

  async function continueClick(click: DecisionClick, signal?: AbortSignal,
    retired?: RetiredDecisionAnswer, diagnose?: (reason: string) => void): Promise<DecisionConsumerResult> {
    const presentation = retired ? retired.presentation : state.getDecisionPresentation(click.presentationId);
    if (!presentation) {
      diagnose?.('The saved presentation is missing. Check the decision journal.');
      return invalidResult(DECISION_REASONS.UNKNOWN_PRESENTATION);
    }
    let current = retired ? click : state.getDecisionClick(click.interactionId) || click;
    let canonical: DecisionCanonicalResult | null;
    try {
      canonical = await settleAndRead(current, presentation, signal, diagnose);
    } catch (error) {
      if (!(error instanceof QuestionModuleChangedError)) throw error;
      throw new Error(
        `Question module at ${error.displayedPath} changed while processing the click. The click is kept and will be retried automatically.`,
        { cause: error },
      );
    }
    current = state.getDecisionClick(click.interactionId) || current;
    if (!canonical && !current.canonical) return { ...invalidResult(DECISION_REASONS.CANONICAL_RESULT_CONFLICT), click: current };
    if (current.canonical?.source === DECISION_WINNER_SOURCES.CLAIM && !current.canonical.materialized) {
      return { handled: true, accepted: true, click: current, canonical: current.canonical, message: null };
    }
    await project(current, presentation, signal);
    current = state.getDecisionClick(click.interactionId) || current;
    // The answer is recorded and shown first, and only its hand-off waits for the click's own thread to be ready.
    if (state.getMessageRoute(current.channelId)?.ready === false) {
      return { handled: true, accepted: true, click: current, canonical: current.canonical, message: safeMessage(state, click.interactionId) };
    }
    const nativeResult = await native(current, signal);
    return { handled: true, accepted: true, click: state.getDecisionClick(click.interactionId) || current, canonical: current.canonical, message: safeMessage(state, click.interactionId), native: nativeResult };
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
    const continuation = await continueClick(click, signal);
    return { ...continuation, duplicate: admission.duplicate, continuing: admission.continuing, ...(callback ? { callback } : {}), timing };
  }

  async function handle(input: unknown, expectedApplicationId: string | null = null, signal?: AbortSignal): Promise<DecisionConsumerResult | null> {
    const parsed = parseDecisionComponent(input, expectedApplicationId);
    return parsed ? handleParsed(parsed, signal) : null;
  }

  async function recoverRetired(answer: RetiredDecisionAnswer, signal: AbortSignal | undefined, due: boolean): Promise<void> {
    const { click } = answer;
    const id = click.interactionId;
    if (signal?.aborted) return;
    let failure: unknown = 'The answer was not recorded. Check the saved question and its answer store.';
    try {
      const binding = state.getBinding(click.binding.channelId);
      if (!activeBindingMatches(binding, click.binding)) {
        logRetirement(deletedAnswerRetirement(id, click.channelId));
        return retry?.forget(id);
      }
      if (!due || !bindingInput(binding)) return;
      const current = state.getDecisionClick(id);
      if (!current || !owesDeletedAnswer(current)) return retry?.forget(id);
      const result = await continueClick(current, signal, answer, reason => { failure = reason; });
      if (result.canonical?.materialized || result.click?.canonical?.materialized) return retry?.forget(id);
    } catch (error) {
      if (!due) return;
      failure = caughtError(error);
    }
    if (signal?.aborted) return;

    const failedAt = now();
    let firstFailedAt: number | undefined;
    try {
      const report = state.recordDeletedAnswerFailure?.(answer, failure, failedAt);
      if (report?.line) log(report.line);
      if (report?.bindingEnded) logRetirement(report.retirement ?? deletedAnswerRetirement(id, click.channelId));
      else if (report?.retirement) log(report.retirement.line);
      if (report?.owed === false) return retry?.forget(id);
      firstFailedAt = report?.firstFailedAt;
    } catch (error) {
      log(`Decision click ${id} in deleted thread ${click.channelId}: could not save its failed try: ${decisionFailureText(error)}`);
    }
    retry?.failed(id);
    if (firstFailedAt !== undefined) {
      scheduleFirstNotice(click, firstFailedAt + UNRECORDED_ANSWER_NOTICE_DELAY_MS, failedAt, signal);
    }
  }

  async function recover(signal?: AbortSignal, channelIds: Set<string> | null = null, retiredOnly = false): Promise<DecisionClick[]> {
    if (signal?.aborted) return [];
    const recovery = state.decisionRecoveryWork?.(channelIds, retiredOnly);
    const inScope = (click: DecisionClick) => !channelIds || channelIds.has(click.channelId) || channelIds.has(click.binding.channelId);
    const work = retiredOnly ? [] : recovery?.pending ?? state.listDecisionPendingWork().filter(inScope);
    const remaining: DecisionClick[] = [];
    let failed = false;
    let failure: unknown;
    for (const pendingClick of work) {
      if (signal?.aborted) { remaining.push(pendingClick); continue; }
      if (!bindingInput(state.getBinding(pendingClick.binding.channelId))) {
        remaining.push(pendingClick);
        continue;
      }
      try {
        const result = await continueClick(pendingClick, signal);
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
    // Deleted clicks can owe an answer after the Discord work has ended.
    const retired = recovery?.retired ?? state.listDecisionAnswersFromRetiredThreads?.()
      .map(click => ({ click, threadDeletedAt: click.updatedAt, presentation: state.getDecisionPresentation(click.presentationId) })) ?? [];
    const attempts = options.deletedAnswerAttempts;
    if (!channelIds) {
      const ids = new Set(retired.map(({ click }) => click.interactionId));
      attempts?.retain(ids);
      retry?.retain(ids);
    }
    try {
      const retirements = state.retireDeletedAnswerFailures?.(undefined, () => log('Some unrecorded answer notice reservations were unreadable')) ?? [];
      for (const retirement of retirements) logRetirement(retirement);
    } catch (error) { log(`Could not clear retired decision answer failures: ${decisionFailureText(error)}`); }
    if (attempts && retired.length && !restoredNoticeTimes && options.readDeletedAnswerFailures) {
      try {
        const failures = options.readDeletedAnswerFailures();
        restoredNoticeTimes = new Map(failures.map(row =>
          [row.interactionId, Date.parse(row.firstFailedAt) + UNRECORDED_ANSWER_NOTICE_DELAY_MS]));
      } catch (error) { log(`Could not read first failed decision answer times: ${decisionFailureText(error)}`); }
    }
    for (const item of retired) {
      if (signal?.aborted) break;
      const id = item.click.interactionId;
      if (!inScope(item.click) || attempts?.skipInFlight(id)) continue;
      const due = retry?.ready(id) !== false;
      if (due && attempts) {
        const noticeDue = restoredNoticeTimes?.get(id);
        if (noticeDue !== undefined) {
          restoredNoticeTimes?.delete(id);
          scheduleFirstNotice(item.click, noticeDue);
        }
        attempts.start(item, signal, attemptSignal => recoverRetired(item, attemptSignal, due));
      } else await recoverRetired(item, signal, due);
    }
    // The saved click stays pending, so the caller's hand-off runs the recovery again once every other click had its turn.
    if (failed) throw failure;
    return remaining;
  }

  return { handle, handleParsed, recover };
}
