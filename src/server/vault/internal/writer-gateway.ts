import { existsSync, statSync } from "node:fs";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import type { DbConnectionRegistry } from "./db-registry.js";
import { fsyncFile } from "./portability-fs.js";
import { initLibrarySchema } from "./schema.js";

export type WritePriority = "P0" | "P1" | "P2";
export type WalBackpressureState = "NORMAL" | "PRESSURED" | "REJECTING";

export interface WalThresholds {
  uncheckpointedPressuredBytes: number;
  walFilePressuredBytes: number;
  uncheckpointedRejectingBytes: number;
  walFileRejectingBytes: number;
  uncheckpointedNormalBytes: number;
  walFileNormalBytes: number;
}

export const DEFAULT_WAL_THRESHOLDS: WalThresholds = {
  uncheckpointedPressuredBytes: 512 * 1024 * 1024,
  walFilePressuredBytes: 768 * 1024 * 1024,
  uncheckpointedRejectingBytes: 1024 * 1024 * 1024,
  walFileRejectingBytes: 1536 * 1024 * 1024,
  uncheckpointedNormalBytes: 256 * 1024 * 1024,
  walFileNormalBytes: 512 * 1024 * 1024,
};

export interface WriteCommandOptions {
  priority: WritePriority;
  isRecovery?: boolean;
  estimatedItems?: number;
  estimatedWalBytes?: number;
  label?: string;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

interface QueuedCommand {
  priority: WritePriority;
  isRecovery: boolean;
  label: string;
  fn: (db: Database.Database) => unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export class WalBackpressureError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = "WalBackpressureError";
  }
}

export class WriterSliceLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriterSliceLimitError";
  }
}

/**
 * S1 Schema-Agnostic VaultWriterGateway:
 * - Sole owner of serialized write queue (P0 > P1 > P2 with 10:1 anti-starvation).
 * - Enforces hard per-transaction slice cap (<= 500 assets or <= 64 MiB WAL delta).
 * - Sole owner of dual-signal WAL hysteresis backpressure state machine and checkpoints.
 * - Registers itself with DbConnectionRegistry for deterministic stopAllDbClientsAndJoin().
 */
export class VaultWriterGateway {
  static readonly MAX_ITEMS_PER_TX = 500;
  static readonly MAX_WAL_BYTES_PER_TX = 64 * 1024 * 1024;

  private db: Database.Database | null = null;
  private unregisterClient: (() => void) | null = null;
  private readonly queues: Record<WritePriority, QueuedCommand[]> = { P0: [], P1: [], P2: [] };
  private readonly drainWaiters: Array<() => void> = [];
  private processing = false;
  private closing = false;
  private closed = false;
  private consecutiveP0Count = 0;
  private commitsSinceWalCheck = 0;
  private checkpoint?: Promise<void>;
  private walTimer: NodeJS.Timeout | null = null;
  private walState: WalBackpressureState = "NORMAL";
  private writeSeq = 0;
  private consecutiveNormalSamples = 0;
  private lastUncheckpointedBytes = 0;
  private lastWalFileBytes = 0;
  private pageSize = 4096;
  private readonly thresholds: WalThresholds;
  private readonly bulkIngestMode: boolean;
  private onCommittedColorRev?: (rev: number) => void;
  private onCommittedContentRev?: (rev: string) => void;

  constructor(
    readonly dbPath: string,
    private readonly registry: DbConnectionRegistry,
    opts?: {
      vaultId?: string;
      thresholds?: Partial<WalThresholds>;
      bulkIngestMode?: boolean;
      onCommittedColorRev?: (rev: number) => void;
      onCommittedContentRev?: (rev: string) => void;
    },
  ) {
    this.thresholds = { ...DEFAULT_WAL_THRESHOLDS, ...(opts?.thresholds ?? {}) };
    this.bulkIngestMode = opts?.bulkIngestMode === true;
    this.onCommittedColorRev = opts?.onCommittedColorRev;
    this.onCommittedContentRev = opts?.onCommittedContentRev;
    this.db = new Database(dbPath);
    initLibrarySchema(this.db, { vaultId: opts?.vaultId });
    // Writer executes only short bounded <=500-item slices; temp_store=MEMORY avoids writing temp files to host OS C:\
    this.db.pragma("temp_store = MEMORY");
    if (this.bulkIngestMode) {
      // Bulk ingest keeps more pages in RAM while retaining synchronous=FULL.
      this.db.pragma("cache_size = -512000");
      this.db.pragma("wal_autocheckpoint = 16000");
    } else {
      // Periodic checkpoints run off-thread. Keep a safety ceiling for a stalled worker.
      this.db.pragma("wal_autocheckpoint = 32768");
    }
    this.pageSize = Number(this.db.pragma("page_size", { simple: true })) || 4096;
    this.walTimer = setInterval(() => {
      if (!this.closing && !this.closed && !this.processing) {
        this.scheduleCheckpoint();
      }
    }, this.bulkIngestMode ? 60_000 : 15_000);
    this.walTimer.unref();
    this.unregisterClient = this.registry.register({
      id: `writer:${dbPath}`,
      kind: "writer",
      stopAndJoin: async () => {
        await this.close();
      },
    });
  }

