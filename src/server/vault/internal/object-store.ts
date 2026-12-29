import { indexImage, type ImageVersion } from "./creator-images.js";
import { CreatorInputError } from "./creators.js";
import { saveBatchProgress, type SyncPlan } from "./creator-sync.js";
import { syncPolicy } from "./sync-settings.js";
import { conversionDefaults } from "./creator-tasks.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { link, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { classifyMediaType } from "../../media-types.js";
import { mimeForExtension } from "../../lib/paths.js";
import { materializePalette } from "../color-core.js";
import { upsertFtsDocument } from "./fts-sync.js";
import type { ObjectLeaseManager } from "./lease-manager.js";
import {
  computeFileStatSig,
  durableRename,
  durableUnlink,
  getAvailableDiskBytes,
} from "./portability-fs.js";
import { bumpMetaRevision, normalizeSearchText, truncateCodePoints } from "./schema.js";
import { VaultWriterGateway } from "./writer-gateway.js";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_FREE_SPACE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB floor
const MAX_STAGING_CAP_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB cap
const SMALL_REHASH_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MiB
const SMALL_FILE_FAST_PATH_BYTES = 4 * 1024 * 1024; // 4 MiB single-read fast-path for bulk ingest
const STREAM_HIGH_WATER_MARK = 256 * 1024; // 256 KiB high-throughput streaming buffer

export class MissingImportFolderError extends Error {}

export class InsufficientStorageError extends Error {
  readonly statusCode = 507;
  constructor(message: string) {
    super(message);
    this.name = "InsufficientStorageError";
  }
}

export interface ProtectionCheckPort {
  isFailClosed(): boolean;
  hasUnindexedProtectedSnapshots(): boolean;
  isHashProtected(contentHash: string): boolean;
}

export interface ImportAssetInput {
  conversion?: { uid:string; version:string; replace:boolean; taskId:number };
  creatorSync?: { image?: ImageVersion; upgrade?: {uid:string; version:string}; aliases?:string[]; creatorId: string; key: string; md5: string; work?:{id:string;page:number}; planId: string; next: number; postIndex?: number; keepCursor?: boolean };
  sourcePath?: string;
  sourceBuffer?: Buffer;
  precomputedSha256?: string;
  requestKey?: string;
  name: string;
  ext?: string;
  mediaType?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  annotation?: string;
  provenance?: import("../../source-provenance.js").SourceProvenance;
  sourceUrl?: string;
  sourceDomain?: string;
  btime?: number;
  mtime?: number;
  star?: number;
  folderUids?: string[];
  requireFolders?: boolean;
  tags?: string[];
  palettes?: unknown;
  uid?: string;
  modificationTime?: number;
  isDeleted?: boolean;
  deletedAt?: number | null;
}

export interface PreparedObjectResult {
  contentHash: string;
  size: number;
  fileStatSig: string;
  deduplicated: boolean;
}

export interface PreparedBatchAsset {
  input: ImportAssetInput;
  prepared: PreparedObjectResult;
}

export interface BatchCommitResult {
  imported: number;
  deduplicated: number;
  replayed: number;
}

export interface PreparedSyncObject {
  contentHash: string;
  size: number;
  fileStatSig: string;
  deduplicated: boolean;
  dstPath: string;
  release: () => void;
}

export type CreatorSyncBatchEntry =
  | { kind: "done"; postIndex: number; key: string; keepCursor: boolean }
  | { kind: "skip"; postIndex: number; key: string; keepCursor: boolean }
  | {
      kind: "reuse";
      postIndex: number;
      key: string;
      md5: string;
      aliases?: string[];
      work?: { id: string; page: number };
      matchAssetId?: number;
      keepCursor: boolean;
      discardPrepared?: PreparedSyncObject;
    }
  | {
      kind: "newAsset";
      postIndex: number;
      key: string;
      md5: string;
      aliases?: string[];
      work?: { id: string; page: number };
      name: string;
      ext: string;
      width: number;
      height: number;
      sourceUrl: string;
      sourceDomain: string;
      tags: string[];
      image?: ImageVersion;
      prepared: PreparedSyncObject;
      keepCursor: boolean;
    }
  | {
      kind: "upgrade";
      postIndex: number;
      key: string;
      md5: string;
      aliases?: string[];
      work?: { id: string; page: number };
      ext: string;
      width: number;
      height: number;
      sourceUrl: string;
      sourceDomain: string;
      image?: ImageVersion;
      upgrade: { uid: string; version: string };
      prepared: PreparedSyncObject;
      keepCursor: boolean;
    };

export interface CreatorSyncBatchResult {
  plan: SyncPlan;
  imported: number;
  reused: number;
  upgraded: number;
  skipped: number;
}

export interface ImportAssetOutput {
  assetUid: string;
  assetRowid: number;
  blobId: number;
  contentHash: string;
  size: number;
  deduplicated: boolean;
  idempotentReplay: boolean;
  isDeleted: boolean;
}

export interface GcRunReport {
  scanned: number;
  deleted: number;
  deletedBytes: number;
  skippedProtected: number;
  skippedBusy: number;
  abortedFailClosed: boolean;
}

export const STAGING_PUBLISH_RE = /^publish-([0-9a-f]{64})-.+\.tmp$/;

export interface StagingReplayReport {
  replayed: number;
  removedRedundant: number;
  quarantinedCorrupt: number;
}

export function objectRelativePath(contentHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(contentHash)) {
    throw new Error(`Invalid sha256 content_hash: ${contentHash}`);
  }
  const b1 = contentHash.slice(0, 2);
  const b2 = contentHash.slice(2, 3);
  return join("objects", b1, b2, contentHash);
}

export function objectAbsolutePath(canonicalVaultRoot: string, contentHash: string): string {
  return join(canonicalVaultRoot, objectRelativePath(contentHash));
}

export async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { sha256: hash.digest("hex"), size };
}

export function computeMaxInFlightStagingBytes(freeBytes: number): number {
  if (freeBytes <= MIN_FREE_SPACE_BYTES) return 0;
  return Math.min(MAX_STAGING_CAP_BYTES, Math.floor((freeBytes - MIN_FREE_SPACE_BYTES) * 0.25));
}

/**
 * S2 ObjectStore:
 * - Fixed 4096-bucket SHA-256 immutable CAS (`objects/ab/c/<hash>`).
 * - Two-stage causal publish: Stage 1 staging fsync + PublishLease + durableRename -> Stage 2 Writer commit.
 * - Startup `staging/publish-<sha256>-*` replay before GC opens.
 * - GC with `objects_indexed = 0` fail-closed guard, pending/failed derived_jobs cleanup, and batch color tombstones.
 */
export class ObjectStore {
  private inFlightStagingBytes = 0;
  private readonly ensuredBuckets = new Set<string>();
  private stagingDirReady = false;
  private knownHashes: Set<string> | null = null;
  private cachedFolderIdByUid: Map<string, number> | null = null;
  private diskFreeCache: { at: number; bytes: number } | null = null;

  private async getCachedFreeBytes(): Promise<number> {
    if (this.diskFreeCache && Date.now() - this.diskFreeCache.at < 5_000) {
      return this.diskFreeCache.bytes;
    }
    const bytes = await getAvailableDiskBytes(this.canonicalVaultRoot);
    this.diskFreeCache = { at: Date.now(), bytes };
    return bytes;
  }

  seedBulkCaches(knownHashes: Set<string>, folderIdByUid: Map<string, number>): void {
    this.knownHashes = knownHashes;
    this.cachedFolderIdByUid = folderIdByUid;
  }

  clearBulkCaches(): void {
    this.knownHashes = null;
    this.cachedFolderIdByUid = null;
  }

  constructor(
    readonly canonicalVaultRoot: string,
    private readonly leases: ObjectLeaseManager,
    private readonly writer: VaultWriterGateway,
    private readonly protection: ProtectionCheckPort,
    private readonly opts?: {
      bypassFreeSpaceCheck?: boolean;
      getFtsRebuildCursor?: () => number | null;
    },
  ) {}

