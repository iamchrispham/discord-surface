import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROVIDERS, type AgentProvider } from './agent-message';
import type { Readiness } from './topic';
import { DECISION_BUTTON_LIMIT, decisionTransportFailure, encodeDecisionCustomId } from './discord-interaction';
import {
  CANONICAL_OPERATIONS, CANONICAL_RUN_STATUSES, CanonicalRouteError, resolveCanonicalRoute, runCanonicalOperation,
  type CanonicalMenuItem, type CanonicalOperationResult, type CanonicalRegisterInput, type CanonicalRouteOptions
} from './decision-canonical';
import { QuestionModuleChangedError } from './decision-canonical/module-loader';
import { processFailureReason } from './decision-canonical/process';
import {
  DECISION_TRANSPORT_OUTCOMES, DecisionError,
  type DecisionBinding, type DecisionBindingInput, type DecisionPresentationInput,
  type DecisionPresentationResult, type DecisionPresentation, type DecisionTransportOutcome
} from './state/decision';
import { operatorMention, withOperatorMention, type AllowedMentions, type OperatorMention } from './operator-mention';
import { LISTENER_CAPABILITIES } from './claude/listener-capabilities';

export interface DecisionRequest extends CanonicalRegisterInput {
  channelId: string;
  threadId?: string;
  provider: AgentProvider;
  nativeId: string;
  generation: number;
}

interface ProducerConfig {
  guildId: string;
  operatorId: string;
  decisionResearchButton?: string;
}

interface ProducerState {
  requireConfig(): ProducerConfig;
  getBinding(channelId: string): DecisionBinding | null;
  getThreadEnrollment(threadId: string): { parentChannelId: string; guildId: string; active: boolean } | null;
  isOrdinaryBindingRecord(binding: DecisionBinding): boolean;
  registerDecisionPresentation(input: DecisionPresentationInput): DecisionPresentationResult;
  findDecisionPresentation(input: Pick<DecisionRequest, 'namespace' | 'requestId' | 'channelId' | 'provider' | 'nativeId' | 'generation'>): DecisionPresentation | null;
  recordDecisionPresentationOutcome(id: string, outcome: DecisionTransportOutcome, messageId?: string | null, reason?: string): DecisionPresentation;
}

interface ButtonRow {
  type: 1;
  components: { type: 2; style: 2; label: string; custom_id: string }[];
}

interface MessageOptions {
  token: string;
  channelId: string;
  content: string;
  components: ButtonRow[];
  nonce: string;
  allowedMentions: AllowedMentions;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const { resolveDirectBinding } = require('../src/direct-post') as {
  resolveDirectBinding(state: ProducerState, input: DecisionRequest & { ordinary: boolean }): DecisionBinding;
};
const { discordNonce, READINESS } = require('../src/state') as {
  discordNonce(value: string, part: number): string;
  READINESS: Readonly<{ READY: Readiness }>;
};
const { DECISION_RESEARCH_BUTTON, effectiveDecisionResearchButton } = require('../src/state/configuration') as {
  DECISION_RESEARCH_BUTTON: Readonly<{ OFF: string }>;
  effectiveDecisionResearchButton(config: ProducerConfig): string;
};
const { sendDiscordMessage } = require('../src/discord') as { sendDiscordMessage(options: MessageOptions): Promise<{ id: string }> };
const { probeClaudeChannel } = require('../src/native') as {
  probeClaudeChannel(socketPath: string, expected: Pick<DecisionBinding, 'nativeId' | 'generation' | 'workspace'> & { endpoint: string },
    options?: { signal?: AbortSignal }): Promise<{ capabilities: readonly string[] }>;
};

export type ListenerCapabilitiesReader = (binding: DecisionBinding, signal?: AbortSignal) => Promise<readonly string[]>;

const THREAD_ANSWER_REFUSAL = "the session's listener cannot take a button answer from a thread: point the session's channel configuration at the current release, then relaunch the session to use buttons in a thread";

async function probedListenerCapabilities(binding: DecisionBinding, signal?: AbortSignal): Promise<readonly string[]> {
  if (!binding.endpoint) return [];
  const proof = await probeClaudeChannel(binding.endpoint, {
    nativeId: binding.nativeId, generation: binding.generation, workspace: binding.workspace, endpoint: binding.endpoint
  }, { signal });
  return proof.capabilities;
}

const REQUEST_FIELDS = new Set([
  'namespace', 'requestId', 'target', 'head', 'question', 'menu',
  'channelId', 'threadId', 'provider', 'nativeId', 'generation'
]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DecisionError('decision requires an object');
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new DecisionError(`invalid decision ${name}`);
  }
  return value;
}

