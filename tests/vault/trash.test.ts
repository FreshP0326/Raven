import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { VaultApplicationService } from "../../src/server/vault/index.js";

it("clears every trash slice, preserves restored and live assets, and supports retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "vault-empty-trash-"));
  const vaultDir = join(root, "test.vault");
  const sourcePath = join(root, "sample.bin");
  writeFileSync(sourcePath, "shared test content");
  const service = new VaultApplicationService({
    backupsParentDir: join(root, "backups"),
    readPoolSize: 1,
    bypassFreeSpaceCheck: true,
    allowTestSql: true,
  });
  try {
    await service.mount(vaultDir);
    const live = await service.importFile({ sourcePath, name: "Keep", ext: "bin" });
    await service.safeEject();

    // Seed a realistic large import history without repeated file I/O.
    const db = new Database(join(vaultDir, "library.db"));
    try {
      db.pragma("foreign_keys = ON");
      const columns = (db.prepare("PRAGMA table_info(assets)").all() as Array<{ name: string }>)
        .map((column) => column.name).filter((name) => name !== "rowid_pk");
      const insert = db.prepare(`INSERT INTO assets (${columns.join(", ")}) SELECT ${columns.map((name) => name === "uid" ? "?" : name).join(", ")} FROM assets WHERE uid = ?`);
      const request = db.prepare("INSERT INTO import_requests (request_key, asset_id, asset_uid, created_at) VALUES (?, ?, ?, ?)");
      db.transaction(() => {
        for (let index = 0; index < 521; index++) {
          const uid = `trash-${index}`;
          const row = insert.run(uid, live.assetUid);
          request.run(uid, row.lastInsertRowid, uid, Date.now());
        }
        db.prepare("UPDATE blobs SET ref_count = 522").run();
        db.prepare("UPDATE assets SET is_deleted = 1, deleted_at = ? WHERE uid <> ?").run(Date.now(), live.assetUid);
      })();
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM import_requests WHERE asset_id = ?").all(1);
      expect(JSON.stringify(plan)).toContain("idx_import_req_asset");
      // Simulate opening a library created before these indexes were introduced.
      db.exec("DROP INDEX idx_import_req_asset; DROP INDEX idx_folders_cover_asset");
    } finally {
      db.close();
    }

    await service.mount(vaultDir);
    const importPlan = await service.debugRawReadSql("EXPLAIN QUERY PLAN SELECT * FROM import_requests WHERE asset_id = 1", 5_000);
    expect(JSON.stringify(importPlan)).toContain("idx_import_req_asset");
    const coverPlan = await service.debugRawReadSql("EXPLAIN QUERY PLAN SELECT * FROM folders WHERE cover_asset_uid = 'test'", 5_000);
    expect(JSON.stringify(coverPlan)).toContain("idx_folders_cover_asset");
    const mutate = service.mutateAssets.bind(service);
    const mutation = vi.spyOn(service, "mutateAssets").mockImplementationOnce(async (command) => {
      // Restore after selection but before the hard-delete transaction starts.
      await mutate({ op: "restoreSoftDeleted", assetUids: ["trash-0"] });
      return mutate(command);
    });
    expect(await service.emptyTrash({ candidateUids: ["trash-0", "trash-1", "trash-2", live.assetUid], sliceSize: 1, yieldMs: 0 })).toEqual({ affected: 2 });
    expect(await service.countStats()).toMatchObject({ total: 2, trash: 518 });
    expect(await service.emptyTrash({ yieldMs: 0 })).toEqual({ affected: 518 });
    expect(mutation.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await service.countStats()).toMatchObject({ total: 2, trash: 0, blobs: 1 });
    expect(await service.getAssetDetail(live.assetUid)).not.toBeNull();
    expect(await service.getAssetDetail("trash-0")).not.toBeNull();
    expect(await service.emptyTrash()).toEqual({ affected: 0 });

    // Also exercise the final-reference transition into garbage collection.
    await mutate({ op: "softDelete", assetUids: [live.assetUid, "trash-0"] });
    expect(await service.emptyTrash()).toEqual({ affected: 2 });
    expect(await service.countStats()).toMatchObject({ total: 0, trash: 0 });
  } finally {
    await service.safeEject();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("supports pause/resume/stop in emptyTrash, immediate physical disk reclamation via drainPendingGc, and snapshot-protected blob preservation", async () => {
  const root = mkdtempSync(join(tmpdir(), "vault-trash-gc-"));
  const vaultDir = join(root, "test.vault");
  const blob1Path = join(root, "unprotected.bin");
  const blob1Bytes = Buffer.from("vault-unprotected-blob-payload-1234567890");
  writeFileSync(blob1Path, blob1Bytes);

  const blob2Path = join(root, "protected.bin");
  const blob2Bytes = Buffer.from("vault-snapshot-protected-blob-payload-abcdef");
  writeFileSync(blob2Path, blob2Bytes);

  const casPath = (hash: string) => join(vaultDir, "objects", hash.slice(0, 2), hash.slice(2, 3), hash);

  const service = new VaultApplicationService({
    backupsParentDir: join(root, "backups"),
    readPoolSize: 1,
    bypassFreeSpaceCheck: true,
  });
  try {
    await service.mount(vaultDir);

    // 1. Seed 12 trashed assets sharing blob1 so emptyTrash with sliceSize=3 executes 4 slices.
    const trashedUids: string[] = [];
    let blob1Hash = "";
    let blob1Size = 0;
    for (let i = 0; i < 12; i++) {
      const imported = await service.importFile({
        sourcePath: blob1Path,
        name: `TrashItem-${i}`,
        ext: "bin",
      });
      trashedUids.push(imported.assetUid);
      blob1Hash = imported.contentHash;
      blob1Size = imported.size;
    }
    expect(blob1Size).toBe(blob1Bytes.length);
    await service.mutateAssets({ op: "softDelete", assetUids: trashedUids });
    expect(await service.countStats()).toMatchObject({ total: 0, trash: 12 });

    // Pause after slice 1 (processed === 3), verify progress halts, resume, then stop after slice 2 (processed === 6).
    let paused = false;
    let stopped = false;
    let resumeGate: ((keepGoing: boolean) => void) | null = null;
    let enteredPauseResolve!: () => void;
    const enteredPause = new Promise<void>((resolve) => {
      enteredPauseResolve = resolve;
    });
    const progressLog: Array<{ processed: number; total: number; affected: number }> = [];

    const partialRunPromise = service.emptyTrash({
      sliceSize: 3,
      yieldMs: 0,
      onProgress: (p) => {
        progressLog.push({ processed: p.processed, total: p.total, affected: p.affected });
        if (p.processed === 3 && !paused && !stopped) {
          paused = true;
        } else if (p.processed === 6 && !stopped) {
          stopped = true;
        }
      },
      waitIfPaused: async () => {
        if (stopped) return false;
        if (!paused) return true;
        enteredPauseResolve();
        return new Promise<boolean>((resolve) => {
          resumeGate = resolve;
        });
      },
      isStopped: () => stopped,
    });

    await enteredPause;
    // Wait briefly while paused and verify progress stays frozen at 3/12 and 9 trashed rows remain.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(progressLog[progressLog.length - 1]).toEqual({ processed: 3, total: 12, affected: 3 });
    expect(await service.countStats()).toMatchObject({ total: 0, trash: 9 });

    // Resume so slice 2 runs and then stops at processed === 6.
    paused = false;
    resumeGate?.(true);
    const partialRes = await partialRunPromise;
    expect(partialRes).toEqual({ affected: 6 });
    expect(await service.countStats()).toMatchObject({ total: 0, trash: 6 });

    // Follow-up emptyTrash clears all remaining 6 rows.
    const followUpRes = await service.emptyTrash({ sliceSize: 3, yieldMs: 0 });
    expect(followUpRes).toEqual({ affected: 6 });
    expect(await service.countStats()).toMatchObject({ total: 0, trash: 0 });

    // 2. Immediate disk reclamation via drainPendingGc.
    const blob1ObjectPath = casPath(blob1Hash);
    expect(existsSync(blob1ObjectPath)).toBe(true);

    const gcProgressEvents: Array<{ gcTotal: number; gcProcessed: number; reclaimedBlobs: number; reclaimedBytes: number }> = [];
    const gcReport = await service.drainPendingGc({
      yieldMs: 0,
      onProgress: (p) => {
        gcProgressEvents.push({
          gcTotal: p.gcTotal,
          gcProcessed: p.gcProcessed,
          reclaimedBlobs: p.reclaimedBlobs,
          reclaimedBytes: p.reclaimedBytes,
        });
      },
    });
    expect(gcReport.abortedFailClosed).toBe(false);
    expect(gcReport.stopped).toBe(false);
    expect(gcReport.reclaimedBlobs).toBeGreaterThanOrEqual(1);
    expect(gcReport.reclaimedBytes).toBe(blob1Size);
    expect(gcReport.gcSkippedProtected).toBe(0);
    expect(existsSync(blob1ObjectPath)).toBe(false);
    expect(gcProgressEvents.length).toBeGreaterThanOrEqual(2);
    expect(gcProgressEvents[gcProgressEvents.length - 1]?.reclaimedBytes).toBe(blob1Size);

    // 3. Snapshot-protected blob guard: create a snapshot referencing blob2, delete + empty trash, run drainPendingGc.
    const protectedImport = await service.importFile({
      sourcePath: blob2Path,
      name: "ProtectedAsset",
      ext: "bin",
    });
    const blob2ObjectPath = casPath(protectedImport.contentHash);
    expect(existsSync(blob2ObjectPath)).toBe(true);

    const snapshot = await service.createSnapshot("manual");
    expect(snapshot.objectsIndexed).toBe(true);

    await service.mutateAssets({ op: "softDelete", assetUids: [protectedImport.assetUid] });
    expect(await service.emptyTrash({ yieldMs: 0 })).toEqual({ affected: 1 });
    expect(existsSync(blob2ObjectPath)).toBe(true);

    const protectedGcReport = await service.drainPendingGc({ yieldMs: 0 });
    expect(protectedGcReport.abortedFailClosed).toBe(false);
    expect(protectedGcReport.stopped).toBe(false);
    expect(protectedGcReport.reclaimedBlobs).toBe(0);
    expect(protectedGcReport.reclaimedBytes).toBe(0);
    expect(protectedGcReport.gcSkippedProtected).toBeGreaterThanOrEqual(1);
    // Physical object file on disk MUST remain preserved because it is referenced by the snapshot.
    expect(existsSync(blob2ObjectPath)).toBe(true);
  } finally {
    await service.safeEject();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
