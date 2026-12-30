import { readCreatorAvatarBlobFromDb as readCreatorAvatarBlob, resolveCreatorAvatarFromDb as resolveCreatorAvatar } from "./internal/creators.js";
import { appendScan, appendScanBatch, readScan, type ScanState } from "./internal/creator-scan.js";
import { resolveMediaAccess } from "./internal/media-access.js";
import {
  creatorAvatarTarget,
  creatorIdsForAvatarBackfill,
  saveCreatorAvatarLinks,
  saveCreatorAvatarLinksBatch,
  saveCreatorAvatarResult,
  selectCreatorAvatar,
} from "./internal/creator-avatars.js";
import type { AvatarSite, CreatorAvatarRef } from "../avatar-sites.js";
import { decideReview, decideReviewBatch, reviewInbox } from "./internal/creator-review.js";
import { addHomepage, saveCreatorSync, saveSubscription, syncPolicy, syncSettings, updateSyncSettings } from "./internal/sync-settings.js";
import {
  maintenanceView,
  maintain,
  remoteTargets,
  saveFindings,
  scanFolders,
  type Probe,
  type Finding,
} from "./internal/creator-maintenance.js";
import { decideCandidate, inspectCreators, saveCandidates, type Candidate } from "./internal/creator-discovery.js";
import { changeTask, effectiveSyncProvider, enqueue, finishTask, invalidateQueuedSyncProviders, takeTask, taskList, type CreatorTask, type LiveSync } from "./internal/creator-tasks.js";
import {
  checkpointSync,
  completeZeroUpdateBatch,
  readFeedPrefetchCandidates,
  readKnownPixivArtworkIds,
  reuseSyncItem,
  planPosts,
  readSyncBinding,
  savedSync,
  type SyncPlan,
  type ZeroUpdateSyncItem,
} from "./internal/creator-sync.js";
import { findVersion, fingerprintOriginal, indexImage, verifyVersion, type ImageVersion } from "./internal/creator-images.js";
import { recordChecks, sourceDiagnostics, type SourceCheck } from "./internal/source-health.js";
import type { Post, Provider } from "../creator-keys.js";
import { CreatorInputError, listCreators as listCreatorsFromDb, listCreatorsSummary as listCreatorsSummaryFromDb, mutateCreator, type CreatorPreview, type CreatorSortStats } from "./internal/creators.js";
import { createHash, randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { existsSync, mkdirSync, readFileSync, type ReadStream } from "node:fs";
import { Readable } from "node:stream";
import { readNote } from "../notes.js";
import { mkdir, open, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { loadSharp } from "../lib/lazy-sharp.js";
import { MissingFormatTool } from "../format-tools.js";
import { readFormatMetadata } from "../format-metadata.js";
import { PreviewWorker, previewLimits } from "../design-preview.js";
import { IMAGE_EXTENSIONS, mimeForExtension, previewCapabilityFor, workerPluginFor, type PreviewRenderer } from "../media-types.js";
import type { StoredRegionAnnotation, SimilarityCachedPhash, SimilaritySourceItem } from "../types.js";

function resolveServeMime(storedMime: string, ext: string): string {
  const trimmed = storedMime.trim();
  if (trimmed && trimmed.includes("/") && trimmed !== "application/octet-stream") {
    return trimmed;
  }
  return mimeForExtension(ext);
}
import { ColorScanEngine } from "./internal/color-scan-worker.js";
import { DbConnectionRegistry } from "./internal/db-registry.js";
import { deleteFtsDocument, upsertFtsDocument } from "./internal/fts-sync.js";
import { ObjectLeaseManager, type LeaseHandle } from "./internal/lease-manager.js";
import {
  ObjectStore,
  STAGING_PUBLISH_RE,
  objectAbsolutePath,
  type BatchCommitResult,
  type CreatorSyncBatchEntry,
  type CreatorSyncBatchResult,
  type GcRunReport,
  type ImportAssetInput,
  type ImportAssetOutput,
  type PreparedBatchAsset,
  type PreparedObjectResult,
  type PreparedSyncObject,
} from "./internal/object-store.js";
export { InsufficientStorageError, MissingImportFolderError } from "./internal/object-store.js";
import { VaultOwnerLock, validateAndCanonicalizeVaultRoot } from "./internal/owner-lock.js";
import { durableWriteFile, getPlatformDurabilityCapabilities } from "./internal/portability-fs.js";
import {
  ProtectionCatalog,
  type ExternalBackupResult,
  type ProtectionHealthState,
  type SnapshotKind,
  type SnapshotRecord,
} from "./internal/protection-catalog.js";
import {
  VaultReadPool,
  type VaultAssetSummary,
  type VaultCatalogEntry,
  type VaultCatalogPageQuery,
  type VaultPage,
  type VaultSearchQuery,
} from "./internal/read-pool.js";
import {
  RecoveryCoordinator,
  reconcileRecoveryJournalOnStartup,
  runStartupStep5Cleanup,
  verifyVaultEpochMonotonicity,
  type EpochStorePort,
  type RestoreResult,
  type VaultLifecycleState,
} from "./internal/recovery-coordinator.js";
import { VaultAuditService, type AuditReport } from "./internal/audit-service.js";
import {
  bumpMetaRevision,
  initLibrarySchema,
  normalizeSearchText,
  truncateCodePoints,
  VAULT_PHASH_ALGO_VERSION,
} from "./internal/schema.js";
import { VaultWriterGateway, type WalBackpressureState, type WalThresholds } from "./internal/writer-gateway.js";
import { normalizeSourceDomain } from "../media-types.js";
import { mergeSource, type SourceEdit } from "../source-provenance.js";

export class VaultUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = "VaultUnavailableError";
  }
}

export class VaultValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "VaultValidationError";
  }
}

export interface VaultMountInfo {
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
  mountSessionId: string;
  mountGeneration: number;
  canonicalVaultRoot: string;
  durability: ReturnType<typeof getPlatformDurabilityCapabilities>;
}

export interface VaultHealthSnapshot {
  lifecycleState: VaultLifecycleState;
  walState: WalBackpressureState;
  walUncheckpointedBytes: number;
  walFileBytes: number;
  protectionState: ProtectionHealthState;
  protectionFailClosedReason: string | null;
  activeReaders: number;
  committedColorRev: number;
  colorWorkerAppliedRev: number;
  mountGeneration: number;
  vaultId: string | null;
  incarnationId: string | null;
  vaultEpoch: number;
}

export interface SafeEjectResult {
  ejected: boolean;
  canonicalVaultRoot: string;
}

export interface MediaAccessRequest {
  assetUid: string;
  kind?: "original" | "thumb" | "preview";
  role: "admin" | "guest" | "share";
  allowDeleted?: boolean;
  targetKind?: import("./internal/media-access.js").ShareTargetKind;
  rootFolderUid?: string | null;
  shareTokenHash?: string;
  allowOriginalDownload?: boolean;
  tier?: "standard" | "compact";
  thumbnailWidth?: number | null;
  range?: { start: number; end?: number };
}

export interface ImageHashHint {
  contentHash?: string;
  ext?: string;
  name?: string;
}

export interface LeasedMediaStream {
  stream: Readable;
  contentHash: string;
  size: number;
  totalSize: number;
  rangeStart?: number;
  rangeEnd?: number;
  mime: string;
  ext: string;
  name: string;
  release(): void;
}

export type FolderMutationCommand =
  | {
      op: "create";
      reuseExisting?: boolean;
      uid?: string;
      name: string;
      parentUid?: string | null;
      orderIndex?: number;
    }
  | { op: "rename"; uid: string; name: string }
  | { op: "move"; uid: string; newParentUid: string | null; orderIndex?: number }
  | { op: "delete"; uid: string; force?: boolean };

export type AssetMutationCommand =
  | {
      op: "update";
      assetUid: string;
      name?: string;
      star?: number;
      annotation?: string;
      sourceEdit?: SourceEdit;
      folderUids?: string[];
      tags?: string[];
    }
  | { op: "softDelete"; assetUids: string[]; onlyUnrated?: boolean; priority?: "P1" | "P2" }
  | { op: "restoreSoftDeleted"; assetUids: string[]; priority?: "P1" | "P2" }
  | { op: "hardDelete"; assetUids: string[]; onlyDeleted?: boolean; priority?: "P1" | "P2" };

export interface VaultEmptyTrashProgress {
  processed: number;
  total: number;
  affected: number;
  skipped: number;
}

export interface GcDrainProgress {
  gcTotal: number;
  gcProcessed: number;
  reclaimedBlobs: number;
  reclaimedBytes: number;
  gcSkippedProtected: number;
  gcSkippedBusy: number;
  abortedFailClosed: boolean;
}

export interface GcDrainReport extends GcDrainProgress {
  stopped: boolean;
}

export type TagMutationCommand = { op: "rename"; oldName: string; newName: string } | { op: "delete"; name: string };

export type WorkspaceMutationCommand =
  | {
      op: "upsertTimelineBookmark";
      id: string;
      assetUid: string;
      timeSec: number;
      frameIndex?: number | null;
      note?: string;
      color?: string;
    }
  | { op: "deleteTimelineBookmark"; id: string }
  | {
      op: "createShare";
      id: string;
      name: string;
      targetKind?: import("./internal/media-access.js").ShareTargetKind;
      rootFolderUid: string;
      tokenHash: string;
      passwordHash?: string | null;
      passwordSalt?: string | null;
      allowOriginalDownload?: boolean;
      expiresAt?: number | null;
    }
  | {
      op: "updateShare";
      id: string;
      name: string;
      rootFolderUid: string;
      expiresAt: number | null;
      allowOriginalDownload: boolean;
      passwordHash: string | null;
      passwordSalt: string | null;
      incrementSessionVersion: boolean;
    }
  | { op: "rotateShareToken"; id: string; tokenHash: string }
  | { op: "recordShareAccess"; id: string }
  | { op: "revokeShare"; id: string };

export interface VaultServiceOptions {
  queryIndexDir?: string;
  onMountStage?: (stage: string) => void;
  backupsParentDir: string;
  epochStore?: EpochStorePort;
  readPoolSize?: number;
  readTimeoutMs?: number;
  bypassFreeSpaceCheck?: boolean;
  allowTestSql?: boolean;
  inlineReads?: boolean;
  /** Skip starting ReadPool child processes & ColorScanEngine during dedicated offline bulk migration */
  bulkIngestMode?: boolean;
  walThresholds?: Partial<WalThresholds>;
}

export function enforceNode24Runtime(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 24) {
    throw new Error(`Vault-V1 requires Node.js >= 24.0.0 (detected ${process.versions.node})`);
  }
}

export interface VaultProbeMetadata {
  valid: boolean;
  canonicalPath: string | null;
  vaultId: string | null;
  vaultEpoch: number;
  error: string | null;
}

/**
 * Safely inspect an existing Vault-V1 directory (strictly read-only, zero mkdir/write side effects).
 * Validates vault.json format, rejects Eagle mixed layouts (metadata.json or images/*.info),
 * and reads vault_id + vault_epoch from library.db so maxKnownEpoch works before first mount.
 */
