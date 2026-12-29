import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import {
  evaluateColorMatchScalars,
  evaluateGrayscaleMatchScalars,
  normalizePalettes,
  packRgb,
  PRESENCE_HAS_MARKED,
  rgbToLab,
} from "../color-core.js";
import {
  buildFullBootstrapSql,
  createSoA,
  DEFAULT_BOOTSTRAP_CHUNK_SIZE,
  estimateLiveBlobCapacity,
  scanSoABuffers,
  syncIncrementalOnDb,
  upsertRawRowIntoSoA,
  type ColorCoreOps,
  type ColorScanRequest,
  type ColorScanResponse,
  type RawBlobColorRow,
  type SoABuffers,
} from "./color-scan-soa.js";
import type { DbConnectionRegistry } from "./db-registry.js";
import type { VaultWriterGateway } from "./writer-gateway.js";

export type { ColorScanRequest, ColorScanResponse } from "./color-scan-soa.js";

const COLOR_CORE_OPS: ColorCoreOps = {
  PRESENCE_HAS_MARKED,
  evaluateColorMatchScalars,
  evaluateGrayscaleMatchScalars,
  normalizePalettes,
  packRgb,
  rgbToLab,
};

interface WorkerReply {
  type?: string;
  id?: number;
  ok?: boolean;
  aborted?: boolean;
  scanOk?: boolean;
  appliedRev?: number;
  liveBlobCount?: number;
  matchedBlobIds?: Int32Array;
  error?: string;
}

interface PendingWorkerRequest {
  resolve: (reply: WorkerReply) => void;
  reject: (err: Error) => void;
}

function resolveColorWorkerEntryPath(): string {
  const jsPath = fileURLToPath(new URL("./color-scan-thread.js", import.meta.url));
  if (existsSync(jsPath)) return jsPath;
  return fileURLToPath(new URL("./color-scan-thread.ts", import.meta.url));
}

/**
 * S3 ColorScanEngine:
 * - Lazily spawns a dedicated `worker_threads.Worker` (`color-scan-thread.ts`/`.js`) on first color query
 *   so `mount()` opens ZERO extra SQLite handles and bootstrap/sync/CIEDE2000 scan NEVER block the main loop.
 * - Uses `library_stats` (fallback single-aggregate MIN/MAX bounds) instead of a full `COUNT(*)` scan.
 * - Projects `palettes_json` conditionally only when `PRESENCE_HAS_MARKED` is set, with `.raw()` tuples & 8192-row chunks.
 * - Retains synchronous `coldBootstrap()`, `syncIncremental()`, `scan()` fallbacks for direct unit tests.
 * - Registered with `DbConnectionRegistry` so `stopAndJoin()` / `safeEject()` cleanly aborts mid-bootstrap and releases handles.
 */
export class ColorScanEngine {
  private worker: Worker | null = null;
  private workerAbortFlag: Int32Array | null = null;
  private readonly dyingWorkers = new Set<Worker>();
  private readonly pending = new Map<number, PendingWorkerRequest>();
  private nextReqId = 1;
  private bootstrapPromise: Promise<number> | null = null;
  private syncPromise: Promise<number> | null = null;
  private resyncRequested = false;
  private stopPromise: Promise<void> | null = null;

  private localDb: Database.Database | null = null;
  private localBuffers: SoABuffers = createSoA(64);
  private localHasState = false;
  private localAppliedRev = -1;

  private unregisterClient: (() => void) | null = null;
  private appliedRev = -1;
  private liveBlobCount = 0;
  private warming = false;
  private stopping = false;
  private closed = false;
  private revWaiters: Array<{ targetRev: number; resolve: (ok: boolean) => void; timer: NodeJS.Timeout }> = [];

  constructor(
    readonly dbPath: string,
    private readonly registry: DbConnectionRegistry,
  ) {
    this.unregisterClient = this.registry.register({
      id: `color-scan:${dbPath}`,
      kind: "color-worker",
      stopAndJoin: async (gracefulMs, hardTimeoutMs) => {
        await this.stopAndJoin(gracefulMs, hardTimeoutMs);
      },
    });
  }

  getAppliedRev(): number {
    return this.appliedRev;
  }

  getLiveBlobCount(): number {
    return this.localHasState && !this.worker ? this.localBuffers.count : this.liveBlobCount;
  }

  hasOpenHandle(): boolean {
    return this.worker !== null || this.localDb !== null || this.dyingWorkers.size > 0;
  }