  getWalState(): WalBackpressureState {
    return this.walState;
  }

  isIdle(): boolean {
    return !this.processing && this.queues.P0.length === 0 && this.queues.P1.length === 0 && this.queues.P2.length === 0;
  }

  getWalMetrics(): { state: WalBackpressureState; uncheckpointedBytes: number; walFileBytes: number } {
    return {
      state: this.walState,
      uncheckpointedBytes: this.lastUncheckpointedBytes,
      walFileBytes: this.lastWalFileBytes,
    };
  }

  getWriteSeq(): number {
    return this.writeSeq;
  }

  isCreatorUsageReady(): boolean {
    return this.db?.prepare<[], string>("SELECT value FROM meta WHERE key = 'creator_usage_ready'").pluck().get() === "1";
  }

  getTagCount(): number | undefined {
    return this.db?.prepare<[], number>("SELECT tag_count FROM library_stats WHERE id=1 AND tags_ready=1").pluck().get();
  }

  getLibraryStats() {
    if (!this.db) return null;
    return this.db.prepare<[], { total: number; trash: number; blobs: number }>(
      "SELECT total, trash, blobs FROM library_stats WHERE id=1 AND ready=1",
    ).get() ?? null;
  }

  getCommittedColorRev(): number {
    if (!this.db) return 0;
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as
      | { value: string }
      | undefined;
    return row ? Number(row.value) : 0;
  }

  private folderRevision?: string;
  private tagsRevision?: string;
  private creatorUsageReady?: boolean;

  isCreatorUsageReady(): boolean {
    return (this.creatorUsageReady ??=
      this.db?.prepare<[], string>("SELECT value FROM meta WHERE key = 'creator_usage_ready'").pluck().get() === "1");
  }

  getFolderRevision() {
    return (this.folderRevision ??=
      this.db?.prepare<[], string>("SELECT value FROM meta WHERE key='folder_revision'").pluck().get() ?? "0");
  }

  getTagsRevision() {
    return (this.tagsRevision ??=
      this.db?.prepare<[], string>("SELECT value FROM meta WHERE key='tags_revision'").pluck().get() ?? "0");
  }

  getCommittedContentRev(): string {
    if (!this.db) return "0";
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'content_revision'").get() as
      | { value: string }
      | undefined;
    return row ? String(row.value) : "0";
  }

  /**
   * Run a synchronous read-only query against the writer connection without opening a transaction.
   */
  query<T>(fn: (db: Database.Database) => T): T {
    if (this.closing || this.closed || !this.db) {
      throw new WalBackpressureError("VaultWriterGateway is closing or closed");
    }
    return fn(this.db);
  }