export async function probeVaultMetadata(vaultPath: string): Promise<VaultProbeMetadata> {
  try {
    const canonicalRoot = await validateAndCanonicalizeVaultRoot(vaultPath, { createIfMissing: false });
    if (existsSync(join(canonicalRoot, "metadata.json"))) {
      return {
        valid: false,
        canonicalPath: canonicalRoot,
        vaultId: null,
        vaultEpoch: 0,
        error: "目录同时包含 Eagle metadata.json，禁止混用挂载",
      };
    }
    const imagesDir = join(canonicalRoot, "images");
    if (existsSync(imagesDir)) {
      const entries = await readdir(imagesDir).catch(() => []);
      if (entries.some((e) => e.endsWith(".info"))) {
        return {
          valid: false,
          canonicalPath: canonicalRoot,
          vaultId: null,
          vaultEpoch: 0,
          error: "Vault 目录内发现 Eagle images/*.info 结构，禁止混用挂载",
        };
      }
    }
    const probePath = join(canonicalRoot, "vault.json");
    if (!existsSync(probePath)) {
      return {
        valid: false,
        canonicalPath: canonicalRoot,
        vaultId: null,
        vaultEpoch: 0,
        error: "目录缺少 Vault-V1 探针文件 vault.json",
      };
    }
    const probe = JSON.parse(readFileSync(probePath, "utf8")) as { format?: unknown };
    if (probe?.format !== "vault-v1") {
      return {
        valid: false,
        canonicalPath: canonicalRoot,
        vaultId: null,
        vaultEpoch: 0,
        error: "vault.json 格式版本不受支持（仅支持 vault-v1）",
      };
    }
    const dbPath = join(canonicalRoot, "library.db");
    if (!existsSync(dbPath)) {
      return {
        valid: false,
        canonicalPath: canonicalRoot,
        vaultId: null,
        vaultEpoch: 0,
        error: "目录缺少权威数据库 library.db",
      };
    }
    const db = new Database(dbPath, { readonly: true });
    try {
      db.pragma("busy_timeout = 3000");
      const get = (k: string) =>
        (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value ?? null;
      const vaultId = get("vault_id");
      const vaultEpoch = Number(get("vault_epoch") ?? "1");
      if (!vaultId || !Number.isSafeInteger(vaultEpoch) || vaultEpoch < 1) {
        return {
          valid: false,
          canonicalPath: canonicalRoot,
          vaultId: null,
          vaultEpoch: 0,
          error: !vaultId ? "library.db 缺少 vault_id 元数据" : "library.db vault_epoch 无效",
        };
      }
      return { valid: true, canonicalPath: canonicalRoot, vaultId, vaultEpoch, error: null };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      valid: false,
      canonicalPath: null,
      vaultId: null,
      vaultEpoch: 0,
      error: error instanceof Error ? error.message : "无法探测 Vault 目录",
    };
  }
}

/**
 * Initialize a brand-new, empty `.vault` directory on disk (without keeping it mounted).
 * Acquires `VaultOwnerLock` FIRST (eliminating create-vs-mount TOCTOU!), checks for any existing
 * Vault or Eagle files while holding the exclusive lock, and refuses to bypass an active owner.
 */
export async function createVaultDirectory(
  vaultPath: string,
  opts?: { allowExistingIfUnmounted?: boolean },
): Promise<{ canonicalVaultRoot: string; vaultId: string }> {
  enforceNode24Runtime();
  const canonicalRoot = await validateAndCanonicalizeVaultRoot(vaultPath, { createIfMissing: true });
  if (existsSync(join(canonicalRoot, "metadata.json"))) {
    throw new VaultValidationError("Cannot initialize Vault inside an Eagle .library directory (metadata.json exists)");
  }

  // Acquire exclusive OS VaultOwnerLock BEFORE checking/creating vault.json or library.db (zero TOCTOU!)
  const lock = await VaultOwnerLock.acquire(canonicalRoot);
  try {
    return await initializeLockedVault(canonicalRoot, opts);
  } finally {
    lock.release();
  }
}

async function initializeLockedVault(canonicalRoot: string, opts?: { allowExistingIfUnmounted?: boolean }) {
  const hasExistingVault =
    existsSync(join(canonicalRoot, "vault.json")) || existsSync(join(canonicalRoot, "library.db"));
  if (hasExistingVault) {
    if (!opts?.allowExistingIfUnmounted) {
      throw new VaultValidationError(
        `Target directory already contains an existing Vault (${canonicalRoot}); use 'Add Existing Library' instead`,
      );
    }
    const probe = await probeVaultMetadata(canonicalRoot);
    if (!probe.valid || !probe.vaultId) {
      throw new VaultValidationError(probe.error ?? "Existing Vault directory is invalid");
    }
    return { canonicalVaultRoot: canonicalRoot, vaultId: probe.vaultId };
  }

  await mkdir(join(canonicalRoot, "objects"), { recursive: true });
  await mkdir(join(canonicalRoot, "staging", "quarantine"), { recursive: true });
  await mkdir(join(canonicalRoot, "derived", "thumbs"), { recursive: true });
  await mkdir(join(canonicalRoot, "derived", "cache"), { recursive: true });
  await mkdir(join(canonicalRoot, "tmp"), { recursive: true });
  await mkdir(join(canonicalRoot, "exports"), { recursive: true });

  await durableWriteFile(join(canonicalRoot, "vault.json"), JSON.stringify({ format: "vault-v1" }, null, 2));

  const dbPath = join(canonicalRoot, "library.db");
  const db = new Database(dbPath);
  try {
    const info = initLibrarySchema(db);
    db.pragma("wal_checkpoint(TRUNCATE)");
    return { canonicalVaultRoot: canonicalRoot, vaultId: info.vaultId };
  } finally {
    db.close();
  }
}

function resumeSource(db: Database.Database, batch:string, provider:string, now:number) {
  const where = `kind='sync' AND state='paused' AND json_extract(options,'$.batch')=?
    AND json_extract(options,'$.blockedProvider')=?`;
  const first = db.prepare(`SELECT id,json_extract(options,'$.retryRound') round,json_extract(options,'$.retryAfter') earliest
    FROM creator_tasks WHERE ${where} ORDER BY id LIMIT 1`).get(batch,provider) as
    {id:number;round:number|null;earliest:number|null}|undefined;
  if (!first) return;
  if (first.earliest && first.earliest > now) throw new CreatorInputError("请等待站点限流结束");
  db.prepare(`UPDATE creator_tasks SET state='queued',detail='',updated=?,
    options=json_remove(options,'$.blockedProvider','$.retryAt','$.retryAfter','$.retryRound','$.retryLimit')
    WHERE ${where}`).run(now,batch,provider);
  if (first.round) db.prepare("UPDATE creator_tasks SET options=json_set(options,'$.probeRound',?) WHERE id=?")
    .run(first.round,first.id);
}

/**
 * Top-level VaultApplicationService facade implementing the strict 6-state lifecycle FSM,
 * Admission Gate, single-process ownership, and all 4 subsystem orchestrations.
 */
export class VaultApplicationService {
  private lifecycleState: VaultLifecycleState = "UNMOUNTED";
  private mountGeneration = 0;
  private similarityScanActive = false;
  private canonicalVaultRoot: string | null = null;
  private vaultId: string | null = null;
  private incarnationId: string | null = null;
  private vaultEpoch = 0;
  private committedColorRev = 0;
  private contentRevision = "0";
  private readonly thumbnailAssets = new Map<string, Pick<VaultAssetSummary, "uid" | "ext" | "name" | "content_hash" | "size">>();
  private static readonly THUMBNAIL_ASSETS_MAX = 4096;
  private readonly avatarBlobCache = new Map<string, { mime: string; width: number; height: number; bytes: Buffer }>();
  private static readonly AVATAR_BLOB_CACHE_MAX = 512;
  private readonly inFlightDerived = new Map<string, Promise<Buffer | null>>();
  private readonly pendingThumbWrites = new Set<Promise<void>>();
  private derivedActiveCount = 0;
  private readonly derivedWaiters: Array<() => void> = [];
  private readonly maxDerivedConcurrency = Math.max(4, Math.min(12, availableParallelism() - 1));
  private creatorsCacheVersion = 0;
  private creatorsCache: { key: string; data: ReturnType<typeof listCreatorsFromDb> } | null = null;
  private creatorsSummaryCache: { key: string; data: ReturnType<typeof listCreatorsSummaryFromDb> } | null = null;
  private creatorSortStatsCache: { key: string; data: CreatorSortStats[] } | null = null;
  private creatorsLoadingPromise: { key: string; promise: Promise<ReturnType<typeof listCreatorsFromDb>> } | null = null;
  private creatorsSummaryLoadingPromise: { key: string; promise: Promise<ReturnType<typeof listCreatorsSummaryFromDb>> } | null = null;
  private creatorSortStatsLoadingPromise: { key: string; promise: Promise<CreatorSortStats[]> } | null = null;
  private creatorUsageBackfillPromise: Promise<void> | null = null;
  private creatorUsageBackfillTimer: NodeJS.Timeout | null = null;
  private statsLoadingPromise: Promise<{
    total: number;
    trash: number;
    blobs: number;
    contentRevision: string;
  }> | null = null;
  private tagsCache: { tagsRevision: string; tags: Array<{ id: number; name: string; count: number }> } | null =
    null;
  private tagsLoadingPromise: {
    tagsRevision: string;
    promise: Promise<Array<{ id: number; name: string; count: number }>>;
  } | null = null;
  private static readonly SHAPE_COUNTS_CACHE_MAX = 256;
  private shapeCountsCacheRev = "";
  private readonly shapeCountsCache = new Map<string, Record<string, number>>();
  private readonly shapeCountsInFlight = new Map<string, Promise<Record<string, number>>>();
  private tagGroupsCache: {
    tagsRevision: string;
    groups: Array<{ id: string; name: string; color: string | null; order_index: number; tags: string[] }>;
  } | null = null;
  private tagGroupsLoadingPromise: {
    tagsRevision: string;
    promise: Promise<Array<{ id: string; name: string; color: string | null; order_index: number; tags: string[] }>>;
  } | null = null;
  private emptyTrashPromise: Promise<{ affected: number }> | null = null;

  private ownerLock: VaultOwnerLock | null = null;
  private leases: ObjectLeaseManager | null = null;
  private registry: DbConnectionRegistry | null = null;
  private writer: VaultWriterGateway | null = null;
  private protection: ProtectionCatalog | null = null;
  private objectStore: ObjectStore | null = null;
  private colorEngine: ColorScanEngine | null = null;
  private readPool: VaultReadPool | null = null;
  private metadataReadDb: Database.Database | null = null;
  private recovery: RecoveryCoordinator | null = null;
  private audit: VaultAuditService | null = null;
  private ftsRebuildCursor: number | null = null;
  private ftsRebuildInProgress = false;

  constructor(private readonly options: VaultServiceOptions) {
    enforceNode24Runtime();
  }

  private assertRunning(): void {
    if (this.lifecycleState !== "RUNNING") {
      throw new VaultUnavailableError(`Vault is not accepting requests (lifecycleState=${this.lifecycleState})`);
    }
  }

  acquireSimilarityScan(): (() => void) | null {
    if (this.lifecycleState !== "RUNNING" || this.similarityScanActive) return null;
    this.similarityScanActive = true;
    return () => {
      this.similarityScanActive = false;
    };
  }

  private assertNoSimilarityScan(): void {
    if (this.similarityScanActive) throw new VaultUnavailableError("相似度检查正在运行，请等待检查结束");
  }

  getCanonicalVaultRoot(): string {
    if (!this.canonicalVaultRoot) throw new VaultUnavailableError("Vault is not mounted");
    return this.canonicalVaultRoot;
  }

  getHealth(): VaultHealthSnapshot {
    const walMetrics = this.writer?.getWalMetrics() ?? {
      state: "NORMAL" as const,
      uncheckpointedBytes: 0,
      walFileBytes: 0,
    };
    const protHealth = this.protection?.getHealthState() ?? { state: "FAIL_CLOSED" as const, reason: "not mounted" };
    return {
      lifecycleState: this.lifecycleState,
      walState: walMetrics.state,
      walUncheckpointedBytes: walMetrics.uncheckpointedBytes,
      walFileBytes: walMetrics.walFileBytes,
      protectionState: protHealth.state,
      protectionFailClosedReason: protHealth.reason,
      activeReaders: (this.readPool?.getActiveReaderCount() ?? 0),
      committedColorRev: this.committedColorRev,
      colorWorkerAppliedRev: this.colorEngine?.getAppliedRev() ?? -1,
      mountGeneration: this.mountGeneration,
      vaultId: this.vaultId,
      incarnationId: this.incarnationId,
      vaultEpoch: this.vaultEpoch,
    };
  }

  isIdleForBackgroundWork(): boolean {
    return (
      this.lifecycleState === "RUNNING" &&
      this.readPool?.isIdle() === true &&
      this.writer?.isIdle() === true
    );
  }

  /**
   * Deterministic startup mount following exact ① -> ⑥ causal order:
   * ① Acquire OS exclusive VaultOwnerLock
   * ② Restore Journal disk-fact recovery + maxKnownEpoch monotonicity gate
   * ③ Open/self-heal protection.db + deferred snapshot publish + CREATING snapshot_objects backfill + marker reconcile
   * ④ Replay staging/publish-<sha256>-* (after library.db & protection.db are ready, before GC opens)
   * ⑤ GC deleting recovery + derived_jobs reset + staging cleanup (preserving migration-state.sqlite*)
   * ⑥ Launch ColorScanEngine + VaultReadPool -> RUNNING
   */
  private mountedAt = 0;

  async mount(vaultPath: string): Promise<VaultMountInfo> {
    this.mountedAt = Date.now();
    if (this.lifecycleState !== "UNMOUNTED") {
      throw new VaultUnavailableError(`Cannot mount while lifecycleState=${this.lifecycleState}`);
    }
    this.lifecycleState = "MOUNTING";
    this.mountGeneration += 1;

    try {
      const canonicalRoot = await validateAndCanonicalizeVaultRoot(vaultPath, { createIfMissing: true });
      if (existsSync(join(canonicalRoot, "metadata.json"))) {
        throw new VaultValidationError("Refusing to mount mixed Eagle/Vault directory (metadata.json present)");
      }
      this.ownerLock = await VaultOwnerLock.acquire(canonicalRoot);
      this.canonicalVaultRoot = canonicalRoot;
      const probePath = join(canonicalRoot, "vault.json");
      if (!existsSync(probePath)) {
        await initializeLockedVault(canonicalRoot);
      } else {
        const probe = JSON.parse(readFileSync(probePath, "utf8")) as { format?: unknown } | null;
        if (probe?.format !== "vault-v1") {
          throw new VaultValidationError(`Unsupported vault.json format: ${String(probe?.format)}`);
        }
      }

      this.options.onMountStage?.("vault-lock");
      // ② Restore Journal disk-fact reconciliation FIRST
      const journalOutcome = await reconcileRecoveryJournalOnStartup(canonicalRoot, this.options.epochStore);
      if (journalOutcome.journalAction === "fail_closed") {
        throw new Error(`Startup recovery journal fail-closed: ${journalOutcome.failClosedReason}`);
      }

      const libraryDbPath = join(canonicalRoot, "library.db");
      if (existsSync(libraryDbPath)) {
        const epochInfo = verifyVaultEpochMonotonicity(libraryDbPath, this.options.epochStore);
        this.vaultId = epochInfo.vaultId;
        this.incarnationId = epochInfo.incarnationId;
        this.vaultEpoch = epochInfo.vaultEpoch;
      }

      this.options.onMountStage?.("vault-recovery");
      this.leases = new ObjectLeaseManager();
      this.registry = new DbConnectionRegistry();

      this.writer = new VaultWriterGateway(libraryDbPath, this.registry, {
        vaultId: this.vaultId ?? undefined,
        thresholds: this.options.walThresholds,
        bulkIngestMode: this.options.bulkIngestMode,
        onCommittedColorRev: (rev) => {
          this.committedColorRev = rev;
          this.colorEngine?.syncIncremental();
        },
        onCommittedContentRev: (rev) => {
          this.contentRevision = rev;
        },
      });

      // Sync identity metadata after schema init; avoid write tx on clean mounts.
      const hasRunningCreatorTasks = this.writer.query((db) =>
        Boolean(db.prepare("SELECT 1 FROM creator_tasks WHERE state='running' LIMIT 1").get()),
      );
      if (hasRunningCreatorTasks) {
        await this.writer.execute(
          (db) => {
            db.prepare("UPDATE creator_tasks SET state='queued',detail='恢复中' WHERE state='running'").run();
          },
          { priority: "P0", isRecovery: true, label: "mount-reset-creator-tasks" },
        );
      }
      const meta = this.writer.query((db) => {
        const rows = db
          .prepare("SELECT key, value FROM meta WHERE key IN ('vault_id','incarnation_id','vault_epoch','color_revision','content_revision')")
          .all() as Array<{ key: string; value: string }>;
        const map = new Map(rows.map((r) => [r.key, r.value]));
        return {
          vaultId: map.get("vault_id") ?? "",
          incarnationId: map.get("incarnation_id") ?? "",
          vaultEpoch: Number(map.get("vault_epoch")),
          colorRev: Number(map.get("color_revision")),
          contentRevision: map.get("content_revision") ?? "0",
        };
      });
      this.vaultId = meta.vaultId;
      this.incarnationId = meta.incarnationId;
      this.vaultEpoch = meta.vaultEpoch;
      this.committedColorRev = meta.colorRev;
      this.contentRevision = meta.contentRevision;
      this.resetReadCaches();

      if (this.options.epochStore) {
        const storedMax = this.options.epochStore.getMaxKnownEpoch(this.vaultId);
        if (this.vaultEpoch > storedMax) {
          await this.options.epochStore.setMaxKnownEpoch(this.vaultId, this.vaultEpoch);
        }
      }

      this.options.onMountStage?.("vault-schema");
      // ③ ProtectionCatalog init / rebuild + CREATING backfill + marker reconcile
      const vaultBackupsDir = join(this.options.backupsParentDir, this.vaultId);
      mkdirSync(vaultBackupsDir, { recursive: true });
      this.protection = new ProtectionCatalog(
        vaultBackupsDir,
        this.vaultId,
        canonicalRoot,
        this.ownerLock.mountSessionId,
        this.leases,
        this.writer,
        { bypassFreeSpaceCheck: this.options.bypassFreeSpaceCheck },
      );
      await this.protection.initializeAndReconcile({
        deferredPublishSnapshotId: journalOutcome.deferredPublishSnapshotId,
      });

      this.options.onMountStage?.("vault-protection");
      this.objectStore = new ObjectStore(canonicalRoot, this.leases, this.writer, this.protection, {
        bypassFreeSpaceCheck: this.options.bypassFreeSpaceCheck,
        getFtsRebuildCursor: () => this.ftsRebuildCursor,
      });

      // ④ Replay staging/publish-<sha256>-* directly on this.writer only when staged publish files exist
      const stagingDir = join(canonicalRoot, "staging");
      const stagingDirents = existsSync(stagingDir) ? await readdir(stagingDir, { withFileTypes: true }) : [];
      const hasPublishFiles = stagingDirents.some((d) => STAGING_PUBLISH_RE.test(d.name));
      if (hasPublishFiles) {
        await this.objectStore!.replayStagingPublishes(undefined, stagingDirents.map((d) => d.name));
      }

      this.options.onMountStage?.("vault-staging");
      // ⑤ GC deleting recovery + derived reset + staging cleanup directly on this.writer (already pragmad)
      await runStartupStep5Cleanup(
        canonicalRoot,
        this.writer,
        this.protection!,
        hasPublishFiles ? undefined : stagingDirents,
      );

      // Refresh committedColorRev after step 5
      this.committedColorRev = this.writer.getCommittedColorRev();

      this.options.onMountStage?.("vault-cleanup");
      // ⑥ Start ColorScanEngine + VaultReadPool (skipped in dedicated offline bulkIngestMode)
      if (!this.options.bulkIngestMode) {
        await this.startReadAndColorClients();
      }

      this.options.onMountStage?.("vault-readers");
      this.recovery = new RecoveryCoordinator(
        canonicalRoot,
        this.registry,
        this.leases,
        this.protection,
        () => this.writer!,
        async () => {
          await this.recreateClientsAfterRestore();
        },
        (s) => {
          this.lifecycleState = s;
        },
        this.options.epochStore,
      );

      this.audit = new VaultAuditService(canonicalRoot, this.writer, this.leases, this.protection);
      this.lifecycleState = "RUNNING";
      if (!this.options.bulkIngestMode && !this.writer.isCreatorUsageReady()) {
        this.creatorUsageBackfillTimer = setTimeout(() => {
          this.creatorUsageBackfillTimer = null;
          this.scheduleCreatorUsageBackfill();
        }, 5_000);
        this.creatorUsageBackfillTimer.unref();
      }

      return {
        vaultId: this.vaultId,
        incarnationId: this.incarnationId,
        vaultEpoch: this.vaultEpoch,
        mountSessionId: this.ownerLock.mountSessionId,
        mountGeneration: this.mountGeneration,
        canonicalVaultRoot: canonicalRoot,
        durability: getPlatformDurabilityCapabilities(),
      };
    } catch (error) {
      await this.cleanupPartiallyMounted();
      this.lifecycleState = "UNMOUNTED";
      throw error;
    }
  }

  private async startReadAndColorClients(): Promise<void> {
    if (!this.canonicalVaultRoot || !this.registry) throw new Error("Not initialized");
    const libraryDbPath = join(this.canonicalVaultRoot, "library.db");
    this.thumbnailAssets.clear();
    this.colorEngine = new ColorScanEngine(libraryDbPath, this.registry);
    // waitForRevision initializes the color index only for color queries.
    this.readPool = new VaultReadPool(
      libraryDbPath,
      this.canonicalVaultRoot,
      this.registry,
      this.colorEngine,
      () => this.committedColorRev,
      {
        indexPath: this.options.queryIndexDir
          ? join(
              this.options.queryIndexDir,
              createHash("sha256").update(this.canonicalVaultRoot).digest("hex") + ".sqlite",
            )
          : undefined,
        poolSize: this.options.readPoolSize,
        defaultTimeoutMs: this.options.readTimeoutMs,
        allowTestSql: this.options.allowTestSql,
        inlineReads: this.options.inlineReads,
      },
    );
    const db = this.metadataReadDb = new Database(libraryDbPath, { readonly: true });
    this.registry.register({
      id: "metadata-reader",
      kind: "snapshot-reader",
      stopAndJoin: async () => {
        if (db.open) db.close();
        this.metadataReadDb = null;
      },
    });
    db.pragma("busy_timeout = 5000");
    db.pragma("cache_size = -64000");
    db.pragma("temp_store = MEMORY");
    await this.readPool.ping();
  }

  private async readMetadata<T>(read: (db: Database.Database) => T): Promise<T> {
    this.assertRunning();
    const db = this.metadataReadDb!;
    return db.transaction(() => read(db))();
  }

  private async readMetadataQuick<T>(read: (db: Database.Database) => T): Promise<T> {
    this.assertRunning();
    const db = this.metadataReadDb!;
    return read(db);
  }

  private setThumbnailAsset(asset: Pick<VaultAssetSummary, "uid" | "ext" | "name" | "content_hash" | "size">): void {
    this.thumbnailAssets.delete(asset.uid);
    if (this.thumbnailAssets.size >= VaultApplicationService.THUMBNAIL_ASSETS_MAX) {
      const oldest = this.thumbnailAssets.keys().next().value;
      if (oldest !== undefined) this.thumbnailAssets.delete(oldest);
    }
    this.thumbnailAssets.set(asset.uid, { ...asset });
  }

  private invalidateThumbnailAssets(uids?: Iterable<string>): void {
    if (!uids) {
      this.thumbnailAssets.clear();
      return;
    }
    for (const uid of uids) this.thumbnailAssets.delete(uid);
  }

  private invalidateCreatorsCache(): void {
    this.creatorsCacheVersion += 1;
    this.creatorsCache = null;
    this.shapeCountsCache.clear();
    this.creatorsSummaryCache = null;
    this.creatorSortStatsCache = null;
    this.creatorsLoadingPromise = null;
    this.creatorsSummaryLoadingPromise = null;
    this.creatorSortStatsLoadingPromise = null;
  }

  private async recreateClientsAfterRestore(): Promise<void> {
    if (!this.canonicalVaultRoot || !this.registry || !this.leases || !this.protection) {
      throw new Error("Vault context missing during restore restart");
    }
    const libraryDbPath = join(this.canonicalVaultRoot, "library.db");
    this.writer = new VaultWriterGateway(libraryDbPath, this.registry, {
      vaultId: this.vaultId ?? undefined,
      thresholds: this.options.walThresholds,
      onCommittedColorRev: (rev) => {
        this.committedColorRev = rev;
        this.colorEngine?.syncIncremental();
      },
      onCommittedContentRev: (rev) => {
        this.contentRevision = rev;
      },
    });
    const meta = await this.writer.execute(
      (db) => {
        const get = (k: string) =>
          (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string }).value;
        return {
          incarnationId: get("incarnation_id"),
          vaultEpoch: Number(get("vault_epoch")),
          colorRev: Number(get("color_revision")),
          contentRevision: get("content_revision"),
        };
      },
      { priority: "P0", isRecovery: true, label: "post-restore-meta" },
    );
    this.incarnationId = meta.incarnationId;
    this.vaultEpoch = meta.vaultEpoch;
    this.committedColorRev = meta.colorRev;
    this.contentRevision = meta.contentRevision;
    this.resetReadCaches();

    this.objectStore = new ObjectStore(this.canonicalVaultRoot, this.leases, this.writer, this.protection, {
      bypassFreeSpaceCheck: this.options.bypassFreeSpaceCheck,
      getFtsRebuildCursor: () => this.ftsRebuildCursor,
    });
    this.audit = new VaultAuditService(this.canonicalVaultRoot, this.writer, this.leases, this.protection);
    await this.startReadAndColorClients();
  }

  private async cleanupPartiallyMounted(): Promise<void> {
    try {
      if (this.creatorUsageBackfillTimer) {
        clearTimeout(this.creatorUsageBackfillTimer);
        this.creatorUsageBackfillTimer = null;
      }
      if (this.readPool) {
        await this.readPool.stopAndJoin(1_000, 3_000).catch(() => {});
        this.readPool = null;
      }
      this.metadataReadDb?.close();
      this.metadataReadDb = null;
      if (this.colorEngine) {
        this.colorEngine.close();
        this.colorEngine = null;
      }
      if (this.writer) {
        await this.writer.close().catch(() => {});
        this.writer = null;
      }
      if (this.protection) {
        this.protection.close();
        this.protection = null;
      }
    } catch {
      // Failed mounts may have already closed some resources.
    } finally {
      try {
        this.ownerLock?.release();
      } finally {
        this.ownerLock = null;
        this.resetReadCaches();
      }
    }
  }

  /**
   * Linearized Safe Eject (`RUNNING -> EJECTING -> UNMOUNTED`):
   * Step 1: Close Admission Gate atomically.
   * Step 2: Drain all main-process activeOperations + leases + DeleteBarriers (failure here rolls back RUNNING).
   * Step 3: stopAllDbClientsAndJoin() (ReadPool + ColorScanEngine + Writer + WAL/SHM zero check; failure -> EJECTING_FAILED).
   * Step 4: Close ProtectionCatalog & release VaultOwnerLock -> UNMOUNTED.
   */
  async safeEject(timeoutMs = 15_000): Promise<SafeEjectResult> {
    if (this.lifecycleState === "UNMOUNTED") {
      return { ejected: true, canonicalVaultRoot: this.canonicalVaultRoot ?? "" };
    }
    if (this.lifecycleState !== "RUNNING") {
      throw new VaultUnavailableError(`Cannot safeEject from lifecycleState=${this.lifecycleState}`);
    }

    this.assertNoSimilarityScan();
    const root = this.canonicalVaultRoot!;
    this.lifecycleState = "EJECTING";

    // Step 2: Wait for active operations & leases (failure rolls back to RUNNING)
    try {
      await this.leases!.waitForAllDrained(timeoutMs);
    } catch (error) {
      this.lifecycleState = "RUNNING";
      throw error;
    }

    // Step 3+: Once stopping DB clients begins, any failure locks in EJECTING_FAILED
    try {
      if (this.creatorUsageBackfillTimer) {
        clearTimeout(this.creatorUsageBackfillTimer);
        this.creatorUsageBackfillTimer = null;
      }
      if (this.pendingThumbWrites.size > 0) {
        await Promise.allSettled([...this.pendingThumbWrites]);
      }
      await this.recovery!.stopAllDbClientsAndJoin(Math.min(5_000, timeoutMs), Math.min(10_000, timeoutMs));
      this.readPool = null;
      this.metadataReadDb = null;
      this.colorEngine = null;
      this.writer = null;
      this.protection?.close();
      this.protection = null;
      this.ownerLock?.release();
      this.ownerLock = null;
      this.resetReadCaches();
      this.lifecycleState = "UNMOUNTED";
      return { ejected: true, canonicalVaultRoot: root };
    } catch (error) {
      this.lifecycleState = "EJECTING_FAILED";
      throw error;
    }
  }

  /**
   * Only exit path from `EJECTING_FAILED`: forcefully releases remaining handles/locks and runs a fresh full `mount()`.
   */
  async forceCloseAndRemount(vaultPath: string): Promise<VaultMountInfo> {
    this.assertNoSimilarityScan();
    await this.cleanupPartiallyMounted();
    this.lifecycleState = "UNMOUNTED";
    return this.mount(vaultPath);
  }


  async readTextNote(uid: string) {
    const asset = await this.getAssetDetail(uid);
    if (!asset || asset.ext !== "txt" || asset.is_deleted || typeof asset.content_hash !== "string")
      throw new Error("笔记不存在");
    return readNote(objectAbsolutePath(this.getCanonicalVaultRoot(), asset.content_hash));
  }

  async saveTextNote(uid: string, version: string, data: Buffer) {
    this.assertRunning();
    const sourcePath = join(this.getCanonicalVaultRoot(), "tmp", randomUUID() + ".txt");
    try {
      await writeFile(sourcePath, data, { flag: "wx" });
      this.assertRunning();
      await this.objectStore!.publishAndImportAsset(
        { sourcePath, name: uid, ext: "txt" },
        { uid, version, text: data.toString("utf8") },
      );
    } finally {
      await rm(sourcePath, { force: true });
    }
  }

  private indexedNotesRevision?: string;
  private async indexTextNotes() {
    const revision = this.contentRevision;
    if (revision === this.indexedNotesRevision) return;
    const writer = this.writer!;
    const root = this.getCanonicalVaultRoot();
    const rows = await writer.execute(
      (db) =>
        db
          .prepare(
            "SELECT a.rowid_pk AS id, b.content_hash AS hash FROM assets a JOIN blobs b ON b.id=a.blob_id LEFT JOIN note_bodies n ON n.asset_rowid=a.rowid_pk WHERE a.ext='txt' AND a.is_deleted=0 AND n.asset_rowid IS NULL",
          )
          .all() as { id: number; hash: string }[],
      { priority: "P2", label: "find-notes" },
    );
    let readFailed = false;
    for (let offset = 0; offset < rows.length; offset += 8) {
      const batch = await Promise.all(
        rows.slice(offset, offset + 8).map(async (row) => ({
          ...row,
          note: await readNote(objectAbsolutePath(root, row.hash)).catch(() => { readFailed = true; return null; }),
        })),
      );
      await writer.execute(
        (db) => {
          const save = db.prepare(
            "INSERT OR IGNORE INTO note_bodies(asset_rowid,body) SELECT a.rowid_pk, ? FROM assets a JOIN blobs b ON b.id=a.blob_id WHERE a.rowid_pk=? AND b.content_hash=?",
          );
          for (const { id, hash, note } of batch) if (note) save.run(normalizeSearchText(note.text), id, hash);
        },
        { priority: "P2", label: "index-notes" },
      );
    }
    if (!readFailed && writer === this.writer) this.indexedNotesRevision = revision;
  }

  async creatorDetail(creatorId: string) {
    this.assertRunning();
    const pool = this.readPool!;
    const revision = this.contentRevision;
    const { detail, cover } = await pool.creatorDetail(creatorId);
    if (cover && pool === this.readPool && revision === this.contentRevision) this.setThumbnailAsset(cover);
    return detail;
  }

  private scheduleCreatorUsageBackfill(): void {
    if (
      this.lifecycleState !== "RUNNING" ||
      !this.writer ||
      !this.readPool ||
      this.writer.isCreatorUsageReady() ||
      this.creatorUsageBackfillPromise
    ) {
      return;
    }
    const pool = this.readPool;
    const writer = this.writer;
    const promise = (async () => {
      const limit = VaultWriterGateway.MAX_ITEMS_PER_TX;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (this.lifecycleState !== "RUNNING" || writer !== this.writer || pool !== this.readPool) return;
        if (writer.isCreatorUsageReady()) return;
        const revBefore = writer.getCommittedContentRev();
        const rows = await pool.computeCreatorUsage(180_000);
        if (this.lifecycleState !== "RUNNING" || writer !== this.writer || pool !== this.readPool) return;
        let completed = true;
        for (let offset = 0; offset === 0 || offset < rows.length; offset += limit) {
          if (this.lifecycleState !== "RUNNING" || writer !== this.writer) return;
          const batch = rows.slice(offset, offset + limit);
          const isLast = offset + limit >= rows.length;
          const applied = await writer.execute(
            (db) => {
              if (writer.getCommittedContentRev() !== revBefore) return false;
              const upsert = db.prepare("INSERT OR REPLACE INTO creator_usage(creator_id, n, updated) VALUES (?, ?, ?)");
              for (const row of batch) upsert.run(row.id, row.count, row.updated);
              if (isLast) {
                db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('creator_usage_ready', '1')").run();
              }
              return true;
            },
            { priority: "P2", estimatedItems: batch.length, label: "seed-creator-usage" },
          );
          if (!applied) {
            completed = false;
            break;
          }
          if (!isLast) await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (completed) {
          this.invalidateCreatorsCache();
          return;
        }
        if (attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
      }
    })()
      .catch((error) => {
        console.warn("Creator statistics backfill deferred", error);
      })
      .finally(() => {
        if (this.creatorUsageBackfillPromise === promise) this.creatorUsageBackfillPromise = null;
      });
    this.creatorUsageBackfillPromise = promise;
  }

  async creatorPreviews(creatorIds: readonly string[]): Promise<Record<string, CreatorPreview[]>> {
    this.assertRunning();
    const unique = [...new Set(creatorIds.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, 100);
    if (!unique.length) return {};
    return this.readPool!.creatorPreviews(unique);
  }

  async creatorSortStats() {
    this.assertRunning();
    return this.readPool!.creatorSortStats();
  }

  async listCreatorsSummary(): Promise<ReturnType<typeof listCreatorsSummaryFromDb>> {
    this.assertRunning();
    const key = `${this.contentRevision}:${this.creatorsCacheVersion}`;
    if (this.creatorsCache?.key === key) return this.creatorsCache.data;
    if (this.creatorsSummaryCache?.key === key) return this.creatorsSummaryCache.data;
    const pool = this.readPool!;
    const data = await pool.listCreatorsSummary();
    if (pool !== this.readPool) return data;
    if (!data.countsReady) {
      this.scheduleCreatorUsageBackfill();
    }
    if (`${this.contentRevision}:${this.creatorsCacheVersion}` === key) {
      this.creatorsSummaryCache = { key, data };
    }
    return data;
  }

  private scheduleCreatorUsageBackfill(): void {
    if (
      this.lifecycleState !== "RUNNING" ||
      !this.writer ||
      !this.readPool ||
      this.writer.isCreatorUsageReady() ||
      this.creatorUsageBackfillPromise
    ) {
      return;
    }
    const pool = this.readPool;
    const writer = this.writer;
    const promise = (async () => {
      const limit = VaultWriterGateway.MAX_ITEMS_PER_TX;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (this.lifecycleState !== "RUNNING" || writer !== this.writer || pool !== this.readPool) return;
        if (writer.isCreatorUsageReady()) return;
        const revBefore = writer.getCommittedContentRev();
        const rows = await pool.computeCreatorUsage(180_000);
        if (this.lifecycleState !== "RUNNING" || writer !== this.writer || pool !== this.readPool) return;
        let completed = true;
        for (let offset = 0; offset === 0 || offset < rows.length; offset += limit) {
          if (this.lifecycleState !== "RUNNING" || writer !== this.writer) return;
          const batch = rows.slice(offset, offset + limit);
          const isLast = offset + limit >= rows.length;
          const applied = await writer.execute(
            (db) => {
              if (writer.getCommittedContentRev() !== revBefore) return false;
              const upsert = db.prepare(
                "INSERT OR REPLACE INTO creator_usage(creator_id, n, updated, recent) VALUES (?, ?, ?, ?)",
              );
              for (const row of batch) upsert.run(row.id, row.count, row.updated, row.recent);
              if (isLast) {
                db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('creator_usage_ready', '1')").run();
              }
              return true;
            },
            { priority: "P2", estimatedItems: batch.length, label: "seed-creator-usage" },
          );
          if (!applied) {
            completed = false;
            break;
          }
          if (!isLast) await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (completed) {
          this.invalidateCreatorsCache();
          return;
        }
        if (attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
      }
    })()
      .catch((error) => {
        console.warn("Creator statistics backfill deferred", error);
      })
      .finally(() => {
        if (this.creatorUsageBackfillPromise === promise) this.creatorUsageBackfillPromise = null;
      });
    this.creatorUsageBackfillPromise = promise;
  }

  getCreatorsRevision(): string {
    this.assertRunning();
    return `${this.vaultId ?? ""}:${this.mountGeneration}:${this.contentRevision}:${this.creatorsCacheVersion}`;
  }

  async creatorSortStats(): Promise<CreatorSortStats[]> {
    this.assertRunning();
    const key = this.getCreatorsRevision();
    if (this.creatorSortStatsCache?.key === key) return this.creatorSortStatsCache.data;
    if (this.creatorSortStatsLoadingPromise?.key === key) return this.creatorSortStatsLoadingPromise.promise;
    const pool = this.readPool!;
    const promise = pool
      .creatorSortStats(60_000)
      .then((data) => {
        if (pool === this.readPool && this.getCreatorsRevision() === key) {
          this.creatorSortStatsCache = { key, data };
        }
        if (!this.writer?.isCreatorUsageReady()) {
          this.scheduleCreatorUsageBackfill();
        }
        return data;
      })
      .finally(() => {
        if (this.creatorSortStatsLoadingPromise?.promise === promise) {
          this.creatorSortStatsLoadingPromise = null;
        }
      });
    this.creatorSortStatsLoadingPromise = { key, promise };
    return promise;
  }

  async listCreatorsSummary(): Promise<ReturnType<typeof listCreatorsSummaryFromDb>> {
    this.assertRunning();
    const key = this.getCreatorsRevision();
    if (this.creatorsSummaryCache?.key === key) return this.creatorsSummaryCache.data;
    if (this.creatorsSummaryLoadingPromise?.key === key) return this.creatorsSummaryLoadingPromise.promise;
    const pool = this.readPool!;
    const promise = pool
      .listCreatorsSummary(60_000)
      .then((data) => {
        if (pool === this.readPool && this.getCreatorsRevision() === key) {
          this.creatorsSummaryCache = { key, data };
        }
        if (!data.countsReady) {
          this.scheduleCreatorUsageBackfill();
        }
        return data;
      })
      .finally(() => {
        if (this.creatorsSummaryLoadingPromise?.promise === promise) {
          this.creatorsSummaryLoadingPromise = null;
        }
      });
    this.creatorsSummaryLoadingPromise = { key, promise };
    return promise;
  }

  async listCreators(): Promise<ReturnType<typeof listCreatorsFromDb>> {
    this.assertRunning();
    const key = this.getCreatorsRevision();
    if (this.creatorsCache?.key === key) return this.creatorsCache.data;
    if (this.creatorsLoadingPromise?.key === key) return this.creatorsLoadingPromise.promise;
    const pool = this.readPool!;
    const promise = pool
      .listCreators(60_000)
      .then((data) => {
        if (pool === this.readPool && this.getCreatorsRevision() === key) {
          this.creatorsCache = { key, data };
        }
        if (!this.writer?.isCreatorUsageReady()) {
          this.scheduleCreatorUsageBackfill();
        }
        return data;
      })
      .finally(() => {
        if (this.creatorsLoadingPromise?.promise === promise) this.creatorsLoadingPromise = null;
      });
    this.creatorsLoadingPromise = { key, promise };
    return promise;
  }

  readCreatorAvatarBlob(hash: string) {
    this.assertRunning();
    return this.readMetadataQuick((db) => readCreatorAvatarBlob(db, hash));
  }

  async readCreatorAvatarBlobBytes(hash: string): Promise<{ mime: string; width: number; height: number; bytes: Buffer } | null> {
    this.assertRunning();
    const cached = this.avatarBlobCache.get(hash);
    if (cached) {
      this.avatarBlobCache.delete(hash);
      this.avatarBlobCache.set(hash, cached);
      return cached;
    }
    const pool = this.readPool!;
    const blob = await pool.readCreatorAvatarBlobBytes(hash);
    if (pool !== this.readPool) return null;
    if (!blob) return null;
    if (this.avatarBlobCache.size >= VaultApplicationService.AVATAR_BLOB_CACHE_MAX) {
      const oldest = this.avatarBlobCache.keys().next().value;
      if (oldest !== undefined) this.avatarBlobCache.delete(oldest);
    }
    this.avatarBlobCache.set(hash, blob);
    return blob;
  }

  creatorAvatarTarget(creatorId: string) {
    this.assertRunning();
    return this.readMetadata((db) => creatorAvatarTarget(db, creatorId));
  }

  publicationCandidates(after: number, through?: number) {
    return this.readMetadata(db => {
      const end = through ?? Number(db.prepare("SELECT max(rowid_pk) FROM assets").pluck().get());
      const rows = db.prepare(`SELECT a.rowid_pk AS id, a.uid, a.source_url AS url,
        (SELECT group_concat(s.source_key) FROM creator_sync_items s WHERE s.asset_id=a.rowid_pk) AS keys,
        (SELECT cs.tag FROM asset_creators ac JOIN creator_sources cs ON cs.creator_id=ac.creator_id
          WHERE ac.asset_id=a.rowid_pk AND cs.provider='pixiv' LIMIT 1) AS artist,
        (SELECT cs.tag FROM asset_creators ac JOIN creator_extra_sources cs ON cs.creator_id=ac.creator_id
          WHERE ac.asset_id=a.rowid_pk AND cs.provider='pixiv' LIMIT 1) AS extraArtist
        FROM assets a WHERE a.is_deleted=0 AND a.published_at IS NULL
          AND a.rowid_pk>? AND a.rowid_pk<=? ORDER BY a.rowid_pk LIMIT 512`).all(after, end) as {
          id: number; uid: string; url: string; keys: string | null; artist: string | null; extraArtist: string | null;
        }[];
      return { rows, end };
    });
  }

  savePublicationDates(updates: { uid: string; url: string; time: number }[]) {
    this.assertRunning();
    return this.writer!.execute(db => {
      const write = db.prepare(`UPDATE assets SET published_at=@time
        WHERE uid=@uid AND source_url=@url AND published_at IS NULL AND is_deleted=0`);
      let changed = 0;
      for (const update of updates) changed += write.run(update).changes;
      if (changed) this.bumpMetaCounter(db, "content_revision");
      return changed;
    }, { priority: "P2", label: "publication-backfill" });
  }

  creatorIdsForAvatarBackfill(force: boolean) {
    this.assertRunning();
    return this.readMetadata((db) => creatorIdsForAvatarBackfill(db, force));
  }

  saveCreatorAvatarLinks(creatorId: string, urls: string[]) {
    this.assertRunning();
    return this.writer!.execute((db) => saveCreatorAvatarLinks(db, creatorId, urls), {
      priority: "P2",
      label: "creator-avatar-links",
    });
  }

  saveCreatorAvatarLinksBatch(entries: ReadonlyArray<{ creatorId: string; urls: string[] }>) {
    this.assertRunning();
    if (!entries.length) return Promise.resolve(0);
    return this.writer!.execute((db) => saveCreatorAvatarLinksBatch(db, entries), {
      priority: "P2",
      estimatedItems: entries.length,
      label: "creator-avatar-links-batch",
    });
  }

  saveCreatorAvatar(input: {
    creatorId: string;
    site: AvatarSite;
    account: string;
    profileUrl: string;
    sourceUrl?: string;
    status: "ready" | "missing" | "error";
    error?: string;
    image?: { hash: string; mime: string; width: number; height: number; bytes: Buffer };
  }) {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        const before = resolveCreatorAvatar(db, input.creatorId).avatar;
        if (!saveCreatorAvatarResult(db, input)) return;
        const after = resolveCreatorAvatar(db, input.creatorId).avatar;
        const oldHash = before?.kind === "social" ? before.hash : null;
        const newHash = after?.kind === "social" ? after.hash : null;
        if (oldHash === newHash) return;
        this.bumpMetaCounter(db, "content_revision");
        return after;
      },
      { priority: "P2", label: "creator-avatar-save" },
    ).then((res) => {
      if (res !== undefined) this.invalidateCreatorsCache();
      return res;
    });
  }

  saveCreatorAvatarBatch(
    entries: ReadonlyArray<{
      creatorId: string;
      site: AvatarSite;
      account: string;
      profileUrl: string;
      sourceUrl?: string;
      status: "ready" | "missing" | "error";
      error?: string;
      image?: { hash: string; mime: string; width: number; height: number; bytes: Buffer };
    }>,
  ): Promise<Array<CreatorAvatarRef | null | undefined>> {
    this.assertRunning();
    if (!entries.length) return Promise.resolve([]);
    return this.writer!.execute(
      (db) => {
        const results: Array<CreatorAvatarRef | null | undefined> = [];
        let changed = false;
        for (const input of entries) {
          const before = resolveCreatorAvatar(db, input.creatorId).avatar;
          if (!saveCreatorAvatarResult(db, input)) {
            results.push(undefined);
            continue;
          }
          const after = resolveCreatorAvatar(db, input.creatorId).avatar;
          const oldHash = before?.kind === "social" ? before.hash : null;
          const newHash = after?.kind === "social" ? after.hash : null;
          if (oldHash === newHash) {
            results.push(undefined);
          } else {
            changed = true;
            results.push(after);
          }
        }
        if (changed) this.bumpMetaCounter(db, "content_revision");
        return results;
      },
      { priority: "P2", estimatedItems: entries.length, label: "creator-avatar-save-batch" },
    ).then((results) => {
      if (results.some((r) => r !== undefined)) this.invalidateCreatorsCache();
      return results;
    });
  }

  reviewWorksBatch(input: Record<string, unknown>) {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        const ids = decideReviewBatch(db, input);
        this.bumpMetaCounter(db, "content_revision");
        return ids;
      },
      { priority: "P0", label: "review-works-batch" },
    ).then((ids) => {
      this.invalidateCreatorsCache();
      return ids;
    });
  }

  changeCreator(action: Record<string, unknown>) {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        const id = action.action === "reviewWorks" || action.action === "reviewSource" ? decideReview(db, action)
          : action.action === "selectAvatar" ? selectCreatorAvatar(db, String(action.id ?? ""), action)
          : action.action === "addHomepage" ? addHomepage(db, action)
          : action.action === "saveSync" ? saveCreatorSync(db, action)
          : action.action === "subscription" ? saveSubscription(db, action.id, action.policy)
          : action.action === "candidate" ? decideCandidate(db, action) : mutateCreator(db, action);
        if (((action.action==="schedule" || action.action==="saveSync") && action.hours===0) || (action.action==="update" && action.subscribed===false)) {
          const task = db.prepare(`SELECT id FROM creator_tasks WHERE kind='sync' AND target=? AND state IN ('queued','running','paused')
            AND json_extract(options,'$.scheduled')=1`).pluck().get(id);
          if (typeof task==="number") changeTask(db,task,"cancel");
        }
        if (action.action === "saveSync" || action.action === "setSource" || action.action === "subscription" || action.action === "reviewSource") {
          invalidateQueuedSyncProviders(db, typeof id === "string" ? id : undefined);
        }
        this.bumpMetaCounter(db, "content_revision");
        return id;
      },
      { priority: "P0", label: "change-creator" },
    ).then((id) => {
      this.invalidateCreatorsCache();
      return id;
    });
  }

  creatorMaintenance(input: Record<string, unknown>) {
    this.assertRunning();
    if (input.action === "maintenance") return this.readMetadata(maintenanceView);
    return this.writeCreatorMaintenance(input);
  }

  approveCandidates(entries: unknown) {
    this.assertRunning();
    return this.writeCreatorMaintenance({ action: "approve", entries });
  }

  private writeCreatorMaintenance(input: Record<string, unknown>) {
    return this.writer!.execute(
      (db) => {
        const touched = new Set<string>();
        const subscribed: string[] = [];
        const changed = maintain(db, input, touched, subscribed);
        let queued = 0;
        if (subscribed.length) {
          queued = enqueue(db, { kind: "sync", targets: subscribed }, true).added;
          // The first sync consumes the immediately due schedule created by setSchedule.
          db.prepare(`UPDATE creator_schedule SET due=?+hours*3600000
            WHERE creator_id IN (SELECT value FROM json_each(?))`).run(Date.now(), JSON.stringify(subscribed));
        }
        if (changed) {
          if (touched.size) {
            for (const creatorId of touched) invalidateQueuedSyncProviders(db, creatorId);
          } else {
            invalidateQueuedSyncProviders(db);
          }
          this.bumpMetaCounter(db, "content_revision");
        }
        return { changed, touchedCreatorIds: [...touched], queued };
      },
      { priority: "P1", label: "creator-maintenance" },
    ).then((res) => {
      if (res.changed) this.invalidateCreatorsCache();
      return res;
    });
  }

  creatorProbes(ids: unknown) {
    this.assertRunning();
    return this.readMetadata((db) => remoteTargets(db, ids));
  }

  creatorStaleProbes(ids: unknown, staleMs: number) {
    this.assertRunning();
    return this.readMetadata((db) => remoteTargets(db, ids, { onlyStaleMs: staleMs }));
  }

  saveCreatorProbe(probe: Probe, findings: Finding[]) {
    this.assertRunning();
    return this.writer!.execute((db) => {
      saveFindings(db,probe,findings);
      invalidateQueuedSyncProviders(db, probe.id);
      this.bumpMetaCounter(db,"content_revision");
    }, {
      priority: "P2",
      label: "creator-findings",
    }).then(() => {
      this.invalidateCreatorsCache();
    });
  }

  async saveCreatorProbesBatch(entries: ReadonlyArray<{ probe: Probe; findings: Finding[] }>) {
    this.assertRunning();
    for (let offset = 0; offset < entries.length; offset += VaultWriterGateway.MAX_ITEMS_PER_TX) {
      const slice = entries.slice(offset, offset + VaultWriterGateway.MAX_ITEMS_PER_TX);
      await this.writer!.execute((db) => {
        for (const { probe, findings } of slice) {
          saveFindings(db, probe, findings);
          invalidateQueuedSyncProviders(db, probe.id);
        }
        this.bumpMetaCounter(db, "content_revision");
      }, {
        priority: "P2",
        estimatedItems: slice.length,
        label: "creator-findings-batch",
      });
    }
    if (entries.length) this.invalidateCreatorsCache();
  }

  creatorDiscovery(scan = false, entries: Candidate[] = []) {
    this.assertRunning();
    if (!scan && !entries.length) return this.readMetadata(inspectCreators);
    return this.writer!.execute(
      (db) => {
        if (scan) scanFolders(db, false);
        saveCandidates(db, entries);
        return inspectCreators(db);
      },
      { priority: "P2", label: "creator-discovery" },
    );
  }

  creatorActivity(since: number, live?: LiveSync) {
    this.assertRunning();
    return this.readPool!.creatorActivity(since, live);
  }

  creatorDiagnostics() {
    this.assertRunning();
    return this.readMetadata(sourceDiagnostics);
  }

  creatorReviews() {
    this.assertRunning();
    return this.readMetadata(reviewInbox);
  }

  creatorTasks(live?: Parameters<typeof taskList>[1]) {
    this.assertRunning();
    return this.readMetadata(db => taskList(db,live));
  }

  enqueueCreatorTasks(input: Record<string, unknown>) {
    this.assertRunning();
    return this.writer!.execute((db) => enqueue(db, input), { priority: "P1", label: "enqueue-creators" });
  }

  changeCreatorTask(id: number, action: "pause" | "resume" | "cancel", wholeBatch=false) {
    this.assertRunning();
    return this.writer!.execute((db) => changeTask(db, id, action,wholeBatch), { priority: "P0", label: "change-creator-task" });
  }

  retryCreatorConversions(ids: unknown[]) {
    this.assertRunning();
    if (!ids.length || !ids.every(Number.isSafeInteger)) throw new CreatorInputError("请选择失败的转换任务");
    return this.writer!.execute(db => db.prepare(`UPDATE creator_tasks SET state='queued',updated=?,detail=''
      WHERE kind='convert' AND state='failed' AND id IN (SELECT value FROM json_each(?))`).run(Date.now(),JSON.stringify(ids)).changes,
      {priority:"P1",label:"retry-creator-conversions"});
  }

  takeCreatorTask(onlyConversion = false, busyProviders?: ReadonlySet<string>) {
    this.assertRunning();
    return this.writer!.execute((db) => takeTask(db, onlyConversion, busyProviders), {
      priority: "P2",
      label: "take-creator-task",
    });
  }

  peekQueuedSyncCreators(provider?: Provider, limit = 15) {
    this.assertRunning();
    return this.readMetadata(
      (db) => {
        const rows = (provider
          ? db
              .prepare(
                `SELECT target FROM creator_tasks
                 WHERE kind='sync' AND state='queued' AND json_extract(options,'$.probeRound') IS NULL
                   AND (json_extract(options,'$.provider') IS NULL OR json_extract(options,'$.provider')=?)
                 ORDER BY id`,
              )
              .all(provider)
          : db
              .prepare(
                `SELECT target FROM creator_tasks
                 WHERE kind='sync' AND state='queued' AND json_extract(options,'$.probeRound') IS NULL
                 ORDER BY id`,
              )
              .all()) as Array<{ target: string }>;
        const picked: string[] = [];
        for (const row of rows) {
          if (provider && effectiveSyncProvider(db, row.target) !== provider) continue;
          picked.push(row.target);
          if (picked.length >= limit) break;
        }
        return picked;
      });
  }

  peekQueuedSyncTasks(provider: Provider, limit = 500) {
    this.assertRunning();
    return this.readMetadata((db) => {
      const rows = db
        .prepare(
          `SELECT id, target, coalesce(json_extract(options,'$.scheduled'),0) AS scheduled,
                  json_extract(options,'$.batch') AS batch
           FROM creator_tasks
           WHERE kind='sync' AND state='queued'
             AND coalesce(json_extract(options,'$.full'),0)<>1
             AND json_extract(options,'$.probeRound') IS NULL
             AND (json_extract(options,'$.afterTaskId') IS NULL OR NOT EXISTS (
               SELECT 1 FROM creator_tasks prior WHERE prior.state IN ('queued','running')
                 AND prior.id <= json_extract(creator_tasks.options,'$.afterTaskId')
             ))
             AND (json_extract(options,'$.provider') IS NULL OR json_extract(options,'$.provider')=?)
           ORDER BY id`,
        )
        .all(provider) as Array<{ id: number; target: string; scheduled: number; batch: string | null }>;
      const picked: Array<{ id: number; creatorId: string; scheduled: boolean; batch: string | null }> = [];
      for (const row of rows) {
        if (effectiveSyncProvider(db, row.target) !== provider) continue;
        picked.push({
          id: row.id,
          creatorId: row.target,
          scheduled: Boolean(row.scheduled),
          batch: row.batch,
        });
        if (picked.length >= limit) break;
      }
      return picked;
    });
  }

  async completeZeroUpdateSyncBatch(items: readonly ZeroUpdateSyncItem[]): Promise<number[]> {
    this.assertRunning();
    const completed: number[] = [];
    const CHUNK = 200;
    for (let offset = 0; offset < items.length; offset += CHUNK) {
      const slice = items.slice(offset, offset + CHUNK);
      const res = await this.writer!.execute(
        (db) => {
          const outcome = completeZeroUpdateBatch(db, slice);
          if (outcome.scheduleChanged) this.bumpMetaCounter(db, "content_revision");
          return outcome;
        },
        { priority: "P1", estimatedItems: slice.length, label: "creator-zero-update-batch" },
      );
      if (res.completedTaskIds.length > 0) this.invalidateCreatorsCache();
      completed.push(...res.completedTaskIds);
    }
    return completed;
  }

  creatorEffectiveProvider(creatorId: string) {
    this.assertRunning();
    return this.readMetadataQuick((db) => effectiveSyncProvider(db, creatorId));
  }

  finishCreatorTask(id: number, state: "failed" | "completed", detail: string) {
    this.assertRunning();
    return this.writer!.execute((db) => finishTask(db, id, state, detail), {
      priority: "P1",
      label: "finish-creator-task",
    });
  }

  creatorSettings(patch?: unknown) {
    this.assertRunning();
    if (patch === undefined) return this.readMetadata(syncSettings);
    return this.writer!.execute((db) => {
      const updated = updateSyncSettings(db, patch);
      invalidateQueuedSyncProviders(db);
      this.bumpMetaCounter(db, "content_revision");
      return updated;
    }, {
      priority: "P1",
      label: "creator-settings",
    }).then((updated) => {
      this.invalidateCreatorsCache();
      return updated;
    });
  }

  enqueueScheduledCreators(now: number) {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        if (db.prepare("SELECT 1 FROM creator_watches LIMIT 1").get()) scanFolders(db, true);
        const policy = syncPolicy(db);
        if (!policy.enabled) return 0;
        if (!policy.catchUp)
          db.prepare("UPDATE creator_schedule SET due=?+hours*3600000 WHERE due<?").run(now, this.mountedAt);
        const window = db.prepare("SELECT start,end FROM creator_sync_window WHERE id=1").get() as
          { start: number; end: number } | undefined;
        if (window && window.start !== window.end) {
          const hour = new Date(now).getHours();
          const { start, end } = window;
          if (start < end ? hour < start || hour >= end : hour >= end && hour < start) return 0;
        }
        // One scheduler pass owns one durable batch, including due retries.
        db.prepare(`UPDATE creator_schedule SET due=?+hours*3600000 WHERE due<=? AND creator_id IN
          (SELECT target FROM creator_tasks WHERE kind='sync' AND state='queued')`).run(now, now);
        const rows = db.prepare(`SELECT c.id,c.name,t.id AS retry,j.plan IS NOT NULL AS saved
          FROM creator_schedule s JOIN creators c ON c.id=s.creator_id
          LEFT JOIN creator_sync_jobs j ON j.creator_id=c.id
          LEFT JOIN creator_tasks t ON t.kind='sync' AND t.target=c.id AND t.state IN ('queued','running','paused','failed')
          WHERE c.subscribed=1 AND s.due<=? AND (
            (t.id IS NULL AND (j.plan IS NULL OR json_extract(j.plan,'$.automatic')=1))
            OR (t.state='failed' AND (j.plan IS NULL OR json_extract(j.plan,'$.taskId')=t.id)))
          ORDER BY s.due,c.id`).all(now) as {id:string;name:string;retry:number|null;saved:number}[];
        if (!rows.length) return 0;
        const batch = randomUUID();
        const insert = db.prepare("INSERT INTO creator_tasks(kind,target,title,options,updated) VALUES ('sync',?,?,?,?)");
        const retry = db.prepare("UPDATE creator_tasks SET state='queued',detail='',updated=?,options=json_patch(json_remove(options,'$.added','$.scope','$.provider'),?) WHERE id=?");
        const bind = db.prepare("UPDATE creator_sync_jobs SET plan=json_set(plan,'$.taskId',?) WHERE creator_id=?");
        const advance = db.prepare("UPDATE creator_schedule SET due=?+hours*3600000 WHERE creator_id=?");
        for (const [i,row] of rows.entries()) {
          const provider = effectiveSyncProvider(db, row.id);
          const options = JSON.stringify({
            batch, scheduled:true, batchCount:rows.length, position:i+1,
            ...(provider ? { provider } : {}),
          });
          if (row.retry) retry.run(now,options,row.retry);
          else {
            const task = insert.run(row.id,row.name,options,now);
            if (row.saved) bind.run(task.lastInsertRowid,row.id);
          }
          advance.run(now,row.id);
        }
        return rows.length;
      }, {priority:"P2",label:"creator-schedule-batch"}).then((count) => {
        if (count > 0) this.invalidateCreatorsCache();
        return count;
      });
  }

  changeSyncBatch(batch: string, action: "resume" | "cancel" | "pause", provider?: string) {
    this.assertRunning();
    return this.writer!.execute(db => {
      const where = "kind='sync' AND json_extract(options,'$.batch')=?";
      if (action === "cancel") {
        const ids = db.prepare(`UPDATE creator_tasks SET state='cancelled',updated=?,detail='',
          options=json_remove(options,'$.heldBy','$.blockedProvider','$.schedulerHeld','$.retryAt','$.retryAfter','$.retryRound','$.retryLimit','$.probeRound')
          WHERE ${where} AND state IN ('queued','running','paused') RETURNING id`).pluck().all(Date.now(),batch) as number[];
        db.prepare(`DELETE FROM creator_sync_jobs WHERE json_extract(plan,'$.taskId') IN
          (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
        return ids;
      }
      if (action === "pause") {
        if (!provider) throw new CreatorInputError("请选择来源");
        db.prepare(`UPDATE creator_tasks SET options=json_remove(options,'$.retryAt'),updated=?,detail='已手动暂停'
          WHERE ${where} AND state='paused' AND json_extract(options,'$.blockedProvider')=?`).run(Date.now(),batch,provider);
      } else if (provider) {
        resumeSource(db,batch,provider,Date.now());
      } else {
        db.prepare(`UPDATE creator_tasks SET state='queued',detail='',updated=? WHERE ${where} AND state='failed'`).run(Date.now(),batch);
      }
      return [];
    }, {priority:"P0",label:"change-sync-batch"});
  }

  // Manual holds have no deadline and survive restarts.
  resumeDueSources(now: number) {
    this.assertRunning();
    return this.writer!.execute(db => {
      const groups = db.prepare(`SELECT json_extract(options,'$.batch') batch,json_extract(options,'$.blockedProvider') provider,
        min(json_extract(options,'$.retryAt')) deadline FROM creator_tasks
        WHERE kind='sync' AND state='paused' AND json_extract(options,'$.retryAt') IS NOT NULL
        AND (? OR coalesce(json_extract(options,'$.scheduled'),0)=0) GROUP BY batch,provider ORDER BY deadline`)
        .all(Number(syncPolicy(db).enabled)) as {batch:string;provider:string;deadline:number}[];
      for (const group of groups) {
        if (group.deadline > now) return group.deadline;
        resumeSource(db,group.batch,group.provider,now);
      }
      return null;
    }, {priority:"P1",label:"resume-sync-sources"});
  }

  pauseSyncProvider(batch: string, provider: Provider, detail: string, failedIds: number[],
    retry?: {at:number; after:number; round:number}) {
    this.assertRunning();
    return this.writer!.execute(db => {
      const rows = db.prepare(`SELECT id,target,state FROM creator_tasks WHERE kind='sync'
        AND (state='queued' OR (state='failed' AND id IN (SELECT value FROM json_each(?))))
        AND json_extract(options,'$.batch')=?`).all(JSON.stringify(failedIds),batch) as Pick<CreatorTask,"id"|"target"|"state">[];
      const hold = JSON.stringify({blockedProvider:provider,retryAt:retry?.at,retryAfter:retry?.after,
        retryRound:retry?.round,retryLimit:syncPolicy(db).downloads});
      const pause = db.prepare(`UPDATE creator_tasks SET state='paused',detail=?,updated=?,
        options=json_patch(options,?) WHERE id=?`);
      const now = Date.now();
      for (const row of rows) {
        if (row.state==="failed" || effectiveSyncProvider(db,row.target)===provider) pause.run(detail,now,hold,row.id);
      }
    }, {priority:"P0",label:"pause-sync-provider"});
  }

  pendingSource(id:string,provider:string,tag:string) {
    return this.readMetadataQuick(db=>db.prepare(`SELECT provider,tag FROM creator_source_health
      WHERE creator_id=? AND provider=? AND tag=? AND (state='temporary' OR (state IS NULL AND failures>0))`)
      .get(id,provider,tag) as {provider:Provider;tag:string}|undefined);
  }

  recordCreatorSources(id:string, checks:SourceCheck[], rechecking=false) {
    this.assertRunning();
    return this.writer!.execute(db=>recordChecks(db,id,checks,rechecking), {priority:"P2",label:"creator-source-health"});
  }

  recordCreatorSchedule(id: string, error: string | null) {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        if (
          db
            .prepare("UPDATE creator_schedule SET last_error=? WHERE creator_id=? AND last_error IS NOT ?")
            .run(error, id, error).changes
        ) {
          this.bumpMetaCounter(db, "content_revision");
          return true;
        }
        return false;
      },
      { priority: "P2", label: "creator-schedule-status" },
    ).then((changed) => {
      if (changed) this.invalidateCreatorsCache();
    });
  }

  creatorSyncBinding(id: string, full: boolean, opts?: { includeKnown?: boolean }) {
    this.assertRunning();
    return this.readMetadata((db) => readSyncBinding(db, id, full, false, opts));
  }

  readFeedPrefetchCandidates(provider: Provider, creatorIds: readonly string[]) {
    this.assertRunning();
    return this.readMetadata((db) => readFeedPrefetchCandidates(db, provider, creatorIds));
  }

  readKnownPixivArtworkIds(creatorId: string, full = false) {
    this.assertRunning();
    return this.readMetadata((db) => readKnownPixivArtworkIds(db, creatorId, full));
  }

  creatorSyncStatus(id: string) {
    this.assertRunning();
    return this.readMetadataQuick((db) => {
      const task = db.prepare(`SELECT id, state, detail FROM creator_tasks WHERE kind='sync' AND target=?
        AND state IN ('queued','running','paused','failed')`).get(id) as Pick<CreatorTask, "id" | "state" | "detail"> | undefined;
      return { plan: savedSync(db, id), task };
    });
  }

  getCreatorSync(id: string) {
    this.assertRunning();
    return this.readMetadataQuick((db) => savedSync(db, id));
  }

  creatorScan(id: string, key: string) {
    this.assertRunning();
    return this.readMetadataQuick(db => readScan(db,id,key));
  }

  appendCreatorScan(id: string, key: string, state: ScanState, posts: Post[]) {
    this.assertRunning();
    return this.writer!.execute(db => appendScan(db,id,key,state,posts), {priority:"P1", label:"creator-scan-page"});
  }

  appendCreatorScanBatch(id: string, key: string, state: ScanState, pages: ReadonlyArray<{ page: number; posts: Post[] }>) {
    this.assertRunning();
    return this.writer!.execute(db => appendScanBatch(db, id, key, state, pages), { priority: "P1", label: "creator-scan-batch" });
  }

  planCreatorSync(
    id: string,
    full: boolean,
    started: string,
    binding: ReturnType<typeof readSyncBinding> & { failedSources?: Provider[]; maxPostIds?: Record<string, string>; postCounts?: Record<string, number> },
    scanned: number,
    automatic = false,
    taskId?: number,
  ) {
    this.assertRunning();
    return this.writer!.execute((db) => planPosts(db, id, full, started, binding, scanned, automatic, taskId), {
      priority: "P1",
      label: "creator-sync-plan",
    }).then((plan) => {
      this.invalidateCreatorsCache();
      return plan;
    });
  }

  async indexCreatorOriginals(id: string, signal: AbortSignal) {
    this.assertRunning();
    signal.throwIfAborted();
    const pending = await this.readPool!.pendingCreatorOriginals(id);
    signal.throwIfAborted();
    if (pending.length === 0) return;

    const FLUSH_SIZE = 50;
    const workers = Math.min(12, Math.max(4, availableParallelism() - 1), pending.length);
    const buffer: Array<{ id: number; blob: number; md5: string; image?: ImageVersion }> = [];
    let flushChain = Promise.resolve();
    const scheduleFlush = (force = false) => {
      if (!force && buffer.length < FLUSH_SIZE) return;
      if (buffer.length === 0) return;
      const batch = buffer.splice(0, buffer.length);
      flushChain = flushChain.then(async () => {
        if (workerError) return;
        this.assertRunning();
        await this.writer!.execute((db) => {
          const check = db.prepare("SELECT 1 FROM assets WHERE rowid_pk=? AND blob_id=? AND is_deleted=0");
          for (const item of batch) {
            if (check.get(item.id, item.blob)) {
              indexImage(db, item.id, item.blob, item.md5, item.image);
            }
          }
        }, { priority: "P2", estimatedItems: batch.length, label: "creator-index-original-batch" });
      }).catch((error: unknown) => { workerError ??= error; });
    };

    let cursor = 0;
    let workerError: unknown = null;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < pending.length && !workerError) {
          try {
            signal.throwIfAborted();
          } catch (err) {
            workerError = err;
            break;
          }
          const row = pending[cursor++];
          await this.yieldToCreatorBrowsing(signal);
          if (workerError || signal.aborted) { workerError ??= signal.reason; break; }
          const source = await this.openMediaStream({ assetUid: row.uid, role: "admin", kind: "original" }).catch(() => null);
          if (!source) continue;
          try {
            if (source.contentHash !== row.hash) continue;
            const fingerprint = await fingerprintOriginal(source.stream as ReadStream, source.size).catch(() => null);
            if (!fingerprint) continue;
            buffer.push({ id: row.id, blob: row.blob, md5: fingerprint.md5, image: fingerprint.image });
            scheduleFlush(false);
          } finally {
            source.stream.destroy();
            source.release();
          }
        }
      }),
    );
    scheduleFlush(true);
    await flushChain;
    if (workerError) throw workerError;
  }

  findKnownCreatorSyncItems(creatorId: string, keys: readonly string[], md5s: readonly string[], full = false) {
    this.assertRunning();
    return this.readPool!.findKnownSyncItems(creatorId, keys, md5s, full);
  }

  async findCreatorPerceptualMatch(
    creatorId: string,
    image: ImageVersion,
    key: string,
    filePath: string,
  ): Promise<{ matchId: number; uid: string; version: string; upgrade: boolean } | null> {
    this.assertRunning();
    const match = await this.readMetadata(
      (db) => findVersion(db, creatorId, image, key));
    if (!match) return null;
    const source = await this.openMediaStream({ assetUid: match.uid, role: "admin", kind: "original" });
    try {
      if (source.contentHash !== match.version || !(await verifyVersion(source.stream as ReadStream, filePath))) return null;
    } finally {
      source.stream.destroy();
      source.release();
    }
    return { matchId: match.id, uid: match.uid, version: match.version, upgrade: match.upgrade };
  }

  prepareSyncObject(input: {
    sourcePath: string;
    precomputedSha256?: string;
    precomputedSize?: number;
    moveSource?: boolean;
    skipPerFileFsync?: boolean;
  }): Promise<PreparedSyncObject> {
    this.assertRunning();
    return this.objectStore!.prepareSyncObject(input);
  }

  commitCreatorSyncBatch(plan: SyncPlan, entries: CreatorSyncBatchEntry[]): Promise<CreatorSyncBatchResult> {
    this.assertRunning();
    return this.objectStore!.commitCreatorSyncBatch(plan, entries).then((result) => {
      if (result.upgraded > 0) {
        const upgradedUids = entries.flatMap((entry) => (entry.kind === "upgrade" ? [entry.upgrade.uid] : []));
        this.invalidateThumbnailAssets(upgradedUids);
      }
      if (result.imported > 0 || result.reused > 0 || result.upgraded > 0) {
        this.invalidateCreatorsCache();
      }
      return result;
    });
  }

  async matchCreatorImage(plan: SyncPlan, key: string, md5: string, file?: {path:string;image?:ImageVersion}) {
    this.assertRunning();
    const result = await this.writer!.execute(db => {
      const same = db.prepare(`SELECT s.asset_id FROM creator_image_signatures s
        JOIN assets a ON a.rowid_pk=s.asset_id AND a.blob_id=s.blob_id JOIN asset_creators ac ON ac.asset_id=s.asset_id
        WHERE ac.creator_id=? AND s.md5=? AND a.is_deleted=0 LIMIT 1`).pluck().get(plan.creatorId,md5);
      const reused = reuseSyncItem(db,plan,md5,typeof same === "number" ? same : undefined);
      const match = !reused && file?.image ? findVersion(db,plan.creatorId,file.image,key) : undefined;
      return {reused,match};
    }, {priority:"P1",label:"creator-image-match"});
    const {match} = result;
    if (!match || !file) return {reused:result.reused};
    const source = await this.openMediaStream({assetUid:match.uid,role:"admin",kind:"original"});
    try {
      if (source.contentHash!==match.version || !await verifyVersion(source.stream as ReadStream,file.path)) return {reused:false};
    } finally { source.stream.destroy();source.release(); }
    if (match.upgrade) return {upgrade:{uid:match.uid,version:match.version},reused:false};
    const reused = await this.writer!.execute(db=>{
      if (!db.prepare(`SELECT 1 FROM assets a JOIN blobs b ON b.id=a.blob_id JOIN asset_creators ac ON ac.asset_id=a.rowid_pk
        WHERE a.rowid_pk=? AND a.is_deleted=0 AND b.content_hash=? AND ac.creator_id=?`).get(match.id,match.version,plan.creatorId))
        throw new Error("关联原件已变化");
      return reuseSyncItem(db,plan,md5,match.id);
    }, {priority:"P1",label:"creator-version-link"});
    return {reused};
  }

  hasCreatorSyncItem(key: string, md5: string, creatorId: string) {
    this.assertRunning();
    return this.readMetadataQuick(
      (db) => Boolean(db.prepare(`SELECT 1 FROM creator_sync_items WHERE source_key=? OR md5=?
        UNION ALL SELECT 1 FROM creator_image_signatures s JOIN assets a ON a.rowid_pk=s.asset_id AND a.blob_id=s.blob_id
        JOIN asset_creators ac ON ac.asset_id=s.asset_id WHERE s.md5=? AND ac.creator_id=? AND a.is_deleted=0 LIMIT 1`)
        .get(key,md5,md5,creatorId)));
  }


  saveCreatorSync(plan: SyncPlan, action: "checkpoint" | "finish" | "discard") {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        if (action === "discard") {
          db.prepare("DELETE FROM creator_sync_jobs WHERE creator_id=?").run(plan.creatorId);
          db.prepare("DELETE FROM creator_scan WHERE creator_id=?").run(plan.creatorId);
        }
        else checkpointSync(db, plan, action === "finish");
      },
      { priority: "P1", label: "creator-sync-progress" },
    ).then(() => {
      if (action === "finish" || action === "discard") this.invalidateCreatorsCache();
    });
  }

  private browseUntil = 0;

  // Let a burst of creator navigation finish before launching more disk-heavy work.
  prioritizeCreatorBrowsing() {
    this.browseUntil = performance.now() + 3000;
  }

  async yieldToCreatorBrowsing(signal?: AbortSignal) {
    while (this.lifecycleState === "RUNNING" && !signal?.aborted && performance.now() < this.browseUntil) {
      await new Promise(resolve => setTimeout(resolve, Math.min(250, this.browseUntil - performance.now())));
    }
  }

  async searchAssets(query: VaultSearchQuery): Promise<VaultPage<VaultAssetSummary>> {
    this.assertRunning();
    const revision = this.contentRevision;
    const pool = this.readPool!;
    if (query.terms?.length || query.excludedTerms?.length) await this.indexTextNotes();
    const page = await pool.searchAssets(query);
    if (pool === this.readPool && revision === this.contentRevision && !query.isDeleted) {
      // The search already joined the blob. Avoid a second disk seek for every visible thumbnail.
      for (const asset of page.items) {
        if (!asset.is_deleted) this.setThumbnailAsset(asset);
      }
    }
    return page;
  }

  async getAssetDetail(assetUid: string): Promise<Record<string, unknown> | null> {
    this.assertRunning();
    return this.readPool!.getAssetDetail(assetUid);
  }

  async getPendingPhashItems(afterId: string | null, limit: number): Promise<VaultPage<SimilaritySourceItem>> {
    this.assertRunning();
    const page = await this.readPool!.getPendingPhashItems(afterId, limit, VAULT_PHASH_ALGO_VERSION, [
      ...IMAGE_EXTENSIONS,
    ]);
    return { ...page, items: page.items.map(({ isDeleted, ...item }) => ({ ...item, isDeleted: Boolean(isDeleted) })) };
  }

  async scanAnchor(id: string, threshold: number) {
    this.assertRunning();
    return this.readPool!.scanAnchor(id, threshold, VAULT_PHASH_ALGO_VERSION);
  }

  async getCachedPhashes(itemIds: readonly string[]): Promise<Map<string, SimilarityCachedPhash>> {
    this.assertRunning();
    return this.readPool!.getCachedPhashes(itemIds, VAULT_PHASH_ALGO_VERSION);
  }

  async saveCachedPhashes(entries: readonly SimilarityCachedPhash[]): Promise<void> {
    this.assertRunning();
    if (entries.length === 0) return;
    for (let offset = 0; offset < entries.length; offset += VaultWriterGateway.MAX_ITEMS_PER_TX) {
      const batch = entries.slice(offset, offset + VaultWriterGateway.MAX_ITEMS_PER_TX);
      await this.writer!.execute(
        (db) => {
          const saveValid = db.prepare(`
            UPDATE blobs
            SET phash_version = ?, phash_hi = ?, phash_lo = ?
            WHERE content_hash = ?
              AND (phash_version <> ? OR phash_hi IS NULL OR phash_lo IS NULL)
          `);
          const saveFailed = db.prepare(`
            UPDATE blobs
            SET phash_version = ?, phash_hi = NULL, phash_lo = NULL
            WHERE content_hash = ?
              AND phash_version <> ?
          `);
          for (const entry of batch) {
            if (!entry.contentHash) continue;
            if (entry.failed) {
              saveFailed.run(VAULT_PHASH_ALGO_VERSION, entry.contentHash, VAULT_PHASH_ALGO_VERSION);
            } else {
              saveValid.run(
                VAULT_PHASH_ALGO_VERSION,
                entry.hashHi >>> 0,
                entry.hashLo >>> 0,
                entry.contentHash,
                VAULT_PHASH_ALGO_VERSION,
              );
            }
          }
        },
        { priority: "P2", estimatedItems: batch.length, label: "save-phash-batch" },
      );
    }
  }

  async refreshQueryIndex() {
    this.assertRunning();
    return this.readPool!.refreshIndex();
  }

  private readonly folderReads = new Map<"full" | "structure", {
    revision: string;
    result: Promise<Array<Record<string, unknown>>>;
  }>();
  getFolderStructureRevision(): string {
    this.assertRunning();
    return String(this.writer!.getFolderRevision() ?? "0");
  }

  getTagsRevision(): string {
    this.assertRunning();
    return String(this.writer!.getTagsRevision() ?? "0");
  }

  getTreeRevision() {
    return `${this.writer!.getFolderRevision()}:${this.contentRevision}`;
  }

  async getFolderTree(mode: "full" | "structure" = "full"): Promise<Array<Record<string, unknown>>> {
    this.assertRunning();
    const revision = mode === "structure" ? this.getFolderStructureRevision() : this.getTreeRevision();
    const cached = this.folderReads.get(mode);
    if (cached?.revision === revision) return cached.result;
    const result = this.readPool!.getFolderTree(mode);
    this.folderReads.set(mode, { revision, result });
    try {
      return await result;
    } catch (error) {
      if (this.folderReads.get(mode)?.result === result) this.folderReads.delete(mode);
      throw error;
    }
  }

  getFolderCovers(ids: string[], root: string | null) {
    this.assertRunning();
    return this.readPool!.getFolderCovers(ids, root);
  }

  async getAssetStatusInfo(
    assetUid: string,
    opts: {
      role: "admin" | "guest" | "share";
      rootFolderUid?: string | null;
      targetKind?: import("./internal/media-access.js").ShareTargetKind;
      guestUnauthorized?: boolean;
    },
  ): Promise<{ status: "ok"; ext: string } | { status: "forbidden" } | { status: "not_found" }> {
    this.assertRunning();
    if (opts.guestUnauthorized) return { status: "forbidden" };
    if (opts.role === "admin") {
      const cached = this.thumbnailAssets.get(assetUid);
      if (cached) return { status: "ok", ext: String(cached.ext ?? "") };
      const row = await this.readMetadataQuick(
        (db) => db.prepare("SELECT ext FROM assets WHERE uid = ?").get(assetUid) as { ext: string } | undefined,
      );
      return row ? { status: "ok", ext: String(row.ext ?? "") } : { status: "not_found" };
    }
    if (!opts.rootFolderUid) return { status: "forbidden" };
    const access = await this.checkMediaAccess({
      assetUid,
      rootFolderUid: opts.rootFolderUid,
      targetKind: opts.targetKind,
      now: Date.now(),
    });
    if (!access.allowed) {
      return { status: "forbidden" };
    }
    return { status: "ok", ext: String(access.asset?.ext ?? "") };
  }
  private resetReadCaches(): void {
    this.indexedNotesRevision = undefined;
    this.designWorker.close();
    this.folderReads.clear();
    this.statsLoadingPromise = null;
    this.tagsCache = null;
    this.tagsLoadingPromise = null;
    this.shapeCountsCacheRev = "";
    this.shapeCountsCache.clear();
    this.shapeCountsInFlight.clear();
    this.tagGroupsCache = null;
    this.tagGroupsLoadingPromise = null;
    this.thumbnailAssets.clear();
    this.avatarBlobCache.clear();
    this.invalidateCreatorsCache();
  }

  getContentRevision(): string {
    this.assertRunning();
    return this.contentRevision;
  }

  getCachedStats(): { total: number; trash: number; blobs: number; contentRevision: string } | null {
    this.assertRunning();
    const stats = this.writer!.getLibraryStats();
    return stats && { ...stats, contentRevision: this.contentRevision };
  }

  async countStats(): Promise<{ total: number; trash: number; blobs: number; contentRevision: string }> {
    const stats = this.getCachedStats();
    if (stats) return stats;
    if (this.statsLoadingPromise) return this.statsLoadingPromise;
    const writer = this.writer!;
    const promise = this.readPool!.statsBaseline(120_000)
      .then(async (baseline) => {
        if (baseline) {
          await writer.execute(
            (db) => {
              db.prepare(
                `UPDATE library_stats SET total=total+@total, trash=trash+@trash,
            blobs=blobs+@blobs, ready=1 WHERE id=1 AND ready=0`,
              ).run(baseline);
            },
            { priority: "P2", label: "publish-library-stats" },
          );
        }
        if (writer !== this.writer) throw new VaultUnavailableError("Vault changed during statistics scan");
        const current = this.getCachedStats();
        if (!current) throw new VaultUnavailableError("Library statistics unavailable");
        return current;
      })
      .finally(() => {
        if (this.statsLoadingPromise === promise) this.statsLoadingPromise = null;
      });
    this.statsLoadingPromise = promise;
    return promise;
  }

  async listCatalogPage(query: VaultCatalogPageQuery = {}): Promise<VaultPage<VaultCatalogEntry>> {
    this.assertRunning();
    return this.readPool!.listCatalogPage(query, 30_000);
  }

  getTagCount() {
    this.assertRunning();
    return this.writer!.getTagCount();
  }

  private async seedTagUsage(rows: Array<{ id: number; count: number }>, revision: string) {
    const writer = this.writer!;
    const limit = VaultWriterGateway.MAX_ITEMS_PER_TX;
    for (let offset = 0; offset === 0 || offset < rows.length; offset += limit) {
      if (writer !== this.writer || revision !== this.contentRevision || this.lifecycleState !== "RUNNING") return;
      const batch = rows.slice(offset, offset + limit);
      await writer.execute(
        (db) => {
          if (writer.getCommittedContentRev() !== revision) return;
          const insert = db.prepare("INSERT OR IGNORE INTO tag_usage(tag_id,n) VALUES(?,?)");
          for (const row of batch) insert.run(row.id, row.count);
          if (offset + limit >= rows.length) db.exec("UPDATE library_stats SET tags_ready=1");
        },
        { priority: "P2", estimatedItems: batch.length, label: "seed-tag-usage" },
      );
      if (offset + limit < rows.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  countTaggedItems() {
    this.assertRunning();
    return this.readPool!.countTaggedItems();
  }

  async listTags(): Promise<Array<{ id: number; name: string; count: number }>> {
    this.assertRunning();
    const tagsRev = this.getTagsRevision();
    const contentRev = this.contentRevision;
    if (this.tagsCache && this.tagsCache.tagsRevision === tagsRev) {
      return this.tagsCache.tags;
    }
    if (this.tagsLoadingPromise && this.tagsLoadingPromise.tagsRevision === tagsRev) {
      return this.tagsLoadingPromise.promise;
    }
    const pool = this.readPool!;
    const needsSeed = this.getTagCount() === undefined;
    const promise = pool
      .listTags(needsSeed ? 120_000 : 30_000)
      .then((rows) => {
        const tags = needsSeed ? rows.filter((row) => row.count > 0) : rows;
        if (pool === this.readPool && this.getTagsRevision() === tagsRev) {
          if (needsSeed)
            void this.seedTagUsage(rows, contentRev).catch((error) => console.warn("Tag statistics backfill deferred", error));
          this.tagsCache = { tagsRevision: tagsRev, tags };
        }
        return tags;
      })
      .finally(() => {
        if (this.tagsLoadingPromise?.promise === promise) {
          this.tagsLoadingPromise = null;
        }
      });
    this.tagsLoadingPromise = { tagsRevision: tagsRev, promise };
    return promise;
  }

  countSharedAssets(kind: "file" | "creator", id: string) {
    return this.readMetadataQuick(db => db.prepare(kind === "file"
      ? "SELECT count(*) FROM assets WHERE uid=? AND is_deleted=0"
      : `SELECT count(*) FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
         WHERE ac.creator_id=? AND a.is_deleted=0`).pluck().get(id) as number);
  }

  getShareById(id: string) {
    return this.readMetadataQuick(db => db.prepare(`SELECT s.id,s.name,s.status,s.revoked_at,s.expires_at,
      s.session_version,s.root_folder_uid,s.target_kind,s.allow_original_download FROM share_targets s WHERE s.id=? AND s.target_name IS NOT NULL`)
      .get(id) as Record<string, unknown> | undefined);
  }

  checkMediaAccess(req: Parameters<typeof resolveMediaAccess>[1]) {
    this.assertRunning();
    // Unscoped lookups use the indexed metadata connection. Recursive scope checks stay off the main thread.
    if (!req.rootFolderUid && !req.shareTokenHash) return this.readMetadataQuick(db => resolveMediaAccess(db, req));
    return this.readPool!.resolveMediaAccess(req);
  }

  async listShares(): Promise<Array<Record<string, unknown>>> {
    this.assertRunning();
    return this.readPool!.listShares();
  }

  async getShareByTokenHash(tokenHash: string): Promise<Record<string, unknown> | null> {
    this.assertRunning();
    return this.readPool!.getShareByTokenHash(tokenHash, Date.now());
  }

  getShapeCountsRevision(): string {
    this.assertRunning();
    return `${this.getTreeRevision()}:${this.creatorsCacheVersion}`;
  }

  async getShapeCounts(
    opts?: Pick<
      VaultSearchQuery,
      "assetUid" | "folderRootUid" | "folderUid" | "includeSubfolders" | "isDeleted" | "creatorIds" | "creatorScope" | "creatorGroup"
    >,
  ): Promise<Record<string, number>> {
    this.assertRunning();
    const revision = this.getShapeCountsRevision();
    if (revision !== this.shapeCountsCacheRev) {
      this.shapeCountsCache.clear();
      this.shapeCountsCacheRev = revision;
    }
    const creatorIds = opts?.creatorIds?.length ? [...opts.creatorIds].sort() : undefined;
    const key = JSON.stringify({
      revision,
      assetUid: opts?.assetUid ?? null,
      folderRootUid: opts?.folderRootUid ?? null,
      folderUid: opts?.folderUid ?? null,
      includeSubfolders: Boolean(opts?.includeSubfolders),
      isDeleted: Boolean(opts?.isDeleted),
      creatorIds: creatorIds ?? null,
      creatorScope: opts?.creatorScope ?? null,
      creatorGroup: opts?.creatorGroup ?? null,
    });
    const hit = this.shapeCountsCache.get(key);
    if (hit) {
      this.shapeCountsCache.delete(key);
      this.shapeCountsCache.set(key, hit);
      return { ...hit };
    }
    const existing = this.shapeCountsInFlight.get(key);
    if (existing) {
      return { ...(await existing) };
    }
    const pool = this.readPool!;
    const promise = pool
      .getShapeCounts(opts)
      .then((counts) => {
        if (
          pool === this.readPool &&
          this.lifecycleState === "RUNNING" &&
          this.getShapeCountsRevision() === revision
        ) {
          this.shapeCountsCache.delete(key);
          if (this.shapeCountsCache.size >= VaultApplicationService.SHAPE_COUNTS_CACHE_MAX) {
            const oldest = this.shapeCountsCache.keys().next().value;
            if (oldest !== undefined) this.shapeCountsCache.delete(oldest);
          }
          this.shapeCountsCache.set(key, { ...counts });
        }
        return counts;
      })
      .finally(() => {
        if (this.shapeCountsInFlight.get(key) === promise) {
          this.shapeCountsInFlight.delete(key);
        }
      });
    this.shapeCountsInFlight.set(key, promise);
    return { ...(await promise) };
  }

  async listTagGroups(): Promise<
    Array<{ id: string; name: string; color: string | null; order_index: number; tags: string[] }>
  > {
    this.assertRunning();
    const tagsRev = this.getTagsRevision();
    if (this.tagGroupsCache && this.tagGroupsCache.tagsRevision === tagsRev) {
      return this.tagGroupsCache.groups;
    }
    if (this.tagGroupsLoadingPromise && this.tagGroupsLoadingPromise.tagsRevision === tagsRev) {
      return this.tagGroupsLoadingPromise.promise;
    }
    const pool = this.readPool!;
    const promise = pool
      .listTagGroups()
      .then((groups) => {
        if (pool === this.readPool && this.getTagsRevision() === tagsRev) {
          this.tagGroupsCache = { tagsRevision: tagsRev, groups };
        }
        return groups;
      })
      .finally(() => {
        if (this.tagGroupsLoadingPromise?.promise === promise) {
          this.tagGroupsLoadingPromise = null;
        }
      });
    this.tagGroupsLoadingPromise = { tagsRevision: tagsRev, promise };
    return promise;
  }

  async countPendingGcBlobs(): Promise<{ count: number; totalBytes: number }> {
    this.assertRunning();
    const now = Date.now();
    return this.writer!.execute(
      (db) => {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS totalBytes
             FROM blobs
             WHERE gc_state IN ('pending_gc', 'deleting') AND gc_next_retry_at <= ?`,
          )
          .get(now) as { count: number; totalBytes: number } | undefined;
        return {
          count: Number(row?.count ?? 0),
          totalBytes: Number(row?.totalBytes ?? 0),
        };
      },
      { priority: "P2", label: "count-pending-gc-blobs" },
    );
  }

  async emptyTrash(opts?: {
    candidateUids?: string[];
    sliceSize?: number;
    yieldMs?: number;
    onProgress?: (progress: VaultEmptyTrashProgress) => void;
    waitIfPaused?: () => Promise<boolean>;
    isStopped?: () => boolean;
  }): Promise<{ affected: number }> {
    this.assertRunning();
    if (this.emptyTrashPromise) return this.emptyTrashPromise;
    const candidateUids = opts?.candidateUids ? [...new Set(opts.candidateUids)] : null;
    if (candidateUids && (candidateUids.length === 0 || candidateUids.length > 500)) {
      throw new Error("每次最多永久删除 500 项素材");
    }
    const filterSql = candidateUids ? ` AND uid IN (${candidateUids.map(() => "?").join(",")})` : "";
    const sliceSize = Math.max(1, Math.min(VaultWriterGateway.MAX_ITEMS_PER_TX, Math.trunc(opts?.sliceSize ?? 250)));
    const yieldMs = Math.max(0, Math.trunc(opts?.yieldMs ?? 5));

    const run = (async (): Promise<{ affected: number }> => {
      let affected = 0;
      let processed = 0;
      let skipped = 0;
      let cursor: { modificationTime: number; rowidPk: number } | null = null;
      // Bound the row range so new imports cannot extend the operation, and recheck
      // deletion inside each write transaction so a concurrently restored asset survives.
      // Use readMetadataQuick for slice selection so only hardDelete hits the writer lock.
      const bounds = await this.readMetadataQuick(
        (db) =>
          db
            .prepare(
              `SELECT COALESCE(MAX(rowid_pk), 0) AS upperBound, COUNT(*) AS total FROM assets WHERE is_deleted = 1${filterSql}`,
            )
            .get(...(candidateUids ?? [])) as { upperBound: number; total: number },
      );
      const upperBound = Number(bounds.upperBound ?? 0);
      const initialTotal = Number(bounds.total ?? 0);
      opts?.onProgress?.({ processed: 0, total: initialTotal, affected: 0, skipped: 0 });
      if (upperBound <= 0 || initialTotal <= 0) return { affected: 0 };

      while (true) {
        if (opts?.isStopped?.()) break;
        if (opts?.waitIfPaused) {
          const keepGoing = await opts.waitIfPaused();
          if (!keepGoing) break;
        }
        this.assertRunning();
        const currentCursor: { modificationTime: number; rowidPk: number } | null = cursor;
        const rows: Array<{ rowid_pk: number; uid: string; modification_time: number }> = await this.readMetadataQuick(
          (db): Array<{ rowid_pk: number; uid: string; modification_time: number }> => {
            if (!currentCursor) {
              return db
                .prepare(
                  `SELECT rowid_pk, uid, modification_time
                   FROM assets
                   WHERE is_deleted = 1 AND rowid_pk <= ?${filterSql}
                   ORDER BY modification_time DESC, rowid_pk DESC
                   LIMIT ?`,
                )
                .all(upperBound, ...(candidateUids ?? []), sliceSize) as Array<{ rowid_pk: number; uid: string; modification_time: number }>;
            }
            return db
              .prepare(
                `SELECT rowid_pk, uid, modification_time
                 FROM assets
                 WHERE is_deleted = 1
                   AND rowid_pk <= ?${filterSql}
                   AND (modification_time < ? OR (modification_time = ? AND rowid_pk < ?))
                 ORDER BY modification_time DESC, rowid_pk DESC
                 LIMIT ?`,
              )
              .all(
                upperBound,
                ...(candidateUids ?? []),
                currentCursor.modificationTime,
                currentCursor.modificationTime,
                currentCursor.rowidPk,
                sliceSize,
              ) as Array<{ rowid_pk: number; uid: string; modification_time: number }>;
          },
        );
        if (rows.length === 0) break;
        const result = await this.mutateAssets({
          op: "hardDelete",
          assetUids: rows.map((row) => row.uid),
          onlyDeleted: true,
          priority: "P2",
        });
        processed += rows.length;
        affected += result.affected;
        skipped += Math.max(0, rows.length - result.affected);
        opts?.onProgress?.({
          processed,
          total: Math.max(initialTotal, processed),
          affected,
          skipped,
        });
        const last = rows[rows.length - 1]!;
        cursor = { modificationTime: Number(last.modification_time), rowidPk: Number(last.rowid_pk) };
        if (rows.length < sliceSize || opts?.isStopped?.()) break;
        // Give pending HTTP requests, read-pool IPC, and higher-priority writes breathing room between slices.
        if (yieldMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, yieldMs));
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      return { affected };
    })();

    this.emptyTrashPromise = run;
    try {
      return await run;
    } finally {
      if (this.emptyTrashPromise === run) {
        this.emptyTrashPromise = null;
      }
    }
  }

  async drainPendingGc(opts?: {
    batchSize?: number;
    yieldMs?: number;
    onProgress?: (progress: GcDrainProgress) => void;
    waitIfPaused?: () => Promise<boolean>;
    isStopped?: () => boolean;
  }): Promise<GcDrainReport> {
    this.assertRunning();
    const batchSize = Math.max(1, Math.min(VaultWriterGateway.MAX_ITEMS_PER_TX, Math.trunc(opts?.batchSize ?? 100)));
    const yieldMs = Math.max(0, Math.trunc(opts?.yieldMs ?? 20));
    const initial = await this.countPendingGcBlobs();

    const gcTotal = initial.count;
    let gcProcessed = 0;
    let reclaimedBlobs = 0;
    let reclaimedBytes = 0;
    let gcSkippedProtected = 0;
    let gcSkippedBusy = 0;
    let abortedFailClosed = false;
    let stopped = false;

    const emit = () => {
      opts?.onProgress?.({
        gcTotal: Math.max(gcTotal, gcProcessed),
        gcProcessed,
        reclaimedBlobs,
        reclaimedBytes,
        gcSkippedProtected,
        gcSkippedBusy,
        abortedFailClosed,
      });
    };

    emit();
    if (gcTotal === 0) {
      return {
        gcTotal,
        gcProcessed,
        reclaimedBlobs,
        reclaimedBytes,
        gcSkippedProtected,
        gcSkippedBusy,
        abortedFailClosed,
        stopped,
      };
    }

    while (true) {
      if (opts?.isStopped?.()) {
        stopped = true;
        break;
      }
      if (opts?.waitIfPaused) {
        const keepGoing = await opts.waitIfPaused();
        if (!keepGoing) {
          stopped = true;
          break;
        }
      }
      this.assertRunning();
      const report = await this.runGcCycle({ maxObjects: batchSize });
      gcProcessed += report.scanned;
      reclaimedBlobs += report.deleted;
      reclaimedBytes += report.deletedBytes;
      gcSkippedProtected += report.skippedProtected;
      gcSkippedBusy += report.skippedBusy;
      if (report.abortedFailClosed) abortedFailClosed = true;
      emit();

      // Stop if fail-closed, queue drained, or no progress was made (snapshot-protected / busy blobs).
      if (report.abortedFailClosed || report.scanned === 0 || report.deleted === 0) {
        break;
      }
      if (opts?.isStopped?.()) {
        stopped = true;
        break;
      }
      if (yieldMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, yieldMs));
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    return {
      gcTotal: Math.max(gcTotal, gcProcessed),
      gcProcessed,
      reclaimedBlobs,
      reclaimedBytes,
      gcSkippedProtected,
      gcSkippedBusy,
      abortedFailClosed,
      stopped,
    };
  }

  private readonly designWorker = new PreviewWorker();
  private readonly designJobs = new Map<string, Promise<void>>();
  private designTail = Promise.resolve();

  // Decode once per object, keeping only one large document in memory at a time.
  private ensureDesignPreview(
    renderer: PreviewRenderer,
    extension: string,
    sourcePath: string,
    destinationPath: string,
  ): Promise<void> {
    const pending = this.designJobs.get(destinationPath);
    if (pending) return pending;
    if (existsSync(destinationPath)) return Promise.resolve();
    const job = this.designTail
      .then(async () => {
        await mkdir(dirname(destinationPath), { recursive: true });
        await this.designWorker.run({
          renderer,
          extension,
          sourcePath,
          destinationPath,
          thumbnailPath: null,
          temporaryPath: `${destinationPath}.${randomUUID()}.tmp`,
          maxSize: 1600,
          ...previewLimits(renderer),
        });
      })
      .finally(() => this.designJobs.delete(destinationPath));
    this.designJobs.set(destinationPath, job);
    this.designTail = job.catch(() => undefined);
    return job;
  }

  private async withDerivedSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.derivedActiveCount >= this.maxDerivedConcurrency) {
      await new Promise<void>((resolve) => {
        this.derivedWaiters.push(resolve);
      });
    }
    this.derivedActiveCount += 1;
    try {
      return await task();
    } finally {
      this.derivedActiveCount -= 1;
      const next = this.derivedWaiters.shift();
      if (next) next();
    }
  }

  private resolveDerivedSpec(kind: "thumb" | "preview", tier?: "standard" | "compact", thumbnailWidth?: number | null): {
    maxDim: number;
    variant: string;
    etagSuffix: string;
  } {
    if (kind === "thumb") {
      const validWidth = thumbnailWidth === 240 || thumbnailWidth === 360 || thumbnailWidth === 480 || thumbnailWidth === 640
        ? thumbnailWidth
        : null;
      const maxDim = validWidth ?? (tier === "compact" ? 360 : 480);
      return {
        maxDim,
        variant: `v1_${maxDim}.webp`,
        etagSuffix: maxDim === 480 ? "" : `-${maxDim}`,
      };
    }
    const maxDim = tier === "compact" ? 1080 : 1600;
    return {
      maxDim,
      variant: `v1_${maxDim}.webp`,
      etagSuffix: maxDim === 1600 ? "" : `-${maxDim}`,
    };
  }

  async openImageForHash(assetUid: string, hint?: ImageHashHint): Promise<LeasedMediaStream> {
    this.assertRunning();
    const validHint = hint?.contentHash && /^[0-9a-f]{64}$/.test(hint.contentHash) ? hint : undefined;
    let contentHash: string;
    let detectedMime: string;
    let ext: string;
    let name: string;
    if (validHint) {
      contentHash = validHint.contentHash!;
      detectedMime = "";
      ext = String(validHint.ext ?? "");
      name = String(validHint.name ?? "");
    } else {
      const cached = this.thumbnailAssets.get(assetUid);
      const access: ReturnType<typeof resolveMediaAccess> = cached
        ? { allowed: true, allowOriginalDownload: true, asset: { ...cached, detected_mime: null } }
        : await this.checkMediaAccess({
            assetUid,
            targetKind: undefined,
            rootFolderUid: null,
            allowDeleted: false,
            now: Date.now(),
          });
      if (!access.allowed || !access.asset) {
        const err = new Error(access.statusCode === 404 ? "Asset not found" : "Forbidden media access");
        Object.assign(err, { statusCode: access.statusCode ?? 403 });
        throw err;
      }
      contentHash = String(access.asset.content_hash);
      detectedMime = String(access.asset.detected_mime || "");
      ext = String(access.asset.ext || "");
      name = String(access.asset.name || "");
    }
    const opId = `hash:${randomUUID()}`;
    const lease: LeaseHandle = await this.leases!.acquireRead(opId, contentHash);
    let released = false;
    const safeRelease = () => {
      if (released) return;
      released = true;
      lease.release();
    };
    let file: FileHandle | undefined;
    try {
      const thumbPath = join(
        this.canonicalVaultRoot!,
        "derived",
        "thumbs",
        contentHash.slice(0, 2),
        contentHash.slice(2, 3),
        `${contentHash}_v1_480.webp`,
      );
      let serveMime = "image/webp";
      file = await open(thumbPath, "r").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!file) {
        const origPath = objectAbsolutePath(this.canonicalVaultRoot!, contentHash);
        serveMime = resolveServeMime(detectedMime, ext);
        file = await open(origPath, "r");
      }
      const st = await file.stat();
      const stream = file.createReadStream();
      file = undefined;
      stream.once("close", safeRelease);
      stream.once("error", safeRelease);
      return {
        stream,
        contentHash,
        size: st.size,
        totalSize: st.size,
        mime: serveMime,
        ext,
        name,
        release: safeRelease,
      };
    } catch (error) {
      await file?.close().catch(() => {});
      safeRelease();
      throw error;
    }
  }

  async openMediaStream(req: MediaAccessRequest): Promise<LeasedMediaStream> {
    const result = await this.openMediaStreamWithCache(req);
    if ("notModified" in result) {
      throw Object.assign(new Error("Not Modified"), { statusCode: 304 });
    }
    return result;
  }

  async openMediaStreamWithCache(
    req: MediaAccessRequest & { ifNoneMatch?: string },
  ): Promise<LeasedMediaStream | { notModified: true; etag: string }> {
    this.assertRunning();
    const cached =
      (req.kind === "thumb" || req.kind === "preview") && req.role === "admin" && !req.shareTokenHash && !req.rootFolderUid
        ? this.thumbnailAssets.get(req.assetUid)
        : undefined;
    if (cached) {
      this.thumbnailAssets.delete(req.assetUid);
      this.thumbnailAssets.set(req.assetUid, cached);
    }
    const access: ReturnType<typeof resolveMediaAccess> = cached
      ? { allowed: true, allowOriginalDownload: true, asset: { ...cached, detected_mime: null } }
      : await this.checkMediaAccess({
          assetUid: req.assetUid,
          shareTokenHash: req.shareTokenHash,
          targetKind: req.targetKind,
          rootFolderUid: req.rootFolderUid ?? null,
          allowDeleted: req.role === "admin" && Boolean(req.allowDeleted),
          now: Date.now(),
        });
    if (!access.allowed || !access.asset) {
      const err = new Error(access.statusCode === 404 ? "Asset not found" : "Forbidden media access");
      Object.assign(err, { statusCode: access.statusCode ?? 403 });
      throw err;
    }
    const wantOriginal = req.kind === "original" || req.kind === undefined;
    const originalDenied = req.allowOriginalDownload === false || !access.allowOriginalDownload;
    if (wantOriginal && originalDenied) {
      const err = new Error("Share does not permit original download");
      Object.assign(err, { statusCode: 403 });
      throw err;
    }

    const contentHash = String(access.asset.content_hash);
    const derivedSpec = req.kind === "thumb" || req.kind === "preview"
      ? this.resolveDerivedSpec(req.kind, req.tier, req.thumbnailWidth)
      : null;
    const etag = `W/"${contentHash}-${req.kind ?? "original"}${derivedSpec?.etagSuffix ?? ""}"`;
    if (!req.range && req.ifNoneMatch && req.ifNoneMatch === etag) {
      return { notModified: true, etag };
    }

    const opId = `media:${randomUUID()}`;
    const lease: LeaseHandle = await this.leases!.acquireRead(opId, contentHash);
    let released = false;
    const safeRelease = () => {
      if (released) return;
      released = true;
      lease.release();
    };

    let file: FileHandle | undefined;
    try {
      const origPath = objectAbsolutePath(this.canonicalVaultRoot!, contentHash);
      let servePath = origPath;
      const assetExt = String(access.asset.ext || "");
      let serveMime = resolveServeMime(String(access.asset.detected_mime || ""), assetExt);

      if ((req.kind === "thumb" || req.kind === "preview") && derivedSpec) {
        const b1 = contentHash.slice(0, 2);
        const b2 = contentHash.slice(2, 3);
        const { maxDim, variant } = derivedSpec;
        const derivedPath = join(
          this.canonicalVaultRoot!,
          "derived",
          req.kind === "thumb" ? "thumbs" : "cache",
          b1,
          b2,
          `${contentHash}_${variant}`,
        );
        // Reuse the same handle for the size and response instead of probing the path twice.
        file = await open(derivedPath, "r").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        const renderer = workerPluginFor(assetExt)?.renderer;
        let ready = Boolean(file);
        let imageSource = origPath;
        if (!ready && renderer) {
          imageSource = join(this.canonicalVaultRoot!, "derived", "cache", b1, b2, `${contentHash}_v1_1600.webp`);
          try {
            await this.ensureDesignPreview(renderer, assetExt, origPath, imageSource);
            ready = imageSource === derivedPath;
          } catch (error) {
            if (error instanceof MissingFormatTool) throw Object.assign(error, { statusCode: 503 });
            throw Object.assign(new Error("文件预览生成失败", { cause: error }), { statusCode: 422 });
          }
        }
        let generatedBuffer: Buffer | null = null;
        if (!ready) {
          let job = this.inFlightDerived.get(derivedPath);
          if (!job) {
            job = this.withDerivedSlot(async (): Promise<Buffer | null> => {
              if (existsSync(derivedPath)) return null;
              try {
                const sharp = await loadSharp();
                const buf = await sharp(imageSource, { sequentialRead: true })
                  .rotate()
                  .resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true })
                  .webp({ quality: 74, effort: 1, smartSubsample: true })
                  .toBuffer();
                const tmpThumb = `${derivedPath}.${randomUUID()}.tmp`;
                const persist = (async () => {
                  try {
                    await mkdir(dirname(derivedPath), { recursive: true });
                    await writeFile(tmpThumb, buf);
                    await rename(tmpThumb, derivedPath);
                  } catch {
                    await rm(tmpThumb, { force: true }).catch(() => {});
                  }
                })();
                this.pendingThumbWrites.add(persist);
                void persist.finally(() => this.pendingThumbWrites.delete(persist));
                return buf;
              } catch (error) {
                if (previewCapabilityFor(assetExt) !== "native-image")
                  throw Object.assign(new Error("缩略图生成失败", { cause: error }), { statusCode: 422 });
                // Non-image payloads (or mock binary bytes in tests) fall back gracefully to original bytes;
                // however, reject HTML error pages masquerading as .jpg/.png so browsers fail fast instead of looping.
                try {
                  const fh = await open(origPath, "r");
                  try {
                    const probe = Buffer.alloc(32);
                    const { bytesRead } = await fh.read(probe, 0, 32, 0);
                    const head = probe.subarray(0, bytesRead).toString("ascii").trimStart().toLowerCase();
                    if (head.startsWith("<!doctype") || head.startsWith("<html")) {
                      const corruptErr = new Error("源文件不是有效图片（实为 HTML 页面）");
                      Object.assign(corruptErr, { statusCode: 422 });
                      throw corruptErr;
                    }
                  } finally {
                    await fh.close();
                  }
                } catch (probeErr) {
                  if ((probeErr as { statusCode?: number })?.statusCode === 422) throw probeErr;
                }
                return null;
              }
            }).finally(() => {
              this.inFlightDerived.delete(derivedPath);
            });
            this.inFlightDerived.set(derivedPath, job);
          }
          generatedBuffer = await job;
          if (generatedBuffer) {
            ready = true;
          } else {
            // Re-probe in case another concurrent request or an already-written file made derivedPath available.
            ready = existsSync(derivedPath);
          }
        }
        if (ready && generatedBuffer) {
          const totalSize = generatedBuffer.length;
          let payload = generatedBuffer;
          let rangeStart: number | undefined;
          let rangeEnd: number | undefined;
          if (req.range && totalSize > 0) {
            const start = Math.max(0, req.range.start);
            const end = Math.min(totalSize - 1, req.range.end ?? totalSize - 1);
            if (start >= totalSize || start > end) {
              const rangeErr = new Error("Requested Range Not Satisfiable");
              Object.assign(rangeErr, { statusCode: 416, totalSize });
              throw rangeErr;
            }
            rangeStart = start;
            rangeEnd = end;
            payload = generatedBuffer.subarray(start, end + 1);
          }
          const stream = Readable.from([payload]);
          stream.once("close", safeRelease);
          stream.once("error", safeRelease);
          return {
            stream,
            contentHash,
            size: payload.length,
            totalSize,
            rangeStart,
            rangeEnd,
            mime: "image/webp",
            ext: assetExt,
            name: String(access.asset.name || ""),
            release: safeRelease,
          };
        }
        if (ready) {
          servePath = derivedPath;
          serveMime = "image/webp";
        }
      }

      // A shared conversion job can fall back to the source. Authorize the final path per request.
      if (originalDenied && servePath === origPath) {
        throw Object.assign(new Error("无法生成预览图"), { statusCode: 422 });
      }
      file ??= await open(servePath, "r");
      const st = await file.stat();
      const totalSize = st.size;
      let stream: ReadStream;
      let size = totalSize;
      let rangeStart: number | undefined;
      let rangeEnd: number | undefined;

      if (req.range && totalSize > 0) {
        const start = Math.max(0, req.range.start);
        const end = Math.min(totalSize - 1, req.range.end ?? totalSize - 1);
        if (start >= totalSize || start > end) {
          const rangeErr = new Error("Requested Range Not Satisfiable");
          Object.assign(rangeErr, { statusCode: 416, totalSize });
          throw rangeErr;
        }
        rangeStart = start;
        rangeEnd = end;
        size = end - start + 1;
        stream = file.createReadStream({ start, end });
      } else {
        stream = file.createReadStream();
      }
      file = undefined; // The stream owns the handle until close.
      stream.once("close", safeRelease);
      stream.once("error", safeRelease);
      return {
        stream,
        contentHash,
        size,
        totalSize,
        rangeStart,
        rangeEnd,
        mime: serveMime,
        ext: assetExt,
        name: String(access.asset.name || ""),
        release: safeRelease,
      };
    } catch (error) {
      await file?.close().catch(() => {});
      safeRelease();
      throw error;
    }
  }

  // ---- Write Operations (all via S1 VaultWriterGateway) ----

  async publishConversion(input: ImportAssetInput, uid: string, version: string, replace: boolean, taskId: number) {
    this.assertRunning();
    const res = await this.objectStore!.publishAndImportAsset({ ...input, conversion: { uid, version, replace, taskId } });
    if (replace) this.invalidateThumbnailAssets([uid]);
    this.invalidateCreatorsCache();
    return res;
  }

  async importFile(input: ImportAssetInput): Promise<ImportAssetOutput> {
    this.assertRunning();
    let enriched: ImportAssetInput = input;
    if ((input.width === undefined || input.height === undefined) && input.sourcePath) {
      const meta = await readFormatMetadata(input.sourcePath, input.ext);
      if (meta && meta.width && meta.height) {
        enriched = { ...input, width: input.width ?? meta.width, height: input.height ?? meta.height };
      }
    }
    return this.objectStore!.publishAndImportAsset(enriched);
  }

  /** Fast O(1) bulk lookup of already-migrated asset UIDs for resumable Eagle -> Vault migration. */
  async listAllAssetUids(): Promise<Set<string>> {
    this.assertRunning();
    const uids = await this.writer!.execute<string[]>(
      (db) => (db.prepare("SELECT uid FROM assets").all() as Array<{ uid: string }>).map((r) => r.uid),
      { priority: "P1", label: "list-all-asset-uids" },
    );
    return new Set(uids);
  }

  /** High-throughput sliced folder tree import (O(F), automatically chunked <= 400/tx to respect MAX_ITEMS_PER_TX). */
  async importFoldersBatch(
    folders: Array<{ uid: string; name: string; parentUid: string | null; orderIndex?: number }>,
  ): Promise<{ created: number }> {
    this.assertRunning();
    if (folders.length === 0) return { created: 0 };

    // Topologically order folders in memory so every parent precedes its children across transaction slices
    const inputByUid = new Map(folders.map((f) => [f.uid, f]));
    const ordered: typeof folders = [];
    const placed = new Set<string>();
    const visit = (folder: (typeof folders)[number], stack: Set<string>) => {
      if (placed.has(folder.uid)) return;
      if (stack.has(folder.uid)) return; // break any corrupted cycle gracefully
      stack.add(folder.uid);
      if (folder.parentUid && inputByUid.has(folder.parentUid) && !placed.has(folder.parentUid)) {
        visit(inputByUid.get(folder.parentUid)!, stack);
      }
      stack.delete(folder.uid);
      if (!placed.has(folder.uid)) {
        placed.add(folder.uid);
        ordered.push(folder);
      }
    };
    for (const f of folders) visit(f, new Set());

    const SLICE_SIZE = 400;
    const now = Date.now();
    let totalCreated = 0;

    for (let offset = 0; offset < ordered.length; offset += SLICE_SIZE) {
      const slice = ordered.slice(offset, offset + SLICE_SIZE);
      const createdInSlice = await this.writer!.execute<number>(
        (db) => {
          const existingRows = db
            .prepare("SELECT id, uid, name, parent_id, depth, full_path FROM folders")
            .all() as Array<{
            id: number;
            uid: string;
            name: string;
            parent_id: number | null;
            depth: number;
            full_path: string;
          }>;
          const byUid = new Map(existingRows.map((r) => [r.uid, r]));

          const ins = db.prepare(
            `INSERT INTO folders (uid, name, parent_id, depth, order_index, full_path, direct_count, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          );

          let created = 0;
          for (const folder of slice) {
            if (byUid.has(folder.uid)) continue;
            let parentId: number | null = null;
            let depth = 0;
            let parentFullPath = "";
            if (folder.parentUid) {
              const parent = byUid.get(folder.parentUid);
              if (parent) {
                parentId = parent.id;
                depth = parent.depth + 1;
                parentFullPath = parent.full_path;
              }
            }
            const cleanName = truncateCodePoints((folder.name || "Untitled").trim() || "Untitled", 200);
            const fullPath = parentFullPath ? `${parentFullPath}/${cleanName}` : cleanName;
            const res = ins.run(folder.uid, cleanName, parentId, depth, folder.orderIndex ?? 0, fullPath, now);
            byUid.set(folder.uid, {
              id: Number(res.lastInsertRowid),
              uid: folder.uid,
              name: cleanName,
              parent_id: parentId,
              depth,
              full_path: fullPath,
            });
            created += 1;
          }

          if (created > 0) {
            this.bumpMetaCounter(db, "folder_revision");
          }
          return created;
        },
        { priority: "P1", estimatedItems: slice.length, label: "import-folders-batch" },
      );
      totalCreated += createdInSlice;
    }

    return { created: totalCreated };
  }

  /** Sliced tag groups import (preserves Eagle tagGroups metadata, chunked <= 400/tx). */
  async importTagGroupsBatch(
    groups: Array<{ id: string; name: string; color?: string | null; orderIndex?: number; tags: string[] }>,
  ): Promise<{ created: number }> {
    this.assertRunning();
    if (groups.length === 0) return { created: 0 };
    const SLICE_SIZE = 400;
    const now = Date.now();
    let totalCreated = 0;

    for (let offset = 0; offset < groups.length; offset += SLICE_SIZE) {
      const slice = groups.slice(offset, offset + SLICE_SIZE);
      const createdInSlice = await this.writer!.execute<number>(
        (db) => {
          const insGroup = db.prepare(
            `INSERT INTO tag_groups (id, name, color, order_index)
             VALUES (?, ?, ?, ?)`,
          );
          const groupExists = db.prepare("SELECT 1 FROM tag_groups WHERE id = ?");
          const findGroupByName = db.prepare("SELECT id FROM tag_groups WHERE name = ?");
          const findTag = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
          const insTag = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
          const linkMember = db.prepare("INSERT OR IGNORE INTO tag_group_members (group_id, tag_id) VALUES (?, ?)");

          let created = 0;
          let tagsDirty = false;
          for (let i = 0; i < slice.length; i++) {
            const g = slice[i];
            const cleanName = (g.name || "").trim();
            if (!cleanName) continue;
            const byName = findGroupByName.get(cleanName) as { id: string } | undefined;
            const groupId = byName?.id ?? (g.id && !groupExists.get(g.id) ? g.id : randomUUID());
            if (!byName) {
              insGroup.run(groupId, cleanName, g.color ?? null, g.orderIndex ?? offset + i);
              created += 1;
              tagsDirty = true;
            }
            for (const rawTag of g.tags ?? []) {
              const trimmed = rawTag.trim();
              if (!trimmed) continue;
              const norm = truncateCodePoints(normalizeSearchText(trimmed), 100);
              if (!norm) continue;
              let tagRow = findTag.get(norm) as { id: number } | undefined;
              if (!tagRow) {
                tagRow = { id: Number(insTag.run(truncateCodePoints(trimmed, 100), norm, now).lastInsertRowid) };
                tagsDirty = true;
              }
              if (linkMember.run(groupId, tagRow.id).changes > 0) tagsDirty = true;
            }
          }
          if (tagsDirty) this.bumpMetaCounter(db, "tags_revision");
          return created;
        },
        { priority: "P1", estimatedItems: slice.length, label: "import-tag-groups-batch" },
      );
      totalCreated += createdInSlice;
    }

    return { created: totalCreated };
  }

  /** Fast O(1) bulk preload of existing asset UIDs, CAS content hashes, and folder map for bulk migration. */
  async prepareBulkMigrationCaches(): Promise<{ existingUids: Set<string>; knownHashesCount: number }> {
    this.assertRunning();
    const loaded = await this.writer!.execute<{
      uids: string[];
      hashes: string[];
      folders: Array<{ id: number; uid: string }>;
    }>(
      (db) => ({
        uids: (db.prepare("SELECT uid FROM assets").all() as Array<{ uid: string }>).map((r) => r.uid),
        hashes: (
          db.prepare("SELECT content_hash FROM blobs WHERE gc_state = 'live'").all() as Array<{ content_hash: string }>
        ).map((r) => r.content_hash),
        folders: db.prepare("SELECT id, uid FROM folders").all() as Array<{ id: number; uid: string }>,
      }),
      { priority: "P1", label: "prepare-bulk-migration-caches" },
    );
    const knownHashes = new Set(loaded.hashes);
    const folderMap = new Map(loaded.folders.map((f) => [f.uid, f.id]));
    this.objectStore!.seedBulkCaches(knownHashes, folderMap);
    return { existingUids: new Set(loaded.uids), knownHashesCount: knownHashes.size };
  }

  /** Stage-1 parallel CAS publish helper for high-throughput bulk migration. */
  async prepareObjectForBatch(
    sourcePath: string,
    opts?: { skipPerFileFsync?: boolean; transferMode?: "copy" | "hardlink" },
  ): Promise<PreparedObjectResult> {
    this.assertRunning();
    return this.objectStore!.prepareObjectForBatch(sourcePath, opts);
  }

  /** Stage-2 batch DB commit helper, automatically sliced <= 400/tx to respect MAX_ITEMS_PER_TX. */
  async commitAssetsBatch(items: PreparedBatchAsset[]): Promise<BatchCommitResult> {
    this.assertRunning();
    if (items.length === 0) return { imported: 0, deduplicated: 0, replayed: 0 };
    const SLICE_SIZE = 400;
    const total: BatchCommitResult = { imported: 0, deduplicated: 0, replayed: 0 };
    for (let offset = 0; offset < items.length; offset += SLICE_SIZE) {
      const res = await this.objectStore!.commitImportedBatch(items.slice(offset, offset + SLICE_SIZE));
      total.imported += res.imported;
      total.deduplicated += res.deduplicated;
      total.replayed += res.replayed;
    }
    return total;
  }

  /** Drains SQLite WAL periodically during massive multi-100k migrations so WAL never hits backpressure limits. */
  async checkpointWalForBulk(): Promise<void> {
    this.assertRunning();
    this.writer!.sampleWalAndTransition();
    if (this.writer!.getWalMetrics().state !== "NORMAL") {
      this.writer!.sampleWalAndTransition();
    }
  }

  /** Runs lightweight WAL checkpoint + SQLite planner statistics refresh after bulk migration. */
  async optimizeAfterBulkImport(): Promise<void> {
    this.assertRunning();
    await this.writer!.execute(
      (db) => {
        db.pragma("optimize");
      },
      { priority: "P2", label: "bulk-import-optimize" },
    );
    this.colorEngine?.syncIncremental();
  }

  /**
   * Folder mutations with strict cycle detection & atomic subtree depth/full_path recalculation.
   */
  async mutateFolders(cmd: FolderMutationCommand): Promise<{ folderUid: string }> {
    this.assertRunning();
    const now = Date.now();
    return this.writer!.execute(
      (db) => {
        const recomputeSubtree = (rootId: number) => {
          const all = db.prepare("SELECT id, name, parent_id FROM folders").all() as Array<{
            id: number;
            name: string;
            parent_id: number | null;
          }>;
          const byId = new Map(all.map((r) => [r.id, r]));
          const childrenByParent = new Map<number | null, number[]>();
          for (const r of all) {
            const list = childrenByParent.get(r.parent_id) ?? [];
            list.push(r.id);
            childrenByParent.set(r.parent_id, list);
          }

          const computePathAndDepth = (id: number): { depth: number; fullPath: string } => {
            const chain: string[] = [];
            const seen = new Set<number>();
            let cur: number | null = id;
            while (cur !== null) {
              if (seen.has(cur)) throw new VaultValidationError(`Folder cycle detected involving folder id=${id}`);
              seen.add(cur);
              const node = byId.get(cur);
              if (!node) break;
              chain.push(node.name);
              cur = node.parent_id;
            }
            chain.reverse();
            return { depth: chain.length - 1, fullPath: chain.join("/") };
          };

          const upd = db.prepare("UPDATE folders SET depth = ?, full_path = ?, updated_at = ? WHERE id = ?");
          const queue = [rootId];
          while (queue.length > 0) {
            const id = queue.shift()!;
            const { depth, fullPath } = computePathAndDepth(id);
            upd.run(depth, fullPath, now, id);
            for (const childId of childrenByParent.get(id) ?? []) {
              queue.push(childId);
            }
          }
        };

        if (cmd.op === "create") {
          const name = truncateCodePoints(cmd.name.trim(), 200);
          if (!name) throw new VaultValidationError("Folder name cannot be empty");
          let parentId: number | null = null;
          let depth = 0;
          let fullPath = name;
          if (cmd.parentUid) {
            const p = db.prepare("SELECT id, depth, full_path FROM folders WHERE uid = ?").get(cmd.parentUid) as
              { id: number; depth: number; full_path: string } | undefined;
            if (!p) throw new VaultValidationError(`Parent folder not found: ${cmd.parentUid}`);
            parentId = p.id;
            depth = p.depth + 1;
            fullPath = p.full_path ? `${p.full_path}/${name}` : name;
          }
          if (cmd.reuseExisting) {
            const existing = db
              .prepare("SELECT uid FROM folders WHERE parent_id IS ? AND name = ? ORDER BY id LIMIT 1")
              .get(parentId, name) as { uid: string } | undefined;
            if (existing) return { folderUid: existing.uid };
          }
          const uid = cmd.uid ?? randomUUID();
          db.prepare(
            `INSERT INTO folders (uid, name, parent_id, depth, order_index, full_path, direct_count, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          ).run(uid, name, parentId, depth, cmd.orderIndex ?? 0, fullPath, now);
          this.bumpMetaCounter(db, "folder_revision");
          return { folderUid: uid };
        }

        if (cmd.op === "rename") {
          const name = truncateCodePoints(cmd.name.trim(), 200);
          if (!name) throw new VaultValidationError("Folder name cannot be empty");
          const row = db.prepare("SELECT id FROM folders WHERE uid = ?").get(cmd.uid) as { id: number } | undefined;
          if (!row) throw new VaultValidationError(`Folder not found: ${cmd.uid}`);
          db.prepare("UPDATE folders SET name = ?, updated_at = ? WHERE id = ?").run(name, now, row.id);
          recomputeSubtree(row.id);
          this.bumpMetaCounter(db, "folder_revision");
          return { folderUid: cmd.uid };
        }

        if (cmd.op === "move") {
          const row = db.prepare("SELECT id FROM folders WHERE uid = ?").get(cmd.uid) as { id: number } | undefined;
          if (!row) throw new VaultValidationError(`Folder not found: ${cmd.uid}`);
          let newParentId: number | null = null;
          if (cmd.newParentUid !== null) {
            const parentRow = db.prepare("SELECT id FROM folders WHERE uid = ?").get(cmd.newParentUid) as
              { id: number } | undefined;
            if (!parentRow) throw new VaultValidationError(`Target parent folder not found: ${cmd.newParentUid}`);
            newParentId = parentRow.id;

            // Explicit cycle check: walk ancestors from newParentId up to root; reject if row.id is encountered!
            const getParent = db.prepare("SELECT parent_id FROM folders WHERE id = ?");
            let cursor: number | null = newParentId;
            while (cursor !== null) {
              if (cursor === row.id) {
                throw new VaultValidationError(
                  `Cannot move folder ${cmd.uid} into itself or its descendant (${cmd.newParentUid}): cycle rejected`,
                );
              }
              const p = getParent.get(cursor) as { parent_id: number | null } | undefined;
              cursor = p?.parent_id ?? null;
            }
          }
          db.prepare(
            "UPDATE folders SET parent_id = ?, order_index = COALESCE(?, order_index), updated_at = ? WHERE id = ?",
          ).run(newParentId, cmd.orderIndex ?? null, now, row.id);
          recomputeSubtree(row.id);
          this.bumpMetaCounter(db, "folder_revision");
          return { folderUid: cmd.uid };
        }

        if (cmd.op === "delete") {
          const row = db.prepare("SELECT id, direct_count FROM folders WHERE uid = ?").get(cmd.uid) as
            { id: number; direct_count: number } | undefined;
          if (!row) throw new VaultValidationError(`Folder not found: ${cmd.uid}`);
          const hasChildren = db.prepare("SELECT 1 FROM folders WHERE parent_id = ? LIMIT 1").get(row.id);
          if (hasChildren) throw new VaultValidationError("Cannot delete folder with child subfolders");
          if (!cmd.force && row.direct_count > 0) {
            throw new VaultValidationError(
              `Folder ${cmd.uid} still contains ${row.direct_count} asset(s); pass force=true to unlink and delete`,
            );
          }
          db.prepare("DELETE FROM asset_folders WHERE folder_id = ?").run(row.id);
          db.prepare("DELETE FROM folders WHERE id = ?").run(row.id);
          this.bumpMetaCounter(db, "folder_revision");
          this.bumpMetaCounter(db, "content_revision");
          return { folderUid: cmd.uid };
        }

        throw new VaultValidationError("Unsupported folder mutation");
      },
      { priority: "P0", label: `folder-${cmd.op}` },
    ).then((res) => {
      if (cmd.op === "delete") this.invalidateCreatorsCache();
      return res;
    });
  }

  /** Validate and apply a folder delta in one writer transaction, preserving unrelated memberships. */
  async moveMemberships(ids: string[], source: string | null, target: string | null) {
    this.assertRunning();
    if (!ids.length || ids.length > 500 || ids.some((id) => typeof id !== "string" || !id))
      throw new VaultValidationError("请选择 1 至 500 个素材");
    if (source === target) throw new VaultValidationError("请选择不同的目标文件夹");
    return this.writer!.execute(
      (db) => {
        const folder = (uid: string | null) => {
          if (uid === null) return null;
          if (typeof uid !== "string" || !uid) throw new VaultValidationError("文件夹参数无效");
          const row = db.prepare("SELECT id FROM folders WHERE uid = ?").get(uid) as { id: number } | undefined;
          if (!row) throw new VaultValidationError("文件夹已不存在，请刷新后重试");
          return row.id;
        };
        const from = folder(source);
        const to = folder(target);
        const asset = db.prepare("SELECT rowid_pk FROM assets WHERE uid = ? AND is_deleted = 0");
        const remove = db.prepare("DELETE FROM asset_folders WHERE asset_id = ? AND folder_id = ?");
        const add = db.prepare("INSERT OR IGNORE INTO asset_folders (asset_id, folder_id) VALUES (?, ?)");
        const changedIds: string[] = [];
        let added = 0;
        for (const uid of new Set(ids)) {
          const row = asset.get(uid) as { rowid_pk: number } | undefined;
          if (!row) throw new VaultValidationError("素材已不存在，请刷新后重试");
          if (from !== null && !remove.run(row.rowid_pk, from).changes)
            throw new VaultValidationError("素材不在来源文件夹，请刷新后重试");
          const inserted = to !== null && add.run(row.rowid_pk, to).changes > 0;
          if (inserted) added++;
          if (from !== null || inserted) changedIds.push(uid);
        }
        const adjust = db.prepare(
          "UPDATE folders SET direct_count = MAX(0, direct_count + ?), updated_at = ? WHERE id = ?",
        );
        if (from !== null) adjust.run(-changedIds.length, Date.now(), from);
        if (added) adjust.run(added, Date.now(), to);
        if (changedIds.length) {
          this.bumpMetaCounter(db, "content_revision");
          this.bumpMetaCounter(db, "folder_revision");
        }
        return { moved: changedIds.length, changedIds, indexed: true };
      },
      { priority: "P0", estimatedItems: ids.length, label: "move-memberships" },
    );
  }

  async mergeSimilarAssets(plans: readonly {
    keep: import("../similarity-cleanup.js").SimilarityItem;
    copies: import("../similarity-cleanup.js").SimilarityItem[];
    excludedTags: string[];
  }[]): Promise<{ affected: number }> {
    this.assertRunning();
    const estimatedItems = plans.reduce((n, plan) => n + 1 + plan.copies.length, 0);
    return this.writer!.execute(db => {
      const now = Date.now();
      const read = db.prepare(`SELECT a.rowid_pk AS id, a.name_norm, a.source_url, a.star, aa.annotation
        FROM assets a LEFT JOIN asset_annotations aa ON aa.asset_rowid=a.rowid_pk
        WHERE a.uid=? AND a.is_deleted=0 AND a.modification_time=?`);
      const tags = db.prepare("SELECT t.id,t.name FROM asset_tags x JOIN tags t ON t.id=x.tag_id WHERE x.asset_id=?");
      const linkTag = db.prepare("INSERT OR IGNORE INTO asset_tags(asset_id,tag_id) VALUES (?,?)");
      const folders = db.prepare("SELECT folder_id FROM asset_folders WHERE asset_id=?");
      const linkFolder = db.prepare("INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES (?,?)");
      const inc = db.prepare("UPDATE folders SET direct_count=direct_count+1,updated_at=? WHERE id=?");
      const creators = db.prepare("INSERT OR IGNORE INTO asset_creators(asset_id,creator_id) SELECT ?,creator_id FROM asset_creators WHERE asset_id=?");
      const trash = db.prepare("UPDATE assets SET is_deleted=1,deleted_at=?,modification_time=? WHERE rowid_pk=? AND star=0 AND is_deleted=0");
      const changed = () => new VaultValidationError("作品或评分已变化，请重新筛查");
      let affected = 0;
      let foldersChanged = false;
      for (const { keep, copies, excludedTags } of plans) {
        const rows = [keep, ...copies].map(item => {
          const row = read.get(item.id, item.modificationTime) as {
            id: number; name_norm: string; source_url: string; star: number; annotation: string | null;
          } | undefined;
          if (!row || row.star !== item.rating) throw changed();
          return row;
        });
        const target = rows[0];
        const excluded = new Set(excludedTags);
        for (const copy of rows.slice(1)) {
          if (!trash.run(now, now, copy.id).changes) throw changed();
          affected++;
          for (const tag of tags.all(copy.id) as { id: number; name: string }[])
            if (!excluded.has(tag.name)) linkTag.run(target.id, tag.id);
          for (const folder of folders.all(copy.id) as { folder_id: number }[])
            if (linkFolder.run(target.id, folder.folder_id).changes) {
              inc.run(now, folder.folder_id);
              foldersChanged = true;
            }
          creators.run(target.id, copy.id);
        }
        const annotation = [...new Set(rows.map(row => row.annotation).filter(Boolean))].join("\n\n");
        if ([...annotation].length > 20_000) throw new VaultValidationError("合并后的注释超过 20000 字，请跳过该组");
        if (annotation && annotation !== target.annotation) {
          const norm = truncateCodePoints(normalizeSearchText(annotation), 1024);
          db.prepare("INSERT OR REPLACE INTO asset_annotations(asset_rowid,annotation,annotation_norm) VALUES (?,?,?)")
            .run(target.id, annotation, norm);
          upsertFtsDocument(db, target.id, target.name_norm, norm, this.ftsRebuildCursor);
        }
        const source = rows.find(row => row.source_url)?.source_url ?? "";
        db.prepare("UPDATE assets SET source_url=?,source_domain=?,modification_time=? WHERE rowid_pk=?")
          .run(source, normalizeSourceDomain(source), now, target.id);
      }
      this.bumpMetaCounter(db, "content_revision");
      if (affected > 0) this.bumpMetaCounter(db, "tags_revision");
      if (foldersChanged) this.bumpMetaCounter(db, "folder_revision");
      return { affected };
    }, { priority: "P0", estimatedItems, label: "merge-similar-assets" }).then((res) => {
      const removed = plans.flatMap((p) => p.copies.map((c) => c.id));
      this.invalidateThumbnailAssets(removed);
      this.invalidateCreatorsCache();
      return res;
    });
  }

  async batchUpdateAssets(input: {
    itemIds: string[];
    addTags?: string[];
    removeTags?: string[];
    setTags?: string[];
    rating?: number;
    annotation?: string;
    annotationMode?: "replace" | "append";
    sourceEdit?: SourceEdit;
    includePrevious?: boolean;
    expectedRating?: number;
    expectedTags?: string[];
    expectedHasTags?: string[];
    expectedMissingTags?: string[];
    updates?: Array<{
      id: string;
      rating?: number;
      setTags?: string[];
      addTags?: string[];
      removeTags?: string[];
      expectedRating?: number;
      expectedTags?: string[];
    }>;
  }): Promise<{
    updated: number;
    skipped: number;
    failed: number;
    items: Array<{
      id: string;
      tags: string[];
      annotation: string;
      provenance_json: string;
      sourceUrl: string;
      rating: number;
      star: boolean;
      modificationTime: number;
      previous?: {
        rating: number;
        star: boolean;
        tags: string[];
        annotation?: string;
        sourceUrl?: string;
      };
    }>;
  }> {
    this.assertRunning();
    const includePrevious = input.includePrevious !== false;
    const sameTagList = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((tag, index) => tag === b[index]);
    const hasAllTagsNorm = (curTags: readonly string[], expected: readonly string[]) => {
      if (expected.length === 0) return true;
      const present = new Set(curTags.map((t) => truncateCodePoints(normalizeSearchText(t.trim()), 100)).filter(Boolean));
      return expected.every((t) => present.has(truncateCodePoints(normalizeSearchText(t.trim()), 100)));
    };
    const hasNoneTagsNorm = (curTags: readonly string[], missing: readonly string[]) => {
      if (missing.length === 0) return true;
      const present = new Set(curTags.map((t) => truncateCodePoints(normalizeSearchText(t.trim()), 100)).filter(Boolean));
      return missing.every((t) => !present.has(truncateCodePoints(normalizeSearchText(t.trim()), 100)));
    };

    const uniqueUpdates = Array.isArray(input.updates)
      ? [...new Map(input.updates.map((u) => [u.id, u])).values()]
      : null;
    const uniqueIds = uniqueUpdates ? uniqueUpdates.map((u) => u.id) : [...new Set(input.itemIds)];
    if (uniqueIds.length === 0) return { updated: 0, skipped: 0, failed: 0, items: [] };
    const now = Date.now();
    const tagKey = (tag: string) => truncateCodePoints(normalizeSearchText(tag.trim()), 100);
    const defaultRemoveSet = new Set((input.removeTags ?? []).map(tagKey));
    const allItems: Array<{
      id: string;
      tags: string[];
      annotation: string;
      provenance_json: string;
      sourceUrl: string;
      rating: number;
      star: boolean;
      modificationTime: number;
      previous?: {
        rating: number;
        star: boolean;
        tags: string[];
        annotation?: string;
        sourceUrl?: string;
      };
    }> = [];
    let skipped = 0;
    let failed = 0;
    const touchedUids: string[] = [];

    for (let offset = 0; offset < uniqueIds.length; offset += VaultWriterGateway.MAX_ITEMS_PER_TX) {
      const slice = uniqueUpdates
        ? uniqueUpdates.slice(offset, offset + VaultWriterGateway.MAX_ITEMS_PER_TX)
        : uniqueIds.slice(offset, offset + VaultWriterGateway.MAX_ITEMS_PER_TX).map((id) => ({ id }));
      const res = await this.writer!.execute(
        (db) => {
          const readAsset = db.prepare(
            "SELECT rowid_pk, name_norm, source_url, provenance_json, star, is_deleted, modification_time FROM assets WHERE uid = ?",
          );
          const readAnn = db.prepare("SELECT annotation, annotation_norm FROM asset_annotations WHERE asset_rowid = ?");
          const readTags = db.prepare(
            "SELECT t.name FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id = ? ORDER BY t.name COLLATE NOCASE",
          );
          const updStar = db.prepare("UPDATE assets SET star = ?, modification_time = ? WHERE rowid_pk = ?");
          const updSource = db.prepare(
            "UPDATE assets SET source_url = ?, source_domain = ?, provenance_json = ?, modification_time = ? WHERE rowid_pk = ?",
          );
          const updMod = db.prepare("UPDATE assets SET modification_time = ? WHERE rowid_pk = ?");
          const delAnn = db.prepare("DELETE FROM asset_annotations WHERE asset_rowid = ?");
          const setAnn = db.prepare(
            "INSERT OR REPLACE INTO asset_annotations (asset_rowid, annotation, annotation_norm) VALUES (?, ?, ?)",
          );
          const delTags = db.prepare("DELETE FROM asset_tags WHERE asset_id = ?");
          const getT = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
          const insT = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
          const linkT = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)");

          const tagCache = new Map<string, number>();
          let sliceSkipped = 0;
          let sliceFailed = 0;
          let dirty = false;
          let tagsDirty = false;
          const sliceItems: typeof allItems = [];
          const sliceTouched: string[] = [];

          for (const spec of slice) {
            const uid = spec.id;
            const perItem = uniqueUpdates ? (spec as NonNullable<typeof input.updates>[number]) : null;
            const row = readAsset.get(uid) as
              | {
                  rowid_pk: number;
                  name_norm: string;
                  source_url: string;
                  provenance_json: string;
                  star: number;
                  is_deleted: number;
                  modification_time: number;
                }
              | undefined;
            if (!row || row.is_deleted) {
              sliceFailed += 1;
              continue;
            }
            const curAnnRow = readAnn.get(row.rowid_pk) as { annotation: string; annotation_norm: string } | undefined;
            const curTags = (readTags.pluck().all(row.rowid_pk) as string[]).map(String);

            const expectedRating = perItem ? perItem.expectedRating : input.expectedRating;
            const expectedTags = perItem ? perItem.expectedTags : input.expectedTags;
            if (expectedRating !== undefined && row.star !== expectedRating) {
              sliceSkipped += 1;
              continue;
            }
            if (expectedTags !== undefined && !sameTagList(curTags, expectedTags)) {
              sliceSkipped += 1;
              continue;
            }
            if (!perItem) {
              if (input.expectedHasTags !== undefined && !hasAllTagsNorm(curTags, input.expectedHasTags)) {
                sliceSkipped += 1;
                continue;
              }
              if (input.expectedMissingTags !== undefined && !hasNoneTagsNorm(curTags, input.expectedMissingTags)) {
                sliceSkipped += 1;
                continue;
              }
            }

            const prevRating = row.star;
            const prevTags = curTags;
            const prevAnnotation = curAnnRow?.annotation ?? "";
            const prevSourceUrl = /^https?:\/\//i.test(row.source_url) ? row.source_url : "";

            const itemSetTags = perItem ? perItem.setTags : input.setTags;
            const itemAddTags = perItem ? perItem.addTags : input.addTags;
            const itemRemoveTags = perItem ? perItem.removeTags : input.removeTags;
            const itemRating = perItem ? perItem.rating : input.rating;
            const itemAnnotation = perItem ? undefined : input.annotation;
            const itemSourceEdit = perItem ? undefined : input.sourceEdit;

            let nextTags: string[] | undefined;
            if (Array.isArray(itemSetTags)) {
              nextTags = itemSetTags;
            } else if (Array.isArray(itemAddTags) || Array.isArray(itemRemoveTags)) {
              const removeSet = perItem
                ? new Set((itemRemoveTags ?? []).map(tagKey))
                : defaultRemoveSet;
              const merged = curTags.filter((t) => !removeSet.has(tagKey(t)));
              for (const t of itemAddTags ?? []) {
                if (!merged.some((m) => tagKey(m) === tagKey(t))) merged.push(t);
              }
              nextTags = merged;
            }

            let nextAnnotation: string | undefined;
            if (itemAnnotation !== undefined) {
              nextAnnotation =
                input.annotationMode === "append" && prevAnnotation
                  ? `${prevAnnotation}\n${itemAnnotation}`
                  : itemAnnotation;
            }

            let finalSourceUrl = row.source_url;
            let finalProvenanceJson = row.provenance_json;
            let finalStar = row.star;
            let finalMod = row.modification_time;
            let finalAnnotation = prevAnnotation;

            if (itemSourceEdit !== undefined) {
              const merged = mergeSource(row.source_url, row.provenance_json, itemSourceEdit);
              if (
                !merged.changed &&
                itemSourceEdit.strategy &&
                nextTags === undefined &&
                itemRating === undefined &&
                nextAnnotation === undefined
              ) {
                sliceSkipped += 1;
                continue;
              }
              if (merged.changed) {
                const domain = normalizeSourceDomain(merged.sourceUrl);
                finalSourceUrl = merged.sourceUrl;
                finalProvenanceJson = JSON.stringify(merged.provenance);
                finalMod = now;
                updSource.run(finalSourceUrl, domain, finalProvenanceJson, now, row.rowid_pk);
              }
            }

            if (itemRating !== undefined) {
              finalStar = Math.max(0, Math.min(5, Math.trunc(itemRating)));
              finalMod = now;
              updStar.run(finalStar, now, row.rowid_pk);
            }

            if (nextAnnotation !== undefined) {
              const rawAnn = truncateCodePoints(nextAnnotation, 20_000);
              const annNorm = rawAnn ? truncateCodePoints(normalizeSearchText(rawAnn), 1024) : "";
              if (rawAnn.length === 0) delAnn.run(row.rowid_pk);
              else setAnn.run(row.rowid_pk, rawAnn, annNorm);
              finalAnnotation = rawAnn;
              finalMod = now;
              updMod.run(now, row.rowid_pk);
              upsertFtsDocument(db, row.rowid_pk, row.name_norm, annNorm, this.ftsRebuildCursor);
            }

            let finalTags = curTags;
            if (nextTags !== undefined) {
              tagsDirty = true;
              delTags.run(row.rowid_pk);
              for (const rawTag of nextTags) {
                const trimmed = rawTag.trim();
                if (!trimmed) continue;
                const norm = truncateCodePoints(normalizeSearchText(trimmed), 100);
                if (!norm) continue;
                let tagId = tagCache.get(norm);
                if (tagId === undefined) {
                  const existing = getT.get(norm) as { id: number } | undefined;
                  tagId = existing
                    ? existing.id
                    : Number(insT.run(truncateCodePoints(trimmed, 100), norm, now).lastInsertRowid);
                  tagCache.set(norm, tagId);
                }
                linkT.run(row.rowid_pk, tagId);
              }
              // Match readTags COLLATE NOCASE ordering so client undo guards stay consistent with GET /api/items/:id.
              finalTags = (readTags.pluck().all(row.rowid_pk) as string[]).map(String);
            }

            dirty = true;
            sliceTouched.push(uid);
            sliceItems.push({
              id: uid,
              tags: finalTags,
              annotation: finalAnnotation,
              provenance_json: finalProvenanceJson,
              sourceUrl: /^https?:\/\//i.test(finalSourceUrl) ? finalSourceUrl : "",
              rating: finalStar,
              star: finalStar > 0,
              modificationTime: finalMod,
              ...(includePrevious
                ? {
                    previous: {
                      rating: prevRating,
                      star: prevRating > 0,
                      tags: prevTags,
                      ...(itemAnnotation !== undefined ? { annotation: prevAnnotation } : {}),
                      ...(itemSourceEdit !== undefined ? { sourceUrl: prevSourceUrl } : {}),
                    },
                  }
                : {}),
            });
          }

          if (dirty) this.bumpMetaCounter(db, "content_revision");
          if (tagsDirty) this.bumpMetaCounter(db, "tags_revision");
          return { sliceSkipped, sliceFailed, sliceItems, sliceTouched };
        },
        { priority: "P0", estimatedItems: slice.length, label: "batch-update-assets" },
      );
      skipped += res.sliceSkipped;
      failed += res.sliceFailed;
      allItems.push(...res.sliceItems);
      touchedUids.push(...res.sliceTouched);
    }

    if (touchedUids.length > 0) {
      this.invalidateThumbnailAssets(touchedUids);
      this.invalidateCreatorsCache();
    }
    return { updated: allItems.length, skipped, failed, items: allItems };
  }

  async mutateAssets(cmd: AssetMutationCommand): Promise<{ affected: number }> {
    this.assertRunning();
    const now = Date.now();
    const priority = cmd.op === "update" ? "P0" : (cmd.priority ?? "P1");
    const estimatedItems = cmd.op === "update" ? 1 : cmd.assetUids.length;

    return this.writer!.execute(
      (db) => {
        if (cmd.op === "update") {
          const row = db.prepare("SELECT rowid_pk, name_norm, source_url, provenance_json FROM assets WHERE uid = ?").get(cmd.assetUid) as
            { rowid_pk: number; name_norm: string; source_url: string; provenance_json: string } | undefined;
          if (!row) return { affected: 0 };

          let newNameNorm = row.name_norm;
          if (cmd.name !== undefined) {
            const clean = truncateCodePoints(cmd.name.trim() || "Untitled", 512);
            newNameNorm = truncateCodePoints(normalizeSearchText(clean), 512);
            db.prepare("UPDATE assets SET name = ?, name_norm = ?, modification_time = ? WHERE rowid_pk = ?").run(
              clean,
              newNameNorm,
              now,
              row.rowid_pk,
            );
          }
          if (cmd.star !== undefined) {
            const star = Math.max(0, Math.min(5, Math.trunc(cmd.star)));
            db.prepare("UPDATE assets SET star = ?, modification_time = ? WHERE rowid_pk = ?").run(
              star,
              now,
              row.rowid_pk,
            );
          }
          if (cmd.sourceEdit !== undefined) {
            const merged = mergeSource(row.source_url, row.provenance_json, cmd.sourceEdit);
            if (!merged.changed && cmd.sourceEdit.strategy && cmd.name === undefined && cmd.tags === undefined &&
                cmd.star === undefined && cmd.annotation === undefined && cmd.folderUids === undefined)
              return { affected: 0 };
            if (merged.changed) {
              const domain = normalizeSourceDomain(merged.sourceUrl);
              db.prepare("UPDATE assets SET source_url=?,source_domain=?,provenance_json=?,modification_time=? WHERE rowid_pk=?")
                .run(merged.sourceUrl, domain, JSON.stringify(merged.provenance), now, row.rowid_pk);
            }
          }

          let currentAnnNorm =
            (
              db.prepare("SELECT annotation_norm FROM asset_annotations WHERE asset_rowid = ?").get(row.rowid_pk) as
                { annotation_norm: string } | undefined
            )?.annotation_norm ?? "";

          if (cmd.annotation !== undefined) {
            const rawAnn = truncateCodePoints(cmd.annotation, 20_000);
            currentAnnNorm = rawAnn ? truncateCodePoints(normalizeSearchText(rawAnn), 1024) : "";
            if (rawAnn.length === 0) {
              db.prepare("DELETE FROM asset_annotations WHERE asset_rowid = ?").run(row.rowid_pk);
            } else {
              db.prepare(
                "INSERT OR REPLACE INTO asset_annotations (asset_rowid, annotation, annotation_norm) VALUES (?, ?, ?)",
              ).run(row.rowid_pk, rawAnn, currentAnnNorm);
            }
            db.prepare("UPDATE assets SET modification_time = ? WHERE rowid_pk = ?").run(now, row.rowid_pk);
          }

          if (cmd.name !== undefined || cmd.annotation !== undefined) {
            upsertFtsDocument(db, row.rowid_pk, newNameNorm, currentAnnNorm, this.ftsRebuildCursor);
          }

          if (cmd.folderUids !== undefined) {
            const oldFolders = db
              .prepare("SELECT folder_id FROM asset_folders WHERE asset_id = ?")
              .all(row.rowid_pk) as Array<{ folder_id: number }>;
            for (const f of oldFolders) {
              db.prepare("UPDATE folders SET direct_count = MAX(0, direct_count - 1), updated_at = ? WHERE id = ?").run(
                now,
                f.folder_id,
              );
            }
            db.prepare("DELETE FROM asset_folders WHERE asset_id = ?").run(row.rowid_pk);
            const getF = db.prepare("SELECT id FROM folders WHERE uid = ?");
            const insF = db.prepare("INSERT OR IGNORE INTO asset_folders (asset_id, folder_id) VALUES (?, ?)");
            const incF = db.prepare("UPDATE folders SET direct_count = direct_count + 1, updated_at = ? WHERE id = ?");
            for (const fUid of new Set(cmd.folderUids)) {
              const f = getF.get(fUid) as { id: number } | undefined;
              if (f && insF.run(row.rowid_pk, f.id).changes > 0) {
                incF.run(now, f.id);
              }
            }
            this.bumpMetaCounter(db, "folder_revision");
          }

          if (cmd.tags !== undefined) {
            db.prepare("DELETE FROM asset_tags WHERE asset_id = ?").run(row.rowid_pk);
            const getT = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
            const insT = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
            const linkT = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)");
            for (const rawTag of cmd.tags) {
              const trimmed = rawTag.trim();
              if (!trimmed) continue;
              const norm = truncateCodePoints(normalizeSearchText(trimmed), 100);
              let tRow = getT.get(norm) as { id: number } | undefined;
              if (!tRow) {
                tRow = { id: Number(insT.run(truncateCodePoints(trimmed, 100), norm, now).lastInsertRowid) };
              }
              linkT.run(row.rowid_pk, tRow.id);
            }
            this.bumpMetaCounter(db, "tags_revision");
          }

          this.bumpMetaCounter(db, "content_revision");
          return { affected: 1 };
        }

        if (cmd.op === "softDelete" || cmd.op === "restoreSoftDeleted") {
          const targetFlag = cmd.op === "softDelete" ? 1 : 0;
          const ratingGuard = cmd.op === "softDelete" && cmd.onlyUnrated ? " AND star <= 0" : "";
          const upd = db.prepare(
            `UPDATE assets SET is_deleted = ?, deleted_at = ?, modification_time = ? WHERE uid = ? AND is_deleted <> ?${ratingGuard}`,
          );
          let affected = 0;
          for (const uid of cmd.assetUids) {
            affected += upd.run(targetFlag, targetFlag === 1 ? now : null, now, uid, targetFlag).changes;
          }
          if (affected > 0) {
            this.bumpMetaCounter(db, "content_revision");
            this.bumpMetaCounter(db, "tags_revision");
          }
          return { affected };
        }

        if (cmd.op === "hardDelete") {
          let affected = 0;
          let foldersChanged = false;
          const seq = this.bumpMetaCounter(db, "mutation_seq");
          const newlyUnreferencedBlobIds: number[] = [];
          const touchedTagIds = new Set<number>();

          for (const uid of cmd.assetUids) {
            const row = db
              .prepare("SELECT rowid_pk, blob_id FROM assets WHERE uid = ? AND (? = 0 OR is_deleted = 1)")
              .get(uid, cmd.onlyDeleted ? 1 : 0) as { rowid_pk: number; blob_id: number } | undefined;
            if (!row) continue;

            // Collect attached tag IDs before CASCADE delete so orphan pruning only probes touched tags
            const linkedTags = db
              .prepare("SELECT tag_id FROM asset_tags WHERE asset_id = ?")
              .all(row.rowid_pk) as Array<{ tag_id: number }>;
            for (const t of linkedTags) touchedTagIds.add(t.tag_id);

            // Decrement folders.direct_count
            const linkedFolders = db
              .prepare("SELECT folder_id FROM asset_folders WHERE asset_id = ?")
              .all(row.rowid_pk) as Array<{ folder_id: number }>;
            for (const f of linkedFolders) {
              db.prepare("UPDATE folders SET direct_count = MAX(0, direct_count - 1), updated_at = ? WHERE id = ?").run(
                now,
                f.folder_id,
              );
              foldersChanged = true;
            }
            db.prepare("DELETE FROM asset_folders WHERE asset_id = ?").run(row.rowid_pk);
            deleteFtsDocument(db, row.rowid_pk, this.ftsRebuildCursor);
            db.prepare("DELETE FROM assets WHERE rowid_pk = ?").run(row.rowid_pk);

            // Update blob ref_count; if zero -> transition to pending_gc + record color tombstone
            const blob = db.prepare("SELECT ref_count, created_seq FROM blobs WHERE id = ?").get(row.blob_id) as {
              ref_count: number;
              created_seq: number;
            };
            const nextRef = Math.max(0, blob.ref_count - 1);
            if (nextRef === 0) {
              db.prepare(
                `UPDATE blobs
                 SET ref_count = 0,
                     gc_state = 'pending_gc',
                     unreferenced_seq = MAX(created_seq, ?),
                     gc_marked_at = ?
                 WHERE id = ?`,
              ).run(seq, now, row.blob_id);
              newlyUnreferencedBlobIds.push(row.blob_id);
            } else {
              db.prepare("UPDATE blobs SET ref_count = ? WHERE id = ?").run(nextRef, row.blob_id);
            }
            affected += 1;
          }

          if (newlyUnreferencedBlobIds.length > 0) {
            const newColorRev = this.bumpMetaCounter(db, "color_revision");
            const insTomb = db.prepare("INSERT OR IGNORE INTO blob_color_tombstones (rev, blob_id) VALUES (?, ?)");
            for (const bid of newlyUnreferencedBlobIds) {
              insTomb.run(newColorRev, bid);
            }
          }
          if (affected > 0) {
            // Prune zero-reference orphan tags ONLY among tags touched by this hardDelete slice
            if (touchedTagIds.size > 0) {
              const pruneTag = db.prepare(
                "DELETE FROM tags WHERE id = ? AND NOT EXISTS (SELECT 1 FROM asset_tags WHERE asset_tags.tag_id = ? LIMIT 1)",
              );
              for (const tagId of touchedTagIds) {
                pruneTag.run(tagId, tagId);
              }
              this.bumpMetaCounter(db, "tags_revision");
            }
            if (foldersChanged) {
              this.bumpMetaCounter(db, "folder_revision");
            }
            this.bumpMetaCounter(db, "content_revision");
          }
          return { affected };
        }

        throw new VaultValidationError("Unsupported asset mutation");
      },
      { priority, estimatedItems, label: `asset-${cmd.op}` },
    ).then((res) => {
      if (res.affected > 0) {
        if (cmd.op === "update") this.invalidateThumbnailAssets([cmd.assetUid]);
        else this.invalidateThumbnailAssets(cmd.assetUids);
        if (cmd.op !== "update" || cmd.star !== undefined || cmd.folderUids !== undefined) {
          this.invalidateCreatorsCache();
        }
      }
      return res;
    });
  }

  async mutateTags(cmd: TagMutationCommand): Promise<{ affected: number }> {
    this.assertRunning();
    return this.writer!.execute(
      (db) => {
        if (cmd.op === "rename") {
          const oldNorm = truncateCodePoints(normalizeSearchText(cmd.oldName.trim()), 100);
          const newTrim = truncateCodePoints(cmd.newName.trim(), 100);
          const newNorm = truncateCodePoints(normalizeSearchText(newTrim), 100);
          if (!newNorm) throw new VaultValidationError("New tag name cannot be empty");
          const oldRow = db.prepare("SELECT id FROM tags WHERE name_norm = ?").get(oldNorm) as
            { id: number } | undefined;
          if (!oldRow) return { affected: 0 };

          const conflict = db.prepare("SELECT id FROM tags WHERE name_norm = ?").get(newNorm) as
            { id: number } | undefined;
          if (conflict && conflict.id !== oldRow.id) {
            // Merge into existing canonical tag
            db.prepare(
              "INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) SELECT asset_id, ? FROM asset_tags WHERE tag_id = ?",
            ).run(conflict.id, oldRow.id);
            db.prepare(
              "INSERT OR IGNORE INTO tag_group_members (group_id, tag_id) SELECT group_id, ? FROM tag_group_members WHERE tag_id = ?",
            ).run(conflict.id, oldRow.id);
            db.prepare("DELETE FROM tags WHERE id = ?").run(oldRow.id);
          } else {
            db.prepare("UPDATE tags SET name = ?, name_norm = ? WHERE id = ?").run(newTrim, newNorm, oldRow.id);
          }
          this.bumpMetaCounter(db, "content_revision");
          this.bumpMetaCounter(db, "tags_revision");
          return { affected: 1 };
        }
        if (cmd.op === "delete") {
          const norm = truncateCodePoints(normalizeSearchText(cmd.name.trim()), 100);
          const res = db.prepare("DELETE FROM tags WHERE name_norm = ?").run(norm);
          if (res.changes > 0) {
            this.bumpMetaCounter(db, "content_revision");
            this.bumpMetaCounter(db, "tags_revision");
          }
          return { affected: res.changes };
        }
        return { affected: 0 };
      },
      { priority: "P0", label: `tag-${cmd.op}` },
    );
  }

  async listRegionAnnotations(itemId: string, rootFolderUid: string | null, allowDeleted: boolean, targetKind?: MediaAccessRequest["targetKind"]) {
    this.assertRunning();
    const access = await this.checkMediaAccess({ assetUid: itemId, rootFolderUid, targetKind, allowDeleted, now: Date.now() });
    if (!access.allowed) return null;
    return this.readPool!.listRegionAnnotations(itemId);
  }

  async createRegionAnnotation(input: Omit<StoredRegionAnnotation, "id" | "createdAt" | "updatedAt">) {
    this.assertRunning();
    return this.writer!.execute((db) => {
      if (!db.prepare("SELECT 1 FROM assets WHERE uid = ?").get(input.itemId)) return null;
      const { count } = db.prepare("SELECT COUNT(*) AS count FROM item_region_annotations WHERE asset_uid = ?")
        .get(input.itemId) as { count: number };
      if (count >= 200) throw Object.assign(new Error("单张素材最多添加 200 条区域批注"), { statusCode: 400 });
      const now = Date.now();
      const annotation = { ...input, id: randomUUID(), createdAt: now, updatedAt: now };
      db.prepare(`INSERT INTO item_region_annotations (id, asset_uid, x, y, width, height, note, color, created_at, updated_at)
        VALUES (@id, @itemId, @x, @y, @width, @height, @note, @color, @createdAt, @updatedAt)`).run(annotation);
      return annotation;
    }, { priority: "P0", label: "annotation-create" });
  }

  async updateRegionAnnotation(itemId: string, id: string, patch: Partial<Pick<StoredRegionAnnotation, "x" | "y" | "width" | "height" | "note" | "color">>) {
    this.assertRunning();
    return this.writer!.execute((db) => {
      const current = db.prepare(`SELECT x, y, width, height, note, color, created_at AS createdAt
        FROM item_region_annotations WHERE asset_uid = ? AND id = ?`).get(itemId, id) as
        Omit<StoredRegionAnnotation, "id" | "itemId" | "updatedAt"> | undefined;
      if (!current) return null;
      const next = { ...current, ...patch, itemId, id, updatedAt: Date.now() };
      next.width = Math.min(next.width, 1 - next.x);
      next.height = Math.min(next.height, 1 - next.y);
      db.prepare(`UPDATE item_region_annotations SET x=@x, y=@y, width=@width, height=@height,
        note=@note, color=@color, updated_at=@updatedAt WHERE asset_uid=@itemId AND id=@id`).run(next);
      return next;
    }, { priority: "P0", label: "annotation-update" });
  }

  async deleteRegionAnnotation(itemId: string, id: string) {
    this.assertRunning();
    return this.writer!.execute((db) => db.prepare(
      "DELETE FROM item_region_annotations WHERE asset_uid = ? AND id = ?"
    ).run(itemId, id).changes > 0, { priority: "P0", label: "annotation-delete" });
  }

  async mutateWorkspace(cmd: WorkspaceMutationCommand): Promise<void> {
    this.assertRunning();
    const now = Date.now();
    await this.writer!.execute(
      (db) => {
        switch (cmd.op) {
          case "upsertTimelineBookmark":
            db.prepare(
              `INSERT INTO item_timeline_bookmarks (id, asset_uid, time_sec, frame_index, note, color, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET time_sec=excluded.time_sec, frame_index=excluded.frame_index,
                 note=excluded.note, color=excluded.color, updated_at=excluded.updated_at
               WHERE item_timeline_bookmarks.asset_uid = excluded.asset_uid`,
            ).run(
              cmd.id,
              cmd.assetUid,
              cmd.timeSec,
              cmd.frameIndex ?? null,
              cmd.note ?? "",
              cmd.color ?? "#6ee7b7",
              now,
              now,
            );
            break;
          case "deleteTimelineBookmark":
            db.prepare("DELETE FROM item_timeline_bookmarks WHERE id = ?").run(cmd.id);
            break;
          case "createShare": {
            db.prepare(
              `INSERT INTO shares (id, name, root_folder_uid, target_kind, token_hash, password_hash, password_salt, allow_original_download, status, created_at, updated_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
            ).run(
              cmd.id,
              cmd.name,
              cmd.rootFolderUid,
              cmd.targetKind ?? "folder",
              cmd.tokenHash,
              cmd.passwordHash ?? null,
              cmd.passwordSalt ?? null,
              cmd.allowOriginalDownload === false ? 0 : 1,
              now,
              now,
              cmd.expiresAt ?? null,
            );
            if (!db.prepare("SELECT 1 FROM share_targets WHERE id=? AND target_name IS NOT NULL").get(cmd.id))
              throw new VaultValidationError("分享对象不存在或已删除");
            break;
          }
          case "updateShare": {
            const validTarget = db.prepare(`SELECT 1 FROM share_targets WHERE id=? AND
              ((target_kind='folder' AND EXISTS(SELECT 1 FROM folders WHERE uid=?))
                OR (target_kind!='folder' AND root_folder_uid=? AND target_name IS NOT NULL))`)
              .get(cmd.id, cmd.rootFolderUid, cmd.rootFolderUid);
            if (!validTarget) {
              throw new VaultValidationError("分享对象不存在或已变更");
            }
            db.prepare(
              `UPDATE shares SET
                 name = ?, root_folder_uid = ?, expires_at = ?,
                 allow_original_download = ?, password_hash = ?, password_salt = ?,
                 session_version = session_version + ?, updated_at = ?
               WHERE id = ?`,
            ).run(
              cmd.name,
              cmd.rootFolderUid,
              cmd.expiresAt,
              cmd.allowOriginalDownload ? 1 : 0,
              cmd.passwordHash,
              cmd.passwordSalt,
              cmd.incrementSessionVersion ? 1 : 0,
              now,
              cmd.id,
            );
            break;
          }
          case "rotateShareToken":
            db.prepare(
              `UPDATE shares SET token_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?`,
            ).run(cmd.tokenHash, now, cmd.id);
            break;
          case "recordShareAccess":
            db.prepare(
              `UPDATE shares SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?`,
            ).run(now, cmd.id);
            break;
          case "revokeShare":
            db.prepare("UPDATE shares SET status = 'revoked', revoked_at = ?, updated_at = ?, session_version = session_version + 1 WHERE id = ?").run(
              now,
              now,
              cmd.id,
            );
            break;
        }
      },
      { priority: "P0", label: `workspace-${cmd.op}` },
    );
  }

  // ---- Protection, Restore, Backup, GC, Audit, FTS Atomic Rebuild ----

  async createSnapshot(kind: SnapshotKind = "manual"): Promise<SnapshotRecord> {
    this.assertRunning();
    return this.protection!.createSnapshot(kind);
  }

  listSnapshots(): SnapshotRecord[] {
    return this.protection?.listSnapshots() ?? [];
  }

  async deleteSnapshot(snapshotId: string): Promise<boolean> {
    this.assertRunning();
    return this.protection!.deleteSnapshot(snapshotId);
  }

  async restoreSnapshot(
    snapshotId: string,
    opts?: {
      deepVerifyHashes?: boolean;
      injectCrashAt?: "PREPARING" | "BETWEEN_RENAMES" | "AFTER_SWAP_BEFORE_COMMIT" | "AFTER_COMMIT_BEFORE_UNLINK";
    },
  ): Promise<RestoreResult> {
    this.assertRunning();
    this.assertNoSimilarityScan();
    return this.recovery!.restoreSnapshot(snapshotId, opts);
  }

  async runExternalBackup(targetDir: string, opts?: { deepVerify?: boolean }): Promise<ExternalBackupResult> {
    this.assertRunning();
    return this.protection!.runExternalBackup(targetDir, opts);
  }

  async runGcCycle(opts?: { maxObjects?: number }): Promise<GcRunReport> {
    this.assertRunning();
    return this.objectStore!.runGcCycle(opts);
  }

  async pruneColorTombstones(): Promise<number> {
    this.assertRunning();
    return this.colorEngine!.pruneTombstones(this.writer!);
  }

  async runAudit(opts?: {
    verifyObjectHashes?: boolean;
    verifySizes?: boolean;
    repairCounts?: boolean;
    cleanOrphans?: boolean;
    concurrency?: number;
  }): Promise<AuditReport> {
    this.assertRunning();
    return this.audit!.runAudit(opts);
  }

  /**
   * True zero-mixed-visibility atomic FTS5 rebuild:
   * - Sets `this.ftsRebuildCursor` so concurrent live imports/updates/hardDeletes dual-write to `assets_fts_next`
   *   for all rows <= cursor!
   * - Final atomic swap transaction catches any remaining rows > cursor BEFORE `DROP assets_fts; RENAME assets_fts_next`.
   */
  async rebuildFtsIndexAtomically(
    targetVersion: number,
    maxRowsPerSlice = 500,
    onAfterSlice?: (cursor: number) => Promise<void>,
  ): Promise<{ rowsIndexed: number }> {
    this.assertRunning();
    if (this.ftsRebuildInProgress) {
      throw new VaultUnavailableError("An FTS5 atomic rebuild is already in progress");
    }
    this.ftsRebuildInProgress = true;
    const maxBytesPerSlice = 32 * 1024 * 1024;
    try {
      await this.writer!.execute(
        (db) => {
          db.exec("DROP TABLE IF EXISTS assets_fts_next");
          db.exec("CREATE VIRTUAL TABLE assets_fts_next USING fts5(name_norm, annotation_norm, tokenize='trigram')");
        },
        { priority: "P2", label: "fts-rebuild-init" },
      );

      let cursor = 0;
      let total = 0;
      this.ftsRebuildCursor = 0;
      while (true) {
        const slice = await this.writer!.execute<{ nextCursor: number; count: number }>(
          (db) => {
            const rows = db
              .prepare(
                `SELECT a.rowid_pk, a.name_norm, COALESCE(aa.annotation_norm, '') AS annotation_norm
                 FROM assets a
                 LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
                 WHERE a.rowid_pk > ?
                 ORDER BY a.rowid_pk ASC
                 LIMIT ?`,
              )
              .all(cursor, Math.min(VaultWriterGateway.MAX_ITEMS_PER_TX, maxRowsPerSlice)) as Array<{
              rowid_pk: number;
              name_norm: string;
              annotation_norm: string;
            }>;
            const del = db.prepare("DELETE FROM assets_fts_next WHERE rowid = ?");
            const ins = db.prepare("INSERT INTO assets_fts_next (rowid, name_norm, annotation_norm) VALUES (?, ?, ?)");
            let bytes = 0;
            let lastId = cursor;
            let count = 0;
            for (const r of rows) {
              const est = Buffer.byteLength(r.name_norm, "utf8") + Buffer.byteLength(r.annotation_norm, "utf8") * 4;
              if (count > 0 && bytes + est > maxBytesPerSlice) break;
              del.run(r.rowid_pk);
              ins.run(r.rowid_pk, r.name_norm, r.annotation_norm);
              bytes += est;
              lastId = r.rowid_pk;
              count += 1;
            }
            this.ftsRebuildCursor = lastId;
            return { nextCursor: lastId, count };
          },
          { priority: "P2", label: "fts-rebuild-slice" },
        );
        total += slice.count;
        if (slice.count === 0) break;
        cursor = slice.nextCursor;
        if (onAfterSlice) await onAfterSlice(cursor);
      }

      // Final atomic swap catches any newly inserted rows > cursor in the exact same transaction
      await this.writer!.execute(
        (db) => {
          const tail = db
            .prepare(
              `SELECT a.rowid_pk, a.name_norm, COALESCE(aa.annotation_norm, '') AS annotation_norm
               FROM assets a
               LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
               WHERE a.rowid_pk > ?`,
            )
            .all(cursor) as Array<{ rowid_pk: number; name_norm: string; annotation_norm: string }>;
          const del = db.prepare("DELETE FROM assets_fts_next WHERE rowid = ?");
          const ins = db.prepare("INSERT INTO assets_fts_next (rowid, name_norm, annotation_norm) VALUES (?, ?, ?)");
          for (const r of tail) {
            del.run(r.rowid_pk);
            ins.run(r.rowid_pk, r.name_norm, r.annotation_norm);
            total += 1;
          }
          db.exec("DROP TABLE assets_fts");
          db.exec("ALTER TABLE assets_fts_next RENAME TO assets_fts");
          db.prepare("UPDATE meta SET value = ? WHERE key = 'fts_version'").run(String(targetVersion));
          this.bumpMetaCounter(db, "content_revision");
        },
        { priority: "P2", label: "fts-rebuild-swap" },
      );
      return { rowsIndexed: total };
    } finally {
      this.ftsRebuildCursor = null;
      this.ftsRebuildInProgress = false;
    }
  }

  /** Test helper gated by options.allowTestSql === true */
  async debugRawReadSql(sql: string, timeoutMs: number): Promise<unknown> {
    this.assertRunning();
    return this.readPool!.debugRawSql(sql, timeoutMs);
  }

  private bumpMetaCounter(db: Database.Database, key: string): number {
    return bumpMetaRevision(db, key);
  }
}

export { RecoveryCoordinator };
