import { existsSync } from "node:fs";
import { opendir, readdir, realpath, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import sharp from "sharp";
import { ViewerDatabase } from "./db.js";
import { IndexWriter } from "./index-writer.js";
import type { LibraryProfileStore, LibraryPathSource } from "./library-profiles.js";
import { safeRelativePath } from "./lib/paths.js";
import { readStableJson } from "./stable-json.js";
import type { EagleItem, IndexOperation, IndexStatus, LibraryMetadata, ReconciliationStatus, VerificationStatus } from "./types.js";
import { PerformanceConfig, MemoryMonitor } from "./performance-config.js";
import { readMtimeIndex, type MtimeIndex } from "./mtime-index.js";

const METADATA_BACKFILL_BATCH_SIZE = PerformanceConfig.indexer.metadataBackfillBatchSize;
const METADATA_BACKFILL_READ_CONCURRENCY = PerformanceConfig.indexer.metadataBackfillConcurrency;
const METADATA_BACKFILL_BATCH_PAUSE_MS = PerformanceConfig.indexer.metadataBackfillPauseMs;

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      const value = values[index];
      if (value !== undefined) results[index] = await mapper(value);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
}

function isEagleItem(value: unknown): value is EagleItem {
  return Boolean(
    value && typeof value === "object" &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "name") === "string" &&
    typeof Reflect.get(value, "ext") === "string",
  );
}

export class EagleIndexer {
  private libraryPath: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private colorIndexTimer: NodeJS.Timeout | null = null;
  private metadataIndexTimer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private colorBuild: Promise<void> | null = null;
  private resumeTimer?: NodeJS.Timeout;
  private reconciliationTimer?: NodeJS.Timeout;
  private metadataIndexing = false;
  private metadataIndexBuild: Promise<void> | null = null;
  private verifying = false;
  private reconciling = false;
  private stopped = false;
  private readonly writer: IndexWriter;
  private readonly folderImports = new Map<string, Promise<void>>();
  private folderScopeBuild: Promise<void> | null = null;
  private randomKeyBuild: Promise<void> | null = null;
  private readonly missingItemReads = new Set<string>();
  private readonly memoryMonitor: MemoryMonitor;
  private status: IndexStatus = {
    phase: "idle",
    indexed: 0,
    expected: 0,
    message: "等待启动",
    lastSyncAt: null,
    eagleConnected: false,
    source: {
      state: "unconfigured",
      profileId: null,
      filesystemAvailable: false,
      eagleApiAvailable: false,
      apiAccelerationActive: false,
      pathSource: null,
      lastSuccessfulReadAt: null,
      error: null,
    },
    operation: "idle",
    operationStartedAt: null,
    processed: 0,
    total: 0,
    itemsPerSecond: 0,
    palette: {
      state: "idle",
      processed: 0,
      total: 0,
      itemsPerSecond: 0,
      lastUpdatedAt: null,
      error: null,
    },
    metadata: {
      state: "idle",
      processed: 0,
      total: 0,
      itemsPerSecond: 0,
      lastUpdatedAt: null,
      error: null,
    },
    verification: {
      state: "idle",
      checked: 0,
      total: 0,
      missingFiles: 0,
      damagedThumbnails: 0,
      itemsPerSecond: 0,
      startedAt: null,
      lastRunAt: null,
      error: null,
    },
    reconciliation: {
      state: "idle",
      scannedDirectories: 0,
      databaseItems: 0,
      restoredItems: 0,
      importedItems: 0,
      deletedItems: 0,
      invalidMetadata: 0,
      startedAt: null,
      lastRunAt: null,
      error: null,
    },
    recovery: {
      state: "idle",
      attempts: 0,
      retryAt: null,
      lastError: null,
    },
  };

  constructor(
    private readonly db: ViewerDatabase,
    private readonly apiUrl: string,
    private readonly configuredPath: string | null,
    private readonly logger: FastifyBaseLogger,
    private readonly profiles?: LibraryProfileStore,
    private readonly profileId?: string,
    private readonly canRunBackgroundIo: () => boolean = () => true,
  ) {
    this.writer = new IndexWriter(db.path, db);
    this.memoryMonitor = new MemoryMonitor();
    this.restorePersistentStatus();
  }

  getLibraryPath(): string | null {
    return this.libraryPath;
  }

  getStatus(): IndexStatus {
    return {
      ...this.status,
      source: { ...this.status.source },
      palette: { ...this.status.palette },
      metadata: { ...this.status.metadata },
      verification: { ...this.status.verification },
      reconciliation: { ...this.status.reconciliation },
      recovery: { ...this.status.recovery },
    };
  }

  cachePaths(id: string, thumbnailPath: string | null, originalPath: string | null): void {
    void this.writer.updatePaths(id, thumbnailPath, originalPath).catch((error: unknown) => {
      this.logger.debug({ err: error, id }, "Unable to persist resolved media paths");
    });
  }

  cacheMedia(id: string, kind: "thumbnail" | "preview", relativePath: string, sourceVersion: number): Promise<void> {
    return this.writer.upsertMediaCache(id, kind, relativePath, sourceVersion);
  }

  invalidateMediaPaths(id: string): void {
    void this.writer.clearMediaPaths(id).catch((error: unknown) => {
      this.logger.debug({ err: error, id }, "Unable to clear stale media paths");
    });
  }

  isBusy(): boolean {
    return this.syncing || this.verifying || this.reconciling || this.colorBuild !== null || this.status.operation !== "idle";
  }

  startManualSync(folderId?: string): { started: boolean; message: string } {
    if (this.isBusy()) return { started: false, message: "已有索引任务正在运行" };
    const folder = folderId ? this.db.getFolderById(folderId) : null;
    if (folderId && !folder) return { started: false, message: "指定文件夹不存在" };
    this.syncing = true;
    void this.runManualSync(folderId, folder?.path ?? folder?.name ?? null);
    return { started: true, message: folder ? `正在同步 ${folder.path}` : "正在同步全部变更" };
  }

  async syncAfterMove(isActive: () => boolean): Promise<boolean> {
    const deadline = Date.now() + 120_000;
    while (this.isBusy() && isActive() && Date.now() < deadline) await pause(250);
    if (!isActive() || !this.libraryPath || this.isBusy()) return false;
    this.syncing = true;
    return this.runManualSync(undefined, null);
  }

  startVerification(resume = false): { started: boolean; message: string } {
    if (this.isBusy()) return { started: false, message: "已有索引任务正在运行" };
    this.verifying = true;
    const total = this.db.countImageItems();
    this.beginOperation("verification", resume ? "正在从检查点继续完整校验" : "正在校验素材文件和缩略图", total);
    this.status.verification = {
      ...this.status.verification,
      state: "running",
      checked: resume ? this.status.verification.checked : 0,
      total,
      missingFiles: resume ? this.status.verification.missingFiles : 0,
      damagedThumbnails: resume ? this.status.verification.damagedThumbnails : 0,
      itemsPerSecond: 0,
      startedAt: resume ? this.status.verification.startedAt : Date.now(),
      error: null,
    };
    void this.runVerification(resume);
    return { started: true, message: resume ? "正在从检查点继续完整校验" : "正在执行完整校验" };
  }