  async publishAndImportAsset(input: ImportAssetInput, edit?: { uid: string; version: string; text: string }): Promise<ImportAssetOutput> {
    const opId = `import:${randomUUID()}`;
    const opHandle = this.leases.beginOperation(opId, "import");
    const stagingDir = join(this.canonicalVaultRoot, "staging");
    await mkdir(stagingDir, { recursive: true });

    const srcBytes = input.sourceBuffer;
    const srcSize = srcBytes ? srcBytes.length : (await stat(input.sourcePath!)).size;
    if (!this.opts?.bypassFreeSpaceCheck) {
      const freeBytes = await this.getCachedFreeBytes();
      const maxStaging = computeMaxInFlightStagingBytes(freeBytes);
      if (maxStaging === 0 || this.inFlightStagingBytes + srcSize > maxStaging) {
        opHandle.end();
        throw new InsufficientStorageError(
          `Insufficient disk space for staging (free=${freeBytes}, needed=${srcSize}, cap=${maxStaging})`,
        );
      }
    }

    this.inFlightStagingBytes += srcSize;
    let stagingTmpPath: string | null = null;
    let publishLease: Awaited<ReturnType<ObjectLeaseManager["acquirePublish"]>> | null = null;

    try {
      const safeOp = opId.replace(/[^a-zA-Z0-9_-]/g, "_");
      let contentHash: string;
      let totalBytes: number;

      if (srcBytes) {
        contentHash =
          input.precomputedSha256 && /^[0-9a-f]{64}$/.test(input.precomputedSha256)
            ? input.precomputedSha256
            : createHash("sha256").update(srcBytes).digest("hex");
        totalBytes = srcBytes.length;
        // Write directly to publish-<sha256>-<opId>.tmp so crash-replay sees it without a second rename.
        stagingTmpPath = join(stagingDir, `publish-${contentHash}-${safeOp}.tmp`);
        const outHandle = await open(stagingTmpPath, "wx");
        try {
          await outHandle.writeFile(srcBytes);
          await outHandle.sync();
        } finally {
          await outHandle.close();
        }
      } else {
        // Stream source into staging while hashing SHA-256
        const initialTmp = join(stagingDir, `upload-${opId.replace(/[:/\\]/g, "_")}.tmp`);
        const hash = createHash("sha256");
        totalBytes = 0;
        const outHandle = await open(initialTmp, "wx");
        try {
          for await (const chunk of createReadStream(input.sourcePath!, { highWaterMark: STREAM_HIGH_WATER_MARK })) {
            totalBytes += chunk.length;
            hash.update(chunk);
            await outHandle.writeFile(chunk);
          }
          await outHandle.sync();
        } finally {
          await outHandle.close();
        }

        contentHash = hash.digest("hex");
        // Rename to deterministic `publish-<sha256>-<opId>.tmp` so Windows power-loss replay can recover it
        stagingTmpPath = join(stagingDir, `publish-${contentHash}-${safeOp}.tmp`);
        await durableRename(initialTmp, stagingTmpPath);
      }

      // Acquire PublishLease BEFORE inspecting or touching `objects/`
      publishLease = await this.leases.acquirePublish(opId, contentHash);
      const dstPath = objectAbsolutePath(this.canonicalVaultRoot, contentHash);
      let deduplicated = false;

      if (existsSync(dstPath)) {
        deduplicated = true;
        // Verify existing object integrity according to <=64MiB vs >64MiB rule
        const needsRehash = await this.shouldRehashExistingObject(dstPath, contentHash, totalBytes);
        if (needsRehash) {
          const verified = await sha256File(dstPath);
          if (verified.sha256 !== contentHash || verified.size !== totalBytes) {
            // Quarantine corrupt target & self-heal from verified staging copy
            const quarantineDir = join(stagingDir, "quarantine");
            await mkdir(quarantineDir, { recursive: true });
            await durableRename(dstPath, join(quarantineDir, `${Date.now()}_corrupt_${contentHash}`));
            await durableRename(stagingTmpPath, dstPath, { setReadOnlyPosix: true });
            stagingTmpPath = null;
            deduplicated = false;
          } else {
            await durableUnlink(stagingTmpPath, { ignoreMissing: true });
            stagingTmpPath = null;
          }
        } else {
          await durableUnlink(stagingTmpPath, { ignoreMissing: true });
          stagingTmpPath = null;
        }
      } else {
        await durableRename(stagingTmpPath, dstPath, { setReadOnlyPosix: true });
        stagingTmpPath = null;
      }

      const fileStatSig = await computeFileStatSig(dstPath);
      const now = Date.now();
      const matPalette = materializePalette(input.palettes ?? []);
      const cleanName = truncateCodePoints(input.name || "Untitled", 512);
      const nameNorm = truncateCodePoints(normalizeSearchText(cleanName), 512);
      const rawAnnotation = input.annotation ? truncateCodePoints(input.annotation, 20_000) : "";
      const annotationNorm = rawAnnotation ? truncateCodePoints(normalizeSearchText(rawAnnotation), 1024) : "";
      const estimatedWalBytes =
        8192 +
        Buffer.byteLength(cleanName, "utf8") * 4 +
        Buffer.byteLength(rawAnnotation, "utf8") * 4 +
        Buffer.byteLength(matPalette.palettesJson, "utf8") * 2;

      // Stage 2: Single Writer short transaction (BEGIN IMMEDIATE, synchronous=FULL)
      let result: ImportAssetOutput;
      try {
        result = await this.writer.execute<ImportAssetOutput>(
        (db) => {
          if (input.requestKey) {
            const existingReq = db
              .prepare(
                `SELECT ir.asset_id, ir.asset_uid, a.blob_id, a.is_deleted, b.content_hash, b.size
                 FROM import_requests ir
                 JOIN assets a ON a.rowid_pk = ir.asset_id
                 JOIN blobs b ON b.id = a.blob_id
                 WHERE ir.request_key = ?`,
              )
              .get(input.requestKey) as
              | {
                  asset_id: number;
                  asset_uid: string;
                  blob_id: number;
                  is_deleted: number;
                  content_hash: string;
                  size: number;
                }
              | undefined;
            if (existingReq) {
              const allowFullSyncRecovery =
                existingReq.is_deleted === 1 &&
                Boolean(input.creatorSync) &&
                Boolean(
                  db
                    .prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id = ? AND json_extract(plan, '$.full') = 1")
                    .get(input.creatorSync!.creatorId),
                );
              if (!allowFullSyncRecovery) {
                return {
                  assetUid: existingReq.asset_uid,
                  assetRowid: existingReq.asset_id,
                  blobId: existingReq.blob_id,
                  contentHash: existingReq.content_hash,
                  size: existingReq.size,
                  deduplicated: true,
                  idempotentReplay: true,
                  isDeleted: existingReq.is_deleted === 1,
                };
              }
            }
          }

          const seqRow = db.prepare("SELECT value FROM meta WHERE key = 'mutation_seq'").get() as { value: string };
          const nextSeq = Number(seqRow.value) + 1;
          db.prepare("UPDATE meta SET value = ? WHERE key = 'mutation_seq'").run(String(nextSeq));

          const colorRevRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as {
            value: string;
          };
          let colorRev = Number(colorRevRow.value);

          const existingBlob = db
            .prepare("SELECT id, gc_state FROM blobs WHERE content_hash = ?")
            .get(contentHash) as { id: number; gc_state: string } | undefined;

          let blobId: number;
          const ext = (input.ext ?? "").replace(/^\./, "").toLowerCase();
          const width = Math.max(0, Math.trunc(input.width ?? 0));
          const height = Math.max(0, Math.trunc(input.height ?? 0));
          const aspectRatio = width > 0 && height > 0 ? width / height : 1.0;

          if (existingBlob) {
            const resurrected = existingBlob.gc_state === "pending_gc";
            if (resurrected) {
              colorRev += 1;
              db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(colorRev));
            }
            const upd = db
              .prepare(
                `UPDATE blobs
                 SET ref_count = ref_count + 1,
                     gc_state = 'live',
                     unreferenced_seq = NULL,
                     gc_marked_at = NULL,
                     verified_at = ?,
                     file_stat_sig = ?,
                     color_updated_rev = CASE WHEN ? = 1 THEN ? ELSE color_updated_rev END
                 WHERE id = ? AND gc_state IN ('live', 'pending_gc')`,
              )
              .run(now, fileStatSig, resurrected ? 1 : 0, colorRev, existingBlob.id);
            if (upd.changes !== 1) {
              throw new Error(`Failed to increment ref_count for blob ${existingBlob.id} (gc_state=${existingBlob.gc_state})`);
            }
            blobId = existingBlob.id;
          } else {
            colorRev += 1;
            db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(colorRev));
            const ins = db
              .prepare(
                `INSERT INTO blobs (
                  content_hash, size, detected_mime, canonical_ext, width, height, aspect_ratio, duration_ms,
                  palette_version, color_updated_rev, palettes_json, palette_primary_css, palette_presence,
                  palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                  palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                  verified_at, file_stat_sig, ref_count, created_seq, gc_state, created_at
                ) VALUES (
                  ?, ?, ?, ?, ?, ?, ?, ?,
                  1, ?, ?, ?, ?,
                  ?, ?, ?, ?, ?,
                  ?, ?, ?, ?, ?,
                  ?, ?, 1, ?, 'live', ?
                )`,
              )
              .run(
                contentHash,
                totalBytes,
                mimeForExtension(ext),
                ext,
                width,
                height,
                aspectRatio,
                Math.max(0, Math.trunc(input.durationMs ?? 0)),
                colorRev,
                matPalette.palettesJson,
                matPalette.palettePrimaryCss,
                matPalette.palettePresence,
                matPalette.palette0Rgb,
                matPalette.palette0Ratio,
                matPalette.palette0L,
                matPalette.palette0A,
                matPalette.palette0B,
                matPalette.palette1Rgb,
                matPalette.palette1Ratio,
                matPalette.palette1L,
                matPalette.palette1A,
                matPalette.palette1B,
                now,
                fileStatSig,
                nextSeq,
                now,
              );
            blobId = Number(ins.lastInsertRowid);
          }

          const conversion = input.conversion;
          if (conversion) {
            const source = db.prepare(`SELECT 1 FROM assets a JOIN blobs b ON a.blob_id=b.id JOIN creator_tasks t ON t.id=?
              WHERE a.uid=? AND b.content_hash=? AND a.is_deleted=0 AND t.state='running' AND t.target=a.uid`)
              .get(conversion.taskId,conversion.uid,conversion.version);
            if (!source) throw new Error("原件或转换任务已变化");
            db.prepare("UPDATE creator_tasks SET state='completed',updated=?,detail=? WHERE id=?")
              .run(now,conversion.replace ? "已转换原件" : "已另存副本",conversion.taskId);
          }
          // Publish immutable bytes, then swap only the selected asset's reference.
          const upgrade = input.creatorSync?.upgrade;
          const replacement = edit ?? upgrade ?? (conversion?.replace ? conversion : undefined);
          if (replacement) {
            const old = db.prepare("SELECT a.rowid_pk, a.blob_id, b.ref_count, b.content_hash FROM assets a JOIN blobs b ON a.blob_id=b.id WHERE a.uid=? AND (a.ext='txt' OR ?=1) AND a.is_deleted=0")
              .get(replacement.uid,Number(Boolean(conversion || upgrade))) as { rowid_pk: number; blob_id: number; ref_count: number; content_hash: string } | undefined;
            if (!old || old.content_hash !== replacement.version) throw new Error("笔记已被修改或删除，请保留草稿并重新打开");
            db.prepare("UPDATE assets SET blob_id=?,size=?,mtime=?,modification_time=MAX(modification_time+1,?) WHERE rowid_pk=?")
              .run(blobId, totalBytes, now, now, old.rowid_pk);
            if (conversion || upgrade) db.prepare("UPDATE assets SET ext=?,width=?,height=?,has_thumbnail=0 WHERE rowid_pk=?")
              .run(ext,width,height,old.rowid_pk);
            if (upgrade && input.creatorSync) {
              const { creatorId, key, md5, next, planId, image, aliases, work, postIndex, keepCursor } = input.creatorSync;
              const targetIndex = postIndex ?? (next - 1);
              const expectedCursor = keepCursor ? next : next - 1;
              const saved = db.prepare(`UPDATE creator_sync_jobs SET plan=json_set(plan,'$.next',?,
                  '$.upgraded',coalesce(json_extract(plan,'$.upgraded'),0)+1,
                  '$.posts[' || CAST(? AS INTEGER) || '].result',json_object('uid',?,'time',?,'upgrade',json('true')))
                WHERE creator_id=? AND json_extract(plan,'$.id')=? AND json_extract(plan,'$.next')=?
                  AND EXISTS(SELECT 1 FROM asset_creators WHERE creator_id=? AND asset_id=?)
                  AND (json_extract(plan,'$.taskId') IS NULL OR EXISTS(SELECT 1 FROM creator_tasks
                    WHERE id=json_extract(plan,'$.taskId') AND state='running'))`).run(next,targetIndex,replacement.uid,now,creatorId,planId,expectedCursor,creatorId,old.rowid_pk);
              if (!saved.changes) throw new Error("同步计划已变化");
              db.prepare("UPDATE assets SET source_url=?,source_domain=? WHERE rowid_pk=?")
                .run(input.sourceUrl,input.sourceDomain,old.rowid_pk);
              db.prepare(`INSERT INTO creator_sync_items(source_key,md5,asset_id) VALUES (?,?,?)
                ON CONFLICT(source_key) DO UPDATE SET md5=COALESCE(excluded.md5,creator_sync_items.md5),asset_id=excluded.asset_id`).run(key,md5 || null,old.rowid_pk);
              for (const alias of aliases ?? []) db.prepare(`INSERT INTO creator_sync_items(source_key,md5,asset_id) VALUES (?,?,?)
                ON CONFLICT(source_key) DO UPDATE SET md5=COALESCE(excluded.md5,creator_sync_items.md5),asset_id=excluded.asset_id`).run(alias,md5 || null,old.rowid_pk);
              if (work) {
                db.prepare("INSERT OR IGNORE INTO works VALUES (?,?)").run(work.id,work.id);
                db.prepare("INSERT OR IGNORE INTO work_pages VALUES (?,?,?)").run(old.rowid_pk,work.id,work.page);
              }
              indexImage(db,old.rowid_pk,blobId,md5,image);
            }
            if (old.ref_count === 1) {
              db.prepare("UPDATE blobs SET ref_count=0,gc_state='pending_gc',unreferenced_seq=MAX(created_seq,?),gc_marked_at=? WHERE id=?")
                .run(nextSeq, now, old.blob_id);
              db.prepare("UPDATE meta SET value=? WHERE key='color_revision'").run(String(++colorRev));
              db.prepare("INSERT INTO blob_color_tombstones(rev,blob_id) VALUES(?,?)").run(colorRev, old.blob_id);
            } else {
              db.prepare("UPDATE blobs SET ref_count=ref_count-1 WHERE id=?").run(old.blob_id);
            }
            if (edit) db.prepare("INSERT OR REPLACE INTO note_bodies(asset_rowid,body) VALUES(?,?)").run(old.rowid_pk, normalizeSearchText(edit.text));
            db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_revision'").run();
            return { assetUid: replacement.uid, assetRowid: old.rowid_pk, blobId, contentHash, size: totalBytes, deduplicated, idempotentReplay: false, isDeleted: false };
          }
          const assetUid = input.uid ?? randomUUID();
          const btime = input.btime ?? now;
          const mtime = input.mtime ?? now;
          const randomKey = Math.floor(Math.random() * 2_147_483_647);

          const insAsset = db
            .prepare(
              `INSERT INTO assets (
                uid, blob_id, name, name_norm, ext, media_type, size, width, height,
                source_url, source_domain, btime, mtime, modification_time, star, random_key,
                is_deleted, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(
              assetUid,
              blobId,
              cleanName,
              nameNorm,
              ext,
              input.mediaType ?? classifyMediaType(ext),
              totalBytes,
              width,
              height,
              input.sourceUrl ?? "",
              input.sourceDomain ?? "",
              btime,
              mtime,
              now,
              Math.max(0, Math.min(5, Math.trunc(input.star ?? 0))),
              randomKey,
              now,
            );
          const assetRowid = Number(insAsset.lastInsertRowid);

          if (conversion) db.prepare(`INSERT INTO asset_creators(asset_id,creator_id)
            SELECT ?,ac.creator_id FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id WHERE a.uid=?`).run(assetRowid,conversion.uid);
          if (input.creatorSync) {
            const { creatorId, key, md5, planId, next, postIndex, keepCursor } = input.creatorSync;
            const targetIndex = postIndex ?? (next - 1);
            const expectedCursor = keepCursor ? next : next - 1;
            // Advance the resume cursor in the same commit as the file and creator membership.
            // When an earlier item in the same batch failed, keepCursor commits this item's result
            // without moving $.next past the failed entry so retry never re-downloads succeeded items.
            const saved = db.prepare(`UPDATE creator_sync_jobs SET plan=json_set(plan,'$.next',?,'$.imported',json_extract(plan,'$.imported')+1,
              '$.posts[' || CAST(? AS INTEGER) || '].result',json_object('uid',?,'time',?))
              WHERE creator_id=? AND json_extract(plan,'$.id')=? AND json_extract(plan,'$.next')=?
              AND (json_extract(plan,'$.taskId') IS NULL OR EXISTS(SELECT 1 FROM creator_tasks WHERE id=json_extract(plan,'$.taskId') AND state='running'))`).run(next,targetIndex,assetUid,now,creatorId,planId,expectedCursor);
            if (!saved.changes) throw new Error("同步计划已变更");
            db.prepare("INSERT INTO asset_creators(asset_id,creator_id) VALUES (?,?)").run(assetRowid,creatorId);
            indexImage(db,assetRowid,blobId,md5,input.creatorSync.image);
            for (const alias of input.creatorSync.aliases ?? []) db.prepare(`INSERT INTO creator_sync_items(source_key,md5,asset_id) VALUES (?,?,?)
              ON CONFLICT(source_key) DO UPDATE SET md5=COALESCE(excluded.md5,creator_sync_items.md5),asset_id=excluded.asset_id`).run(alias,md5 || null,assetRowid);
            const work=input.creatorSync.work;
            if (work) {
              db.prepare("INSERT OR IGNORE INTO works(id,title) VALUES (?,?)").run(work.id,work.id);
              db.prepare("DELETE FROM work_pages WHERE work_id=? AND page=? AND asset_id IN (SELECT rowid_pk FROM assets WHERE is_deleted=1)").run(work.id,work.page);
              db.prepare("INSERT OR IGNORE INTO work_pages(asset_id,work_id,page) VALUES (?,?,?)").run(assetRowid,work.id,work.page);
            }
            db.prepare("INSERT INTO creator_feed(asset_id,received) VALUES (?,?)").run(assetRowid,now);
            const override=db.prepare("SELECT json_extract(rules,'$.convert') FROM creator_preferences WHERE creator_id=?").pluck().get(creatorId);
            const policy = syncPolicy(db);
            const format=override ?? (policy.autoConvert ? conversionDefaults(db).format : null);
            if ((format==="webp" || format==="avif") && format!==ext) {
              db.prepare("INSERT INTO creator_tasks(kind,target,title,options,updated) VALUES ('convert',?,?,?,?)")
                .run(assetUid,input.name,JSON.stringify({...conversionDefaults(db),format,replace:policy.replaceAfterConvert,hash:contentHash,creatorId,planId}),now);
            }
            db.prepare(`INSERT INTO creator_sync_items(source_key,md5,asset_id) VALUES (?,?,?)
              ON CONFLICT(source_key) DO UPDATE SET md5=COALESCE(excluded.md5,creator_sync_items.md5),asset_id=excluded.asset_id`).run(key,md5 || null,assetRowid);
          }
          if (rawAnnotation.length > 0) {
            db.prepare(
              "INSERT INTO asset_annotations (asset_rowid, annotation, annotation_norm) VALUES (?, ?, ?)",
            ).run(assetRowid, rawAnnotation, annotationNorm);
          }

          upsertFtsDocument(db, assetRowid, nameNorm, annotationNorm, this.opts?.getFtsRebuildCursor?.() ?? null);

          let foldersChanged = false;
          if (input.folderUids && input.folderUids.length > 0) {
            const getFolder = db.prepare("SELECT id FROM folders WHERE uid = ?");
            const linkFolder = db.prepare("INSERT OR IGNORE INTO asset_folders (asset_id, folder_id) VALUES (?, ?)");
            const incCount = db.prepare("UPDATE folders SET direct_count = direct_count + 1, updated_at = ? WHERE id = ?");
            for (const fUid of new Set(input.folderUids)) {
              const fRow = getFolder.get(fUid) as { id: number } | undefined;
              if (!fRow && input.requireFolders) throw new MissingImportFolderError("目标文件夹已移除");
              if (fRow) {
                const linked = linkFolder.run(assetRowid, fRow.id);
                if (linked.changes > 0) {
                  incCount.run(now, fRow.id);
                  foldersChanged = true;
                }
              }
            }
          }

          let tagsChanged = false;
          if (input.tags && input.tags.length > 0) {
            const getTag = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
            const insTag = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
            const linkTag = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)");
            for (const rawTag of input.tags) {
              const trimmed = rawTag.trim();
              if (!trimmed) continue;
              const normTag = truncateCodePoints(normalizeSearchText(trimmed), 100);
              if (!normTag) continue;
              let tagRow = getTag.get(normTag) as { id: number } | undefined;
              if (!tagRow) {
                const tagName = truncateCodePoints(trimmed, 100);
                const created = insTag.run(tagName, normTag, now);
                tagRow = { id: Number(created.lastInsertRowid) };
              }
              if (linkTag.run(assetRowid, tagRow.id).changes > 0) {
                tagsChanged = true;
              }
            }
          }

          if (input.requestKey) {
            db.prepare(
              "INSERT OR REPLACE INTO import_requests (request_key, asset_id, asset_uid, created_at) VALUES (?, ?, ?, ?)",
            ).run(input.requestKey, assetRowid, assetUid, now);
          }

          bumpMetaRevision(db, "content_revision");
          if (foldersChanged) bumpMetaRevision(db, "folder_revision");
          if (tagsChanged) bumpMetaRevision(db, "tags_revision");

          return {
            assetUid,
            assetRowid,
            blobId,
            contentHash,
            size: totalBytes,
            deduplicated,
            idempotentReplay: false,
            isDeleted: false,
          };
        },
        { priority: "P1", estimatedItems: 1, estimatedWalBytes, label: "import-asset" },
        );
      } catch (commitError) {
        // Stage-2 commit compensation (still holding exclusive PublishLease(contentHash) -> no concurrent publisher for this hash!):
        // Verify via a direct read-only check on library.db whether the commit actually landed;
        // if !deduplicated AND NOT in blobs AND NOT protected -> unlink the newly published orphan immediately.
        if (!deduplicated && !this.protection.isHashProtected(contentHash)) {
          let verifiedAbsent = false;
          try {
            const verifyDb = new Database(this.writer.dbPath, { readonly: true });
            try {
              verifyDb.pragma("busy_timeout = 1000");
              verifiedAbsent = !verifyDb.prepare("SELECT 1 FROM blobs WHERE content_hash = ? LIMIT 1").get(contentHash);
            } finally {
              verifyDb.close();
            }
          } catch {
            // If DB cannot be verified right now (e.g. closing), leave safely for startup/audit orphan cleanup
            verifiedAbsent = false;
          }
          if (verifiedAbsent && !this.protection.isHashProtected(contentHash)) {
            await durableUnlink(dstPath, { ignoreMissing: true }).catch(() => {});
          }
        }
        throw commitError;
      }

      return result;
    } finally {
      if (publishLease) publishLease.release();
      if (stagingTmpPath) {
        await durableUnlink(stagingTmpPath, { ignoreMissing: true }).catch(() => {});
      }
      this.inFlightStagingBytes = Math.max(0, this.inFlightStagingBytes - srcSize);
      opHandle.end();
    }
  }

  private async shouldRehashExistingObject(dstPath: string, contentHash: string, expectedSize: number): Promise<boolean> {
    if (expectedSize <= SMALL_REHASH_THRESHOLD_BYTES) return true;
    const currentSig = await computeFileStatSig(dstPath);
    const meta = await this.writer.execute(
      (db) =>
        db
          .prepare("SELECT verified_at, file_stat_sig FROM blobs WHERE content_hash = ? AND gc_state = 'live'")
          .get(contentHash) as { verified_at: number; file_stat_sig: string } | undefined,
      { priority: "P0", label: "check-large-blob-sig" },
    );
    if (!meta) return true;
    const withinTtl = Date.now() - meta.verified_at <= THIRTY_DAYS_MS;
    return !(withinTtl && meta.file_stat_sig === currentSig);
  }

  /**
   * Startup Step ④: Replay surviving `staging/publish-<sha256>-*` files after library.db & protection.db are ready.
   * Runs BEFORE HTTP & GC open.
   */
  async replayStagingPublishes(db?: Database.Database, preReadEntries?: readonly string[]): Promise<StagingReplayReport> {
    const stagingDir = join(this.canonicalVaultRoot, "staging");
    const report: StagingReplayReport = { replayed: 0, removedRedundant: 0, quarantinedCorrupt: 0 };
    const entries = preReadEntries
      ? preReadEntries
      : existsSync(stagingDir)
        ? await readdir(stagingDir)
        : [];
    const matchedEntries: Array<{ entry: string; expectedHash: string }> = [];
    for (const entry of entries) {
      const match = STAGING_PUBLISH_RE.exec(entry);
      if (match) matchedEntries.push({ entry, expectedHash: match[1] });
    }
    if (matchedEntries.length === 0) return report;

    const findBlob = db ? db.prepare("SELECT id, size FROM blobs WHERE content_hash = ?") : null;
    const lookupBlob = (hash: string): { id: number; size: number } | undefined => {
      if (findBlob) return findBlob.get(hash) as { id: number; size: number } | undefined;
      return this.writer.query(
        (wdb) => wdb.prepare("SELECT id, size FROM blobs WHERE content_hash = ?").get(hash) as { id: number; size: number } | undefined,
      );
    };
    const quarantineDir = join(stagingDir, "quarantine");

    for (const { entry, expectedHash } of matchedEntries) {
      const filePath = join(stagingDir, entry);
      const actual = await sha256File(filePath);
      if (actual.sha256 !== expectedHash) {
        await mkdir(quarantineDir, { recursive: true });
        await durableRename(filePath, join(quarantineDir, `${Date.now()}_bad_staging_${entry}`));
        report.quarantinedCorrupt += 1;
        continue;
      }

      const blobRow = lookupBlob(expectedHash);
      if (!blobRow) {
        // Uncommitted staging artifact -> remove cleanly
        await durableUnlink(filePath, { ignoreMissing: true });
        report.removedRedundant += 1;
        continue;
      }

      const targetPath = objectAbsolutePath(this.canonicalVaultRoot, expectedHash);
      if (!existsSync(targetPath)) {
        await durableRename(filePath, targetPath, { setReadOnlyPosix: true });
        report.replayed += 1;
      } else {
        const existingCheck = await sha256File(targetPath);
        if (existingCheck.sha256 === expectedHash && existingCheck.size === blobRow.size) {
          await durableUnlink(filePath, { ignoreMissing: true });
          report.removedRedundant += 1;
        } else {
          await mkdir(quarantineDir, { recursive: true });
          await durableRename(targetPath, join(quarantineDir, `${Date.now()}_corrupt_obj_${expectedHash}`));
          await durableRename(filePath, targetPath, { setReadOnlyPosix: true });
          report.replayed += 1;
        }
      }
    }
    return report;
  }

  /**
   * GC cycle enforcing:
   * - Fail-closed if protection.db is unhealthy OR ANY protected snapshot has objects_indexed = 0.
   * - Non-blocking DeleteLease + DeleteBarrier respect.
   * - Deletes pending/failed derived_jobs inside the `deleting` transition tx (zero GC-vs-derived deadlock).
   * - Batch deletes blobs and records composite `(newRev, blob_id)` tombstones in one color_revision bump.
   */
  async runGcCycle(opts?: { maxObjects?: number }): Promise<GcRunReport> {
    const report: GcRunReport = {
      scanned: 0,
      deleted: 0,
      deletedBytes: 0,
      skippedProtected: 0,
      skippedBusy: 0,
      abortedFailClosed: false,
    };

    if (this.protection.isFailClosed() || this.protection.hasUnindexedProtectedSnapshots()) {
      report.abortedFailClosed = true;
      return report;
    }

    const limit = Math.min(VaultWriterGateway.MAX_ITEMS_PER_TX, Math.max(1, opts?.maxObjects ?? 100));
    const now = Date.now();
    const candidates = await this.writer.execute(
      (db) =>
        db
          .prepare(
            `SELECT id, content_hash, size, gc_state, gc_generation
             FROM blobs
             WHERE gc_state IN ('pending_gc', 'deleting') AND gc_next_retry_at <= ?
             ORDER BY gc_next_retry_at ASC, id ASC
             LIMIT ?`,
          )
          .all(now, limit) as Array<{ id: number; content_hash: string; size: number; gc_state: string; gc_generation: number }>,
      { priority: "P2", label: "gc-select-candidates" },
    );

    const claimed: Array<{ id: number; hash: string; size: number; generation: number; error?: string }> = [];
    const leases: NonNullable<ReturnType<ObjectLeaseManager["tryAcquireDelete"]>>[] = [];
    try {
      await this.writer.execute(db => {
        const claim = db.prepare(`UPDATE blobs SET gc_state='deleting', gc_generation=gc_generation+1
          WHERE id=? AND content_hash=? AND ref_count=0 AND gc_state IN ('pending_gc','deleting')
          AND NOT EXISTS (SELECT 1 FROM assets WHERE blob_id=blobs.id)
          AND NOT EXISTS (SELECT 1 FROM derived_jobs WHERE blob_id=blobs.id AND status='running' AND lease_expires_at>=?)
          RETURNING gc_generation`).pluck();
        const purge = db.prepare("DELETE FROM derived_jobs WHERE blob_id=? AND status IN ('pending','failed')");
        for (const candidate of candidates) {
          report.scanned++;
          if (this.protection.isFailClosed() || this.protection.hasUnindexedProtectedSnapshots()) {
            report.abortedFailClosed = true;
            break;
          }
          const hash = candidate.content_hash;
          const lease = this.leases.tryAcquireDelete(`gc:${randomUUID()}`, hash);
          if (!lease) { report.skippedBusy++; continue; }
          leases.push(lease);
          if (this.protection.isHashProtected(hash)) { report.skippedProtected++; continue; }
          const generation = claim.get(candidate.id, hash, Date.now());
          if (typeof generation !== "number") { report.skippedBusy++; continue; }
          purge.run(candidate.id);
          claimed.push({ id: candidate.id, hash, generation, size: candidate.size });
        }
      }, { priority: "P2", estimatedItems: candidates.length, label: "gc-mark-deleting" });

      const readyToDeleteRows: typeof claimed = [];
      for (const item of claimed) {
        if (this.protection.isFailClosed() || this.protection.hasUnindexedProtectedSnapshots()) {
          report.abortedFailClosed = true;
          break;
        }
        if (this.protection.isHashProtected(item.hash)) { report.skippedProtected++; continue; }
        try {
          await durableUnlink(objectAbsolutePath(this.canonicalVaultRoot, item.hash), { ignoreMissing: true });
          for (const dim of [240, 360, 480, 640, 1080, 1600]) {
            const path = join(this.canonicalVaultRoot, "derived", dim < 1000 ? "thumbs" : "cache",
              item.hash.slice(0, 2), item.hash.slice(2, 3), `${item.hash}_v1_${dim}.webp`);
            await durableUnlink(path, { ignoreMissing: true });
          }
        } catch (error) {
          item.error = error instanceof Error ? error.message : String(error);
        }
        readyToDeleteRows.push(item);
      }

      // Single batched Writer tx deleting all unlinked blobs & recording composite (newRev, blob_id) tombstones
      if (readyToDeleteRows.length > 0) {
        const deletedResult = await this.writer.execute<{ count: number; bytes: number }>(
          (db) => {
            const colorRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
            const newRev = Number(colorRow.value) + 1;
            const delBlob = db.prepare("DELETE FROM blobs WHERE id = ? AND gc_state = 'deleting' AND gc_generation = ?");
            const insTombstone = db.prepare(
              "INSERT OR IGNORE INTO blob_color_tombstones (rev, blob_id) VALUES (?, ?)",
            );
            let count = 0;
            let bytes = 0;
            for (const item of readyToDeleteRows) {
              if (item.error !== undefined) {
                db.prepare(`UPDATE blobs SET gc_retry_count=gc_retry_count+1,gc_next_retry_at=?,gc_last_error=?
                  WHERE id=? AND gc_generation=?`).run(Date.now() + 60_000, item.error, item.id, item.generation);
                continue;
              }
              const res = delBlob.run(item.id, item.generation);
              if (res.changes === 1) {
                insTombstone.run(newRev, item.id);
                count += 1;
                bytes += item.size;
              }
            }
            if (count > 0) {
              db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(newRev));
            }
            return { count, bytes };
          },
          { priority: "P2", estimatedItems: readyToDeleteRows.length, label: "gc-commit-delete-batch" },
        );
        report.deleted = deletedResult.count;
        report.deletedBytes = deletedResult.bytes;
      }
    } finally {
      for (const lease of leases) lease.release();
    }

    return report;
  }

  private async ensureBucketDir(dstPath: string): Promise<void> {
    const dir = dirname(dstPath);
    if (this.ensuredBuckets.has(dir)) return;
    await mkdir(dir, { recursive: true });
    this.ensuredBuckets.add(dir);
  }

  /**
   * High-throughput Stage-1 CAS publisher for pipelined bulk migration:
   * - Single-open read (`open` + `fh.stat()`, zero duplicate `stat(sourcePath)` syscall).
   * - In-memory `knownHashes` O(1) dedup fast-path (ZERO disk seeks on `objects/` when hash already exists).
   * - Optional same-volume `transferMode: "hardlink"` (zero-copy NTFS/POSIX `link()`, saves 100% of writes & disk space;
   *   automatically falls back to copy on `EXDEV` cross-volume).
   * - Copy mode writes directly into the target bucket dir (`objects/ab/c/.<hash>.tmp` -> same-dir `rename`)
   *   and captures `fileStatSig` from the open handle (`fh.stat()`), cutting NTFS HDD seeks by >60%!
   */
  async prepareObjectForBatch(
    sourcePath: string,
    opts?: { skipPerFileFsync?: boolean; transferMode?: "copy" | "hardlink" },
  ): Promise<PreparedObjectResult> {
    const opId = `bulk-pub:${randomUUID()}`;
    const opHandle = this.leases.beginOperation(opId, "bulk-import-stage1");
    const skipFsync = opts?.skipPerFileFsync === true;
    const wantHardlink = opts?.transferMode === "hardlink";
    let publishLease: Awaited<ReturnType<ObjectLeaseManager["acquirePublish"]>> | null = null;
    let tempPath: string | null = null;

    const formatStatSig = (st: { size: number; mtimeMs: number; ino?: number }): string =>
      `${st.size}:${Math.trunc(st.mtimeMs)}:${st.ino ?? 0}`;

    try {
      const srcFh = await open(sourcePath, "r");
      let srcStat: { size: number; mtimeMs: number; ino?: number };
      let smallBuf: Buffer | null = null;
      let contentHash: string;

      try {
        srcStat = await srcFh.stat();
        if (srcStat.size <= SMALL_FILE_FAST_PATH_BYTES) {
          smallBuf = await srcFh.readFile();
          contentHash = createHash("sha256").update(smallBuf).digest("hex");
        } else if (wantHardlink) {
          // Large-file hardlink mode: single sequential read-only SHA-256 pass — ZERO temp file written!
          const hash = createHash("sha256");
          const rs = srcFh.createReadStream({ highWaterMark: STREAM_HIGH_WATER_MARK, autoClose: false });
          for await (const chunk of rs) {
            hash.update(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          }
          contentHash = hash.digest("hex");
        } else {
          // Large-file copy mode: single pass SHA-256 + stream write into staging
          const stagingDir = join(this.canonicalVaultRoot, "staging");
          if (!this.stagingDirReady) {
            await mkdir(stagingDir, { recursive: true });
            this.stagingDirReady = true;
          }
          const safeOp = opId.replace(/[^a-zA-Z0-9_-]/g, "_");
          tempPath = join(stagingDir, `upload-${safeOp}.tmp`);
          const hash = createHash("sha256");
          const outFh = await open(tempPath, "wx");
          try {
            const rs = srcFh.createReadStream({ highWaterMark: STREAM_HIGH_WATER_MARK, autoClose: false });
            for await (const chunk of rs) {
              const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              hash.update(buf);
              await outFh.write(buf);
            }
            if (!skipFsync) await outFh.sync();
          } finally {
            await outFh.close();
          }
          contentHash = hash.digest("hex");
        }
      } finally {
        await srcFh.close();
      }

      const totalBytes = smallBuf ? smallBuf.length : srcStat.size;

      // Ultra-fast O(1) RAM dedup check: zero disk seeks on `objects/`!
      if (this.knownHashes?.has(contentHash)) {
        if (tempPath) {
          await unlink(tempPath).catch(() => {});
          tempPath = null;
        }
        return { contentHash, size: totalBytes, fileStatSig: "", deduplicated: true };
      }

      const dstPath = objectAbsolutePath(this.canonicalVaultRoot, contentHash);
      publishLease = await this.leases.acquirePublish(opId, contentHash);

      // Re-check under PublishLease in case a sibling worker just published the identical hash
      if (this.knownHashes?.has(contentHash)) {
        if (tempPath) {
          await unlink(tempPath).catch(() => {});
          tempPath = null;
        }
        return { contentHash, size: totalBytes, fileStatSig: "", deduplicated: true };
      }

      // If knownHashes was not preloaded, verify existence on disk
      if (!this.knownHashes && existsSync(dstPath)) {
        const existingStat = await stat(dstPath).catch(() => null);
        if (existingStat && existingStat.size === totalBytes) {
          if (tempPath) {
            await unlink(tempPath).catch(() => {});
            tempPath = null;
          }
          return { contentHash, size: totalBytes, fileStatSig: formatStatSig(existingStat), deduplicated: true };
        }
      }

      await this.ensureBucketDir(dstPath);

      // Fast path 1: Same-volume zero-copy hardlink (`link(sourcePath, dstPath)`)
      if (wantHardlink) {
        try {
          await link(sourcePath, dstPath);
          this.knownHashes?.add(contentHash);
          return { contentHash, size: totalBytes, fileStatSig: formatStatSig(srcStat), deduplicated: false };
        } catch (linkErr) {
          const code = (linkErr as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") {
            this.knownHashes?.add(contentHash);
            return { contentHash, size: totalBytes, fileStatSig: formatStatSig(srcStat), deduplicated: true };
          }
          // On EXDEV (cross-volume) or EPERM/ENOTSUP, fall through cleanly to copy mode!
          if (!smallBuf && !tempPath) {
            // Large file fell back from hardlink to copy -> stream copy into bucket tmp
            const safeOp = opId.replace(/[^a-zA-Z0-9_-]/g, "_");
            tempPath = join(dirname(dstPath), `.${contentHash}.${safeOp}.tmp`);
            const outFh = await open(tempPath, "wx");
            try {
              const rs = createReadStream(sourcePath, { highWaterMark: STREAM_HIGH_WATER_MARK });
              for await (const chunk of rs) {
                await outFh.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
              }
              if (!skipFsync) await outFh.sync();
            } finally {
              await outFh.close();
            }
          }
        }
      }

      // Fast path 2 (copy mode): small file written directly into target bucket dir -> same-dir rename (zero staging cross-dir move!)
      let fileStatSig = "";
      if (smallBuf) {
        const safeOp = opId.replace(/[^a-zA-Z0-9_-]/g, "_");
        tempPath = join(dirname(dstPath), `.${contentHash}.${safeOp}.tmp`);
        const outFh = await open(tempPath, "wx");
        try {
          await outFh.writeFile(smallBuf);
          if (!skipFsync) await outFh.sync();
          const outStat = await outFh.stat();
          fileStatSig = formatStatSig(outStat);
        } finally {
          await outFh.close();
        }
        try {
          if (skipFsync) {
            await rename(tempPath, dstPath);
          } else {
            await durableRename(tempPath, dstPath, { setReadOnlyPosix: true });
          }
          tempPath = null;
        } catch (renErr) {
          if (existsSync(dstPath)) {
            if (tempPath) await unlink(tempPath).catch(() => {});
            tempPath = null;
            this.knownHashes?.add(contentHash);
            return { contentHash, size: totalBytes, fileStatSig, deduplicated: true };
          }
          throw renErr;
        }
      } else if (tempPath) {
        if (skipFsync) {
          await rename(tempPath, dstPath);
        } else {
          await durableRename(tempPath, dstPath, { setReadOnlyPosix: true });
        }
        tempPath = null;
        fileStatSig = await computeFileStatSig(dstPath);
      }

      this.knownHashes?.add(contentHash);
      return { contentHash, size: totalBytes, fileStatSig, deduplicated: false };
    } finally {
      if (tempPath) {
        await unlink(tempPath).catch(() => {});
      }
      if (publishLease) {
        publishLease.release();
      }
      opHandle.end();
    }
  }

  /**
   * High-throughput Stage-2 single-transaction batch commit through VaultWriterGateway:
   * Commits up to N (e.g. 200) already-published CAS assets in ONE BEGIN IMMEDIATE transaction with:
   * - Hoisted prepared statements (zero per-item SQL re-compilation)
   * - In-batch folder & tag lookup caches + batched direct_count rollups
   * - Single mutation_seq / content_revision / color_revision bump per batch
   * - Direct is_deleted + deleted_at insertion (zero second transaction for trashed Eagle items)
   */
  async commitImportedBatch(items: PreparedBatchAsset[]): Promise<BatchCommitResult> {
    if (items.length === 0) return { imported: 0, deduplicated: 0, replayed: 0 };

    const estimatedWalBytes = items.length * 4096;
    return this.writer.execute<BatchCommitResult>(
      (db) => {
        const now = Date.now();
        const seqRow = db.prepare("SELECT value FROM meta WHERE key = 'mutation_seq'").get() as { value: string };
        let nextSeq = Number(seqRow.value);
        const colorRevRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
        let colorRev = Number(colorRevRow.value);
        let colorRevDirty = false;
        const ftsCursor = this.opts?.getFtsRebuildCursor?.() ?? null;

        // Reuse preloaded folder UID -> id map when seeded for bulk ingest (avoids re-reading 3k+ folders every batch!)
        let folderIdByUid = this.cachedFolderIdByUid;
        if (!folderIdByUid) {
          folderIdByUid = new Map<string, number>();
          for (const row of db.prepare("SELECT id, uid FROM folders").all() as Array<{ id: number; uid: string }>) {
            folderIdByUid.set(row.uid, row.id);
          }
        }
        const folderDelta = new Map<number, number>();
        let tagsDirty = false;
        const tagCache = new Map<string, number>();
        const blobIdCache = new Map<string, number>();

        // Hoist all prepared statements outside the loop
        const stmtCheckReq = db.prepare("SELECT asset_uid FROM import_requests WHERE request_key = ?");
        const stmtCheckUid = db.prepare("SELECT rowid_pk FROM assets WHERE uid = ?");
        const stmtFindBlob = db.prepare("SELECT id, gc_state FROM blobs WHERE content_hash = ?");
        const stmtUpdateBlob = db.prepare(
          `UPDATE blobs
           SET ref_count = ref_count + 1,
               gc_state = 'live',
               unreferenced_seq = NULL,
               gc_marked_at = NULL,
               verified_at = ?,
               file_stat_sig = COALESCE(NULLIF(?, ''), file_stat_sig),
               color_updated_rev = CASE WHEN ? = 1 THEN ? ELSE color_updated_rev END
           WHERE id = ? AND gc_state IN ('live', 'pending_gc')`,
        );
        const stmtInsertBlob = db.prepare(
          `INSERT INTO blobs (
            content_hash, size, detected_mime, canonical_ext, width, height, aspect_ratio, duration_ms,
            palette_version, color_updated_rev, palettes_json, palette_primary_css, palette_presence,
            palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
            palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
            verified_at, file_stat_sig, ref_count, created_seq, gc_state, created_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?,
            1, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, 1, ?, 'live', ?
          )`,
        );
        const stmtInsertAsset = db.prepare(
          `INSERT INTO assets (
            uid, blob_id, name, name_norm, ext, media_type, size, width, height,
            source_url, source_domain, btime, mtime, modification_time, star, random_key,
            is_deleted, deleted_at, created_at, provenance_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const stmtInsertAnn = db.prepare(
          "INSERT INTO asset_annotations (asset_rowid, annotation, annotation_norm) VALUES (?, ?, ?)",
        );
        const stmtLinkFolder = db.prepare("INSERT OR IGNORE INTO asset_folders (asset_id, folder_id) VALUES (?, ?)");
        const stmtFindTag = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
        const stmtInsertTag = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
        const stmtLinkTag = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)");
        const stmtInsertReq = db.prepare(
          "INSERT OR IGNORE INTO import_requests (request_key, asset_id, asset_uid, created_at) VALUES (?, ?, ?, ?)",
        );

        let imported = 0;
        let deduplicated = 0;
        let replayed = 0;

        for (const { input, prepared } of items) {
          if (input.requestKey && stmtCheckReq.get(input.requestKey)) {
            replayed += 1;
            continue;
          }
          if (input.uid && stmtCheckUid.get(input.uid)) {
            replayed += 1;
            continue;
          }

          nextSeq += 1;
          const ext = (input.ext ?? "").replace(/^\./, "").toLowerCase();
          const width = Math.max(0, Math.trunc(input.width ?? 0));
          const height = Math.max(0, Math.trunc(input.height ?? 0));
          const aspectRatio = width > 0 && height > 0 ? width / height : 1.0;

          let blobId = blobIdCache.get(prepared.contentHash);
          if (blobId !== undefined) {
            stmtUpdateBlob.run(now, prepared.fileStatSig, 0, colorRev, blobId);
            deduplicated += 1;
          } else {
            const existingBlob = stmtFindBlob.get(prepared.contentHash) as { id: number; gc_state: string } | undefined;
            if (existingBlob) {
              const resurrected = existingBlob.gc_state === "pending_gc";
              if (resurrected) {
                colorRev += 1;
                colorRevDirty = true;
              }
              const upd = stmtUpdateBlob.run(now, prepared.fileStatSig, resurrected ? 1 : 0, colorRev, existingBlob.id);
              if (upd.changes !== 1) {
                throw new Error(`Failed to increment ref_count for blob ${existingBlob.id}`);
              }
              blobId = existingBlob.id;
              deduplicated += 1;
            } else {
              colorRev += 1;
              colorRevDirty = true;
              const matPalette = materializePalette(input.palettes ?? []);
              const ins = stmtInsertBlob.run(
                prepared.contentHash,
                prepared.size,
                mimeForExtension(ext),
                ext,
                width,
                height,
                aspectRatio,
                Math.max(0, Math.trunc(input.durationMs ?? 0)),
                colorRev,
                matPalette.palettesJson,
                matPalette.palettePrimaryCss,
                matPalette.palettePresence,
                matPalette.palette0Rgb,
                matPalette.palette0Ratio,
                matPalette.palette0L,
                matPalette.palette0A,
                matPalette.palette0B,
                matPalette.palette1Rgb,
                matPalette.palette1Ratio,
                matPalette.palette1L,
                matPalette.palette1A,
                matPalette.palette1B,
                now,
                prepared.fileStatSig,
                nextSeq,
                now,
              );
              blobId = Number(ins.lastInsertRowid);
            }
            blobIdCache.set(prepared.contentHash, blobId);
          }

          const cleanName = truncateCodePoints(input.name || "Untitled", 512);
          const nameNorm = truncateCodePoints(normalizeSearchText(cleanName), 512);
          const rawAnnotation = input.annotation ? truncateCodePoints(input.annotation, 20_000) : "";
          const annotationNorm = rawAnnotation ? truncateCodePoints(normalizeSearchText(rawAnnotation), 1024) : "";

          const assetUid = input.uid ?? randomUUID();
          const btime = input.btime ?? now;
          const mtime = input.mtime ?? now;
          const modificationTime = input.modificationTime ?? mtime ?? now;
          const isDeletedFlag = input.isDeleted ? 1 : 0;
          const deletedAt = isDeletedFlag === 1 ? (input.deletedAt ?? now) : null;
          const randomKey = Math.floor(Math.random() * 2_147_483_647);

          const insAsset = stmtInsertAsset.run(
            assetUid,
            blobId,
            cleanName,
            nameNorm,
            ext,
            input.mediaType ?? classifyMediaType(ext),
            prepared.size,
            width,
            height,
            input.sourceUrl ?? "",
            input.sourceDomain ?? "",
            btime,
            mtime,
            modificationTime,
            Math.max(0, Math.min(5, Math.trunc(input.star ?? 0))),
            randomKey,
            isDeletedFlag,
            deletedAt,
            now,
            JSON.stringify(input.provenance ?? {}),
          );
          const assetRowid = Number(insAsset.lastInsertRowid);

          if (rawAnnotation.length > 0) {
            stmtInsertAnn.run(assetRowid, rawAnnotation, annotationNorm);
          }

          upsertFtsDocument(db, assetRowid, nameNorm, annotationNorm, ftsCursor);

          if (input.folderUids && input.folderUids.length > 0) {
            for (const fUid of new Set(input.folderUids)) {
              const fId = folderIdByUid.get(fUid);
              if (fId !== undefined) {
                const linked = stmtLinkFolder.run(assetRowid, fId);
                if (linked.changes > 0) {
                  folderDelta.set(fId, (folderDelta.get(fId) ?? 0) + 1);
                }
              }
            }
          }

          if (input.tags && input.tags.length > 0) {
            for (const rawTag of input.tags) {
              const trimmed = rawTag.trim();
              if (!trimmed) continue;
              const normTag = truncateCodePoints(normalizeSearchText(trimmed), 100);
              if (!normTag) continue;
              let tagId = tagCache.get(normTag);
              if (tagId === undefined) {
                const existingTag = stmtFindTag.get(normTag) as { id: number } | undefined;
                if (existingTag) {
                  tagId = existingTag.id;
                } else {
                  tagId = Number(stmtInsertTag.run(truncateCodePoints(trimmed, 100), normTag, now).lastInsertRowid);
                }
                tagCache.set(normTag, tagId);
              }
              if (stmtLinkTag.run(assetRowid, tagId).changes > 0) tagsDirty = true;
            }
          }

          if (input.requestKey) {
            stmtInsertReq.run(input.requestKey, assetRowid, assetUid, now);
          }

          imported += 1;
        }

        // Flush aggregated folder direct_count updates ONCE per folder for the entire batch
        if (folderDelta.size > 0) {
          const stmtIncFolder = db.prepare("UPDATE folders SET direct_count = direct_count + ?, updated_at = ? WHERE id = ?");
          for (const [fId, delta] of folderDelta) {
            stmtIncFolder.run(delta, now, fId);
          }
          bumpMetaRevision(db, "folder_revision");
        }
        if (tagsDirty) {
          bumpMetaRevision(db, "tags_revision");
        }

        if (imported > 0) {
          db.prepare("UPDATE meta SET value = ? WHERE key = 'mutation_seq'").run(String(nextSeq));
          if (colorRevDirty) {
            db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(colorRev));
          }
          bumpMetaRevision(db, "content_revision");
        }

        return { imported, deduplicated, replayed };
      },
      { priority: "P1", estimatedItems: items.length, estimatedWalBytes, label: "bulk-import-batch" },
    );
  }

