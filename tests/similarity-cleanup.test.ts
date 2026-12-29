import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  computePhashBits,
  findSimilarPairs,
  groupSimilarityItems,
  readSimilarityThumbnailBuffer,
  SimilarityCleanupService,
  similarityFromBits,
} from "../src/server/similarity-cleanup.js";
import type { SimilarityArtistFolder, SimilarityItem, SimilarityPair, SimilaritySourceItem } from "../src/server/types.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeLibrary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "similarity-resume-"));
  roots.push(root);
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 120, g: 80, b: 40 } } }).png().toBuffer();
  for (const id of ["one-a", "one-b", "two-a", "two-b"]) {
    await mkdir(join(root, "images", `${id}.info`), { recursive: true });
    await sharp(png).png().toFile(join(root, "images", `${id}.info`, `${id}_thumbnail.png`));
  }
  return root;
}

function item(id: string): SimilaritySourceItem {
  return { id, name: id, ext: "png", size: 100, width: 32, height: 32, modificationTime: 1, rating: 0, isDeleted: false, thumbnailPath: `images/${id}.info/${id}_thumbnail.png` };
}

it("groups only items directly similar to the chosen representative", () => {
  const folder: SimilarityArtistFolder = { id: "artist", name: "Artist", path: "Artist" };
  const candidates: SimilarityItem[] = ["a", "b", "c"].map((id, index) => ({
    ...item(id),
    width: 300 - index * 10,
    height: 300 - index * 10,
    score: 96,
  }));
  const pairs: SimilarityPair[] = [
    { leftId: "a", rightId: "b", score: 95 },
    { leftId: "b", rightId: "c", score: 93 },
  ];

  const groups = groupSimilarityItems(folder, candidates, pairs, 92);

  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({ representativeId: "a" });
  expect(groups[0].items.map(({ id, score }) => [id, score])).toEqual([["a", 100], ["b", 95]]);
});

function naiveSimilarityBigInt(left: bigint, right: bigint): number {
  let bits = left ^ right;
  let distance = 0;
  while (bits) {
    bits &= bits - 1n;
    distance += 1;
  }
  return ((64 - distance) / 64) * 100;
}

describe("SimilarityCleanupService resume checkpoints", () => {
  it("resumes at the next artist folder and ignores deleted items", async () => {
    const library = await makeLibrary();
    const folders: SimilarityArtistFolder[] = [{ id: "folder-one", name: "one", path: "one" }, { id: "folder-two", name: "two", path: "two" }];
    const items = new Map<string, SimilaritySourceItem[]>([["folder-one", [item("one-a"), item("one-b")]], ["folder-two", [item("two-a"), item("two-b"), { ...item("two-b-deleted"), isDeleted: true }]]]);
    let calls = 0;
    const db = { getArtistFolders: () => folders, getSimilarityItems: (id: string) => items.get(id) ?? [] };
    const configPath = join(library, "similarity-cleanup.json");
    const source = { ...db, readThumbnail: (item: SimilaritySourceItem) => readSimilarityThumbnailBuffer(library, item) };
    const failing = new SimilarityCleanupService(() => ({ ...source, async moveToTrash() { calls += 1; if (calls === 2) throw new Error("simulated failure"); } }), configPath);
    await failing.load();
    expect((await failing.startScan(null, "automatic", 92)).started).toBe(true);
    await expect(failing.waitForRun()).rejects.toThrow("simulated failure");
    expect(failing.getProgress()).toMatchObject({ status: "failed", resumeAvailable: true, resumeFolder: "two" });
    const checkpoint = JSON.parse(await readFile(`${configPath}.checkpoint.json`, "utf8")) as { nextFolderIndex: number };
    expect(checkpoint.nextFolderIndex).toBe(1);

    const resumedCalls: string[][] = [];
    const resumed = new SimilarityCleanupService(() => ({ ...source, async moveToTrash(ids) { resumedCalls.push(ids); } }), configPath);
    await resumed.load();
    expect(resumed.getProgress()).toMatchObject({
      status: "idle", resumeAvailable: true, resumeFolder: "two",
      completed: 1, total: 2, groups: 1, candidateItems: 2,
    });
    expect((await resumed.startScan(null, undefined, undefined, { resume: true })).started).toBe(true);
    const result = await resumed.waitForRun();
    expect(result?.folders.map((folder) => folder.id)).toEqual(folders.map((folder) => folder.id));
    expect(resumedCalls).toHaveLength(1);
    expect(resumedCalls[0]).toEqual(["two-b"]);
    expect(resumed.getProgress().resumeAvailable).toBe(false);
  });
});

