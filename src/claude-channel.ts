import * as fs from 'node:fs';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import * as socketOwnership from './claude/socket-ownership';
import { pinIncumbent, waitForIncumbentVacancy } from './claude/startup-recovery';
import { ADVERTISED_LISTENER_CAPABILITIES } from './claude/listener-capabilities';
import {
  CLAUDE_ALREADY_HANDED_TO_HEADER, CLAUDE_DUPLICATE_SUPPRESSED_HEADER, CLAUDE_LISTENER_INSTANCE_HEADER,
  CLAUDE_OFFER_TARGET_HEADER, CLAUDE_OFFER_ADDRESS_REFUSED_HEADER, CLAUDE_OFFER_ADDRESS_REFUSED_STATUS,
  CLAUDE_EVENT_MAX_LENGTH
} from './native/contracts';
import type {
  MessageState
} from './acknowledgment';
import type { Attachment } from './attachments';
export { CLAUDE_PICKUP_ACKNOWLEDGMENT } from './acknowledgment/pickup';
import { createDefaultMcp } from './claude/default-mcp';
import { caughtMessage as errorMessage } from './discord/recovery-fetch';
export { createDefaultMcp, DISCORD_FORMATTING_NOTE } from './claude/default-mcp';

const { MESSAGE_STATES, normalizeAttachments, validateNativeId } = require('../src/state') as {
  MESSAGE_STATES: {
    DISPATCHING: MessageState;
    SUBMITTED: MessageState;
  };
  normalizeAttachments: (value: unknown) => Attachment[];
  validateNativeId: (value: unknown) => unknown;
};

import type {
  ClaudeBinding,
  ClaudeChannelEvent,
  ClaudeChannelNotification,
  ClaudeChannelOptions,
  ClaudeChannelReadState,
  ClaudeDefaultMcpState,
  ClaudeResolvedMcp,
  ClaudeRuntimeMcp,
  ClaudeStartupScheduler
} from './claude/channel-contracts';
export type {
  ClaudeBinding,
  ClaudeMessage,
  ClaudeChannelReadMessage,
  ClaudeChannelReadState,
  ClaudeChannelState,
  ClaudeAcknowledgmentState,
  ClaudeChannelEvent,
  ClaudeChannelNotification,
  ClaudeDefaultMcp,
  ClaudeChannelMcp,
  ClaudeChannelOptions
} from './claude/channel-contracts';
interface ClaudeBodyRequest {
  setEncoding: (encoding: BufferEncoding) => void;
  on(event: 'data', listener: (chunk: string | Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  destroy(error?: Error): void;
}

const RECENT_NOTIFICATION_LIMIT = 64;

export const CLAUDE_STARTUP_PHASES = {
  SOCKET_PREPARATION: 'socket preparation',
  MCP_CONNECTION: 'MCP connection',
  INCUMBENT_WAIT: 'incumbent wait',
  LISTENER_STARTUP: 'listener startup'
} as const;

export type ClaudeStartupPhase = typeof CLAUDE_STARTUP_PHASES[keyof typeof CLAUDE_STARTUP_PHASES];

interface ClaudeBindingIdentity {
  channelId: string;
  guildId: string;
  provider: 'claude';
  nativeId: string;
  workspace: string;
  endpoint: string;
  generation: number;
}

function bindingMatchesIdentity(binding: ClaudeBinding | null | undefined, identity: ClaudeBindingIdentity): boolean {
  return Boolean(binding && binding.active && binding.channelId === identity.channelId && binding.guildId === identity.guildId &&
    binding.provider === identity.provider && binding.nativeId === identity.nativeId && binding.workspace === identity.workspace &&
    binding.endpoint === identity.endpoint && binding.generation === identity.generation);
}

function closeServer(server: { listening: boolean; close(callback: (error?: Error) => void): void } | null | undefined): Promise<void> {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

function markPotentiallyDelivered(error: unknown): void {
  const deliveryError = error as { potentiallyDelivered?: unknown };
  if (deliveryError.potentiallyDelivered === undefined) deliveryError.potentiallyDelivered = true;
}

function potentiallyDelivered(error: unknown): unknown {
  return (error as { potentiallyDelivered?: unknown }).potentiallyDelivered;
}

export function parseBody(request: ClaudeBodyRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => {
      body += chunk;
      if (body.length > CLAUDE_EVENT_MAX_LENGTH) request.destroy(new Error('request too large'));
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body)); } catch { reject(new Error('invalid JSON')); }
    });
    request.on('error', reject);
  });
}

