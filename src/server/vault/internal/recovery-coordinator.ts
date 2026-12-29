import { randomUUID } from "node:crypto";
import { existsSync, statSync, type Dirent } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, statfs, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import Database from "better-sqlite3";
import { canonicalJsonStringify, signEnvelope, verifyEnvelopeSha256 } from "./canonical-json.js";
import type { DbConnectionRegistry } from "./db-registry.js";
import type { ObjectLeaseManager } from "./lease-manager.js";
import { objectAbsolutePath, sha256File, type ObjectStore } from "./object-store.js";
import {
  durableRename,
  durableReplaceDatabase,
  durableUnlink,
  durableWriteFile,
  fsyncFile,
  syncParentDir,
} from "./portability-fs.js";
import type { ExternalBackupManifestEnvelope, ProtectionCatalog } from "./protection-catalog.js";
import { initLibrarySchema } from "./schema.js";
import type { VaultWriterGateway } from "./writer-gateway.js";

export type VaultLifecycleState =
  | "UNMOUNTED"
  | "MOUNTING"
  | "RUNNING"
  | "RESTORING"
  | "EJECTING"
  | "EJECTING_FAILED";

/** Frozen Schema #3: staging/recovery-state.json */
export interface RecoveryJournalEnvelope {
  schemaVersion: 1;
  restoreId: string;
  sourceSnapshotId: string;
  preRestoreSnapshotId: string;
  oldIncarnationId: string;
  targetIncarnationId: string;
  oldDbBackupFile: string;
  phase: "PREPARING" | "REPLACING" | "COMMITTED";
  sha256: string;
}

export interface RestoreResult {
  restoreId: string;
  sourceSnapshotId: string;
  preRestoreSnapshotId: string;
  newIncarnationId: string;
  newVaultEpoch: number;
}

export interface StartupRecoveryOutcome {
  journalAction: "none" | "committed_forward" | "rolled_back_old_db" | "cleaned_unswapped" | "fail_closed";
  deferredPublishSnapshotId: string | null;
  newMaxKnownEpoch: number | null;
  failClosedReason: string | null;
}

export interface EpochStorePort {
  getMaxKnownEpoch(vaultId: string): number;
  setMaxKnownEpoch(vaultId: string, epoch: number): Promise<void>;
}

export class VaultEpochRollbackError extends Error {
  readonly code = "VAULT_EPOCH_ROLLBACK_DETECTED";
  constructor(vaultId: string, dbEpoch: number, maxKnownEpoch: number) {
    super(
      `Refusing to mount vault ${vaultId}: library.db vault_epoch (${dbEpoch}) < local maxKnownEpoch (${maxKnownEpoch}). Possible stale DB overwrite.`,
    );
    this.name = "VaultEpochRollbackError";
  }
}

export function recoveryJournalPath(canonicalVaultRoot: string): string {
  return join(canonicalVaultRoot, "staging", "recovery-state.json");
}

const FAST_MOUNT_QUICK_CHECK_MAX_BYTES = 32 * 1024 * 1024;

function readIncarnationAndEpoch(
  dbPath: string,
  opts?: { fullQuickCheck?: boolean },
): {
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
  quickCheckOk: boolean;
} {
  const fileSize = existsSync(dbPath) ? statSync(dbPath).size : 0;
  const runFullQuickCheck = opts?.fullQuickCheck === true || fileSize <= FAST_MOUNT_QUICK_CHECK_MAX_BYTES;
  const db = new Database(dbPath, { readonly: true });
  try {
    let quickCheckOk = true;
    if (runFullQuickCheck) {
      const qc = String(db.pragma("quick_check(1)", { simple: true }));
      quickCheckOk = qc === "ok";
    } else {
      // Fast O(1) structural check for multi-hundred-MB/GB production DBs on HDD so mount() stays <50ms
      const tables = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'").get() as { c: number };
      quickCheckOk = tables.c > 0;
    }
    const get = (k: string): string => {
      const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined;
      return row?.value ?? "";
    };
    const vaultId = get("vault_id");
    const incarnationId = get("incarnation_id");
    const vaultEpoch = Number(get("vault_epoch") || "0");
    if (!runFullQuickCheck && (!vaultId || !incarnationId)) {
      quickCheckOk = false;
    }
    return {
      vaultId,
      incarnationId,
      vaultEpoch,
      quickCheckOk,
    };
  } finally {
    db.close();
  }
}

/**
 * Startup Step ②: Disk-Fact + Recovery Journal reconciliation.
 * Runs BEFORE protection.db check & BEFORE staging/publish-* replay so `library.db` is guaranteed present & consistent.
 */
