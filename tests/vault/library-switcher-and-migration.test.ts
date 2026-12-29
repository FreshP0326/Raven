import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";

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

describe("Eagle <-> Vault-V1 Dual-Engine Switcher & Lossless Migration CLI", () => {
  it("supports registering, validating, creating, and switching cleanly between Eagle and Vault-V1 libraries (with Safe Eject)", async () => {
    const root = makeTempDir("vault-switch-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "Old.library");
    const vaultDir = join(root, "Native.vault");
    const mixedDir = join(root, "Mixed.vault");

    mkdirSync(join(eagleDir, "images"), { recursive: true });
    writeFileSync(join(eagleDir, "metadata.json"), JSON.stringify({ folders: [] }));
    writeFileSync(join(eagleDir, "mtime.json"), JSON.stringify({ all: 0 }));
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
});