  startReconciliation(): { started: boolean; message: string } {
    if (this.isBusy()) return { started: false, message: "已有索引任务正在运行" };
    this.reconciling = true;
    this.beginOperation("reconciliation", "正在对账素材目录与索引", 0);
    void this.runReconciliation();
    return { started: true, message: "正在对账素材目录与索引" };
  }

  async runMaintenance<T>(operation: Extract<IndexOperation, "backup" | "restore">, message: string, task: () => Promise<T>): Promise<T> {
    if (this.isBusy()) throw new Error("已有索引任务正在运行");
    this.beginOperation(operation, message, 1);
    let succeeded = false;
    try {
      const result = await task();
      this.updateOperation(1, 1);
      succeeded = true;
      return result;
    } finally {
      if (operation !== "restore" || !succeeded) this.finishOperation("索引已就绪");
    }
  }

  async ensureFolderIndexed(folderId: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{6,64}$/.test(folderId)) return;
    if (this.db.getMeta("index_state") === "complete") return;
    if (!this.status.source.apiAccelerationActive) return;
    const existing = this.folderImports.get(folderId);
    if (existing) return existing;
    const job = (async () => {
      try {
        const response = await fetch(`${this.apiUrl}/api/item/list?limit=100000&offset=0&folders=${encodeURIComponent(folderId)}`, {
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) return;
        const body: unknown = await response.json();
        const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
        if (Array.isArray(data)) {
          const items = data.filter(isEagleItem);
          for (let offset = 0; offset < items.length; offset += 500) {
            await this.writer.upsertItems(items.slice(offset, offset + 500));
          }
          this.status.indexed = this.db.countItems();
        }
      } catch (error) {
        this.logger.debug({ err: error, folderId }, "Unable to prioritize folder indexing");
      }
    })();
    this.folderImports.set(folderId, job);
    try {
      await job;
    } finally {
      this.folderImports.delete(folderId);
    }
  }

  async ensureFolderScopeReady(): Promise<void> {
    if (this.db.getMeta("folder_scope_state") === "ready") return;
    if (this.folderScopeBuild) return this.folderScopeBuild;
    this.folderScopeBuild = (async () => {
      this.setStatus("scanning", "正在建立子文件夹快速查询索引");
      await this.writer.rebuildFolderScope();
      await this.writer.setMeta("folder_scope_state", "ready");
    })();
    try {
      await this.folderScopeBuild;
    } finally {
      this.folderScopeBuild = null;
    }
  }

  async ensureRandomKeysReady(): Promise<void> {
    if (this.db.getMeta("random_key_state") === "ready") return;
    if (this.randomKeyBuild) return this.randomKeyBuild;
    this.randomKeyBuild = (async () => {
      this.setStatus("scanning", "正在建立随机浏览索引");
      await this.writer.rebuildRandomKeys();
      await this.writer.setMeta("random_key_state", "ready");
    })();
    try {
      await this.randomKeyBuild;
    } finally {
      this.randomKeyBuild = null;
    }
  }

