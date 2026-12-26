import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { applyPendingRestore, IndexBackupService } from "../src/server/maintenance.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(): Promise<{ root: string; dataDir: string; backupDir: string; databasePath: string }> {
  const root = join(tmpdir(), `raven-maintenance-${Date.now()}-${Math.random()}`);
  const dataDir = join(root, "data");
  const backupDir = join(dataDir, "backups");
  const databasePath = join(dataDir, "viewer.sqlite");
  await mkdir(backupDir, { recursive: true });
  roots.push(root);
  return { root, dataDir, backupDir, databasePath };
}

describe("IndexBackupService", () => {
  it("creates, validates and restores a consistent SQLite backup", async () => {
    const paths = await fixture();
    let db = new ViewerDatabase(paths.databasePath);
    db.upsertItems([{ id: "BACKUP1", name: "备份前", ext: "jpg" }]);
    const service = new IndexBackupService(db, paths.databasePath, paths.backupDir, paths.dataDir);
    const backup = await service.create("manual");
    expect(backup.fileName).toMatch(/-manual\.sqlite$/);
    expect((await service.list()).map((entry) => entry.fileName)).toContain(backup.fileName);

    db.upsertItems([{ id: "LATER01", name: "备份后", ext: "png" }]);
    const staged = await service.stageRestore(backup.fileName);
    expect(staged.safetyBackup.kind).toBe("safety");
    db.close();

    expect(await applyPendingRestore(paths.databasePath, paths.backupDir, paths.dataDir)).toBe("restored");
    db = new ViewerDatabase(paths.databasePath);
    expect(db.getItem("BACKUP1")?.name).toBe("备份前");
    expect(db.getItem("LATER01")).toBeNull();
    db.close();
  });

  it("rejects backup path traversal", async () => {
    const paths = await fixture();
    const db = new ViewerDatabase(paths.databasePath);
    const service = new IndexBackupService(db, paths.databasePath, paths.backupDir, paths.dataDir);
    await expect(service.stageRestore("../viewer.sqlite")).rejects.toThrow("非法备份文件名");
    db.close();
  });
});