  /**
   * Stage-1 CAS publisher for creator sync:
   * - Supports zero-copy same-volume rename when `precomputedSha256` + `moveSource` are provided,
   *   still routing through `staging/publish-<sha256>-*` to preserve startup crash-replay durability.
   * - Falls back cleanly to single-pass stream copy on EXDEV or when precomputed hash is absent.
   * - Caller MUST invoke `result.release()` in a `finally` block after `commitCreatorSyncBatch`.
   */
  async prepareSyncObject(input: {
    sourcePath: string;
    precomputedSha256?: string;
    precomputedSize?: number;
    moveSource?: boolean;
    skipPerFileFsync?: boolean;
  }): Promise<PreparedSyncObject> {
    const opId = `sync-import:${randomUUID()}`;
    const opHandle = this.leases.beginOperation(opId, "creator-sync-stage1");
    let reservedBytes = 0;
    let bytesReserved = false;
    let stagingTmpPath: string | null = null;
    let publishLease: Awaited<ReturnType<ObjectLeaseManager["acquirePublish"]>> | null = null;
    let holdLease: Awaited<ReturnType<ObjectLeaseManager["acquireRead"]>> | null = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (holdLease) {
        holdLease.release();
        holdLease = null;
      }
      if (publishLease) {
        publishLease.release();
        publishLease = null;
      }
      if (stagingTmpPath) {
        void durableUnlink(stagingTmpPath, { ignoreMissing: true }).catch(() => {});
        stagingTmpPath = null;
      }
      if (bytesReserved) {
        this.inFlightStagingBytes = Math.max(0, this.inFlightStagingBytes - reservedBytes);
        bytesReserved = false;
      }
      opHandle.end();
    };