export function assertSocketPath(socketPath: string): void {
  socketOwnership.assertSocketPath(socketPath);
}

function assertSocketDirectory(socketPath: string): void {
  socketOwnership.assertSocketDirectory(socketPath);
}

export function prepareSocket(socketPath: string): void {
  assertSocketPath(socketPath);
  assertSocketDirectory(socketPath);
  let original: fs.Stats;
  try { original = fs.lstatSync(socketPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!original.isSocket()) throw new Error('Claude channel path exists and is not a socket');
  const effectiveUid = process.geteuid?.() ?? process.getuid?.();
  if (original.uid !== effectiveUid) throw new Error('Claude channel socket belongs to another owner');
  throw new Error('Claude channel socket already exists; stop its owner first');
}

export async function prepareSocketAsync(socketPath: string): Promise<void> {
  await socketOwnership.withSocketLock(socketPath, () => socketOwnership.prepareSocket(socketPath));
}

export class ClaudeChannel<
  TProvidedMcp = undefined,
  TState extends ClaudeChannelReadState = ClaudeChannelReadState
> {
  declare bindingIdentity: ClaudeBindingIdentity;
  declare state: TState;
  declare nativeId: string;
  declare socketPath: string;
  declare mcp: ClaudeResolvedMcp<TProvidedMcp>;
  declare server: http.Server | null;
  declare ownsSocket: boolean;
  declare socketIdentity: socketOwnership.SocketPathIdentity | null;
  declare started: boolean;
  declare stopping: boolean;
  declare stopPromise: Promise<void> | null;
  declare startupPromise: Promise<void> | null;
  declare startupPhase: ClaudeStartupPhase | null;
  declare socketLockRelease: (() => void) | null;
  declare socketQuarantine: socketOwnership.SocketPathQuarantine | undefined;
  declare startupCleanupPending: boolean;
  declare ready: boolean;
  declare transportClosed: boolean;
  private declare listenerInstanceId: string | null;
  declare beforeTransportClose: (() => void | Promise<void>) | null;
  declare onTransportClose: (() => void) | null;
  declare logger: (message: string) => void;
  declare startupScheduler: ClaudeStartupScheduler | undefined;

  constructor(options: ClaudeChannelOptions<TProvidedMcp, TState>) {
    const { state, nativeId, socketPath, mcp, beforeTransportClose, onTransportClose, logger = () => {}, startupScheduler } = options || {} as ClaudeChannelOptions<TProvidedMcp>;
    if (!state) throw new TypeError('state is required');
    validateNativeId(nativeId);
    assertSocketPath(socketPath);
    const binding = state.findNativeBinding(nativeId, 'claude');
    if (!binding || !binding.active || binding.provider !== 'claude' || binding.endpoint !== socketPath) {
      throw new Error('Claude channel requires a pre-bound, opted-in native session');
    }
    this.bindingIdentity = {
      channelId: binding.channelId,
      guildId: binding.guildId,
      provider: 'claude',
      nativeId: binding.nativeId,
      workspace: binding.workspace,
      endpoint: socketPath,
      generation: binding.generation
    };
    this.state = state;
    this.nativeId = nativeId;
    this.socketPath = socketPath;
    this.mcp = (mcp || createDefaultMcp({ nativeId, state: state as ClaudeDefaultMcpState })) as unknown as ClaudeResolvedMcp<TProvidedMcp>;
    this.server = null;
    this.ownsSocket = false;
    this.socketIdentity = null;
    this.started = false;
    this.stopping = false;
    this.stopPromise = null;
    this.startupPromise = null;
    this.startupPhase = null;
    this.socketLockRelease = null;
    this.socketQuarantine = undefined;
    this.startupCleanupPending = false;
    this.ready = false;
    this.transportClosed = false;
    this.listenerInstanceId = null;
    this.beforeTransportClose = typeof beforeTransportClose === 'function' ? beforeTransportClose : null;
    this.onTransportClose = typeof onTransportClose === 'function' ? onTransportClose : null;
    this.logger = logger;
    this.startupScheduler = startupScheduler;
    const handleTransportClose = () => {
      this.transportClosed = true;
      if (!this.started) this.startupAbort?.();
      if (this.started && !this.stopPromise) {
        Promise.resolve()
          .then(() => this.beforeTransportClose?.())
          .catch(() => {})
          .finally(() => this.stop().catch(() => {}).finally(() => this.onTransportClose?.()));
      }
    };
    (this.mcp as unknown as ClaudeRuntimeMcp).onclose = handleTransportClose;
    (this.mcp as unknown as ClaudeRuntimeMcp).onerror = handleTransportClose;
  }

  async handleEvent(body: ClaudeChannelEvent, duplicateSuppressed = false): Promise<void> {
    if (!this.ready) throw new Error('native Claude channel is not ready');
    validateNativeId(body.nativeId);
    if (body.nativeId !== this.nativeId) throw new Error('native session mismatch');
    if (typeof body.messageId !== 'string' || !body.messageId || !Number.isInteger(body.generation) || body.generation < 1 || typeof body.content !== 'string') {
      throw new Error('invalid Claude channel event');
    }
    const binding = this.state.findNativeBinding(this.nativeId, 'claude');
    const message = this.state.getMessage(body.messageId);
    if (!binding || !binding.active || binding.endpoint !== this.socketPath) throw new Error('stale Claude channel binding');
    if (binding.generation !== body.generation) throw new Error('stale Claude channel generation');
    if (!message || message.provider !== 'claude' || message.nativeId !== body.nativeId || message.generation !== body.generation ||
      ![MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.SUBMITTED].includes(message.state)) {
      throw new Error('Claude channel event has no accepted custody');
    }
    this.state.assertMessageCurrent(body.messageId, 'native-dispatch');
    const attachments = normalizeAttachments(body.attachments);
    if (body.completion !== undefined && body.completion !== null &&
      (!Array.isArray(body.completion) || body.completion.length === 0 || body.completion.some(argument => typeof argument !== 'string'))) {
      throw new Error('invalid Claude channel completion command');
    }
    if (duplicateSuppressed) return;
    try {
      const params: ClaudeChannelNotification['params'] = {
        content: body.content,
        meta: { messageId: body.messageId, generation: String(body.generation), nativeId: body.nativeId }
      };
      if (attachments.length) params.attachments = attachments;
      if (body.completion?.length) params.completion = [...body.completion];
      if (typeof body.offerAge === 'string' && body.offerAge) params.offerAge = body.offerAge;
      await (this.mcp as unknown as ClaudeRuntimeMcp).notification({ method: 'notifications/claude/channel', params });
    } catch (error) {
      markPotentiallyDelivered(error);
      throw error;
    }
  }

  async start(): Promise<void> {
    if (this.stopPromise) await this.stopPromise;
    if (this.started) return;
    if (this.startupCleanupPending) throw new Error('Claude channel startup cleanup is pending; stop the channel first');
    if (this.startupPromise) return this.startupPromise;
    const startup = this.startUnlocked();
    this.startupPromise = startup;
    try { await startup; } finally {
      if (this.startupPromise === startup) this.startupPromise = null;
    }
  }

  private startupAbort: (() => void) | null = null;

  private async startUnlocked(): Promise<void> {
    this.transportClosed = false;
    this.startupCleanupPending = false;
    socketOwnership.assertSocketPath(this.socketPath);
    socketOwnership.assertSocketDirectory(this.socketPath);
    let rejectStartup: ((error: Error) => void) | null = null;
    let startupCancelled = false;
    let startupPhase: ClaudeStartupPhase = CLAUDE_STARTUP_PHASES.SOCKET_PREPARATION;
    let listenerStartup: Promise<void> | null = null;
    const startupController = new AbortController();
    this.startupPhase = startupPhase;
    const startupCancellation = new Promise<never>((_, reject) => {
      rejectStartup = reject;
    });
    void startupCancellation.catch(() => {});
    const abortStartup = (): void => {
      if (startupCancelled) return;
      startupCancelled = true;
      startupController.abort();
      rejectStartup?.(new Error(`Claude channel stopped during ${startupPhase}`));
    };
    const closeStartupTransport = async (): Promise<void> => {
      try {
        await (this.mcp as unknown as ClaudeRuntimeMcp).close?.();
      } catch (error) {
        this.startupCleanupPending = true;
        throw error;
      } finally {
        if (this.startupAbort === abortStartup) this.startupAbort = null;
      }
    };
    this.startupAbort = abortStartup;
    const retainedRelease = this.socketLockRelease;
    if (retainedRelease) {
      retainedRelease();
      if (this.socketLockRelease === retainedRelease) this.socketLockRelease = null;
    }
    try {
      if (typeof (this.mcp as unknown as ClaudeRuntimeMcp).connect === 'function') {
        startupPhase = CLAUDE_STARTUP_PHASES.MCP_CONNECTION;
        this.startupPhase = startupPhase;
        const connection = Promise.resolve(
          (this.mcp as unknown as ClaudeRuntimeMcp).connect!((this.mcp as unknown as ClaudeRuntimeMcp).transportFactory!())
        );
        try {
          await Promise.race([connection, startupCancellation]);
        } catch (error) {
          if (startupCancelled) {
            try { await connection; } catch {}
          }
          throw error;
        }
        if (this.transportClosed) throw new Error('Claude channel stopped during MCP connection');
      }
      startupPhase = CLAUDE_STARTUP_PHASES.INCUMBENT_WAIT;
      this.startupPhase = startupPhase;
      const startupBinding: ClaudeBinding = {
        ...this.bindingIdentity,
        active: true
      };
      const incumbent = await pinIncumbent({
        socketPath: this.socketPath,
        binding: startupBinding,
        readBinding: () => this.state.getBinding(this.bindingIdentity.channelId),
        signal: startupController.signal,
        startupCancellation,
        scheduler: this.startupScheduler
      });
      if (incumbent) {
        await waitForIncumbentVacancy({
          socketPath: this.socketPath,
          binding: startupBinding,
          readBinding: () => this.state.getBinding(this.bindingIdentity.channelId),
          signal: startupController.signal,
          startupCancellation,
          scheduler: this.startupScheduler,
          logger: this.logger
        }, incumbent);
      }
    } catch (error) {
      let startupError: unknown = error;
      try { await closeStartupTransport(); } catch (cleanupError) {
        startupError = new AggregateError([error, cleanupError], 'Claude channel startup cleanup failed');
      }
      if (this.startupPhase === startupPhase) this.startupPhase = null;
      throw startupError;
    }
    startupPhase = CLAUDE_STARTUP_PHASES.SOCKET_PREPARATION;
    this.startupPhase = startupPhase;
    let releaseSocketLock: (() => void);
    try {
      releaseSocketLock = socketOwnership.acquireSocketLock(this.socketPath);
    } catch (error) {
      let acquisitionError: unknown = error;
      if (errorMessage(error) === 'Claude channel socket preparation is already in progress') {
        let socketExists = false;
        try {
          socketExists = fs.lstatSync(this.socketPath).isSocket();
        } catch (pathError) {
          if ((pathError as NodeJS.ErrnoException).code !== 'ENOENT') {
            acquisitionError = pathError;
          }
        }
        if (socketExists) acquisitionError = new Error('Claude channel socket already exists; stop its owner first');
      }
      this.startupPhase = null;
      try { await closeStartupTransport(); } catch (cleanupError) {
        acquisitionError = new AggregateError([acquisitionError, cleanupError], 'Claude channel startup cleanup failed');
      }
      throw acquisitionError;
    }
    this.socketLockRelease = releaseSocketLock;
    try {
      if (!bindingMatchesIdentity(this.state.getBinding(this.bindingIdentity.channelId), this.bindingIdentity)) {
        throw new Error('Claude channel binding changed during startup recovery');
      }
      await socketOwnership.prepareSocket(this.socketPath, startupController.signal);
      if (this.transportClosed) throw new Error('Claude channel stopped during socket preparation');
      if (!bindingMatchesIdentity(this.state.getBinding(this.bindingIdentity.channelId), this.bindingIdentity)) {
        throw new Error('Claude channel binding changed during startup recovery');
      }
      startupPhase = CLAUDE_STARTUP_PHASES.LISTENER_STARTUP;
      this.startupPhase = startupPhase;
      const notifiedGenerations = new Map<string, number>();
      this.server = http.createServer(async (request, response) => {
        if (request.method === 'GET' && request.url === '/identity') {
          let current: ClaudeBinding | null | undefined;
          try {
            current = this.state.getBinding(this.bindingIdentity.channelId);
          } catch (error) {
            this.logger(`Claude identity read failed: ${errorMessage(error)}`);
            response.writeHead(503, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ provider: 'claude', nativeId: this.nativeId, generation: this.bindingIdentity.generation, endpoint: this.socketPath, channelReady: false }));
            return;
          }
          const currentIdentity = current && current.active && current.channelId === this.bindingIdentity.channelId &&
            current.guildId === this.bindingIdentity.guildId && current.provider === this.bindingIdentity.provider &&
            current.nativeId === this.bindingIdentity.nativeId && current.workspace === this.bindingIdentity.workspace &&
            current.endpoint === this.bindingIdentity.endpoint && current.generation === this.bindingIdentity.generation;
          if (!this.ready || !currentIdentity) {
            response.writeHead(currentIdentity ? 503 : 409, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ provider: 'claude', nativeId: this.nativeId, generation: this.bindingIdentity.generation, endpoint: this.socketPath, channelReady: false }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            provider: 'claude',
            nativeId: this.nativeId,
            generation: this.bindingIdentity.generation,
            endpoint: this.socketPath,
            workspace: this.bindingIdentity.workspace,
            channelReady: true,
            listenerInstanceId: this.listenerInstanceId,
            capabilities: ADVERTISED_LISTENER_CAPABILITIES
          }));
          return;
        }
        if (request.method !== 'POST' || request.url !== '/event') {
          response.writeHead(404);
          response.end();
          return;
        }
        try {
          const body = await parseBody(request) as ClaudeChannelEvent;
          const listenerInstanceId = this.listenerInstanceId;
          const offerTarget = request.headers[CLAUDE_OFFER_TARGET_HEADER];
          if (offerTarget !== undefined && offerTarget !== listenerInstanceId) {
            response.writeHead(CLAUDE_OFFER_ADDRESS_REFUSED_STATUS, { [CLAUDE_OFFER_ADDRESS_REFUSED_HEADER]: 'true' });
            response.end('offer addressed to another listener instance');
            return;
          }
          const notifiedGeneration = body ? notifiedGenerations.get(body.messageId) : undefined;
          const duplicateSuppressed = Boolean(listenerInstanceId &&
            request.headers[CLAUDE_ALREADY_HANDED_TO_HEADER] === listenerInstanceId &&
            notifiedGeneration !== undefined && notifiedGeneration === body.generation);
          await this.handleEvent(body, duplicateSuppressed);
          if (!duplicateSuppressed) {
            notifiedGenerations.delete(body.messageId);
            notifiedGenerations.set(body.messageId, body.generation);
            if (notifiedGenerations.size > RECENT_NOTIFICATION_LIMIT) {
              const oldest = notifiedGenerations.keys().next().value;
              if (oldest !== undefined) notifiedGenerations.delete(oldest);
            }
          }
          response.writeHead(202, {
            ...(listenerInstanceId ? { [CLAUDE_LISTENER_INSTANCE_HEADER]: listenerInstanceId } : {}),
            ...(duplicateSuppressed ? { [CLAUDE_DUPLICATE_SUPPRESSED_HEADER]: 'true' } : {})
          });
          response.end('accepted');
        } catch (error) {
          const delivery = potentiallyDelivered(error);
          const isCustodyConflict = /custody|stale|mismatch|generation|authorization/i.test(errorMessage(error));
          let status: number;
          if (delivery === false) {
            status = isCustodyConflict ? 409 : 400;
          } else if (!this.ready || delivery) {
            status = 503;
          } else {
            status = isCustodyConflict ? 409 : 400;
          }
          response.writeHead(status);
          response.end(status === 503 ? 'uncertain' : 'rejected');
        }
      });
      const server = this.server;
      if (!server) throw new Error('Claude channel server failed to initialize');
      let socketIdentity: socketOwnership.SocketPathIdentity | undefined;
      listenerStartup = new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.socketPath, () => {
          server.off('error', reject);
          void socketOwnership.boundSocketIdentity(server, this.socketPath, startupController.signal)
            .then(identity => {
              socketIdentity = identity;
              if (!socketOwnership.chmodBoundSocketPath(this.socketPath, 0o600)) {
                reject(new Error('Claude channel bound socket permissions are unavailable'));
                return;
              }
              if (this.transportClosed) {
                void closeServer(server).then(() => {
                  try { socketOwnership.unlinkSocketIfOwned(this.socketPath, identity); } catch {}
                  reject(new Error('Claude channel stopped during listener startup'));
                }, () => {
                  try { socketOwnership.unlinkSocketIfOwned(this.socketPath, identity); } catch {}
                  reject(new Error('Claude channel stopped during listener startup'));
                });
                return;
              }
              this.socketIdentity = identity;
              this.ownsSocket = true;
              resolve();
            }, error => {
              socketIdentity = socketIdentity ?? socketOwnership.socketPathIdentity(this.socketPath);
              let socketQuarantine: socketOwnership.SocketPathQuarantine | undefined;
              this.socketIdentity = socketIdentity ?? null;
              this.ownsSocket = socketIdentity !== undefined;
              if (!socketIdentity) {
                this.startupCleanupPending = true;
                reject(new AggregateError([error, new Error('Claude channel bound socket identity is unavailable for cleanup')], 'Claude channel listener cleanup failed'));
                return;
              }
              try {
                socketQuarantine = socketOwnership.quarantineMismatchedSocket(this.socketPath, socketIdentity);
                this.socketQuarantine = socketQuarantine;
              } catch (quarantineError) {
                this.startupCleanupPending = true;
                reject(new AggregateError([error, quarantineError], 'Claude channel listener cleanup failed'));
                return;
              }
              void closeServer(server).then(() => {
                try {
                  if (socketQuarantine && !socketQuarantine.restore()) {
                    this.startupCleanupPending = true;
                    reject(new Error('Claude channel socket restore is unavailable'));
                    return;
                  }
                } catch (restoreError) {
                  this.startupCleanupPending = true;
                  reject(restoreError);
                  return;
                }
                reject(error);
              }, closeError => reject(closeError));
            });
          });
          socketIdentity = socketOwnership.socketPathIdentity(this.socketPath) ?? socketIdentity;
        });
      await Promise.race([listenerStartup, startupCancellation]);
      if (this.transportClosed) throw new Error('Claude channel transport closed during startup');
      if (!bindingMatchesIdentity(this.state.getBinding(this.bindingIdentity.channelId), this.bindingIdentity)) {
        throw new Error('Claude channel binding changed during startup recovery');
      }
      listenerStartup = null;
      this.listenerInstanceId = randomUUID();
      this.ready = true;
      this.started = true;
    } catch (error) {
      this.ready = false;
      this.listenerInstanceId = null;
      let startupError: unknown = error;
      if (listenerStartup) {
        try { await listenerStartup; } catch {}
        listenerStartup = null;
      }
      if (!this.stopping) {
        try { await closeStartupTransport(); } catch (cleanupError) {
          startupError = new AggregateError([error, cleanupError], 'Claude channel startup cleanup failed');
        }
      }
      if (!this.startupCleanupPending) {
        try { await closeServer(this.server); } catch {}
        this.server = null;
        if (this.ownsSocket) {
          try { socketOwnership.unlinkSocketIfOwned(this.socketPath, this.socketIdentity); } catch {}
          this.ownsSocket = false;
          this.socketIdentity = null;
        }
      }
      throw startupError;
    } finally {
      if (this.startupAbort === abortStartup) this.startupAbort = null;
      if (this.startupPhase === startupPhase) this.startupPhase = null;
      if (!this.started && !this.startupCleanupPending) {
        const release = this.socketLockRelease;
        if (release) {
          release();
          if (this.socketLockRelease === release) this.socketLockRelease = null;
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.transportClosed = true;
    const startup = this.startupPromise;
    this.startupAbort?.();
    this.stopPromise = (async () => {
      this.ready = false;
      this.listenerInstanceId = null;
      const errors: unknown[] = [];
      try { await (this.mcp as unknown as ClaudeRuntimeMcp).close?.(); } catch (error) { errors.push(error); }
      if (startup) {
        try { await startup; } catch (error) {
          if (!/^Claude channel stopped during /.test(errorMessage(error))) errors.push(error);
        }
      }
      let socketQuarantine = this.socketQuarantine;
      let quarantineFailed = false;
      if (!this.socketIdentity && this.server?.listening) {
        this.socketIdentity = socketOwnership.boundSocketPathIdentity(this.server) ?? null;
        this.ownsSocket = this.socketIdentity !== null;
      }
      if (this.server?.listening && !this.socketIdentity) {
        quarantineFailed = true;
        errors.push(new Error('Claude channel bound socket identity is unavailable for cleanup'));
      }
      try {
        if (!quarantineFailed && !socketQuarantine) {
          socketQuarantine = socketOwnership.quarantineMismatchedSocket(this.socketPath, this.socketIdentity);
          this.socketQuarantine = socketQuarantine;
        }
      } catch (error) {
        quarantineFailed = true;
        errors.push(error);
      }
      if (!quarantineFailed) {
        try {
          await closeServer(this.server);
        } catch (error) { errors.push(error); }
      }
      if (socketQuarantine) {
        try {
          if (!socketQuarantine.restore()) errors.push(new Error('Claude channel socket restore is unavailable'));
          else this.socketQuarantine = undefined;
        } catch (error) { errors.push(error); }
      }
      if (errors.length) {
        this.stopping = false;
        throw new AggregateError(errors, 'Claude channel stop failed');
      }
      this.startupCleanupPending = false;
      this.server = null;
      if (this.ownsSocket) {
        try { socketOwnership.unlinkSocketIfOwned(this.socketPath, this.socketIdentity); } catch (error) {
          if ((error as { code?: unknown }).code !== 'ENOENT') {
            this.stopping = false;
            throw new AggregateError([error], 'Claude channel stop failed');
          }
        }
        this.ownsSocket = false;
        this.socketIdentity = null;
      }
      const release = this.socketLockRelease;
      this.started = false;
      this.stopping = false;
      try {
        release?.();
        if (release && this.socketLockRelease === release) this.socketLockRelease = null;
      } catch (error) {
        this.stopping = false;
        throw new AggregateError([error], 'Claude channel stop failed');
      }
    })();
    try { await this.stopPromise; } finally { this.stopPromise = null; }
  }
}
