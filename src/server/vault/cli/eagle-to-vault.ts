import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { cpus } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { loadSharp } from "../../lib/lazy-sharp.js";
import { classifyMediaType, normalizeSourceDomain } from "../../media-types.js";
import type { PreparedBatchAsset } from "../internal/object-store.js";
import { createVaultDirectory, VaultApplicationService } from "../vault-application-service.js";

export type MigrationPhase =
  | "scanning"
  | "folders"
  | "migrating"
  | "optimizing"
  | "auditing"
  | "completed"
  | "cancelled"
  | "failed";

export type MigrationTransferMode = "copy" | "hardlink";

export interface MigrationProgress {
  phase: MigrationPhase;
  transferMode: MigrationTransferMode;
  usedIndexFastPath: boolean;
  discoveredFolders: number;
  discoveredTagGroups: number;
  discoveredItems: number;
  processedItems: number;
  importedItems: number;
  skippedAlreadyMigrated: number;
  deduplicatedItems: number;
  failedCount: number;
  bytesCopied: number;
  bytesDeduplicated: number;
  elapsedMs: number;
  itemsPerSecond: number;
  bytesPerSecond: number;
  etaSeconds: number | null;
  currentItemName: string;
}

export interface MigrationOptions {
  sourceEagleDir: string;
  destVaultDir: string;
  backupsParentDir: string;
  /** Optional path to existing Raven SQLite index (e.g. data/raven.sqlite on SSD) to eliminate 1M+ HDD metadata.json/readdir seeks */
  sourceIndexDbPath?: string | null;
  /** "copy" (default isolated copy) or "hardlink" (same-volume zero-copy NTFS/POSIX hardlink, auto-falls back to copy on EXDEV) */
  transferMode?: MigrationTransferMode;
  dryRun?: boolean;
  bypassFreeSpaceCheck?: boolean;
  /** Parallel Stage-1 I/O + SHA-256 worker count (default: 4 for HDD-friendly balance, clamped 1..32) */
  concurrency?: number;
  /** Number of assets committed per single SQLite transaction (default: 400) */
  batchSize?: number;
  /** Re-read & re-hash 100% of objects during final audit (default: false; Stage-1 already SHA-256 hashes on write) */
  deepVerifyHashes?: boolean;
  /** Force fsync() on every single CAS object file instead of relying on atomic rename + WAL synchronous=FULL + final Safe Eject */
  strictPerFileFsync?: boolean;
  /** Cooperative cancellation signal; flushes current batch & safe-ejects cleanly for 100% resumability */
  signal?: AbortSignal;
  /** Throttled live telemetry callback */
  onProgress?: (progress: MigrationProgress) => void;
}

export interface MigrationReport {
  dryRun: boolean;
  cancelled: boolean;
  transferMode: MigrationTransferMode;
  usedIndexFastPath: boolean;
  discoveredFolders: number;
  discoveredTagGroups: number;
  discoveredItems: number;
  importedItems: number;
  skippedAlreadyMigrated: number;
  deduplicatedItems: number;
  bytesCopied: number;
  bytesDeduplicated: number;
  elapsedMs: number;
  itemsPerSecond: number;
  bytesPerSecond: number;
  failedItems: Array<{ id: string; error: string }>;
  auditOk: boolean;
}

interface EagleMetaFolder {
  id: string;
  name: string;
  children?: EagleMetaFolder[];
}

interface EagleMetaTagGroup {
  id?: string;
  name?: string;
  tags?: string[];
  color?: string;
}

interface EagleItemMeta {
  id?: string;
  name?: string;
  ext?: string;
  width?: number;
  height?: number;
  duration?: number;
  annotation?: string;
  url?: string;
  provenance?: import("../../source-provenance.js").SourceProvenance;
  btime?: number;
  mtime?: number;
  modificationTime?: number;
  lastModified?: number;
  star?: number;
  tags?: string[];
  folders?: string[];
  palettes?: unknown;
  isDeleted?: boolean;
  deletedTime?: number;
}

interface IndexedEagleRow {
  id: string;
  name: string;
  ext: string;
  width: number;
  height: number;
  duration: number | null;
  annotation: string;
  source_url: string;
  btime: number;
  mtime: number;
  modification_time: number;
  star: number;
  tags_json: string;
  folders_json: string;
  palettes_json: string;
  is_deleted: number;
  original_path: string | null;
}

