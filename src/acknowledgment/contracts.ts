import type * as fs from 'node:fs';
import type { NativeProvider, MessageState } from './constants';

interface SqlRow {
  [key: string]: unknown;
}

interface SqlStatement {
  all<T extends SqlRow = SqlRow>(...parameters: unknown[]): T[];
  get<T extends SqlRow = SqlRow>(...parameters: unknown[]): T | undefined;
  run(...parameters: unknown[]): unknown;
}

interface AcknowledgmentDatabase {
  prepare(sql: string): SqlStatement;
}

export interface AcknowledgmentMessage {
  id: string;
  provider: NativeProvider;
  nativeId: string;
  generation: number;
  state: MessageState;
  channelId?: string;
  guildId?: string;
  channel?: unknown;
}

export interface AcknowledgmentBinding {
  current: boolean;
}

export interface AcknowledgmentState {
  db: AcknowledgmentDatabase;
  dbPath: string;
  transaction<T>(operation: () => T): T;
  getMessage(messageId: string): AcknowledgmentMessage | null | undefined;
  currentMessageBinding(message: AcknowledgmentMessage): AcknowledgmentBinding | null | undefined;
  receipt(discordId: string | null, kind: string, detail: unknown): void;
  settleDecisionAnswerInTransaction?(message: AcknowledgmentMessage, reached: MessageState): void;
  deletedDecisionEvidenceTarget?(message: AcknowledgmentMessage): string | null;
  settleDeletedDecisionEvidenceInTransaction?(message: AcknowledgmentMessage, outcome: 'submitted', source: string): { changed: boolean; detail: string } | null;
}

export interface NativeAcknowledgmentInput {
  provider: NativeProvider;
  messageId: string;
  nativeId: string;
  generation: number;
}

export interface AcknowledgmentCommandInput {
  id: string;
  provider: NativeProvider;
  nativeId: string;
  generation: number;
}

export interface NativeAcknowledgmentResult {
  recorded: boolean;
  duplicate: boolean;
  messageId: string;
  deletedThreadId?: string;
  detail?: string;
}

export interface AcknowledgmentWaitStopped {
  outcome: 'stopped';
}

export interface AcknowledgmentWatch {
  drain(): Promise<void>;
  // Makes the existing timer fire no later than `at`, by default one settle time from now as a store notice does, and does nothing else.
  wakeBy(at?: number): void;
  stop(): Promise<void>;
}

export type AcknowledgmentSend = (message: AcknowledgmentMessage, reaction: string) => Promise<unknown>;

export type AcknowledgmentDelivery = (messageId: string) => Promise<void> | null;

export interface AcknowledgmentWatchOptions {
  state: AcknowledgmentState;
  send: AcknowledgmentSend;
  deliver?: AcknowledgmentDelivery;
  onAcknowledged?: ((messageId: string) => unknown | Promise<unknown>) | null;
  receiptObserver?: { kind: string; notify: (messageIds: string[] | null) => void };
  // Runs on every drain and returns when it is next due, or null. It must not throw.
  checkOverdue?: ((now: number) => number | null) | null;
  logger?: (message: string) => void;
  watchFactory?: typeof fs.watch;
  rearmMs?: number;
}