export function parseDecisionRequest(value: unknown): DecisionRequest {
  const input = record(value);
  if (Object.keys(input).some(key => !REQUEST_FIELDS.has(key))) throw new DecisionError('unknown decision request field');
  for (const key of ['namespace', 'requestId', 'target', 'channelId', 'nativeId']) text(input[key], key, 256);
  text(input.question, 'question', 10000);
  if (input.head !== undefined) text(input.head, 'head', 256);
  if (input.threadId !== undefined) text(input.threadId, 'threadId', 128);
  if (!Object.values(PROVIDERS).includes(input.provider as AgentProvider)) throw new DecisionError('invalid decision provider');
  if (!Number.isSafeInteger(input.generation) || Number(input.generation) < 1) throw new DecisionError('invalid binding generation');
  if (!Array.isArray(input.menu) || !input.menu.length || input.menu.length > DECISION_BUTTON_LIMIT) {
    throw new DecisionError('decision menu must contain 1 to 25 entries');
  }
  for (const item of input.menu) {
    if (typeof item === 'string') text(item, 'menu key', 80);
    else {
      const entry = record(item);
      if (Object.keys(entry).some(key => key !== 'key' && key !== 'consequence')) throw new DecisionError('unknown menu field');
      text(entry.key, 'menu key', 80);
      if (entry.consequence !== undefined) text(entry.consequence, 'consequence', 2000);
    }
  }
  return input as unknown as DecisionRequest;
}

export function readDecisionRequest(filename: string): DecisionRequest {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) throw new DecisionError('decision request must be a regular file of at most 64 KiB');
    const buffer = Buffer.alloc(65537);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > 65536) throw new DecisionError('decision request exceeds 64 KiB');
    return parseDecisionRequest(JSON.parse(buffer.subarray(0, bytes).toString('utf8')));
  } finally {
    fs.closeSync(fd);
  }
}

interface DecisionAnswer {
  key: string;
  consequence?: string;
}

const CANONICAL_RESEARCH_ANSWER: DecisionAnswer = { key: 'research', consequence: 'you decide: panel it, then act on the verdict within existing gates' };

function decisionContent(question: string, answers: readonly DecisionAnswer[]): string {
  return `${question}\n\n${answers.map(({ key, consequence }) => consequence === undefined ? key : `${key}: ${consequence}`).join('\n')}`;
}

// Mirrors the canonical register's menu shaping so the length check can run before registration spends the request id.
function registeredContent(request: DecisionRequest, includeResearch: boolean): string {
  const answers = (request.menu as readonly (string | CanonicalMenuItem)[]).map((item): DecisionAnswer => {
    const raw = typeof item === 'string' ? item : item.consequence ? `${item.key}=${item.consequence}` : item.key;
    const separator = raw.indexOf('=');
    if (separator === -1) return { key: raw.toLowerCase() };
    return { key: raw.slice(0, separator).toLowerCase(), consequence: raw.slice(separator + 1) || undefined };
  });
  if (includeResearch && !answers.some(answer => answer.key === CANONICAL_RESEARCH_ANSWER.key)) {
    answers.push(CANONICAL_RESEARCH_ANSWER);
  }
  return decisionContent(request.question, answers);
}

function assertMentionFits(mention: OperatorMention, content: string): void {
  if (withOperatorMention(mention, content).length > 2000) {
    throw new DecisionError('complete decision with operator mention exceeds one Discord message');
  }
}

