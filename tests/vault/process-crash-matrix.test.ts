import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { createVaultDirectory, VaultApplicationService } from "../../src/server/vault/index.js";
import { objectAbsolutePath } from "../../src/server/vault/internal/object-store.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Real OS Process SIGKILL Crash Matrix, Restore-Mid-Rename Crash, Concurrent Atomic FTS & Recovery", () => {
  it("recovers 100% of committed WAL transactions after a real OS child-process SIGKILL (no graceful close!)", async () => {
    const root = makeTempDir("vault-os-sigkill-");
    const vaultDir = join(root, "wal-crash.vault");
    const backupsDir = join(root, "backups");
    await createVaultDirectory(vaultDir);

    const crashScript = `
      const Database = require('better-sqlite3');
      const db = new Database(${JSON.stringify(join(vaultDir, "library.db"))});
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
      db.pragma('wal_autocheckpoint = 0');
      db.prepare("INSERT INTO folders (uid, name, parent_id, depth, order_index, full_path, direct_count, updated_at) VALUES ('sigkill-folder', 'SurvivedSigkill', NULL, 0, 0, 'SurvivedSigkill', 0, ?)").run(Date.now());
      process.stdout.write('COMMITTED_IN_WAL\\n');
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ["-e", crashScript], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("COMMITTED_IN_WAL")) resolve();
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!buf.includes("COMMITTED_IN_WAL")) reject(new Error(`Child exited early: ${code}`));
      });
    });

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);
    const tree = await svc.getFolderTree();
    expect(tree.some((f) => f.uid === "sigkill-folder" && f.name === "SurvivedSigkill")).toBe(true);
    await svc.safeEject();
  });

  it("recovers deterministically after a real OS SIGKILL mid-restore BETWEEN the two database renames (missing library.db!)", async () => {
    const root = makeTempDir("vault-mid-restore-sigkill-");
    const vaultDir = join(root, "restore-crash.vault");
    const backupsDir = join(root, "backups");

    // 1. Mount Vault, create baseline folder, create a verified snapshot, then safeEject
    const svc1 = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    const mountInfo = await svc1.mount(vaultDir);
    await svc1.mutateFolders({ op: "create", name: "PreCrashFolder", uid: "pre-crash-folder" });
    const snap = await svc1.createSnapshot("manual");
    await svc1.mutateFolders({ op: "create", name: "AfterSnapFolder", uid: "after-snap-folder" });
    await svc1.safeEject();

    // 2. Spawn a real OS child process that simulates Step 5 of restore:
    //    writes Frozen Schema #3 staging/recovery-state.json in phase="REPLACING",
    //    renames library.db -> staging/library.db.old.<ts> (leaving library.db MISSING on disk),
    //    then gets SIGKILL'd BEFORE Step 6 rename of target DB into place!
    const oldDbBackupFile = "library.db.old.9999999999";
    const oldDbPath = join(vaultDir, "staging", oldDbBackupFile);
    const journalPath = join(vaultDir, "staging", "recovery-state.json");
    const crashMidRestoreScript = `
      const fs = require('node:fs');
      const path = require('node:path');
      const crypto = require('node:crypto');
      const vaultDir = ${JSON.stringify(vaultDir)};
      const oldDbPath = ${JSON.stringify(oldDbPath)};
      const journalPath = ${JSON.stringify(journalPath)};
      const dbPath = path.join(vaultDir, 'library.db');
      fs.mkdirSync(path.dirname(journalPath), { recursive: true });
      const body = {
        schemaVersion: 1,
        restoreId: 'sigkill-mid-restore-tx',
        sourceSnapshotId: ${JSON.stringify(snap.id)},
        preRestoreSnapshotId: 'pre-snap-placeholder',
        oldIncarnationId: ${JSON.stringify(mountInfo.incarnationId)},
        targetIncarnationId: 'target-inc-never-swapped',
        oldDbBackupFile: ${JSON.stringify(oldDbBackupFile)},
        phase: 'REPLACING',
      };
      const canonical = JSON.stringify(body, Object.keys(body).sort());
      const sha256 = crypto.createHash('sha256').update(canonical).digest('hex');
      fs.writeFileSync(journalPath, JSON.stringify({ ...body, sha256 }, null, 2));
      fs.renameSync(dbPath, oldDbPath);
      process.stdout.write('MID_RENAME_READY\\n');
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ["-e", crashMidRestoreScript], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("MID_RENAME_READY")) resolve();
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!buf.includes("MID_RENAME_READY")) reject(new Error(`Child exited early: ${code}`));
      });
    });

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    // Confirm library.db is genuinely MISSING on disk right now!
    expect(existsSync(join(vaultDir, "library.db"))).toBe(false);
    expect(existsSync(oldDbPath)).toBe(true);

    // 3. Next mount() MUST execute Stage ② journal reconciliation -> rollback staging/oldDbBackupFile -> library.db cleanly!
    const svc2 = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    try {
      await svc2.mount(vaultDir);
      expect(existsSync(join(vaultDir, "library.db"))).toBe(true);
      const folders = await svc2.getFolderTree();
      expect(folders.some((f) => f.uid === "pre-crash-folder")).toBe(true);
      expect(folders.some((f) => f.uid === "after-snap-folder")).toBe(true);
    } finally {
      await svc2.safeEject().catch(() => {});
    }
  }, 20_000);

  it("detects and cleans an orphan CAS object left behind when an OS process dies after objects/ publish before DB commit", async () => {
    const root = makeTempDir("vault-orphan-");
    const vaultDir = join(root, "orphan.vault");
    const backupsDir = join(root, "backups");
    await createVaultDirectory(vaultDir);

    const payload = Buffer.from("orphan-payload-published-before-crash");
    const hash = createHash("sha256").update(payload).digest("hex");
    const objPath = objectAbsolutePath(vaultDir, hash);
    mkdirSync(join(vaultDir, "objects", hash.slice(0, 2), hash.slice(2, 3)), { recursive: true });
    writeFileSync(objPath, payload);
    expect(existsSync(objPath)).toBe(true);

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    const audit = await svc.runAudit({ cleanOrphans: true });
    expect(audit.orphanObjects).toEqual([hash]);
    expect(audit.cleanedOrphans).toBe(1);
    expect(existsSync(objPath)).toBe(false);
    await svc.safeEject();
  });

  it("captures concurrent live mutations + new inserts during rebuildFtsIndexAtomically AND rejects overlapping rebuilds via mutex", async () => {
    const root = makeTempDir("vault-fts-conc-");
    const vaultDir = join(root, "fts.vault");
    const backupsDir = join(root, "backups");
    const f1 = join(root, "a.bin");
    const f2 = join(root, "b.bin");
    const f3 = join(root, "c.bin");
    writeFileSync(f1, Buffer.from("fts-1"));
    writeFileSync(f2, Buffer.from("fts-2"));
    writeFileSync(f3, Buffer.from("fts-3"));

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    const a1 = await svc.importFile({ sourcePath: f1, name: "OriginalAlpha", ext: "png" });
    await svc.importFile({ sourcePath: f2, name: "OriginalBeta", ext: "png" });

    let injectedConcurrentWrite = false;
    let overlapRejected = false;
    let a3Uid = "";
    await svc.rebuildFtsIndexAtomically(2, 1, async (cursor) => {
      if (!injectedConcurrentWrite && cursor >= 1) {
        injectedConcurrentWrite = true;
        // Concurrent second rebuild MUST be rejected immediately by ftsRebuildInProgress mutex!
        try {
          await svc.rebuildFtsIndexAtomically(2, 1);
        } catch (err) {
          overlapRejected = /already in progress/i.test(String(err));
        }
        await svc.mutateAssets({ op: "update", assetUid: a1.assetUid, name: "RenamedDuringRebuild" });
        const a3 = await svc.importFile({ sourcePath: f3, name: "InsertedDuringRebuild", ext: "png" });
        a3Uid = a3.assetUid;
      }
    });

    expect(injectedConcurrentWrite).toBe(true);
    expect(overlapRejected).toBe(true);

    const resRenamed = await svc.searchAssets({ terms: ["RenamedDuringRebuild"] });
    expect(resRenamed.items.map((i) => i.uid)).toEqual([a1.assetUid]);

    const resInserted = await svc.searchAssets({ terms: ["InsertedDuringRebuild"] });
    expect(resInserted.items.map((i) => i.uid)).toEqual([a3Uid]);

    await svc.safeEject();
  });

  it("enforces OwnerLock FIRST in createVaultDirectory, rejects already-initialized Vaults, and recovers cleanly via forceCloseAndRemount", async () => {
    const root = makeTempDir("vault-create-guard-");
    const dataDir = join(root, "appdata");
    const vaultDir = join(root, "existing.vault");
    const backupsDir = join(root, "backups");

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    const mountInfo = await svc.mount(vaultDir);
    try {
      // While actively mounted, createVaultDirectory acquires VaultOwnerLock FIRST and rejects with lock-busy!
      await expect(createVaultDirectory(vaultDir)).rejects.toThrow(/already mounted in this process|already owned|locked/i);

      // Registering existing Vault via LibraryProfileStore.create() populates vaultId & maxKnownEpoch immediately!
      const profiles = new LibraryProfileStore(dataDir, null);
      const registered = await profiles.create(vaultDir, "Existing Vault");
      expect(registered.engine).toBe("vault-v1");
      expect(registered.vaultId).toBe(mountInfo.vaultId);
      expect(profiles.getMaxKnownEpoch(mountInfo.vaultId)).toBeGreaterThanOrEqual(1);

      // Verify forceCloseAndRemount() (the EJECTING_FAILED recovery exit) cleanly recovers back to RUNNING!
      await svc.forceCloseAndRemount(vaultDir);
      expect(svc.getHealth().lifecycleState).toBe("RUNNING");
      await svc.safeEject();

      // Once unmounted, createVaultDirectory acquires lock, sees vault.json/library.db, and rejects cleanly!
      await expect(createVaultDirectory(vaultDir)).rejects.toThrow(/already contains an existing Vault/i);

      // Also verify LibraryEngineManager.remountActiveVault() mounts and brings Vault to RUNNING
      await profiles.activate(registered.id);
      const engineManager = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
      try {
        await engineManager.remountActiveVault();
        expect(engineManager.getVaultHealth()?.lifecycleState).toBe("RUNNING");
      } finally {
        await engineManager.safeEjectIfVault().catch(() => {});
      }
    } finally {
      await svc.safeEject().catch(() => {});
    }
  }, 20_000);
});