  private ensureLocalDb(): Database.Database {
    if (this.closed) throw new Error("ColorScanEngine is closed");
    if (!this.localDb) {
      this.localDb = new Database(this.dbPath, { readonly: true });
      this.localDb.pragma("busy_timeout = 5000");
    }
    return this.localDb;
  }

  private closeLocalDb(): void {
    if (this.localDb) {
      try {
        this.localDb.close();
      } catch {
        // ignore if already closed
      } finally {
        this.localDb = null;
      }
    }
  }

  countLiveBlobsInDb(): number {
    if (this.closed) return 0;
    const db = this.ensureLocalDb();
    try {
      const row = db.prepare("SELECT blobs AS c FROM library_stats WHERE id = 1 AND ready = 1").get() as
        | { c: number }
        | undefined;
      if (row && Number.isFinite(row.c) && row.c >= 0) return row.c;
    } catch {
      // Minimal test schemas may omit library_stats.
    }
    const row = db.prepare("SELECT COUNT(*) AS c FROM blobs WHERE gc_state = 'live'").get() as { c: number };
    return row.c;
  }

  private ensureWorker(): Worker {
    if (this.closed || this.stopping) {
      throw new Error("ColorScanEngine is closed");
    }
    if (this.worker) return this.worker;

    const entryPath = resolveColorWorkerEntryPath();
    const abortBuffer = new SharedArrayBuffer(4);
    const abortView = new Int32Array(abortBuffer);
    const worker = new Worker(entryPath, {
      workerData: { dbPath: this.dbPath, abortBuffer },
      execArgv: entryPath.endsWith(".js") || process.features?.typescript ? [] : undefined,
    });
    this.worker = worker;
    this.workerAbortFlag = abortView;

    worker.on("message", (msg: WorkerReply) => {
      if (this.worker !== worker) return;
      if (msg.type === "ready" || msg.id === undefined) return;
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        req.resolve(msg);
      } else {
        req.reject(new Error(msg.error ?? "ColorScanThread error"));
      }
    });

    worker.on("error", (err) => {
      if (this.worker !== worker) return;
      this.handleWorkerCrash(worker, err instanceof Error ? err : new Error(String(err)), false);
    });

    worker.on("exit", (code) => {
      this.dyingWorkers.delete(worker);
      if (this.worker !== worker) return;
      if (!this.stopping && !this.closed) {
        this.handleWorkerCrash(worker, new Error(`ColorScanThread exited unexpectedly (code=${code})`), true);
      } else {
        this.worker = null;
        this.workerAbortFlag = null;
      }
    });

