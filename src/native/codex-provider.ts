import * as path from 'node:path';
import { observeCodexReply, readInitialCursorAsync } from './observation';
import { asNativeError } from './errors';
import { DISPATCH_STATUSES } from './contracts';
import { runCodex } from './codex-queue';
import type {
  CodexQueueSubmission,
  CodexRunOptions,
  CodexRunResult,
  NativeProvider,
  NativeMessage,
  DispatchOptions,
  DispatchOutcome,
  CourierDispatchEnvelope,
  CourierDispatchOptions,
  ObserveOutcome,
  ObserveCodexOptions,
  CodexObservation,
  NativeStateExports
} from './contracts';
import { codexHomeForSessionRoot, sessionRoot } from '../native-transcript';
import { codexPrompt, courierForwardingPrompt } from './prompts';
import { TranscriptSearchTimeout } from './transcript-search';

const { validateNativeId } = require('../../src/state') as NativeStateExports;

export { runCodex };

export class CodexProvider implements NativeProvider {
  private readonly command: string;
  private readonly root: string;
  private readonly run: (command: string, submission: CodexQueueSubmission, options?: CodexRunOptions) => Promise<CodexRunResult>;
  private readonly acknowledgmentFor: ((message: NativeMessage) => readonly string[] | null | undefined) | null;
  private readonly completionFor: ((message: NativeMessage) => readonly string[] | null | undefined) | null;
  private readonly courierInputFor: ((envelope: CourierDispatchEnvelope) => readonly string[] | null | undefined) | null;

  constructor({
    command = 'codex',
    root = sessionRoot(),
    run = runCodex,
    acknowledgmentFor = null,
    completionFor = null,
    courierInputFor = null
  }: {
    command?: string;
    root?: string;
    run?: (command: string, submission: CodexQueueSubmission, options?: CodexRunOptions) => Promise<CodexRunResult>;
    acknowledgmentFor?: ((message: NativeMessage) => readonly string[] | null | undefined) | null;
    completionFor?: ((message: NativeMessage) => readonly string[] | null | undefined) | null;
    courierInputFor?: ((envelope: CourierDispatchEnvelope) => readonly string[] | null | undefined) | null;
  } = {}) {
    this.command = command;
    this.root = root;
    this.run = run;
    this.acknowledgmentFor = acknowledgmentFor;
    this.completionFor = completionFor;
    this.courierInputFor = courierInputFor;
  }

  async dispatch(message: NativeMessage, {
    onCursor, stopSignal, transcriptSearch, assertCurrent, repeatOffer
  }: DispatchOptions = {}): Promise<DispatchOutcome> {
    // These checks fail the same way on every try, so they are refusals.
    try { validateNativeId(message.nativeId); } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error), refused: true, beforeWrite: true };
    }
    const root = message.sessionRoot || this.root;
    let codexHome;
    try { codexHome = codexHomeForSessionRoot(root); } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error), refused: true, beforeWrite: true };
    }
    let cursor;
    try {
      cursor = await readInitialCursorAsync(message.nativeId, root, { transcriptSearch, signal: stopSignal, binding: message });
    } catch (error) {
      if (!(error instanceof TranscriptSearchTimeout)) throw error;
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    if (stopSignal?.aborted) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('Codex dispatch stopped before queue submission'), stopped: true };
    }
    if (!cursor) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('Transcript search is busy') };
    }
    // Codex has not run, so a cursor that could not be stored leaves the message to be sent again.
    try {
      const stored = onCursor?.(cursor);
      if (stored instanceof Promise) {
        await stored;
        assertCurrent?.();
      }
    } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    if (stopSignal?.aborted) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('Codex dispatch stopped before queue submission'), stopped: true };
    }
    const text = codexPrompt(message, this.acknowledgmentFor?.(message), this.completionFor?.(message), { repeatOffer });
    const result = await this.run(this.command, { threadId: message.nativeId, text }, {
      cwd: message.workspace,
      env: { ...process.env, CODEX_HOME: codexHome },
      signal: stopSignal,
      reportLastingSpawnFailure: true
    });
    return { ...result, cursor };
  }

  async dispatchCourier(envelope: CourierDispatchEnvelope, { signal }: CourierDispatchOptions = {}): Promise<DispatchOutcome> {
    if (signal?.aborted) return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('courier dispatch stopped before queue submission'), stopped: true };
    if (envelope?.courier?.provider !== 'codex') {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('courier dispatch requires a Codex courier identity') };
    }
    try { validateNativeId(envelope.courier.nativeId); } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    if (typeof envelope.courier.workspace !== 'string' || !path.isAbsolute(envelope.courier.workspace)) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: new Error('courier workspace must be absolute') };
    }
    let forwardingPrompt;
    try {
      const courierInput = this.courierInputFor ? this.courierInputFor(envelope) : null;
      forwardingPrompt = courierInput ? courierForwardingPrompt(envelope, courierInput) : courierForwardingPrompt(envelope);
    } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    const root = envelope.courier.sessionRoot || this.root;
    let codexHome;
    try { codexHome = codexHomeForSessionRoot(root); } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    const result = await this.run(this.command, { threadId: envelope.courier.nativeId, text: forwardingPrompt }, {
      cwd: envelope.courier.workspace,
      env: { ...process.env, CODEX_HOME: codexHome },
      signal
    });
    return result;
  }

  observe(message: NativeMessage, outcome: ObserveOutcome, options: ObserveCodexOptions = {}): Promise<CodexObservation> {
    return observeCodexReply(message.nativeId, outcome.cursor || message.observerCursor, {
      ...options,
      binding: message,
      marker: `[[discord-surface:${message.id}]]`,
      root: message.sessionRoot || this.root,
      resolveRoot: typeof options.resolveRoot === 'function' ? () => (options.resolveRoot as () => string | null | undefined)() || this.root : undefined
    });
  }
}