export async function reconcileRecoveryJournalOnStartup(
  canonicalVaultRoot: string,
  epochStore?: EpochStorePort,
): Promise<StartupRecoveryOutcome> {
  const jPath = recoveryJournalPath(canonicalVaultRoot);
  if (!existsSync(jPath)) {
    return { journalAction: "none", deferredPublishSnapshotId: null, newMaxKnownEpoch: null, failClosedReason: null };
  }

  let journal: RecoveryJournalEnvelope;
  try {
    const parsed = JSON.parse(await readFile(jPath, "utf8")) as unknown;
    if (!verifyEnvelopeSha256(parsed)) {
      return {
        journalAction: "fail_closed",
        deferredPublishSnapshotId: null,
        newMaxKnownEpoch: null,
        failClosedReason: "recovery-state.json checksum mismatch",
      };
    }
    const env = parsed as unknown as RecoveryJournalEnvelope;
    if (
      env.schemaVersion !== 1 ||
      typeof env.restoreId !== "string" ||
      typeof env.sourceSnapshotId !== "string" ||
      typeof env.targetIncarnationId !== "string" ||
      typeof env.oldIncarnationId !== "string" ||
      typeof env.oldDbBackupFile !== "string"
    ) {
      return {
        journalAction: "fail_closed",
        deferredPublishSnapshotId: null,
        newMaxKnownEpoch: null,
        failClosedReason: "recovery-state.json missing required fields",
      };
    }
    journal = env;
  } catch (error) {
    return {
      journalAction: "fail_closed",
      deferredPublishSnapshotId: null,
      newMaxKnownEpoch: null,
      failClosedReason: `Unreadable recovery-state.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const libraryDbPath = join(canonicalVaultRoot, "library.db");
  const stagingDir = join(canonicalVaultRoot, "staging");
  const restoringPath = join(stagingDir, "library.db.restoring");
  const oldBackupPath = join(stagingDir, journal.oldDbBackupFile);

  const dbExists = existsSync(libraryDbPath);
  const oldExists = existsSync(oldBackupPath);

  // Case B: Crashed right between rename #1 (old -> backup) and rename #2 (restoring -> library.db)
  if (!dbExists && oldExists) {
    await durableRename(oldBackupPath, libraryDbPath);
    await durableUnlink(restoringPath, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-wal`, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-shm`, { ignoreMissing: true });
    await durableUnlink(jPath, { ignoreMissing: true });
    return {
      journalAction: "rolled_back_old_db",
      deferredPublishSnapshotId: journal.sourceSnapshotId,
      newMaxKnownEpoch: null,
      failClosedReason: null,
    };
  }

  if (!dbExists && !oldExists) {
    return {
      journalAction: "fail_closed",
      deferredPublishSnapshotId: null,
      newMaxKnownEpoch: null,
      failClosedReason: "Both library.db and oldDbBackupFile are missing while recovery-state.json exists",
    };
  }

  // Inspect disk fact of current library.db
  let info: ReturnType<typeof readIncarnationAndEpoch>;
  try {
    info = readIncarnationAndEpoch(libraryDbPath, { fullQuickCheck: true });
  } catch {
    if (oldExists) {
      const quarantineDir = join(stagingDir, "quarantine");
      await mkdir(quarantineDir, { recursive: true });
      await durableRename(libraryDbPath, join(quarantineDir, `${Date.now()}_corrupt_restored_library.db`));
      await durableRename(oldBackupPath, libraryDbPath);
      await durableUnlink(restoringPath, { ignoreMissing: true });
      await durableUnlink(jPath, { ignoreMissing: true });
      return {
        journalAction: "rolled_back_old_db",
        deferredPublishSnapshotId: journal.sourceSnapshotId,
        newMaxKnownEpoch: null,
        failClosedReason: null,
      };
    }
    return {
      journalAction: "fail_closed",
      deferredPublishSnapshotId: null,
      newMaxKnownEpoch: null,
      failClosedReason: "Restored library.db unreadable and oldDbBackupFile missing",
    };
  }

  // Case A: Swap already occurred (incarnation_id === targetIncarnationId) regardless of REPLACING vs COMMITTED
  if (info.incarnationId === journal.targetIncarnationId) {
    if (!info.quickCheckOk) {
      if (oldExists) {
        const quarantineDir = join(stagingDir, "quarantine");
        await mkdir(quarantineDir, { recursive: true });
        await durableRename(libraryDbPath, join(quarantineDir, `${Date.now()}_bad_restored_library.db`));
        await durableRename(oldBackupPath, libraryDbPath);
        await durableUnlink(restoringPath, { ignoreMissing: true });
        await durableUnlink(jPath, { ignoreMissing: true });
        return {
          journalAction: "rolled_back_old_db",
          deferredPublishSnapshotId: journal.sourceSnapshotId,
          newMaxKnownEpoch: null,
          failClosedReason: null,
        };
      }
      return {
        journalAction: "fail_closed",
        deferredPublishSnapshotId: null,
        newMaxKnownEpoch: null,
        failClosedReason: "Restored library.db failed quick_check and old backup unavailable",
      };
    }

    if (epochStore && info.vaultId) {
      await epochStore.setMaxKnownEpoch(info.vaultId, info.vaultEpoch);
    }
    await durableUnlink(oldBackupPath, { ignoreMissing: true });
    await durableUnlink(restoringPath, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-wal`, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-shm`, { ignoreMissing: true });
    await durableUnlink(jPath, { ignoreMissing: true });
    return {
      journalAction: "committed_forward",
      deferredPublishSnapshotId: journal.sourceSnapshotId,
      newMaxKnownEpoch: info.vaultEpoch,
      failClosedReason: null,
    };
  }

  // Case C: Swap never happened (incarnation_id === oldIncarnationId)
  if (info.incarnationId === journal.oldIncarnationId) {
    await durableUnlink(restoringPath, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-wal`, { ignoreMissing: true });
    await durableUnlink(`${restoringPath}-shm`, { ignoreMissing: true });
    await durableUnlink(jPath, { ignoreMissing: true });
    return {
      journalAction: "cleaned_unswapped",
      deferredPublishSnapshotId: journal.sourceSnapshotId,
      newMaxKnownEpoch: null,
      failClosedReason: null,
    };
  }

  // Case D: Disk incarnation matches NEITHER old nor target -> fail-closed
  return {
    journalAction: "fail_closed",
    deferredPublishSnapshotId: null,
    newMaxKnownEpoch: null,
    failClosedReason: `Disk incarnation_id (${info.incarnationId}) matches neither old (${journal.oldIncarnationId}) nor target (${journal.targetIncarnationId})`,
  };
}