  /**
   * Enqueue a schema-agnostic write command executed inside a single serialized BEGIN IMMEDIATE transaction.
   */
  execute<T>(fn: (db: Database.Database) => T, opts: WriteCommandOptions): Promise<T> {
    if (this.closing || this.closed || !this.db) {
      return Promise.reject(new WalBackpressureError("VaultWriterGateway is closing or closed"));
    }
    if ((opts.estimatedItems ?? 0) > VaultWriterGateway.MAX_ITEMS_PER_TX) {
      return Promise.reject(
        new WriterSliceLimitError(
          `Write slice exceeds MAX_ITEMS_PER_TX (${opts.estimatedItems} > ${VaultWriterGateway.MAX_ITEMS_PER_TX})`,
        ),
      );
    }
    if ((opts.estimatedWalBytes ?? 0) > VaultWriterGateway.MAX_WAL_BYTES_PER_TX) {
      return Promise.reject(
        new WriterSliceLimitError(
          `Write slice exceeds MAX_WAL_BYTES_PER_TX (${opts.estimatedWalBytes} > ${VaultWriterGateway.MAX_WAL_BYTES_PER_TX})`,
        ),
      );
    }
    if (!opts.isRecovery) {
      if (this.walState === "REJECTING") {
        return Promise.reject(new WalBackpressureError("WAL backpressure REJECTING (503)"));
      }
      if (this.walState === "PRESSURED" && opts.priority !== "P0") {
        return Promise.reject(new WalBackpressureError(`WAL backpressure PRESSURED: ${opts.priority} paused (503)`));
      }
    }

    return new Promise<T>((resolve, reject) => {
      this.queues[opts.priority].push({
        priority: opts.priority,
        isRecovery: Boolean(opts.isRecovery),
        label: opts.label ?? "write",
        fn,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      void this.pump();
    });
  }

  private dequeueNext(): QueuedCommand | null {
    const hasP12 = this.queues.P1.length > 0 || this.queues.P2.length > 0;
    if (this.consecutiveP0Count >= 10 && hasP12) {
      this.consecutiveP0Count = 0;
      return this.queues.P1.shift() ?? this.queues.P2.shift() ?? null;
    }
    if (this.queues.P0.length > 0) {
      this.consecutiveP0Count += 1;
      return this.queues.P0.shift()!;
    }
    this.consecutiveP0Count = 0;
    return this.queues.P1.shift() ?? this.queues.P2.shift() ?? null;
  }

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (!this.closed && this.db) {
        const next = this.dequeueNext();
        if (!next) break;
        try {
          const prevColorRev = this.getCommittedColorRev();
          const prevContentRev = this.getCommittedContentRev();
          const tx = this.db.transaction(() => next.fn(this.db!));
          const result = tx.immediate();
          this.writeSeq += 1;
          this.folderRevision = undefined;
          this.tagsRevision = undefined;
          this.creatorUsageReady = undefined;
          const newColorRev = this.getCommittedColorRev();
          if (newColorRev !== prevColorRev && this.onCommittedColorRev) {
            this.onCommittedColorRev(newColorRev);
          }
          const newContentRev = this.getCommittedContentRev();
          if (newContentRev !== prevContentRev && this.onCommittedContentRev) {
            this.onCommittedContentRev(newContentRev);
          }
          this.commitsSinceWalCheck += 1;
          const walCheckInterval = this.bulkIngestMode ? 100 : 50;
          if (this.commitsSinceWalCheck >= walCheckInterval) {
            this.scheduleCheckpoint();
          }
          next.resolve(result);
        } catch (error) {
          next.reject(error);
        }
        // Yield between queued write transactions so HTTP handlers, timers, and read-pool IPC stay responsive.
        if (
          !this.closed &&
          (this.queues.P0.length > 0 || this.queues.P1.length > 0 || this.queues.P2.length > 0)
        ) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      this.processing = false;
      if (this.queues.P0.length === 0 && this.queues.P1.length === 0 && this.queues.P2.length === 0) {
        const waiters = this.drainWaiters.splice(0);
        for (const w of waiters) w();
      }
    }
  }

  private scheduleCheckpoint() {
    if (this.closing || this.closed || this.checkpoint) return;
    if (this.bulkIngestMode) {
      this.commitsSinceWalCheck = 0;
      this.sampleWalAndTransition();
      return;
    }
    if (!this.commitsSinceWalCheck && this.walState === "NORMAL" && !this.lastUncheckpointedBytes) return;
    this.commitsSinceWalCheck = 0;
    const suffix = import.meta.url.endsWith(".ts") ? "ts" : "js";
    this.checkpoint = new Promise<WalCheckpointResult>((resolve, reject) => {
      const worker = new Worker(new URL(`./checkpoint-worker.${suffix}`, import.meta.url), {
        workerData: { path: this.dbPath },
      });
      let result: WalCheckpointResult | undefined;
      worker.once("message", value => { result = value; });
      worker.once("error", reject);
      worker.once("exit", code => {
        if (code === 0 && result && result.log >= 0) resolve(result);
        else reject(new Error("Checkpoint worker did not return WAL metrics"));
      });
    }).then(result => {
      this.updateWalState(result);
    }).catch(() => {
      // Preserve pressure sampling on runtimes that cannot start a worker.
      if (!this.closed) this.sampleWalAndTransition();
    }).finally(() => { this.checkpoint = undefined; });
  }

  /** Explicit synchronous sampling for bulk import and fallback. */
  sampleWalAndTransition(): WalBackpressureState {
    if (!this.db || this.closed) return this.walState;
    const rows = this.db.pragma("wal_checkpoint(PASSIVE)") as WalCheckpointResult[];
    return this.updateWalState(rows[0] ?? { busy: 0, log: 0, checkpointed: 0 });
  }

  private updateWalState(ckpt: WalCheckpointResult): WalBackpressureState {
    if (!this.db || this.closed) return this.walState;
    const uncheckpointedFrames = Math.max(0, ckpt.log - ckpt.checkpointed);
    const uncheckpointedBytes = uncheckpointedFrames * this.pageSize;

    const walPath = `${this.dbPath}-wal`;
    let walFileBytes = existsSync(walPath) ? statSync(walPath).size : 0;

    // Windows stat-lag mitigation: if all frames are checkpointed yet WAL file >= pressured threshold, attempt non-blocking TRUNCATE
    if (uncheckpointedBytes === 0 && walFileBytes >= this.thresholds.walFilePressuredBytes) {
      const truncRows = this.db.pragma("wal_checkpoint(TRUNCATE)") as WalCheckpointResult[];
      const trunc = truncRows[0] ?? { busy: 1, log: 0, checkpointed: 0 };
      if (trunc.busy === 0 && trunc.checkpointed === trunc.log) {
        walFileBytes = existsSync(walPath) ? statSync(walPath).size : 0;
      }
    }

    this.lastUncheckpointedBytes = uncheckpointedBytes;
    this.lastWalFileBytes = walFileBytes;

    if (
      uncheckpointedBytes >= this.thresholds.uncheckpointedRejectingBytes ||
      walFileBytes >= this.thresholds.walFileRejectingBytes
    ) {
      this.walState = "REJECTING";
      this.consecutiveNormalSamples = 0;
    } else if (
      uncheckpointedBytes >= this.thresholds.uncheckpointedPressuredBytes ||
      walFileBytes >= this.thresholds.walFilePressuredBytes
    ) {
      if (this.walState === "NORMAL") {
        this.walState = "PRESSURED";
      }
      this.consecutiveNormalSamples = 0;
    } else if (
      uncheckpointedBytes < this.thresholds.uncheckpointedNormalBytes &&
      (walFileBytes < this.thresholds.walFileNormalBytes || uncheckpointedBytes === 0)
    ) {
      if (this.walState !== "NORMAL") {
        this.consecutiveNormalSamples += 1;
        if (this.consecutiveNormalSamples >= 2) {
          this.walState = "NORMAL";
          this.consecutiveNormalSamples = 0;
        }
      }
    } else {
      this.consecutiveNormalSamples = 0;
    }

    return this.walState;
  }

  /**
   * Direct WAL checkpoint(TRUNCATE) loop used during Safe Eject / Restore after all readers exit.
   * Requires busy === 0 && checkpointed === log AND verified -wal absent or 0 bytes.
   */
  async checkpointTruncateAndSync(maxAttempts = 10, retryDelayMs = 50): Promise<WalCheckpointResult> {
    await this.drainQueue();
    await this.checkpoint;
    if (!this.db) throw new Error("Writer database is already closed");

    let last: WalCheckpointResult = { busy: 1, log: 0, checkpointed: 0 };
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const rows = this.db.pragma("wal_checkpoint(TRUNCATE)") as WalCheckpointResult[];
      last = rows[0] ?? { busy: 1, log: 0, checkpointed: 0 };
      if (last.busy === 0 && last.checkpointed === last.log) {
        const walPath = `${this.dbPath}-wal`;
        const walSize = existsSync(walPath) ? statSync(walPath).size : 0;
        if (walSize === 0) {
          await fsyncFile(this.dbPath);
          return last;
        }
      }
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    throw new Error(
      `wal_checkpoint(TRUNCATE) did not converge after ${maxAttempts} attempts: busy=${last.busy}, log=${last.log}, checkpointed=${last.checkpointed}`,
    );
  }

  async runVacuumInto(targetPath: string): Promise<void> {
    await this.drainQueue();
    await this.checkpoint;
    if (!this.db) throw new Error("Writer database is closed");
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  async runOptimize(): Promise<void> {
    await this.execute((db) => {
      db.pragma("optimize");
    }, { priority: "P2", label: "pragma-optimize" });
  }

  async drainQueue(): Promise<void> {
    if (!this.processing && this.queues.P0.length === 0 && this.queues.P1.length === 0 && this.queues.P2.length === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Reject any newly arriving execute() IMMEDIATELY before draining in-flight queue (zero close race!)
    this.closing = true;
    if (this.walTimer) {
      clearInterval(this.walTimer);
      this.walTimer = null;
    }
    await this.drainQueue();
    await this.checkpoint;
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } finally {
        this.db = null;
      }
    }
    if (this.unregisterClient) {
      this.unregisterClient();
      this.unregisterClient = null;
    }
  }
}
