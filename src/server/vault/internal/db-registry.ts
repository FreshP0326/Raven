import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

export interface ManagedDbClient {
  readonly id: string;
  readonly kind: "read-pool" | "color-worker" | "derived-worker" | "writer" | "snapshot-reader" | "ephemeral";
  stopAndJoin(gracefulMs: number, hardTimeoutMs: number): Promise<void>;
}

/**
 * Centralized registry of EVERY mounted-runtime client holding a SQLite handle to `library.db`
 * (or recovery/restore working copies during mounted lifecycle).
 * Covers long-lived clients (ReadPool, ColorScanEngine, DerivedWorkers, Writer) AND
 * short-lived ephemeral handles via `withRegisteredDb()` so `stopAllAndJoin()` structurally
 * guarantees zero lingering runtime SQLite handles before rename or Safe Eject.
 * (Offline pre-mount helpers such as `probeVaultMetadata` and `createVaultDirectory` run outside
 * mounted runtime and manage their own VaultOwnerLock / short-lived read handles.)
 */
export class DbConnectionRegistry {
  private readonly clients = new Map<string, ManagedDbClient>();

  register(client: ManagedDbClient): () => void {
    this.clients.set(client.id, client);
    return () => {
      this.clients.delete(client.id);
    };
  }

  /**
   * Open a short-lived SQLite handle registered in this registry and guaranteed closed & unregistered on exit.
   */
  async withRegisteredDb<T>(
    dbPath: string,
    opts: Database.Options | undefined,
    fn: (db: Database.Database) => T | Promise<T>,
    label = "ephemeral",
  ): Promise<T> {
    const db = new Database(dbPath, opts);
    const id = `${label}:${randomUUID()}`;
    let closed = false;
    const closeNow = () => {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        // ignore if already closed
      }
    };
    const unregister = this.register({
      id,
      kind: "ephemeral",
      stopAndJoin: async () => {
        closeNow();
      },
    });
    try {
      return await fn(db);
    } finally {
      closeNow();
      unregister();
    }
  }

  list(): ManagedDbClient[] {
    return [...this.clients.values()];
  }

  get size(): number {
    return this.clients.size;
  }

  /**
   * Stops non-writer clients FIRST (so WAL checkpoint on writer sees zero active readers),
   * then invokes optional preWriterStopHook (e.g. wal_checkpoint(TRUNCATE) + fsync),
   * then stops the writer client last.
   */
  async stopAllAndJoin(opts: {
    gracefulMs?: number;
    hardTimeoutMs?: number;
    beforeWriterClose?: () => Promise<void>;
  } = {}): Promise<void> {
    const gracefulMs = opts.gracefulMs ?? 5_000;
    const hardTimeoutMs = opts.hardTimeoutMs ?? 10_000;

    const nonWriters = [...this.clients.values()].filter((c) => c.kind !== "writer");
    await Promise.all(
      nonWriters.map(async (client) => {
        await client.stopAndJoin(gracefulMs, hardTimeoutMs);
        this.clients.delete(client.id);
      }),
    );

    if (opts.beforeWriterClose) {
      await opts.beforeWriterClose();
    }

    const writers = [...this.clients.values()].filter((c) => c.kind === "writer");
    for (const writer of writers) {
      await writer.stopAndJoin(gracefulMs, hardTimeoutMs);
      this.clients.delete(writer.id);
    }

    if (this.clients.size > 0) {
      const remaining = [...this.clients.values()].map((c) => `${c.kind}:${c.id}`).join(", ");
      throw new Error(`DbConnectionRegistry still has active clients after stopAllAndJoin: ${remaining}`);
    }
  }
}