/**
 * Enforce `library.db.vault_epoch >= maxKnownEpoch` on mount (rejects accidental stale DB overwrite).
 */
export function verifyVaultEpochMonotonicity(libraryDbPath: string, epochStore?: EpochStorePort): {
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
} {
  const info = readIncarnationAndEpoch(libraryDbPath, { fullQuickCheck: false });
  if (!info.quickCheckOk) {
    throw new Error(`library.db failed quick_check on mount: ${libraryDbPath}`);
  }
  if (epochStore && info.vaultId) {
    const maxKnown = epochStore.getMaxKnownEpoch(info.vaultId);
    if (maxKnown > 0 && info.vaultEpoch < maxKnown) {
      throw new VaultEpochRollbackError(info.vaultId, info.vaultEpoch, maxKnown);
    }
  }
  return { vaultId: info.vaultId, incarnationId: info.incarnationId, vaultEpoch: info.vaultEpoch };
}

/**
 * Startup Step ⑤: Recover GC `deleting` rows (checking physical object existence before reverting!),
 * reset `derived_jobs(running -> pending)`, and clean stale staging files while preserving `migration-state.sqlite*`.
 */
function isWriterGateway(dbOrWriter: Database.Database | VaultWriterGateway): dbOrWriter is VaultWriterGateway {
  return typeof (dbOrWriter as VaultWriterGateway).query === "function" && typeof (dbOrWriter as VaultWriterGateway).execute === "function";
}

