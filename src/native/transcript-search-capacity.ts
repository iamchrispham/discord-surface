const MAX_PENDING_TRANSCRIPT_SEARCHES = 2;

export class TranscriptSearchCapacity {
  private readonly pending = new Set<AbortSignal>();
  private readonly waiters = new Set<() => void>();

  async run<T>(signal: AbortSignal, search: () => Promise<T>): Promise<T | undefined> {
    while (!signal.aborted) {
      if (this.pending.size < MAX_PENDING_TRANSCRIPT_SEARCHES) {
        this.pending.add(signal);
        try {
          return await search();
        } finally {
          this.pending.delete(signal);
          this.notify();
        }
      }
      if ([...this.pending].every(owner => owner.aborted)) return undefined;
      await new Promise<void>(resolve => this.waiters.add(resolve));
    }
    return undefined;
  }

  notify(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
}