    return worker;
  }

  private handleWorkerCrash(crashedWorker: Worker, err: Error, alreadyExited: boolean): void {
    this.worker = null;
    this.workerAbortFlag = null;
    this.warming = false;
    this.bootstrapPromise = null;
    this.syncPromise = null;
    this.resyncRequested = false;
    if (!alreadyExited) {
      this.dyingWorkers.add(crashedWorker);
      crashedWorker.once("exit", () => {
        this.dyingWorkers.delete(crashedWorker);
      });
      void crashedWorker.terminate().catch(() => undefined);
    } else {
      this.dyingWorkers.delete(crashedWorker);
    }
    if (!this.localHasState) {
      this.appliedRev = -1;
      this.liveBlobCount = 0;
    }
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id);
      req.reject(err);
    }
    this.wakeWaitersFalse();
  }

  private sendWorkerRequest(
    message:
      | { op: "bootstrap"; chunkSize: number }
      | { op: "sync" }
      | { op: "scan"; req: ColorScanRequest }
      | { op: "close" },
  ): Promise<WorkerReply> {
    const worker = this.ensureWorker();
    const id = this.nextReqId++;
    return new Promise<WorkerReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, ...message });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Build off-thread on the first color query, yielding between keyset chunks. */
  async coldBootstrapAsync(chunkSize = DEFAULT_BOOTSTRAP_CHUNK_SIZE): Promise<number> {
    if (this.closed || this.stopping) return -1;
    if (this.bootstrapPromise) return this.bootstrapPromise;

    this.warming = true;
    const promise = this.sendWorkerRequest({ op: "bootstrap", chunkSize })
      .then((reply) => {
        if (this.closed || this.stopping || reply.aborted) {
          this.wakeWaitersFalse();
          return -1;
        }
        this.localHasState = false;
        this.localAppliedRev = -1;
        this.appliedRev = reply.appliedRev ?? -1;
        this.liveBlobCount = reply.liveBlobCount ?? 0;
        this.warming = false;
        this.notifyWaiters();
        if (this.revWaiters.some((w) => w.targetRev > this.appliedRev)) {
          void this.syncIncrementalAsync().catch(() => this.wakeWaitersFalse());
        }
        return this.appliedRev;
      })
      .catch((err) => {
        this.warming = false;
        this.wakeWaitersFalse();
        throw err;
      })
      .finally(() => {
        this.warming = false;
        if (this.bootstrapPromise === promise) {
          this.bootstrapPromise = null;
        }
      });

    this.bootstrapPromise = promise;
    return promise;
  }

  async syncIncrementalAsync(): Promise<number> {
    if (this.closed || this.stopping || this.warming || this.appliedRev < 0) {
      return this.appliedRev;
    }
    if (!this.worker) {
      return this.localHasState ? this.syncIncrementalLocal() : this.appliedRev;
    }
    if (this.syncPromise) {
      this.resyncRequested = true;
      return this.syncPromise;
    }

    const prevRev = this.appliedRev;
    this.resyncRequested = false;
    let succeeded = false;
    const promise = this.sendWorkerRequest({ op: "sync" })
      .then((reply) => {
        if (this.closed || this.stopping || reply.aborted) {
          this.wakeWaitersFalse();
          return this.appliedRev;
        }
        succeeded = true;
        if (typeof reply.appliedRev === "number") this.appliedRev = reply.appliedRev;
        if (typeof reply.liveBlobCount === "number") this.liveBlobCount = reply.liveBlobCount;
        this.notifyWaiters();
        return this.appliedRev;
      })
      .catch((err) => {
        this.wakeWaitersFalse();
        throw err;
      })
      .finally(() => {
        if (this.syncPromise === promise) {
          this.syncPromise = null;
        }
        if (
          succeeded &&
          !this.closed &&
          !this.stopping &&
          this.worker &&
          (this.resyncRequested ||
            (this.appliedRev > prevRev && this.revWaiters.some((w) => w.targetRev > this.appliedRev)))
        ) {
          void this.syncIncrementalAsync().catch(() => this.wakeWaitersFalse());
        }
      });

    this.syncPromise = promise;
    return promise;
  }

  /**
   * Explicit single-snapshot synchronous rebuild for callers that require an immediate in-process refresh.
   */
  coldBootstrap(): number {
    const db = this.ensureLocalDb();
    let targetRev = 0;
    let nextBuf: SoABuffers;

    const tx = db.transaction(() => {
      const revRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as {
        value: string | number;
      };
      targetRev = Number(revRow.value);
      const cap = Math.max(64, estimateLiveBlobCapacity(db) + 16);
      nextBuf = createSoA(cap);
      const stmt = db.prepare(buildFullBootstrapSql(PRESENCE_HAS_MARKED)).raw();
      for (const row of stmt.iterate() as IterableIterator<RawBlobColorRow>) {
        upsertRawRowIntoSoA(nextBuf, row, COLOR_CORE_OPS);
      }
    });
    tx();

    // Atomic buffer swap
    this.localBuffers = nextBuf!;
    this.localHasState = true;
    this.localAppliedRev = targetRev;
    this.appliedRev = targetRev;
    this.liveBlobCount = this.localBuffers.count;
    this.notifyWaiters();

    // Re-check immediately in case Writer advanced color_revision during cold bootstrap
    this.syncIncrementalLocal();
    return this.appliedRev;
  }

  private syncIncrementalLocal(): number {
    if (!this.localHasState || this.closed || this.warming || this.localAppliedRev < 0) {
      return this.localAppliedRev >= 0 ? this.localAppliedRev : this.appliedRev;
    }
    const db = this.ensureLocalDb();
    const nextRev = syncIncrementalOnDb(db, this.localBuffers, this.localAppliedRev, COLOR_CORE_OPS);
    this.liveBlobCount = this.localBuffers.count;
    this.localAppliedRev = nextRev;
    if (nextRev > this.appliedRev) {
      this.appliedRev = nextRev;
      this.notifyWaiters();
    }
    return this.localAppliedRev;
  }

  /**
   * Single-snapshot O(Δ) incremental sync:
   * - In synchronous fallback mode, updates local SoA buffers inline.
   * - In worker-thread mode, dispatches non-blocking async sync so `onCommittedColorRev` never touches SQLite on main thread.
   */
  syncIncremental(): number {
    if (this.closed || this.stopping || this.warming || this.appliedRev < 0) {
      return this.appliedRev;
    }
    if (this.localHasState && !this.worker) {
      return this.syncIncrementalLocal();
    }
    if (this.worker) {
      if (this.syncPromise) {
        this.resyncRequested = true;
      } else {
        void this.syncIncrementalAsync().catch(() => undefined);
      }
    }
    return this.appliedRev;
  }

  /**
   * P2 tombstone pruning watermark (prevents unbounded growth of blob_color_tombstones).
   */
  async pruneTombstones(writer: VaultWriterGateway): Promise<number> {
    if (this.closed || this.stopping || this.warming) return 0;
    if (this.appliedRev < 0) {
      return writer.execute(
        (db) => {
          if (this.appliedRev >= 0 || this.warming) return 0;
          const safeWatermark = Number(
            db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").pluck().get(),
          );
          if (safeWatermark <= 0) return 0;
          return db.prepare("DELETE FROM blob_color_tombstones WHERE rev <= ?").run(safeWatermark).changes;
        },
        { priority: "P2", label: "prune-color-tombstones" },
      );
    }

    const safeWatermark = this.worker ? await this.syncIncrementalAsync() : this.syncIncrementalLocal();
    if (safeWatermark <= 0) return 0;
    return writer.execute(
      (db) => db.prepare("DELETE FROM blob_color_tombstones WHERE rev <= ?").run(safeWatermark).changes,
      { priority: "P2", label: "prune-color-tombstones" },
    );
  }

  async waitForRevision(targetRev: number, timeoutMs = 5_000): Promise<boolean> {
    if (this.closed || this.stopping) return false;
    if (this.appliedRev >= targetRev && (this.worker !== null || this.localHasState)) {
      return true;
    }

    if (this.appliedRev < 0) {
      if (!this.bootstrapPromise) {
        void this.coldBootstrapAsync().catch(() => this.wakeWaitersFalse());
      }
    } else if (this.worker !== null) {
      if (!this.syncPromise) {
        void this.syncIncrementalAsync().catch(() => this.wakeWaitersFalse());
      } else {
        this.resyncRequested = true;
      }
    } else if (this.localHasState) {
      this.syncIncrementalLocal();
      if (this.appliedRev >= targetRev) return true;
    }

    if (this.appliedRev >= targetRev && (this.worker !== null || this.localHasState)) {
      return true;
    }

    return new Promise<boolean>((resolve) => {
      const entry = {
        targetRev,
        resolve: (ok: boolean) => {
          clearTimeout(entry.timer);
          resolve(ok);
        },
        timer: setTimeout(() => {
          const idx = this.revWaiters.indexOf(entry);
          if (idx >= 0) this.revWaiters.splice(idx, 1);
          resolve(this.appliedRev >= targetRev && (this.worker !== null || this.localHasState));
        }, timeoutMs),
      };
      this.revWaiters.push(entry);
    });
  }

  private notifyWaiters(): void {
    const remaining: typeof this.revWaiters = [];
    for (const w of this.revWaiters) {
      if (this.appliedRev >= w.targetRev) {
        w.resolve(true);
      } else {
        remaining.push(w);
      }
    }
    this.revWaiters = remaining;
  }

  private wakeWaitersFalse(): void {
    const waiters = this.revWaiters.splice(0);
    for (const w of waiters) {
      w.resolve(false);
    }
  }

  async scanAsync(req: ColorScanRequest): Promise<ColorScanResponse> {
    // Respect instance-level monkey patches (e.g., wide-color unit tests overriding `color.scan`).
    if (this.scan !== ColorScanEngine.prototype.scan) {
      return Promise.resolve(this.scan(req));
    }
    if (this.closed || this.stopping) {
      return { ok: false, appliedRev: -1, liveBlobCount: 0 };
    }
    if (this.localHasState && !this.worker) {
      return this.scan(req);
    }
    if (!this.worker || this.appliedRev < 0) {
      return { ok: false, appliedRev: this.appliedRev, liveBlobCount: this.liveBlobCount };
    }

    try {
      const reply = await this.sendWorkerRequest({ op: "scan", req });
      if (typeof reply.appliedRev === "number") this.appliedRev = reply.appliedRev;
      if (typeof reply.liveBlobCount === "number") this.liveBlobCount = reply.liveBlobCount;
      if (!reply.scanOk || reply.aborted || !reply.matchedBlobIds) {
        return { ok: false, appliedRev: this.appliedRev, liveBlobCount: this.liveBlobCount };
      }
      return {
        ok: true,
        appliedRev: this.appliedRev,
        liveBlobCount: this.liveBlobCount,
        matchedBlobIds: reply.matchedBlobIds,
      };
    } catch {
      if (this.closed || this.stopping) {
        return { ok: false, appliedRev: -1, liveBlobCount: 0 };
      }
      return { ok: false, appliedRev: -1, liveBlobCount: 0 };
    }
  }

  scan(req: ColorScanRequest): ColorScanResponse {
    if (this.closed || this.stopping) {
      return { ok: false, appliedRev: -1, liveBlobCount: 0 };
    }
    if (!this.localHasState && this.appliedRev >= 0) {
      this.coldBootstrap();
    }
    if (this.localAppliedRev < req.requiredRevision) {
      this.syncIncrementalLocal();
    }
    if (!this.localHasState || this.localAppliedRev !== req.requiredRevision) {
      return { ok: false, appliedRev: this.localAppliedRev >= 0 ? this.localAppliedRev : this.appliedRev, liveBlobCount: this.getLiveBlobCount() };
    }

    const matchedBlobIds = scanSoABuffers(this.localBuffers, req, COLOR_CORE_OPS);
    if (!matchedBlobIds) {
      return { ok: false, appliedRev: this.localAppliedRev, liveBlobCount: this.localBuffers.count };
    }

    return {
      ok: true,
      appliedRev: this.localAppliedRev,
      liveBlobCount: this.localBuffers.count,
      matchedBlobIds,
    };
  }

  async stopAndJoin(gracefulMs = 5_000, hardTimeoutMs = 10_000): Promise<void> {
    if (this.stopPromise) return this.stopPromise;

    this.closed = true;
    this.stopping = true;
    this.warming = false;
    this.bootstrapPromise = null;
    this.syncPromise = null;
    this.resyncRequested = false;
    this.localHasState = false;
    this.localAppliedRev = -1;
    this.wakeWaitersFalse();
    if (this.workerAbortFlag) {
      Atomics.store(this.workerAbortFlag, 0, 1);
    }
    this.closeLocalDb();

    const shutdownErr = new Error("ColorScanEngine shutting down");
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id);
      req.reject(shutdownErr);
    }

    const worker = this.worker;
    const dying = [...this.dyingWorkers];
    if (!worker && dying.length === 0) {
      if (this.unregisterClient) {
        this.unregisterClient();
        this.unregisterClient = null;
      }
      return;
    }

    const joinPromises: Array<Promise<void>> = [];

    if (worker) {
      joinPromises.push(
        new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(gracefulTimer);
            clearTimeout(hardTimer);
            this.worker = null;
            this.workerAbortFlag = null;
            this.dyingWorkers.delete(worker);
            fn();
          };

          const gracefulTimer = setTimeout(() => {
            void worker.terminate().catch(() => undefined);
          }, Math.min(gracefulMs, 2_000));

          const hardTimer = setTimeout(() => {
            finish(() => reject(new Error(`ColorScanThread failed to exit within ${hardTimeoutMs}ms`)));
          }, hardTimeoutMs);

          worker.once("exit", () => {
            finish(resolve);
          });

          try {
            worker.postMessage({ id: this.nextReqId++, op: "close" });
          } catch {
            void worker.terminate().then(
              () => finish(resolve),
              () => finish(resolve),
            );
          }
        }),
      );
    }

    for (const dead of dying) {
      if (dead === worker) continue;
      joinPromises.push(
        new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(hardTimer);
            this.dyingWorkers.delete(dead);
            fn();
          };
          const hardTimer = setTimeout(() => {
            finish(() => reject(new Error(`Crashed ColorScanThread failed to exit within ${hardTimeoutMs}ms`)));
          }, hardTimeoutMs);
          dead.once("exit", () => {
            finish(resolve);
          });
          void dead.terminate().then(
            () => finish(resolve),
            () => finish(resolve),
          );
        }),
      );
    }

    this.stopPromise = Promise.all(joinPromises)
      .then(() => undefined)
      .finally(() => {
        if (this.unregisterClient) {
          this.unregisterClient();
          this.unregisterClient = null;
        }
      });

    return this.stopPromise;
  }

  close(): void {
    if (!this.worker && this.dyingWorkers.size === 0) {
      this.closed = true;
      this.stopping = true;
      this.warming = false;
      this.resyncRequested = false;
      this.localHasState = false;
      this.localAppliedRev = -1;
      this.wakeWaitersFalse();
      this.closeLocalDb();
      if (this.unregisterClient) {
        this.unregisterClient();
        this.unregisterClient = null;
      }
      return;
    }
    void this.stopAndJoin(1_000, 3_000).catch(() => undefined);
  }
}
