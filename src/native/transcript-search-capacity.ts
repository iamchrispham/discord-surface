const MAX_PENDING_TRANSCRIPT_SEARCHES = 2;

const SEARCH_BLOCK = { FOLDER: 'folder', CAPACITY: 'capacity' } as const;
export type TranscriptSearchBlock = { kind: typeof SEARCH_BLOCK.FOLDER } |
  { kind: typeof SEARCH_BLOCK.CAPACITY; sessions: { nativeId: string; root: string }[] };

export class TranscriptSearchCapacity {
  private readonly pending = new Map<string, { nativeId: string; released: AbortController }>();

  releaseSignal(root: string): AbortSignal | undefined {
    return this.pending.get(root)?.released.signal;
  }

  available(root: string): boolean {
    return !this.pending.has(root) && this.pending.size < MAX_PENDING_TRANSCRIPT_SEARCHES;
  }

  blockage(root: string): TranscriptSearchBlock | undefined {
    if (this.pending.has(root)) return { kind: SEARCH_BLOCK.FOLDER };
    if (this.pending.size >= MAX_PENDING_TRANSCRIPT_SEARCHES) {
      return { kind: SEARCH_BLOCK.CAPACITY, sessions: [...this.pending].map(([root, { nativeId }]) => ({ root, nativeId })) };
    }
    return undefined;
  }

  start(root: string, nativeId: string, search: () => Promise<string | null>, settle: (file: string | null) => void): boolean {
    if (!this.available(root)) return false;
    const released = new AbortController();
    this.pending.set(root, { nativeId, released });
    const finish = (file: string | null) => {
      this.pending.delete(root);
      try { settle(file); } finally { released.abort(); }
    };
    void Promise.resolve().then(search).then(finish, () => finish(null));
    return true;
  }
}
