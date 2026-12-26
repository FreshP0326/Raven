import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { registerWorkspaceRoutes, type WorkspaceAccessContext } from "../src/server/workspace-routes.js";

describe("Workspace routes: region annotations", () => {
  let tempDir: string;
  let db: ViewerDatabase;
  let currentRole: WorkspaceAccessContext | null;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "raven-workspace-test-"));
    db = new ViewerDatabase(path.join(tempDir, "test.sqlite"));
    db.replaceFolders([
      { id: "FOLDER_ALLOWED", name: "Allowed", children: [] },
      { id: "FOLDER_PRIVATE", name: "Private", children: [] },
    ]);
    db.upsertItems([
      {
        id: "ITEM100001",
        name: "study.png",
        ext: "png",
        size: 1024,
        width: 1200,
        height: 800,
        btime: 1000,
        mtime: 2000,
        modificationTime: 2000,
        tags: [],
        folders: ["FOLDER_ALLOWED"],
      },
      {
        id: "ITEM200002",
        name: "private.png",
        ext: "png",
        size: 2048,
        width: 1200,
        height: 800,
        btime: 1000,
        mtime: 2000,
        modificationTime: 2000,
        tags: [],
        folders: ["FOLDER_PRIVATE"],
      },
    ]);
    db.rebuildFolderScope();
    currentRole = { role: "admin", rootFolderId: null };
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createApp() {
    const app = Fastify();
    registerWorkspaceRoutes(app, {
      getDb: () => db,
      accessContext: () => currentRole,
      requireAdmin: async (_req, reply) => {
        if (currentRole?.role !== "admin") {
          await reply.code(403).send({ error: "仅管理员可操作" });
          return false;
        }
        return true;
      },
      ensureFolderScopeReady: async () => {},
    });
    return app;
  }

  it("supports full CRUD lifecycle and enforces bounds clamping on PATCH for region annotations", async () => {
    const app = createApp();

    const createdRes = await app.inject({
      method: "POST",
      url: "/api/admin/items/ITEM100001/annotations",
      payload: { x: 0.2, y: 0.3, width: 0.4, height: 0.4, note: "光影过渡自然", color: "#6ee7b7" },
    });
    expect(createdRes.statusCode).toBe(201);
    const { annotation } = createdRes.json();
    expect(annotation.itemId).toBe("ITEM100001");
    expect(annotation.note).toBe("光影过渡自然");

    // Moving x to 0.9 with existing width 0.4 must clamp width so x + width <= 1
    const patchMove = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/ITEM100001/annotations/${annotation.id}`,
      payload: { x: 0.9, y: 0.85 },
    });
    expect(patchMove.statusCode).toBe(200);
    const moved = patchMove.json().annotation;
    expect(moved.x).toBeCloseTo(0.9, 5);
    expect(moved.width).toBeCloseTo(0.1, 5);
    expect(moved.x + moved.width).toBeLessThanOrEqual(1.000001);
    expect(moved.y + moved.height).toBeLessThanOrEqual(1.000001);

    // Patching both x and width beyond 1 must clamp width to 1 - x
    const patchBoth = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/ITEM100001/annotations/${annotation.id}`,
      payload: { x: 0.8, width: 0.9, y: 0.7, height: 0.9, note: "边缘反光细节", color: "#f0c15d" },
    });
    expect(patchBoth.statusCode).toBe(200);
    const both = patchBoth.json().annotation;
    expect(both.width).toBeCloseTo(0.2, 5);
    expect(both.height).toBeCloseTo(0.3, 5);
    expect(both.note).toBe("边缘反光细节");

    // Rejects invalid coordinates & oversized notes
    const badCoord = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/ITEM100001/annotations/${annotation.id}`,
      payload: { x: "not-a-number" },
    });
    expect(badCoord.statusCode).toBe(400);

    const oversizedNote = await app.inject({
      method: "POST",
      url: "/api/admin/items/ITEM100001/annotations",
      payload: { x: 0.1, y: 0.1, width: 0.1, height: 0.1, note: "a".repeat(2001) },
    });
    expect(oversizedNote.statusCode).toBe(400);

    // Unauthenticated gets 401 even for malformed IDs
    currentRole = null;
    const unauth = await app.inject({ method: "GET", url: "/api/items/bad!/annotations" });
    expect(unauth.statusCode).toBe(401);

    // Folder-scoped guest can read allowed item annotations, but gets 404 for out-of-scope item and 403 for delete
    currentRole = { role: "guest", rootFolderId: "FOLDER_ALLOWED" };
    const guestAllowed = await app.inject({ method: "GET", url: "/api/items/ITEM100001/annotations" });
    expect(guestAllowed.statusCode).toBe(200);
    const guestPrivate = await app.inject({ method: "GET", url: "/api/items/ITEM200002/annotations" });
    expect(guestPrivate.statusCode).toBe(404);
    const guestDel = await app.inject({ method: "DELETE", url: `/api/admin/items/ITEM100001/annotations/${annotation.id}` });
    expect(guestDel.statusCode).toBe(403);

    currentRole = { role: "admin", rootFolderId: null };
    const delRes = await app.inject({ method: "DELETE", url: `/api/admin/items/ITEM100001/annotations/${annotation.id}` });
    expect(delRes.statusCode).toBe(200);
    const afterDel = await app.inject({ method: "GET", url: "/api/items/ITEM100001/annotations" });
    expect(afterDel.json().annotations).toHaveLength(0);
    await app.close();
  });
});
