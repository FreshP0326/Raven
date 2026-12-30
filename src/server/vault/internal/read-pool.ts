import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { findKnownSyncItems } from "./creator-sync.js";
import { taskActivity, type LiveSync } from "./creator-tasks.js";
import { parseSocialAvatarUrl } from "../../avatar-sites.js";
import { clampAccuracy, type RgbTuple } from "../color-core.js";
import type { ColorScanEngine } from "./color-scan-worker.js";
import {
  creatorSortStats,
  computeCreatorUsage,
  creatorDetail,
  creatorPreviews,
  listCreators,
  listCreatorsSummary,
  readCreatorAvatarBlobBytesFromDb,
  resolveCreatorAvatarFromDb,
} from "./creators.js";
import type { DbConnectionRegistry } from "./db-registry.js";
import { folderSql, indexedRead, refreshIndex, releaseQueryIndex } from "./query-index.js";
import { resolveMediaAccess } from "./media-access.js";
import { scanAnchor } from "../../similarity-anchor.js";
import { classifyMediaType } from "../../media-types.js";
import { createReadWorkerHandler, type ReadWorkerMessage } from "./read-worker-handler.js";
import type { SimilarityCachedPhash } from "../../types.js";

export interface VaultCursorPayload {
  sortValue: string | number;
  rowidPk: number;
  segment?: 0 | 1;
}

export interface VaultSearchQuery {
  grouped?: boolean;
  workId?: string;
  shapes?: string[];
  customRatio?: [number, number];
  creatorIds?: string[];
  creatorScope?: "favorites" | "subscriptions" | "unassigned" | "feed" | "unread";
  creatorGroup?: string;
  terms?: string[];
  excludedTerms?: string[];
  folderRootUid?: string;
  assetUid?: string;
  folderUid?: string;
  includeSubfolders?: boolean;
  tag?: string;
  ext?: string;
  mediaType?: string;
  minStar?: number;
  maxStar?: number;
  isDeleted?: boolean;
  updatedAfter?: number;
  updatedBefore?: number;
  sort?: "updated" | "btime" | "published" | "name" | "size" | "rating" | "ext" | "random";
  sortOrder?: "asc" | "desc";
  randomSeed?: number;
  cursor?: string | null;
  limit?: number;
  color?: {
    targetRgb?: RgbTuple;
    accuracy?: number;
    grayscaleOnly?: boolean;
  };
}

export interface VaultAssetSummary {
  work_id?: string;
  pages?: number;
  rowid_pk: number;
  uid: string;
  blob_id: number;
  content_hash: string;
  name: string;
  ext: string;
  media_type: string;
  size: number;
  width: number;
  height: number;
  has_thumbnail: number;
  star: number;
  modification_time: number;
  btime: number;
  mtime: number;
  annotation_count?: number;
  favorite?:boolean;
  random_key: number;
  is_deleted: number;
  palette_primary_css: string | null;
}

export interface VaultPhashCandidate {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  modificationTime: number;
  rating: number;
  isDeleted: number;
  thumbnailPath: null;
  contentHash: string;
}

export interface VaultPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface VaultCatalogEntry {
  contentHash?: string;
  rating?: number;
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  modificationTime: number;
  isDeleted: boolean;
  sourceUrl: string;
  annotation: string;
  folderIds?: string[];
  tags?: string[];
}

export interface VaultCatalogPageQuery {
  scope?: "all" | "live" | "deleted";
  folderIds?: string[];
  includeFolders?: boolean;
  includeTags?: boolean;
  similarityImages?: boolean;
  cursor?: string | null;
  limit?: number;
}

type VaultCatalogCursorPayload =
  | { mode: "rowid"; rowidPk: number }
  | { mode: "mod"; modificationTime: number; rowidPk: number };

