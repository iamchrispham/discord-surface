import { randomUUID } from 'node:crypto';
import { PEER_DESTINATION_STATES, peerDestinationState } from '../../peer/resolution';
import { copyOwner, sameOwner, validOwner } from '../town-hall-publication/journal';
import type { TownHallPublicationOwner } from '../town-hall-publication/types';
import { OWNER_EVIDENCE, OWNER_EVIDENCE_REASON, type ProcessOwnerEvidence } from '../process-owner-evidence';
import { townHallDeliveryRefusal } from './delivery-policy';
import { isTownHallSourceDeleted, TOWN_HALL_SOURCE_DELETED_MESSAGE } from './source-access';
import type { TownHallBroadcastRecipient, TownHallBroadcastSnapshot, TownHallJournalDependencies, TownHallJournalStateStore } from './types';

export const TOWN_HALL_CHILD_POST_RECEIPTS = { PREFIX: 'town-hall-child-post/v1:' } as const;
export const CHILD_POST = {
  RESERVED: 'reserved', IN_FLIGHT: 'in_flight', SENT: 'sent', NOT_SENT: 'not_sent',
  UNKNOWN: 'unknown', RECIPIENT_CHANGED: 'recipient_changed'
} as const;

type ChildPostState = typeof CHILD_POST[keyof typeof CHILD_POST];
type Outcome =
  | { state: typeof CHILD_POST.SENT; messageId: string }
  | { state: typeof CHILD_POST.UNKNOWN | typeof CHILD_POST.NOT_SENT; reason: string; status?: number };
type ChildPost = Readonly<{
  version: 1;
  journalKey: string;
  fingerprint: string;
  packetId: string;
  attemptId: string;
  nonce: string;
  owner: TownHallPublicationOwner;
  state: ChildPostState;
  messageId?: string;
  reason?: string;
  status?: number;
}>;

export type ChildPostStore = TownHallJournalStateStore & Parameters<typeof isTownHallSourceDeleted>[0] & {
  directPostOwnerIdentity(pid: number): TownHallPublicationOwner | null;
  directPostOwnerEvidence(pid: number, owner: TownHallPublicationOwner): ProcessOwnerEvidence;
};

export class TownHallChildPosts {
  constructor(
    private readonly deps: TownHallJournalDependencies,
    private readonly store: ChildPostStore,
    private readonly broadcast: TownHallBroadcastSnapshot
  ) {}

  private recipient(packetId: string): TownHallBroadcastRecipient {
    const recipient = this.broadcast.recipients.find(entry => entry.packetId === packetId);
    if (!recipient) throw new this.deps.BindingError('unknown town-hall recipient packet');
    return recipient;
  }

  private kind(packetId: string): string {
    return `${TOWN_HALL_CHILD_POST_RECEIPTS.PREFIX}${this.broadcast.journalKey}:${packetId}`;
  }

  private read(packetId: string): ChildPost | null {
    const kind = this.kind(packetId);
    const [row] = this.store.db.prepare('SELECT discord_id, detail FROM receipts WHERE kind=? ORDER BY id DESC LIMIT 1').all(kind);
    if (!row) return null;
    const corrupt = () => new this.deps.StateCorruptError('town-hall child post journal is corrupt');
    let post: ChildPost;
    try { post = JSON.parse(String(row.detail)); } catch { throw corrupt(); }
    if (row.discord_id !== null || !post || post.version !== 1 || post.packetId !== packetId ||
        post.journalKey !== this.broadcast.journalKey || post.fingerprint !== this.broadcast.plan.fingerprint ||
        post.nonce !== this.deps.discordNonce(kind) || !post.attemptId || !validOwner(post.owner ?? null) ||
        !Object.values(CHILD_POST).includes(post.state) ||
        (post.state === CHILD_POST.SENT && !post.messageId)) throw corrupt();
    return post;
  }

  private append(post: ChildPost): ChildPost {
    this.store.receipt(null, this.kind(post.packetId), post);
    return post;
  }

  private observed(post: ChildPost | null): ChildPost | null {
    if (!post || (post.state !== CHILD_POST.RESERVED && post.state !== CHILD_POST.IN_FLIGHT)) return post;
    const evidence = this.store.directPostOwnerEvidence(post.owner.ownerPid, post.owner);
    if (evidence.status === OWNER_EVIDENCE.MATCHING_LIVE) return post;
    if (post.state === CHILD_POST.IN_FLIGHT) {
      return { ...post, state: CHILD_POST.UNKNOWN, reason: 'posting process no longer has a verified owner' };
    }
    if (evidence.status === OWNER_EVIDENCE.ABSENT && evidence.reason !== OWNER_EVIDENCE_REASON.IDENTITY_MISMATCH) {
      return { ...post, state: CHILD_POST.NOT_SENT, reason: 'posting process exited before the request' };
    }
    return post;
  }