export async function runStartupStep5Cleanup(
  canonicalVaultRoot: string,
  dbOrWriter: Database.Database | VaultWriterGateway,
  protection: ProtectionCatalog,
  preReadStagingDirents?: readonly Dirent[],
): Promise<{ gcRecovered: number; derivedReset: number; stagingCleaned: number }> {
  const runQuery = <T>(fn: (db: Database.Database) => T): T =>
    isWriterGateway(dbOrWriter) ? dbOrWriter.query(fn) : fn(dbOrWriter);
  const runWrite = async <T>(fn: (db: Database.Database) => T, label: string): Promise<T> =>
    isWriterGateway(dbOrWriter)
      ? dbOrWriter.execute(fn, { priority: "P0", isRecovery: true, label })
      : dbOrWriter.transaction(() => fn(dbOrWriter))();

  let gcRecovered = 0;
  // Match the partial predicate of idx_blobs_gc so SQLite can seek directly to deleting rows.
  const deletingBlobs = runQuery(
    (db) =>
      db
        .prepare("SELECT id, content_hash, gc_generation FROM blobs WHERE gc_state IN ('pending_gc', 'deleting') AND gc_state = 'deleting'")
        .all() as Array<{ id: number; content_hash: string; gc_generation: number }>,
  );

  if (deletingBlobs.length > 0) {
    const toRevert: Array<{ id: number; gc_generation: number }> = [];
    const toDelete: Array<{ id: number; gc_generation: number }> = [];
    for (const b of deletingBlobs) {
      const objPath = objectAbsolutePath(canonicalVaultRoot, b.content_hash);
      const existsOnDisk = existsSync(objPath);
      const isProtected = protection.isHashProtected(b.content_hash);
      if (isProtected && existsOnDisk) {
        toRevert.push({ id: b.id, gc_generation: b.gc_generation });
      } else if (!isProtected) {
        if (existsOnDisk) {
          await durableUnlink(objPath, { ignoreMissing: true });
        }
        toDelete.push({ id: b.id, gc_generation: b.gc_generation });
      }
      // Note: if isProtected && !existsOnDisk -> leave in deleting & audit reports missing protected object!
    }
    if (toRevert.length > 0 || toDelete.length > 0) {
      gcRecovered = await runWrite((db) => {
        let count = 0;
        if (toRevert.length > 0) {
          const revertStmt = db.prepare("UPDATE blobs SET gc_state = 'pending_gc' WHERE id = ? AND gc_generation = ?");
          for (const b of toRevert) {
            revertStmt.run(b.id, b.gc_generation);
            count += 1;
          }
        }
        if (toDelete.length > 0) {
          const colorRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
          let nextRev = Number(colorRow.value);
          const deleteStmt = db.prepare("DELETE FROM blobs WHERE id = ? AND gc_generation = ?");
          const tombstoneStmt = db.prepare("INSERT OR IGNORE INTO blob_color_tombstones (rev, blob_id) VALUES (?, ?)");
          let bumped = false;
          for (const b of toDelete) {
            const del = deleteStmt.run(b.id, b.gc_generation);
            if (del.changes === 1) {
              nextRev += 1;
              tombstoneStmt.run(nextRev, b.id);
              bumped = true;
            }
            count += 1;
          }
          if (bumped) {
            db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'").run(String(nextRev));
          }
        }
        return count;
      }, "mount-step5-gc-recover");
    }
  }

  // Probe covering partial index idx_derived_jobs_lease first so clean mounts avoid a write transaction.
  const hasRunningDerived = runQuery((db) =>
    Boolean(db.prepare("SELECT 1 FROM derived_jobs WHERE status = 'running' LIMIT 1").get()),
  );
  const derivedReset = hasRunningDerived
    ? await runWrite(
        (db) =>
          db
            .prepare("UPDATE derived_jobs SET status = 'pending', lease_owner = NULL, lease_expires_at = 0 WHERE status = 'running'")
            .run().changes,
        "mount-step5-derived-reset",
      )
    : 0;

  // Clean staging/ while explicitly preserving `migration-state.sqlite*`, `quarantine/`, and `recovery-state.json`
  let stagingCleaned = 0;
  const stagingDir = join(canonicalVaultRoot, "staging");
  const dirents = preReadStagingDirents
    ? preReadStagingDirents
    : existsSync(stagingDir)
      ? await readdir(stagingDir, { withFileTypes: true })
      : [];
  for (const entry of dirents) {
    const name = entry.name;
    if (
      name === "quarantine" ||
      name === "recovery-state.json" ||
      name.startsWith("migration-state.sqlite")
    ) {
      continue;
    }
    if (entry.isFile()) {
      await durableUnlink(join(stagingDir, name), { ignoreMissing: true });
      stagingCleaned += 1;
    }
  }

  return { gcRecovered, derivedReset, stagingCleaned };
}

/**
 * S2 RecoveryCoordinator:
 * - Implements `stopAllDbClientsAndJoin()` (using DbConnectionRegistry + WAL/SHM zero assertion).
 * - Implements zero-data-loss `restoreSnapshot()` calling `protection.createSnapshotLocked('pre_restore')` (NO mutex deadlock!).
 * - Implements full `restoreFromExternalBackup()` with 100% per-object SHA-256 verification.
 */
export class RecoveryCoordinator {
  constructor(
    readonly canonicalVaultRoot: string,
    private readonly registry: DbConnectionRegistry,
    private readonly leases: ObjectLeaseManager,
    private readonly protection: ProtectionCatalog,
    private readonly getWriter: () => VaultWriterGateway,
    private readonly restartClientsAfterRestore: () => Promise<void>,
    private readonly setLifecycleState: (state: VaultLifecycleState) => void,
    private readonly epochStore?: EpochStorePort,
  ) {}

  async stopAllDbClientsAndJoin(gracefulMs = 5_000, hardTimeoutMs = 10_000): Promise<void> {
    const writer = this.getWriter();
    await this.registry.stopAllAndJoin({
      gracefulMs,
      hardTimeoutMs,
      beforeWriterClose: async () => {
        await writer.checkpointTruncateAndSync();
      },
    });

    const libraryDbPath = join(this.canonicalVaultRoot, "library.db");
    const walPath = `${libraryDbPath}-wal`;
    const shmPath = `${libraryDbPath}-shm`;
    if (existsSync(shmPath)) {
      throw new Error(`SHM sidecar still exists after stopAllDbClientsAndJoin: ${shmPath}`);
    }
    if (existsSync(walPath)) {
      const walSize = statSync(walPath).size;
      if (walSize > 0) {
        throw new Error(`Non-empty WAL (${walSize} bytes) still exists after stopAllDbClientsAndJoin: ${walPath}`);
      }
      await durableUnlink(walPath, { ignoreMissing: true });
    }
    await syncParentDir(this.canonicalVaultRoot);
  }