const THUMBNAIL_SUFFIX_RE = /_thumbnail\.(png|jpe?g|webp|gif|bmp)$/i;

function pickEaglePayloadFile(files: string[], meta: EagleItemMeta): string | null {
  const candidates = files.filter(
    (f) => f !== "metadata.json" && !THUMBNAIL_SUFFIX_RE.test(f) && !f.toLowerCase().endsWith(".json"),
  );
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const expectedExt = (meta.ext ?? "").replace(/^\./, "").toLowerCase();
  if (meta.name && expectedExt) {
    const exact = `${meta.name}.${expectedExt}`.toLowerCase();
    const matched = candidates.find((f) => f.toLowerCase() === exact);
    if (matched) return matched;
  }
  if (expectedExt) {
    const byExt = candidates.find((f) => extname(f).replace(/^\./, "").toLowerCase() === expectedExt);
    if (byExt) return byExt;
  }
  return candidates[0];
}

function safeJsonArray<T = string>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * High-Performance Pipelined Eagle-to-Vault Lossless Migration Engine:
 * - Zero bypassed SQL: routes all metadata writes through VaultApplicationService -> VaultWriterGateway.
 * - Optional NVMe SQLite Metadata Fast-Path (`sourceIndexDbPath`): reads 99.9%+ of Eagle metadata & `original_path`
 *   from existing viewer SQLite index in ~0.01ms, eliminating >1,000,000 random HDD `metadata.json` + `readdir` seeks!
 * - Optional Same-Volume Zero-Copy Hardlink Mode (`transferMode: "hardlink"`): hashes once & hardlinks into CAS
 *   with zero bytes written and zero extra disk space (automatically falls back to copy across volumes).
 * - O(1) RAM Resume & Dedup Caches (`existingUids`, `knownHashes`, `folderIdByUid`) + `bulkIngestMode` (skips ReadPool/ColorWorker).
 * - Sliced Batch Commits (<= 400 items/tx) + periodic WAL checkpointing + cooperative AbortSignal cancellation.
 */
