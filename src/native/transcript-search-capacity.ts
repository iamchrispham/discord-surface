const MAX_PENDING_TRANSCRIPT_SEARCHES = 2;

const SEARCH_BLOCK = { FOLDER: 'folder', CAPACITY: 'capacity' } as const;
export type TranscriptSearchBlock = { kind: typeof SEARCH_BLOCK.FOLDER } |
  { kind: typeof SEARCH_BLOCK.CAPACITY; sessions: { nativeId: string; root: string }[] };

export class TranscriptSearchCapacity {
  private readonly pending = new Map<string, string>();

  hasPending(root: string): boolean {
    return this.pending.has(root);
  }

  available(root: string): boolean {
    return !this.hasPending(root) && this.pending.size < MAX_PENDING_TRANSCRIPT_SEARCHES;
  }

  blockage(root: string): TranscriptSearchBlock | undefined {
    if (this.hasPending(root)) return { kind: SEARCH_BLOCK.FOLDER };
    if (this.pending.size >= MAX_PENDING_TRANSCRIPT_SEARCHES) {
      return { kind: SEARCH_BLOCK.CAPACITY, sessions: [...this.pending].map(([root, nativeId]) => ({ root, nativeId })) };
    }
    return undefined;
  }

  start<T>(root: string, nativeId: string, search: () => Promise<T>): Promise<T> | undefined {
    if (!this.available(root)) return undefined;
    this.pending.set(root, nativeId);
    return Promise.resolve().then(search).finally(() => { this.pending.delete(root); });
  }
}
