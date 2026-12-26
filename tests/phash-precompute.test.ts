import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { computePhashBits } from "../src/server/similarity-cleanup.js";
import { PhashPrecomputeService } from "../src/server/phash-precompute.js";
import type { SimilarityCachedPhash, SimilaritySourceItem } from "../src/server/types.js";

function sourceItem(id: string): SimilaritySourceItem {
  return { id, name: id, ext: "png", size: 100, width: 32, height: 32, modificationTime: 1, rating: 0, isDeleted: false, thumbnailPath: `${id}.png` };
}

describe("idle pHash precompute", () => {
  it("persists the idle batch in one call", async () => {
    const items = [sourceItem("a"), sourceItem("b")];
    const cached = new Map<string, SimilarityCachedPhash>();
    const gray = Buffer.alloc(32 * 32, 128);
    const png = await sharp(gray, { raw: { width: 32, height: 32, channels: 1 } }).png().toBuffer();
    let idle = false;
    let reads = 0;
    let writes = 0;
    const service = new PhashPrecomputeService(() => ({
      getPendingPhashItems(afterId, limit) {
        return items.filter((item) => !cached.has(item.id) && (afterId === null || item.id > afterId)).slice(0, limit);
      },
      async readThumbnail() { reads += 1; return png; },
      saveCachedPhashes(entries) { writes++; entries.forEach((entry) => cached.set(entry.itemId, entry)); },
    }), () => idle, () => undefined);

    await service.runOnce();
    expect(reads).toBe(0);
    idle = true;
    await service.runOnce();
    await service.runOnce();

    const bits = computePhashBits(gray);
    expect([...cached.keys()]).toEqual(["a", "b"]);
    expect(cached.get("a")).toMatchObject({ hashHi: bits.hi, hashLo: bits.lo, thumbnailPath: "a.png" });
    expect(reads).toBe(2);
    expect(writes).toBe(1);
  });

  it("continues past a fully hashed window on the next idle tick", async () => {
    const cursors: Array<string | null> = [];
    const service = new PhashPrecomputeService(() => ({
      async getPendingPhashItems(afterId) {
        cursors.push(afterId);
        return { items: [], nextCursor: afterId === null ? "last" : null };
      },
      readThumbnail: async () => null,
      saveCachedPhashes() {},
    }), () => true, () => undefined);
    await service.runOnce();
    await service.runOnce();
    await service.runOnce();
    expect(cursors).toEqual([null, "last"]);
  });

  it("does not turn a failed background read into a shutdown failure", async () => {
    const service = new PhashPrecomputeService(() => ({
      getPendingPhashItems() { throw new Error("read failed"); },
      readThumbnail: async () => null,
      saveCachedPhashes() {},
    }), () => true, () => undefined);

    await expect(service.runOnce()).rejects.toThrow("read failed");
    await expect(service.stop()).resolves.toBeUndefined();
  });
});