  async start(): Promise<void> {
    if (this.syncing) return;
    this.stopped = false;
    this.syncing = true;
    this.beginOperation("startup", "正在启动索引", 0);
    try {
      this.setStatus("discovering", "正在定位 Eagle 素材库");
      const discovered = await this.discoverLibrary();
      this.libraryPath = discovered?.path ?? null;
      this.status.source.profileId = this.profileId ?? null;
      this.status.source.pathSource = discovered?.source ?? null;
      if (!this.libraryPath) {
        const indexed = this.db.countItems();
        this.status.indexed = indexed;
        this.status.expected = Number(this.db.getMeta("expected_count") ?? indexed);
        this.status.source = {
          ...this.status.source,
          state: indexed > 0 ? "degraded" : "unconfigured",
          filesystemAvailable: false,
          apiAccelerationActive: false,
          error: "素材库路径不可用",
        };
        this.setStatus(indexed > 0 ? "degraded" : "error", indexed > 0 ? "素材库已断开，正在使用本地索引" : "尚未配置可用的 Eagle 素材库");
        this.finishOperation(this.status.message);
        this.schedulePoll();
        return;
      }
      this.status.source = {
        ...this.status.source,
        state: "online",
        filesystemAvailable: true,
        lastSuccessfulReadAt: Date.now(),
        error: null,
      };
      if (this.profiles && this.profileId) await this.profiles.ensureIdentity(this.profileId, this.libraryPath);
      await this.probeEagle();
      await this.loadFolders();
      const mtime = await this.readMtimeIndex();
      this.status.expected = Number(mtime?.all) || 0;
      this.status.total = this.status.expected;
      const existing = this.db.countItems();
      this.status.indexed = existing;

      const indexComplete = this.db.getMeta("index_state") === "complete";
      if (existing === 0 || !indexComplete) {
        await this.initialImport(mtime?.all ?? 0);
      } else {
        await this.incrementalSync(mtime);
      }
      await this.reconcileMissingDirectories();
      await this.ensureFolderScopeReady();
      await this.ensureRandomKeysReady();
      this.setStatus("ready", "索引已就绪");
      this.status.indexed = this.db.countItems();
      this.updateReadyPaletteCount();
      this.status.lastSyncAt = Date.now();
      this.finishOperation("索引已就绪");
      this.markRecovered();
      this.schedulePoll();
      this.scheduleMetadataIndex();
      this.scheduleColorIndex();
      if (["running", "interrupted"].includes(this.status.verification.state)) {
        clearTimeout(this.resumeTimer);
        this.resumeTimer = setTimeout(() => {
          if (!this.stopped && !this.isBusy()) this.startVerification(true);
        }, 10_000);
        this.resumeTimer.unref();
      }
      const lastReconciliation = Number(this.db.getMeta("reconciliation_last_run") ?? 0);
      const tolerance = Math.max(50, this.status.expected * 0.002);
      if (!lastReconciliation || Date.now() - lastReconciliation > 24 * 60 * 60_000 || Math.abs(this.status.indexed - this.status.expected) > tolerance) {
        clearTimeout(this.reconciliationTimer);
        this.reconciliationTimer = setTimeout(() => {
          if (!this.stopped && !this.isBusy()) this.startReconciliation();
        }, 15_000);
        this.reconciliationTimer.unref();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知索引错误";
      this.setStatus("error", message);
      this.status.operation = "idle";
      this.status.operationStartedAt = null;
      this.recordRecoveryFailure(message, () => void this.start());
      this.logger.error({ err: error }, "Eagle indexer failed");
    } finally {
      this.syncing = false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.resumeTimer);
    clearTimeout(this.reconciliationTimer);
    if (this.timer) clearInterval(this.timer);
    if (this.colorIndexTimer) clearTimeout(this.colorIndexTimer);
    if (this.metadataIndexTimer) clearTimeout(this.metadataIndexTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.status.verification.state === "running") {
      this.status.verification.state = "interrupted";
      await this.writer.setMeta("verification_state", "interrupted");
    }
    if (this.status.reconciliation.state === "running") this.status.reconciliation.state = "interrupted";
    if (this.status.metadata.state === "building") {
      this.status.metadata.state = "interrupted";
      await this.writer.setMeta("metadata_index_state", "interrupted").catch(() => undefined);
    }
    await this.metadataIndexBuild?.catch(() => undefined);
    await this.colorBuild;
    await Promise.all(this.folderImports.values());
    await this.writer.close();
  }

  private scheduleMetadataIndex(delay = 2_000): void {
    if (this.db.getMeta("metadata_index_version") === "1" || this.stopped) return;
    if (this.metadataIndexTimer) clearTimeout(this.metadataIndexTimer);
    this.metadataIndexTimer = setTimeout(() => {
      this.metadataIndexBuild = this.ensureMetadataIndexReady().finally(() => {
        this.metadataIndexBuild = null;
      });
    }, delay);
    this.metadataIndexTimer.unref();
  }

  private async ensureMetadataIndexReady(): Promise<void> {
    if (this.metadataIndexing || this.db.getMeta("metadata_index_version") === "1" || !this.libraryPath) return;
    this.metadataIndexing = true;
    const total = this.db.countMetadataBackfillItems();
    const startedAt = Date.now();
    let cursor = this.db.getMeta("metadata_index_cursor") ?? "";
    let processed = Number(this.db.getMeta("metadata_index_processed") ?? 0) || 0;
    this.status.metadata = {
      state: "building",
      processed,
      total,
      itemsPerSecond: 0,
      lastUpdatedAt: this.status.metadata.lastUpdatedAt,
      error: null,
    };
    try {
      await this.writer.setMeta("metadata_index_state", "building");
      while (!this.stopped) {
        await this.waitForBackgroundIoWindow();
        const batch = this.db.getMetadataBackfillBatch(cursor, METADATA_BACKFILL_BATCH_SIZE);
        if (batch.length === 0) break;
        const metadataItems = await mapWithConcurrency(batch, METADATA_BACKFILL_READ_CONCURRENCY, async ({ id }) => {
          await this.waitForBackgroundIoWindow();
          const result = await readStableJson<EagleItem>(join(this.libraryPath as string, "images", `${id}.info`, "metadata.json"));
          if (result.state !== "ok" || !isEagleItem(result.value)) return null;
          const itemDir = join(this.libraryPath as string, "images", `${id}.info`);
          let files: string[];
          try {
            files = await readdir(itemDir);
          } catch {
            return result.value;
          }
          const paths = this.resolveMetadataPaths(result.value, itemDir, files);
          return { ...result.value, ...paths, hasThumbnail: paths.thumbnailPath !== null } satisfies EagleItem;
        });
        const items: EagleItem[] = [];
        for (const item of metadataItems) if (item) items.push(item);
        if (items.length > 0) await this.writer.upsertItems(items, true, false);
        processed += batch.length;
        cursor = batch.at(-1)?.id ?? cursor;
        this.status.metadata.processed = processed;
        this.status.metadata.itemsPerSecond = this.rate(processed, startedAt);
        await this.writer.setMeta("metadata_index_cursor", cursor);
        await this.writer.setMeta("metadata_index_processed", String(processed));
        await pause(METADATA_BACKFILL_BATCH_PAUSE_MS);
      }
      if (this.stopped) throw new Error("服务正在关闭");
      const completedAt = Date.now();
      await this.writer.setMeta("metadata_index_version", "1");
      await this.writer.setMeta("metadata_index_state", "ready");
      await this.writer.setMeta("metadata_index_last_updated", String(completedAt));
      await this.writer.deleteMeta("metadata_index_cursor");
      await this.writer.deleteMeta("metadata_index_processed");
      this.status.metadata = {
        state: "ready",
        processed: total,
        total,
        itemsPerSecond: this.rate(processed, startedAt),
        lastUpdatedAt: completedAt,
        error: null,
      };
      this.logger.info({ indexed: processed }, "Eagle metadata filters are ready");
    } catch (error) {
      const message = error instanceof Error ? error.message : "元数据索引失败";
      this.status.metadata.state = this.stopped ? "interrupted" : "error";
      this.status.metadata.error = message;
      await this.writer.setMeta("metadata_index_state", this.status.metadata.state).catch(() => undefined);
      if (!this.stopped) {
        this.logger.warn({ err: error }, "Unable to prepare metadata filters");
        this.scheduleMetadataIndex(60_000);
      }
    } finally {
      this.metadataIndexing = false;
    }
  }

  private async waitForBackgroundIoWindow(): Promise<void> {
    const maxWaitMs = 300_000; // 5分钟超时
    const startTime = Date.now();
    let consecutiveThrottles = 0;

    while (!this.stopped && (!this.canRunBackgroundIo() || this.memoryMonitor.isMemoryPressure())) {
      await pause(100);

      if (Date.now() - startTime > maxWaitMs) {
        this.logger.warn({
          waitTime: maxWaitMs,
          memoryPressure: this.memoryMonitor.isMemoryPressure(),
          backgroundAllowed: this.canRunBackgroundIo(),
        }, "Background I/O window wait timeout, forcing execution with reduced batch size");

        break;
      }

      // 连续节流检查 - 如果持续被内存压力阻塞，尝试强制 GC
      if (this.memoryMonitor.isMemoryPressure()) {
        consecutiveThrottles++;
        if (consecutiveThrottles > 50 && consecutiveThrottles % 50 === 0) {
          this.logger.warn({ consecutiveThrottles }, "Long memory pressure, forcing GC");
          if (global.gc) {
            global.gc();
            await pause(1000); // 给 GC 时间完成
          }
        }
      } else {
        consecutiveThrottles = 0;
      }
    }
  }

  private resolveMetadataPaths(
    item: EagleItem,
    itemDir: string,
    fileNames: readonly string[],
  ): Pick<EagleItem, "thumbnailPath" | "originalPath"> {
    const normalizedExt = item.ext.toLowerCase().replace(/^\./, "");
    const thumbnailName = fileNames.find((file) => /_thumbnail\.[^.]+$/i.test(file)) ?? null;
    const expectedName = `${item.name}.${normalizedExt}`.toLowerCase();
    const originalName = fileNames.find((file) => file.toLowerCase() === expectedName)
      ?? fileNames.find((file) => !/_thumbnail\./i.test(file) && extname(file).slice(1).toLowerCase() === normalizedExt)
      ?? null;
    const libraryPath = this.libraryPath as string;
    return {
      thumbnailPath: thumbnailName ? safeRelativePath(libraryPath, join(itemDir, thumbnailName)) : null,
      originalPath: originalName ? safeRelativePath(libraryPath, join(itemDir, originalName)) : null,
    };
  }

  private async ensureColorIndexReady(): Promise<void> {
    if (this.stopped || this.db.getMeta("color_index_version") === "2") return;
    const startedAt = Date.now();
    try {
      if (this.db.getMeta("color_legacy_index_version") !== "1") {
        await this.writer.rebuildLegacyColorIndex();
        await this.writer.setMeta("color_legacy_index_version", "1");
      }
      const expected = this.db.countItems();
      if (expected === 0) return;
      this.status.palette = {
        state: "building",
        processed: 0,
        total: expected,
        itemsPerSecond: 0,
        lastUpdatedAt: this.status.palette.lastUpdatedAt,
        error: null,
      };
      await this.writer.setMeta("color_index_state", "building");
      if (!this.libraryPath) throw new Error("素材库路径不可用");
      const ids = [...this.db.getItemIds()];
      let processed = 0;
      const BATCH_SIZE = PerformanceConfig.indexer.colorIndexBatchSize;
      const PAUSE_MS = PerformanceConfig.indexer.colorIndexPauseMs;

      for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
        await this.waitForBackgroundIoWindow();
        if (this.stopped) return;

        const batchIds = ids.slice(offset, offset + BATCH_SIZE);
        const results = await Promise.all(batchIds.map((id) => readStableJson<EagleItem>(join(this.libraryPath as string, "images", `${id}.info`, "metadata.json"))));
        const items = results
          .filter((result): result is Extract<typeof result, { state: "ok" }> => result.state === "ok")
          .map((result) => result.value)
          .filter(isEagleItem);
        if (items.length > 0) await this.writer.updateItemPalettes(items);
        processed += batchIds.length;
        this.status.palette.processed = processed;
        this.status.palette.itemsPerSecond = this.rate(processed, startedAt);

        // 添加批次间暂停，避免持续占用 CPU
        if (offset + BATCH_SIZE < ids.length) {
          await pause(PAUSE_MS);
        }
      }
      await this.writer.setMeta("color_index_version", "2");
      await this.writer.setMeta("color_index_state", "ready");
      const completedAt = Date.now();
      this.status.palette = {
        state: "ready",
        processed,
        total: expected,
        itemsPerSecond: this.rate(processed, startedAt),
        lastUpdatedAt: completedAt,
        error: null,
      };
      await this.writer.setMeta("color_index_last_updated", String(completedAt));
      this.logger.info({ indexed: processed }, "Eagle color palettes are ready from filesystem metadata");
    } catch (error) {
      const message = error instanceof Error ? error.message : "调色板索引失败";
      this.status.palette.state = "error";
      this.status.palette.error = message;
      await this.writer.setMeta("color_index_state", "error").catch(() => undefined);
      this.logger.debug({ err: error }, "Unable to prepare the optional color index");
    } finally {
      if (!this.stopped && this.db.getMeta("color_index_version") !== "2") this.scheduleColorIndex(5 * 60_000);
    }
  }

