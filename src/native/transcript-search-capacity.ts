const MAX_PENDING_TRANSCRIPT_SEARCHES = 2;

export class TranscriptSearchCapacity {
  private readonly pending = new Map<string, string>();

  hasPending(root: string): boolean {
    return this.pending.has(root);
  }

  available(root: string): boolean {
    return !this.hasPending(root) && this.pending.size < MAX_PENDING_TRANSCRIPT_SEARCHES;
  }

  start<T>(root: string, nativeId: string, search: () => Promise<T>): Promise<T> | undefined {
    if (!this.available(root)) return undefined;
    this.pending.set(root, nativeId);
    return Promise.resolve().then(search).finally(() => { this.pending.delete(root); });
  }
}
