import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import Database from "better-sqlite3";

it("serves matching pages and covers from a disposable index and rejects stale or damaged snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "vault-index-"));
  const path = join(root, "test.vault");
  const queryIndexDir = join(root, "cache");
  const vault = new VaultApplicationService({ backupsParentDir: join(root, "backup"), queryIndexDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
  try {
    await vault.mount(path);
    const { folderUid } = await vault.mutateFolders({ op: "create", name: "First" });
    const sourcePath = join(root, "test.bin");
    writeFileSync(sourcePath, "sample");
    const asset = await vault.importFile({ sourcePath, name: "sunflower", tags: ["yellow"], folderUids: [folderUid!] });
    const queries = [{}, { folderUid }, { tag: "yellow" }, { terms: ["sun"] }, { sort: "random" as const }];
    const expected = await Promise.all(queries.map(q => vault.searchAssets(q)));
    expect(expected.every(p => p.items[0]?.uid === asset.assetUid)).toBe(true);
    const original = await vault.getFolderTree();
    expect(original[0].cover_item_uid).toBe(asset.assetUid);
    expect(await vault.refreshQueryIndex()).toBe("built");
    const file = join(queryIndexDir, readdirSync(queryIndexDir)[0]);
    const index = new Database(file, { readonly: true });
    try {
      expect(index.prepare("SELECT * FROM folder_tree").all()).toEqual(original);
      expect(index.prepare("SELECT count(*) FROM assets").pluck().get()).toBe(1);
    } finally { index.close(); }
    await vault.safeEject();
    await vault.mount(path);
    expect(await vault.refreshQueryIndex()).toBe("current");
    expect(await vault.getFolderTree()).toEqual(original);
    for (const [i,q] of queries.entries()) expect(await vault.searchAssets(q)).toEqual(expected[i]);
    // Truncation must also be possible immediately after a *valid* cache hit.
    writeFileSync(file, "broken");
    expect(await vault.searchAssets(queries[0])).toEqual(expected[0]);
    expect(await vault.refreshQueryIndex()).toBe("built");
    const snapshot = await vault.createSnapshot();
    await vault.mutateFolders({ op: "rename", uid: folderUid!, name: "Second" });
    expect((await vault.getFolderTree())[0].name).toBe("Second");
    expect(await vault.refreshQueryIndex()).toBe("built");
    await vault.mutateAssets({ op: "softDelete", assetUids: [asset.assetUid] });
    expect((await vault.searchAssets({})).items).toHaveLength(0);
    expect((await vault.getFolderTree())[0].cover_item_uid).toBeNull();
    writeFileSync(file, "broken");
    expect((await vault.searchAssets({ isDeleted: true })).items[0].uid).toBe(asset.assetUid);
    expect(await vault.refreshQueryIndex()).toBe("built");
    await vault.restoreSnapshot(snapshot.id);
    expect((await vault.getFolderTree())[0]).toMatchObject({ name: "First", cover_item_uid: asset.assetUid });
    expect((await vault.searchAssets({})).items[0].uid).toBe(asset.assetUid);
    expect(await vault.refreshQueryIndex()).toBe("built");
  } finally {
    if (vault.getHealth().lifecycleState === "RUNNING") await vault.safeEject();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
