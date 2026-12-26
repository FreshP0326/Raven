import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import { vaultSimilaritySource } from "../../src/server/vault-similarity.js";

it("protects the mounted scan and soft-deletes only assets still unrated at write time", async () => {
  const tempRoot = await realpath(tmpdir());
  const root = await mkdtemp(join(tempRoot, "vault-similarity-source-"));
  const vaultPath = join(root, "test.vault");
  const vault = new VaultApplicationService({ backupsParentDir: join(root, "backups"), readPoolSize: 1, bypassFreeSpaceCheck: true });
  try {
    await vault.mount(vaultPath);
    const { folderUid } = await vault.mutateFolders({ op: "create", name: "Selected folder" });
    const sourcePath = join(root, "sample.png");
    await writeFile(sourcePath, "asset data");
    const { assetUid: ratedUid } = await vault.importFile({ sourcePath, name: "Rated", ext: "png", folderUids: [folderUid] });
    const { assetUid: unratedUid } = await vault.importFile({ sourcePath, name: "Unrated", ext: "png", folderUids: [folderUid] });
    await vault.importFile({ sourcePath, name: "Misclassified archive", ext: "zip", mediaType: "image", folderUids: [folderUid] });
    expect(vault.getHealth().activeReaders).toBeGreaterThan(0);
    expect(vault.isIdleForBackgroundWork()).toBe(true);
    const source = vaultSimilaritySource(vault);
    if (!source) throw new Error("Expected a mounted scan source");
    try {
      await expect(vault.safeEject()).rejects.toThrow("相似度检查正在运行");
      await expect(vault.forceCloseAndRemount(vaultPath)).rejects.toThrow("相似度检查正在运行");
      expect(await source.getArtistFolders(null)).toEqual([]);
      expect(await source.getArtistFolders(folderUid)).toMatchObject([{ id: folderUid }]);
      const selected = await source.getSimilarityItems(folderUid);
      expect(selected.map((item) => item.id).sort()).toEqual([ratedUid, unratedUid].sort());
      const all = await source.getSimilarityItems("item:" + ratedUid);
      expect(all.map(item => item.id).sort()).toEqual([ratedUid, unratedUid].sort());
      expect(all[0].contentHash).toBeTruthy();
      const itemIds = [ratedUid, unratedUid];
      const { items: pending } = await vault.getPendingPhashItems(null, 10);
      expect(pending).toHaveLength(1);
      const candidate = pending[0];
      if (candidate) {
        expect(itemIds).toContain(candidate.id);
        await source.saveCachedPhashes?.([{
          itemId: candidate.id,
          modificationTime: candidate.modificationTime,
          thumbnailPath: "",
          hashHi: 123,
          hashLo: 456,
          contentHash: candidate.contentHash,
        }]);
      }
      expect((await source.getCachedPhashes?.(itemIds))?.size).toBe(2);
      const matches = await source.scanAnchor?.(ratedUid, 100);
      expect(matches?.hits.map(hit => hit.item.id).sort()).toEqual([...itemIds].sort());
      expect(matches?.scanned).toBe(2);
      await writeFile(sourcePath, "broken png");
      const bad = await vault.importFile({ sourcePath, name: "Broken", ext: "png" });
      expect((await source.scanAnchor?.(ratedUid, 85))?.pending.map(row => row.id)).toEqual([bad.assetUid]);
      expect(await source.scanAnchor?.(bad.assetUid, 85)).toBeNull();
      const { PhashPrecomputeService } = await import("../../src/server/phash-precompute.js");
      let reads = 0;
      const service = new PhashPrecomputeService(() => ({
        getPendingPhashItems: vault.getPendingPhashItems.bind(vault),
        async readThumbnail() { reads++; return Buffer.from("broken"); },
        saveCachedPhashes: vault.saveCachedPhashes.bind(vault),
      }), () => true, () => {}, 250, 0);
      await service.runOnce();
      await service.runOnce();
      await service.runOnce();
      expect(reads).toBe(1);
      expect((await vault.getCachedPhashes([bad.assetUid])).size).toBe(0);
      expect(await vault.getPendingPhashItems(null, 10)).toEqual({ items: [], nextCursor: null });
      await vault.mutateAssets({ op: "update", assetUid: ratedUid, star: 4 });
      const keep = { ...selected.find(item => item.id === unratedUid)!, score: 100 };
      const stale = { ...selected.find(item => item.id === ratedUid)!, score: 100 };
      const fresh = (await source.getSimilarityItems(folderUid)).find(item => item.id === ratedUid)!;
      await expect(vault.mergeSimilarAssets([
        { keep: { ...fresh, score: 100 }, copies: [keep], excludedTags: [] },
        { keep: stale, copies: [], excludedTags: [] },
      ])).rejects.toThrow("作品或评分已变化");
      expect(await vault.getAssetDetail(unratedUid)).toMatchObject({ is_deleted: 0 });
      await source.moveToTrash([ratedUid, unratedUid]);
      expect(await vault.getAssetDetail(ratedUid)).toMatchObject({ star: 4, is_deleted: 0 });
      expect(await vault.getAssetDetail(unratedUid)).toMatchObject({ star: 0, is_deleted: 1 });
    } finally {
      source.release?.();
    }
  } finally {
    await vault.safeEject();
    expect(dirname(await realpath(root))).toBe(tempRoot);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
