import { recycleLibrary } from "../src/server/library-removal.js";
import { LibraryEngineManager } from "../src/server/library-engine-manager.js";
import { registerVaultRoutes } from "../src/server/vault-routes.js";
import Fastify from "fastify";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { compareLibraryIdentity, LibraryProfileStore, resolveEagleSettingsPath } from "../src/server/library-profiles.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function createLibrary(root: string, itemId: string, folderId: string): Promise<string> {
  const path = join(root, `${itemId}.library`);
  await mkdir(join(path, "images", `${itemId}.info`), { recursive: true });
  await writeFile(join(path, "metadata.json"), JSON.stringify({ folders: [{ id: folderId, name: folderId, children: [] }] }));
  await writeFile(join(path, "mtime.json"), JSON.stringify({ all: 1, [itemId]: 100 }));
  await writeFile(join(path, "images", `${itemId}.info`, "metadata.json"), JSON.stringify({ id: itemId, name: itemId, ext: "jpg" }));
  return path;
}

describe("LibraryProfileStore", () => {
  it("keeps legacy storage in place and isolates additional profiles", async () => {
    const root = join(tmpdir(), `raven-profiles-${Date.now()}-${Math.random()}`);
    roots.push(root);
    await mkdir(root, { recursive: true });
    const first = await createLibrary(root, "ITEM001", "FOLDER01");
    const second = await createLibrary(root, "ITEM002", "FOLDER02");
    const store = new LibraryProfileStore(join(root, "data"), first);
    await store.ensureIdentity(store.getActive().id, first);
    const created = await store.create(second);

    expect(store.storagePaths(store.getActive()).databasePath).toBe(join(root, "data", "raven.sqlite"));
    const legacy = join(root, "data", "eagle-viewer.sqlite");
    await writeFile(legacy, "");
    expect(store.storagePaths(store.getActive()).databasePath).toBe(legacy);
    expect(store.storagePaths(created).databasePath).toContain(join("libraries", created.id));
    expect(compareLibraryIdentity(store.getActive().identity, created.identity)).toBe("different");
  });

  it("removes the only active library locally, keeps originals and never rebinds on restart", async () => {
    const root = join(tmpdir(), "remove-library-" + Math.random());
    roots.push(root);
    const path = await createLibrary(root, "ONLY", "FOLDER");
    const data = join(root, "data");
    const store = new LibraryProfileStore(data, path);
    const { id, name } = store.getActive();
    const app = Fastify();
    let restarted = false;
    registerVaultRoutes(app, async () => true, store, new LibraryEngineManager(store, data), {
      onScheduleRestart: () => { restarted = true; },
    });
    try {
      const request = { method: "POST" as const, url: "/api/admin/libraries/" + id + "/remove",
        payload: { name, path, action: "remove" } };
      expect((await app.inject({ ...request, remoteAddress: "192.168.0.2" })).statusCode).toBe(403);
      expect((await app.inject({ ...request, payload: { ...request.payload, path: root } })).statusCode).toBe(409);
      expect((await app.inject(request)).statusCode).toBe(202);
      expect(restarted).toBe(true);
      const next = new LibraryProfileStore(data, path);
      expect(next.list()).toHaveLength(0);
      expect(await next.resolveActivePath("http://127.0.0.1:1")).toBeNull();
      expect(next.storagePaths(next.getActive()).databasePath).toContain(next.getActive().id);
      const added = await next.create(path);
      await next.activate(added.id);
      expect(next.list()).toHaveLength(1);
    } finally { await app.close(); }
  });

  it("requires deactivation and a matching library identity before recycling", async () => {
    const root = join(await realpath(tmpdir()), "delete-library-" + Math.random());
    roots.push(root);
    const path = await createLibrary(root, "TARGET", "FOLDER");
    const store = new LibraryProfileStore(join(root, "data"), path);
    const profile = store.getActive();
    await store.ensureIdentity(profile.id, path);
    const recycled: string[] = [];
    const recycle = () => recycleLibrary(store, profile, undefined, async value => { recycled.push(value); });
    await expect(recycle()).rejects.toThrow("停用");
    await store.remove(profile.id, true);
    await recycle();
    expect(recycled).toEqual([path]);
    await rename(path, join(root, "original.library"));
    await rename(await createLibrary(root, "OTHER", "DIFFERENT"), path);
    await expect(recycle()).rejects.toThrow("原 Eagle");
    expect(recycled).toHaveLength(1);
  });

  it("repairs a moved path only when the library identity matches", async () => {
    const root = join(tmpdir(), `raven-repair-${Date.now()}-${Math.random()}`);
    roots.push(root);
    await mkdir(root, { recursive: true });
    const original = await createLibrary(root, "ITEM100", "FOLDER10");
    const moved = join(root, "Moved.library");
    const other = await createLibrary(root, "ITEM200", "FOLDER20");
    const store = new LibraryProfileStore(join(root, "data"), original);
    await store.ensureIdentity(store.getActive().id, original);
    await rename(original, moved);

    await expect(store.repairPath(store.getActive().id, moved)).resolves.toMatchObject({ path: await realpath(moved) });
    await expect(store.repairPath(store.getActive().id, other)).rejects.toThrow("另一个素材库");
  });

  it("resolves platform-appropriate Eagle Settings locations", () => {
    expect(resolveEagleSettingsPath("win32", { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" }, "/home/demo"))
      .toContain("Eagle");
    expect(resolveEagleSettingsPath("win32", {}, "/home/demo")).toBeNull();
    expect(resolveEagleSettingsPath("darwin", {}, "/Users/demo"))
      .toBe(join("/Users/demo", "Library", "Application Support", "Eagle", "Settings"));
    expect(resolveEagleSettingsPath("linux", { APPDATA: "/ignored" }, "/home/demo")).toBeNull();
  });
});
