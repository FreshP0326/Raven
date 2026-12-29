import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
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

  it("marks missing thumbnails as terminal failed entries", async () => {
    const saved: SimilarityCachedPhash[] = [];
    const item = { ...sourceItem("missing-1"), contentHash: "a".repeat(64) };
    const service = new PhashPrecomputeService(() => ({
      async getPendingPhashItems() {
        return { items: [item], nextCursor: null };
      },
      readThumbnail: async () => null,
      saveCachedPhashes(entries) { saved.push(...entries); },
    }), () => true, () => undefined, 100, 60_000);

    await service.runOnce();
    expect(saved).toEqual([
      {
        itemId: "missing-1",
        modificationTime: 1,
        thumbnailPath: "missing-1.png",
        contentHash: "a".repeat(64),
        failed: true,
        hashHi: 0,
        hashLo: 0,
      },
    ]);
  });

  it("advances via page.nextCursor and preserves cursor when interrupted mid-page", async () => {
    const cursors: Array<string | null> = [];
    const savedBatches: string[][] = [];
    const batch1 = Array.from({ length: 12 }, (_, i) => sourceItem(`item-${String(i).padStart(2, "0")}`));
    let idleChecks = 0;
    let interruptMidPage = false;

    const service = new PhashPrecomputeService(() => ({
      async getPendingPhashItems(afterId) {
        cursors.push(afterId);
        if (afterId === null) return { items: batch1, nextCursor: "blob:0:120" };
        if (afterId === "blob:0:120") return { items: [sourceItem("tail")], nextCursor: null };
        return { items: [], nextCursor: null };
      },
      readThumbnail: async () => null,
      saveCachedPhashes(entries) { savedBatches.push(entries.map((entry) => entry.itemId)); },
    }), () => {
      if (!interruptMidPage) return true;
      idleChecks += 1;
      // Allow runOnce + first slice, then turn busy before the second slice.
      return idleChecks <= 2;
    }, () => undefined, 100, 60_000);

    interruptMidPage = true;
    await service.runOnce();
    expect(cursors).toEqual([null]);
    expect(savedBatches).toHaveLength(1);
    expect(savedBatches[0].length).toBeGreaterThan(0);
    expect(savedBatches[0].length).toBeLessThan(batch1.length);

    // Retry while idle: cursor stayed null because page wasn't finished.
    interruptMidPage = false;
    await service.runOnce();
    expect(cursors).toEqual([null, null]);

    // Next run uses page.nextCursor ("blob:0:120"), NOT last item id.
    await service.runOnce();
    expect(cursors).toEqual([null, null, "blob:0:120"]);

    // Because nextCursor was null, completedSweepDelayMs delays immediate re-sweep.
    await service.runOnce();
    expect(cursors).toEqual([null, null, "blob:0:120"]);
  });

  it("applies exponential backoff on consecutive transient errors and resets after success", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      let failRemaining = 3;
      let calls = 0;
      const service = new PhashPrecomputeService(() => ({
        async getPendingPhashItems() {
          calls += 1;
          if (failRemaining > 0) {
            failRemaining -= 1;
            throw new Error("transient timeout");
          }
          return { items: [], nextCursor: "blob:0:10" };
        },
        readThumbnail: async () => null,
        saveCachedPhashes() {},
      }), () => true, () => undefined, 100, 60_000, 1_000, 3_000);

      // Failure 1 -> backoff 1000ms
      await expect(service.runOnce()).rejects.toThrow("transient timeout");
      expect(calls).toBe(1);
      vi.advanceTimersByTime(999);
      await service.runOnce();
      expect(calls).toBe(1);
      vi.advanceTimersByTime(1);

      // Failure 2 -> backoff 2000ms
      await expect(service.runOnce()).rejects.toThrow("transient timeout");
      expect(calls).toBe(2);
      vi.advanceTimersByTime(1999);
      await service.runOnce();
      expect(calls).toBe(2);
      vi.advanceTimersByTime(1);

      // Failure 3 -> backoff capped at maxErrorBackoffMs (3000ms)
      await expect(service.runOnce()).rejects.toThrow("transient timeout");
      expect(calls).toBe(3);
      vi.advanceTimersByTime(2999);
      await service.runOnce();
      expect(calls).toBe(3);
      vi.advanceTimersByTime(1);

      // Success -> resets backoff
      await service.runOnce();
      expect(calls).toBe(4);
      failRemaining = 1;
      await expect(service.runOnce()).rejects.toThrow("transient timeout");
      expect(calls).toBe(5);
      vi.advanceTimersByTime(999);
      await service.runOnce();
      expect(calls).toBe(5);
      vi.advanceTimersByTime(1);
      await service.runOnce();
      expect(calls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts remaining slices cleanly when stop() is called mid-batch", async () => {
    let releaseRead!: () => void;
    const readBlocked = new Promise<void>((resolve) => { releaseRead = resolve; });
    let readCalls = 0;
    let saveCalls = 0;
    let releaseCalls = 0;
    const items = Array.from({ length: 16 }, (_, i) => sourceItem(`stop-${i}`));

    const service = new PhashPrecomputeService(() => ({
      async getPendingPhashItems() {
        return { items, nextCursor: "blob:0:16" };
      },
      async readThumbnail() {
        readCalls += 1;
        await readBlocked;
        return null;
      },
      saveCachedPhashes() { saveCalls += 1; },
      release() { releaseCalls += 1; },
    }), () => true, () => undefined);

    const runPromise = service.runOnce();
    await Promise.resolve();
    await Promise.resolve();
    const stopPromise = service.stop();
    releaseRead();
    await Promise.all([runPromise, stopPromise]);

    expect(readCalls).toBeLessThan(items.length);
    expect(saveCalls).toBe(0);
    expect(releaseCalls).toBe(1);
  });
});
