import { randomInt } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { EagleIndexer } from "../src/server/indexer.js";
import { ImportService } from "../src/server/import-service.js";
import type { TrashJobSnapshot } from "../src/server/trash-job-manager.js";

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForTrashJob(app: FastifyInstance, timeoutMs = 15_000): Promise<TrashJobSnapshot> {
  const startedAt = Date.now();
  while (true) {
    const res = await app.inject({ method: "GET", url: "/api/admin/trash/status" });
    expect(res.statusCode).toBe(200);
    const { job } = res.json() as { job: TrashJobSnapshot };
    if (job.status === "completed" || job.status === "stopped" || job.status === "failed") {
      return job;
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for Eagle trash job; last status=${JSON.stringify(job)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
import { registerImportRoutes } from "../src/server/import-routes.js";
import { Readable } from "node:stream";
import { readNote } from "../src/server/notes.js";
import { saveEagleNote, deleteFolderOffline, moveFolderOffline, moveItemsOffline, writeItemOffline, writeItemsOffline } from "../src/server/offline-import.js";

vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal<typeof fs>() }));
const roots: string[] = [];

// Windows can assign ports such as 10080 that the Fetch standard blocks.
async function listenForFetch(server: ReturnType<typeof createServer>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), "127.0.0.1");
      await once(server, "listening");
      return;
    } catch (error) {
      if (attempt >= 9 || !(error instanceof Error) || !("code" in error) ||
          (error.code !== "EADDRINUSE" && error.code !== "EACCES")) throw error;
    }
  }
}