    try {
      const stagingDir = join(this.canonicalVaultRoot, "staging");
      if (!this.stagingDirReady) {
        await mkdir(stagingDir, { recursive: true });
        this.stagingDirReady = true;
      }

      const validPrecomputed =
        Boolean(input.precomputedSha256 && /^[0-9a-f]{64}$/.test(input.precomputedSha256));
      reservedBytes = input.precomputedSize ?? 0;
      if (!reservedBytes) {
        reservedBytes = (await stat(input.sourcePath)).size;
      }

      if (!this.opts?.bypassFreeSpaceCheck) {
        const freeBytes = await this.getCachedFreeBytes();
        const maxStaging = computeMaxInFlightStagingBytes(freeBytes);
        if (maxStaging === 0 || this.inFlightStagingBytes + reservedBytes > maxStaging) {
          throw new InsufficientStorageError(
            `Insufficient disk space for staging (free=${freeBytes}, needed=${reservedBytes}, cap=${maxStaging})`,
          );
        }
      }

      this.inFlightStagingBytes += reservedBytes;
      bytesReserved = true;

      const safeOp = opId.replace(/[^a-zA-Z0-9_-]/g, "_");
      let contentHash: string;
      let totalBytes: number;
      let moved = false;

      if (validPrecomputed && input.moveSource) {
        if (input.skipPerFileFsync) {
          totalBytes = input.precomputedSize && input.precomputedSize > 0
            ? input.precomputedSize
            : (await stat(input.sourcePath)).size;
        } else {
          const fh = await open(input.sourcePath, "r+");
          try {
            await fh.sync();
            totalBytes = (await fh.stat()).size;
          } finally {
            await fh.close();
          }
        }
        contentHash = input.precomputedSha256!;
        const targetTmp = join(stagingDir, `publish-${contentHash}-${safeOp}.tmp`);
        try {
          await durableRename(input.sourcePath, targetTmp);
          stagingTmpPath = targetTmp;
          moved = true;
        } catch (err) {
          if (existsSync(targetTmp)) stagingTmpPath = targetTmp;
          if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
        }
      } else {
        contentHash = "";
        totalBytes = 0;
      }

      if (!moved) {
        const initialTmp = join(stagingDir, `upload-${safeOp}.tmp`);
        const hash = createHash("sha256");
        totalBytes = 0;
        const outHandle = await open(initialTmp, "wx");
        stagingTmpPath = initialTmp;
        try {
          const rs = createReadStream(input.sourcePath, { highWaterMark: STREAM_HIGH_WATER_MARK });
          for await (const chunk of rs) {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.length;
            hash.update(buf);
            await outHandle.write(buf);
          }
          await outHandle.sync();
        } finally {
          await outHandle.close();
        }
        contentHash = hash.digest("hex");
        const targetTmp = join(stagingDir, `publish-${contentHash}-${safeOp}.tmp`);
        try {
          await durableRename(initialTmp, targetTmp);
          stagingTmpPath = targetTmp;
        } catch (err) {
          if (existsSync(targetTmp)) stagingTmpPath = targetTmp;
          throw err;
        }
      }

      publishLease = await this.leases.acquirePublish(opId, contentHash);
      const dstPath = objectAbsolutePath(this.canonicalVaultRoot, contentHash);
      let deduplicated = false;

      if (existsSync(dstPath)) {
        deduplicated = true;
        const needsRehash = await this.shouldRehashExistingObject(dstPath, contentHash, totalBytes);
        if (needsRehash) {
          const verified = await sha256File(dstPath);
          if (verified.sha256 !== contentHash || verified.size !== totalBytes) {
            const quarantineDir = join(stagingDir, "quarantine");
            await mkdir(quarantineDir, { recursive: true });
            await durableRename(dstPath, join(quarantineDir, `${Date.now()}_corrupt_${contentHash}`));
            await durableRename(stagingTmpPath!, dstPath, { setReadOnlyPosix: true });
            stagingTmpPath = null;
            deduplicated = false;
          } else {
            await durableUnlink(stagingTmpPath!, { ignoreMissing: true });
            stagingTmpPath = null;
          }
        } else {
          await durableUnlink(stagingTmpPath!, { ignoreMissing: true });
          stagingTmpPath = null;
        }
      } else {
        await durableRename(stagingTmpPath!, dstPath, { setReadOnlyPosix: true });
        stagingTmpPath = null;
      }

      // Downgrade exclusive PublishLease -> shared ReadLease (separate opId satisfies strict LIFO)
      // before returning so out-of-order concurrent downloads of identical hashes never deadlock.
      holdLease = await this.leases.acquireRead(`${opId}:hold`, contentHash);
      publishLease.release();
      publishLease = null;

      const fileStatSig = await computeFileStatSig(dstPath);
      return { contentHash, size: totalBytes, fileStatSig, deduplicated, dstPath, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Stage-2 single-transaction batch commit for creator sync:
   * Commits up to N ready outcomes (done/skip/reuse/newAsset/upgrade) in ONE BEGIN IMMEDIATE tx,
   * writing the progress header once and batching folder/meta counters.
   */
  async commitCreatorSyncBatch(plan: SyncPlan, entries: CreatorSyncBatchEntry[]): Promise<CreatorSyncBatchResult> {
    if (entries.length === 0) {
      return { plan, imported: 0, reused: 0, upgraded: 0, skipped: 0 };
    }

    const expectedNext = plan.next;
    const expectedPlanId = plan.id;
    const creatorId = plan.creatorId;
    const estimatedWalBytes = Math.min(VaultWriterGateway.MAX_WAL_BYTES_PER_TX, entries.length * 16_384 + 65_536);
    const unusedNewObjects: PreparedSyncObject[] = [];

    let txResult: CreatorSyncBatchResult;
    try {
      txResult = await this.writer.execute<CreatorSyncBatchResult>(
        (db) => {
          const jobRow = db
            .prepare(
              `SELECT plan FROM creator_sync_jobs
               WHERE creator_id=? AND json_extract(plan,'$.id')=? AND json_extract(plan,'$.next')=?
                 AND (json_extract(plan,'$.taskId') IS NULL OR EXISTS(
                   SELECT 1 FROM creator_tasks WHERE id=json_extract(plan,'$.taskId') AND state='running'
                 ))`,
            )
            .pluck()
            .get(creatorId, expectedPlanId, expectedNext);
          if (typeof jobRow !== "string") throw new Error("同步计划已变化");

          const workingPlan = JSON.parse(jobRow) as SyncPlan;
          const splitPayload = !workingPlan.posts;
          if (splitPayload) {
            // Copy only touched posts so a rollback cannot mutate the caller's plan.
            workingPlan.posts = plan.posts.slice();
            for (const {postIndex} of entries) {
              if (plan.posts[postIndex]) workingPlan.posts[postIndex] = {...plan.posts[postIndex]};
            }
          }
          const now = Date.now();
          const ftsCursor = this.opts?.getFtsRebuildCursor?.() ?? null;

          const seqRow = db.prepare("SELECT value FROM meta WHERE key = 'mutation_seq'").get() as { value: string };
          let nextSeq = Number(seqRow.value);
          const colorRevRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
          let colorRev = Number(colorRevRow.value);
          let colorRevDirty = false;
          let contentDirty = false;
          let tagsDirty = false;

          const policy = syncPolicy(db);
          const convDefaults = conversionDefaults(db);
          const convOverride = db
            .prepare("SELECT json_extract(rules,'$.convert') FROM creator_preferences WHERE creator_id=?")
            .pluck()
            .get(creatorId);
          const autoConvertFormat = convOverride ?? (policy.autoConvert ? convDefaults.format : null);

          let targetFolderId: number | null = null;
          if (workingPlan.folder) {
            const folderRow = db.prepare("SELECT id FROM folders WHERE uid = ?").pluck().get(workingPlan.folder);
            if (typeof folderRow !== "number") throw new MissingImportFolderError("目标文件夹已移除");
            targetFolderId = folderRow;
          }
          let folderDelta = 0;

          const tagCache = new Map<string, number>();
          const stmtCheckReq = db.prepare(
            `SELECT ir.asset_id, ir.asset_uid, a.is_deleted
             FROM import_requests ir
             JOIN assets a ON a.rowid_pk = ir.asset_id
             WHERE ir.request_key = ?`,
          );
          const stmtCheckAssetLive = db.prepare("SELECT is_deleted FROM assets WHERE rowid_pk = ?");
          const stmtFindBlob = db.prepare("SELECT id, gc_state FROM blobs WHERE content_hash = ?");
          const stmtUpdateBlob = db.prepare(
            `UPDATE blobs
             SET ref_count = ref_count + 1,
                 gc_state = 'live',
                 unreferenced_seq = NULL,
                 gc_marked_at = NULL,
                 verified_at = ?,
                 file_stat_sig = ?,
                 color_updated_rev = CASE WHEN ? = 1 THEN ? ELSE color_updated_rev END
             WHERE id = ? AND gc_state IN ('live', 'pending_gc')`,
          );
          const stmtInsertBlob = db.prepare(
            `INSERT INTO blobs (
              content_hash, size, detected_mime, canonical_ext, width, height, aspect_ratio, duration_ms,
              palette_version, color_updated_rev, palettes_json, palette_primary_css, palette_presence,
              palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
              palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
              verified_at, file_stat_sig, ref_count, created_seq, gc_state, created_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?,
              1, ?, ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, 1, ?, 'live', ?
            )`,
          );
          const stmtInsertAsset = db.prepare(
            `INSERT INTO assets (
              uid, blob_id, name, name_norm, ext, media_type, size, width, height,
              source_url, source_domain, btime, mtime, modification_time, star, random_key,
              is_deleted, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?)`,
          );
          const stmtLinkCreator = db.prepare("INSERT OR IGNORE INTO asset_creators (asset_id, creator_id) VALUES (?, ?)");
          const stmtLinkFolder = db.prepare("INSERT OR IGNORE INTO asset_folders (asset_id, folder_id) VALUES (?, ?)");
          const stmtFindTag = db.prepare("SELECT id FROM tags WHERE name_norm = ?");
          const stmtInsertTag = db.prepare("INSERT INTO tags (name, name_norm, created_at) VALUES (?, ?, ?)");
          const stmtLinkTag = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)");
          const stmtInsertReq = db.prepare(
            "INSERT OR REPLACE INTO import_requests (request_key, asset_id, asset_uid, created_at) VALUES (?, ?, ?, ?)",
          );
          const stmtInsertFeed = db.prepare("INSERT INTO creator_feed (asset_id, received) VALUES (?, ?)");
          const stmtUpsertSyncItem = db.prepare(
            `INSERT INTO creator_sync_items (source_key, md5, asset_id) VALUES (?, ?, ?)
             ON CONFLICT(source_key) DO UPDATE SET md5 = COALESCE(excluded.md5, creator_sync_items.md5), asset_id = excluded.asset_id`,
          );
          const stmtInsertWork = db.prepare("INSERT OR IGNORE INTO works (id, title) VALUES (?, ?)");
          const stmtClearDeletedWorkPage = db.prepare(
            "DELETE FROM work_pages WHERE work_id = ? AND page = ? AND asset_id IN (SELECT rowid_pk FROM assets WHERE is_deleted = 1)",
          );
          const stmtInsertWorkPage = db.prepare(
            "INSERT OR IGNORE INTO work_pages (asset_id, work_id, page) VALUES (?, ?, ?)",
          );
          const stmtInsertConvert = db.prepare(
            "INSERT INTO creator_tasks (kind, target, title, options, updated) VALUES ('convert', ?, ?, ?, ?)",
          );
          const stmtFindExistingSync = db.prepare(
            `SELECT s.asset_id, a.is_deleted FROM creator_sync_items s
             LEFT JOIN assets a ON a.rowid_pk = s.asset_id
             WHERE s.source_key = ? OR (s.md5 IS NOT NULL AND ? <> '' AND s.md5 = ?)
             ORDER BY s.source_key = ? DESC LIMIT 1`,
          );
          const stmtFindExistingSig = db.prepare(
            `SELECT s.asset_id FROM creator_image_signatures s
             JOIN assets a ON a.rowid_pk = s.asset_id AND a.blob_id = s.blob_id
             JOIN asset_creators ac ON ac.asset_id = s.asset_id
             WHERE ac.creator_id = ? AND s.md5 = ? AND a.is_deleted = 0 LIMIT 1`,
          );
          const stmtReadUpgradeTarget = db.prepare(
            `SELECT a.rowid_pk, a.blob_id, b.ref_count, b.content_hash
             FROM assets a JOIN blobs b ON a.blob_id = b.id
             JOIN asset_creators ac ON ac.asset_id = a.rowid_pk
             WHERE a.uid = ? AND ac.creator_id = ? AND a.is_deleted = 0`,
          );
          const stmtSwapAssetBlob = db.prepare(
            "UPDATE assets SET blob_id=?, size=?, mtime=?, modification_time=MAX(modification_time+1,?), ext=?, width=?, height=?, has_thumbnail=0, source_url=?, source_domain=? WHERE rowid_pk=?",
          );
          const stmtMarkBlobGc = db.prepare(
            "UPDATE blobs SET ref_count=0, gc_state='pending_gc', unreferenced_seq=MAX(created_seq,?), gc_marked_at=? WHERE id=?",
          );
          const stmtDecBlob = db.prepare("UPDATE blobs SET ref_count=ref_count-1 WHERE id=?");
          const stmtInsertTombstone = db.prepare("INSERT OR IGNORE INTO blob_color_tombstones(rev, blob_id) VALUES (?, ?)");

          const ensureBlob = (prepared: PreparedSyncObject, ext: string, width: number, height: number): number => {
            const existingBlob = stmtFindBlob.get(prepared.contentHash) as { id: number; gc_state: string } | undefined;
            if (existingBlob) {
              const resurrected = existingBlob.gc_state === "pending_gc";
              if (resurrected) {
                colorRev += 1;
                colorRevDirty = true;
              }
              const upd = stmtUpdateBlob.run(now, prepared.fileStatSig, resurrected ? 1 : 0, colorRev, existingBlob.id);
              if (upd.changes !== 1) throw new Error(`Failed to increment ref_count for blob ${existingBlob.id}`);
              return existingBlob.id;
            }
            colorRev += 1;
            colorRevDirty = true;
            const aspectRatio = width > 0 && height > 0 ? width / height : 1.0;
            const matPalette = materializePalette([]);
            const ins = stmtInsertBlob.run(
              prepared.contentHash,
              prepared.size,
              mimeForExtension(ext),
              ext,
              width,
              height,
              aspectRatio,
              0,
              colorRev,
              matPalette.palettesJson,
              matPalette.palettePrimaryCss,
              matPalette.palettePresence,
              matPalette.palette0Rgb,
              matPalette.palette0Ratio,
              matPalette.palette0L,
              matPalette.palette0A,
              matPalette.palette0B,
              matPalette.palette1Rgb,
              matPalette.palette1Ratio,
              matPalette.palette1L,
              matPalette.palette1A,
              matPalette.palette1B,
              now,
              prepared.fileStatSig,
              nextSeq,
              now,
            );
            const blobId = Number(ins.lastInsertRowid);
            return blobId;
          };

          const attachExistingAsset = (
            assetId: number,
            key: string,
            md5: string,
            aliases?: string[],
            work?: { id: string; page: number },
          ) => {
            stmtLinkCreator.run(assetId, creatorId);
            if (targetFolderId !== null && stmtLinkFolder.run(assetId, targetFolderId).changes > 0) {
              folderDelta += 1;
            }
            stmtUpsertSyncItem.run(key, md5 || null, assetId);
            for (const alias of aliases ?? []) {
              stmtUpsertSyncItem.run(alias, md5 || null, assetId);
            }
            if (work) {
              stmtInsertWork.run(work.id, work.id);
              stmtClearDeletedWorkPage.run(work.id, work.page);
              stmtInsertWorkPage.run(assetId, work.id, work.page);
            }
            contentDirty = true;
          };

          let cursor = workingPlan.next;
          let imported = 0;
          let reused = 0;
          let upgraded = 0;
          let skipped = 0;

          for (const entry of entries) {
            const post = workingPlan.posts[entry.postIndex];
            if (!post) throw new Error("同步计划索引无效");

            if (entry.kind === "done") {
              if (!entry.keepCursor) cursor += 1;
              continue;
            }

            if (entry.kind === "skip") {
              if (!entry.keepCursor) cursor += 1;
              else post.result = { uid: "", time: now };
              skipped += 1;
              continue;
            }

            if (entry.kind === "reuse") {
              if (entry.matchAssetId) {
                const live = stmtCheckAssetLive.get(entry.matchAssetId) as { is_deleted: number } | undefined;
                if (!live || live.is_deleted) throw new CreatorInputError("已关联素材发生变化，请重试");
                attachExistingAsset(entry.matchAssetId, entry.key, entry.md5, entry.aliases, entry.work);
              } else {
                const sigAssetId = entry.md5
                  ? (stmtFindExistingSig.pluck().get(creatorId, entry.md5) as number | undefined)
                  : undefined;
                const existing = sigAssetId !== undefined
                  ? { asset_id: sigAssetId, is_deleted: 0 }
                  : (stmtFindExistingSync.get(entry.key, entry.md5, entry.md5, entry.key) as { asset_id: number | null; is_deleted: number | null } | undefined);
                if (!existing) throw new CreatorInputError("已关联素材发生变化，请重试");
                if (existing.asset_id && !existing.is_deleted) {
                  attachExistingAsset(existing.asset_id, entry.key, entry.md5, entry.aliases, entry.work);
                }
              }
              if (!entry.keepCursor) cursor += 1;
              else post.result = { uid: "", time: now };
              reused += 1;
              if (entry.discardPrepared && !entry.discardPrepared.deduplicated) {
                unusedNewObjects.push(entry.discardPrepared);
              }
              continue;
            }

            if (entry.kind === "upgrade") {
              const old = stmtReadUpgradeTarget.get(entry.upgrade.uid, creatorId) as
                | { rowid_pk: number; blob_id: number; ref_count: number; content_hash: string }
                | undefined;
              if (!old || old.content_hash !== entry.upgrade.version) throw new Error("同步计划已变化");
              nextSeq += 1;
              const ext = entry.ext.replace(/^\./, "").toLowerCase();
              const width = Math.max(0, Math.trunc(entry.width));
              const height = Math.max(0, Math.trunc(entry.height));
              const blobId = entry.prepared.contentHash === old.content_hash
                ? old.blob_id
                : ensureBlob(entry.prepared, ext, width, height);
              stmtSwapAssetBlob.run(
                blobId,
                entry.prepared.size,
                now,
                now,
                ext,
                width,
                height,
                entry.sourceUrl,
                entry.sourceDomain,
                old.rowid_pk,
              );
              stmtUpsertSyncItem.run(entry.key, entry.md5 || null, old.rowid_pk);
              for (const alias of entry.aliases ?? []) {
                stmtUpsertSyncItem.run(alias, entry.md5 || null, old.rowid_pk);
              }
              if (entry.work) {
                stmtInsertWork.run(entry.work.id, entry.work.id);
                stmtClearDeletedWorkPage.run(entry.work.id, entry.work.page);
                stmtInsertWorkPage.run(old.rowid_pk, entry.work.id, entry.work.page);
              }
              indexImage(db, old.rowid_pk, blobId, entry.md5, entry.image);
              if (old.blob_id !== blobId) {
                if (old.ref_count === 1) {
                  stmtMarkBlobGc.run(nextSeq, now, old.blob_id);
                  colorRev += 1;
                  colorRevDirty = true;
                  stmtInsertTombstone.run(colorRev, old.blob_id);
                } else {
                  stmtDecBlob.run(old.blob_id);
                }
              }
              post.result = { uid: entry.upgrade.uid, time: now, upgrade: true };
              workingPlan.upgraded = (workingPlan.upgraded ?? 0) + 1;
              upgraded += 1;
              if (!entry.keepCursor) cursor += 1;
              contentDirty = true;
              continue;
            }

            // kind === "newAsset": check idempotent replay & in-tx duplicates (including earlier items in this batch!)
            const requestKey = "creator-sync:" + entry.key;
            const existingReq = stmtCheckReq.get(requestKey) as { asset_id: number; asset_uid: string; is_deleted: number } | undefined;
            if (existingReq && (!existingReq.is_deleted || !workingPlan.full)) {
              if (!existingReq.is_deleted) {
                attachExistingAsset(existingReq.asset_id, entry.key, entry.md5, entry.aliases, entry.work);
              }
              if (!entry.keepCursor) cursor += 1;
              else post.result = { uid: "", time: now };
              reused += 1;
              if (!entry.prepared.deduplicated) unusedNewObjects.push(entry.prepared);
              continue;
            }

            const sameSig = entry.md5
              ? (stmtFindExistingSig.pluck().get(creatorId, entry.md5) as number | undefined)
              : undefined;
            const existingSync = sameSig !== undefined
              ? { asset_id: sameSig, is_deleted: 0 }
              : (stmtFindExistingSync.get(entry.key, entry.md5, entry.md5, entry.key) as { asset_id: number | null; is_deleted: number | null } | undefined);
            if (existingSync && ((existingSync.asset_id && !existingSync.is_deleted) || !workingPlan.full)) {
              if (existingSync.asset_id && !existingSync.is_deleted) {
                attachExistingAsset(existingSync.asset_id, entry.key, entry.md5, entry.aliases, entry.work);
              }
              if (!entry.keepCursor) cursor += 1;
              else post.result = { uid: "", time: now };
              reused += 1;
              if (!entry.prepared.deduplicated) unusedNewObjects.push(entry.prepared);
              continue;
            }

            nextSeq += 1;
            const ext = entry.ext.replace(/^\./, "").toLowerCase();
            const width = Math.max(0, Math.trunc(entry.width));
            const height = Math.max(0, Math.trunc(entry.height));
            const blobId = ensureBlob(entry.prepared, ext, width, height);
            const cleanName = truncateCodePoints(entry.name || "Untitled", 512);
            const nameNorm = truncateCodePoints(normalizeSearchText(cleanName), 512);
            const assetUid = randomUUID();
            const randomKey = Math.floor(Math.random() * 2_147_483_647);

            const insAsset = stmtInsertAsset.run(
              assetUid,
              blobId,
              cleanName,
              nameNorm,
              ext,
              classifyMediaType(ext),
              entry.prepared.size,
              width,
              height,
              entry.sourceUrl,
              entry.sourceDomain,
              now,
              now,
              now,
              randomKey,
              now,
            );
            const assetRowid = Number(insAsset.lastInsertRowid);

            upsertFtsDocument(db, assetRowid, nameNorm, "", ftsCursor);
            stmtLinkCreator.run(assetRowid, creatorId);
            indexImage(db, assetRowid, blobId, entry.md5, entry.image);
            stmtUpsertSyncItem.run(entry.key, entry.md5 || null, assetRowid);
            for (const alias of entry.aliases ?? []) {
              stmtUpsertSyncItem.run(alias, entry.md5 || null, assetRowid);
            }
            if (entry.work) {
              stmtInsertWork.run(entry.work.id, entry.work.id);
              stmtClearDeletedWorkPage.run(entry.work.id, entry.work.page);
              stmtInsertWorkPage.run(assetRowid, entry.work.id, entry.work.page);
            }
            stmtInsertFeed.run(assetRowid, now);
            if ((autoConvertFormat === "webp" || autoConvertFormat === "avif") && autoConvertFormat !== ext) {
              stmtInsertConvert.run(
                assetUid,
                entry.name,
                JSON.stringify({
                  ...convDefaults,
                  format: autoConvertFormat,
                  replace: policy.replaceAfterConvert,
                  hash: entry.prepared.contentHash,
                  creatorId,
                  planId: workingPlan.id,
                }),
                now,
              );
            }
            if (targetFolderId !== null && stmtLinkFolder.run(assetRowid, targetFolderId).changes > 0) {
              folderDelta += 1;
            }
            for (const rawTag of entry.tags) {
              const trimmed = rawTag.trim();
              if (!trimmed) continue;
              const normTag = truncateCodePoints(normalizeSearchText(trimmed), 100);
              if (!normTag) continue;
              let tagId = tagCache.get(normTag);
              if (tagId === undefined) {
                const existingTag = stmtFindTag.get(normTag) as { id: number } | undefined;
                tagId = existingTag
                  ? existingTag.id
                  : Number(stmtInsertTag.run(truncateCodePoints(trimmed, 100), normTag, now).lastInsertRowid);
                tagCache.set(normTag, tagId);
              }
              if (stmtLinkTag.run(assetRowid, tagId).changes > 0) tagsDirty = true;
            }
            stmtInsertReq.run(requestKey, assetRowid, assetUid, now);

            post.result = { uid: assetUid, time: now };
            workingPlan.imported += 1;
            imported += 1;
            if (!entry.keepCursor) cursor += 1;
            contentDirty = true;
          }

          if (targetFolderId !== null && folderDelta > 0) {
            db.prepare("UPDATE folders SET direct_count = direct_count + ?, updated_at = ? WHERE id = ?")
              .run(folderDelta, now, targetFolderId);
            bumpMetaRevision(db, "folder_revision");
          }
          if (tagsDirty) {
            bumpMetaRevision(db, "tags_revision");
          }
          if (contentDirty) {
            db.prepare("UPDATE meta SET value = ? WHERE key = 'mutation_seq'").run(String(nextSeq));
            if (colorRevDirty) {
              db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(colorRev));
            }
            bumpMetaRevision(db, "content_revision");
          }

          workingPlan.next = cursor;
          saveBatchProgress(db, workingPlan, entries.map(entry => entry.postIndex), !splitPayload);
          return { plan: workingPlan, imported, reused, upgraded, skipped };
        },
        { priority: "P1", estimatedItems: entries.length, estimatedWalBytes, label: "creator-sync-batch" },
      );
    } catch (commitError) {
      // Stage-2 orphan compensation for any newly published object that didn't land in blobs.
      const toCheck = entries.flatMap((entry) =>
        (entry.kind === "newAsset" || entry.kind === "upgrade") && !entry.prepared.deduplicated
          ? [entry.prepared]
          : entry.kind === "reuse" && entry.discardPrepared && !entry.discardPrepared.deduplicated
            ? [entry.discardPrepared]
            : [],
      );
      await this.cleanupOrphanSyncObjects(toCheck);
      throw commitError;
    }

    await this.cleanupOrphanSyncObjects(unusedNewObjects);
    return txResult;
  }

