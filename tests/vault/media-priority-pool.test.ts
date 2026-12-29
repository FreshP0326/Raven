import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { VaultApplicationService } from "../../src/server/vault/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Vault media read isolation", () => {
  it("serves media authorization while the catalog read worker is busy", async () => {
    const root = mkdtempSync(join(tmpdir(), "vault-media-priority-"));
    tempDirs.push(root);
    const service = new VaultApplicationService({
      backupsParentDir: join(root, "backups"),
      readPoolSize: 1,
      inlineReads: false,
      allowTestSql: true,
      bypassFreeSpaceCheck: true,
    });
    await service.mount(join(root, "library.vault"));

    try {
      const assetUids = [];
      const samplePaths = await Promise.all(
        Array.from({ length: 12 }, async (_, index) => {
          const uniqueImagePath = join(root, `sample-${index}.png`);
          await sharp({
            create: {
              width: 32,
              height: 32,
              channels: 3,
              background: { r: index * 7, g: index * 13, b: index * 19 },
            },
          }).png().toFile(uniqueImagePath);
          return { index, uniqueImagePath };
        }),
      );
      for (const { index, uniqueImagePath } of samplePaths) {
        const asset = await service.importFile({ sourcePath: uniqueImagePath, name: `Benchmark sample ${index}`, ext: "png" });
        assetUids.push(asset.assetUid);
      }
      // A request queued behind this query on the single catalog worker cannot win.
      const catalog = service.debugRawReadSql(
        "WITH RECURSIVE count_up(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM count_up WHERE n < 4000000) SELECT max(n) FROM count_up",
        5_000,
      );
      const media = Promise.all(assetUids.map(async (assetUid) => {
        const { stream, release } = await service.openMediaStream({ assetUid, kind: "thumb", role: "admin" });
        try {
          let bytes = 0;
          for await (const chunk of stream) bytes += chunk.byteLength;
          expect(bytes).toBeGreaterThan(0);
        } finally {
          release();
        }
      }));
      const first = await Promise.race([catalog.then(() => "catalog"), media.then(() => "media")]);
      await Promise.all([catalog, media]);
      expect(first).toBe("media");
    } finally {
      await service.safeEject();
    }
  }, 15_000);
});