it("resumes a scoped scan only against the same source identity", async () => {
  const library = await makeLibrary();
  const configPath = join(library, "similarity-cleanup.json");
  const folder = { id: "selected-folder", name: "Selected", path: "Selected" };
  const makeService = (key: string, getSimilarityItems: () => SimilaritySourceItem[]) =>
    new SimilarityCleanupService(() => ({
      key,
      getArtistFolders: (folderId) => folderId === folder.id ? [folder] : [],
      getSimilarityItems,
      readThumbnail: (sourceItem) => readSimilarityThumbnailBuffer(library, sourceItem),
      async moveToTrash() {},
    }), configPath, () => key);

  const failed = makeService("vault:original", () => { throw new Error("simulated read failure"); });
  await failed.load();
  const started = await failed.startScan(folder.id, "manual", 100);
  expect(started.started).toBe(true);
  await expect(failed.waitForRun()).rejects.toThrow("simulated read failure");

  const changed = makeService("vault:restored", () => []);
  await changed.load();
  expect(changed.getProgress().resumeAvailable).toBe(false);
  expect((await changed.startScan(null, undefined, undefined, { resume: true })).started).toBe(false);

  const resumed = makeService("vault:original", () => [item("one-a"), item("one-b")]);
  await resumed.load();
  expect(await resumed.startScan(null, undefined, undefined, { resume: true })).toMatchObject({ started: true, runId: started.runId });
  expect(await resumed.waitForRun()).toMatchObject({ folderId: folder.id, groups: [{ folderId: folder.id }] });
});

describe("Optimized pHash and pairwise matching equivalence", () => {
  it("keeps different flat shades from becoming similar at the cleanup threshold", () => {
    const hashes = Array.from({ length: 256 }, (_, shade) => {
      const gray = new Uint8Array(32 * 32).fill(shade);
      return computePhashBits(gray);
    });

    let similarPairs = 0;
    for (let left = 0; left < hashes.length; left += 1) {
      for (let right = left + 1; right < hashes.length; right += 1) {
        if (similarityFromBits(hashes[left].hi, hashes[left].lo, hashes[right].hi, hashes[right].lo) >= 92) {
          similarPairs += 1;
        }
      }
    }

    expect(similarPairs).toBe(0);
  });

  it("matches brute-force pairwise results across both Uint32 LUT and Multi-Index Hashing paths", () => {
    const count = 1100; // Exceeds MIH threshold (1024)
    const entries: Array<{ item: SimilaritySourceItem; hi: number; lo: number }> = [];
    for (let i = 0; i < count; i += 1) {
      const hi = (Math.imul(i + 1, 2654435761) >>> 0) & 0x7fffffff;
      const lo = Math.imul(i + 1, 2246822519) >>> 0;
      entries.push({ item: item(`item-${i}`), hi, lo });
    }
    // Inject exact and near-duplicate pairs with distances 0, 1, 3, 5, 6, 8
    entries[500] = { item: item("item-500"), hi: entries[10].hi, lo: entries[10].lo };
    entries[501] = { item: item("item-501"), hi: (entries[20].hi ^ 0x1) >>> 0, lo: entries[20].lo };
    entries[502] = { item: item("item-502"), hi: (entries[30].hi ^ 0x101) >>> 0, lo: (entries[30].lo ^ 0x8000) >>> 0 };
    entries[503] = { item: item("item-503"), hi: (entries[40].hi ^ 0x10101) >>> 0, lo: (entries[40].lo ^ 0x101) >>> 0 };
    entries[504] = { item: item("item-504"), hi: (entries[50].hi ^ 0x1010101) >>> 0, lo: (entries[50].lo ^ 0x101) >>> 0 };
    entries[505] = { item: item("item-505"), hi: (entries[60].hi ^ 0x1010101) >>> 0, lo: (entries[60].lo ^ 0x1010101) >>> 0 };

    // One flipped bit per band, including the band spanning both 32-bit words.
    for (const distance of [9, 10, 11]) {
      const mask = [0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 59].slice(0, distance)
        .reduce((bits, shift) => bits | (1n << BigInt(shift)), 0n);
      entries[500 + distance] = { item: item("band-" + distance),
        hi: (entries[70].hi ^ Number(mask >> 32n)) >>> 0,
        lo: (entries[70].lo ^ Number(mask & 0xffffffffn)) >>> 0 };
    }
    for (const threshold of [92, 85, 84]) {
      const { pairs } = findSimilarPairs(entries, threshold);
      const actualKeys = new Set(pairs.map((p) => `${p.leftId}|${p.rightId}|${p.score}`));

      const expectedKeys = new Set<string>();
      for (let i = 0; i < count; i += 1) {
        const left = (BigInt(entries[i].hi) << 32n) | BigInt(entries[i].lo);
        for (let j = i + 1; j < count; j += 1) {
          const right = (BigInt(entries[j].hi) << 32n) | BigInt(entries[j].lo);
          const score = naiveSimilarityBigInt(left, right);
          if (score >= threshold) expectedKeys.add(`${entries[i].item.id}|${entries[j].item.id}|${score}`);
        }
      }
      expect(actualKeys).toEqual(expectedKeys);
    }
  });
});

