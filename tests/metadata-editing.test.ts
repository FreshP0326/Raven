import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { ViewerDatabase } from "../src/server/db";
import { registerImportRoutes } from "../src/server/import-routes";
import { ImportService } from "../src/server/import-service";
import { updateItemsMetadataOffline } from "../src/server/offline-import";
import { parseSearchQuery } from "../src/server/search-query";
import type { EagleItem, EagleTagGroup } from "../src/server/types";

const tempDirs: string[] = [];
const openDbs: ViewerDatabase[] = [];

async function refusedUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function createTestWorkspace(items: EagleItem[], tagsGroups: EagleTagGroup[] = [], eagleApiUrl?: string) {
  const root = await mkdtemp(join(tmpdir(), "raven-meta-edit-"));
  tempDirs.push(root);
  const libraryDir = join(root, "test.library");
  const dataDir = join(root, "data");
  await mkdir(join(libraryDir, "images"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const mtime: Record<string, number> = { all: items.length };
  for (const item of items) {
    const infoDir = join(libraryDir, "images", `${item.id}.info`);
    await mkdir(infoDir, { recursive: true });
    await writeFile(join(infoDir, "metadata.json"), JSON.stringify(item), "utf8");
    mtime[item.id] = item.modificationTime ?? 1000;
  }
  await writeFile(join(libraryDir, "metadata.json"), JSON.stringify({
    folders: [{ id: "F1", name: "设计稿", children: [] }],
    smartFolders: [],
    quickAccess: [],
    tagsGroups,
    modificationTime: 1000,
    applicationVersion: "4.0.0",
  }), "utf8");
  await writeFile(join(libraryDir, "mtime.json"), JSON.stringify(mtime), "utf8");

  const db = new ViewerDatabase(join(dataDir, "viewer.db"));
  openDbs.push(db);
  db.replaceFolders([{ id: "F1", name: "设计稿", children: [] }]);
  db.upsertItems(items);

  const service = new ImportService(eagleApiUrl ?? await refusedUrl(), () => libraryDir, dataDir, () => "profile-1");
  const app = Fastify();
  registerImportRoutes(app, async () => true, service, () => "profile-1", db);
  await app.ready();

  return { root, libraryDir, db, service, app };
}

afterEach(async () => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("metadata online editing & tag groups", () => {
  it("edits single item tags, 1~5 star rating, annotation, and source URL offline and syncs DB", async () => {
    const { app, db, libraryDir } = await createTestWorkspace([
      {
        id: "ITEM000000001",
        name: "Poster",
        ext: "png",
        width: 1200,
        height: 800,
        tags: ["旧标签"],
        folders: ["F1"],
        annotation: "旧备注",
        url: "",
        star: 0,
        modificationTime: 1000,
      },
    ]);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000001",
      payload: {
        profileId: "profile-1",
        tags: ["插画", "人物", "插画"],
        rating: 4,
        annotation: "最终定稿备注",
        sourceUrl: "https://example.com/art/1",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      id: "ITEM000000001",
      tags: ["插画", "人物"],
      rating: 4,
      star: true,
      annotation: "最终定稿备注",
      sourceUrl: "https://example.com/art/1",
    });

    // Verify Eagle library metadata.json persisted on disk
    const onDisk = JSON.parse(await readFile(join(libraryDir, "images", "ITEM000000001.info", "metadata.json"), "utf8")) as EagleItem;
    expect(onDisk.tags).toEqual(["插画", "人物"]);
    expect(onDisk.star).toBe(4);
    expect(onDisk.annotation).toBe("最终定稿备注");
    expect(onDisk.url).toBe("https://example.com/art/1");

    // Verify DB queries (starred:true matches 4-star item, tag search matches new tag)
    const starredPage = db.queryItems({
      limit: 20,
      sort: "newest",
      imagesOnly: false,
      search: parseSearchQuery("starred:true"),
    });
    expect(starredPage.items).toHaveLength(1);
    expect(starredPage.items[0]).toMatchObject({ id: "ITEM000000001", star: true, rating: 4 });

    const tagPage = db.queryItems({
      limit: 20,
      sort: "newest",
      imagesOnly: false,
      search: parseSearchQuery("标签:插画"),
    });
    expect(tagPage.items.map((item) => item.id)).toEqual(["ITEM000000001"]);

    // Reject invalid URL & invalid rating
    const badUrl = await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000001",
      payload: { profileId: "profile-1", sourceUrl: "javascript:alert(1)" },
    });
    expect(badUrl.statusCode).toBe(400);

    const badRating = await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000001",
      payload: { profileId: "profile-1", rating: 6 },
    });
    expect(badRating.statusCode).toBe(400);

    await app.close();
  });

  it("batch-updates tags, rating, annotation (replace & append), and source URL", async () => {
    const { app, db } = await createTestWorkspace([
      {
        id: "ITEM000000001",
        name: "A",
        ext: "png",
        tags: ["草稿", "保留"],
        folders: ["F1"],
        annotation: "第一行",
        url: "",
        star: 1,
        modificationTime: 1000,
      },
      {
        id: "ITEM000000002",
        name: "B",
        ext: "jpg",
        tags: ["草稿"],
        folders: ["F1"],
        annotation: "",
        url: "",
        star: 0,
        modificationTime: 1000,
      },
    ]);

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/items/batch-update",
      payload: {
        profileId: "profile-1",
        itemIds: ["ITEM000000001", "ITEM000000002"],
        addTags: ["精选"],
        removeTags: ["草稿"],
        rating: 5,
        annotation: "批量追加",
        annotationMode: "append",
        sourceUrl: "https://studio.example.com",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().updated).toBe(2);

    const item1 = db.getItem("ITEM000000001");
    const item2 = db.getItem("ITEM000000002");
    expect(item1).toMatchObject({ tags: ["保留", "精选"], rating: 5, star: true, annotation: "第一行\n批量追加", sourceUrl: "https://studio.example.com" });
    expect(item2).toMatchObject({ tags: ["精选"], rating: 5, star: true, annotation: "批量追加", sourceUrl: "https://studio.example.com" });

    await app.close();
  });

  it("persists a source archive and fills only missing fields in batch mode", async () => {
    const { app, db, libraryDir } = await createTestWorkspace([
      { id: "ITEM000000001", name: "A", ext: "png", url: "https://artstation.com/old", provenance: { author: "Existing", sourceType: "ArtStation", license: "仅个人参考", restrictions: "", collectedAt: "2025-01-02" }, tags: [], folders: ["F1"], star: 0 },
      { id: "ITEM000000002", name: "B", ext: "jpg", url: "", tags: [], folders: ["F1"], star: 0 },
    ]);
    const res = await app.inject({ method: "POST", url: "/api/admin/items/batch-update", payload: {
      profileId: "profile-1", itemIds: ["ITEM000000001", "ITEM000000002"],
      sourceUrl: "https://www.behance.net/gallery/new", strategy: "fill",
      provenance: { author: "New author", sourceType: "Behance", license: "可商用", restrictions: "", collectedAt: "2026-12-23" },
    } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ updated: 1, skipped: 1 });
    expect(db.getItem("ITEM000000001")?.provenance).toMatchObject({ author: "Existing", sourceType: "ArtStation", license: "仅个人参考" });
    expect(db.getItem("ITEM000000001")?.sourceUrl).toBe("https://artstation.com/old");
    expect(db.getItem("ITEM000000002")?.provenance).toMatchObject({ author: "New author", license: "可商用" });
    expect(db.getItem("ITEM000000002")?.sourceUrl).toBe("https://www.behance.net/gallery/new");
    const persisted = JSON.parse(await readFile(join(libraryDir, "images", "ITEM000000002.info", "metadata.json"), "utf8")) as EagleItem;
    expect(persisted.provenance?.author).toBe("New author");
    const overwrite = await app.inject({ method: "POST", url: "/api/admin/items/batch-update", payload: {
      profileId: "profile-1", itemIds: ["ITEM000000001", "ITEM000000002", "MISSING"], strategy: "overwrite",
      sourceUrl: "", provenance: { author: "Studio", sourceType: "", license: "", restrictions: "", collectedAt: "" },
    } });
    expect(overwrite.json()).toMatchObject({ updated: 2, skipped: 0, failed: 1 });
    expect(db.getItem("ITEM000000001")).toMatchObject({ sourceUrl: "https://artstation.com/old",
      provenance: { author: "Studio", license: "仅个人参考", collectedAt: "2025-01-02" } });
    expect(db.getItem("ITEM000000002")?.provenance?.license).toBe("可商用");
    await app.close();
  });

  it("manages tag groups CRUD and global tag rename/delete", async () => {
    const { app, db, service } = await createTestWorkspace([
      {
        id: "ITEM000000001",
        name: "A",
        ext: "png",
        tags: ["立绘", "二次元"],
        folders: ["F1"],
        annotation: "",
        url: "",
        star: 0,
        modificationTime: 1000,
      },
      {
        id: "ITEM000000002",
        name: "B",
        ext: "png",
        tags: [],
        folders: ["F1"],
        annotation: "",
        url: "",
        star: 0,
        modificationTime: 1000,
      },
    ]);

    // Create tag group
    const createRes = await app.inject({
      method: "POST",
      url: "/api/admin/tag-groups",
      payload: { profileId: "profile-1", name: "风格", tags: ["立绘"], color: "purple" },
    });
    expect(createRes.statusCode).toBe(201);
    const createdGroups = createRes.json().groups as EagleTagGroup[];
    expect(createdGroups).toHaveLength(1);
    expect(createdGroups[0]).toMatchObject({ name: "风格", tags: ["立绘"], color: "purple" });
    const groupId = createdGroups[0]!.id;

    // Update tag group
    const updateRes = await app.inject({
      method: "PATCH",
      url: `/api/admin/tag-groups/${groupId}`,
      payload: { profileId: "profile-1", name: "绘画风格", tags: ["立绘", "二次元"], color: "blue" },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().groups[0]).toMatchObject({ name: "绘画风格", tags: ["立绘", "二次元"], color: "blue" });

    // Rename tag globally — updates item + syncs tag group!
    const renameRes = await app.inject({
      method: "POST",
      url: "/api/admin/tags/rename",
      payload: { profileId: "profile-1", from: "立绘", to: "角色立绘" },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().updated).toBe(1);
    expect(db.getItem("ITEM000000001")?.tags).toEqual(["角色立绘", "二次元"]);
    const groupsAfterRename = await service.readTagGroups();
    expect(groupsAfterRename[0]?.tags).toEqual(["角色立绘", "二次元"]);

    // Verify listTagsOverview counts
    const overview = db.listTagsOverview();
    expect(overview.totalTaggedItems).toBe(1);
    expect(overview.totalUntaggedItems).toBe(1);
    expect(overview.tags.map((entry) => entry.tag)).toContain("角色立绘");

    // Delete tag globally
    const deleteTagRes = await app.inject({
      method: "POST",
      url: "/api/admin/tags/delete",
      payload: { profileId: "profile-1", tag: "二次元" },
    });
    expect(deleteTagRes.statusCode).toBe(200);
    expect(db.getItem("ITEM000000001")?.tags).toEqual(["角色立绘"]);
    const groupsAfterDeleteTag = await service.readTagGroups();
    expect(groupsAfterDeleteTag[0]?.tags).toEqual(["角色立绘"]);

    // Delete tag group
    const deleteGroupRes = await app.inject({
      method: "DELETE",
      url: `/api/admin/tag-groups/${groupId}`,
      payload: { profileId: "profile-1" },
    });
    expect(deleteGroupRes.statusCode).toBe(200);
    expect(deleteGroupRes.json().groups).toEqual([]);

    await app.close();
  });

  it("uses Eagle /api/item/update when Eagle is running and guards tag group edits while Eagle is open", async () => {
    const receivedUpdates: unknown[] = [];
    let libraryPath = "";
    const eagleMock = createServer((req, res) => {
      if (req.url === "/api/library/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "success", data: { library: { path: libraryPath } } }));
        return;
      }
      if (req.url === "/api/item/update" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => { raw += String(chunk); });
        req.on("end", () => {
          receivedUpdates.push(JSON.parse(raw));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "success", data: { lastModified: 2000 } }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => eagleMock.listen(0, "127.0.0.1", resolve));
    const address = eagleMock.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const { app, db, libraryDir } = await createTestWorkspace([
        {
          id: "ITEM000000010",
          name: "OnlineItem",
          ext: "png",
          tags: [],
          folders: ["F1"],
          annotation: "",
          url: "",
          star: 0,
          modificationTime: 1000,
        },
      ], [], `http://127.0.0.1:${port}`);
      libraryPath = libraryDir;

      const res = await app.inject({
        method: "PATCH",
        url: "/api/admin/items/ITEM000000010",
        payload: {
          profileId: "profile-1",
          tags: ["在线标签"],
          rating: 3,
          annotation: "在线备注",
          sourceUrl: "https://eagle.cool",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(receivedUpdates).toEqual([{
        id: "ITEM000000010",
        tags: ["在线标签"],
        annotation: "在线备注",
        url: "https://eagle.cool",
        star: 3,
      }]);
      expect(db.getItem("ITEM000000010")).toMatchObject({ tags: ["在线标签"], rating: 3, star: true, annotation: "在线备注", sourceUrl: "https://eagle.cool" });

      // Tag group mutation must refuse while Eagle is running
      const groupRes = await app.inject({
        method: "POST",
        url: "/api/admin/tag-groups",
        payload: { profileId: "profile-1", name: "测试群组", tags: [] },
      });
      expect(groupRes.statusCode).toBe(422);
      expect(groupRes.json().error).toContain("请先关闭 Eagle");

      await app.close();
    } finally {
      await new Promise<void>((resolve) => eagleMock.close(() => resolve()));
    }
  });

  it("preserves fresher on-disk metadata when patching only one field (no stale DB clobbering)", async () => {
    const { app, db, libraryDir } = await createTestWorkspace([
      {
        id: "ITEM000000020",
        name: "ExternalEdit",
        ext: "png",
        tags: ["旧标签"],
        folders: ["F1"],
        annotation: "旧备注",
        url: "https://old.example.com",
        star: 1,
        modificationTime: 1000,
      },
    ]);

    // Simulate Eagle writing newer tags & annotation directly to disk before DB syncs
    const metaPath = join(libraryDir, "images", "ITEM000000020.info", "metadata.json");
    const externalItem = JSON.parse(await readFile(metaPath, "utf8")) as EagleItem;
    externalItem.tags = ["外部新标签"];
    externalItem.annotation = "外部新备注";
    externalItem.url = "https://fresh.example.com";
    await writeFile(metaPath, JSON.stringify(externalItem), "utf8");

    // Patch ONLY rating -> must keep external tags, annotation, and url intact!
    const res = await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000020",
      payload: { profileId: "profile-1", rating: 5 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      tags: ["外部新标签"],
      annotation: "外部新备注",
      sourceUrl: "https://fresh.example.com",
      rating: 5,
      star: true,
    });
    expect(db.getItem("ITEM000000020")).toMatchObject({
      tags: ["外部新标签"],
      annotation: "外部新备注",
      sourceUrl: "https://fresh.example.com",
      rating: 5,
    });

    await app.close();
  });

  it("enforces validation limits, auth guard (403), profileId mismatch (409), and rejects append overflow", async () => {
    const { app, libraryDir, db } = await createTestWorkspace([
      {
        id: "ITEM000000030",
        name: "ValidateMe",
        ext: "png",
        tags: ["A"],
        folders: ["F1"],
        annotation: "x".repeat(19_995),
        url: "",
        star: 0,
        modificationTime: 1000,
      },
    ]);

    // Non-integer rating (1.5)
    expect((await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "profile-1", rating: 1.5 },
    })).statusCode).toBe(400);

    // Tag with newline
    expect((await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "profile-1", tags: ["bad\ntag"] },
    })).statusCode).toBe(400);

    // >200 tags per item
    expect((await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "profile-1", tags: Array.from({ length: 201 }, (_, idx) => `tag-${idx}`) },
    })).statusCode).toBe(400);

    // >20000 char annotation
    expect((await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "profile-1", annotation: "a".repeat(20_001) },
    })).statusCode).toBe(400);

    // Append overflow (>20000 chars) rejected instead of silently sliced
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/items/batch-update",
      payload: {
        profileId: "profile-1",
        itemIds: ["ITEM000000030"],
        annotation: "overflow-text",
        annotationMode: "append",
      },
    })).statusCode).toBe(422);

    // >500 batch items rejected
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/items/batch-update",
      payload: {
        profileId: "profile-1",
        itemIds: Array.from({ length: 501 }, (_, idx) => `ID${String(idx).padStart(8, "0")}`),
        rating: 3,
      },
    })).statusCode).toBe(400);

    // profileId mismatch -> 409
    expect((await app.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "other-profile", rating: 2 },
    })).statusCode).toBe(409);

    // Non-admin route guard -> 403
    const deniedApp = Fastify();
    const deniedService = new ImportService(await refusedUrl(), () => libraryDir, join(libraryDir, "..", "data"), () => "profile-1");
    registerImportRoutes(deniedApp, async (_req, reply) => {
      await reply.code(403).send({ error: "仅管理员可操作" });
      return false;
    }, deniedService, () => "profile-1", db);
    await deniedApp.ready();
    expect((await deniedApp.inject({
      method: "PATCH",
      url: "/api/admin/items/ITEM000000030",
      payload: { profileId: "profile-1", rating: 3 },
    })).statusCode).toBe(403);
    await deniedApp.close();

    await app.close();
  });

  it("rolls back offline item metadata and mtime.json when a mid-batch write aborts", async () => {
    const { libraryDir } = await createTestWorkspace([
      { id: "ITEM000000041", name: "One", ext: "png", tags: ["orig1"], folders: ["F1"], annotation: "", url: "", star: 1, modificationTime: 1000 },
      { id: "ITEM000000042", name: "Two", ext: "png", tags: ["orig2"], folders: ["F1"], annotation: "", url: "", star: 2, modificationTime: 1000 },
    ]);
    const originalMtime = await readFile(join(libraryDir, "mtime.json"), "utf8");

    let activeChecks = 0;
    await expect(updateItemsMetadataOffline(
      libraryDir,
      [
        { id: "ITEM000000041", rating: 5, tags: ["mutated1"] },
        { id: "ITEM000000042", rating: 5, tags: ["mutated2"] },
      ],
      () => {
        activeChecks += 1;
        // Abort right before writing the 2nd item (after 1st item was already written to disk!)
        if (activeChecks === 4) throw new Error("活动库已切换，未继续保存");
      },
    )).rejects.toThrow("活动库已切换");

    // 1st item must have been rolled back to its original metadata!
    const item1After = JSON.parse(await readFile(join(libraryDir, "images", "ITEM000000041.info", "metadata.json"), "utf8")) as EagleItem;
    expect(item1After.tags).toEqual(["orig1"]);
    expect(item1After.star).toBe(1);
    expect(await readFile(join(libraryDir, "mtime.json"), "utf8")).toBe(originalMtime);
  });

  it("syncs succeeded items to DB and returns HTTP 207 partial state when Eagle online batch partially fails", async () => {
    let libraryPath = "";
    let callCount = 0;
    const eagleMock = createServer((req, res) => {
      if (req.url === "/api/library/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "success", data: { library: { path: libraryPath } } }));
        return;
      }
      if (req.url === "/api/item/update" && req.method === "POST") {
        callCount += 1;
        res.writeHead(callCount === 1 ? 200 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify(callCount === 1 ? { status: "success", data: { lastModified: 3000 } } : { status: "error" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => eagleMock.listen(0, "127.0.0.1", resolve));
    const address = eagleMock.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const { app, db, libraryDir } = await createTestWorkspace([
        { id: "ITEM000000051", name: "First", ext: "png", tags: ["old"], folders: ["F1"], annotation: "", url: "", star: 0, modificationTime: 1000 },
        { id: "ITEM000000052", name: "Second", ext: "png", tags: ["old"], folders: ["F1"], annotation: "", url: "", star: 0, modificationTime: 1000 },
      ], [], `http://127.0.0.1:${port}`);
      libraryPath = libraryDir;

      const res = await app.inject({
        method: "POST",
        url: "/api/admin/items/batch-update",
        payload: {
          profileId: "profile-1",
          itemIds: ["ITEM000000051", "ITEM000000052"],
          rating: 4,
        },
      });
      expect(res.statusCode).toBe(207);
      const body = res.json();
      expect(body).toMatchObject({ ok: false, partial: true, updated: 1, failed: 1 });
      // Succeeded item is synced in DB while failed item stays unchanged
      expect(db.getItem("ITEM000000051")?.rating).toBe(4);
      expect(db.getItem("ITEM000000052")?.rating).toBe(0);

      // Online tag rename reports tagGroupsSynced: false when Eagle is running
      callCount = 0;
      const renameRes = await app.inject({
        method: "POST",
        url: "/api/admin/tags/rename",
        payload: { profileId: "profile-1", from: "OLD", to: "Renamed" },
      });
      // First item succeeds, second fails -> 207 partial with tagGroupsSynced: false
      expect(renameRes.statusCode).toBe(207);
      expect(renameRes.json()).toMatchObject({ partial: true, updated: 1, failed: 1, tagGroupsSynced: false });
      expect(db.getItem("ITEM000000051")?.tags).toEqual(["Renamed"]);

      await app.close();
    } finally {
      await new Promise<void>((resolve) => eagleMock.close(() => resolve()));
    }
  });

  it("isolates listTagsOverview by folder scope for share/guest sessions", async () => {
    const { db, app } = await createTestWorkspace([
      { id: "ITEM000000061", name: "InScope", ext: "png", tags: ["公开标签"], folders: ["F1"], annotation: "", url: "", star: 0, modificationTime: 1000 },
      { id: "ITEM000000062", name: "OutOfScope", ext: "png", tags: ["私密标签"], folders: [], annotation: "", url: "", star: 0, modificationTime: 1000 },
    ]);

    const scoped = db.listTagsOverview("F1");
    expect(scoped.tags.map((entry) => entry.tag)).toEqual(["公开标签"]);
    expect(scoped.totalTaggedItems).toBe(1);
    expect(scoped.totalUntaggedItems).toBe(0);

    await app.close();
  });
});
