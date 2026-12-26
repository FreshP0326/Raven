import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { migrateEagleToVault, VaultApplicationService } from "../../src/server/vault/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function createMockEagleLibrary(dir: string): void {
  mkdirSync(join(dir, "images", "ITEM001.info"), { recursive: true });
  mkdirSync(join(dir, "images", "ITEM002.info"), { recursive: true });
  writeFileSync(
    join(dir, "metadata.json"),
    JSON.stringify({
      folders: [{ id: "FOLD01", name: "Illustrations", children: [{ id: "FOLD02", name: "Characters", children: [] }] }],
    }),
  );
  writeFileSync(join(dir, "mtime.json"), JSON.stringify({ all: 2 }));
  writeFileSync(
    join(dir, "images", "ITEM001.info", "metadata.json"),
    JSON.stringify({
      id: "ITEM001",
      name: "Hero Concept",
      ext: "png",
      width: 1920,
      height: 1080,
      star: 5,
      tags: ["concept", "hero"],
      folders: ["FOLD02"],
      annotation: "Lighting study",
      palettes: [{ color: [200, 60, 40], ratio: 65 }],
    }),
  );
  writeFileSync(join(dir, "images", "ITEM001.info", "Hero Concept.png"), Buffer.from("fake-png-bytes-1"));

  writeFileSync(
    join(dir, "images", "ITEM002.info", "metadata.json"),
    JSON.stringify({
      id: "ITEM002",
      name: "Deleted Sketch",
      ext: "jpg",
      isDeleted: true,
      folders: ["FOLD01"],
    }),
  );
  writeFileSync(join(dir, "images", "ITEM002.info", "Deleted Sketch.jpg"), Buffer.from("fake-jpg-bytes-2"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Eagle <-> Vault-V1 Dual-Engine Switcher & Lossless Migration CLI", () => {
  it("supports registering, validating, creating, and switching cleanly between Eagle and Vault-V1 libraries (with Safe Eject)", async () => {
    const root = makeTempDir("vault-switch-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "Old.library");
    const vaultDir = join(root, "Native.vault");
    const mixedDir = join(root, "Mixed.vault");

    createMockEagleLibrary(eagleDir);
    const profiles = new LibraryProfileStore(dataDir, eagleDir);
    expect(profiles.getActive().engine).toBe("eagle");

    // Reject directory containing BOTH vault.json and metadata.json
    mkdirSync(mixedDir, { recursive: true });
    writeFileSync(join(mixedDir, "vault.json"), JSON.stringify({ format: "vault-v1" }));
    writeFileSync(join(mixedDir, "metadata.json"), JSON.stringify({ folders: [] }));
    const mixedVal = await profiles.validatePath(mixedDir);
    expect(mixedVal.valid).toBe(false);
    expect(mixedVal.error).toContain("禁止混用");

    // Create a brand-new Vault-V1 library and register it
    const vaultProfile = await profiles.createVault(vaultDir, "Native Vault");
    expect(vaultProfile.engine).toBe("vault-v1");
    expect(vaultProfile.vaultId).toBeTruthy();

    const manager = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
    expect(manager.getActiveEngine()).toBe("eagle");

    // Switch Eagle -> Vault-V1 via canonical prepareSwitchForRestart + mount
    await manager.prepareSwitchForRestart(vaultProfile.id);
    await manager.mountActiveIfVault();
    expect(manager.getActiveEngine()).toBe("vault-v1");
    expect(manager.getVaultHealth()?.lifecycleState).toBe("RUNNING");

    // Switch Vault-V1 -> Eagle: MUST safely eject Vault FIRST before updating libraries.json!
    const eagleProfile = profiles.list().find((p) => p.engine === "eagle")!;
    await manager.prepareSwitchForRestart(eagleProfile.id);
    expect(manager.getActiveEngine()).toBe("eagle");
    expect(manager.getVaultService()).toBeNull();
    expect(existsSync(join(vaultDir, "library.db-shm"))).toBe(false);
  });

  it("migrates an Eagle .library losslessly into a Vault-V1 with dry-run, resumable idempotency & 100% SHA-256 audit", async () => {
    const root = makeTempDir("vault-migrate-");
    const eagleDir = join(root, "Source.library");
    const destVault = join(root, "Dest.vault");
    const backupsDir = join(root, "backups");
    createMockEagleLibrary(eagleDir);

    // Dry-run touches nothing
    const dry = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: destVault,
      backupsParentDir: backupsDir,
      dryRun: true,
    });
    expect(dry.discoveredFolders).toBe(2);
    expect(dry.discoveredItems).toBe(2);
    expect(existsSync(destVault)).toBe(false);

    // Full lossless migration
    const run1 = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: destVault,
      backupsParentDir: backupsDir,
      bypassFreeSpaceCheck: true,
    });
    expect(run1.importedItems).toBe(2);
    expect(run1.failedItems).toEqual([]);
    expect(run1.auditOk).toBe(true);
    expect(existsSync(join(destVault, "staging", "migration-state.sqlite"))).toBe(false);

    // Re-running migration is 100% idempotent against target library.db authoritative keys
    const run2 = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: destVault,
      backupsParentDir: backupsDir,
      bypassFreeSpaceCheck: true,
    });
    expect(run2.importedItems).toBe(0);
    expect(run2.skippedAlreadyMigrated).toBe(2);
    expect(run2.auditOk).toBe(true);

    // Mount migrated Vault and verify folders, tags, annotation, soft-delete & audit
    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(destVault);
    const stats = await svc.countStats();
    expect(stats.total).toBe(1);
    expect(stats.trash).toBe(1);
    const search = await svc.searchAssets({ terms: ["Lighting"] });
    expect(search.items.map((i) => i.uid)).toEqual(["ITEM001"]);
    await svc.safeEject();
  });
});
