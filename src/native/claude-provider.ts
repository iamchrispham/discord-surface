import * as http from 'node:http';
import { asNativeError } from './errors';
import { claudeEvent } from './prompts';
import {
  CLAUDE_ALREADY_HANDED_TO_HEADER, CLAUDE_DUPLICATE_SUPPRESSED_HEADER, CLAUDE_LISTENER_INSTANCE_HEADER,
  CLAUDE_OFFER_TARGET_HEADER, CLAUDE_OFFER_ADDRESS_REFUSED_HEADER, CLAUDE_OFFER_ADDRESS_REFUSED_STATUS,
  DISPATCH_STATUSES
} from './contracts';
import type {
  ClaudeOfferOptions,
  DispatchOptions,
  DispatchOutcome,
  NativeMessage,
  NativeProvider,
  UnixJsonResponse,
  WaitForReplyOptions,
  WaitForReplyResult,
  ObserveOutcome,
  ObserveCodexOptions,
  NativeStateExports
} from './contracts';

const { validateNativeId, LISTENER_REFUSAL_PREFIX } = require('../../src/state') as NativeStateExports;

const CONFLICT_REFUSAL_LIMIT = 3;
const REFUSAL_LIMIT = 2;

type PostOptions = ClaudeOfferOptions & { signal?: AbortSignal };

