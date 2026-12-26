import { pipeline } from "node:stream/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { canonicalJsonStringify, signEnvelope, verifyEnvelopeSha256 } from "./canonical-json.js";
import type { ObjectLeaseManager } from "./lease-manager.js";
import { objectAbsolutePath, sha256File, type ProtectionCheckPort } from "./object-store.js";
import {
  computeFileStatSig,
  durableRename,
  durableUnlink,
  durableWriteFile,
  getAvailableDiskBytes,
  fsyncFile,
} from "./portability-fs.js";
import { initBackupCatalogSchema, initProtectionSchema } from "./schema.js";
import type { VaultWriterGateway } from "./writer-gateway.js";

export type SnapshotKind = "scheduled" | "manual" | "pre_restore" | "pre_upgrade";
export type SnapshotState = "CREATING" | "PUBLISHED" | "RESTORING" | "DELETING" | "FAILED";
export type ProtectionHealthState = "HEALTHY" | "REBUILDING" | "FAIL_CLOSED";

export interface SnapshotRecord {
  id: string;
  kind: SnapshotKind;
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
  schemaVersion: number;
  state: SnapshotState;
  mutationSeq: number;
  relativeFile: string;
  dbSha256: string;
  objectCount: number;
  objectsIndexed: boolean;
  createdAt: number;
  expiresAt: number;
}

/** Frozen Schema #1: snap-<id>.meta.json */
export interface SnapshotMetaEnvelope {
  schemaVersion: 1;
  snapshotId: string;
  kind: SnapshotKind;
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
  schemaVersionDb: number;
  mutationSeq: number;
  relativeFile: string;
  dbSha256: string;
  objectCount: number;
  createdAt: number;
  expiresAt: number;
  sha256: string;
}

/** Frozen Schema #2: external-running/<backupId>.json */
export interface ExternalBackupMarkerEnvelope {
  schemaVersion: 1;
  backupId: string;
  vaultId: string;
  incarnationId: string;
  sourceSnapshotId: string;
  mountSessionId: string;
  ownerPid: number;
  targetIdentity: string;
  createdAt: number;
  heartbeatAt: number;
  sha256: string;
}

/** Frozen Schema #4: target/backup-manifest.json */
export interface ExternalBackupManifestEnvelope {
  schemaVersion: 1;
  formatVersion: 1;
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
  schemaVersionDb: number;
  hashAlgorithm: "sha256";
  objectLayout: "4096-ab-c";
  snapshotId: string;
  dbSha256: string;
  objectCount: number;
  totalBytes: number;
  createdAt: number;
  sha256: string;
}

export interface ExternalBackupResult {
  backupId: string;
  sourceSnapshotId: string;
  copiedObjects: number;
  reusedObjects: number;
  reverifiedObjects: number;
  totalBytes: number;
  manifestPath: string;
}

const SNAPSHOT_FILENAME_RE = /^snap-([a-zA-Z0-9_-]+)\.db$/;
const SNAPSHOT_META_RE = /^snap-([a-zA-Z0-9_-]+)\.meta\.json$/;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.locked) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.locked = true;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    }
  }
}

/**
 * S2 ProtectionCatalog:
 * - Serializes ALL protection state mutations via `protectionWriteMutex` (eliminating backup-vs-rotation races).
 * - Exposes internal `createSnapshotLocked()` so RecoveryCoordinator NEVER self-deadlocks when creating `pre_restore`.
 * - 5-state snapshot machine (CREATING, PUBLISHED, RESTORING, DELETING, FAILED) with strict `.db` before `.meta` write order and reverse delete order (zero `.trash/` directory).
 * - Deterministic 4-step FK-safe `rebuildProtectionDb()` + every-mount `reconcileExternalBackupMarkers()` using `mountSessionId`.
 * - External backup catalog stores `file_stat_sig` + TTL re-verify to catch same-size silent corruption.
 */
export class ProtectionCatalog implements ProtectionCheckPort {
  readonly protectionDbPath: string;
  readonly externalMarkersDir: string;
  private db: Database.Database | null = null;
  private healthState: ProtectionHealthState = "HEALTHY";
  private failClosedReason: string | null = null;
  private readonly writeMutex = new AsyncMutex();

  constructor(
    readonly backupsRootDir: string,
    readonly vaultId: string,
    readonly canonicalVaultRoot: string,
    readonly mountSessionId: string,
    private readonly leases: ObjectLeaseManager,
    private readonly writer: VaultWriterGateway,
    private readonly opts?: { bypassFreeSpaceCheck?: boolean; verifyTtlMs?: number },
  ) {
    mkdirSync(backupsRootDir, { recursive: true });
    this.protectionDbPath = join(backupsRootDir, "protection.db");
    this.externalMarkersDir = join(backupsRootDir, "external-running");
    mkdirSync(this.externalMarkersDir, { recursive: true });
  }

  getHealthState(): { state: ProtectionHealthState; reason: string | null } {
    return { state: this.healthState, reason: this.failClosedReason };
  }

  isFailClosed(): boolean {
    return this.healthState !== "HEALTHY" || this.db === null;
  }

  hasUnindexedProtectedSnapshots(): boolean {
    if (!this.db) return true;
    const row = this.db
      .prepare(
        `SELECT 1 FROM snapshots
         WHERE state IN ('CREATING', 'PUBLISHED', 'RESTORING', 'FAILED') AND objects_indexed = 0
         LIMIT 1`,
      )
      .get();
    return Boolean(row);
  }

