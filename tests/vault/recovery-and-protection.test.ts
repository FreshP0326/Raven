import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  RecoveryCoordinator,
  VaultApplicationService,
  VaultEpochRollbackError,
  type EpochStorePort,
} from "../../src/server/vault/index.js";
import { canonicalJsonStringify, signEnvelope } from "../../src/server/vault/internal/canonical-json.js";
import { objectAbsolutePath } from "../../src/server/vault/internal/object-store.js";
import type { ExternalBackupMarkerEnvelope } from "../../src/server/vault/internal/protection-catalog.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeMemoryEpochStore(): EpochStorePort & { map: Map<string, number> } {
  const map = new Map<string, number>();
  return {
    map,
    getMaxKnownEpoch: (vaultId) => map.get(vaultId) ?? 0,
    setMaxKnownEpoch: async (vaultId, epoch) => {
      map.set(vaultId, Math.max(map.get(vaultId) ?? 0, epoch));
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("S2 Recovery, ProtectionCatalog Self-Heal, Crash Matrix & External Backup", () => {
  it("runs restoreSnapshot + pre_restore with ZERO protectionWriteMutex deadlock and enforces maxKnownEpoch rollback gate", async () => {
    const root = makeTempDir("vault-restore-");
    const vaultDir = join(root, "my.vault");
    const backupsDir = join(root, "backups");
    const epochStore = makeMemoryEpochStore();

    const sample1 = join(root, "img1.bin");
    const sample2 = join(root, "img2.bin");
    writeFileSync(sample1, Buffer.from("image-payload-one-123456"));
    writeFileSync(sample2, Buffer.from("image-payload-two-abcdef"));

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      epochStore,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    const mount1 = await svc.mount(vaultDir);
    expect(mount1.vaultEpoch).toBe(1);

    const a1 = await svc.importFile({ sourcePath: sample1, name: "First Image", ext: "png" });
    const snap1 = await svc.createSnapshot("manual");
    expect(snap1.state).toBe("PUBLISHED");
    expect(snap1.objectCount).toBe(1);

    const a2 = await svc.importFile({ sourcePath: sample2, name: "Second Image", ext: "png" });
    expect((await svc.countStats()).total).toBe(2);

    // Restore snap1 -> calls createSnapshotLocked('pre_restore') inside protectionWriteMutex (NO deadlock!)
    const restored = await svc.restoreSnapshot(snap1.id, { deepVerifyHashes: true });
    expect(restored.newVaultEpoch).toBe(2);
    expect(epochStore.getMaxKnownEpoch(mount1.vaultId)).toBe(2);
    expect((await svc.countStats()).total).toBe(1);
    expect(await svc.getAssetDetail(a1.assetUid)).not.toBeNull();
    expect(await svc.getAssetDetail(a2.assetUid)).toBeNull();

    // Verify pre_restore snapshot protects a2's CAS object from GC!
    const preRestoreSnap = svc.listSnapshots().find((s) => s.kind === "pre_restore");
    expect(preRestoreSnap?.state).toBe("PUBLISHED");
    expect(existsSync(objectAbsolutePath(mount1.canonicalVaultRoot, a2.contentHash))).toBe(true);

    await svc.safeEject();

    // Simulate accidental rollback: overwrite library.db epoch back to 1 (< maxKnownEpoch=2) -> MUST reject mount!
    const db = new Database(join(vaultDir, "library.db"));
    db.prepare("UPDATE meta SET value = '1' WHERE key = 'vault_epoch'").run();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();

    const svc2 = new VaultApplicationService({
      backupsParentDir: backupsDir,
      epochStore,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await expect(svc2.mount(vaultDir)).rejects.toBeInstanceOf(VaultEpochRollbackError);
  }, 20_000);

  it("deterministically recovers from injected crashes BETWEEN_RENAMES and AFTER_SWAP_BEFORE_COMMIT", async () => {
    const root = makeTempDir("vault-crash-");
    const vaultDir = join(root, "crash.vault");
    const backupsDir = join(root, "backups");
    const epochStore = makeMemoryEpochStore();
    const f1 = join(root, "a.bin");
    const f2 = join(root, "b.bin");
    writeFileSync(f1, Buffer.from("payload-A"));
    writeFileSync(f2, Buffer.from("payload-B"));

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      epochStore,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);
    await svc.importFile({ sourcePath: f1, name: "Alpha", ext: "png" });
    const snap = await svc.createSnapshot("manual");
    await svc.importFile({ sourcePath: f2, name: "Beta", ext: "png" });

    // Crash right between rename #1 (library.db -> old-library) and rename #2 (restoring -> library.db)
    await expect(svc.restoreSnapshot(snap.id, { injectCrashAt: "BETWEEN_RENAMES" })).rejects.toThrow(
      "INJECTED_CRASH_BETWEEN_RENAMES",
    );
    expect(svc.getHealth().lifecycleState).toBe("EJECTING_FAILED");
    expect(existsSync(join(vaultDir, "library.db"))).toBe(false);

    // forceCloseAndRemount runs startup Step ② disk-fact recovery -> rolls back old-library seamlessly (2 items intact!)
    await svc.forceCloseAndRemount(vaultDir);
    expect(svc.getHealth().lifecycleState).toBe("RUNNING");
    expect((await svc.countStats()).total).toBe(2);

    // Crash AFTER_SWAP_BEFORE_COMMIT -> startup Step ② detects targetIncarnationId on disk -> commits forward cleanly (1 item)!
    await expect(svc.restoreSnapshot(snap.id, { injectCrashAt: "AFTER_SWAP_BEFORE_COMMIT" })).rejects.toThrow(
      "INJECTED_CRASH_AFTER_SWAP_BEFORE_COMMIT",
    );
    await svc.forceCloseAndRemount(vaultDir);
    expect(svc.getHealth().lifecycleState).toBe("RUNNING");
    expect((await svc.countStats()).total).toBe(1);
    expect(existsSync(join(vaultDir, "staging", "recovery-state.json"))).toBe(false);

    await svc.safeEject();
  }, 20_000);

  it("enforces CREATING objects_indexed=0 GC fail-closed, rebuildProtectionDb() FK-safe self-heal, marker reconcile & staging replay", async () => {
    const root = makeTempDir("vault-prot-");
    const vaultDir = join(root, "prot.vault");
    const backupsDir = join(root, "backups");
    const f1 = join(root, "file1.bin");
    const payload = Buffer.from("protected-object-data-xyz");
    writeFileSync(f1, payload);

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    const info = await svc.mount(vaultDir);
    const imp = await svc.importFile({ sourcePath: f1, name: "KeepMe", ext: "jpg" });
    const snap = await svc.createSnapshot("manual");

    // Delete asset so blob becomes pending_gc
    await svc.mutateAssets({ op: "hardDelete", assetUids: [imp.assetUid] });

    // GC must skip protected blob while snapshot exists!
    const gc1 = await svc.runGcCycle();
    expect(gc1.deleted).toBe(0);
    expect(gc1.skippedProtected).toBe(1);

    await svc.safeEject();

    // Corrupt protection.db + delete snap .meta.json + inject stale marker from dead mountSessionId
    const vaultBackupDir = join(backupsDir, info.vaultId);
    writeFileSync(join(vaultBackupDir, "protection.db"), "CORRUPTED_PROTECTION_DB");
    rmSync(join(vaultBackupDir, `snap-${snap.id}.meta.json`), { force: true });
    const staleMarker = signEnvelope<ExternalBackupMarkerEnvelope>({
      schemaVersion: 1,
      backupId: "stale-bk-1",
      vaultId: info.vaultId,
      incarnationId: info.incarnationId,
      sourceSnapshotId: snap.id,
      mountSessionId: "dead-session-000",
      ownerPid: 999999,
      targetIdentity: "Z:/offline",
      createdAt: Date.now() - 10_000,
      heartbeatAt: Date.now() - 10_000,
    });
    await mkdir(join(vaultBackupDir, "external-running"), { recursive: true });
    writeFileSync(join(vaultBackupDir, "external-running", "stale-bk-1.json"), canonicalJsonStringify(staleMarker));

    // Also test Step ④ staging/publish-<sha256>-* replay + preserving migration-state.sqlite
    const hash = createHash("sha256").update(payload).digest("hex");
    const objPath = objectAbsolutePath(info.canonicalVaultRoot, hash);
    rmSync(objPath, { force: true });
    writeFileSync(join(vaultDir, "staging", `publish-${hash}-op99.tmp`), payload);
    writeFileSync(join(vaultDir, "staging", "migration-state.sqlite"), "KEEP_CHECKPOINT");

    const svc2 = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await svc2.mount(vaultDir);

    // 1. protection.db rebuilt deterministically; snap with missing .meta recovered as FAILED (still protecting object!)
    expect(svc2.getHealth().protectionState).toBe("HEALTHY");
    const recoveredSnap = svc2.listSnapshots().find((s) => s.id === snap.id);
    expect(recoveredSnap?.state).toBe("FAILED");
    expect(recoveredSnap?.objectsIndexed).toBe(true);
    // 2. Stale marker from dead mountSessionId cleaned up automatically
    expect(existsSync(join(vaultBackupDir, "external-running", "stale-bk-1.json"))).toBe(false);
    // 3. Staging replay restored missing CAS object & migration-state.sqlite was preserved!
    expect(existsSync(objPath)).toBe(true);
    expect(existsSync(join(vaultDir, "staging", "migration-state.sqlite"))).toBe(true);
    // 4. GC still respects FAILED snapshot protection
    const gc2 = await svc2.runGcCycle();
    expect(gc2.deleted).toBe(0);

    await svc2.safeEject();
  }, 20_000);

  it("completes external backup with file_stat_sig verification and full disaster restore to a brand-new vault", async () => {
    const root = makeTempDir("vault-ext-");
    const vaultDir = join(root, "src.vault");
    const backupsDir = join(root, "local-backups");
    const externalDir = join(root, "external-drive");
    const rebuiltVaultDir = join(root, "rebuilt.vault");

    const img = join(root, "art.png");
    writeFileSync(img, Buffer.from("masterpiece-artwork-bytes-99999"));

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);
    const imported = await svc.importFile({ sourcePath: img, name: "Masterpiece", ext: "png" });
    await svc.createSnapshot("manual");

    const bk1 = await svc.runExternalBackup(externalDir);
    expect(bk1.copiedObjects).toBe(1);
    expect(existsSync(bk1.manifestPath)).toBe(true);

    // Second incremental run reuses via file_stat_sig
    const bk2 = await svc.runExternalBackup(externalDir);
    expect(bk2.reusedObjects).toBe(1);
    expect(bk2.copiedObjects).toBe(0);

    await svc.safeEject();

    // Full disaster recovery onto a brand-new vault directory (100% SHA-256 verified)
    rmSync(vaultDir, { recursive: true });
    // Simulate an interruption after replacing the database but before publishing its manifest.
    await rename(join(externalDir, "snap.db"), join(externalDir, "snap.previous.db"));
    writeFileSync(join(externalDir, "snap.db"), "incomplete");
    const preview = await RecoveryCoordinator.inspectExternalBackup(externalDir, rebuiltVaultDir);
    expect(preview.required).toBeLessThanOrEqual(preview.available);
    const phases = new Set<string>();
    const dr = await RecoveryCoordinator.restoreFromExternalBackup(externalDir, rebuiltVaultDir, {
      expectedManifest: preview.manifest.sha256, minimumEpoch: 9, progress: phase => phases.add(phase),
    });
    expect(dr.vaultEpoch).toBe(10);
    expect([...phases]).toEqual(["checking", "copying", "verifying"]);
    await expect(RecoveryCoordinator.restoreFromExternalBackup(externalDir, rebuiltVaultDir)).rejects.toThrow("目标已存在");
    const badTarget = join(root, "bad.vault");
    const hash = createHash("sha256").update("masterpiece-artwork-bytes-99999").digest("hex");
    writeFileSync(objectAbsolutePath(externalDir, hash), "bad");
    await expect(RecoveryCoordinator.restoreFromExternalBackup(externalDir, badTarget)).rejects.toThrow("校验失败");
    expect(existsSync(badTarget)).toBe(false);
    expect(dr.restoredObjects).toBe(1);

    const rebuiltSvc = new VaultApplicationService({
      backupsParentDir: join(root, "new-host-backups"),
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await rebuiltSvc.mount(rebuiltVaultDir);
    const detail = await rebuiltSvc.getAssetDetail(imported.assetUid);
    expect(detail?.name).toBe("Masterpiece");
    const audit = await rebuiltSvc.runAudit({ verifyObjectHashes: true });
    expect(audit.ok).toBe(true);
    await rebuiltSvc.safeEject();
  }, 20_000);
});