export async function migrateEagleToVault(opts: MigrationOptions): Promise<MigrationReport> {
  const startedAt = Date.now();
  const srcRoot = resolve(opts.sourceEagleDir);
  const dstRoot = resolve(opts.destVaultDir);
  const metadataPath = join(srcRoot, "metadata.json");
  const imagesDir = join(srcRoot, "images");

  if (!existsSync(metadataPath) || !existsSync(imagesDir)) {
    throw new Error(`无效的 Eagle 素材库目录（缺少 metadata.json 或 images/）：${srcRoot}`);
  }

  const transferMode: MigrationTransferMode = opts.transferMode === "hardlink" ? "hardlink" : "copy";
  const defaultConcurrency = Math.min(8, Math.max(4, Math.floor(cpus().length / 2) || 4));
  const concurrency = Math.max(1, Math.min(32, Math.trunc(opts.concurrency ?? defaultConcurrency)));
  const batchSize = Math.max(1, Math.min(1000, Math.trunc(opts.batchSize ?? 400)));

  let phase: MigrationPhase = "scanning";
  let usedIndexFastPath = false;
  let discoveredFolders = 0;
  let discoveredTagGroups = 0;
  let discoveredItems = 0;
  let processedItems = 0;
  let importedItems = 0;
  let skippedAlreadyMigrated = 0;
  let deduplicatedItems = 0;
  let bytesCopied = 0;
  let bytesDeduplicated = 0;
  let currentItemName = "";
  const failedItems: Array<{ id: string; error: string }> = [];
  let lastProgressEmitAt = 0;
  let migratingStartedAt = 0;
  const speedWindow: Array<{ at: number; items: number; bytes: number }> = [];

  const buildProgress = (): MigrationProgress => {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - startedAt);
    const activeWorkDone = importedItems + failedItems.length;
    const totalRemaining = Math.max(0, discoveredItems - processedItems);
    const newlyProcessed = Math.max(0, processedItems - skippedAlreadyMigrated);
    const totalBytesMoved = bytesCopied + bytesDeduplicated;

    let itemsPerSecond = 0;
    let bytesPerSecond = 0;
    if (migratingStartedAt > 0 && newlyProcessed > 0) {
      speedWindow.push({ at: now, items: newlyProcessed, bytes: totalBytesMoved });
      const cutoff = now - 15_000;
      while (speedWindow.length > 2 && speedWindow[0].at < cutoff) {
        speedWindow.shift();
      }
      const oldest = speedWindow[0];
      const windowMs = now - oldest.at;
      if (windowMs >= 1000 && newlyProcessed > oldest.items) {
        itemsPerSecond = Math.round(((newlyProcessed - oldest.items) / windowMs) * 1000);
        bytesPerSecond = Math.round(((totalBytesMoved - oldest.bytes) / windowMs) * 1000);
      } else {
        const migMs = Math.max(1, now - migratingStartedAt);
        itemsPerSecond = Math.round((newlyProcessed / migMs) * 1000);
        bytesPerSecond = Math.round((totalBytesMoved / migMs) * 1000);
      }
    }
    const etaSeconds =
      itemsPerSecond > 0 && totalRemaining > 0 && activeWorkDone > 0
        ? Math.max(1, Math.ceil(totalRemaining / itemsPerSecond))
        : null;
    return {
      phase,
      transferMode,
      usedIndexFastPath,
      discoveredFolders,
      discoveredTagGroups,
      discoveredItems,
      processedItems,
      importedItems,
      skippedAlreadyMigrated,
      deduplicatedItems,
      failedCount: failedItems.length,
      bytesCopied,
      bytesDeduplicated,
      elapsedMs,
      itemsPerSecond,
      bytesPerSecond,
      etaSeconds,
      currentItemName,
    };
  };

  const emitProgress = (force = false): void => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 250) return;
    lastProgressEmitAt = now;
    opts.onProgress(buildProgress());
  };

  emitProgress(true);

  const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as {
    folders?: EagleMetaFolder[];
    tagsGroups?: EagleMetaTagGroup[];
  };

  const flatFolders: Array<{ uid: string; name: string; parentUid: string | null; orderIndex: number }> = [];
  const walkFolders = (nodes: EagleMetaFolder[], parentUid: string | null) => {
    nodes.forEach((node, idx) => {
      if (!node || typeof node.id !== "string") return;
      flatFolders.push({ uid: node.id, name: node.name || "Untitled", parentUid, orderIndex: idx });
      if (Array.isArray(node.children)) walkFolders(node.children, node.id);
    });
  };
  walkFolders(Array.isArray(metadata.folders) ? metadata.folders : [], null);
  discoveredFolders = flatFolders.length;

  const rawTagGroups = Array.isArray(metadata.tagsGroups) ? metadata.tagsGroups : [];
  const tagGroups = rawTagGroups
    .filter((g) => g && typeof g.name === "string" && g.name.trim().length > 0)
    .map((g, idx) => ({
      id: typeof g.id === "string" && g.id.trim() ? g.id.trim() : `eagle-tg-${idx}`,
      name: g.name!.trim(),
      color: typeof g.color === "string" ? g.color : null,
      orderIndex: idx,
      tags: Array.isArray(g.tags) ? g.tags.filter((t): t is string => typeof t === "string") : [],
    }));
  discoveredTagGroups = tagGroups.length;

  const imageEntries = await readdir(imagesDir, { withFileTypes: true });
  const infoDirs = imageEntries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".info"))
    .map((entry) => entry.name);
  discoveredItems = infoDirs.length;

  if (opts.dryRun) {
    phase = "completed";
    emitProgress(true);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    return {
      dryRun: true,
      cancelled: false,
      transferMode,
      usedIndexFastPath: Boolean(opts.sourceIndexDbPath && existsSync(opts.sourceIndexDbPath)),
      discoveredFolders,
      discoveredTagGroups,
      discoveredItems,
      importedItems: 0,
      skippedAlreadyMigrated: 0,
      deduplicatedItems: 0,
      bytesCopied: 0,
      bytesDeduplicated: 0,
      elapsedMs,
      itemsPerSecond: 0,
      bytesPerSecond: 0,
      failedItems: [],
      auditOk: true,
    };
  }

  // Open optional Raven SQLite index on SSD (read-only) to skip 1M+ HDD metadata.json/readdir seeks!
  let sourceIndexDb: Database.Database | null = null;
  let lookupIndexedItem: Database.Statement | null = null;
  if (opts.sourceIndexDbPath && existsSync(opts.sourceIndexDbPath)) {
    try {
      sourceIndexDb = new Database(opts.sourceIndexDbPath, { readonly: true });
      sourceIndexDb.pragma("busy_timeout = 3000");
      sourceIndexDb.pragma("cache_size = -64000");
      sourceIndexDb.pragma("mmap_size = 268435456");
      lookupIndexedItem = sourceIndexDb.prepare(
        `SELECT id, name, ext, width, height, duration, annotation, source_url,
                btime, mtime, modification_time, star, tags_json, folders_json,
                palettes_json, is_deleted, original_path
         FROM items
         WHERE id = ?`,
      );
      usedIndexFastPath = true;
    } catch {
      sourceIndexDb?.close();
      sourceIndexDb = null;
      lookupIndexedItem = null;
    }
  }

  await createVaultDirectory(dstRoot, { allowExistingIfUnmounted: true });
  const service = new VaultApplicationService({
    backupsParentDir: opts.backupsParentDir,
    readPoolSize: 1,
    bypassFreeSpaceCheck: opts.bypassFreeSpaceCheck,
    bulkIngestMode: true,
  });

  await service.mount(dstRoot);

  let auditOk = false;
  let cancelled = false;

  try {
    // 1. Sliced folder tree & tag groups import + O(1) RAM caches (existingUids + knownHashes + folderMap)
    phase = "folders";
    emitProgress(true);
    await service.importFoldersBatch(flatFolders);
    if (tagGroups.length > 0) {
      await service.importTagGroupsBatch(tagGroups);
    }
    const { existingUids } = await service.prepareBulkMigrationCaches();

    // 2. Order unmigrated items by chronological creation time (btime ASC) when SSD index is available:
    //    files added to Eagle together sit physically adjacent on the HDD platter -> far less head travel!
    let orderedInfoDirs = infoDirs;
    if (sourceIndexDb) {
      try {
        const presentSet = new Set(infoDirs);
        const chronoDirs: string[] = [];
        const stmtOrder = sourceIndexDb.prepare("SELECT id FROM items ORDER BY btime ASC");
        for (const row of stmtOrder.iterate() as IterableIterator<{ id: string }>) {
          const dirName = `${row.id}.info`;
          if (presentSet.delete(dirName)) {
            chronoDirs.push(dirName);
          }
        }
        // Append any unindexed .info dirs at the end
        for (const leftover of presentSet) {
          chronoDirs.push(leftover);
        }
        orderedInfoDirs = chronoDirs;
      } catch {
        orderedInfoDirs = infoDirs;
      }
    }

    // 3. Bounded parallel Stage-1 I/O workers + overlapped Stage-2 micro-batch SQLite commits
    phase = "migrating";
    migratingStartedAt = Date.now();
    emitProgress(true);

    let pendingBatch: PreparedBatchAsset[] = [];
    let flushChain: Promise<void> = Promise.resolve();
    let inFlightFlushes = 0;
    let flushedBatchCount = 0;

    const scheduleFlush = (force = false): Promise<void> => {
      if (pendingBatch.length === 0) return flushChain;
      if (!force && pendingBatch.length < batchSize) return flushChain;

      const chunk = pendingBatch;
      pendingBatch = [];
      inFlightFlushes += 1;

      flushChain = flushChain.then(async () => {
        try {
          let res;
          try {
            res = await service.commitAssetsBatch(chunk);
          } catch (err) {
            if (err && typeof err === "object" && Number((err as { statusCode?: number }).statusCode) === 503) {
              await service.checkpointWalForBulk();
              res = await service.commitAssetsBatch(chunk);
            } else {
              throw err;
            }
          }
          importedItems += res.imported;
          skippedAlreadyMigrated += res.replayed;
          flushedBatchCount += 1;
          if (flushedBatchCount % 100 === 0) {
            await service.checkpointWalForBulk();
          }
          emitProgress(flushedBatchCount === 1);
        } catch (batchErr) {
          for (const single of chunk) {
            try {
              const r = await service.commitAssetsBatch([single]);
              importedItems += r.imported;
              skippedAlreadyMigrated += r.replayed;
            } catch (itemErr) {
              failedItems.push({
                id: single.input.uid ?? single.input.name,
                error: itemErr instanceof Error ? itemErr.message : String(itemErr),
              });
            }
          }
          if (batchErr && failedItems.length === 0) {
            failedItems.push({
              id: "batch",
              error: batchErr instanceof Error ? batchErr.message : String(batchErr),
            });
          }
          emitProgress(true);
        } finally {
          inFlightFlushes -= 1;
        }
      });

      return flushChain;
    };

    const pubOpts = {
      skipPerFileFsync: opts.strictPerFileFsync !== true,
      transferMode,
    };

    let nextIndex = 0;
    const workerCount = Math.min(concurrency, Math.max(1, orderedInfoDirs.length));

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (opts.signal?.aborted) {
          cancelled = true;
          return;
        }
        const idx = nextIndex++;
        if (idx >= orderedInfoDirs.length) return;

        const dirName = orderedInfoDirs[idx];
        const eagleId = dirName.slice(0, -5);

        // O(1) authoritative resume skip against target library.db UID set
        if (existingUids.has(eagleId)) {
          skippedAlreadyMigrated += 1;
          processedItems += 1;
          emitProgress();
          continue;
        }

        const itemDir = join(imagesDir, dirName);
        try {
          let itemMeta: EagleItemMeta | null = null;
          let candidateSourcePath: string | null = null;

          // Fast path: read metadata & path from SSD SQLite index (0 HDD seeks for metadata.json / readdir!)
          if (lookupIndexedItem) {
            const row = lookupIndexedItem.get(eagleId) as IndexedEagleRow | undefined;
            if (row) {
              itemMeta = {
                id: row.id,
                name: row.name,
                ext: row.ext,
                width: row.width,
                height: row.height,
                duration: row.duration ?? 0,
                annotation: row.annotation,
                url: row.source_url,
                btime: row.btime,
                mtime: row.mtime,
                modificationTime: row.modification_time,
                star: row.star,
                tags: safeJsonArray<string>(row.tags_json),
                folders: safeJsonArray<string>(row.folders_json),
                palettes: safeJsonArray<unknown>(row.palettes_json),
                isDeleted: row.is_deleted === 1,
              };
              if (row.original_path) {
                candidateSourcePath = join(srcRoot, row.original_path);
              } else if (row.name && row.ext) {
                candidateSourcePath = join(itemDir, `${row.name}.${row.ext}`);
              }
            }
          }

          let sourcePath: string;
          let prepared;

          if (itemMeta && candidateSourcePath) {
            try {
              sourcePath = candidateSourcePath;
              prepared = await service.prepareObjectForBatch(sourcePath, pubOpts);
            } catch (fastErr) {
              const code = (fastErr as NodeJS.ErrnoException)?.code;
              if (code !== "ENOENT") throw fastErr;
              // Fallback only when exact predicted filename didn't match (e.g. sanitized filename chars)
              const files = await readdir(itemDir);
              const mediaFile = pickEaglePayloadFile(files, itemMeta);
              if (!mediaFile) throw new Error(`目录中未找到媒体原文件：${dirName}`);
              sourcePath = join(itemDir, mediaFile);
              prepared = await service.prepareObjectForBatch(sourcePath, pubOpts);
            }
          } else {
            if (!itemMeta) {
              const files = await readdir(itemDir);
              try {
                const metaRaw = await readFile(join(itemDir, "metadata.json"), "utf8");
                itemMeta = JSON.parse(metaRaw) as EagleItemMeta;
              } catch {
                // Eagle sometimes crashes before flushing metadata.json while leaving an intact media file.
                // Rescue the payload instead of silently dropping a real image!
                const fallbackFile = pickEaglePayloadFile(files, { id: eagleId });
                if (!fallbackFile) {
                  throw new Error(`目录中缺少 metadata.json 且无可用媒体原文件：${dirName}`);
                }
                const fallbackPath = join(itemDir, fallbackFile);
                const st = await stat(fallbackPath);
                if (st.size <= 0) {
                  throw new Error(`目录中缺少 metadata.json 且媒体文件为空：${dirName}`);
                }
                const fallbackExt = extname(fallbackFile).replace(/^\./, "").toLowerCase();
                let width = 0;
                let height = 0;
                try {
                  const sharp = await loadSharp();
                  const dim = await sharp(fallbackPath).metadata();
                  width = dim.width ?? 0;
                  height = dim.height ?? 0;
                } catch {
                  // non-image or unreadable dimensions -> keep 0x0
                }
                const ts = Math.trunc(st.birthtimeMs || st.mtimeMs || Date.now());
                itemMeta = {
                  id: eagleId,
                  name: basename(fallbackFile, extname(fallbackFile)) || eagleId,
                  ext: fallbackExt,
                  width,
                  height,
                  btime: ts,
                  mtime: Math.trunc(st.mtimeMs || ts),
                  modificationTime: Math.trunc(st.mtimeMs || ts),
                  tags: ["eagle-recovered"],
                };
              }
              const mediaFile = pickEaglePayloadFile(files, itemMeta);
              if (!mediaFile) throw new Error(`目录中未找到媒体原文件：${dirName}`);
              sourcePath = join(itemDir, mediaFile);
            } else {
              const files = await readdir(itemDir);
              const mediaFile = pickEaglePayloadFile(files, itemMeta);
              if (!mediaFile) throw new Error(`目录中未找到媒体原文件：${dirName}`);
              sourcePath = join(itemDir, mediaFile);
            }
            prepared = await service.prepareObjectForBatch(sourcePath, pubOpts);
          }

          if (prepared.deduplicated) {
            deduplicatedItems += 1;
            bytesDeduplicated += prepared.size;
          } else {
            bytesCopied += prepared.size;
          }

          const ext = (itemMeta.ext || extname(sourcePath).replace(/^\./, "")).toLowerCase();
          const modTime = itemMeta.modificationTime ?? itemMeta.lastModified ?? itemMeta.mtime;
          const sourceUrl = typeof itemMeta.url === "string" ? itemMeta.url : "";
          currentItemName = itemMeta.name || eagleId;

          pendingBatch.push({
            input: {
              uid: eagleId,
              requestKey: `eagle-migrate:${eagleId}`,
              sourcePath,
              name: itemMeta.name || eagleId,
              ext,
              mediaType: classifyMediaType(ext),
              width: itemMeta.width,
              height: itemMeta.height,
              durationMs: itemMeta.duration ? Math.round(itemMeta.duration * 1000) : 0,
              annotation: itemMeta.annotation,
              sourceUrl,
              provenance: itemMeta.provenance,
              sourceDomain: normalizeSourceDomain(sourceUrl),
              btime: itemMeta.btime,
              mtime: itemMeta.mtime,
              modificationTime: modTime,
              star: itemMeta.star,
              folderUids: Array.isArray(itemMeta.folders) ? itemMeta.folders : [],
              tags: Array.isArray(itemMeta.tags) ? itemMeta.tags : [],
              palettes: itemMeta.palettes,
              isDeleted: itemMeta.isDeleted === true,
              deletedAt: itemMeta.isDeleted ? (itemMeta.deletedTime ?? Date.now()) : null,
            },
            prepared,
          });

          processedItems += 1;

          if (pendingBatch.length >= batchSize) {
            const pendingFlush = scheduleFlush(false);
            if (inFlightFlushes >= 2) {
              await pendingFlush;
            }
          } else {
            emitProgress();
          }
        } catch (err) {
          failedItems.push({
            id: eagleId,
            error: err instanceof Error ? err.message : String(err),
          });
          processedItems += 1;
          emitProgress();
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    await scheduleFlush(true);
    await flushChain;

    if (opts.signal?.aborted) {
      cancelled = true;
    }

    if (!cancelled) {
      phase = "optimizing";
      emitProgress(true);
      await service.optimizeAfterBulkImport();

      phase = "auditing";
      emitProgress(true);
      const audit = await service.runAudit({
        verifyObjectHashes: opts.deepVerifyHashes === true,
        verifySizes: opts.deepVerifyHashes === true,
      });
      auditOk = audit.ok && failedItems.length === 0;
      phase = "completed";
      emitProgress(true);
    } else {
      phase = "cancelled";
      emitProgress(true);
    }
  } catch (err) {
    phase = "failed";
    emitProgress(true);
    throw err;
  } finally {
    if (sourceIndexDb) {
      try {
        sourceIndexDb.close();
      } catch {
        // ignore
      }
    }
    await service.safeEject();
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const newlyProcessed = Math.max(0, processedItems - skippedAlreadyMigrated);
  const itemsPerSecond = Math.round((newlyProcessed / elapsedMs) * 1000);
  const bytesPerSecond = Math.round(((bytesCopied + bytesDeduplicated) / elapsedMs) * 1000);

  return {
    dryRun: false,
    cancelled,
    transferMode,
    usedIndexFastPath,
    discoveredFolders,
    discoveredTagGroups,
    discoveredItems,
    importedItems,
    skippedAlreadyMigrated,
    deduplicatedItems,
    bytesCopied,
    bytesDeduplicated,
    elapsedMs,
    itemsPerSecond,
    bytesPerSecond,
    failedItems,
    auditOk,
  };
}
