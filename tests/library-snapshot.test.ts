import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { LibrarySnapshotService } from "../src/server/library-snapshot.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("LibrarySnapshotService", () => {
  it("keeps snapshots across unrelated writes and restarts, but refreshes membership changes", async () => {
    const root = join(tmpdir(), `raven-snapshot-revisions-${Date.now()}-${Math.random()}`);
    roots.push(root);
    await mkdir(root, { recursive: true });
    const db = new ViewerDatabase(join(root, "viewer.sqlite"));
    const writer = new ViewerDatabase(db.path);
    const path = join(root, "snapshot.json");
    try {
      writer.replaceFolders([{ id: "FOLDER1", name: "one" }, { id: "FOLDER2", name: "two" }]);
      writer.upsertItems([{ id: "ITEM001", name: "image", ext: "png", folders: ["FOLDER1"] }]);
      const build = vi.spyOn(db, "getFolderTree");
      const snapshots = new LibrarySnapshotService(db, path);
      const first = await snapshots.get();
      expect(first.folders.map(folder => folder.itemCount)).toEqual([1, 0]);
      writer.upsertMediaCache("ITEM001", "thumbnail", "small.webp", 100);
      writer.updatePaths("ITEM001", "thumb.png", "original.png");
      writer.setMeta("mtime_marker", "123");
      expect(await snapshots.get()).toBe(first);
      expect((await new LibrarySnapshotService(db, path).get()).revision).toBe(first.revision);
      expect(build).toHaveBeenCalledTimes(1);
      writer.upsertItems([{ id: "ITEM001", name: "image", ext: "png", folders: ["FOLDER2"] }]);
      expect(await snapshots.get(undefined, false)).toBe(first);
      expect((await snapshots.get(undefined, true)).folders.map(folder => folder.itemCount)).toEqual([0, 1]);
      writer.markDeleted("ITEM001");
      expect((await snapshots.get()).folders.map(folder => folder.itemCount)).toEqual([0, 0]);
      writer.replaceFolders([{ id: "FOLDER2", name: "renamed" }]);
      expect((await snapshots.get()).folders[0]?.name).toBe("renamed");
      expect(build).toHaveBeenCalledTimes(4);
    } finally {
      writer.close();
      db.close();
    }
  });

  it("rebuilds a fresh snapshot when the folder revision changes during a build", async () => {
    const root = join(tmpdir(), `raven-snapshot-race-${Date.now()}-${Math.random()}`);
    roots.push(root);
    await mkdir(root, { recursive: true });
    const db = new ViewerDatabase(join(root, "viewer.sqlite"));
    const writer = new ViewerDatabase(db.path);
    try {
      writer.replaceFolders([{ id: "OLD001", name: "旧文件夹" }]);
      const readTree = db.getFolderTree.bind(db);
      let changedDuringBuild = false;
      vi.spyOn(db, "getFolderTree").mockImplementation((rootFolderId, includeCounts) => {
        const folders = readTree(rootFolderId, includeCounts);
        if (!changedDuringBuild) {
          changedDuringBuild = true;
          writer.replaceFolders([{ id: "NEW001", name: "新文件夹" }]);
        }
        return folders;
      });

      const snapshot = await new LibrarySnapshotService(db, join(root, "snapshot.json")).get();
      expect(snapshot.folders.map((folder) => folder.id)).toEqual(["NEW001"]);
      expect(snapshot.revision).toBe(db.getFolderSnapshotRevision());
    } finally {
      writer.close();
      db.close();
    }
  });
});