it("compares a selected image only to its direct matches",()=>{
  const entries=["a","b","c"].map((id,i)=>({item:item(id),hi:0,lo:[0,1,3][i]}));
  expect(findSimilarPairs(entries,98,"a").pairs.map(p=>[p.leftId,p.rightId])).toEqual([["a","b"]]);
  expect(findSimilarPairs(entries,98,"missing").pairs).toEqual([]);
});

it("groups sparse edges in representative rank order without transitive merging", () => {
  const items = Array.from({ length: 12000 }, (_, i) => ({ ...item(String(i)), size: 12000 - i, score: 99 }));
  const groups = groupSimilarityItems({ id: "a", name: "a", path: "a" }, items, [
    { leftId: "8000", rightId: "0", score: 94 }, { leftId: "0", rightId: "4", score: 97 },
    { leftId: "4", rightId: "2", score: 95 }, { leftId: "3", rightId: "2", score: 93 },
  ], 92);
  expect(groups.map(g => g.items.map(m => m.id))).toEqual([["0", "4", "8000"], ["2", "3"]]);
});

function sampleHashes(count: number) {
  let seed = 38171;
  function word() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  }
  return Array.from({ length: count }, (_, i) => ({ item: item(String(i)), hi: word(), lo: word() }));
}

it("finds exact and one-bit band neighbors across the word boundary without duplicate pairs", () => {
  const entries = sampleHashes(2050);
  entries[0] = { item: item("0"), hi: 0, lo: 0 };
  for (const distance of [0, 9, 10]) {
    const mask = [0, 1, 13, 14, 31, 32, 39, 40, 63, 52].slice(0, distance)
      .reduce((bits, bit) => bits | (1n << BigInt(bit)), 0n);
    entries[distance + 1] = { item: item(String(distance + 1)), hi: Number(mask >> 32n), lo: Number(mask & 0xffffffffn) };
  }
  const expected: string[] = [];
  entries.forEach((a, i) => {
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j];
      const score = similarityFromBits(a.hi, a.lo, b.hi, b.lo);
      if (score >= 85) expected.push([i, j, score].join("/"));
    }
  });
  expect(findSimilarPairs(entries, 85).pairs.map(p => [p.leftId, p.rightId, p.score].join("/")).sort()).toEqual(expected.sort());
});

it("reuses folder matches across restarts and re-ranks after hash, membership and rating changes", async () => {
  const path = join(await makeLibrary(), "settings.json");
  const entries = sampleHashes(2048); // Minimum size for the on-disk pair cache.
  const copy = (i: number, j: number) => {
    entries[i].hi = entries[j].hi;
    entries[i].lo = entries[j].lo;
  };
  copy(1, 0);
  copy(3, 2);
  const removed: string[] = [];
  async function scan(config: string, threshold = 85, automatic = false) {
    const service = new SimilarityCleanupService(() => ({
      getArtistFolders: () => [{ id: "dir", name: "dir", path: "dir" }],
      getSimilarityItems: () => entries.map(e => e.item),
      getCachedPhashes: () => new Map(entries.map(({ item, hi, lo }) => [item.id, {
        itemId: item.id, hashHi: hi, hashLo: lo, thumbnailPath: item.thumbnailPath!, modificationTime: 1,
      }])),
      async readThumbnail() { throw new Error("unexpected decode"); },
      async moveToTrash(ids) { removed.push(...ids); },
    }), config);
    await service.load();
    await service.startScan(null, automatic ? "automatic" : "manual", threshold);
    return (await service.waitForRun())!.groups;
  }
  const initial = await scan(path);
  expect(initial).toHaveLength(2);
  const folder = path + ".pairs";
  const file = join(folder, (await readdir(folder))[0]);
  entries[1].item.rating = 5;
  expect((await scan(path))[0].representativeId).toBe("1");
  copy(3, 0);
  entries.splice(2, 1);
  entries.push({ item: item("added"), hi: entries[0].hi, lo: entries[0].lo ^ 511 });
  entries.reverse();
  const fresh = await scan(path + "-full");
  expect(await scan(path, 85, true)).toEqual(fresh);
  expect(removed.sort()).toEqual(["0", "3", "added"]);
  expect(await scan(path, 87)).toEqual(await scan(path + "-other", 87));
  await writeFile(file, "truncated");
  expect(await scan(path)).toEqual(fresh);
});
