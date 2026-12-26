import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { VaultApplicationService } from "../src/server/vault/index.js";

const tempPaths: string[] = [];

afterEach(() => {
  while (tempPaths.length > 0) {
    const target = tempPaths.pop()!;
    rmSync(target, { recursive: true, force: true });
  }
});

describe("gallery sorting and annotation counts", () => {
  it("sorts ViewerDatabase items by all fields in both directions with cursor pagination and annotation counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "raven-sort-db-"));
    tempPaths.push(dir);
    const db = new ViewerDatabase(join(dir, "index.sqlite"));
    try {
      db.upsertItems([
        { id: "A1", name: "beta", ext: "png", size: 200, btime: 300, modificationTime: 100, star: 2 },
        { id: "A2", name: "alpha", ext: "jpg", size: 500, btime: 100, modificationTime: 300, star: 5 },
        { id: "A3", name: "gamma", ext: "webp", size: 100, btime: 200, modificationTime: 200, star: 0 },
      ]);

      expect(db.queryItems({ limit: 10, sort: "newest", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A3", "A1"]);
      expect(db.queryItems({ limit: 10, sort: "newest", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A1", "A3", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "oldest", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A1", "A3", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "btime", order: "desc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A1", "A3", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "btime", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A3", "A1"]);
      expect(db.queryItems({ limit: 10, sort: "name", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A1", "A3"]);
      expect(db.queryItems({ limit: 10, sort: "name", order: "desc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A3", "A1", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "size", order: "desc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A1", "A3"]);
      expect(db.queryItems({ limit: 10, sort: "size", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A3", "A1", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "rating", order: "desc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A1", "A3"]);
      expect(db.queryItems({ limit: 10, sort: "rating", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A3", "A1", "A2"]);
      expect(db.queryItems({ limit: 10, sort: "ext", order: "asc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A2", "A1", "A3"]);
      expect(db.queryItems({ limit: 10, sort: "ext", order: "desc", imagesOnly: true }).items.map((i) => i.id)).toEqual(["A3", "A1", "A2"]);

      // Cursor pagination across size DESC
      const p1 = db.queryItems({ limit: 1, sort: "size", order: "desc", imagesOnly: true });
      const p2 = db.queryItems({ limit: 1, cursor: p1.nextCursor ?? undefined, sort: "size", order: "desc", imagesOnly: true });
      const p3 = db.queryItems({ limit: 1, cursor: p2.nextCursor ?? undefined, sort: "size", order: "desc", imagesOnly: true });
      expect([...p1.items, ...p2.items, ...p3.items].map((i) => i.id)).toEqual(["A2", "A1", "A3"]);
      expect(p3.nextCursor).toBeNull();

      // Annotation counts + cache invalidation
      const before = db.queryItems({ limit: 10, sort: "newest", imagesOnly: true }).items;
      expect(before.find((i) => i.id === "A1")?.btime).toBe(300);
      expect(before.find((i) => i.id === "A1")?.annotationCount).toBe(0);

      const ann = db.createRegionAnnotation({ itemId: "A1", x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "one", color: "#fff" });
      expect(ann).not.toBeNull();
      const afterAdd = db.queryItems({ limit: 10, sort: "newest", imagesOnly: true }).items;
      expect(afterAdd.find((i) => i.id === "A1")?.annotationCount).toBe(1);

      expect(db.deleteRegionAnnotation("A1", ann!.id)).toBe(true);
      const afterDelete = db.queryItems({ limit: 10, sort: "newest", imagesOnly: true }).items;
      expect(afterDelete.find((i) => i.id === "A1")?.annotationCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it("sorts Vault items by all fields in both directions with cursor pagination and live annotation counts", async () => {
    const root = mkdtempSync(join(tmpdir(), "vault-sort-ann-"));
    tempPaths.push(root);
    const vaultDir = join(root, "sort.vault");
    const backupsDir = join(root, "backups");

    const imgSmall = join(root, "small.jpg");
    const imgMed = join(root, "med.png");
    const imgLarge = join(root, "large.webp");
    writeFileSync(imgSmall, await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 20, b: 20 } } }).jpeg({ quality: 60 }).toBuffer());
    writeFileSync(imgMed, await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 100, g: 120, b: 140 } } }).png().toBuffer());
    writeFileSync(imgLarge, await sharp({ create: { width: 256, height: 256, channels: 3, background: { r: 200, g: 50, b: 90 } } }).webp({ lossless: true }).toBuffer());

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    try {
      const a = await svc.importFile({ sourcePath: imgMed, name: "beta", ext: "png", width: 64, height: 64, btime: 300, mtime: 100, star: 2 });
      const b = await svc.importFile({ sourcePath: imgLarge, name: "alpha", ext: "webp", width: 256, height: 256, btime: 100, mtime: 300, star: 5 });
      const c = await svc.importFile({ sourcePath: imgSmall, name: "gamma", ext: "jpg", width: 16, height: 16, btime: 200, mtime: 200, star: 0 });

      const bySizeDesc = await svc.searchAssets({ sort: "size", sortOrder: "desc", limit: 10 });
      const expectedBySizeDesc = [...bySizeDesc.items].sort((x, y) => y.size - x.size).map((x) => x.uid);
      expect(bySizeDesc.items.map((x) => x.uid)).toEqual(expectedBySizeDesc);

      expect((await svc.searchAssets({ sort: "btime", sortOrder: "desc", limit: 10 })).items.map((x) => x.uid)).toEqual([a.assetUid, c.assetUid, b.assetUid]);
      expect((await svc.searchAssets({ sort: "btime", sortOrder: "asc", limit: 10 })).items.map((x) => x.uid)).toEqual([b.assetUid, c.assetUid, a.assetUid]);
      expect((await svc.searchAssets({ sort: "name", sortOrder: "asc", limit: 10 })).items.map((x) => x.uid)).toEqual([b.assetUid, a.assetUid, c.assetUid]);
      expect((await svc.searchAssets({ sort: "name", sortOrder: "desc", limit: 10 })).items.map((x) => x.uid)).toEqual([c.assetUid, a.assetUid, b.assetUid]);
      expect((await svc.searchAssets({ sort: "rating", sortOrder: "desc", limit: 10 })).items.map((x) => x.uid)).toEqual([b.assetUid, a.assetUid, c.assetUid]);
      expect((await svc.searchAssets({ sort: "rating", sortOrder: "asc", limit: 10 })).items.map((x) => x.uid)).toEqual([c.assetUid, a.assetUid, b.assetUid]);
      expect((await svc.searchAssets({ sort: "ext", sortOrder: "asc", limit: 10 })).items.map((x) => x.uid)).toEqual([c.assetUid, a.assetUid, b.assetUid]);
      expect((await svc.searchAssets({ sort: "ext", sortOrder: "desc", limit: 10 })).items.map((x) => x.uid)).toEqual([b.assetUid, a.assetUid, c.assetUid]);

      // Cursor pagination for rating DESC
      const r1 = await svc.searchAssets({ sort: "rating", sortOrder: "desc", limit: 1 });
      const r2 = await svc.searchAssets({ sort: "rating", sortOrder: "desc", limit: 1, cursor: r1.nextCursor });
      const r3 = await svc.searchAssets({ sort: "rating", sortOrder: "desc", limit: 1, cursor: r2.nextCursor });
      expect([...r1.items, ...r2.items, ...r3.items].map((x) => x.uid)).toEqual([b.assetUid, a.assetUid, c.assetUid]);
      expect(r3.nextCursor).toBeNull();

      // Live annotation_count hydration
      await svc.createRegionAnnotation({ itemId: a.assetUid, x: 0.2, y: 0.2, width: 0.3, height: 0.3, note: "n1", color: "#fff" });
      await svc.createRegionAnnotation({ itemId: a.assetUid, x: 0.5, y: 0.5, width: 0.2, height: 0.2, note: "n2", color: "#fff" });
      const afterAnn = await svc.searchAssets({ sort: "name", sortOrder: "asc", limit: 10 });
      expect(afterAnn.items.find((x) => x.uid === a.assetUid)?.annotation_count).toBe(2);
      expect(afterAnn.items.find((x) => x.uid === b.assetUid)?.annotation_count).toBe(0);
    } finally {
      await svc.safeEject();
    }
  });
});