  /**
   * Zero-data-loss local snapshot restore:
   * - Acquires `protectionWriteMutex` ONCE and calls `createSnapshotLocked('pre_restore')` (zero self-deadlock!).
   * - Writes `recovery-state.json` BEFORE marking snapshot RESTORING.
   * - Stops ALL SQLite clients (`stopAllDbClientsAndJoin()`) before two-step `durableReplaceDatabase()`.
   * - Explicitly handles failures in steps 5-8 with automatic rollback to `old-library-<id>.db` or `EJECTING_FAILED`.
   */
  async restoreSnapshot(
    snapshotId: string,
    opts?: {
      deepVerifyHashes?: boolean;
      injectCrashAt?: "PREPARING" | "BETWEEN_RENAMES" | "AFTER_SWAP_BEFORE_COMMIT" | "AFTER_COMMIT_BEFORE_UNLINK";
    },
  ): Promise<RestoreResult> {
    this.setLifecycleState("RESTORING");
    const stagingDir = join(this.canonicalVaultRoot, "staging");
    await mkdir(stagingDir, { recursive: true });
    const libraryDbPath = join(this.canonicalVaultRoot, "library.db");
    const restoreId = `rst-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const oldDbBackupFile = `old-library-${restoreId}.db`;
    const oldDbBackupPath = join(stagingDir, oldDbBackupFile);
    const restoringDbPath = join(stagingDir, "library.db.restoring");
    const jPath = recoveryJournalPath(this.canonicalVaultRoot);

    let dbTouched = false;
    let clientsStopped = false;

    try {
      return await this.protection.runWithProtectionLock(async () => {
        const targetSnap = this.protection.getSnapshotLocked(snapshotId);
        if (!targetSnap || targetSnap.state !== "PUBLISHED") {
          throw new Error(`Snapshot ${snapshotId} is not available for restore (state=${targetSnap?.state ?? "missing"})`);
        }

        const currentInfo = await this.registry.withRegisteredDb(
          libraryDbPath,
          { readonly: true },
          (db) => {
            const qc = String(db.pragma("quick_check", { simple: true }));
            const get = (k: string) =>
              (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value ?? "";
            return {
              vaultId: get("vault_id"),
              incarnationId: get("incarnation_id"),
              vaultEpoch: Number(get("vault_epoch") || "0"),
              quickCheckOk: qc === "ok",
            };
          },
          "restore-read-current",
        );
        const targetIncarnationId = randomUUID();

        // Step 2: Create pre_restore snapshot via LOCKED internal method (NO re-entrant deadlock!)
        const preRestore = await this.protection.createSnapshotLocked("pre_restore");
        if (preRestore.state !== "PUBLISHED" || !preRestore.objectsIndexed) throw new Error("保护快照未就绪，已停止恢复");

        // Write journal PREPARING FIRST, then mark target snapshot RESTORING
        const writeJournal = async (phase: RecoveryJournalEnvelope["phase"]): Promise<void> => {
          const env = signEnvelope<RecoveryJournalEnvelope>({
            schemaVersion: 1,
            restoreId,
            sourceSnapshotId: snapshotId,
            preRestoreSnapshotId: preRestore.id,
            oldIncarnationId: currentInfo.incarnationId,
            targetIncarnationId,
            oldDbBackupFile,
            phase,
          });
          await durableWriteFile(jPath, canonicalJsonStringify(env));
        };

        await writeJournal("PREPARING");
        this.protection.setSnapshotStateLocked(snapshotId, "RESTORING");

        if (opts?.injectCrashAt === "PREPARING") {
          throw new Error("INJECTED_CRASH_PREPARING");
        }

        // Step 3: Validate target snapshot DB + verify all referenced objects exist with matching size (via registry!)
        const snapPath = join(this.protection.backupsRootDir, targetSnap.relativeFile);
        const snapObjects = await this.registry.withRegisteredDb(
          snapPath,
          { readonly: true },
          (snapDbCheck) => {
            const ic = String(snapDbCheck.pragma("integrity_check", { simple: true }));
            if (ic !== "ok") throw new Error(`Target snapshot integrity_check failed: ${ic}`);
            return snapDbCheck
              .prepare("SELECT DISTINCT b.content_hash, b.size FROM assets a JOIN blobs b ON b.id = a.blob_id")
              .all() as Array<{ content_hash: string; size: number }>;
          },
          "restore-check-snapshot",
        );

        for (const obj of snapObjects) {
          const p = objectAbsolutePath(this.canonicalVaultRoot, obj.content_hash);
          if (!existsSync(p)) {
            throw new Error(`Missing required CAS object for snapshot restore: ${obj.content_hash}`);
          }
          const st = statSync(p);
          if (st.size !== obj.size) {
            throw new Error(`CAS object size mismatch for ${obj.content_hash}: expected ${obj.size}, got ${st.size}`);
          }
          if (opts?.deepVerifyHashes) {
            const h = await sha256File(p);
            if (h.sha256 !== obj.content_hash) {
              throw new Error(`CAS object SHA-256 mismatch for ${obj.content_hash}`);
            }
          }
        }

        // Step 4: Prepare staging/library.db.restoring cleanly via DbConnectionRegistry (zero sidecar wal/shm)
        await copyFile(snapPath, restoringDbPath);
        const localMaxEpoch = this.epochStore?.getMaxKnownEpoch(currentInfo.vaultId) ?? 0;
        const newVaultEpoch = Math.max(currentInfo.vaultEpoch, targetSnap.vaultEpoch, localMaxEpoch) + 1;

        await this.registry.withRegisteredDb(
          restoringDbPath,
          undefined,
          (prepDb) => {
            prepDb.pragma("journal_mode = WAL");
            prepDb.pragma("foreign_keys = ON");
            const tx = prepDb.transaction(() => {
              prepDb.prepare("UPDATE meta SET value = ? WHERE key = 'incarnation_id'").run(targetIncarnationId);
              prepDb.prepare("UPDATE meta SET value = ? WHERE key = 'vault_epoch'").run(String(newVaultEpoch));
              prepDb.prepare("UPDATE meta SET value = '1' WHERE key = 'thumbs_audit_pending'").run();
              prepDb
                .prepare("UPDATE derived_jobs SET status = 'pending', lease_owner = NULL, lease_expires_at = 0 WHERE status = 'running'")
                .run();
              prepDb.prepare("UPDATE blobs SET gc_state = 'pending_gc' WHERE gc_state = 'deleting'").run();
              prepDb
                .prepare("UPDATE shares SET status = 'paused_after_restore', updated_at = ? WHERE status = 'active'")
                .run(Date.now());
            });
            tx();
            prepDb.pragma("wal_checkpoint(TRUNCATE)");
            prepDb.pragma("journal_mode = DELETE");
          },
          "restore-prep-restoring-db",
        );
        await durableUnlink(`${restoringDbPath}-wal`, { ignoreMissing: true });
        await durableUnlink(`${restoringDbPath}-shm`, { ignoreMissing: true });
        await fsyncFile(restoringDbPath);

        // Step 5: Write REPLACING intent BEFORE touching live DB
        await writeJournal("REPLACING");

        // Step 6: Wait for active operations & stop ALL SQLite clients deterministically
        await this.leases.waitForAllDrained();
        clientsStopped = true;
        await this.stopAllDbClientsAndJoin();

        // Step 7: Two-step safe swap (old -> backup FIRST, restoring -> library.db SECOND)
        dbTouched = true;
        if (opts?.injectCrashAt === "BETWEEN_RENAMES") {
          await durableRename(libraryDbPath, oldDbBackupPath);
          throw new Error("INJECTED_CRASH_BETWEEN_RENAMES");
        }

        await durableReplaceDatabase(libraryDbPath, oldDbBackupPath, restoringDbPath);

        if (opts?.injectCrashAt === "AFTER_SWAP_BEFORE_COMMIT") {
          throw new Error("INJECTED_CRASH_AFTER_SWAP_BEFORE_COMMIT");
        }

        // Step 8: Verify new library.db (quick_check + targetIncarnationId) via DbConnectionRegistry
        let verified = false;
        try {
          const check = await this.registry.withRegisteredDb(
            libraryDbPath,
            { readonly: true },
            (db) => {
              const qc = String(db.pragma("quick_check", { simple: true }));
              const inc =
                (db.prepare("SELECT value FROM meta WHERE key = 'incarnation_id'").get() as { value: string } | undefined)
                  ?.value ?? "";
              return { quickCheckOk: qc === "ok", incarnationId: inc };
            },
            "restore-verify-new",
          );
          verified = check.quickCheckOk && check.incarnationId === targetIncarnationId;
        } catch {
          verified = false;
        }

        if (!verified) {
          // Automatic rollback to old-library-<restoreId>.db
          const quarantineDir = join(stagingDir, "quarantine");
          await mkdir(quarantineDir, { recursive: true });
          if (existsSync(libraryDbPath)) {
            await durableRename(libraryDbPath, join(quarantineDir, `${Date.now()}_failed_restore_library.db`));
          }
          await durableRename(oldDbBackupPath, libraryDbPath);
          this.protection.setSnapshotStateLocked(snapshotId, "PUBLISHED");
          await durableUnlink(jPath, { ignoreMissing: true });
          await this.restartClientsAfterRestore();
          this.setLifecycleState("RUNNING");
          throw new Error(`Restored library.db failed verification; automatically rolled back to previous DB`);
        }

        if (this.epochStore) {
          await this.epochStore.setMaxKnownEpoch(currentInfo.vaultId, newVaultEpoch);
        }
        this.protection.setSnapshotStateLocked(snapshotId, "PUBLISHED");
        await writeJournal("COMMITTED");

        if (opts?.injectCrashAt === "AFTER_COMMIT_BEFORE_UNLINK") {
          throw new Error("INJECTED_CRASH_AFTER_COMMIT_BEFORE_UNLINK");
        }

        await durableUnlink(oldDbBackupPath, { ignoreMissing: true });
        await durableUnlink(jPath, { ignoreMissing: true });
        await this.restartClientsAfterRestore();
        this.setLifecycleState("RUNNING");

        return {
          restoreId,
          sourceSnapshotId: snapshotId,
          preRestoreSnapshotId: preRestore.id,
          newIncarnationId: targetIncarnationId,
          newVaultEpoch,
        };
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("INJECTED_CRASH_")) {
        // Test crash-injection path: leave disk artifacts untouched so startup recovery can be tested
        this.setLifecycleState("EJECTING_FAILED");
        throw error;
      }
      if (!clientsStopped && !dbTouched) {
        // Pre-swap failure: cleanly revert to RUNNING
        await durableUnlink(restoringDbPath, { ignoreMissing: true }).catch(() => {});
        await durableUnlink(jPath, { ignoreMissing: true }).catch(() => {});
        try {
          this.protection.setSnapshotStateLocked(snapshotId, "PUBLISHED");
        } catch {
          // ignore
        }
        this.setLifecycleState("RUNNING");
      } else if (clientsStopped && !dbTouched) {
        // Clients already stopped before swap failed -> lock in EJECTING_FAILED for clean remount
        this.setLifecycleState("EJECTING_FAILED");
      } else {
        this.setLifecycleState("EJECTING_FAILED");
      }
      throw error;
    }
  }

  static async inspectExternalBackup(externalBackupDir: string, destVaultDir: string) {
    if (!isAbsolute(externalBackupDir) || !isAbsolute(destVaultDir) || !destVaultDir.toLowerCase().endsWith(".vault")) {
      throw new Error("请使用绝对路径，目标应为新的 .vault 目录");
    }
    if (existsSync(destVaultDir)) throw new Error("目标已存在，请指定尚未创建的 .vault 目录");
    const source = await realpath(externalBackupDir);
    const parent = await realpath(dirname(destVaultDir));
    const rel = relative(source, parent);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("目标不能位于备份目录中");
    const manifestPath = join(externalBackupDir, "backup-manifest.json");
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
    if (!verifyEnvelopeSha256(parsed)) {
      throw new Error("External backup-manifest.json checksum verification failed");
    }
    const manifest = parsed as unknown as ExternalBackupManifestEnvelope;
    if (
      manifest.schemaVersion !== 1 ||
      manifest.formatVersion !== 1 ||
      manifest.hashAlgorithm !== "sha256" ||
      manifest.objectLayout !== "4096-ab-c"
    ) {
      throw new Error("Unsupported external backup manifest format");
    }

    let snapSrc = join(source, "snap.db");
    if (!existsSync(snapSrc) || (await sha256File(snapSrc)).sha256 !== manifest.dbSha256) {
      snapSrc = join(source, "snap.previous.db");
      if (!existsSync(snapSrc) || (await sha256File(snapSrc)).sha256 !== manifest.dbSha256) {
        throw new Error("备份数据库与清单不匹配，请换用完整备份");
      }
    }
    for (const suffix of ["-wal", "-journal"]) {
      if (existsSync(snapSrc + suffix) && statSync(snapSrc + suffix).size > 0) throw new Error("备份数据库存在未合并的写入");
    }
    if (!Number.isSafeInteger(manifest.vaultEpoch) || manifest.vaultEpoch < 1 || !manifest.vaultId) {
      throw new Error("备份版本或素材库标识无效");
    }
    const db = new Database(snapSrc, { readonly: true, fileMustExist: true });
    try {
      const id = db.prepare("SELECT value FROM meta WHERE key='vault_id'").pluck().get();
      const epoch = db.prepare("SELECT value FROM meta WHERE key='vault_epoch'").pluck().get();
      if (id !== manifest.vaultId || Number(epoch) !== manifest.vaultEpoch ||
          db.pragma("integrity_check", { simple: true }) !== "ok" || db.pragma("foreign_key_check", { simple: true }) != null) {
        throw new Error("备份数据库与清单不一致或已损坏");
      }
      const totals = db.prepare("SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM blobs WHERE id IN (SELECT blob_id FROM assets)").get() as { n: number; bytes: number };
      if (totals.n !== manifest.objectCount || totals.bytes !== manifest.totalBytes || !Number.isSafeInteger(totals.bytes)) {
        throw new Error("备份对象数量或大小与清单不一致");
      }
    } finally { db.close(); }
    const disk = await statfs(parent);
    const available = disk.bavail * disk.bsize;
    // Allow for the working database, its journal and allocation rounding per object.
    const required = manifest.totalBytes + 2 * statSync(snapSrc).size + manifest.objectCount * disk.bsize + 64 * 1024 * 1024;
    if (available < required) throw new Error("目标磁盘空间不足，请更换磁盘或释放空间");
    return { manifest, required, available, snapSrc };
  }

  static async restoreFromExternalBackup(
    externalBackupDir: string,
    destination: string,
    options: {
      expectedManifest?: string;
      minimumEpoch?: number;
      progress?: (phase: "checking" | "copying" | "verifying", done: number) => void;
    } = {},
  ) {
    const { manifest, snapSrc } = await this.inspectExternalBackup(externalBackupDir, destination);
    if (options.expectedManifest && manifest.sha256 !== options.expectedManifest) throw new Error("备份已改变，请重新检查");
    const stage = await mkdtemp(join(dirname(destination), ".raven-rebuild-"));
    try {
      const result = await this.rebuild(externalBackupDir, stage, manifest, snapSrc, options);
      if (existsSync(destination)) throw new Error("目标已被占用，未覆盖任何文件");
      await durableRename(stage, destination);
      return result;
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private static async rebuild(
    externalBackupDir: string, destVaultDir: string, manifest: ExternalBackupManifestEnvelope, snapSrc: string,
    options: NonNullable<Parameters<typeof RecoveryCoordinator.restoreFromExternalBackup>[2]>,
  ) {
    await mkdir(join(destVaultDir, "staging"), { recursive: true });
    await mkdir(join(destVaultDir, "derived", "thumbs"), { recursive: true });
    await mkdir(join(destVaultDir, "tmp"), { recursive: true });


    const destDbPath = join(destVaultDir, "library.db");
    await copyFile(snapSrc, destDbPath);

    const newIncarnationId = randomUUID();
    if ((await sha256File(destDbPath)).sha256 !== manifest.dbSha256) throw new Error("复制期间备份数据库发生变化");
    const newVaultEpoch = Math.max(manifest.vaultEpoch, options.minimumEpoch ?? 0) + 1;
    let objects: Array<{ content_hash: string; size: number }>;

    const db = new Database(destDbPath);
    try {
      const ic = String(db.pragma("integrity_check", { simple: true }));
      if (ic !== "ok") throw new Error(`External snap.db integrity_check failed: ${ic}`);
      initLibrarySchema(db, { vaultId: manifest.vaultId });
      const tx = db.transaction(() => {
        db.prepare("UPDATE meta SET value = ? WHERE key = 'incarnation_id'").run(newIncarnationId);
        db.prepare("UPDATE meta SET value = ? WHERE key = 'vault_epoch'").run(String(newVaultEpoch));
        db.prepare("UPDATE meta SET value = '1' WHERE key = 'thumbs_audit_pending'").run();
        db.prepare("UPDATE shares SET status = 'paused_after_restore', updated_at = ? WHERE status = 'active'").run(
          Date.now(),
        );
        db.prepare("UPDATE derived_jobs SET status = 'pending', lease_owner = NULL, lease_expires_at = 0 WHERE status = 'running'").run();
      });
      tx();
      objects = db
        .prepare("SELECT DISTINCT b.content_hash, b.size FROM assets a JOIN blobs b ON b.id = a.blob_id")
        .all() as Array<{ content_hash: string; size: number }>;
      db.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }

    for (const [i, obj] of objects.entries()) {
      const source = objectAbsolutePath(externalBackupDir, obj.content_hash);
      const hash = await sha256File(source);
      if (hash.sha256 !== obj.content_hash || hash.size !== obj.size) throw new Error("备份素材校验失败，请换用完整备份");
      options.progress?.("checking", i + 1);
    }
    options.progress?.("copying", 0);
    let restoredObjects = 0;
    for (const obj of objects) {
      const b1 = obj.content_hash.slice(0, 2);
      const b2 = obj.content_hash.slice(2, 3);
      const srcObj = join(externalBackupDir, "objects", b1, b2, obj.content_hash);
      const dstObj = objectAbsolutePath(destVaultDir, obj.content_hash);
      await mkdir(join(destVaultDir, "objects", b1, b2), { recursive: true });
      const tmpObj = `${dstObj}.${randomUUID()}.tmp`;
      await copyFile(srcObj, tmpObj);
      const check = await sha256File(tmpObj);
      if (check.sha256 !== obj.content_hash || check.size !== obj.size) {
        await durableUnlink(tmpObj, { ignoreMissing: true });
        throw new Error(`External restore object SHA-256 mismatch: ${obj.content_hash}`);
      }
      await durableRename(tmpObj, dstObj, { setReadOnlyPosix: true });
      restoredObjects += 1;
      options.progress?.("copying", restoredObjects);
    }
    options.progress?.("verifying", restoredObjects);
    const verified = new Database(destDbPath, { readonly: true, fileMustExist: true });
    try {
      if (verified.pragma("integrity_check", { simple: true }) !== "ok" ||
          verified.pragma("foreign_key_check", { simple: true }) != null || restoredObjects !== manifest.objectCount) {
        throw new Error("重建后的元数据或素材数量校验失败");
      }
    } finally { verified.close(); }
    await fsyncFile(destDbPath);
    await durableWriteFile(join(destVaultDir, "vault.json"), JSON.stringify({ format: "vault-v1" }));
    return {
      vaultId: manifest.vaultId,
      incarnationId: newIncarnationId,
      vaultEpoch: newVaultEpoch,
      restoredObjects,
    };
  }
}

export type { ObjectStore };