  private async cleanupOrphanSyncObjects(objects: PreparedSyncObject[]): Promise<void> {
    if (objects.length === 0) return;
    const byHash = new Map<string, PreparedSyncObject[]>();
    for (const obj of objects) {
      const list = byHash.get(obj.contentHash);
      if (list) list.push(obj);
      else byHash.set(obj.contentHash, [obj]);
    }
    try {
      const verifyDb = new Database(this.writer.dbPath, { readonly: true });
      try {
        verifyDb.pragma("busy_timeout = 1000");
        const checkStmt = verifyDb.prepare("SELECT 1 FROM blobs WHERE content_hash = ? LIMIT 1");
        for (const [hash, list] of byHash) {
          for (const obj of list) obj.release();
          const delLease = this.leases.tryAcquireDelete(`sync-orphan:${randomUUID()}`, hash);
          if (!delLease) continue;
          try {
            if (!this.protection.isHashProtected(hash) && !checkStmt.get(hash)) {
              await durableUnlink(list[0].dstPath, { ignoreMissing: true }).catch(() => {});
            }
          } finally {
            delLease.release();
          }
        }
      } finally {
        verifyDb.close();
      }
    } catch {
      // Safe fallback: leave for startup/audit orphan cleanup if DB cannot be opened right now.
    }
  }
}
