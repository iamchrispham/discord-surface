const MAX_PENDING_TRANSCRIPT_SEARCHES = 2;

const SEARCH_BLOCK = { FOLDER: 'folder', CAPACITY: 'capacity' } as const;
export type TranscriptSearchBlock = { kind: typeof SEARCH_BLOCK.FOLDER } |
  { kind: typeof SEARCH_BLOCK.CAPACITY; sessions: { nativeId: string; root: string }[] };

export class TranscriptSearchCapacity {
  private readonly pending = new Map<string, string>();
  private readonly waiters = new Set<{ root: string; admit: () => void }>();

  isFolderBusy(root: string): boolean {
    return this.pending.has(root);
  }

  available(root: string): boolean {
    return !this.isFolderBusy(root) && this.pending.size < MAX_PENDING_TRANSCRIPT_SEARCHES;
  }

  whenAvailable(root: string, admit: () => void): (() => void) | undefined {
    const waiter = { root, admit };
    this.waiters.add(waiter);
    if (this.available(root)) this.serveLine();
    return this.waiters.has(waiter) ? () => this.waiters.delete(waiter) : undefined;
  }

  private serveLine(): void {
    for (const waiter of this.waiters) {
      if (this.pending.size === MAX_PENDING_TRANSCRIPT_SEARCHES) return;
      if (!this.available(waiter.root)) continue;
      this.waiters.delete(waiter);
      waiter.admit();
    }
  }

  blockage(root: string): TranscriptSearchBlock | undefined {
    if (this.isFolderBusy(root)) return { kind: SEARCH_BLOCK.FOLDER };
    if (this.pending.size >= MAX_PENDING_TRANSCRIPT_SEARCHES) {
      return { kind: SEARCH_BLOCK.CAPACITY, sessions: [...this.pending].map(([root, nativeId]) => ({ root, nativeId })) };
    }
    return undefined;
  }

  start(root: string, nativeId: string, search: () => Promise<string | null>, settle: (file: string | null) => void): void {
    this.pending.set(root, nativeId);
    const finish = (file: string | null) => {
      this.pending.delete(root);
      try { settle(file); } finally { this.serveLine(); }
    };
    void Promise.resolve().then(search).then(finish, () => finish(null));
  }
}