async function refusedUrl(): Promise<string> {
  const server = createServer();
  await listenForFetch(server);
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function testLibrary(): Promise<{ root: string; databasePath: string; dataDir: string }> {
  const root = join(tmpdir(), `raven-library-${Date.now()}-${Math.random()}`);
  roots.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(root, "images", "ITEM100.info"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(root, "metadata.json"), JSON.stringify({ folders: [{ id: "FOLDER01", name: "Existing", children: [] }] }));
  await writeFile(join(root, "mtime.json"), JSON.stringify({ all: 1, ITEM100: 100 }));
  await writeFile(join(root, "images", "ITEM100.info", "metadata.json"), JSON.stringify({
    id: "ITEM100", name: "existing", ext: "png", size: 4, folders: ["FOLDER01"], modificationTime: 100,
  }));
  await writeFile(join(root, "images", "ITEM100.info", "existing.png"), Buffer.from("base"));
  return { root, databasePath: join(dataDir, "viewer.sqlite"), dataDir };
}

describe("offline import", () => {
  it("rolls back an offline note and its metadata when publishing mtime fails", async () => {
    const { root } = await testLibrary();
    const dir = join(root, "images", "ITEM100.info");
    const path = join(dir, "existing.txt");
    const metadata = join(dir, "metadata.json");
    const before = JSON.stringify({ id: "ITEM100", name: "existing", ext: "txt", size: 3, modificationTime: 100 });
    await writeFile(metadata, before);
    await writeFile(path, "old");
    const { version } = await readNote(path);
    const rename = fs.rename;
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("mtime.json")) throw new Error("busy");
      return rename(from, to);
    });
    const save = () => saveEagleNote(root, "ITEM100", version, Buffer.from("replacement"), async () => false);
    try { await expect(save()).rejects.toThrow("busy"); }
    finally { failure.mockRestore(); }
    expect(await readFile(path, "utf8")).toBe("old");
    expect(await readFile(metadata, "utf8")).toBe(before);
    await save();
    expect(await readFile(path, "utf8")).toBe("replacement");
  });

  it("guards folder rename and validates its profile and fields", async () => {
    const fixture = await testLibrary();
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "profile");
    const db = new ViewerDatabase(fixture.databasePath);
    const app = Fastify({ logger: false });
    let authorized = false;
    registerImportRoutes(app, async (_request, reply) => {
      if (authorized) return true;
      await reply.code(403).send({ error: "forbidden" });
      return false;
    }, service, () => "profile", db);
    try {
      const payload = { folderId: "FOLDER01", name: "Renamed", profileId: "profile" };
      expect((await app.inject({ method: "POST", url: "/api/admin/folders/rename", payload })).statusCode).toBe(403);
      authorized = true;
      expect((await app.inject({ method: "POST", url: "/api/admin/folders/rename", payload: { ...payload, profileId: "stale" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: "/api/admin/folders/rename", payload: { ...payload, folderId: "!" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/admin/folders/rename", payload: { ...payload, name: "  " } })).statusCode).toBe(400);
      const response = await app.inject({ method: "POST", url: "/api/admin/folders/rename", payload });
      expect(response.statusCode).toBe(200);
      const metadata = JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8")) as { folders: Array<{ name: string }> };
      expect(metadata.folders[0]?.name).toBe("Renamed");
      const create = { method: "POST", url: "/api/folders", payload: { parentId: "FOLDER01", name: "Child", profileId: "profile" } } as const;
      const created = await app.inject(create);
      expect(created.statusCode).toBe(201);
      const saved = JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8"));
      expect(saved.folders[0].children).toContainEqual(expect.objectContaining({id: created.json().id, name: "Child"}));
      expect((await app.inject(create)).statusCode).toBe(422);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("deletes a nested folder subtree while retaining originals and unrelated memberships", async () => {
    const fixture = await testLibrary();
    await writeFile(join(fixture.root, "metadata.json"), JSON.stringify({ folders: [
      { id: "PARENT", name: "Parent", children: [{ id: "FOLDER01", name: "Delete", children: [{ id: "CHILD", name: "Child" }] }] },
      { id: "KEEP", name: "Keep" },
    ] }));
    const itemPath = join(fixture.root, "images", "ITEM100.info", "metadata.json");
    const item = JSON.parse(await readFile(itemPath, "utf8"));
    await writeFile(itemPath, JSON.stringify({ ...item, folders: ["FOLDER01", "CHILD", "KEEP"] }));
    const originalModificationTime = item.modificationTime;
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "profile");
    await expect(service.deleteFolder("FOLDER01", "stale")).rejects.toThrow("活动库已切换");
    await service.deleteFolder("FOLDER01", "profile");
    expect(JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8")).folders).toEqual([
      { id: "PARENT", name: "Parent", children: [] }, { id: "KEEP", name: "Keep", children: [] },
    ]);
    const updatedItem = JSON.parse(await readFile(itemPath, "utf8"));
    expect(updatedItem.folders).toEqual(["KEEP"]);
    expect(updatedItem.modificationTime).toBe(originalModificationTime);
    expect(await readFile(join(fixture.root, "images", "ITEM100.info", "existing.png"), "utf8")).toBe("base");
    const mtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8"));
    expect(mtime.all).toBe(1);
    expect(mtime.ITEM100).toBeGreaterThan(100);
    await expect(service.deleteFolder("FOLDER01", "profile")).rejects.toThrow("已不存在");
  });

  it("deletes a folder even when an unrelated item metadata file is damaged", async () => {
    const fixture = await testLibrary();
    const damagedDirectory = join(fixture.root, "images", "BROKEN01.info");
    await mkdir(damagedDirectory, { recursive: true });
    await writeFile(join(damagedDirectory, "metadata.json"), "{ damaged");

    await deleteFolderOffline(fixture.root, "FOLDER01", async () => {});

    expect(JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8")).folders).toEqual([]);
    expect(await readFile(join(damagedDirectory, "metadata.json"), "utf8")).toBe("{ damaged");
  });

  it("rolls back memberships if the final folder deletion check fails", async () => {
    const fixture = await testLibrary();
    const itemPath = join(fixture.root, "images", "ITEM100.info", "metadata.json");
    const original = JSON.parse(await readFile(itemPath, "utf8"));
    let checks = 0;
    await expect(deleteFolderOffline(fixture.root, "FOLDER01", async () => {
      if (++checks === 3) throw new Error("活动库已切换");
    })).rejects.toThrow("活动库已切换");
    expect(JSON.parse(await readFile(itemPath, "utf8"))).toEqual(original);
    expect(JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8"))).toEqual({ all: 1, ITEM100: 100 });
    expect(JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8")).folders[0].id).toBe("FOLDER01");
  });

  it("rejects null library and invalid mtime metadata with validation errors", async () => {
    const fixture = await testLibrary();
    const metadataPath = join(fixture.root, "metadata.json");
    const mtimePath = join(fixture.root, "mtime.json");
    const libraryMetadata = await readFile(metadataPath, "utf8");
    await writeFile(metadataPath, "null");
    await expect(deleteFolderOffline(fixture.root, "FOLDER01", async () => {})).rejects.toThrow("素材库元数据无法读取");
    await writeFile(metadataPath, libraryMetadata);
    await writeFile(mtimePath, "[]");
    await expect(deleteFolderOffline(fixture.root, "FOLDER01", async () => {})).rejects.toThrow("素材库元数据无法读取");
    await unlink(mtimePath);
    await expect(deleteFolderOffline(fixture.root, "FOLDER01", async () => {})).rejects.toThrow("素材库元数据无法读取");
  });

  it("moves item memberships while keeping unrelated folders and the item timestamp", async () => {
    const fixture = await testLibrary();
    await writeFile(join(fixture.root, "metadata.json"), JSON.stringify({ folders: [
      { id: "FOLDER01", name: "Source", children: [] },
      { id: "TARGET", name: "Target", children: [] },
      { id: "OTHER", name: "Other", children: [] },
    ] }));
    const itemPath = join(fixture.root, "images", "ITEM100.info", "metadata.json");
    const item = JSON.parse(await readFile(itemPath, "utf8"));
    await writeFile(itemPath, JSON.stringify({ ...item, folders: ["FOLDER01", "OTHER"] }));
    const originalModificationTime = item.modificationTime;

    const result = await moveItemsOffline(
      { libraryRoot: fixture.root, itemIds: ["ITEM100"], sourceFolderId: "FOLDER01", targetFolderId: "TARGET" },
      async () => {},
    );

    expect(result.moved).toBe(1);
    const moved = JSON.parse(await readFile(itemPath, "utf8"));
    expect(moved.folders).toEqual(["OTHER", "TARGET"]);
    expect(moved.modificationTime).toBe(originalModificationTime);
    const mtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8"));
    expect(mtime.all).toBe(1);
    expect(mtime.ITEM100).toBeGreaterThan(100);
  });

  it("rejects items that are missing or no longer in the source folder", async () => {
    const fixture = await testLibrary();
    await writeFile(join(fixture.root, "metadata.json"), JSON.stringify({ folders: [
      { id: "FOLDER01", name: "Source", children: [] },
      { id: "TARGET", name: "Target", children: [] },
    ] }));
    await expect(moveItemsOffline(
      { libraryRoot: fixture.root, itemIds: ["ITEM100"], sourceFolderId: "TARGET", targetFolderId: "FOLDER01" },
      async () => {},
    )).rejects.toThrow("不在来源文件夹");
    await expect(moveItemsOffline(
      { libraryRoot: fixture.root, itemIds: ["MISSING1"], sourceFolderId: "FOLDER01", targetFolderId: "TARGET" },
      async () => {},
    )).rejects.toThrow("素材已不存在");
    await expect(moveItemsOffline(
      { libraryRoot: fixture.root, itemIds: ["ITEM100"], sourceFolderId: "FOLDER01", targetFolderId: "GONE" },
      async () => {},
    )).rejects.toThrow("目标文件夹已不存在");
    expect(JSON.parse(await readFile(join(fixture.root, "images", "ITEM100.info", "metadata.json"), "utf8")).folders).toEqual(["FOLDER01"]);
  });

  it("rolls item memberships back when the final write check fails", async () => {
    const fixture = await testLibrary();
    await writeFile(join(fixture.root, "metadata.json"), JSON.stringify({ folders: [
      { id: "FOLDER01", name: "Source", children: [] },
      { id: "TARGET", name: "Target", children: [] },
    ] }));
    const itemPath = join(fixture.root, "images", "ITEM100.info", "metadata.json");
    const original = JSON.parse(await readFile(itemPath, "utf8"));
    let checks = 0;
    await expect(moveItemsOffline(
      { libraryRoot: fixture.root, itemIds: ["ITEM100"], sourceFolderId: "FOLDER01", targetFolderId: "TARGET" },
      async () => { if (++checks === 2) throw new Error("活动库已切换"); },
    )).rejects.toThrow("活动库已切换");
    expect(JSON.parse(await readFile(itemPath, "utf8"))).toEqual(original);
    expect(JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8"))).toEqual({ all: 1, ITEM100: 100 });
  });

  it("reparents a folder subtree and refuses self or descendant targets", async () => {
    const fixture = await testLibrary();
    const metadataPath = join(fixture.root, "metadata.json");
    await writeFile(metadataPath, JSON.stringify({ folders: [
      { id: "MOVE", name: "Move", children: [{ id: "CHILD", name: "Child", children: [] }] },
      { id: "TARGET", name: "Target", children: [] },
    ] }));

    await expect(moveFolderOffline(
      { libraryRoot: fixture.root, folderId: "MOVE", targetParentId: "CHILD" },
      async () => {},
    )).rejects.toThrow("子文件夹");
    await expect(moveFolderOffline(
      { libraryRoot: fixture.root, folderId: "MOVE", targetParentId: "MOVE" },
      async () => {},
    )).rejects.toThrow("自身");

    await moveFolderOffline({ libraryRoot: fixture.root, folderId: "MOVE", targetParentId: "TARGET" }, async () => {});
    let folders = JSON.parse(await readFile(metadataPath, "utf8")).folders;
    expect(folders).toHaveLength(1);
    expect(folders[0].id).toBe("TARGET");
    expect(folders[0].children).toHaveLength(1);
    expect(folders[0].children[0].id).toBe("MOVE");
    expect(folders[0].children[0].children[0].id).toBe("CHILD");

    await moveFolderOffline({ libraryRoot: fixture.root, folderId: "MOVE", targetParentId: null }, async () => {});
    folders = JSON.parse(await readFile(metadataPath, "utf8")).folders;
    expect(folders.map((folder: { id: string }) => folder.id)).toEqual(["TARGET", "MOVE"]);
    expect(folders[1].children[0].id).toBe("CHILD");
  });

  it("refuses moves while Eagle is online and gates the move routes by admin and profile", async () => {
    const fixture = await testLibrary();
    await writeFile(join(fixture.root, "metadata.json"), JSON.stringify({ folders: [
      { id: "FOLDER01", name: "Source", children: [] },
      { id: "TARGET", name: "Target", children: [] },
    ] }));
    const server = createServer((_request, response) => { response.writeHead(200); response.end("{}"); });
    await listenForFetch(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const service = new ImportService(`http://127.0.0.1:${address.port}`, () => fixture.root, fixture.dataDir, () => "profile");
    const app = Fastify();
    registerImportRoutes(app, async (request, reply) => {
      if (request.headers["x-raven-admin"] === "1") return true;
      reply.code(403).send({ error: "Forbidden" });
      return false;
    }, service, () => "profile", { getFolderById: () => null, markDeletedMany: () => {} });
    try {
      const itemMove = { method: "POST", url: "/api/admin/items/move", payload: { itemIds: ["ITEM100"], sourceFolderId: "FOLDER01", targetFolderId: "TARGET", profileId: "profile" } } satisfies Parameters<typeof app.inject>[0];
      expect((await app.inject(itemMove)).statusCode).toBe(403);
      expect((await app.inject({ ...itemMove, headers: { "x-raven-admin": "1" }, payload: { ...itemMove.payload, profileId: "stale" } })).statusCode).toBe(409);
      expect((await app.inject({ ...itemMove, headers: { "x-raven-admin": "1" }, payload: { ...itemMove.payload, sourceFolderId: "TARGET" } })).statusCode).toBe(400);
      const blockedItem = await app.inject({ ...itemMove, headers: { "x-raven-admin": "1" } });
      expect(blockedItem.statusCode).toBe(422);
      expect(blockedItem.json().error).toContain("请先关闭 Eagle");

      const folderMove = { method: "POST", url: "/api/admin/folders/move", payload: { folderId: "FOLDER01", targetParentId: "TARGET", profileId: "profile" } } satisfies Parameters<typeof app.inject>[0];
      const blockedFolder = await app.inject({ ...folderMove, headers: { "x-raven-admin": "1" } });
      expect(blockedFolder.statusCode).toBe(422);
      expect(blockedFolder.json().error).toContain("请先关闭 Eagle");
      expect(JSON.parse(await readFile(join(fixture.root, "images", "ITEM100.info", "metadata.json"), "utf8")).folders).toEqual(["FOLDER01"]);
    } finally {
      await app.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("refuses folder deletion while Eagle is online and gates the route by admin and profile", async () => {
    const fixture = await testLibrary();
    const server = createServer((_request, response) => { response.writeHead(200); response.end("{}"); });
    await listenForFetch(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const service = new ImportService(`http://127.0.0.1:${address.port}`, () => fixture.root, fixture.dataDir, () => "profile");
    const app = Fastify();
    registerImportRoutes(app, async (request, reply) => {
      if (request.headers["x-raven-admin"] === "1") return true;
      reply.code(403).send({ error: "Forbidden" });
      return false;
    }, service, () => "profile", { getFolderById: () => null, markDeletedMany: () => {} });
    try {
      const request = { method: "POST", url: "/api/admin/folders/delete", payload: { folderId: "FOLDER01", profileId: "profile" } } satisfies Parameters<typeof app.inject>[0];
      expect((await app.inject(request)).statusCode).toBe(403);
      expect((await app.inject({ ...request, headers: { "x-raven-admin": "1" }, payload: { folderId: "FOLDER01", profileId: "stale" } })).statusCode).toBe(409);
      const result = await app.inject({ ...request, headers: { "x-raven-admin": "1" } });
      expect(result.statusCode).toBe(422);
      expect(result.json().error).toContain("请先关闭 Eagle");
      expect(JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8")).folders).toHaveLength(1);
    } finally {
      await app.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("soft-deletes selected items offline without removing originals and refuses stale profiles", async () => {
    const fixture = await testLibrary();
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "current-profile");
    await expect(service.moveItemsToTrash(["ITEM100"], "old-profile")).rejects.toThrow("活动库已切换");
    const metadataPath = join(fixture.root, "images", "ITEM100.info", "metadata.json");
    expect(JSON.parse(await readFile(metadataPath, "utf8")).isDeleted).not.toBe(true);
    await service.moveItemsToTrash(["ITEM100"], "current-profile");
    expect(JSON.parse(await readFile(metadataPath, "utf8")).isDeleted).toBe(true);
    expect(await readFile(join(fixture.root, "images", "ITEM100.info", "existing.png"), "utf8")).toBe("base");
    expect(JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8")).ITEM100).toBeGreaterThan(100);
  });

  it("rejects unsafe paths at the offline writer boundary", async () => {
    const fixture = await testLibrary();
    const stagedFile = join(fixture.dataDir, "unsafe.png");
    await writeFile(stagedFile, Buffer.from("image"));

    await expect(writeItemOffline({
      libraryRoot: fixture.root,
      stagingPath: stagedFile,
      relativePath: "../escape.png",
      targetFolderId: null,
    })).rejects.toThrow("相对路径不合法");
  });

  it("does not poison the cached mtime index when a batch fails before publishing", async () => {
    const fixture = await testLibrary();
    const first = join(fixture.dataDir, "first.png");
    const broken = join(fixture.dataDir, "missing.png");
    const last = join(fixture.dataDir, "last.png");
    await writeFile(first, Buffer.from("first"));
    await writeFile(last, Buffer.from("last"));
    await writeItemOffline({ libraryRoot: fixture.root, stagingPath: first, relativePath: "first.png", targetFolderId: null });
    const batchFirst = join(fixture.dataDir, "batch-first.png");
    await writeFile(batchFirst, Buffer.from("batch-first"));

    await expect(writeItemsOffline([
      { libraryRoot: fixture.root, stagingPath: batchFirst, relativePath: "ghost.png", targetFolderId: null },
      { libraryRoot: fixture.root, stagingPath: broken, relativePath: "missing.png", targetFolderId: null },
    ])).rejects.toThrow();

    await writeItemOffline({ libraryRoot: fixture.root, stagingPath: last, relativePath: "last.png", targetFolderId: null });
    const mtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8")) as Record<string, number>;
    expect(mtime.all).toBe(3);
    expect(Object.keys(mtime)).toHaveLength(4);
  });

  it("imports media directly to library when Eagle API refuses connection", async () => {
    const fixture = await testLibrary();
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    const apiUrl = (await refusedUrl()).replace("127.0.0.1", "localhost");
    const indexer = new EagleIndexer(db, apiUrl, fixture.root, app.log);
    const importService = new ImportService(
      apiUrl,
      () => fixture.root,
      fixture.dataDir,
      () => "test-profile",
    );

    const requireAdmin = async () => true;
    registerImportRoutes(app, requireAdmin, importService, () => "test-profile", db);
    let restartedIndexer: EagleIndexer | null = null;

    try {
      await indexer.start();

      // Create batch
      const batchResponse = await app.inject({
        method: "POST",
        url: "/api/admin/import/batch",
        payload: { profileId: "test-profile", folderId: "FOLDER01" },
      });
      expect(batchResponse.statusCode).toBe(201);
      const { batchId } = batchResponse.json();

      // Upload a test image
      const imageData = Buffer.from("fake-image-data");
      const uploadResponse = await app.inject({
        method: "POST",
        url: `/api/admin/import/batch/${batchId}/file`,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(imageData.length),
          "x-import-name": encodeURIComponent("test.png"),
          "x-import-source-url": encodeURIComponent("https://example.org/test.png"),
          "x-import-relative-path": encodeURIComponent("test.png"),
        },
        payload: Readable.from([imageData]),
      });

      if (uploadResponse.statusCode !== 200) {
        console.error("Upload failed with status:", uploadResponse.statusCode);
        console.error("Response body:", uploadResponse.json());
      }
      expect(uploadResponse.statusCode).toBe(200);
      expect(uploadResponse.json()).toMatchObject({ outcome: "staged" });

      const completeResponse = await app.inject({ method: "POST", url: `/api/admin/import/batch/${batchId}/complete` });
      expect(completeResponse.statusCode).toBe(200);

      // Verify item was written to library
      const metadata = JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8"));
      expect(metadata.folders).toHaveLength(1);

      const imagesDir = join(fixture.root, "images");
      const entries = await readdir(imagesDir);
      const itemDirs = entries.filter((entry) => entry.endsWith(".info"));
      expect(itemDirs).toHaveLength(2);
      const itemMetadatas = await Promise.all(itemDirs.map(async (directory) => JSON.parse(await readFile(join(imagesDir, directory, "metadata.json"), "utf8"))));
      const itemMetadata = itemMetadatas.find((item) => item.name === "test");
      expect(itemMetadata).toBeDefined();
      expect(itemMetadata.url).toBe("https://example.org/test.png");
      expect(completeResponse.json().itemIds).toEqual([itemMetadata.id]);
      expect(itemMetadata.name).toBe("test");
      expect(itemMetadata.ext).toBe("png");
      expect(itemMetadata.folders).toEqual(["FOLDER01"]);

      const originalFile = await readFile(join(imagesDir, `${itemMetadata.id}.info`, "test.png"));
      expect(originalFile.equals(imageData)).toBe(true);

      await indexer.stop();
      restartedIndexer = new EagleIndexer(db, apiUrl, fixture.root, app.log);
      await restartedIndexer.start();
      await waitFor(() => restartedIndexer?.getStatus().phase === "ready");
      const item = db.getItem(itemMetadata.id);
      expect(item?.name).toBe("test");
    } finally {
      await restartedIndexer?.stop();
      if (!restartedIndexer) await indexer.stop();
      db.close();
      await app.close();
    }
  });

  it("imports nested folder structure and preserves PSD bytes in offline mode", async () => {
    const fixture = await testLibrary();
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    const apiUrl = await refusedUrl();
    let indexer = new EagleIndexer(db, apiUrl, fixture.root, app.log);
    const importService = new ImportService(
      apiUrl,
      () => fixture.root,
      fixture.dataDir,
      () => "test-profile",
    );

    const requireAdmin = async () => true;
    registerImportRoutes(app, requireAdmin, importService, () => "test-profile", db);

    try {
      await indexer.start();

      const batchResponse = await app.inject({
        method: "POST",
        url: "/api/admin/import/batch",
        payload: { profileId: "test-profile", folderId: null },
      });
      const { batchId } = batchResponse.json();

      // Upload PSD with nested folder path
      const psdData = Buffer.from("fake-psd-binary-data-with-layers");
      const uploadResponse = await app.inject({
        method: "POST",
        url: `/api/admin/import/batch/${batchId}/file`,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(psdData.length),
          "x-import-name": encodeURIComponent("artwork.psd"),
          "x-import-relative-path": encodeURIComponent("参考/角色/artwork.psd"),
        },
        payload: Readable.from([psdData]),
      });

      expect(uploadResponse.statusCode).toBe(200);
      expect(uploadResponse.json()).toMatchObject({ outcome: "staged" });

      // Reproduce the reported boundary: every item after the first must stay in the same batch.
      for (let index = 2; index <= 30; index++) {
        const data = Buffer.from(`image-${index}`);
        const response = await app.inject({
          method: "POST",
          url: `/api/admin/import/batch/${batchId}/file`,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(data.length),
            "x-import-name": encodeURIComponent(`artwork-${index}.psd`),
            "x-import-relative-path": encodeURIComponent(`参考/角色/artwork-${index}.psd`),
          },
          payload: Readable.from([data]),
        });
        expect(response.statusCode, `upload ${index}: ${response.body}`).toBe(200);
        expect(response.json()).toMatchObject({ outcome: "staged" });
      }
      expect(importService.hasBatch(batchId)).toBe(true);

      const completeResponse = await app.inject({ method: "POST", url: `/api/admin/import/batch/${batchId}/complete` });
      expect(completeResponse.statusCode).toBe(200);

      // Verify folder structure
      const metadata = JSON.parse(await readFile(join(fixture.root, "metadata.json"), "utf8"));
      const referenceFolder = metadata.folders.find((folder: { name: string }) => folder.name === "参考");
      expect(referenceFolder).toBeDefined();
      expect(referenceFolder.children).toHaveLength(1);
      expect(referenceFolder.children[0].name).toBe("角色");
      expect(metadata.modificationTime).toBeGreaterThan(0);

      // Verify PSD bytes preserved
      const imagesDir = join(fixture.root, "images");
      const entries = await readdir(imagesDir);
      const itemDirs = entries.filter((entry) => entry.endsWith(".info"));
      expect(itemDirs).toHaveLength(31);
      const importedDir = await Promise.all(itemDirs.map(async (directory) => ({
        directory,
        metadata: JSON.parse(await readFile(join(imagesDir, directory, "metadata.json"), "utf8")),
      }))).then((items) => items.find((item) => item.metadata.name === "artwork"));
      expect(importedDir).toBeDefined();
      const itemDir = join(imagesDir, importedDir!.directory);

      const psdFile = await readFile(join(itemDir, "artwork.psd"));
      expect(psdFile.equals(psdData)).toBe(true);

      const itemMetadata = importedDir!.metadata;
      expect(itemMetadata.folders).toEqual([referenceFolder.children[0].id]);
      expect(itemMetadata.lastModified).toBeGreaterThan(0);
      expect(itemMetadata.url).toBe("");
      expect(itemMetadata.annotation).toBe("");
      await indexer.stop();
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      indexer = new EagleIndexer(db, apiUrl, fixture.root, app.log);
      await indexer.start();
      await waitFor(() => indexer.getStatus().phase === "ready");
      expect(db.getItem(itemMetadata.id)?.folders).toContain(referenceFolder.children[0].id);
    } finally {
      await indexer.stop();
      db.close();
      await app.close();
    }
  });

  it("recovers the exact online collection ID without trusting a same-name item", async () => {
    const fixture = await testLibrary();
    let marker = "";
    const updates: unknown[] = [];
    const server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      if (request.url === "/api/library/info") return response.end(JSON.stringify({ status: "success", data: { library: { path: fixture.root } } }));
      if (request.url === "/api/item/addFromPath") marker = body.annotation;
      if (request.url?.startsWith("/api/item/list")) return response.end(JSON.stringify({ status: "success", data: [
        { id: "OLD", name: "sea", annotation: "other" }, { id: "NEW", name: "sea", annotation: marker },
      ] }));
      if (request.url === "/api/item/update") updates.push(body);
      response.end(JSON.stringify({ status: "success" }));
    });
    await listenForFetch(server);
    const service = new ImportService("http://127.0.0.1:" + (server.address() as AddressInfo).port, () => fixture.root, fixture.dataDir, () => "test");
    const { batchId } = await service.createBatch("test", null);
    try {
      const result = await service.uploadFile(batchId, "sea.txt", "sea.txt", Readable.from([Buffer.from("test")]), 4, undefined, true);
      expect(result).toMatchObject({ outcome: "completed", itemId: "NEW" });
      expect(marker).toMatch(/^viewer/);
      expect(updates).toEqual([{ id: "NEW", annotation: "" }]);
    } finally {
      await service.cancelBatch(batchId);
      server.close();
    }
  });

  it("rechecks the active profile after creating a destination folder", async () => {
    const fixture = await testLibrary();
    let activeProfileId = "test-profile";
    let itemMutationCount = 0;
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/api/library/info")) {
        response.end(JSON.stringify({ status: "success", data: { library: { path: fixture.root } } }));
        return;
      }
      if (request.url?.startsWith("/api/folder/create")) {
        activeProfileId = "switched-profile";
        response.end(JSON.stringify({ status: "success", data: { id: "NEW_FOLDER" } }));
        return;
      }
      if (request.url?.startsWith("/api/folder/list")) {
        response.end(JSON.stringify({ status: "success", data: [] }));
        return;
      }
      if (request.url?.startsWith("/api/item/addFromPath")) itemMutationCount++;
      response.end(JSON.stringify({ status: "success", data: { id: "API_ITEM" } }));
    });

    await listenForFetch(server);
    const address = server.address() as AddressInfo;
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    const apiUrl = `http://127.0.0.1:${address.port}`;
    const importService = new ImportService(apiUrl, () => fixture.root, fixture.dataDir, () => activeProfileId);
    registerImportRoutes(app, async () => true, importService, () => activeProfileId, db);

    try {
      const batchResponse = await app.inject({
        method: "POST",
        url: "/api/admin/import/batch",
        payload: { profileId: "test-profile", folderId: null },
      });
      const { batchId } = batchResponse.json();
      const imageData = Buffer.from("image-data");
      const uploadResponse = await app.inject({
        method: "POST",
        url: `/api/admin/import/batch/${batchId}/file`,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(imageData.length),
          "x-import-name": encodeURIComponent("nested.png"),
          "x-import-relative-path": encodeURIComponent("new-folder/nested.png"),
        },
        payload: Readable.from([imageData]),
      });

      expect(uploadResponse.statusCode).toBe(422);
      expect(uploadResponse.json().error).toContain("活动库已切换");
      expect(itemMutationCount).toBe(0);
    } finally {
      db.close();
      await app.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("permanently deletes only explicitly selected trash entries in Eagle", async () => {
    const fixture = await testLibrary();
    const db = new ViewerDatabase(fixture.databasePath);
    const app = Fastify({ logger: false });
    try {
      for (const id of ["ITEM200", "ITEM300", "ITEM400"]) {
        const dir = join(fixture.root, "images", id + ".info");
        const item = { id, name: id, ext: "png", modificationTime: 200, isDeleted: true };
        await mkdir(dir);
        await writeFile(join(dir, "metadata.json"), JSON.stringify(item));
        db.upsertItems([item]);
      }
      await writeFile(join(fixture.root, "mtime.json"), JSON.stringify({ all: 4, ITEM100: 100, ITEM200: 200, ITEM300: 200, ITEM400: 200 }));
      const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "test-profile");
      registerImportRoutes(app, async () => true, service, () => "test-profile", db);
      const remove = (itemIds: string[], confirmation = "DELETE_SELECTED") => app.inject({
        method: "POST", url: "/api/admin/trash/empty", payload: { profileId: "test-profile", confirmation, itemIds },
      });
      expect((await remove([])).statusCode).toBe(400);
      expect((await remove(["ITEM200"], "EMPTY_TRASH")).statusCode).toBe(400);
      expect((await remove(["ITEM100", "ITEM200", "ITEM300"])).statusCode).toBe(202);
      expect(await waitForTrashJob(app)).toMatchObject({ status: "completed", kind: "delete-selected", succeeded: 2 });
      expect((await readdir(join(fixture.root, "images"))).sort()).toEqual(["ITEM100.info", "ITEM400.info"]);
      expect(db.countDeletedItems()).toBe(1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("restores trashed items and empties trash offline via admin routes, refusing when Eagle is running", async () => {
    const fixture = await testLibrary();
    await mkdir(join(fixture.root, "images", "ITEM200.info"), { recursive: true });
    await writeFile(join(fixture.root, "images", "ITEM200.info", "metadata.json"), JSON.stringify({
      id: "ITEM200", name: "trashed-two", ext: "png", size: 4, width: 2, height: 2,
      folders: ["F1"], tags: [], modificationTime: 200, isDeleted: true,
    }));
    await writeFile(join(fixture.root, "images", "ITEM200.info", "trashed-two.png"), Buffer.from("two2"));
    await mkdir(join(fixture.root, "images", "ITEM300.info"), { recursive: true });
    await writeFile(join(fixture.root, "images", "ITEM300.info", "metadata.json"), JSON.stringify({
      id: "ITEM300", name: "trashed-three", ext: "png", size: 4, width: 2, height: 2,
      folders: ["F1"], tags: [], modificationTime: 300, isDeleted: true,
    }));
    await writeFile(join(fixture.root, "images", "ITEM300.info", "trashed-three.png"), Buffer.from("thr3"));
    await writeFile(join(fixture.root, "mtime.json"), JSON.stringify({ all: 3, ITEM100: 100, ITEM200: 200, ITEM300: 300 }));

    // Refuse when Eagle API is running
    const eagleServer = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ status: "success", data: { library: { path: fixture.root } } }));
    });
    await listenForFetch(eagleServer);
    const eagleAddr = eagleServer.address() as AddressInfo;
    const runningService = new ImportService(`http://127.0.0.1:${eagleAddr.port}`, () => fixture.root, fixture.dataDir, () => "test-profile");
    try {
      await expect(runningService.restoreItems(["ITEM200"], "test-profile")).rejects.toThrow("请先关闭 Eagle");
      await expect(runningService.emptyTrash("test-profile")).rejects.toThrow("请先关闭 Eagle");
    } finally {
      await new Promise<void>((resolve, reject) => eagleServer.close((error) => error ? reject(error) : resolve()));
    }

    // Perform restore and empty trash offline through Fastify routes
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    db.replaceFolders([{ id: "F1", name: "测试", children: [] }]);
    db.upsertItems([
      { id: "ITEM100", name: "existing", ext: "png", size: 4, width: 2, height: 2, folders: ["F1"], modificationTime: 100, isDeleted: false },
      { id: "ITEM200", name: "trashed-two", ext: "png", size: 4, width: 2, height: 2, folders: ["F1"], modificationTime: 200, isDeleted: true },
      { id: "ITEM300", name: "trashed-three", ext: "png", size: 4, width: 2, height: 2, folders: ["F1"], modificationTime: 300, isDeleted: true },
    ]);
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "test-profile");
    registerImportRoutes(app, async () => true, service, () => "test-profile", db);
    try {
      // Restore ITEM200
      const restoreRes = await app.inject({
        method: "POST",
        url: "/api/admin/items/restore",
        payload: { itemIds: ["ITEM200"], profileId: "test-profile" },
      });
      expect(restoreRes.statusCode).toBe(202);
      const restoreJob = await waitForTrashJob(app);
      expect(restoreJob.status).toBe("completed");
      expect(restoreJob.kind).toBe("restore");
      expect(restoreJob.succeeded).toBe(1);
      expect(JSON.parse(await readFile(join(fixture.root, "images", "ITEM200.info", "metadata.json"), "utf8")).isDeleted).toBe(false);
      expect(db.getItem("ITEM200")?.isDeleted).toBe(false);
      expect(db.countDeletedItems()).toBe(1);

      // Empty trash requires explicit confirmation token
      const badConfirm = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        payload: { profileId: "test-profile", confirmation: "WRONG" },
      });
      expect(badConfirm.statusCode).toBe(400);

      // Empty trash permanently removes ITEM300 while preserving ITEM100 and restored ITEM200
      const emptyRes = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        payload: { profileId: "test-profile", confirmation: "EMPTY_TRASH" },
      });
      expect(emptyRes.statusCode).toBe(202);
      const emptyJob = await waitForTrashJob(app);
      expect(emptyJob.status).toBe("completed");
      expect(emptyJob.kind).toBe("empty-trash");
      expect(emptyJob.succeeded).toBe(1);
      const remainingDirs = (await readdir(join(fixture.root, "images"))).sort();
      expect(remainingDirs).toEqual(["ITEM100.info", "ITEM200.info"]);
      expect(db.countDeletedItems()).toBe(0);
      expect(db.getItem("ITEM300", true)).toBeNull();
      expect(db.countItems()).toBe(2);
      const updatedMtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8")) as Record<string, number>;
      expect(updatedMtime.ITEM300).toBeUndefined();
      expect(updatedMtime.all).toBe(2);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("enforces admin auth on trash routes, only purges disk-deleted IDs, and rolls back on failure", async () => {
    const fixture = await testLibrary();
    await mkdir(join(fixture.root, "images", "ITEM200.info"), { recursive: true });
    await writeFile(join(fixture.root, "images", "ITEM200.info", "metadata.json"), JSON.stringify({
      id: "ITEM200", name: "trashed-two", ext: "png", size: 4, width: 2, height: 2,
      folders: ["F1"], tags: [], modificationTime: 200, isDeleted: true,
    }));
    await writeFile(join(fixture.root, "images", "ITEM200.info", "trashed-two.png"), Buffer.from("two2"));
    // Malformed directory name should be ignored by emptyTrashOffline
    await mkdir(join(fixture.root, "images", "bad name!.info"), { recursive: true });
    await writeFile(join(fixture.root, "images", "bad name!.info", "metadata.json"), JSON.stringify({
      id: "bad name!", name: "bad", ext: "png", isDeleted: true,
    }));
    await writeFile(join(fixture.root, "mtime.json"), JSON.stringify({ all: 2, ITEM100: 100, ITEM200: 200 }));

    // 1. Non-admin access is rejected with 403
    const deniedApp = Fastify({ logger: false });
    const deniedDb = new ViewerDatabase(fixture.databasePath);
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "test-profile");
    registerImportRoutes(deniedApp, async (_req, reply) => { await reply.code(403).send({ error: "仅管理员可以管理索引" }); return false; }, service, () => "test-profile", deniedDb);
    try {
      const r1 = await deniedApp.inject({ method: "POST", url: "/api/admin/items/restore", payload: { itemIds: ["ITEM200"], profileId: "test-profile" } });
      const r2 = await deniedApp.inject({ method: "POST", url: "/api/admin/trash/empty", payload: { profileId: "test-profile", confirmation: "EMPTY_TRASH" } });
      const r3 = await deniedApp.inject({ method: "POST", url: "/api/admin/items/trash", payload: { itemIds: ["ITEM100"], profileId: "test-profile" } });
      const r4 = await deniedApp.inject({ method: "GET", url: "/api/admin/trash/status" });
      const r5 = await deniedApp.inject({ method: "POST", url: "/api/admin/trash/pause" });
      const r6 = await deniedApp.inject({ method: "POST", url: "/api/admin/trash/resume" });
      const r7 = await deniedApp.inject({ method: "POST", url: "/api/admin/trash/stop" });
      const r8 = await deniedApp.inject({ method: "POST", url: "/api/admin/trash/dismiss" });
      expect(r1.statusCode).toBe(403);
      expect(r2.statusCode).toBe(403);
      expect(r3.statusCode).toBe(403);
      expect(r4.statusCode).toBe(403);
      expect(r5.statusCode).toBe(403);
      expect(r6.statusCode).toBe(403);
      expect(r7.statusCode).toBe(403);
      expect(r8.statusCode).toBe(403);
    } finally {
      deniedDb.close();
      await deniedApp.close();
    }

    // 2. Rollback emptyTrashOffline when mtime.json commit fails (quarantined dirs are restored!)
    const brokenLib = await testLibrary();
    await mkdir(join(brokenLib.root, "images", "TRASH99.info"), { recursive: true });
    await writeFile(join(brokenLib.root, "images", "TRASH99.info", "metadata.json"), JSON.stringify({
      id: "TRASH99", name: "keep-on-rollback", ext: "png", isDeleted: true,
    }));
    await writeFile(join(brokenLib.root, "images", "TRASH99.info", "keep-on-rollback.png"), Buffer.from("safe"));
    await writeFile(join(brokenLib.root, "mtime.json"), JSON.stringify({ all: 2, ITEM100: 100, TRASH99: 200 }));
    const { emptyTrashOffline, restoreItemsOffline } = await import("../src/server/offline-import.js");
    let checkCount = 0;
    await expect(emptyTrashOffline(brokenLib.root, async () => {
      checkCount++;
      if (checkCount === 2) {
        // Replace mtime.json with a directory so writeJsonAtomic(rename) fails after quarantine staging
        await rm(join(brokenLib.root, "mtime.json"), { force: true });
        await mkdir(join(brokenLib.root, "mtime.json"));
      }
    })).rejects.toThrow();
    expect(await readFile(join(brokenLib.root, "images", "TRASH99.info", "keep-on-rollback.png"), "utf8")).toBe("safe");

    // 3. Rollback restoreItemsOffline when mtime.json commit fails
    await rm(join(brokenLib.root, "mtime.json"), { recursive: true, force: true });
    await writeFile(join(brokenLib.root, "mtime.json"), JSON.stringify({ all: 2, ITEM100: 100, TRASH99: 200 }));
    let restoreChecks = 0;
    await expect(restoreItemsOffline(brokenLib.root, ["TRASH99"], async () => {
      restoreChecks++;
      if (restoreChecks === 2) {
        await rm(join(brokenLib.root, "mtime.json"), { force: true });
        await mkdir(join(brokenLib.root, "mtime.json"));
      }
    })).rejects.toThrow();
    expect(JSON.parse(await readFile(join(brokenLib.root, "images", "TRASH99.info", "metadata.json"), "utf8")).isDeleted).toBe(true);

    // 4. Empty trash route only purges IDs deleted on disk (stale DB-only is_deleted=1 for live ITEM100 is NOT purged)
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([
      { id: "ITEM100", name: "existing", ext: "png", modificationTime: 100, isDeleted: true }, // Stale in DB, live on disk!
      { id: "ITEM200", name: "trashed-two", ext: "png", modificationTime: 200, isDeleted: true }, // Actually trashed on disk
    ]);
    registerImportRoutes(app, async () => true, service, () => "test-profile", db);
    try {
      const emptyRes = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        payload: { profileId: "test-profile", confirmation: "EMPTY_TRASH" },
      });
      expect(emptyRes.statusCode).toBe(202);
      const emptyJob = await waitForTrashJob(app);
      expect(emptyJob.status).toBe("completed");
      expect(emptyJob.succeeded).toBe(1);
      expect(db.getItem("ITEM200", true)).toBeNull();
      expect(db.getItem("ITEM100", true)).not.toBeNull();
      // Malformed directory was left untouched
      expect((await readdir(join(fixture.root, "images"))).sort()).toEqual(["ITEM100.info", "bad name!.info"]);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("supports background move-to-trash pause/resume and mid-way stop on multi-slice Eagle trash jobs while keeping disk, mtime.json, and SQLite consistent", async () => {
    const fixture = await testLibrary();
    const totalBatch = 320;
    const batchIds: string[] = [];
    const mtimeData: Record<string, number> = { all: 1 + totalBatch, ITEM100: 100 };
    const dbItems: Array<{
      id: string;
      name: string;
      ext: string;
      size: number;
      width: number;
      height: number;
      folders: string[];
      modificationTime: number;
      isDeleted: boolean;
    }> = [
      { id: "ITEM100", name: "existing", ext: "png", size: 4, width: 2, height: 2, folders: ["FOLDER01"], modificationTime: 100, isDeleted: false },
    ];

    for (let i = 0; i < totalBatch; i++) {
      const id = `BATCH${String(i).padStart(3, "0")}`;
      batchIds.push(id);
      mtimeData[id] = 1_000 + i;
      dbItems.push({
        id,
        name: `item-${i}`,
        ext: "png",
        size: 6,
        width: 2,
        height: 2,
        folders: ["FOLDER01"],
        modificationTime: 1_000 + i,
        isDeleted: false,
      });
    }

    // Write 320 item directories in bounded batches for speed.
    for (let offset = 0; offset < batchIds.length; offset += 32) {
      await Promise.all(
        batchIds.slice(offset, offset + 32).map(async (id, idx) => {
          const i = offset + idx;
          const dir = join(fixture.root, "images", `${id}.info`);
          await mkdir(dir, { recursive: true });
          await writeFile(
            join(dir, "metadata.json"),
            JSON.stringify({
              id,
              name: `item-${i}`,
              ext: "png",
              size: 6,
              width: 2,
              height: 2,
              folders: ["FOLDER01"],
              tags: [],
              modificationTime: 1_000 + i,
              isDeleted: false,
            }),
          );
          await writeFile(join(dir, `item-${i}.png`), Buffer.from("imgdat"));
        }),
      );
    }
    await writeFile(join(fixture.root, "mtime.json"), JSON.stringify(mtimeData));

    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    db.replaceFolders([{ id: "FOLDER01", name: "Existing", children: [] }]);
    db.upsertItems(dbItems);
    const service = new ImportService(await refusedUrl(), () => fixture.root, fixture.dataDir, () => "test-profile");
    registerImportRoutes(app, async () => true, service, () => "test-profile", db);

    const getStatus = async (): Promise<TrashJobSnapshot> => {
      const res = await app.inject({ method: "GET", url: "/api/admin/trash/status" });
      expect(res.statusCode).toBe(200);
      return (res.json() as { job: TrashJobSnapshot }).job;
    };

    try {
      // 1. Background move-to-trash over 320 items (4 slices of 100/100/100/20): pause mid-way, verify consistency, resume.
      const trashStart = await app.inject({
        method: "POST",
        url: "/api/admin/items/trash",
        payload: { itemIds: batchIds, profileId: "test-profile" },
      });
      expect(trashStart.statusCode).toBe(202);
      expect((trashStart.json() as { accepted: boolean; count: number }).accepted).toBe(true);
      expect((trashStart.json() as { count: number }).count).toBe(totalBatch);

      // Wait until at least slice 1 commits, then pause before completion.
      let snap = await getStatus();
      const pauseDeadline = Date.now() + 10_000;
      while (snap.status === "running" && snap.processed === 0 && Date.now() < pauseDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        snap = await getStatus();
      }
      expect(snap.status).toBe("running");
      expect(snap.processed).toBeGreaterThanOrEqual(100);
      expect(snap.processed).toBeLessThan(totalBatch);

      const pauseRes = await app.inject({ method: "POST", url: "/api/admin/trash/pause" });
      expect(pauseRes.statusCode).toBe(200);
      expect((pauseRes.json() as { ok: boolean; job: TrashJobSnapshot }).ok).toBe(true);
      expect((pauseRes.json() as { job: TrashJobSnapshot }).job.status).toBe("paused");
      expect((pauseRes.json() as { job: TrashJobSnapshot }).job.canResume).toBe(true);

      // Allow any in-flight slice to settle at the pause barrier, then verify progress stays completely frozen.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const pausedSnap1 = await getStatus();
      expect(pausedSnap1.status).toBe("paused");
      expect(pausedSnap1.processed).toBeGreaterThanOrEqual(100);
      expect(pausedSnap1.processed).toBeLessThan(totalBatch);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const pausedSnap2 = await getStatus();
      expect(pausedSnap2.processed).toBe(pausedSnap1.processed);

      // Verify committed slices are marked deleted on disk & SQLite, while remaining slices are untouched.
      const committedCount = pausedSnap2.processed;
      expect(db.countDeletedItems()).toBe(committedCount);
      expect(db.getItem(batchIds[0]!, true)?.isDeleted).toBe(true);
      expect(db.getItem(batchIds[committedCount - 1]!, true)?.isDeleted).toBe(true);
      expect(db.getItem(batchIds[committedCount]!, true)?.isDeleted).toBe(false);
      expect(JSON.parse(await readFile(join(fixture.root, "images", `${batchIds[0]!}.info`, "metadata.json"), "utf8")).isDeleted).toBe(true);
      expect(JSON.parse(await readFile(join(fixture.root, "images", `${batchIds[committedCount - 1]!}.info`, "metadata.json"), "utf8")).isDeleted).toBe(true);
      expect(JSON.parse(await readFile(join(fixture.root, "images", `${batchIds[committedCount]!}.info`, "metadata.json"), "utf8")).isDeleted).toBe(false);

      // Resume and finish all 320 items.
      const resumeRes = await app.inject({ method: "POST", url: "/api/admin/trash/resume" });
      expect(resumeRes.statusCode).toBe(200);
      expect((resumeRes.json() as { ok: boolean; job: TrashJobSnapshot }).ok).toBe(true);
      const trashDone = await waitForTrashJob(app);
      expect(trashDone.status).toBe("completed");
      expect(trashDone.succeeded).toBe(totalBatch);
      expect(db.countDeletedItems()).toBe(totalBatch);
      expect(db.getItem("ITEM100")?.isDeleted).toBe(false);
      expect(JSON.parse(await readFile(join(fixture.root, "images", `${batchIds[totalBatch - 1]!}.info`, "metadata.json"), "utf8")).isDeleted).toBe(true);

      // 2. Empty trash over 320 trashed items (7 slices of 50): stop mid-way and verify 3-way consistency.
      const emptyStart = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        payload: { profileId: "test-profile", confirmation: "EMPTY_TRASH" },
      });
      expect(emptyStart.statusCode).toBe(202);

      let emptySnap = await getStatus();
      const stopDeadline = Date.now() + 10_000;
      while (emptySnap.status === "running" && emptySnap.succeeded === 0 && Date.now() < stopDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        emptySnap = await getStatus();
      }
      expect(emptySnap.status).toBe("running");
      expect(emptySnap.succeeded).toBeGreaterThanOrEqual(50);
      expect(emptySnap.succeeded).toBeLessThan(totalBatch);

      const stopRes = await app.inject({ method: "POST", url: "/api/admin/trash/stop" });
      expect(stopRes.statusCode).toBe(200);
      expect((stopRes.json() as { ok: boolean }).ok).toBe(true);

      const stoppedJob = await waitForTrashJob(app);
      expect(stoppedJob.status).toBe("stopped");
      expect(stoppedJob.succeeded).toBeGreaterThanOrEqual(50);
      expect(stoppedJob.succeeded).toBeLessThan(totalBatch);

      // Cross-check disk directories, mtime.json, and SQLite agree 100% on every committed vs remaining item.
      const remainingDirs = (await readdir(join(fixture.root, "images"))).sort();
      const remainingIdSet = new Set(remainingDirs.map((dir) => dir.replace(/\.info$/, "")));
      const expectedRemainingTrashed = totalBatch - stoppedJob.succeeded;
      expect(remainingDirs.length).toBe(1 + expectedRemainingTrashed);
      expect(remainingIdSet.has("ITEM100")).toBe(true);
      expect(db.countItems()).toBe(1);
      expect(db.countDeletedItems()).toBe(expectedRemainingTrashed);

      const partialMtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8")) as Record<string, number>;
      expect(partialMtime.all).toBe(remainingDirs.length);
      expect(partialMtime.ITEM100).toBeDefined();

      for (const id of batchIds) {
        const existsOnDisk = remainingIdSet.has(id);
        const dbRow = db.getItem(id, true);
        if (existsOnDisk) {
          expect(dbRow?.isDeleted).toBe(true);
          expect(partialMtime[id]).toBeDefined();
        } else {
          expect(dbRow).toBeNull();
          expect(partialMtime[id]).toBeUndefined();
        }
      }

      // Follow-up empty trash finishes the remaining trashed items cleanly, and dismiss resets to idle.
      const finishEmpty = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        payload: { profileId: "test-profile", confirmation: "EMPTY_TRASH" },
      });
      expect(finishEmpty.statusCode).toBe(202);
      const finishJob = await waitForTrashJob(app);
      expect(finishJob.status).toBe("completed");
      expect(finishJob.succeeded).toBe(expectedRemainingTrashed);
      expect((await readdir(join(fixture.root, "images"))).sort()).toEqual(["ITEM100.info"]);
      expect(db.countDeletedItems()).toBe(0);
      expect(db.countItems()).toBe(1);
      const finalMtime = JSON.parse(await readFile(join(fixture.root, "mtime.json"), "utf8")) as Record<string, number>;
      expect(finalMtime.all).toBe(1);
      expect(finalMtime.ITEM100).toBeDefined();

      const dismissRes = await app.inject({ method: "POST", url: "/api/admin/trash/dismiss" });
      expect(dismissRes.statusCode).toBe(200);
      expect((await getStatus()).status).toBe("idle");
    } finally {
      await app.close();
      db.close();
    }
  }, 30_000);
});