  private scheduleColorIndex(delay = 5_000): void {
    if (this.colorIndexTimer) clearTimeout(this.colorIndexTimer);
    if (this.stopped) return;
    this.colorIndexTimer = setTimeout(() => {
      if (this.stopped || this.colorBuild) return;
      this.colorBuild = this.ensureColorIndexReady()
        .catch(error => this.logger.debug({ err: error }, "Color indexing failed"))
        .finally(() => { this.colorBuild = null; });
    }, delay);
    this.colorIndexTimer.unref();
  }

  private schedulePoll(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.poll(), 30_000);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    if (this.syncing) return;
    if (!this.libraryPath) {
      await this.start();
      return;
    }
    if (!existsSync(join(this.libraryPath, "metadata.json")) || !existsSync(join(this.libraryPath, "mtime.json")) || !existsSync(join(this.libraryPath, "images"))) {
      this.libraryPath = null;
      this.status.source.state = "degraded";
      this.status.source.filesystemAvailable = false;
      this.status.source.apiAccelerationActive = false;
      this.status.source.error = "素材库路径不可用";
      this.setStatus("degraded", "素材库已断开，正在使用本地索引");
      return;
    }
    if (this.status.recovery.retryAt && this.status.recovery.retryAt > Date.now()) return;
    this.syncing = true;
    try {
      await this.probeEagle();
      await this.loadFolders();
      await this.incrementalSync(await this.readMtimeIndex());
      this.status.indexed = this.db.countItems();
      this.updateReadyPaletteCount();
      this.status.lastSyncAt = Date.now();
      this.status.source.state = "online";
      this.status.source.filesystemAvailable = true;
      this.status.source.lastSuccessfulReadAt = Date.now();
      this.status.source.error = null;
      this.setStatus("ready", "索引已同步");
      this.finishOperation("索引已同步");
      this.markRecovered();
    } catch (error) {
      this.logger.warn({ err: error }, "Incremental Eagle sync failed");
      const message = error instanceof Error ? error.message : "增量同步失败";
      this.status.message = "同步暂时失败，将自动重试";
      this.status.source.state = "degraded";
      this.status.source.filesystemAvailable = false;
      this.status.source.error = message;
      this.recordRecoveryFailure(message);
    } finally {
      this.syncing = false;
    }
  }

  private async runManualSync(folderId: string | undefined, folderPath: string | null): Promise<boolean> {
    const operation: IndexOperation = folderId ? "folder-sync" : "sync";
    this.beginOperation(operation, folderId ? `正在同步文件夹：${folderPath ?? folderId}` : "正在同步全部变更", 0);
    try {
      await this.probeEagle();
      await this.loadFolders();
      await this.incrementalSync(await this.readMtimeIndex());

      if (folderId && this.status.source.apiAccelerationActive) {
        const response = await fetch(`${this.apiUrl}/api/item/list?limit=100000&offset=0&folders=${encodeURIComponent(folderId)}`, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`Eagle 文件夹接口返回 ${response.status}`);
        const body: unknown = await response.json();
        const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
        if (!Array.isArray(data)) throw new Error("Eagle 未返回有效的文件夹素材列表");
        const items = data.filter(isEagleItem);
        const returnedIds = new Set(items.map((item) => item.id));
        const staleIds = [...this.db.getItemIdsInFolder(folderId)].filter((id) => !returnedIds.has(id));
        this.beginOperation("folder-sync", `正在同步文件夹：${folderPath ?? folderId}`, items.length + staleIds.length);
        let processed = 0;
        for (let offset = 0; offset < items.length; offset += 500) {
          const batch = items.slice(offset, offset + 500);
          await this.writer.upsertItems(batch);
          processed += batch.length;
          this.updateOperation(processed, items.length + staleIds.length);
        }
        if (this.libraryPath) {
          for (let offset = 0; offset < staleIds.length; offset += 250) {
            const batchIds = staleIds.slice(offset, offset + 250);
            const refreshed = (await Promise.all(batchIds.map((id) => (
              this.readJson<EagleItem>(join(this.libraryPath as string, "images", `${id}.info`, "metadata.json"))
            )))).filter((item): item is EagleItem => Boolean(item && isEagleItem(item)));
            if (refreshed.length > 0) await this.writer.upsertItems(refreshed);
            processed += batchIds.length;
            this.updateOperation(processed, items.length + staleIds.length);
          }
        }
      }

      this.status.indexed = this.db.countItems();
      this.updateReadyPaletteCount();
      this.status.lastSyncAt = Date.now();
      this.setStatus("ready", folderId ? "指定文件夹同步完成" : "索引已同步");
      this.finishOperation(this.status.message);
      this.markRecovered();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "手动同步失败";
      this.logger.warn({ err: error, folderId }, "Manual index sync failed");
      this.status.message = `${message}，将自动重试`;
      this.recordRecoveryFailure(message, () => {
        if (!this.stopped && !this.isBusy()) this.startManualSync(folderId);
      });
      this.finishOperation("同步暂时失败，将自动重试");
      return false;
    } finally {
      this.syncing = false;
    }
  }

  private async runReconciliation(): Promise<void> {
    const startedAt = Date.now();
    this.status.reconciliation = {
      state: "running",
      scannedDirectories: 0,
      databaseItems: 0,
      restoredItems: 0,
      importedItems: 0,
      deletedItems: 0,
      invalidMetadata: 0,
      startedAt,
      lastRunAt: this.status.reconciliation.lastRunAt,
      error: null,
    };
    try {
      if (!this.libraryPath) throw new Error("尚未定位 Eagle 素材库");
      const imagesDir = join(this.libraryPath, "images");
      const directoryIds = new Set<string>();
      const directory = await opendir(imagesDir);
      for await (const entry of directory) {
        if (this.stopped) throw new Error("服务正在关闭");
        if (entry.isDirectory() && entry.name.endsWith(".info")) directoryIds.add(entry.name.slice(0, -5));
      }
      this.status.reconciliation.scannedDirectories = directoryIds.size;
      this.status.total = directoryIds.size;

      const records: ReturnType<ViewerDatabase["getReconciliationItems"]> = [];
      let afterId = "";
      while (!this.stopped) {
        const batch = this.db.getReconciliationItems(afterId);
        if (batch.length === 0) break;
        records.push(...batch);
        afterId = batch[batch.length - 1].id;
        await pause(0);
      }
      if (this.stopped) return;
      this.status.reconciliation.databaseItems = records.length;
      const byId = new Map(records.map((record) => [record.id, record]));
      const candidates = [...directoryIds].filter((id) => !byId.has(id) || byId.get(id)?.isDeleted);
      let processed = 0;
      for (let offset = 0; offset < candidates.length; offset += 64) {
        const ids = candidates.slice(offset, offset + 64);
        const items = await Promise.all(ids.map((id) => this.readJson<EagleItem>(join(imagesDir, `${id}.info`, "metadata.json"))));
        const valid: EagleItem[] = [];
        for (let index = 0; index < ids.length; index += 1) {
          const item = items[index];
          if (!item || !isEagleItem(item)) {
            this.status.reconciliation.invalidMetadata += 1;
            continue;
          }
          valid.push(item);
          if (!item.isDeleted) {
            if (byId.has(item.id)) this.status.reconciliation.restoredItems += 1;
            else this.status.reconciliation.importedItems += 1;
          }
        }
        if (valid.length > 0) await this.writer.upsertItems(valid);
        processed += ids.length;
        this.updateOperation(processed, Math.max(candidates.length, 1));
      }

      const missingActiveDirectories = records.filter((record) => !record.isDeleted && !directoryIds.has(record.id)).map((record) => record.id);
      const missingDeletedDirectories = records.filter((record) => record.isDeleted && !directoryIds.has(record.id)).map((record) => record.id);
      // Guard against a transiently empty/unmounted images directory wiping the database.
      const healthyListing = directoryIds.size > 0 || records.length === 0;
      if (healthyListing) {
        for (let offset = 0; offset < missingActiveDirectories.length; offset += 1_000) {
          await this.writer.markDeletedMany(missingActiveDirectories.slice(offset, offset + 1_000));
        }
        for (let offset = 0; offset < missingDeletedDirectories.length; offset += 1_000) {
          await this.writer.purgeDeletedItems(missingDeletedDirectories.slice(offset, offset + 1_000));
        }
      }
      this.status.reconciliation.deletedItems = healthyListing ? missingActiveDirectories.length : 0;
      this.status.indexed = this.db.countItems();
      const completedAt = Date.now();
      this.status.reconciliation.state = "ready";
      this.status.reconciliation.lastRunAt = completedAt;
      await this.writer.setMeta("reconciliation_result", JSON.stringify(this.status.reconciliation));
      await this.writer.setMeta("reconciliation_last_run", String(completedAt));
      this.finishOperation("索引对账完成");
      this.markRecovered();
    } catch (error) {
      const message = error instanceof Error ? error.message : "索引对账失败";
      this.status.reconciliation.state = this.stopped ? "interrupted" : "error";
      this.status.reconciliation.error = message;
      this.finishOperation(this.stopped ? "索引对账已暂停" : "索引对账失败");
      if (!this.stopped) this.logger.warn({ err: error }, "Index reconciliation failed");
    } finally {
      this.reconciling = false;
    }
  }

  private async runVerification(resume: boolean): Promise<void> {
    const total = this.db.countImageItems();
    let checked = 0;
    let missingFiles = 0;
    let damagedThumbnails = 0;
    let cursor = "";
    let startedAt = Date.now();

    if (resume) {
      const checkpoint = this.parseMeta<Pick<VerificationStatus, "checked" | "missingFiles" | "damagedThumbnails" | "startedAt"> & { cursor: string }>("verification_checkpoint");
      if (checkpoint) {
        checked = checkpoint.checked;
        missingFiles = checkpoint.missingFiles;
        damagedThumbnails = checkpoint.damagedThumbnails;
        cursor = checkpoint.cursor;
        startedAt = checkpoint.startedAt ?? startedAt;
      }
    } else {
      await this.writer.deleteMeta("verification_checkpoint");
    }

    this.beginOperation("verification", resume ? "正在从检查点继续完整校验" : "正在校验素材文件和缩略图", total);
    this.status.verification = {
      state: "running",
      checked,
      total,
      missingFiles,
      damagedThumbnails,
      itemsPerSecond: this.rate(checked, startedAt),
      startedAt,
      lastRunAt: this.status.verification.lastRunAt,
      error: null,
    };

    try {
      await this.writer.setMeta("verification_state", "running");
      while (!this.stopped) {
        const batch = this.db.getVerificationBatch(cursor, 96);
        if (batch.length === 0) break;
        for (let offset = 0; offset < batch.length; offset += 12) {
          const results = await Promise.all(batch.slice(offset, offset + 12).map((item) => this.verifyItem(item)));
          for (const result of results) {
            missingFiles += result.missingFile ? 1 : 0;
            damagedThumbnails += result.damagedThumbnail ? 1 : 0;
          }
        }
        checked += batch.length;
        cursor = batch.at(-1)?.id ?? cursor;
        const itemsPerSecond = this.rate(checked, startedAt);
        this.status.verification = {
          ...this.status.verification,
          checked,
          total,
          missingFiles,
          damagedThumbnails,
          itemsPerSecond,
        };
        this.updateOperation(checked, total);
        await this.writer.setMeta("verification_checkpoint", JSON.stringify({
          cursor, checked, missingFiles, damagedThumbnails, startedAt,
        }));
      }
      if (this.stopped) throw new Error("服务正在关闭");
      const lastRunAt = Date.now();
      this.status.verification = {
        ...this.status.verification,
        state: "ready",
        checked,
        total,
        missingFiles,
        damagedThumbnails,
        itemsPerSecond: this.rate(checked, startedAt),
        lastRunAt,
        error: null,
      };
      await this.writer.setMeta("verification_state", "ready");
      await this.writer.setMeta("verification_result", JSON.stringify(this.status.verification));
      await this.writer.deleteMeta("verification_checkpoint");
      this.finishOperation("完整校验完成");
      this.markRecovered();
    } catch (error) {
      const message = error instanceof Error ? error.message : "完整校验失败";
      this.status.verification.state = this.stopped ? "interrupted" : "error";
      this.status.verification.error = message;
      await this.writer.setMeta("verification_state", this.stopped ? "interrupted" : "error").catch(() => undefined);
      if (!this.stopped) {
        this.recordRecoveryFailure(message, () => {
          if (!this.stopped && !this.isBusy()) this.startVerification(true);
        });
      }
      this.finishOperation(this.stopped ? "校验已暂停，将在下次启动继续" : "校验失败，将自动重试");
    } finally {
      this.verifying = false;
    }
  }

  private async verifyItem(item: { id: string; name: string; ext: string }): Promise<{ missingFile: boolean; damagedThumbnail: boolean }> {
    if (!this.libraryPath) return { missingFile: true, damagedThumbnail: true };
    const itemDirectory = join(this.libraryPath, "images", `${item.id}.info`);
    let files: string[];
    try {
      files = (await readdir(itemDirectory, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch {
      return { missingFile: true, damagedThumbnail: true };
    }
    const normalizedExt = item.ext.toLowerCase().replace(/^\./, "");
    const expectedName = `${item.name}.${normalizedExt}`.toLowerCase();
    const originalName = files.find((file) => file.toLowerCase() === expectedName)
      ?? files.find((file) => !/_thumbnail\./i.test(file) && extname(file).slice(1).toLowerCase() === normalizedExt);
    const thumbnailName = files.find((file) => /_thumbnail\.[^.]+$/i.test(file));
    let missingFile = !originalName;
    if (originalName) {
      try {
        const info = await stat(join(itemDirectory, originalName));
        missingFile = info.size <= 0;
      } catch {
        missingFile = true;
      }
    }
    if (!thumbnailName) return { missingFile, damagedThumbnail: true };
    try {
      const thumbnailPath = join(itemDirectory, thumbnailName);
      const info = await stat(thumbnailPath);
      if (info.size <= 0) return { missingFile, damagedThumbnail: true };
      const metadata = await sharp(thumbnailPath, { failOn: "error" }).metadata();
      return { missingFile, damagedThumbnail: !metadata.format || !metadata.width || !metadata.height };
    } catch {
      return { missingFile, damagedThumbnail: true };
    }
  }

  private async probeEagle(): Promise<boolean> {
    try {
      const response = await fetch(`${this.apiUrl}/api/library/info`, { signal: AbortSignal.timeout(3_000) });
      this.status.eagleConnected = response.ok;
      this.status.source.eagleApiAvailable = response.ok;
      this.status.source.apiAccelerationActive = false;
      if (response.ok && this.libraryPath) {
        const body: unknown = await response.json();
        const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
        const library = data && typeof data === "object" ? Reflect.get(data, "library") : null;
        const apiPath = library && typeof library === "object" ? Reflect.get(library, "path") : null;
        if (typeof apiPath === "string") {
          const [apiRealPath, configuredRealPath] = await Promise.all([realpath(apiPath), realpath(this.libraryPath)]);
          this.status.source.apiAccelerationActive = apiRealPath.toLowerCase() === configuredRealPath.toLowerCase();
        }
      }
    } catch {
      this.status.eagleConnected = false;
      this.status.source.eagleApiAvailable = false;
      this.status.source.apiAccelerationActive = false;
    }
    return this.status.eagleConnected;
  }

  private beginOperation(operation: IndexOperation, message: string, total: number): void {
    this.status.operation = operation;
    this.status.operationStartedAt = Date.now();
    this.status.processed = 0;
    this.status.total = Math.max(0, total);
    this.status.itemsPerSecond = 0;
    this.status.message = message;
  }

  private updateOperation(processed: number, total = this.status.total): void {
    this.status.processed = Math.max(0, processed);
    this.status.total = Math.max(0, total);
    this.status.itemsPerSecond = this.rate(this.status.processed, this.status.operationStartedAt ?? Date.now());
  }

  private finishOperation(message: string): void {
    this.status.message = message;
    this.status.operation = "idle";
    this.status.operationStartedAt = null;
  }

  private rate(processed: number, startedAt: number): number {
    const seconds = Math.max(0.25, (Date.now() - startedAt) / 1_000);
    return Math.round(processed / seconds * 10) / 10;
  }

  private recordRecoveryFailure(message: string, retry?: () => void): void {
    const attempts = this.status.recovery.attempts + 1;

    // 区分错误类型，网络错误使用较短退避
    const isNetworkError = message.includes("ENOTFOUND") ||
                          message.includes("ETIMEDOUT") ||
                          message.includes("ECONNREFUSED") ||
                          message.includes("fetch");

    // 网络错误：15s, 30s, 1m, 2m, 4m, 8m, 最大10分钟
    // 文件系统错误：15s, 30s, 1m, 2m, 4m, 8m, 15m, 最大15分钟
    const maxDelay = isNetworkError ? 10 * 60_000 : 15 * 60_000;
    const delay = Math.min(maxDelay, 15_000 * 2 ** Math.min(isNetworkError ? 5 : 6, attempts - 1));

    this.status.recovery = {
      state: "retrying",
      attempts,
      retryAt: Date.now() + delay,
      lastError: message,
    };

    this.logger.warn({
      attempts,
      nextRetryIn: Math.round(delay / 1000),
      error: message,
      errorType: isNetworkError ? 'network' : 'filesystem',
    }, "索引同步失败，将自动重试");

    if (!retry || this.stopped) return;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(retry, delay);
    this.recoveryTimer.unref();
  }

  private markRecovered(): void {
    this.status.recovery = {
      state: this.status.recovery.attempts > 0 ? "recovered" : "idle",
      attempts: this.status.recovery.attempts,
      retryAt: null,
      lastError: null,
    };
  }

  private updateReadyPaletteCount(): void {
    if (this.status.palette.state !== "ready") return;
    this.status.palette.processed = this.status.indexed;
    this.status.palette.total = this.status.indexed;
  }

  private restorePersistentStatus(): void {
    const paletteReady = this.db.getMeta("color_index_version") === "2";
    const paletteUpdatedAt = Number(this.db.getMeta("color_index_last_updated") ?? 0) || null;
    const count = this.db.countItems();
    this.status.palette = {
      state: paletteReady ? "ready" : (this.db.getMeta("color_index_state") as IndexStatus["palette"]["state"] | null) ?? "idle",
      processed: paletteReady ? count : 0,
      total: count,
      itemsPerSecond: 0,
      lastUpdatedAt: paletteUpdatedAt,
      error: null,
    };
    const metadataReady = this.db.getMeta("metadata_index_version") === "1";
    const metadataState = this.db.getMeta("metadata_index_state") as IndexStatus["metadata"]["state"] | null;
    const metadataProcessed = Number(this.db.getMeta("metadata_index_processed") ?? 0) || 0;
    const metadataUpdatedAt = Number(this.db.getMeta("metadata_index_last_updated") ?? 0) || null;
    this.status.metadata = {
      state: metadataReady ? "ready" : metadataState === "building" ? "interrupted" : metadataState ?? "idle",
      processed: metadataReady ? count : metadataProcessed,
      total: count,
      itemsPerSecond: 0,
      lastUpdatedAt: metadataUpdatedAt,
      error: null,
    };
    const verification = this.parseMeta<VerificationStatus>("verification_result");
    if (verification) this.status.verification = verification;
    const verificationState = this.db.getMeta("verification_state");
    if (verificationState === "running" || verificationState === "interrupted") {
      const checkpoint = this.parseMeta<Pick<VerificationStatus, "checked" | "missingFiles" | "damagedThumbnails" | "startedAt">>("verification_checkpoint");
      this.status.verification = {
        ...this.status.verification,
        ...checkpoint,
        state: "interrupted",
        total: this.db.countImageItems(),
        error: null,
      };
    }
    const reconciliation = this.parseMeta<ReconciliationStatus>("reconciliation_result");
    if (reconciliation) this.status.reconciliation = reconciliation;
  }

  private parseMeta<T>(key: string): T | null {
    const value = this.db.getMeta(key);
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }

  private isDiskFullError(error: unknown): boolean {
    return Boolean(error && typeof error === "object" && Reflect.get(error, "code") === "ENOSPC");
  }

  private handleDiskFullError(context: string): never {
    this.logger.error(`磁盘空间不足：${context}`);
    this.setStatus("error", "磁盘空间不足，索引暂停");
    throw new Error("磁盘空间不足");
  }

  private setStatus(phase: IndexStatus["phase"], message: string): void {
    this.status.phase = phase;
    this.status.message = message;
  }

  private async discoverLibrary(): Promise<{ path: string; source: LibraryPathSource } | null> {
    if (this.profiles) return this.profiles.resolveActivePath(this.apiUrl);
    if (this.configuredPath && existsSync(this.configuredPath)) return { path: resolve(this.configuredPath), source: "env-seed" };
    return null;
  }

  private async loadFolders(): Promise<void> {
    if (!this.libraryPath) return;
    const metadata = await this.readJson<LibraryMetadata>(join(this.libraryPath, "metadata.json"));
    if (!metadata || !Array.isArray(metadata.folders)) return;
    const version = this.folderStructureVersion(metadata.folders);
    if (this.db.getMeta("library_structure_version") === version) return;
    await this.writer.replaceFolders(metadata.folders);
    await this.writer.setMeta("library_structure_version", version);
    await this.writer.setMeta("folder_scope_state", "stale");
  }

  private folderStructureVersion(folders: NonNullable<LibraryMetadata["folders"]>): string {
    const hash = createHash("sha1");
    const walk = (nodes: NonNullable<LibraryMetadata["folders"]>, parentId: string): void => {
      for (const folder of nodes) {
        hash.update(`${folder.id}\0${parentId}\0${folder.name}\0${folder.coverId ?? ""}\n`);
        if (Array.isArray(folder.children)) walk(folder.children, folder.id);
      }
    };
    walk(folders, "");
    return hash.digest("hex");
  }

  private async readMtimeIndex(): Promise<MtimeIndex | null> {
    if (!this.libraryPath) return null;
    const path = join(this.libraryPath, "mtime.json");
    const after = Number(this.db.getMeta("mtime_marker") ?? 0);
    return readMtimeIndex(path, after);
  }

  private async initialImport(expected: number): Promise<void> {
    const importStartMarker = this.maxMtime(await this.readMtimeIndex());
    await this.writer.setMeta("index_state", "building");
    await this.writer.setMeta("expected_count", String(expected));
    const existingIds = this.db.getItemIds();
    this.status.indexed = existingIds.size;
    let apiItemCount = 0;
    const activeCount = this.db.countItems();
    const appearsComplete = expected > 0 && (
      activeCount === expected ||
      (expected >= 10_000 && Math.abs(activeCount - expected) <= expected * 0.002)
    );
    if (appearsComplete) {
      apiItemCount = expected;
    } else if (this.status.source.apiAccelerationActive && expected > 0 && expected <= 350_000) {
      try {
        this.setStatus("api-import", "正在从 Eagle 快速导入元数据");
        // 分页导入，避免一次性加载大量数据到内存
        const PAGE_SIZE = 10_000;
        let totalImported = 0;
        for (let pageOffset = 0; pageOffset < expected; pageOffset += PAGE_SIZE) {
          const limit = Math.min(PAGE_SIZE, expected - pageOffset);
          const response = await fetch(
            `${this.apiUrl}/api/item/list?limit=${limit}&offset=${pageOffset}`,
            { signal: AbortSignal.timeout(60_000) },
          );
          if (!response.ok) {
            this.logger.warn({ status: response.status, offset: pageOffset }, "Eagle API page fetch failed");
            break;
          }

          const body: unknown = await response.json();
          const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
          if (!Array.isArray(data) || data.length === 0) break;

          const items = data.filter(isEagleItem);
          const missing = items.filter((item) => !existingIds.has(item.id));

          for (let batchOffset = 0; batchOffset < missing.length; batchOffset += 1_000) {
            const batch = missing.slice(batchOffset, batchOffset + 1_000);
            try {
              await this.writer.upsertItems(batch, false, false);
            } catch (error) {
              if (this.isDiskFullError(error)) this.handleDiskFullError("批量导入");
              throw error;
            }
            for (const item of batch) existingIds.add(item.id);
          }

          totalImported += items.length;
          this.status.indexed = existingIds.size;
          this.updateOperation(existingIds.size, expected);

          if (existingIds.size % 2_000 < 1_000) {
            const progress = Math.round((existingIds.size / expected) * 100);
            await this.writer.setMeta("indexed_count", String(existingIds.size));
            await this.writer.setMeta("index_operation", `首次导入：${progress}% (${existingIds.size}/${expected})`);

            this.logger.info({
              indexed: existingIds.size,
              total: expected,
              progress: `${progress}%`,
            }, "首次导入进度");
          }

          // 提前退出：当返回的数量少于请求数量时，说明已到达末尾
          if (data.length < limit) break;
        }
        apiItemCount = totalImported;
      } catch (error) {
        this.logger.warn({ err: error }, "Bulk Eagle API import unavailable, using filesystem scan");
      }
    }

    if (expected === 0 || apiItemCount < expected) {
      await this.scanFilesystem(existingIds, false, false);
    }
    this.setStatus("scanning", "正在一次性构建搜索索引");
    await this.writer.rebuildSearchIndex();
    await this.writer.setMeta("mtime_marker", String(importStartMarker));
    const latestMtime = await this.readMtimeIndex();
    await this.writer.setMeta("expected_count", String(latestMtime?.all ?? this.db.countItems()));
    await this.writer.setMeta("indexed_count", String(this.db.countItems()));
    await this.writer.setMeta("index_state", "complete");
    await this.incrementalSync(latestMtime);
  }

  private async reconcileMissingDirectories(): Promise<void> {
    if (!this.libraryPath || this.db.getMeta("directory_reconciliation") === "1") return;
    this.setStatus("scanning", "正在清理已从 Eagle 移除的旧记录");
    const activeIds = this.db.getActiveItemIds();
    const directory = await opendir(join(this.libraryPath, "images"));
    for await (const entry of directory) {
      if (entry.isDirectory() && entry.name.endsWith(".info")) activeIds.delete(entry.name.slice(0, -5));
    }
    const missing = [...activeIds];
    for (let offset = 0; offset < missing.length; offset += 1_000) {
      await this.writer.markDeletedMany(missing.slice(offset, offset + 1_000));
    }
    await this.writer.setMeta("directory_reconciliation", "1");
    if (missing.length > 0) this.logger.info({ removed: missing.length }, "Removed stale Eagle items with missing directories");
  }

  private async scanFilesystem(existingIds = new Set<string>(), updateSearch = true, updateFolderScope = true): Promise<void> {
    if (!this.libraryPath) return;
    this.setStatus("scanning", "正在扫描素材文件，已入库内容可立即浏览");
    const imagesDir = join(this.libraryPath, "images");
    const directory = await opendir(imagesDir);
    let batch: EagleItem[] = [];
    let processed = 0;
    let lastCountRefresh = 0;
    let reads: Array<Promise<EagleItem | null>> = [];

    const flushWrites = async (): Promise<void> => {
      if (batch.length === 0) return;
      const current = batch;
      batch = [];
      try {
        await this.writer.upsertItems(current, updateSearch, updateFolderScope);
      } catch (error) {
        if (this.isDiskFullError(error)) this.handleDiskFullError("文件系统扫描");
        throw error;
      }
      for (const item of current) existingIds.add(item.id);
      if (processed - lastCountRefresh >= 2_000) {
        this.status.indexed = this.db.countItems();
        this.updateOperation(this.status.indexed, this.status.expected || this.status.indexed);
        lastCountRefresh = processed;
      }
    };

    const flushReads = async (): Promise<void> => {
      if (reads.length === 0) return;
      const results = await Promise.all(reads);
      reads = [];
      for (const item of results) {
        if (item && isEagleItem(item)) batch.push(item);
        processed += 1;
      }
      if (batch.length >= 500) await flushWrites();
    };

    for await (const entry of directory) {
      if (!entry.isDirectory() || !entry.name.endsWith(".info")) continue;
      const id = entry.name.slice(0, -5);
      if (existingIds.has(id)) {
        processed += 1;
        continue;
      }
      reads.push(this.readJson<EagleItem>(join(imagesDir, entry.name, "metadata.json")));
      if (reads.length >= PerformanceConfig.indexer.scanReadConcurrency) await flushReads();
    }
    await flushReads();
    await flushWrites();
  }

  private async incrementalSync(mtime: MtimeIndex | null): Promise<void> {
    if (!mtime || !this.libraryPath) return;
    const previousMarker = Number(this.db.getMeta("mtime_marker") ?? 0);
    const entries = mtime.entries.filter(([, value]) => value > previousMarker);
    if (entries.length > 0) {
      this.setStatus("scanning", `正在同步 ${entries.length} 项变更`);
      if (this.status.operation === "idle") this.beginOperation("sync", `正在同步 ${entries.length} 项变更`, entries.length);
      else this.status.total = Math.max(this.status.total, entries.length);
    }
    const reportsIncrementalProgress = this.status.operation === "sync" || this.status.operation === "folder-sync";

    let batch: EagleItem[] = [];
    let processed = 0;
    const root = this.libraryPath;
    for (let offset = 0; offset < entries.length; offset += 16) {
      const results = await Promise.all(entries.slice(offset, offset + 16).map(async ([id]) => ({
        id, result: await readStableJson<EagleItem>(join(root, "images", `${id}.info`, "metadata.json")),
      })));
      for (const { id, result } of results) {
        if (result.state === "ok" && isEagleItem(result.value)) {
          batch.push(result.value);
          this.missingItemReads.delete(id);
        } else if (result.state === "missing") {
          if (this.missingItemReads.has(id)) {
            await this.writer.markDeleted(id);
            this.missingItemReads.delete(id);
          } else {
            this.missingItemReads.add(id);
          }
        }
        if (batch.length >= 500) {
          try {
            await this.writer.upsertItems(batch);
          } catch (error) {
            if (this.isDiskFullError(error)) this.handleDiskFullError("增量同步");
            throw error;
          }
          batch = [];
        }
        processed += 1;
        if (reportsIncrementalProgress && processed % 250 === 0) this.updateOperation(processed, entries.length);
      }
    }
    if (batch.length > 0) {
      try {
        await this.writer.upsertItems(batch);
      } catch (error) {
        if (this.isDiskFullError(error)) this.handleDiskFullError("增量同步");
        throw error;
      }
    }
    if (reportsIncrementalProgress && entries.length > 0) this.updateOperation(entries.length, entries.length);
    await this.writer.setMeta("mtime_marker", String(this.maxMtime(mtime)));
    await this.writer.setMeta("expected_count", String(mtime.all));

    const indexed = this.db.countItems();
    if (mtime.all > 0 && Math.abs(indexed - mtime.all) > Math.max(50, mtime.all * 0.002)) {
      const signature = `${indexed}:${mtime.all}`;
      const previousSignature = this.db.getMeta("index_count_warning_signature");
      const previousAt = Number(this.db.getMeta("index_count_warning_at") ?? 0);
      if (signature !== previousSignature || Date.now() - previousAt >= 6 * 60 * 60_000) {
        this.logger.info({ indexed, expected: mtime.all }, "Index count differs from Eagle; background reconciliation will verify the difference");
        await this.writer.setMeta("index_count_warning_signature", signature);
        await this.writer.setMeta("index_count_warning_at", String(Date.now()));
      }
    } else {
      await this.writer.deleteMeta("index_count_warning_signature");
      await this.writer.deleteMeta("index_count_warning_at");
    }
  }

  private maxMtime(mtime: MtimeIndex | null): number {
    return mtime?.maximum || Date.now();
  }

  private async readJson<T>(path: string): Promise<T | null> {
    const result = await readStableJson<T>(path);
    return result.state === "ok" ? result.value : null;
  }
}
