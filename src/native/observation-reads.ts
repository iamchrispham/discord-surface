import type { NativeState, NativeStateExports } from './contracts';

const { MESSAGE_STATES } = require('../../src/state') as NativeStateExports;
const { storeVersionToken } = require('../../src/state/read-version') as {
  storeVersionToken: (db: ObservationConnection, local: number, external: number) => symbol;
};
const { scheduleImmediate } = require('../../src/scheduled-callback') as {
  scheduleImmediate: (label: string, callback: () => void) => unknown;
};

interface SnapshotRow {
  local: number;
  external: number;
  discord_id: string | null;
}

interface ObservationStatement {
  all: (local: number | null, external: number | null, ids: string, submitted: string) => SnapshotRow[];
}

interface ObservationConnection {
  prepare: (sql: string) => ObservationStatement;
}

interface Snapshot {
  local: number;
  external: number;
  version: symbol;
  submitted: Set<string>;
}

interface ObservationRequest {
  signal?: AbortSignal;
  resolve: (snapshot?: Snapshot) => void;
}

const pendingSql = `WITH stamp AS (SELECT total_changes() AS local, data_version AS external FROM pragma_data_version)
  SELECT local, external, messages.discord_id
    FROM stamp
    LEFT JOIN json_each(CASE WHEN local IS NOT ? OR external IS NOT ? THEN ? ELSE '[]' END) AS watched ON true
    LEFT JOIN messages ON messages.discord_id=watched.value AND messages.state=?`;

class ObservationReads {
  private readonly watched = new Map<string, number>();
  private requests: ObservationRequest[] = [];
  private statement?: ObservationStatement;
  private snapshot?: Snapshot;

  constructor(private readonly db: ObservationConnection) {}

  subscribe(id: string, signal?: AbortSignal) {
    if (!this.watched.has(id)) this.snapshot = undefined;
    this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    return {
      read: async () => {
        if (signal?.aborted) return undefined;
        const snapshot = await new Promise<Snapshot | undefined>(resolve => {
          this.requests.push({ signal, resolve });
          if (this.requests.length === 1) scheduleImmediate('submitted observation read', () => this.flush());
        });
        return snapshot && { version: snapshot.version, submitted: snapshot.submitted.has(id) };
      },
      close: () => {
        const remaining = (this.watched.get(id) ?? 1) - 1;
        if (remaining > 0) this.watched.set(id, remaining);
        else this.watched.delete(id);
        if (this.watched.size === 0) this.snapshot = undefined;
      }
    };
  }

  private flush(): void {
    const requests = this.requests;
    this.requests = [];
    let snapshot;
    try {
      if (this.watched.size && requests.some(({ signal }) => !signal?.aborted)) snapshot = this.read();
    } catch {
      this.snapshot = undefined;
      // Each observer falls back to its existing live reads.
    } finally {
      for (const { signal, resolve } of requests) resolve(signal?.aborted ? undefined : snapshot);
    }
  }

  private read(): Snapshot {
    this.statement ??= this.db.prepare(pendingSql);
    const previous = this.snapshot;
    const rows = this.statement.all(previous?.local ?? null, previous?.external ?? null,
      JSON.stringify([...this.watched.keys()]), MESSAGE_STATES.SUBMITTED);
    const { local, external } = rows[0];
    if (previous?.local === local && previous.external === external) return previous;
    const submitted = new Set(rows.flatMap(row => row.discord_id === null ? [] : [row.discord_id]));
    return this.snapshot = { local, external, submitted, version: storeVersionToken(this.db, local, external) };
  }
}

const readsByDatabase = new WeakMap<object, ObservationReads>();

export function watchSubmittedRow(state: NativeState, id: string, signal?: AbortSignal) {
  const db = state.db as ObservationConnection | null | undefined;
  if (typeof db?.prepare !== 'function') return undefined;
  let reads = readsByDatabase.get(db);
  if (!reads) {
    reads = new ObservationReads(db);
    readsByDatabase.set(db, reads);
  }
  return reads.subscribe(id, signal);
}
