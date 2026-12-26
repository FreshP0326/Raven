import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { VaultApplicationService } from "../../src/server/vault/index.js";

it("backfills an existing Vault once and maintains live counts through edits, trash, merge and remount", async () => {
  const root = mkdtempSync(join(tmpdir(), "vault-startup-"));
  const path = join(root, "test.vault");
  const sourcePath = join(root, "sample.bin");
  writeFileSync(sourcePath, "one shared blob");
  const vault = new VaultApplicationService({ queryIndexDir: join(root, "index"), backupsParentDir: join(root, "backup"), readPoolSize: 1, bypassFreeSpaceCheck: true });
  try {
    await vault.mount(path);
    const first = await vault.importFile({ sourcePath, name: "a", tags: ["alpha", "beta"] });
    await vault.safeEject();

    const db = new Database(join(path, "library.db"));
    try {
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB 'stats_*' OR name GLOB 'usage_*')").all() as { name: string }[];
      for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
      db.exec("DROP TABLE library_stats; DROP TABLE tag_usage");
    } finally { db.close(); }

    await vault.mount(path);
    expect(vault.getCachedStats()).toBeNull();
    expect(vault.getTagCount()).toBeUndefined();
    expect((await vault.searchAssets({})).items[0].uid).toBe(first.assetUid);
    const second = await vault.importFile({ sourcePath, name: "b", tags: ["alpha", "gamma"] });
    await vault.mutateAssets({ op: "softDelete", assetUids: [first.assetUid] });
    expect(await vault.refreshQueryIndex()).toBe("built");
    await Promise.all([vault.countStats(), vault.countStats()]);
    expect(vault.getCachedStats()).toMatchObject({ total: 1, trash: 1, blobs: 1 });
    expect((await vault.listTags()).map(t => t.name)).toEqual(["alpha", "gamma"]);
    await expect.poll(() => vault.getTagCount()).toBe(2);
    await vault.mutateAssets({ op: "restoreSoftDeleted", assetUids: [first.assetUid] });
    expect(vault.getTagCount()).toBe(3);
    await vault.mutateTags({ op: "rename", oldName: "beta", newName: "alpha" });
    expect(vault.getTagCount()).toBe(2);
    await vault.mutateAssets({ op: "update", assetUid: second.assetUid, tags: ["gamma"] });
    await vault.mutateAssets({ op: "hardDelete", assetUids: [first.assetUid] });
    await vault.safeEject();
    await vault.mount(path);
    expect(vault.getCachedStats()).toMatchObject({ total: 1, trash: 0, blobs: 1 });
    expect(vault.getTagCount()).toBe(1);
    expect(await vault.listTags()).toEqual([expect.objectContaining({ name: "gamma", count: 1 })]);
    await vault.mutateAssets({ op: "hardDelete", assetUids: [second.assetUid] });
    expect(vault.getCachedStats()).toMatchObject({ total: 0, trash: 0, blobs: 0 });
    expect(vault.getTagCount()).toBe(0);
  } finally {
    if (vault.getHealth().lifecycleState === "RUNNING") await vault.safeEject();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
