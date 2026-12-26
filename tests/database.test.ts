import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { ViewerDatabase } from "../src/server/db.js";

const created: string[] = [];

afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { force: true });
});

function database(): ViewerDatabase {
  const path = join(tmpdir(), `raven-db-${Date.now()}-${Math.random()}.sqlite`);
  created.push(path, `${path}-wal`, `${path}-shm`);
  return new ViewerDatabase(path);
}

describe("ViewerDatabase", () => {
  it("filters cached anchor matches and sends only missing or stale images to decoding", () => {
    const db = database();
    try {
      const items = ["anchor", "near", "far", "stale", "new", "text"].map(id => ({
        id, name: id, ext: id === "text" ? "txt" : "jpg", modificationTime: 1,
      }));
      db.upsertItems(items);
      db.saveCachedPhashes(items.slice(0, 4).map(({ id }) => ({
        itemId: id, modificationTime: 1, thumbnailPath: "", hashHi: 0, hashLo: id === "far" ? 1023 : id === "near" ? 511 : 0,
      })));
      db.upsertItems([{ ...items[3], modificationTime: 2 }]);
      const result = db.scanAnchor("anchor", 85);
      expect(result?.hits.map(hit => hit.item.id).sort()).toEqual(["anchor", "near"]);
      expect(result?.pending.map(row => row.id).sort()).toEqual(["new", "stale"]);
      expect(result?.scanned).toBe(3);
      expect(db.scanAnchor("stale", 85)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps Eagle file shares separate from the parent folder and cached library results", () => {
    const db = database();
    try {
      db.upsertItems(["A", "B"].map(id => ({ id, name: id, ext: "jpg", width: 400, height: 300, folders: ["F"] })));
      const share = db.createShare({ id: "one", name: "single", rootFolderId: "A", targetKind: "file",
        tokenHash: "test", passwordHash: null, passwordSalt: null, allowOriginalDownload: false,
        createdAt: Date.now(), expiresAt: null });
      expect(share).toMatchObject({ targetKind: "file", rootFolderPath: "A" });
      const all = { limit: 20, sort: "newest", imagesOnly: false } as const;
      expect(db.queryItems(all).items).toHaveLength(2);
      expect(db.queryItems({ ...all, sharedItemId: "A" }).items.map(i => i.id)).toEqual(["A"]);
      expect(db.queryItems({ ...all, sharedItemId: "B" }).items.map(i => i.id)).toEqual(["B"]);
    } finally {
      db.close();
    }
  });

  it("indexes, filters, searches and paginates items", () => {
    const db = database();
    db.upsertItems([
      { id: "ITEM001", name: "蓝色海报", ext: "jpg", width: 1000, height: 1500, folders: ["F1"], tags: ["海报", "蓝色"], modificationTime: 3 },
      { id: "ITEM002", name: "红色插画", ext: "png", width: 1200, height: 900, folders: ["F2"], tags: ["插画"], modificationTime: 2 },
      { id: "ITEM003", name: "说明文档", ext: "txt", modificationTime: 1 },
    ]);
    expect(db.countItems()).toBe(3);

    const first = db.queryItems({ limit: 1, sort: "newest", imagesOnly: true });
    expect(first.items.map((item) => item.id)).toEqual(["ITEM001"]);
    expect(first.items[0]).not.toHaveProperty("tags");
    expect(first.items[0]).not.toHaveProperty("annotation");
    expect(first.nextCursor).toBeTruthy();
    const second = db.queryItems({ limit: 1, cursor: first.nextCursor ?? undefined, sort: "newest", imagesOnly: true });
    expect(second.items.map((item) => item.id)).toEqual(["ITEM002"]);

    const folder = db.queryItems({ limit: 20, folder: "F2", sort: "newest", imagesOnly: true });
    expect(folder.items.map((item) => item.id)).toEqual(["ITEM002"]);
    const search = db.queryItems({ limit: 20, query: "蓝色", sort: "newest", imagesOnly: true });
    expect(search.items.map((item) => item.id)).toEqual(["ITEM001"]);
    db.close();
  });

  it("invalidates cached queries after another database connection commits", () => {
    const db = database();
    const writer = new ViewerDatabase(db.path);
    try {
      db.upsertItems([{ id: "CACHE001", name: "缓存前", ext: "jpg", modificationTime: 1 }]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: true }).items.map((item) => item.id)).toEqual(["CACHE001"]);

      writer.upsertItems([{ id: "CACHE002", name: "其他连接写入", ext: "jpg", modificationTime: 2 }]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: true }).items.map((item) => item.id)).toEqual(["CACHE002", "CACHE001"]);
    } finally {
      writer.close();
      db.close();
    }
  });

  it("migrates an existing folder table to include full paths", () => {
    const path = join(tmpdir(), `raven-old-db-${Date.now()}-${Math.random()}.sqlite`);
    created.push(path, `${path}-wal`, `${path}-shm`);
    const old = new Database(path);
    old.exec("CREATE TABLE folders(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, depth INTEGER NOT NULL, order_index INTEGER NOT NULL)");
    old.close();
    const db = new ViewerDatabase(path);
    db.replaceFolders([{ id: "A", name: "画师", children: [{ id: "B", name: "_k256", coverId: "COVER1", children: [] }] }]);
    expect(db.getFolderTree()[0]?.children?.[0]?.path).toBe("画师 / _k256");
    expect(db.getFolderTree()[0]?.children?.[0]?.coverId).toBe("COVER1");
    db.close();
  });

  it("enforces a folder subtree boundary for guest access", () => {
    const db = database();
    db.replaceFolders([
      { id: "REFERENCE", name: "参考", children: [
        { id: "ILLUSTRATION", name: "01_插画", children: [
          { id: "ILLUSTRATION_CHILD", name: "画师", children: [] },
        ] },
      ] },
      { id: "PRIVATE", name: "私人素材", children: [] },
    ]);
    db.upsertItems([
      { id: "GUEST001", name: "游客可见", ext: "jpg", folders: ["ILLUSTRATION_CHILD"] },
      { id: "ADMIN001", name: "管理员可见", ext: "jpg", folders: ["PRIVATE"] },
    ]);

    const root = db.getFolderByName("01_插画");
    expect(root?.id).toBe("ILLUSTRATION");
    expect(db.isFolderWithin("ILLUSTRATION", "ILLUSTRATION_CHILD")).toBe(true);
    expect(db.isFolderWithin("ILLUSTRATION", "PRIVATE")).toBe(false);
    expect(db.isItemInFolderScope("GUEST001", "ILLUSTRATION")).toBe(true);
    expect(db.isItemInFolderScope("ADMIN001", "ILLUSTRATION")).toBe(false);
    expect(db.countItemsInFolderScope("ILLUSTRATION")).toBe(1);
    expect(db.getFolderTree("ILLUSTRATION").map((folder) => folder.name)).toEqual(["01_插画"]);
    expect(db.getFolderPaths(["ILLUSTRATION_CHILD", "PRIVATE"])).toEqual(["参考 / 01_插画 / 画师", "私人素材"]);
    expect(db.getFolderDetails(["ILLUSTRATION_CHILD", "PRIVATE"], "ILLUSTRATION")).toEqual([
      { id: "ILLUSTRATION_CHILD", path: "参考 / 01_插画 / 画师" },
    ]);
    db.close();
  });

  it("computes recursive folder totalCount and omits counts when includeCounts is false", () => {
    const db = database();
    try {
      db.replaceFolders([
        { id: "ROOT", name: "总目录", children: [
          { id: "PARENT", name: "子目录", children: [
            { id: "LEAF", name: "叶子目录", children: [] },
          ] },
        ] },
        { id: "EMPTY", name: "空目录", children: [] },
      ]);
      db.upsertItems([
        { id: "IT1", name: "one", ext: "png", folders: ["LEAF"] },
        { id: "IT2", name: "two", ext: "png", folders: ["PARENT"] },
      ]);

      const tree = db.getFolderTree();
      expect(tree[0]).toMatchObject({ id: "ROOT", itemCount: 0, totalCount: 2 });
      expect(tree[0]?.children?.[0]).toMatchObject({ id: "PARENT", itemCount: 1, totalCount: 2 });
      expect(tree[0]?.children?.[0]?.children?.[0]).toMatchObject({ id: "LEAF", itemCount: 1, totalCount: 1 });
      expect(tree[1]).toMatchObject({ id: "EMPTY", itemCount: 0, totalCount: 0 });

      const withoutCounts = db.getFolderTree(undefined, false);
      expect(withoutCounts[0]?.itemCount).toBeUndefined();
      expect(withoutCounts[0]?.totalCount).toBeUndefined();
      expect(withoutCounts[1]?.itemCount).toBeUndefined();
      expect(withoutCounts[1]?.totalCount).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("queries, searches, restores, and purges recycle bin items cleanly", () => {
    const db = database();
    try {
      db.replaceFolders([{ id: "F1", name: "设计", children: [{ id: "F2", name: "海报", children: [] }] }]);
      db.upsertItems([
        { id: "ACT001", name: "保留素材", ext: "png", width: 1200, height: 800, folders: ["F2"], tags: ["poster"], modificationTime: 100 },
        { id: "DEL001", name: "误删海报", ext: "png", width: 1200, height: 800, folders: ["F2"], tags: ["poster", "hero"], annotation: "活动主视觉", modificationTime: 200 },
        { id: "DEL002", name: "误删视频", ext: "mp4", width: 1920, height: 1080, folders: ["F1"], tags: ["clip"], modificationTime: 300 },
      ]);

      db.markDeletedMany(["DEL001", "DEL002"]);
      expect(db.countItems()).toBe(1);
      expect(db.countDeletedItems()).toBe(2);
      expect(db.getItem("DEL001")).toBeNull();
      expect(db.getItem("DEL001", true)?.isDeleted).toBe(true);
      expect(db.getMediaItem("DEL001")).toBeNull();
      expect(db.getMediaItem("DEL001", true)?.id).toBe("DEL001");

      // Cache isolation between normal gallery and trash view
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false }).items.map((item) => item.id)).toEqual(["ACT001"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true }).items.map((item) => item.id)).toEqual(["DEL002", "DEL001"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true, query: "主视觉" }).items.map((item) => item.id)).toEqual(["DEL001"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true, query: "-视频" }).items.map((item) => item.id)).toEqual(["DEL001"]);

      // Restore one item: returns to active gallery, search FTS, tags, and folder scope
      db.restoreItemsMany(["DEL001"]);
      expect(db.countItems()).toBe(2);
      expect(db.countDeletedItems()).toBe(1);
      expect(db.getItem("DEL001")?.isDeleted).toBe(false);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, query: "活动" }).items.map((item) => item.id)).toEqual(["DEL001"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, query: "tag:hero" }).items.map((item) => item.id)).toEqual(["DEL001"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, folder: "F1", includeSubfolders: true }).items.map((item) => item.id))
        .toEqual(["DEL001", "ACT001"]);

      // Purge remaining deleted items: active items stay intact
      expect(db.purgeAllDeletedItems()).toBe(1);
      expect(db.countDeletedItems()).toBe(0);
      expect(db.getItem("DEL002", true)).toBeNull();
      expect(db.countItems()).toBe(2);
    } finally {
      db.close();
    }
  });

  it("supports tag/shape/suggestion queries on upserted trash items, defensive restore, and safe purgeDeletedItems", () => {
    const db = database();
    try {
      db.replaceFolders([{ id: "F1", name: "分类", children: [] }]);
      db.upsertItems([
        { id: "LIVE01", name: "正常图", ext: "png", width: 1600, height: 900, folders: ["F1"], tags: ["active-tag"], modificationTime: 100, isDeleted: false },
        { id: "TRASH1", name: "已删横图", ext: "png", width: 1600, height: 900, folders: ["F1"], tags: ["trash-tag"], modificationTime: 200, isDeleted: true },
        { id: "TRASH2", name: "已删无标签", ext: "png", width: 800, height: 1200, folders: ["F1"], tags: [], modificationTime: 300, isDeleted: true },
      ]);

      // Tag filters & presence checks work on items upserted directly with isDeleted: true
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true, query: "tag:trash-tag" }).items.map((item) => item.id))
        .toEqual(["TRASH1"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true, query: "has:tag" }).items.map((item) => item.id))
        .toEqual(["TRASH1"]);
      expect(db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, trash: true, query: "missing:tag" }).items.map((item) => item.id))
        .toEqual(["TRASH2"]);

      // Shape counts and search suggestions respect trash scope
      expect(db.getShapeCounts({ imagesOnly: false, trash: true })).toMatchObject({ landscape: 1, portrait: 1, "16:9": 1 });
      expect(db.getSearchSuggestionValues("tag", "", { imagesOnly: false, trash: true }).map((s) => s.value))
        .toEqual(["trash-tag"]);
      expect(db.getSearchSuggestionValues("tag", "", { imagesOnly: false, trash: false }).map((s) => s.value))
        .toEqual(["active-tag"]);

      // purgeDeletedItems never removes active rows even if passed an active ID
      db.purgeDeletedItems(["LIVE01", "TRASH2"]);
      expect(db.getItem("LIVE01")).not.toBeNull();
      expect(db.getItem("TRASH2", true)).toBeNull();

      // restoreItemsMany updates modification_time and survives malformed legacy tags_json
      (db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
        .prepare("UPDATE items SET tags_json = '{bad-json' WHERE id = ?").run("TRASH1");
      db.restoreItemsMany([{ id: "TRASH1", modificationTime: 9999 }]);
      const restored = db.getItem("TRASH1");
      expect(restored?.isDeleted).toBe(false);
      expect(restored?.modificationTime).toBe(9999);
    } finally {
      db.close();
    }
  });
});