function presentationPayload(request: DecisionRequest, raw: unknown, mention: OperatorMention, enforceMentionLimit: boolean) {
  const payload = record(raw);
  if (payload.ok !== true || payload.operation !== CANONICAL_OPERATIONS.REGISTER ||
      payload.namespace !== request.namespace || payload.request_id !== request.requestId || payload.target !== request.target) {
    throw new DecisionError('canonical registration does not match the decision request');
  }
  const qid = text(payload.qid, 'canonical qid', 48);
  const generation = text(payload.question_generation, 'question generation', 128);
  if (!Array.isArray(payload.answers) || !payload.answers.length || payload.answers.length > DECISION_BUTTON_LIMIT) {
    throw new DecisionError('canonical menu does not fit Discord buttons');
  }
  const keys = payload.answers.map(key => text(key, 'canonical key', 80));
  if (new Set(keys).size !== keys.length) throw new DecisionError('canonical menu contains duplicate keys');
  const consequences = payload.consequences === undefined ? {} : record(payload.consequences);
  if (Object.keys(consequences).some(key => !keys.includes(key))) throw new DecisionError('canonical consequence has no answer key');
  const content = decisionContent(request.question, keys.map(key => ({
    key, consequence: Object.hasOwn(consequences, key) ? text(consequences[key], 'canonical consequence', 2000) : undefined
  })));
  if (enforceMentionLimit) assertMentionFits(mention, content);
  const components: ButtonRow[] = [];
  keys.forEach((key, index) => {
    if (index % 5 === 0) components.push({ type: 1, components: [] });
    components[components.length - 1].components.push({ type: 2, style: 2, label: key, custom_id: encodeDecisionCustomId(qid, index) });
  });
  return { qid, generation, keys, content, components };
}

// The thread enrollment record is the only evidence that a thread belongs to a binding.
function threadRefusal(state: ProducerState, binding: DecisionBinding, threadId: string | undefined): string | null {
  if (threadId === undefined) return null;
  if (threadId === binding.channelId) return 'decision thread must be a thread, not the bound channel';
  const enrollment = state.getThreadEnrollment(threadId);
  if (!enrollment) return `decision thread ${threadId} is not enrolled under any binding`;
  if (enrollment.parentChannelId !== binding.channelId || enrollment.guildId !== binding.guildId) {
    return `decision thread ${threadId} belongs to another binding`;
  }
  return enrollment.active ? null : `decision thread ${threadId} is no longer connected`;
}

// A presentation keeps the outcome of its one send, so buttons that were never posted cannot be presented again.
function presentedElsewhere(outcome: DecisionTransportOutcome | null, where: string): string {
  if (outcome === DECISION_TRANSPORT_OUTCOMES.SENT) return `decision request was already presented in ${where}`;
  if (outcome === null || outcome === DECISION_TRANSPORT_OUTCOMES.UNKNOWN) {
    return `decision request may already be presented in ${where}: whether its buttons were posted is unknown`;
  }
  return `decision request was not presented: its buttons were not sent to ${where}, and it cannot be presented again`;
}

function refusalReason(result: CanonicalOperationResult): string {
  const refusal = result.payload?.error;
  if (typeof refusal === 'string' && refusal.trim()) return refusal;
  const { code, message } = (refusal ?? {}) as { code?: unknown; message?: unknown };
  const named = [code, message].filter(part => typeof part === 'string' && part.trim());
  if (named.length) return named.join(': ');
  return processFailureReason(result.operation, result.status, result);
}

export async function presentDecision(options: Parameters<typeof presentDecisionImpl>[0]): Promise<DecisionPresentation> {
  try {
    return await presentDecisionImpl(options);
  } catch (error) {
    if (!(error instanceof QuestionModuleChangedError)) throw error;
    throw new CanonicalRouteError(
      `Question module at ${error.displayedPath} changed while the question was being prepared. Run the command again.`,
    );
  }
}