  get(packetId: string): ChildPost | null {
    this.recipient(packetId);
    return this.observed(this.read(packetId));
  }

  hasSentMessageId(messageId: string): boolean {
    return this.broadcast.recipients.some(({ packetId }) => {
      const post = this.read(packetId);
      return post?.state === CHILD_POST.SENT && post.messageId === messageId;
    });
  }

  reserve(packetId: string): { claimed: boolean; post: ChildPost } {
    this.recipient(packetId);
    return this.store.transaction(() => {
      const saved = this.read(packetId);
      const current = this.observed(saved);
      if (current && current !== saved) this.append(current);
      if (current && current.state !== CHILD_POST.NOT_SENT) return { claimed: false, post: current };
      const owner = this.store.directPostOwnerIdentity(process.pid);
      if (!validOwner(owner)) throw new this.deps.BindingError('town-hall child post owner identity is unavailable');
      return { claimed: true, post: this.append({
        version: 1, journalKey: this.broadcast.journalKey, fingerprint: this.broadcast.plan.fingerprint, packetId,
        attemptId: randomUUID(), nonce: this.deps.discordNonce(this.kind(packetId)), owner: copyOwner(owner),
        state: CHILD_POST.RESERVED
      }) };
    });
  }

  private owned(packetId: string, attemptId: string, expected: ChildPostState): ChildPost {
    const post = this.read(packetId);
    const owner = this.store.directPostOwnerIdentity(process.pid);
    if (!post || post.attemptId !== attemptId || post.state !== expected || !owner || !sameOwner(owner, post.owner)) {
      throw new this.deps.BindingError('town-hall child post attempt is not owned');
    }
    return post;
  }

  start(packetId: string, attemptId: string, now: () => number): { post: ChildPost; stopped: string | null } {
    const { target } = this.recipient(packetId);
    return this.store.transaction(() => {
      const post = this.owned(packetId, attemptId, CHILD_POST.RESERVED);
      const stopped = isTownHallSourceDeleted(this.store, this.broadcast.plan.source) ? TOWN_HALL_SOURCE_DELETED_MESSAGE
        : townHallDeliveryRefusal(this.store, this.broadcast, now());
      if (stopped) return { post: this.append({ ...post, state: CHILD_POST.NOT_SENT, reason: stopped }), stopped };
      const route = peerDestinationState(this.store, target, null, target.channelId);
      if (this.store.listBindings().some(binding => binding.active && binding.channelId === target.channelId) ||
          route === PEER_DESTINATION_STATES.UNBOUND) {
        return { post: this.append({ ...post, state: CHILD_POST.RECIPIENT_CHANGED }), stopped: null };
      }
      if (route === PEER_DESTINATION_STATES.NOT_READY) {
        return { post: this.append({ ...post, state: CHILD_POST.NOT_SENT, reason: 'recipient is not ready' }), stopped: null };
      }
      return { post: this.append({ ...post, state: CHILD_POST.IN_FLIGHT }), stopped: null };
    });
  }

  record(packetId: string, attemptId: string, outcome: Outcome): ChildPost {
    return this.store.transaction(() => {
      const post = this.owned(packetId, attemptId, CHILD_POST.IN_FLIGHT);
      if (outcome.state === CHILD_POST.SENT && !outcome.messageId) throw new this.deps.BindingError('message id is required');
      return this.append({ ...post, ...outcome });
    });
  }

  settle(packetId: string, attemptId: string, evidence: { messageId: string; nonce: string } | null): ChildPost {
    return this.store.transaction(() => this.settleInTransaction(packetId, attemptId, evidence));
  }

  settleInTransaction(packetId: string, attemptId: string, evidence: { messageId: string; nonce: string } | null): ChildPost {
    this.recipient(packetId);
    const post = this.observed(this.read(packetId));
    if (!post || post.state !== CHILD_POST.UNKNOWN || attemptId !== post.attemptId ||
        (evidence && (!evidence.messageId || evidence.nonce !== post.nonce))) {
      throw new this.deps.BindingError('town-hall child post settlement is not admissible');
    }
    return evidence
      ? this.append({ ...post, state: CHILD_POST.SENT, messageId: evidence.messageId })
      : this.append({ ...post, state: CHILD_POST.NOT_SENT, reason: 'confirmed not sent' });
  }
}