export function postUnixJson(socketPath: string, body: unknown, {
  timeoutMs = 10000, alreadyHandedTo, offerTarget, signal
}: PostOptions & { timeoutMs?: number } = {}): Promise<UnixJsonResponse> {
  return new Promise<UnixJsonResponse>((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('native channel request stopped'), { wrote: false }));
    const encoded = Buffer.from(JSON.stringify(body));
    let wrote = false;
    const onError = (error: Error): void => {
      const typed = asNativeError(error);
      typed.wrote = wrote;
      reject(typed);
    };
    const request = http.request({ agent: false, socketPath, path: '/event', method: 'POST', timeout: timeoutMs,
      headers: {
        'content-type': 'application/json', 'content-length': encoded.length,
        ...(alreadyHandedTo ? { [CLAUDE_ALREADY_HANDED_TO_HEADER]: alreadyHandedTo } : {}),
        ...(offerTarget !== undefined ? { [CLAUDE_OFFER_TARGET_HEADER]: offerTarget } : {})
      } }, response => {
      wrote = true;
      let output = '';
      response.setEncoding('utf8');
      response.once('error', onError);
      response.on('data', chunk => { output += chunk; });
      response.on('end', () => {
        const listenerInstanceId = response.headers[CLAUDE_LISTENER_INSTANCE_HEADER];
        resolve({
          statusCode: response.statusCode, body: output, wrote,
          ...(typeof listenerInstanceId === 'string' ? { listenerInstanceId } : {}),
          ...(response.headers[CLAUDE_DUPLICATE_SUPPRESSED_HEADER] === 'true' ? { duplicateSuppressed: true } : {}),
          ...(response.statusCode === CLAUDE_OFFER_ADDRESS_REFUSED_STATUS &&
            response.headers[CLAUDE_OFFER_ADDRESS_REFUSED_HEADER] === 'true' ? { offerAddressRefused: true } : {})
        });
      });
    });
    request.on('timeout', () => request.destroy(new Error('native channel request timed out')));
    // Node writes nothing to a socket until it connects, so a stop before then cannot have reached the listener.
    // A failed connect also ends `connecting`, so only the connect event counts.
    let connected = false;
    request.once('socket', socket => socket.once('connect', () => { connected = true; }));
    const onAbort = (): void => {
      wrote ||= connected;
      request.destroy(new Error('native channel request stopped'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.once('close', () => signal?.removeEventListener('abort', onAbort));
    request.on('error', onError);
    request.write(encoded, () => { wrote = true; });
    request.end();
  });
}

export class ClaudeProvider implements NativeProvider {
  private readonly post: (socketPath: string, body: unknown, options?: PostOptions) => Promise<UnixJsonResponse>;
  private readonly waitForReply?: (messageId: string, options?: WaitForReplyOptions) => Promise<WaitForReplyResult> | WaitForReplyResult | null;
  private readonly completionFor: ((message: NativeMessage) => readonly string[] | null | undefined) | null;

  constructor({
    post = postUnixJson,
    waitForReply,
    completionFor = null
  }: {
    post?: ClaudeProvider['post'];
    waitForReply?: (messageId: string, options?: WaitForReplyOptions) => Promise<WaitForReplyResult> | WaitForReplyResult | null;
    completionFor?: ((message: NativeMessage) => readonly string[] | null | undefined) | null;
  } = {}) {
    this.post = post;
    this.waitForReply = waitForReply;
    this.completionFor = completionFor;
  }

  async dispatch(message: NativeMessage, { alreadyHandedTo, offerTarget, repeatOffer, stopSignal }: DispatchOptions & ClaudeOfferOptions = {}): Promise<DispatchOutcome> {
    try { validateNativeId(message.nativeId); } catch (error) {
      return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error: asNativeError(error) };
    }
    if (!message.endpoint) return { status: DISPATCH_STATUSES.NOT_SUBMITTED, endpointUnavailable: true, error: new Error('Claude binding has no native channel endpoint') };
    try {
      const event = claudeEvent(message, this.completionFor?.(message), { repeatOffer });
      const result = alreadyHandedTo || offerTarget !== undefined || stopSignal
        ? await this.post(message.endpoint, event, {
          ...(alreadyHandedTo ? { alreadyHandedTo } : {}),
          ...(offerTarget !== undefined ? { offerTarget } : {}),
          ...(stopSignal ? { signal: stopSignal } : {})
        })
        : await this.post(message.endpoint, event);
      if (result.statusCode === 202) {
        const { listenerInstanceId } = result;
        return {
          status: DISPATCH_STATUSES.SUBMITTED, ...(listenerInstanceId ? { listenerInstanceId } : {}),
          ...(alreadyHandedTo && listenerInstanceId === alreadyHandedTo && result.duplicateSuppressed ? { duplicateSuppressed: true } : {})
        };
      }
      if (offerTarget !== undefined && result.offerAddressRefused) {
        return { status: DISPATCH_STATUSES.NOT_SUBMITTED, offerAddressRefused: true, error: new Error('Claude offer was addressed to another listener instance') };
      }
      if (result.statusCode !== undefined && result.statusCode >= 400 && result.statusCode < 500) {
        const error = new Error(`${LISTENER_REFUSAL_PREFIX}${result.statusCode}`);
        // A 409 is a custody conflict the store can clear. Any other 4xx is a verdict on the event, tried once more in case it was momentary.
        const limit = result.statusCode === 409 ? CONFLICT_REFUSAL_LIMIT : REFUSAL_LIMIT;
        return { status: DISPATCH_STATUSES.NOT_SUBMITTED, error, refusal: { status: result.statusCode, limit } };
      }
      return { status: DISPATCH_STATUSES.UNCERTAIN, error: new Error(`Claude channel returned ${result.statusCode}`) };
    } catch (error) {
      const typed = asNativeError(error);
      if (!typed.wrote && stopSignal?.aborted) {
        return { status: DISPATCH_STATUSES.NOT_SUBMITTED, stopped: true, error: new Error('Gateway stopped before the Claude request was written') };
      }
      return { status: typed.wrote ? DISPATCH_STATUSES.UNCERTAIN : DISPATCH_STATUSES.NOT_SUBMITTED, endpointUnavailable: !typed.wrote, error: typed };
    }
  }

  observe(_message: NativeMessage, _outcome: ObserveOutcome, options?: ObserveCodexOptions): Promise<WaitForReplyResult> | WaitForReplyResult | null {
    if (!this.waitForReply) return null;
    return this.waitForReply(_message.id, options);
  }
}