  isHashProtected(contentHash: string): boolean {
    if (!this.db || this.healthState !== "HEALTHY") return true; // Fail-closed!
    const row = this.db
      .prepare(
        `SELECT 1
         FROM snapshot_objects so
         JOIN snapshots s ON s.id = so.snapshot_id
         WHERE so.content_hash = ?
           AND s.state IN ('CREATING', 'PUBLISHED', 'RESTORING', 'FAILED')
         LIMIT 1`,
      )
      .get(contentHash);
    return Boolean(row);
  }

  async runWithProtectionLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.writeMutex.runExclusive(fn);
  }

  /**
   * Startup Step ③: Open or deterministically rebuild `protection.db`, backfill CREATING snapshot_objects,
   * apply optional deferred snapshot publish, finish DELETING snapshots, and reconcile external backup markers.
   */
  async initializeAndReconcile(opts?: { deferredPublishSnapshotId?: string | null }): Promise<void> {
    await this.writeMutex.runExclusive(async () => {
      let needsRebuild = !existsSync(this.protectionDbPath);
      if (!needsRebuild) {
        try {
          this.db = new Database(this.protectionDbPath);
          const check = String(this.db.pragma("quick_check", { simple: true }));
          if (check !== "ok") {
            needsRebuild = true;
            this.db.close();
            this.db = null;
          } else {
            initProtectionSchema(this.db);
          }
        } catch {
          needsRebuild = true;
          if (this.db) {
            try {
              this.db.close();
            } catch {
              // ignore
            }
            this.db = null;
          }
        }
      }

      if (needsRebuild) {
        await this.rebuildProtectionDbLocked();
      }

      if (!this.db || this.healthState === "FAIL_CLOSED") {
        return;
      }

      // Apply deferred snapshot state reset from Restore Journal Step ②
      if (opts?.deferredPublishSnapshotId) {
        this.db
          .prepare("UPDATE snapshots SET state = 'PUBLISHED' WHERE id = ? AND state = 'RESTORING'")
          .run(opts.deferredPublishSnapshotId);
      }

      // Any orphaned RESTORING snapshot without a journal reverts to PUBLISHED
      this.db.prepare("UPDATE snapshots SET state = 'PUBLISHED' WHERE state = 'RESTORING'").run();

      // Recover any CREATING snapshots: extract snapshot_objects if .db is valid & intact, else mark FAILED
      const creatingRows = this.db
        .prepare("SELECT id, relative_file FROM snapshots WHERE state = 'CREATING'")
        .all() as Array<{ id: string; relative_file: string }>;
      for (const row of creatingRows) {
        const snapPath = join(this.backupsRootDir, row.relative_file || `snap-${row.id}.db`);
        if (existsSync(snapPath)) {
          try {
            const count = this.extractSnapshotObjectsIntoProtectionDb(row.id, snapPath);
            this.db
              .prepare("UPDATE snapshots SET state = 'FAILED', object_count = ?, objects_indexed = 1 WHERE id = ?")
              .run(count, row.id);
          } catch {
            this.setFailClosed(`Corrupt CREATING snapshot DB: ${snapPath}`);
            return;
          }
        } else {
          this.db.prepare("DELETE FROM snapshot_objects WHERE snapshot_id = ?").run(row.id);
          this.db.prepare("UPDATE snapshots SET state = 'FAILED', objects_indexed = 1 WHERE id = ?").run(row.id);
        }
      }

      // Resume any DELETING snapshots idempotently
      const deletingRows = this.db
        .prepare("SELECT id FROM snapshots WHERE state = 'DELETING'")
        .all() as Array<{ id: string }>;
      for (const row of deletingRows) {
        await durableUnlink(join(this.backupsRootDir, `snap-${row.id}.meta.json`), { ignoreMissing: true });
        await durableUnlink(join(this.backupsRootDir, `snap-${row.id}.db`), { ignoreMissing: true });
        this.db.prepare("DELETE FROM snapshots WHERE id = ?").run(row.id);
      }

      // Every-mount external backup marker reconciliation
      await this.reconcileExternalBackupMarkersLocked();
    });
  }

  private setFailClosed(reason: string): void {
    this.healthState = "FAIL_CLOSED";
    this.failClosedReason = reason;
  }

  /**
   * 4-step deterministic FK-safe self-healing rebuild of `protection.db`.
   * Safety-critical scope: snapshots + snapshot_objects + active_external_backups.
   * (`backup_history` is audit-only and not rebuilt if `protection.db` is totally lost.)
   */
  async rebuildProtectionDb(): Promise<void> {
    await this.writeMutex.runExclusive(() => this.rebuildProtectionDbLocked());
  }

  private async rebuildProtectionDbLocked(): Promise<void> {
    this.healthState = "REBUILDING";
    this.failClosedReason = null;

    const opId = `rebuild-protection:${randomUUID()}`;
    const barrier = await this.leases.acquireDeleteBarrier(opId);
    const quarantineDir = join(this.canonicalVaultRoot, "staging", "quarantine");

    try {
      if (this.db) {
        this.db.close();
        this.db = null;
      }

      // Step 1: Clean up all *.tmp files in backupsRootDir
      const dirEntries = await readdir(this.backupsRootDir);
      for (const name of dirEntries) {
        if (name.endsWith(".tmp")) {
          await durableUnlink(join(this.backupsRootDir, name), { ignoreMissing: true });
        }
      }

      const freshPath = join(this.backupsRootDir, `protection.rebuilding.${Date.now()}.db`);
      const freshDb = new Database(freshPath);
      initProtectionSchema(freshDb);

      const seenIds = new Set<string>();
      const dbFiles = dirEntries.filter((n) => SNAPSHOT_FILENAME_RE.test(n));
      const metaFiles = new Set(dirEntries.filter((n) => SNAPSHOT_META_RE.test(n)));

      // Step 2: Rebuild snapshot skeletons & snapshot_objects FIRST (FK-safe before external markers)
      for (const dbFile of dbFiles) {
        const m = SNAPSHOT_FILENAME_RE.exec(dbFile)!;
        const snapId = m[1];
        if (seenIds.has(snapId)) {
          freshDb.close();
          await durableUnlink(freshPath, { ignoreMissing: true });
          this.setFailClosed(`Duplicate snapshot ID detected during rebuild: ${snapId}`);
          return;
        }
        seenIds.add(snapId);

        const snapPath = join(this.backupsRootDir, dbFile);
        const metaFile = `snap-${snapId}.meta.json`;
        const metaPath = join(this.backupsRootDir, metaFile);
        metaFiles.delete(metaFile);

        let snapInfo: {
          vaultId: string;
          incarnationId: string;
          vaultEpoch: number;
          schemaVersion: number;
          mutationSeq: number;
          objects: Array<{ content_hash: string; size: number }>;
        };
        try {
          snapInfo = this.inspectSnapshotDb(snapPath);
        } catch (err) {
          freshDb.close();
          await durableUnlink(freshPath, { ignoreMissing: true });
          this.setFailClosed(
            `Corrupt snapshot DB ${dbFile}: ${err instanceof Error ? err.message : String(err)}. Run vault snapshots quarantine ${snapId}`,
          );
          return;
        }

        const { sha256: actualDbSha } = await sha256File(snapPath);
        let parsedMeta: SnapshotMetaEnvelope | null = null;
        if (existsSync(metaPath)) {
          try {
            const raw = JSON.parse(await readFile(metaPath, "utf8")) as unknown;
            if (verifyEnvelopeSha256(raw)) {
              const env = raw as unknown as SnapshotMetaEnvelope;
              if (
                env.schemaVersion === 1 &&
                env.snapshotId === snapId &&
                env.vaultId === snapInfo.vaultId &&
                env.dbSha256 === actualDbSha
              ) {
                parsedMeta = env;
              }
            }
          } catch {
            parsedMeta = null;
          }
        }

        const state: SnapshotState = parsedMeta ? "PUBLISHED" : "FAILED";
        const now = Date.now();
        const tx = freshDb.transaction(() => {
          freshDb
            .prepare(
              `INSERT INTO snapshots (
                id, kind, vault_id, incarnation_id, vault_epoch, schema_version,
                state, mutation_seq, relative_file, db_sha256, object_count, objects_indexed,
                created_at, expires_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            )
            .run(
              snapId,
              parsedMeta?.kind ?? "manual",
              snapInfo.vaultId,
              snapInfo.incarnationId,
              snapInfo.vaultEpoch,
              snapInfo.schemaVersion,
              state,
              snapInfo.mutationSeq,
              dbFile,
              actualDbSha,
              snapInfo.objects.length,
              parsedMeta?.createdAt ?? now,
              parsedMeta?.expiresAt ?? now + 30 * 86_400_000,
            );
          const insObj = freshDb.prepare(
            "INSERT OR IGNORE INTO snapshot_objects (snapshot_id, content_hash, size) VALUES (?, ?, ?)",
          );
          for (const obj of snapInfo.objects) {
            insObj.run(snapId, obj.content_hash, obj.size);
          }
        });
        tx();
      }

      // Orphan `.meta.json` with NO `.db` -> quarantine (zero phantom protection)
      for (const orphanMeta of metaFiles) {
        await mkdir(quarantineDir, { recursive: true });
        await durableRename(
          join(this.backupsRootDir, orphanMeta),
          join(quarantineDir, `${Date.now()}_orphan_${orphanMeta}`),
        );
      }

      // Close and atomically swap rebuilt protection.db into place
      freshDb.pragma("wal_checkpoint(TRUNCATE)");
      freshDb.close();
      await durableUnlink(`${this.protectionDbPath}-wal`, { ignoreMissing: true });
      await durableUnlink(`${this.protectionDbPath}-shm`, { ignoreMissing: true });
      await durableRename(freshPath, this.protectionDbPath);
      await durableUnlink(`${freshPath}-wal`, { ignoreMissing: true });
      await durableUnlink(`${freshPath}-shm`, { ignoreMissing: true });

      this.db = new Database(this.protectionDbPath);
      initProtectionSchema(this.db);

      // Step 3: Reconcile external backup markers AFTER snapshots exist (zero FK conflict)
      await this.reconcileExternalBackupMarkersLocked();

      if ((this.healthState as ProtectionHealthState) !== "FAIL_CLOSED") {
        this.healthState = "HEALTHY";
      }
    } finally {
      barrier.release();
    }
  }

  private inspectSnapshotDb(snapPath: string): {
    vaultId: string;
    incarnationId: string;
    vaultEpoch: number;
    schemaVersion: number;
    mutationSeq: number;
    objects: Array<{ content_hash: string; size: number }>;
  } {
    const sdb = new Database(snapPath, { readonly: true });
    try {
      const check = String(sdb.pragma("integrity_check", { simple: true }));
      if (check !== "ok") throw new Error(`integrity_check failed: ${check}`);
      const getMeta = (k: string): string => {
        const r = sdb.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined;
        if (!r) throw new Error(`Missing meta key ${k}`);
        return r.value;
      };
      const objects = sdb
        .prepare("SELECT DISTINCT b.content_hash, b.size FROM assets a JOIN blobs b ON b.id = a.blob_id")
        .all() as Array<{ content_hash: string; size: number }>;
      return {
        vaultId: getMeta("vault_id"),
        incarnationId: getMeta("incarnation_id"),
        vaultEpoch: Number(getMeta("vault_epoch")),
        schemaVersion: Number(getMeta("schema_version")),
        mutationSeq: Number(getMeta("mutation_seq")),
        objects,
      };
    } finally {
      sdb.close();
    }
  }

  private extractSnapshotObjectsIntoProtectionDb(snapshotId: string, snapPath: string): number {
    if (!this.db) throw new Error("protection.db not open");
    const info = this.inspectSnapshotDb(snapPath);
    const tx = this.db.transaction(() => {
      this.db!.prepare("DELETE FROM snapshot_objects WHERE snapshot_id = ?").run(snapshotId);
      const ins = this.db!.prepare(
        "INSERT OR IGNORE INTO snapshot_objects (snapshot_id, content_hash, size) VALUES (?, ?, ?)",
      );
      for (const obj of info.objects) {
        ins.run(snapshotId, obj.content_hash, obj.size);
      }
    });
    tx();
    return info.objects.length;
  }

  /**
   * Every-mount external backup marker reconciliation using `mountSessionId` (zero PID reuse bugs).
   */
  private async reconcileExternalBackupMarkersLocked(): Promise<void> {
    if (!this.db) return;
    if (!existsSync(this.externalMarkersDir)) return;
    const files = await readdir(this.externalMarkersDir);
    const now = Date.now();

    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const markerPath = join(this.externalMarkersDir, file);
      let marker: ExternalBackupMarkerEnvelope;
      try {
        const parsed = JSON.parse(await readFile(markerPath, "utf8")) as unknown;
        if (!verifyEnvelopeSha256(parsed)) {
          this.setFailClosed(`Corrupt external backup marker checksum: ${file}`);
          return;
        }
        const env = parsed as unknown as ExternalBackupMarkerEnvelope;
        if (
          env.schemaVersion !== 1 ||
          typeof env.backupId !== "string" ||
          typeof env.sourceSnapshotId !== "string" ||
          typeof env.mountSessionId !== "string"
        ) {
          this.setFailClosed(`Invalid external backup marker schema: ${file}`);
          return;
        }
        marker = env;
      } catch {
        this.setFailClosed(`Unreadable external backup marker: ${file}`);
        return;
      }

      // 1. If backup_history already has ANY terminal outcome (COMPLETED/FAILED/CANCELLED) -> delete stale marker
      const hist = this.db
        .prepare("SELECT outcome FROM backup_history WHERE id = ?")
        .get(marker.backupId) as { outcome: string } | undefined;
      if (hist) {
        this.db.prepare("DELETE FROM active_external_backups WHERE id = ?").run(marker.backupId);
        await durableUnlink(markerPath, { ignoreMissing: true });
        continue;
      }

      // 2. If source snapshot is missing or corrupted -> terminal FAILED + clean marker (never pin phantom snapshot)
      const snapRow = this.db
        .prepare("SELECT state FROM snapshots WHERE id = ?")
        .get(marker.sourceSnapshotId) as { state: SnapshotState } | undefined;
      if (!snapRow || snapRow.state === "DELETING") {
        const tx = this.db.transaction(() => {
          this.db!.prepare("DELETE FROM active_external_backups WHERE id = ?").run(marker.backupId);
          this.db!.prepare(
            `INSERT OR REPLACE INTO backup_history (id, source_snapshot_id, target_identity, outcome, finished_at, last_error)
             VALUES (?, ?, ?, 'FAILED', ?, 'source_snapshot_missing')`,
          ).run(marker.backupId, marker.sourceSnapshotId, marker.targetIdentity, now);
        });
        tx();
        await durableUnlink(markerPath, { ignoreMissing: true });
        continue;
      }

      // 3. Under single-host mount contract, any marker from a prior mountSessionId is a crashed backup residue
      if (marker.mountSessionId !== this.mountSessionId) {
        const tx = this.db.transaction(() => {
          this.db!.prepare("DELETE FROM active_external_backups WHERE id = ?").run(marker.backupId);
          this.db!.prepare(
            `INSERT OR REPLACE INTO backup_history (id, source_snapshot_id, target_identity, outcome, finished_at, last_error)
             VALUES (?, ?, ?, 'FAILED', ?, 'abandoned_on_crash')`,
          ).run(marker.backupId, marker.sourceSnapshotId, marker.targetIdentity, now);
        });
        tx();
        await durableUnlink(markerPath, { ignoreMissing: true });
        continue;
      }

      // 4. Same mountSessionId: ensure active row exists; if heartbeat stale > 5 min -> terminate FAILED
      const stale = now - marker.heartbeatAt > 5 * 60 * 1000;
      if (stale) {
        const tx = this.db.transaction(() => {
          this.db!.prepare("DELETE FROM active_external_backups WHERE id = ?").run(marker.backupId);
          this.db!.prepare(
            `INSERT OR REPLACE INTO backup_history (id, source_snapshot_id, target_identity, outcome, finished_at, last_error)
             VALUES (?, ?, ?, 'FAILED', ?, 'heartbeat_timeout')`,
          ).run(marker.backupId, marker.sourceSnapshotId, marker.targetIdentity, now);
        });
        tx();
        await durableUnlink(markerPath, { ignoreMissing: true });
      } else {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO active_external_backups
             (id, source_snapshot_id, target_identity, mount_session_id, owner_pid, created_at, heartbeat_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            marker.backupId,
            marker.sourceSnapshotId,
            marker.targetIdentity,
            marker.mountSessionId,
            marker.ownerPid,
            marker.createdAt,
            marker.heartbeatAt,
          );
      }
    }
  }

  /** Public snapshot creation (acquires protectionWriteMutex). */
  async createSnapshot(kind: SnapshotKind, opts?: { retentionDays?: number }): Promise<SnapshotRecord> {
    return this.writeMutex.runExclusive(() => this.createSnapshotLocked(kind, opts));
  }

  /**
   * Internal locked snapshot creator — called directly by RecoveryCoordinator while ALREADY holding `protectionWriteMutex`
   * (eliminates re-entrant mutex self-deadlock during pre_restore creation!).
   */
  async createSnapshotLocked(kind: SnapshotKind, opts?: { retentionDays?: number }): Promise<SnapshotRecord> {
    if (!this.db || this.healthState !== "HEALTHY") {
      throw new Error(`ProtectionCatalog is not healthy (${this.healthState}: ${this.failClosedReason})`);
    }

    const opId = `snapshot:${randomUUID()}`;
    const opHandle = this.leases.beginOperation(opId, "snapshot");
    const barrier = await this.leases.acquireDeleteBarrier(opId);
    const snapId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const relFile = `snap-${snapId}.db`;
    const tmpPath = join(this.backupsRootDir, `${relFile}.tmp`);
    const finalDbPath = join(this.backupsRootDir, relFile);
    const metaPath = join(this.backupsRootDir, `snap-${snapId}.meta.json`);
    const now = Date.now();
    const expiresAt = now + (opts?.retentionDays ?? 30) * 86_400_000;

    try {
      if (!this.opts?.bypassFreeSpaceCheck && existsSync(this.writer.dbPath)) {
        const dbStat = await stat(this.writer.dbPath);
        const free = await getAvailableDiskBytes(this.backupsRootDir);
        const required = Math.ceil(dbStat.size * 2.5) + 1024 * 1024 * 1024;
        if (free < required) {
          throw new Error(`Insufficient space on backup volume for snapshot (free=${free}, required=${required})`);
        }
      }

      // Record CREATING row (objects_indexed = 0 blocks GC fail-closed)
      const metaInit = await this.writer.execute(
        (db) => {
          const get = (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string }).value;
          return {
            vaultId: get("vault_id"),
            incarnationId: get("incarnation_id"),
            vaultEpoch: Number(get("vault_epoch")),
            schemaVersion: Number(get("schema_version")),
            mutationSeq: Number(get("mutation_seq")),
          };
        },
        { priority: "P0", label: "read-meta-for-snapshot" },
      );

      this.db
        .prepare(
          `INSERT INTO snapshots (
            id, kind, vault_id, incarnation_id, vault_epoch, schema_version,
            state, mutation_seq, relative_file, db_sha256, object_count, objects_indexed,
            created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'CREATING', ?, ?, '', 0, 0, ?, ?)`,
        )
        .run(
          snapId,
          kind,
          metaInit.vaultId,
          metaInit.incarnationId,
          metaInit.vaultEpoch,
          metaInit.schemaVersion,
          metaInit.mutationSeq,
          relFile,
          now,
          expiresAt,
        );

      // Step 1: VACUUM INTO tmp -> verify integrity & compute sha256 -> rename to .db FIRST
      await this.writer.runVacuumInto(tmpPath);
      const snapInfo = this.inspectSnapshotDb(tmpPath);
      const { sha256: dbSha256 } = await sha256File(tmpPath);
      await durableRename(tmpPath, finalDbPath);

      // Step 2: Populate snapshot_objects & mark objects_indexed = 1 in protection.db
      const tx = this.db.transaction(() => {
        const ins = this.db!.prepare(
          "INSERT OR IGNORE INTO snapshot_objects (snapshot_id, content_hash, size) VALUES (?, ?, ?)",
        );
        for (const obj of snapInfo.objects) {
          ins.run(snapId, obj.content_hash, obj.size);
        }
        this.db!.prepare(
          `UPDATE snapshots
           SET mutation_seq = ?, db_sha256 = ?, object_count = ?, objects_indexed = 1
           WHERE id = ?`,
        ).run(snapInfo.mutationSeq, dbSha256, snapInfo.objects.length, snapId);
      });
      tx();

      // Step 3: Write .meta.json SECOND (after .db is safely in place)
      const metaEnvelope = signEnvelope<SnapshotMetaEnvelope>({
        schemaVersion: 1,
        snapshotId: snapId,
        kind,
        vaultId: snapInfo.vaultId,
        incarnationId: snapInfo.incarnationId,
        vaultEpoch: snapInfo.vaultEpoch,
        schemaVersionDb: snapInfo.schemaVersion,
        mutationSeq: snapInfo.mutationSeq,
        relativeFile: relFile,
        dbSha256,
        objectCount: snapInfo.objects.length,
        createdAt: now,
        expiresAt,
      });
      await durableWriteFile(metaPath, canonicalJsonStringify(metaEnvelope));

      // Step 4: Publish snapshot
      this.db.prepare("UPDATE snapshots SET state = 'PUBLISHED' WHERE id = ?").run(snapId);

      return {
        id: snapId,
        kind,
        vaultId: snapInfo.vaultId,
        incarnationId: snapInfo.incarnationId,
        vaultEpoch: snapInfo.vaultEpoch,
        schemaVersion: snapInfo.schemaVersion,
        state: "PUBLISHED",
        mutationSeq: snapInfo.mutationSeq,
        relativeFile: relFile,
        dbSha256,
        objectCount: snapInfo.objects.length,
        objectsIndexed: true,
        createdAt: now,
        expiresAt,
      };
    } catch (error) {
      await durableUnlink(tmpPath, { ignoreMissing: true }).catch(() => {});
      if (this.db) {
        const hasDb = existsSync(finalDbPath);
        if (!hasDb) {
          this.db.prepare("DELETE FROM snapshot_objects WHERE snapshot_id = ?").run(snapId);
          this.db.prepare("UPDATE snapshots SET state = 'FAILED', objects_indexed = 1 WHERE id = ?").run(snapId);
        } else {
          this.db.prepare("UPDATE snapshots SET state = 'FAILED' WHERE id = ?").run(snapId);
        }
      }
      throw error;
    } finally {
      barrier.release();
      opHandle.end();
    }
  }

  /**
   * Delete a PUBLISHED or FAILED snapshot in strict reverse order (.meta.json first, then .db, then DB row).
   * Protected by `protectionWriteMutex` against concurrent external backup selection.
   */
  async deleteSnapshot(snapshotId: string): Promise<boolean> {
    return this.writeMutex.runExclusive(async () => {
      if (!this.db || this.healthState !== "HEALTHY") {
        throw new Error("ProtectionCatalog is not healthy");
      }
      const row = this.db
        .prepare("SELECT state FROM snapshots WHERE id = ?")
        .get(snapshotId) as { state: SnapshotState } | undefined;
      if (!row || (row.state !== "PUBLISHED" && row.state !== "FAILED")) {
        return false;
      }

      const activePin = this.db
        .prepare("SELECT 1 FROM active_external_backups WHERE source_snapshot_id = ? LIMIT 1")
        .get(snapshotId);
      if (activePin) return false;

      // Also check durable markers on disk defensively
      const markers = await readdir(this.externalMarkersDir);
      for (const mFile of markers) {
        if (!mFile.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(await readFile(join(this.externalMarkersDir, mFile), "utf8")) as {
            sourceSnapshotId?: string;
          };
          if (parsed.sourceSnapshotId === snapshotId) return false;
        } catch {
          return false;
        }
      }

      this.db.prepare("UPDATE snapshots SET state = 'DELETING' WHERE id = ?").run(snapshotId);
      await durableUnlink(join(this.backupsRootDir, `snap-${snapshotId}.meta.json`), { ignoreMissing: true });
      await durableUnlink(join(this.backupsRootDir, `snap-${snapshotId}.db`), { ignoreMissing: true });
      this.db.prepare("DELETE FROM snapshots WHERE id = ?").run(snapshotId);
      return true;
    });
  }

  listSnapshots(): SnapshotRecord[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare("SELECT * FROM snapshots ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as SnapshotKind,
      vaultId: String(r.vault_id),
      incarnationId: String(r.incarnation_id),
      vaultEpoch: Number(r.vault_epoch),
      schemaVersion: Number(r.schema_version),
      state: r.state as SnapshotState,
      mutationSeq: Number(r.mutation_seq ?? 0),
      relativeFile: String(r.relative_file),
      dbSha256: String(r.db_sha256),
      objectCount: Number(r.object_count),
      objectsIndexed: Number(r.objects_indexed) === 1,
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
    }));
  }

  getSnapshotLocked(snapshotId: string): SnapshotRecord | null {
    return this.listSnapshots().find((s) => s.id === snapshotId) ?? null;
  }

  setSnapshotStateLocked(snapshotId: string, state: SnapshotState): void {
    if (!this.db) throw new Error("protection.db not open");
    this.db.prepare("UPDATE snapshots SET state = ? WHERE id = ?").run(state, snapshotId);
  }

  /**
   * Incremental External Disk Backup:
   * - Serializes source snapshot selection + marker write + active DB row under `protectionWriteMutex`.
   * - Cleans up marker immediately if startup DB insert fails.
   * - Uses `backup-catalog.db` with `file_stat_sig` + 30d TTL / `--deep-verify` SHA-256 verification.
   * - Writes frozen `backup-manifest.json` -> commits `backup_history(COMPLETED)` + deletes active -> unlinks marker.
   */
  async runExternalBackup(
    targetDir: string,
    opts?: { deepVerify?: boolean; sourceSnapshotId?: string },
  ): Promise<ExternalBackupResult> {
    const opId = `ext-backup:${randomUUID()}`;
    const opHandle = this.leases.beginOperation(opId, "external-backup");
    const backupId = `bk-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const markerPath = join(this.externalMarkersDir, backupId + ".json");
    const pendingDb = join(targetDir, "snap-" + backupId + ".tmp");
    const verifyTtlMs = this.opts?.verifyTtlMs ?? THIRTY_DAYS_MS;

    let sourceSnap: SnapshotRecord;
    let markerWritten = false;
    let activeInserted = false;

    try {
      // Phase 1: Select snapshot, write durable marker FIRST, then insert active row (all under protectionWriteMutex)
      sourceSnap = await this.writeMutex.runExclusive(async () => {
        if (!this.db || this.healthState !== "HEALTHY") {
          throw new Error("ProtectionCatalog is not healthy");
        }
        const snap = opts?.sourceSnapshotId
          ? this.getSnapshotLocked(opts.sourceSnapshotId)
          : this.listSnapshots().find((s) => s.state === "PUBLISHED") ?? null;
        if (!snap || snap.state !== "PUBLISHED") {
          throw new Error("No PUBLISHED snapshot available for external backup");
        }
        const now = Date.now();
        const marker = signEnvelope<ExternalBackupMarkerEnvelope>({
          schemaVersion: 1,
          backupId,
          vaultId: snap.vaultId,
          incarnationId: snap.incarnationId,
          sourceSnapshotId: snap.id,
          mountSessionId: this.mountSessionId,
          ownerPid: process.pid,
          targetIdentity: targetDir,
          createdAt: now,
          heartbeatAt: now,
        });
        await durableWriteFile(markerPath, canonicalJsonStringify(marker));
        markerWritten = true;

        try {
          const check = this.db
            .prepare("SELECT state FROM snapshots WHERE id = ?")
            .get(snap.id) as { state: SnapshotState } | undefined;
          if (!check || check.state !== "PUBLISHED") {
            throw new Error(`Snapshot ${snap.id} is no longer PUBLISHED`);
          }
          this.db
            .prepare(
              `INSERT INTO active_external_backups
               (id, source_snapshot_id, target_identity, mount_session_id, owner_pid, created_at, heartbeat_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(backupId, snap.id, targetDir, this.mountSessionId, process.pid, now, now);
          activeInserted = true;
        } catch (err) {
          // Immediately clean up marker if DB insert failed (fixes DeepSeek R7 P2-9!)
          await durableUnlink(markerPath, { ignoreMissing: true }).catch(() => {});
          markerWritten = false;
          throw err;
        }

        return snap;
      });

      // Phase 2: Copy snapshot DB & objects to external target
      await mkdir(targetDir, { recursive: true });
      const snapSrcPath = join(this.backupsRootDir, sourceSnap.relativeFile);
      const snapDstPath = join(targetDir, "snap.db");
      const manifestPath = join(targetDir, "backup-manifest.json");
      const previous: unknown = existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, "utf8")) : null;
      if (previous !== null && (!verifyEnvelopeSha256(previous) || previous.vaultId !== sourceSnap.vaultId)) {
        throw new Error("该目录已包含其他素材库或损坏的备份，请更换目标目录");
      }
      if (!previous && (existsSync(snapDstPath) || existsSync(join(targetDir, "snap.previous.db")))) {
        throw new Error("目标已有未识别的数据库，请使用新目录");
      }
      await copyFile(snapSrcPath, pendingDb);
      const { sha256: copiedSnapSha } = await sha256File(pendingDb);
      if (copiedSnapSha !== sourceSnap.dbSha256) {
        throw new Error("Copied snapshot DB SHA-256 mismatch on external backup target");
      }

      const catalogPath = join(targetDir, "backup-catalog.db");
      const catalogDb = new Database(catalogPath);
      initBackupCatalogSchema(catalogDb);

      let copiedObjects = 0;
      let reusedObjects = 0;
      let reverifiedObjects = 0;
      let totalBytes = 0;

      try {
        const objects = this.db!
          .prepare("SELECT content_hash, size FROM snapshot_objects WHERE snapshot_id = ?")
          .all(sourceSnap.id) as Array<{ content_hash: string; size: number }>;

        const getCatalog = catalogDb.prepare(
          "SELECT size, file_stat_sig, verified_at FROM verified_objects WHERE content_hash = ?",
        );
        const upsertCatalog = catalogDb.prepare(
          "INSERT OR REPLACE INTO verified_objects (content_hash, size, file_stat_sig, verified_at) VALUES (?, ?, ?, ?)",
        );

        const now = Date.now();
        let lastHeartbeatAt = now;
        const pending: [string, number, string, number][] = [];
        const flush = catalogDb.transaction(() => {
          for (const row of pending) upsertCatalog.run(...row);
          pending.length = 0;
        });
        const record = (hash: string, size: number, sig: string) => {
          pending.push([hash, size, sig, now]);
          if (pending.length === 200) flush();
        };
        const refreshHeartbeat = async (): Promise<void> => {
          const ts = Date.now();
          if (ts - lastHeartbeatAt < 25_000) return;
          lastHeartbeatAt = ts;
          if (this.db) {
            this.db.prepare("UPDATE active_external_backups SET heartbeat_at = ? WHERE id = ?").run(ts, backupId);
          }
          const updatedMarker = signEnvelope<ExternalBackupMarkerEnvelope>({
            schemaVersion: 1,
            backupId,
            vaultId: sourceSnap.vaultId,
            incarnationId: sourceSnap.incarnationId,
            sourceSnapshotId: sourceSnap.id,
            mountSessionId: this.mountSessionId,
            ownerPid: process.pid,
            targetIdentity: targetDir,
            createdAt: now,
            heartbeatAt: ts,
          });
          await durableWriteFile(markerPath, canonicalJsonStringify(updatedMarker));
        };

        const copyObject = async (obj: typeof objects[number]) => {
          await refreshHeartbeat();
          totalBytes += obj.size;
          const b1 = obj.content_hash.slice(0, 2);
          const b2 = obj.content_hash.slice(2, 3);
          const dstObjDir = join(targetDir, "objects", b1, b2);
          const dstObjPath = join(dstObjDir, obj.content_hash);

          let validOnTarget = false;
          if (existsSync(dstObjPath)) {
            const dstSig = await computeFileStatSig(dstObjPath);
            const catRow = getCatalog.get(obj.content_hash) as
              | { size: number; file_stat_sig: string; verified_at: number }
              | undefined;
            const sigMatches =
              Boolean(catRow) &&
              catRow!.size === obj.size &&
              catRow!.file_stat_sig === dstSig &&
              now - catRow!.verified_at <= verifyTtlMs;

            if (!opts?.deepVerify && sigMatches) {
              validOnTarget = true;
              reusedObjects += 1;
            } else {
              const check = await sha256File(dstObjPath);
              reverifiedObjects += 1;
              if (check.sha256 === obj.content_hash && check.size === obj.size) {
                record(obj.content_hash, obj.size, dstSig);
                validOnTarget = true;
                reusedObjects += 1;
              }
            }
          }

          if (!validOnTarget) {
            const readLease = await this.leases.acquireRead(`${opId}:${obj.content_hash}`, obj.content_hash);
            try {
              const srcObjPath = objectAbsolutePath(this.canonicalVaultRoot, obj.content_hash);
              await mkdir(dstObjDir, { recursive: true });
              const tmpDst = `${dstObjPath}.${randomUUID()}.tmp`;
              const hash = createHash("sha256");
              let size = 0;
              try {
                await pipeline(createReadStream(srcObjPath, { highWaterMark: 256 * 1024 }),
                  async function* (source) {
                    for await (const chunk of source) {
                      hash.update(chunk);
                      size += chunk.length;
                      yield chunk;
                    }
                  }, createWriteStream(tmpDst, { flags: "wx", flush: true }));
                if (hash.digest("hex") !== obj.content_hash || size !== obj.size || (await stat(tmpDst)).size !== size) {
                  throw new Error(`External backup object verification failed for ${obj.content_hash}`);
                }
                await durableRename(tmpDst, dstObjPath);
              } catch (error) {
                await durableUnlink(tmpDst, { ignoreMissing: true }).catch(() => {});
                throw error;
              }
              const dstSig = await computeFileStatSig(dstObjPath);
              record(obj.content_hash, obj.size, dstSig);
              copiedObjects += 1;
            } finally {
              readLease.release();
            }
          }
        };
        let next = 0;
        let stopped = false;
        const worker = async () => {
          try {
            while (!stopped && next < objects.length) await copyObject(objects[next++]);
          } catch (error) {
            stopped = true;
            throw error;
          }
        };
        // Join all active streams and release their read leases before closing either database.
        const workers = await Promise.allSettled(Array.from({ length: 4 }, worker));
        const failed = workers.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
        if (pending.length) flush();
      } finally {
        catalogDb.close();
      }

      // Phase 3: Write frozen backup-manifest.json -> commit history + delete active -> unlink marker
      const manifest = signEnvelope<ExternalBackupManifestEnvelope>({
        schemaVersion: 1,
        formatVersion: 1,
        vaultId: sourceSnap.vaultId,
        incarnationId: sourceSnap.incarnationId,
        vaultEpoch: sourceSnap.vaultEpoch,
        schemaVersionDb: sourceSnap.schemaVersion,
        hashAlgorithm: "sha256",
        objectLayout: "4096-ab-c",
        snapshotId: sourceSnap.id,
        dbSha256: sourceSnap.dbSha256,
        objectCount: sourceSnap.objectCount,
        totalBytes,
        createdAt: Date.now(),
      });
      // Retain the database matching the published manifest across a power loss between renames.
      await fsyncFile(pendingDb);
      if (verifyEnvelopeSha256(previous) && existsSync(snapDstPath)) {
        if ((await sha256File(snapDstPath)).sha256 === previous.dbSha256) {
          await durableRename(snapDstPath, join(targetDir, "snap.previous.db"));
        }
      }
      await durableRename(pendingDb, snapDstPath);
      await durableWriteFile(manifestPath, canonicalJsonStringify(manifest));
      await durableUnlink(join(targetDir, "snap.previous.db"), { ignoreMissing: true }).catch(() => {});

      await this.writeMutex.runExclusive(async () => {
        if (!this.db) return;
        const tx = this.db.transaction(() => {
          this.db!.prepare(
            `INSERT OR REPLACE INTO backup_history (id, source_snapshot_id, target_identity, outcome, finished_at, last_error)
             VALUES (?, ?, ?, 'COMPLETED', ?, NULL)`,
          ).run(backupId, sourceSnap.id, targetDir, Date.now());
          this.db!.prepare("DELETE FROM active_external_backups WHERE id = ?").run(backupId);
        });
        tx();
        activeInserted = false;
      });
      await durableUnlink(markerPath, { ignoreMissing: true });
      markerWritten = false;

      return {
        backupId,
        sourceSnapshotId: sourceSnap.id,
        copiedObjects,
        reusedObjects,
        reverifiedObjects,
        totalBytes,
        manifestPath,
      };
    } catch (error) {
      if (activeInserted && this.db) {
        await this.writeMutex.runExclusive(async () => {
          if (!this.db) return;
          const tx = this.db.transaction(() => {
            this.db!.prepare(
              `INSERT OR REPLACE INTO backup_history (id, source_snapshot_id, target_identity, outcome, finished_at, last_error)
               VALUES (?, ?, ?, 'FAILED', ?, ?)`,
            ).run(
              backupId,
              sourceSnap?.id ?? "unknown",
              targetDir,
              Date.now(),
              error instanceof Error ? error.message : String(error),
            );
            this.db!.prepare("DELETE FROM active_external_backups WHERE id = ?").run(backupId);
          });
          tx();
        });
      }
      if (markerWritten) {
        await durableUnlink(markerPath, { ignoreMissing: true }).catch(() => {});
      }
      throw error;
    } finally {
      opHandle.end();
      await durableUnlink(pendingDb, { ignoreMissing: true }).catch(() => {});
    }
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
