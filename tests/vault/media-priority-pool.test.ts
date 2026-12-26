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
      const mainPool = (service as unknown as {
        readPool: {
          resolveMediaAccess(input: { assetUid: string; rootFolderUid: null; allowDeleted: false; now: number }): Promise<unknown>;
        };
      }).readPool;
      const beforeSamples: number[] = [];
      const afterSamples: number[] = [];

      for (let run = 0; run < 2; run++) {
        const busyRead = service.debugRawReadSql(
          "WITH RECURSIVE count_up(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM count_up WHERE n < 4000000) SELECT max(n) FROM count_up",
          5_000,
        );
        const startedAt = performance.now();
        await Promise.all(assetUids.map((assetUid) =>
          mainPool.resolveMediaAccess({ assetUid, rootFolderUid: null, allowDeleted: false, now: Date.now() }),
        ));
        beforeSamples.push(performance.now() - startedAt);
        await busyRead;

        const afterBusyRead = service.debugRawReadSql(
          "WITH RECURSIVE count_up(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM count_up WHERE n < 4000000) SELECT max(n) FROM count_up",
          5_000,
        );
        const afterStartedAt = performance.now();
        const streams = await Promise.all(
          assetUids.map((assetUid) =>
            service.openMediaStream({ assetUid, kind: "thumb", role: "admin" }),
          ),
        );
        await Promise.all(streams.map(async ({ stream, release }) => {
          try {
            for await (const chunk of stream) expect(chunk.byteLength).toBeGreaterThan(0);
          } finally {
            release();
          }
        }));
        afterSamples.push(performance.now() - afterStartedAt);
        await afterBusyRead;
      }

      const before = [...beforeSamples].sort((a, b) => a - b);
      const after = [...afterSamples].sort((a, b) => a - b);
      const beforeMedian = (before[0] + before.at(-1)!) / 2;
      const afterMedian = (after[0] + after.at(-1)!) / 2;
      console.info(`12 concurrent media reads under catalog load, ms, before median ${beforeMedian.toFixed(1)} range ${before[0].toFixed(1)}-${before.at(-1)!.toFixed(1)}, after median ${afterMedian.toFixed(1)} range ${after[0].toFixed(1)}-${after.at(-1)!.toFixed(1)}`);
      expect(before.at(-1)).toBeGreaterThan(500);
      expect(after.at(-1)).toBeLessThan(500);
    } finally {
      await service.safeEject();
    }
  // Four sequential catalog loads each have a 5 s deadline. The media latency bound above remains 500 ms.
  }, 30_000);
});