async function presentDecisionImpl({ state, request: raw, token, canonical = {}, signal, authorizeOrdinary, fetchImpl,
  listenerCapabilities = probedListenerCapabilities }: {
  state: ProducerState;
  request: unknown;
  token: string;
  canonical?: CanonicalRouteOptions;
  signal?: AbortSignal;
  authorizeOrdinary(binding: DecisionBinding): Promise<void>;
  fetchImpl?: typeof fetch;
  listenerCapabilities?: ListenerCapabilitiesReader;
}): Promise<DecisionPresentation> {
  const request = parseDecisionRequest(raw);
  const config = state.requireConfig();
  const mention = operatorMention(config.operatorId);
  const candidate = state.getBinding(request.channelId);
  if (!candidate) throw new DecisionError('decision binding is unavailable');
  const ordinary = state.isOrdinaryBindingRecord(candidate);
  const binding = resolveDirectBinding(state, { ...request, ordinary });
  if (binding.readiness !== READINESS.READY) throw new DecisionError('decision binding is not ready');
  if (ordinary) await authorizeOrdinary(binding);
  const refusal = threadRefusal(state, binding, request.threadId);
  if (refusal) throw new DecisionError(refusal);
  const channelId = request.threadId ?? binding.channelId;
  const previous = state.findDecisionPresentation(request);
  if (previous && previous.channelId !== channelId) {
    const where = previous.channelId === binding.channelId ? 'the bound channel' : `thread ${previous.channelId}`;
    throw new DecisionError(presentedElsewhere(previous.presentationOutcome, where));
  }
  const savedRoute = previous?.canonicalRoute;
  if (savedRoute && ((canonical.executable !== undefined && path.resolve(canonical.executable) !== savedRoute.executable) ||
      (canonical.stateRoot !== undefined && path.resolve(canonical.stateRoot) !== savedRoute.stateRoot))) {
    throw new DecisionError('requested canonical route conflicts with saved presentation');
  }
  const selected = savedRoute ? {
    ...canonical, executable: savedRoute.executable, stateRoot: savedRoute.stateRoot,
    environment: { ...canonical.environment, TELEGRAM_ROOT: savedRoute.telegramRoot }
  } : canonical;
  const route = await resolveCanonicalRoute({ ...selected, signal });
  const includeResearch = previous
    ? previous.keys.includes(CANONICAL_RESEARCH_ANSWER.key)
    : effectiveDecisionResearchButton(config) !== DECISION_RESEARCH_BUTTON.OFF;
  if (previous === null) assertMentionFits(mention, registeredContent(request, includeResearch));
  // An answer from a thread is stored in a shape only listeners that name the capability can read. A saved
  // presentation posts nothing new, so only a first presentation asks.
  if (previous === null && request.threadId !== undefined && request.provider === PROVIDERS.CLAUDE &&
    !(await listenerCapabilities(binding, signal)).includes(LISTENER_CAPABILITIES.threadDecisionAnswer)) {
    throw new DecisionError(THREAD_ANSWER_REFUSAL);
  }
  const registration = await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER,
    { ...request, noResearch: !includeResearch }, { ...selected, signal });
  if (registration.status !== CANONICAL_RUN_STATUSES.COMPLETE || registration.payload?.ok !== true) {
    throw new DecisionError(`canonical registration incomplete: ${refusalReason(registration)}`);
  }
  const body = presentationPayload(request, registration.payload, mention, previous === null);
  const saved = state.registerDecisionPresentation({
    presentationId: body.qid, namespace: request.namespace, requestId: request.requestId, qid: body.qid, questionGeneration: body.generation,
    target: request.target, guildId: binding.guildId, channelId,
    binding: { ...binding, provider: request.provider, readiness: READINESS.READY } as DecisionBindingInput,
    keys: body.keys, content: body.content,
    canonicalRoute: { executable: route.replay.executable, stateRoot: route.replay.stateRoot, telegramRoot: route.replay.telegramRoot }
  });
  if (!saved.presentation) throw new DecisionError(`decision presentation refused: ${saved.reason}`);
  if (!saved.created) return saved.presentation;
  let outcome: DecisionTransportOutcome = DECISION_TRANSPORT_OUTCOMES.UNKNOWN;
  let messageId: string | null = null;
  let reason: string | undefined;
  try {
    const current = resolveDirectBinding(state, { ...request, ordinary });
    if (current.readiness !== READINESS.READY) throw Object.assign(new DecisionError('decision binding is no longer ready'), { outcome: DECISION_TRANSPORT_OUTCOMES.NOT_SENT });
    if (threadRefusal(state, current, request.threadId)) throw Object.assign(new DecisionError('decision thread is no longer connected'), { outcome: DECISION_TRANSPORT_OUTCOMES.NOT_SENT });
    const sent = await sendDiscordMessage({ token, channelId, content: withOperatorMention(mention, body.content),
      allowedMentions: mention.allowedMentions, components: body.components,
      nonce: discordNonce(`decision-presentation:${channelId}:${body.qid}:${body.generation}`, 0), signal, fetchImpl });
    messageId = text(sent.id, 'sent message id', 128);
    outcome = DECISION_TRANSPORT_OUTCOMES.SENT;
  } catch (error) {
    const { outcome: value, reason: failureReason } = decisionTransportFailure(error);
    reason = failureReason;
    if (Object.values(DECISION_TRANSPORT_OUTCOMES).includes(value as DecisionTransportOutcome)) outcome = value as DecisionTransportOutcome;
  }
  return state.recordDecisionPresentationOutcome(body.qid, outcome, messageId, reason);
}
