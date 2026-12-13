import type { currentPeerDestination } from '../../peer/resolution';
import type { TownHallAddress, TownHallBroadcastInput, TownHallPlan } from '../../peer/town-hall-plan';
import type { TownHallChildPacket } from '../../town-hall-child';

export const TOWN_HALL_JOURNAL_RECEIPTS = Object.freeze({
  MANIFEST_PREFIX: 'town-hall-manifest/v1:',
  RECIPIENT_PREFIX: 'town-hall-recipient/v1:',
  WITHDRAWAL_PREFIX: 'town-hall-withdrawal/v1:',
  DELIVERY_ENDED: 'town-hall-delivery-ended'
} as const);

export const TOWN_HALL_JOURNAL_STATES = Object.freeze({
  PLANNED: 'planned'
} as const);

export type TownHallJournalState = (typeof TOWN_HALL_JOURNAL_STATES)[keyof typeof TOWN_HALL_JOURNAL_STATES];

export const TOWN_HALL_CHILD_INTAKE_REASON = 'town-hall-child-refused';

export const TOWN_HALL_CHILD_REFUSALS = Object.freeze({
  SCOPE_UNSUPPORTED: 'scope-unsupported',
  MACHINE_MISMATCH: 'machine-mismatch',
  MACHINE_ID_UNREADABLE: 'machine-id-unreadable',
  JOURNAL_MISSING: 'journal-missing',
  JOURNAL_UNREADABLE: 'journal-unreadable',
  PLAN_MISMATCH: 'plan-mismatch',
  SOURCE_UNBOUND: 'source-unbound',
  SOURCE_NOT_READY: 'source-not-ready',
  PUBLICATION_INCOMPLETE: 'publication-incomplete',
  ANCHOR_MISMATCH: 'anchor-mismatch',
  EXPIRED: 'expired',
  WITHDRAWN: 'withdrawn'
} as const);

export const TOWN_HALL_CLEARABLE_REFUSALS = [
  TOWN_HALL_CHILD_REFUSALS.PUBLICATION_INCOMPLETE,
  TOWN_HALL_CHILD_REFUSALS.SOURCE_NOT_READY,
  TOWN_HALL_CHILD_REFUSALS.MACHINE_ID_UNREADABLE
] as const;

export type TownHallChildRefusal = (typeof TOWN_HALL_CHILD_REFUSALS)[keyof typeof TOWN_HALL_CHILD_REFUSALS];
export type TownHallDeliveryEnd = typeof TOWN_HALL_CHILD_REFUSALS.EXPIRED | typeof TOWN_HALL_CHILD_REFUSALS.WITHDRAWN;
export type TownHallChildAuthorization =
  | { refusal: null; text: string }
  | { refusal: TownHallChildRefusal; deadlineAt?: number | null };
export type TownHallJournalManifestKind = `${typeof TOWN_HALL_JOURNAL_RECEIPTS.MANIFEST_PREFIX}${string}`;
export type TownHallJournalRecipientKind = `${typeof TOWN_HALL_JOURNAL_RECEIPTS.RECIPIENT_PREFIX}${string}`;

export interface TownHallBroadcastPublication {
  readonly status: TownHallJournalState;
}

export interface TownHallBroadcastRecipient {
  readonly target: TownHallAddress;
  readonly packetId: string;
  readonly status: TownHallJournalState;
}

export interface TownHallBroadcastSnapshot {
  readonly journalKey: string;
  readonly plan: TownHallPlan;
  readonly publication: TownHallBroadcastPublication;
  readonly recipients: readonly TownHallBroadcastRecipient[];
}

export interface TownHallBroadcastCreateResult {
  readonly created: boolean;
  readonly broadcast: TownHallBroadcastSnapshot;
}

export interface SqlRow {
  [key: string]: unknown;
}

export interface SqlStatement {
  all<T extends SqlRow = SqlRow>(...parameters: unknown[]): T[];
  run(...parameters: unknown[]): unknown;
}

export interface TownHallJournalDatabase {
  prepare(sql: string): SqlStatement;
}

export type TownHallPeerState = Parameters<typeof currentPeerDestination>[0];

export interface TownHallJournalStateStore extends TownHallPeerState {
  db: TownHallJournalDatabase;
  transaction<T>(operation: () => T): T;
  receipt(discordId: string | null, kind: string, detail: Record<string, unknown>): void;
  readMachineId(): string | null;
}

export interface TownHallJournalErrorClass {
  new (message: string): Error;
}

export interface TownHallJournalDependencies {
  BindingError: TownHallJournalErrorClass;
  StateCorruptError: TownHallJournalErrorClass;
  discordNonce(messageId: string, partIndex?: number): string;
}

export interface TownHallJournalHandlers {
  createTownHallBroadcast(state: TownHallJournalStateStore, input: TownHallBroadcastInput): TownHallBroadcastCreateResult;
  getTownHallBroadcast(state: TownHallJournalStateStore, journalKey: string): TownHallBroadcastSnapshot | null;
  listTownHallBroadcasts(state: TownHallJournalStateStore): TownHallBroadcastSnapshot[];
  authorizeTownHallChild(state: TownHallJournalStateStore, child: TownHallChildPacket, machineId?: string | null): TownHallChildAuthorization;
}