function encodeCatalogCursor(payload: VaultCatalogCursorPayload | null): string | null {
  if (!payload) return null;
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCatalogCursor(raw?: string | null): VaultCatalogCursorPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<VaultCatalogCursorPayload>;
    if (parsed.mode === "rowid" && typeof parsed.rowidPk === "number" && Number.isFinite(parsed.rowidPk)) {
      return { mode: "rowid", rowidPk: Math.trunc(parsed.rowidPk) };
    }
    if (
      parsed.mode === "mod" &&
      typeof parsed.modificationTime === "number" &&
      Number.isFinite(parsed.modificationTime) &&
      typeof parsed.rowidPk === "number" &&
      Number.isFinite(parsed.rowidPk)
    ) {
      return {
        mode: "mod",
        modificationTime: Math.trunc(parsed.modificationTime),
        rowidPk: Math.trunc(parsed.rowidPk),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class ReadPoolBusyError extends Error {
  readonly statusCode = 429;
  constructor(message = "VaultReadPool queue saturated (429 Busy)") {
    super(message);
    this.name = "ReadPoolBusyError";
  }
}

export class ReadQueryTimeoutError extends Error {
  readonly statusCode = 504;
  constructor(timeoutMs: number, op: string, running = false) {
    super(`Vault read ${op} exceeded ${timeoutMs}ms timeout: ${running ? "subprocess terminated via SIGKILL" : "expired in queue"}`);
    this.name = "ReadQueryTimeoutError";
  }
}

export class ColorIndexWarmingError extends Error {
  readonly statusCode = 503;
  constructor(message = "ColorScanWorker index is warming or synchronizing (503 ColorIndexWarming)") {
    super(message);
    this.name = "ColorIndexWarmingError";
  }
}

export function encodeVaultCursor(payload: VaultCursorPayload | null): string | null {
  if (!payload) return null;
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeVaultCursor(raw?: string | null): VaultCursorPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<VaultCursorPayload>;
    if (
      (typeof parsed.sortValue === "string" || typeof parsed.sortValue === "number") &&
      typeof parsed.rowidPk === "number"
    ) {
      return {
        sortValue: parsed.sortValue,
        rowidPk: parsed.rowidPk,
        segment: parsed.segment === 1 ? 1 : parsed.segment === 0 ? 0 : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

interface PendingJob {
  background: boolean;
  id: number;
  op: string;
  payload: unknown;
  timeoutMs: number;
  deadlineAt: number;
  queueTimer: NodeJS.Timeout | null;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface WorkerSlot {
  index: number;
  child: ChildProcess | null;
  ready: boolean;
  activeJob: { job: PendingJob; timer: NodeJS.Timeout } | null;
  queue: PendingJob[];
  lastColorCache: { key: string; mode: "temp_table" | "wide_set" } | null;
}

interface CachedColorScan {
  appliedRev: number;
  liveBlobCount: number;
  matchedBlobIds: Int32Array;
  wideHit: boolean;
}

function buildColorCacheKey(appliedRev: number, color: NonNullable<VaultSearchQuery["color"]>): string {
  const rgbPart = color.grayscaleOnly
    ? "gray"
    : color.targetRgb
      ? `${color.targetRgb[0]},${color.targetRgb[1]},${color.targetRgb[2]}`
      : "none";
  const accPart = color.grayscaleOnly ? "" : String(clampAccuracy(color.accuracy));
  return `${appliedRev}:${rgbPart}:${accPart}:${color.grayscaleOnly ? 1 : 0}`;
}

function normalizeWorkerError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function computeDefaultReadPoolSize(coreCount = cpus().length): number {
  if (coreCount >= 4) return Math.min(6, Math.floor(coreCount / 2));
  return Math.max(1, Math.floor(coreCount / 2));
}

function resolveWorkerEntryPath(): string {
  const jsPath = fileURLToPath(new URL("./read-worker-process.js", import.meta.url));
  if (existsSync(jsPath)) return jsPath;
  return fileURLToPath(new URL("./read-worker-process.ts", import.meta.url));
}

/**
 * S3 VaultReadPool:
 * - Persistent subprocess pool with capacity reserved for interactive reads.
 * - Isolated per-subprocess TMP/TEMP/SQLITE_TMPDIR -> `<vault>/tmp/` (effective on both Windows & POSIX).
 * - Real OS-enforced SIGKILL preemption on query timeout (10s default), releasing CPU + handles + WAL locks immediately.
 * - Coordinates WAL-free color_revision handshake with ColorScanEngine (max 1 retry with re-wait).
 */
export class VaultReadPool {
  static readonly MAX_QUEUE_PER_WORKER = 64;
  static readonly COLOR_SCAN_CACHE_MAX = 8;
  private readonly slots: WorkerSlot[] = [];
  private readonly dyingChildren = new Set<ChildProcess>();
  private readonly tmpDir: string;
  private readonly useInline: boolean;
  private inlineDb: Database.Database | null = null;
  private inlineHandler: ((msg: ReadWorkerMessage) => unknown) | null = null;
  private inlineActive = 0;
  private inlineLastColorCache: { key: string; mode: "temp_table" | "wide_set" } | null = null;
  private cachedColorRev = -1;
  private readonly colorScanCache = new Map<string, CachedColorScan>();
  private nextReqId = 1;
  private closed = false;
  private publishing = false;
  private rebuild?: Promise<"built" | "current" | "stale">;
  private unregisterClient: (() => void) | null = null;

  constructor(
    readonly dbPath: string,
    readonly canonicalVaultRoot: string,
    private readonly registry: DbConnectionRegistry,
    private readonly colorEngine: ColorScanEngine,
    private readonly getCommittedColorRev: () => number,
    private readonly opts?: {
      id?: string;
      indexPath?: string;
      poolSize?: number;
      defaultTimeoutMs?: number;
      allowTestSql?: boolean;
      inlineReads?: boolean;
    },
  ) {
    this.tmpDir = join(canonicalVaultRoot, "tmp");
    mkdirSync(this.tmpDir, { recursive: true });
    this.useInline = opts?.inlineReads ?? (process.env.VAULT_TEST_INLINE_READS === "1");
    if (!this.useInline) {
      const count = Math.max(1, Math.min(8, opts?.poolSize ?? computeDefaultReadPoolSize()));
      // An idle rebuild may take minutes. Its lazy worker never accepts user requests.
      const capacity = count + (opts?.indexPath ? 1 : 0);
      for (let i = 0; i < capacity; i++) {
        this.slots.push({ index: i, child: null, ready: false, activeJob: null, queue: [], lastColorCache: null });
      }
    }
    this.unregisterClient = this.registry.register({
      id: `read-pool:${this.opts?.id ?? "default"}:${dbPath}`,
      kind: "read-pool",
      stopAndJoin: async (gracefulMs, hardTimeoutMs) => {
        await this.stopAndJoin(gracefulMs, hardTimeoutMs);
      },
    });
  }

  getActiveReaderCount(): number {
    if (this.useInline) return this.inlineDb?.open ? 1 : 0;
    return this.slots.filter((s) => s.child !== null && s.child.exitCode === null).length;
  }

  isIdle(): boolean {
    if (this.useInline) return this.inlineActive === 0;
    return this.slots.every((slot) => slot.activeJob === null && slot.queue.length === 0);
  }

  private ensureInlineHandler(): (msg: ReadWorkerMessage) => unknown {
    if (this.inlineHandler && this.inlineDb?.open) return this.inlineHandler;
    const db = new Database(this.dbPath, { readonly: true });
    db.pragma("busy_timeout = 5000");
    db.pragma("cache_size = -32000");
    db.pragma("temp_store = MEMORY");
    db.exec("CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY)");
    this.inlineDb = db;
    this.inlineHandler = createReadWorkerHandler(
      db,
      this.opts?.indexPath,
      {
        indexedRead,
        refreshIndex,
        releaseQueryIndex,
        folderSql,
        listCreators,
        listCreatorsSummary,
        creatorSortStats,
        computeCreatorUsage,
        creatorPreviews,
        creatorDetail,
        findKnownSyncItems,
        taskActivity,
        readCreatorAvatarBlobBytesFromDb,
        resolveCreatorAvatarFromDb,
        parseSocialAvatarUrl,
        resolveMediaAccess,
        scanAnchor,
        classifyMediaType,
      },
      { allowTestSql: Boolean(this.opts?.allowTestSql), tempDir: this.tmpDir },
    );
    return this.inlineHandler;
  }

  private spawnSlot(index: number, queue: PendingJob[] = [], retries = 1): WorkerSlot {
    const entry = resolveWorkerEntryPath();
    let stderr = "";

    const loader = entry.endsWith(".ts") ? ["--import", "tsx"] : [];
    const child = spawn(process.execPath, [...loader, entry, this.dbPath, this.opts?.indexPath ?? ""], {
      windowsHide: true,
      serialization: "advanced",
      env: {
        ...process.env,
        TMP: this.tmpDir,
        TEMP: this.tmpDir,
        SQLITE_TMPDIR: this.tmpDir,
        ...(this.opts?.allowTestSql ? { VAULT_ALLOW_TEST_SQL: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    const slot: WorkerSlot = {
      index,
      child,
      ready: false,
      activeJob: null,
      queue,
      lastColorCache: null,
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8_000);
    });

    child.on("error", (error) => {
      stderr = error.message;
      this.failWorkerSend(slot, child, error);
    });

    child.on(
      "message",
      (msg: {
        ready?: boolean;
        protocolVersion?: number;
        role?: string;
        dbPath?: string;
        id?: number;
        ok?: boolean;
        result?: unknown;
        error?: string;
      }) => {
        if (msg.ready) {
          if (msg.protocolVersion !== 1 || msg.role !== "vault-read-worker" || msg.dbPath !== this.dbPath) {
            console.error(`VaultReadWorker READY protocol mismatch (ver=${String(msg.protocolVersion)}, role=${String(msg.role)})`);
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            return;
          }
          slot.ready = true;
          this.pumpSlot(slot);
          return;
        }
        if (slot.activeJob && msg.id === slot.activeJob.job.id) {
          const { job, timer } = slot.activeJob;
          clearTimeout(timer);
          slot.activeJob = null;
          if (msg.ok) {
            job.resolve(msg.result);
          } else {
            job.reject(new Error(msg.error ?? "VaultReadWorker error"));
          }
          if (job.op === "refreshIndex" && this.opts?.indexPath && !slot.queue.length) {
            slot.ready = false;
            this.dyingChildren.add(child);
            this.sendToWorker(slot, { id: this.nextReqId++, op: "shutdown" });
          } else this.pumpSlot(slot);
        }
      },
    );

    // close also fires on spawn failure and after the diagnostic pipe has drained.
    child.on("close", (code, signal) => {
      const starting = !this.dyingChildren.delete(child) && !slot.ready;
      if (slot.activeJob) {
        const { job, timer } = slot.activeJob;
        clearTimeout(timer);
        slot.activeJob = null;
        job.reject(new Error(`Read worker exited unexpectedly (code=${code}, signal=${signal})`));
      }
      slot.child = null;
      slot.ready = false;
      if (!this.closed) {
        if (starting) {
          const error = new Error(`Read worker exited before ready (code=${code}, signal=${signal}): ${stderr.trim()}`);
          console.error(error.message);
          if (!retries) {
            for (const job of queue.splice(0)) {
              if (job.queueTimer) clearTimeout(job.queueTimer);
              job.reject(error);
            }
            return;
          }
        }
        if (!queue.length && this.opts?.indexPath && index === this.slots.length - 1) return;
        // Keep the queue identity so pending deadline timers survive replacement.
        this.slots[index] = this.spawnSlot(index, queue, starting ? retries - 1 : 1);
      }
    });

    return slot;
  }

  private pumpSlot(slot: WorkerSlot): void {
    if (this.closed || !slot.ready || !slot.child || slot.activeJob || slot.queue.length === 0) return;
    const job = slot.queue.shift()!;
    if (job.queueTimer) {
      clearTimeout(job.queueTimer);
      job.queueTimer = null;
    }
    const remainingMs = job.deadlineAt - Date.now();
    if (remainingMs <= 0) {
      job.reject(new ReadQueryTimeoutError(job.timeoutMs, job.op));
      this.pumpSlot(slot);
      return;
    }
    const timer = setTimeout(() => {
      if (slot.activeJob?.job.id !== job.id) return;
      slot.activeJob = null;
      const stuckChild = slot.child;
      slot.ready = false;
      // Immediately reject caller with 504 & detach stuck subprocess
      job.reject(new ReadQueryTimeoutError(job.timeoutMs, job.op, true));
      if (stuckChild && stuckChild.exitCode === null) {
        this.dyingChildren.add(stuckChild);
        try {
          stuckChild.kill("SIGKILL");
        } catch {
          // ignore if already dead
        }
      }
    }, remainingMs);

    slot.activeJob = { job, timer };
    this.sendToWorker(slot, { id: job.id, op: job.op, payload: job.payload });
  }

  private failWorkerSend(slot: WorkerSlot, child: ChildProcess, error: unknown): void {
    if (slot.activeJob) {
      const { job, timer } = slot.activeJob;
      clearTimeout(timer);
      slot.activeJob = null;
      job.reject(normalizeWorkerError(error));
    }
    if (slot.child === child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The worker may have exited between the error and the kill attempt.
      }
    }
  }

  private sendToWorker(slot: WorkerSlot, message: { id: number; op: string; payload?: unknown }): void {
    const child = slot.child;
    if (!child) return;
    try {
      child.send({ ...message, skipIndex: this.publishing && message.op !== "refreshIndex" }, (error) => {
        if (error) this.failWorkerSend(slot, child, error);
      });
    } catch (error) {
      this.failWorkerSend(slot, child, error);
    }
  }

  private dispatch<T>(op: string, payload: unknown, timeoutMs?: number, target?: WorkerSlot): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("VaultReadPool is closed"));
    }
    if (this.useInline) {
      const id = this.nextReqId++;
      const skipIndex = this.publishing && op !== "refreshIndex";
      this.inlineActive += 1;
      return Promise.resolve().then(() => {
        if (this.closed) throw new Error("VaultReadPool is closed");
        const handler = this.ensureInlineHandler();
        return handler({ id, op, payload, skipIndex }) as T;
      }).finally(() => {
        this.inlineActive = Math.max(0, this.inlineActive - 1);
      });
    }
    // Start a second reader only when a request would otherwise wait.
    const background = ["findKnownSyncItems", "creatorActivity", "getFolderTree", "getFolderCovers", "statsBaseline", "listTags", "refreshIndex", "getShapeCounts",
      "scanAnchor", "listPendingPhashItems", "getCachedPhashes", "listCatalogPage", "computeCreatorUsage", "creatorSortStats", "pendingCreatorOriginals"].includes(op);
    const readers = this.opts?.indexPath ? this.slots.slice(0, -1) : this.slots;
    const candidates = target ? [target] : op === "refreshIndex" ? this.slots.slice(-1)
      : readers;
    const slotLoad = (slot: WorkerSlot) => {
      if (!background && slot.activeJob?.job.background) return VaultReadPool.MAX_QUEUE_PER_WORKER + slot.queue.length;
      return Number(Boolean(slot.activeJob)) + slot.queue.length + (slot.ready ? 0 : 0.5);
    };
    let chosen = candidates[0];
    for (const s of candidates) {
      if (slotLoad(s) < slotLoad(chosen)) chosen = s;
    }
    if (chosen.queue.length >= VaultReadPool.MAX_QUEUE_PER_WORKER) {
      return Promise.reject(new ReadPoolBusyError());
    }
    if (!chosen.child) {
      chosen = this.slots[chosen.index] = this.spawnSlot(chosen.index, chosen.queue);
    }

    const id = this.nextReqId++;
    const effectiveTimeout = timeoutMs ?? this.opts?.defaultTimeoutMs ?? 10_000;
    const deadlineAt = Date.now() + effectiveTimeout;
    return new Promise<T>((resolve, reject) => {
      const job: PendingJob = {
        background,
        id,
        op,
        payload,
        timeoutMs: effectiveTimeout,
        deadlineAt,
        queueTimer: null,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      // Enforce total deadline including queue wait time!
      job.queueTimer = setTimeout(() => {
        const idx = chosen.queue.indexOf(job);
        if (idx >= 0) {
          chosen.queue.splice(idx, 1);
          reject(new ReadQueryTimeoutError(effectiveTimeout, op));
        }
      }, effectiveTimeout);
      if (background) chosen.queue.push(job);
      else {
        const behind = chosen.queue.findIndex((queued) => queued.background);
        chosen.queue.splice(behind < 0 ? chosen.queue.length : behind, 0, job);
      }
      this.pumpSlot(chosen);
    });
  }

  async ping(): Promise<{ colorRevision: number; tempDir: string }> {
    return this.dispatch("ping", {});
  }

  private getCachedColorScan(appliedRev: number, key: string): CachedColorScan | undefined {
    if (this.cachedColorRev !== appliedRev) {
      this.colorScanCache.clear();
      this.cachedColorRev = appliedRev;
      return undefined;
    }
    const existing = this.colorScanCache.get(key);
    if (!existing) return undefined;
    // Promote LRU entry
    this.colorScanCache.delete(key);
    this.colorScanCache.set(key, existing);
    return existing;
  }

  private putCachedColorScan(appliedRev: number, key: string, entry: CachedColorScan): void {
    if (this.cachedColorRev !== appliedRev) {
      this.colorScanCache.clear();
      this.cachedColorRev = appliedRev;
    }
    this.colorScanCache.delete(key);
    while (this.colorScanCache.size >= VaultReadPool.COLOR_SCAN_CACHE_MAX) {
      const oldest = this.colorScanCache.keys().next().value;
      if (oldest === undefined) break;
      this.colorScanCache.delete(oldest);
    }
    this.colorScanCache.set(key, entry);
  }

  private invalidateColorScanCache(): void {
    this.colorScanCache.clear();
    this.cachedColorRev = -1;
    this.inlineLastColorCache = null;
    for (const slot of this.slots) {
      slot.lastColorCache = null;
    }
  }

  private chooseSearchSlot(preferredColorCache?: { key: string; mode: "temp_table" | "wide_set" }): WorkerSlot {
    const readers = this.opts?.indexPath ? this.slots.slice(0, -1) : this.slots;
    if (preferredColorCache) {
      const warmIdle = readers.find(
        (s) =>
          s.ready &&
          !s.activeJob &&
          s.queue.length === 0 &&
          s.lastColorCache?.key === preferredColorCache.key &&
          s.lastColorCache?.mode === preferredColorCache.mode,
      );
      if (warmIdle) return warmIdle;
    }
    const slotLoad = (slot: WorkerSlot) => {
      if (slot.activeJob?.job.background) return VaultReadPool.MAX_QUEUE_PER_WORKER + slot.queue.length;
      return Number(Boolean(slot.activeJob)) + slot.queue.length + (slot.ready ? 0 : 0.5);
    };
    let chosen = readers[0];
    for (const s of readers) {
      if (slotLoad(s) < slotLoad(chosen)) chosen = s;
    }
    return chosen;
  }

  private async dispatchColorSearch(
    query: VaultSearchQuery,
    decodedCursor: VaultCursorPayload | null,
    colorCacheKey: string,
    scanEntry: CachedColorScan,
    timeoutMs: number,
  ): Promise<{
    revisionMismatch: boolean;
    colorCacheMiss?: boolean;
    snapshotColorRev: number;
    items?: VaultAssetSummary[];
    nextCursor?: VaultCursorPayload | null;
  }> {
    const mode: "temp_table" | "wide_set" = scanEntry.wideHit && !query.grouped ? "wide_set" : "temp_table";
    const target = this.useInline ? undefined : this.chooseSearchSlot({ key: colorCacheKey, mode });
    const slotIndex = target?.index;
    const setSlotCache = (value: { key: string; mode: "temp_table" | "wide_set" } | null) => {
      if (this.useInline) {
        this.inlineLastColorCache = value;
      } else if (slotIndex !== undefined && this.slots[slotIndex]) {
        this.slots[slotIndex].lastColorCache = value;
      }
    };
    const getSlotCache = () =>
      this.useInline ? this.inlineLastColorCache : slotIndex !== undefined ? this.slots[slotIndex]?.lastColorCache : null;
    const currentCache = getSlotCache();
    const hasWarmCache = currentCache?.key === colorCacheKey && currentCache?.mode === mode;

    const sendSearch = async (includeIds: boolean) => {
      if (includeIds) {
        setSlotCache({ key: colorCacheKey, mode });
      }
      try {
        const result = await this.dispatch<{
          revisionMismatch: boolean;
          colorCacheMiss?: boolean;
          snapshotColorRev: number;
          items?: VaultAssetSummary[];
          nextCursor?: VaultCursorPayload | null;
        }>(
          "search",
          {
            ...query,
            cursor: decodedCursor,
            colorFilter: {
              expectedColorRevision: scanEntry.appliedRev,
              matchedBlobIds: includeIds ? scanEntry.matchedBlobIds : null,
              wideHit: scanEntry.wideHit,
              colorCacheKey,
            },
          },
          timeoutMs,
          target,
        );
        if (result.revisionMismatch || result.colorCacheMiss) {
          setSlotCache(null);
        } else if (includeIds) {
          // Re-apply after dispatch because lazy spawn replaces `this.slots[slotIndex]`.
          setSlotCache({ key: colorCacheKey, mode });
        }
        return result;
      } catch (err) {
        setSlotCache(null);
        throw err;
      }
    };

    const res = await sendSearch(!hasWarmCache);
    if (res.colorCacheMiss && !hasWarmCache) {
      return res;
    }
    if (res.colorCacheMiss) {
      return sendSearch(true);
    }
    return res;
  }

  async searchAssets(query: VaultSearchQuery, timeoutMs?: number): Promise<VaultPage<VaultAssetSummary>> {
    const decodedCursor = decodeVaultCursor(query.cursor);

    if (!query.color) {
      const res = await this.dispatch<{ items: VaultAssetSummary[]; nextCursor: VaultCursorPayload | null }>(
        "search",
        { ...query, cursor: decodedCursor, colorFilter: null },
        timeoutMs,
      );
      return { items: res.items, nextCursor: encodeVaultCursor(res.nextCursor) };
    }

    const effectiveTimeout = timeoutMs ?? this.opts?.defaultTimeoutMs ?? 10_000;
    const deadlineAt = Date.now() + effectiveTimeout;

    // WAL-free color_revision handshake (max 1 retry with re-wait; NEVER silently return stale revision!)
    let targetRev = this.getCommittedColorRev();
    for (let attempt = 0; attempt < 2; attempt++) {
      const waitCap =
        attempt === 0
          ? Math.max(5_000, Math.floor(effectiveTimeout * 0.7))
          : Math.max(2_000, Math.floor(effectiveTimeout * 0.25));
      const waitBudget = Math.min(waitCap, Math.max(50, deadlineAt - Date.now()));
      const caughtUp = await this.colorEngine.waitForRevision(targetRev, waitBudget);
      if (!caughtUp) {
        targetRev = Math.max(targetRev, this.getCommittedColorRev());
        continue;
      }
      const requiredRev = Math.max(targetRev, this.colorEngine.getAppliedRev());
      const colorCacheKey = buildColorCacheKey(requiredRev, query.color);
      let cached = this.getCachedColorScan(requiredRev, colorCacheKey);

      if (!cached) {
        const scanRes = await this.colorEngine.scanAsync({
          requiredRevision: requiredRev,
          targetRgb: query.color.targetRgb,
          accuracy: query.color.accuracy,
          grayscaleOnly: query.color.grayscaleOnly,
        });
        if (!scanRes.ok) {
          this.invalidateColorScanCache();
          targetRev = Math.max(targetRev, this.getCommittedColorRev());
          continue;
        }
        const wideThreshold = Math.max(100_000, Math.floor(scanRes.liveBlobCount * 0.35));
        const wideHit = scanRes.matchedBlobIds.length > wideThreshold;
        cached = {
          appliedRev: scanRes.appliedRev,
          liveBlobCount: scanRes.liveBlobCount,
          matchedBlobIds: scanRes.matchedBlobIds,
          wideHit,
        };
        const resolvedKey = buildColorCacheKey(scanRes.appliedRev, query.color);
        this.putCachedColorScan(scanRes.appliedRev, resolvedKey, cached);
      }

      const resolvedKey = buildColorCacheKey(cached.appliedRev, query.color);
      const remainingTimeout = Math.max(50, deadlineAt - Date.now());
      const res = await this.dispatchColorSearch(query, decodedCursor, resolvedKey, cached, remainingTimeout);

      if (!res.revisionMismatch) {
        return {
          items: res.items ?? [],
          nextCursor: encodeVaultCursor(res.nextCursor ?? null),
        };
      }
      // Snapshot saw a newer/different color_revision -> invalidate cache, re-wait & retry once!
      this.invalidateColorScanCache();
      targetRev = Math.max(res.snapshotColorRev, this.getCommittedColorRev());
    }

    throw new ColorIndexWarmingError();
  }

  async getAssetDetail(assetUid: string): Promise<Record<string, unknown> | null> {
    return this.dispatch("getAssetDetail", { assetUid });
  }

  /** `afterId` accepts the opaque `blob:<phashVersion>:<blobId>` cursor returned by `nextCursor`. */
  async getPendingPhashItems(afterId: string | null, limit: number, version: number, imageExtensions: readonly string[]): Promise<VaultPage<VaultPhashCandidate>> {
    return this.dispatch("listPendingPhashItems", { afterId, limit, version, imageExtensions });
  }

  scanAnchor(id: string, threshold: number, version: number) {
    return this.dispatch<import("../../similarity-anchor.js").AnchorScan | null>("scanAnchor", { id, threshold, version }, 60_000);
  }

  async getCachedPhashes(itemIds: readonly string[], version: number): Promise<Map<string, SimilarityCachedPhash>> {
    const result = new Map<string, SimilarityCachedPhash>();
    for (let offset = 0; offset < itemIds.length; offset += 500) {
      const batch = itemIds.slice(offset, offset + 500);
      const rows = await this.dispatch<SimilarityCachedPhash[]>("getCachedPhashes", { itemIds: batch, version });
      for (const row of rows) result.set(row.itemId, row);
    }
    return result;
  }

  findKnownSyncItems(creatorId: string, keys: readonly string[], md5s: readonly string[], full: boolean) {
    return this.dispatch<ReturnType<typeof findKnownSyncItems>>("findKnownSyncItems", { creatorId, keys, md5s, full }, 120_000);
  }

  creatorActivity(since: number, live?: LiveSync) {
    return this.dispatch<ReturnType<typeof taskActivity>>("creatorActivity", { since, live }, 30_000);
  }

  creatorDetail(creatorId: string) {
    return this.dispatch<{
      detail: ReturnType<typeof creatorDetail>;
      cover?: Pick<VaultAssetSummary, "uid" | "ext" | "name" | "content_hash" | "size"> | null;
    }>("creatorDetail", { creatorId }, 60_000);
  }

  listCreators(timeoutMs = 60_000) {
    return this.dispatch<ReturnType<typeof import("./creators.js").listCreators>>("listCreators", {}, timeoutMs);
  }

  listCreatorsSummary(timeoutMs = 60_000) {
    return this.dispatch<ReturnType<typeof import("./creators.js").listCreatorsSummary>>("listCreatorsSummary", {}, timeoutMs);
  }

  creatorSortStats(timeoutMs = 60_000) {
    return this.dispatch<ReturnType<typeof import("./creators.js").creatorSortStats>>("creatorSortStats", {}, timeoutMs);
  }

  async getFolderTree(mode: "full" | "structure" = "full"): Promise<Array<Record<string, unknown>>> {
    return this.dispatch("getFolderTree", mode, this.opts?.defaultTimeoutMs ?? 60_000);
  }

  async getFolderCovers(ids: string[], root: string | null): Promise<Array<{ uid: string; cover: string | null }>> {
    return this.dispatch("getFolderCovers", { ids, root }, this.opts?.defaultTimeoutMs ?? 30_000);
  }

  pendingCreatorOriginals(id: string) {
    return this.dispatch<Array<{ uid: string; id: number; blob: number; hash: string }>>(
      "pendingCreatorOriginals", { id }, 60_000,
    );
  }

  computeCreatorUsage(timeoutMs = 180_000) {
    return this.dispatch<ReturnType<typeof import("./creators.js").computeCreatorUsage>>("computeCreatorUsage", {}, timeoutMs);
  }

  creatorPreviews(creatorIds: string[]) {
    return this.dispatch<Record<string, import("./creators.js").CreatorPreview[]>>("creatorPreviews", { creatorIds }, 30_000);
  }

  readCreatorAvatarBlobBytes(hash: string) {
    return this.dispatch<ReturnType<typeof readCreatorAvatarBlobBytesFromDb>>("readCreatorAvatarBlobBytes", { hash }, 15_000);
  }

  async getFolderTree(mode: "full" | "structure" = "full"): Promise<Array<Record<string, unknown>>> {
    return this.dispatch("getFolderTree", mode, this.opts?.defaultTimeoutMs ?? 60_000);
  }

  getFolderCovers(ids: string[], root: string | null): Promise<Array<{ uid: string; cover: string | null }>> {
    return this.dispatch("getFolderCovers", { ids, root });
  }

  resolveMediaAccess(req: Parameters<typeof resolveMediaAccess>[1]): Promise<ReturnType<typeof resolveMediaAccess>> {
    return this.dispatch("resolveMediaAccess", req);
  }

  countTaggedItems(): Promise<number> {
    return this.dispatch("countTaggedItems", {}, 30_000);
  }

  async listTags(timeoutMs?: number): Promise<Array<{ id: number; name: string; count: number }>> {
    return this.dispatch("listTags", {}, timeoutMs);
  }

  async listShares(): Promise<Array<Record<string, unknown>>> {
    return this.dispatch("listShares", {});
  }

  async getShareByTokenHash(tokenHash: string, now: number): Promise<Record<string, unknown> | null> {
    return this.dispatch("getShareByTokenHash", { tokenHash, now });
  }

  async getShapeCounts(opts?: Pick<VaultSearchQuery, "assetUid" | "folderRootUid" | "folderUid" | "includeSubfolders" | "isDeleted" | "creatorIds" | "creatorScope" | "creatorGroup">): Promise<Record<string, number>> {
    return this.dispatch("getShapeCounts", opts ?? {});
  }

  async listRegionAnnotations(itemId: string): Promise<import("../../types.js").StoredRegionAnnotation[]> {
    return this.dispatch("listRegionAnnotations", { itemId });
  }

  async listTagGroups(): Promise<Array<{ id: string; name: string; color: string | null; order_index: number; tags: string[] }>> {
    return this.dispatch("listTagGroups", {});
  }

  async refreshIndex(): Promise<"built" | "current" | "stale" | "disabled"> {
    if (!this.opts?.indexPath) return "disabled";
    this.rebuild ??= this.buildAndPublish(this.opts.indexPath).finally(() => { this.rebuild = undefined; });
    return this.rebuild;
  }

  private async buildAndPublish(path: string): Promise<"built" | "current" | "stale"> {
    const result = await this.dispatch<"built" | "current" | "stale">("refreshIndex", {}, 600_000);
    if (result !== "built") return result;
    const tmp = path + ".building";
    this.publishing = true;
    try {
      if (this.useInline) {
        await this.dispatch("releaseQueryIndex", {}, 10_000);
        this.inlineLastColorCache = null;
      } else {
        await Promise.all(this.slots.slice(0, -1).filter(slot => slot.child)
          .map(slot => this.dispatch("releaseQueryIndex", {}, 10_000, slot).finally(() => {
            slot.lastColorCache = null;
          })));
      }
      if (this.closed) return "stale";
      renameSync(tmp, path);
      return "built";
    } catch (error) {
      if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return "stale";
      throw error;
    } finally {
      this.publishing = false;
      rmSync(tmp, { force: true });
    }
  }

  async statsBaseline(timeoutMs: number): Promise<{ total: number; trash: number; blobs: number } | null> {
    return this.dispatch("statsBaseline", {}, timeoutMs);
  }

  async listCatalogPage(query: VaultCatalogPageQuery = {}, timeoutMs?: number): Promise<VaultPage<VaultCatalogEntry>> {
    const decodedCursor = decodeCatalogCursor(query.cursor);
    const res = await this.dispatch<{ items: VaultCatalogEntry[]; nextCursor: VaultCatalogCursorPayload | null }>(
      "listCatalogPage",
      {
        scope: query.scope ?? "all",
        folderIds: query.folderIds,
        includeFolders: query.includeFolders === true,
        includeTags: query.includeTags === true,
        similarityImages: query.similarityImages,
        cursor: decodedCursor,
        limit: query.limit ?? 2000,
      },
      timeoutMs,
    );
    return {
      items: res.items,
      nextCursor: encodeCatalogCursor(res.nextCursor),
    };
  }

  /** Test-only method enabled only when opts.allowTestSql === true */
  async debugRawSql(sql: string, timeoutMs: number): Promise<unknown> {
    return this.dispatch("debugRawSql", { sql }, timeoutMs);
  }

  /**
   * Graceful stop -> SIGKILL fallback -> waits for actual OS `exit` event on EVERY subprocess.
   */
  async stopAndJoin(gracefulMs = 5_000, hardTimeoutMs = 10_000): Promise<void> {
    this.closed = true;
    this.invalidateColorScanCache();
    if (this.inlineDb) {
      try {
        releaseQueryIndex();
        if (this.inlineDb.open) this.inlineDb.close();
      } finally {
        this.inlineDb = null;
        this.inlineHandler = null;
      }
    }
    const exitPromises: Array<Promise<void>> = [];

    for (const slot of this.slots) {
      for (const pending of slot.queue.splice(0)) {
        if (pending.queueTimer) clearTimeout(pending.queueTimer);
        pending.reject(new Error("VaultReadPool shutting down"));
      }
      if (slot.activeJob) {
        clearTimeout(slot.activeJob.timer);
        slot.activeJob.job.reject(new Error("VaultReadPool shutting down"));
        slot.activeJob = null;
      }
      const child = slot.child;
      if (!child || child.exitCode !== null || child.signalCode !== null || this.dyingChildren.has(child)) continue;

      exitPromises.push(
        new Promise<void>((resolve, reject) => {
          const hardTimer = setTimeout(() => {
            reject(new Error(`Read subprocess PID ${child.pid} failed to exit within ${hardTimeoutMs}ms`));
          }, hardTimeoutMs);

          const gracefulTimer = setTimeout(() => {
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }, gracefulMs);

          child.once("exit", () => {
            clearTimeout(gracefulTimer);
            clearTimeout(hardTimer);
            resolve();
          });

          this.sendToWorker(slot, { id: this.nextReqId++, op: "shutdown" });
        }),
      );
    }

    for (const dying of this.dyingChildren) {
      if (dying.exitCode !== null || dying.signalCode !== null) continue;
      exitPromises.push(
        new Promise<void>((resolve, reject) => {
          const hardTimer = setTimeout(() => {
            reject(new Error(`Terminated read subprocess PID ${dying.pid} failed to exit within ${hardTimeoutMs}ms`));
          }, hardTimeoutMs);
          dying.once("exit", () => {
            clearTimeout(hardTimer);
            resolve();
          });
          try {
            dying.kill("SIGKILL");
          } catch {
            // ignore
          }
        }),
      );
    }

    await Promise.all(exitPromises);
    if (this.opts?.indexPath) {
      const tmp = this.opts.indexPath + ".building";
      try {
        rmSync(tmp, { force: true });
        rmSync(`${tmp}-journal`, { force: true });
        rmSync(`${tmp}-wal`, { force: true });
        rmSync(`${tmp}-shm`, { force: true });
      } catch {
        // Ignore cleanup races during shutdown.
      }
    }
    if (this.unregisterClient) {
      this.unregisterClient();
      this.unregisterClient = null;
    }
  }
}
