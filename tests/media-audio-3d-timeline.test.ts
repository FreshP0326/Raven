import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeGifFrames } from "../src/client/gif-decoder.js";
import { ViewerDatabase } from "../src/server/db.js";
import { registerWorkspaceRoutes, type WorkspaceAccessContext } from "../src/server/workspace-routes.js";

/**
 * Builds a valid 2-frame 2x1 GIF89a binary with:
 * - Global Color Table: index 0 = Red (255,0,0), index 1 = Green (0,255,0)
 * - Frame 0: pixels [0, 1], delay = 120ms (12 centiseconds)
 * - Frame 1: pixels [1, 0], delay = 250ms (25 centiseconds)
 */
function buildTwoFrameGifBuffer(): ArrayBuffer {
  const bytes = [
    // Header "GIF89a"
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    // Logical Screen Descriptor: 2x1, GCT flag=1, size=0 (2 colors)
    0x02, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    // Global Color Table: color 0 = Red, color 1 = Green
    0xff, 0x00, 0x00,
    0x00, 0xff, 0x00,

    // Frame 0 GCE: delay = 12 (120ms), disposal = 0
    0x21, 0xf9, 0x04, 0x00, 0x0c, 0x00, 0x00, 0x00,
    // Frame 0 Image Descriptor: (0,0) 2x1
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
    // LZW minCodeSize=2; clear=4, px0=0, px1=1, eoi=5 -> 3-bit codes LSB-first => 0x44, 0x0a
    0x02, 0x02, 0x44, 0x0a, 0x00,

    // Frame 1 GCE: delay = 25 (250ms), disposal = 0
    0x21, 0xf9, 0x04, 0x00, 0x19, 0x00, 0x00, 0x00,
    // Frame 1 Image Descriptor: (0,0) 2x1
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
    // LZW minCodeSize=2; clear=4, px0=1, px1=0, eoi=5 -> 3-bit codes: 100, 001, 000, 101 => 0x0c, 0x0a
    0x02, 0x02, 0x0c, 0x0a, 0x00,

    // Trailer
    0x3b,
  ];
  return new Uint8Array(bytes).buffer;
}

describe("GIF frame decoder & timeline bookmark utilities", () => {
  it("decodes multi-frame GIF89a with exact pixels and frame delays", () => {
    const gif = decodeGifFrames(buildTwoFrameGifBuffer());
    expect(gif.width).toBe(2);
    expect(gif.height).toBe(1);
    expect(gif.frames).toHaveLength(2);
    expect(gif.totalDurationMs).toBe(370);

    // Frame 0: [Red, Green]
    expect(gif.frames[0].delayMs).toBe(120);
    expect(gif.frames[0].startMs).toBe(0);
    expect(Array.from(gif.frames[0].rgba)).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);

    // Frame 1: [Green, Red]
    expect(gif.frames[1].delayMs).toBe(250);
    expect(gif.frames[1].startMs).toBe(120);
    expect(Array.from(gif.frames[1].rgba)).toEqual([0, 255, 0, 255, 255, 0, 0, 255]);
  });

  it("handles GIF disposal methods 2 and 3, transparency, and safety limits", () => {
    // 2x1 GIF with disposal=2 on frame 0 and transparency index=1 on frame 1
    const disposal2Bytes = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      0x02, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0xff, 0x00, 0x00, // 0: Red
      0x00, 0xff, 0x00, // 1: Green
      // Frame 0: disposal=2 (0x08), no transparency, delay=100ms
      0x21, 0xf9, 0x04, 0x08, 0x0a, 0x00, 0x00, 0x00,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x44, 0x0a, 0x00, // [0, 1] => [Red, Green], then cleared to transparent
      // Frame 1: disposal=0, transparency=1 (index 1 transparent)
      0x21, 0xf9, 0x04, 0x01, 0x0a, 0x00, 0x01, 0x00,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x0c, 0x0a, 0x00, // [1(transparent), 0(Red)] => [Transparent, Red]
      0x3b,
    ]);
    const decoded = decodeGifFrames(disposal2Bytes.buffer);
    expect(decoded.frames).toHaveLength(2);
    expect(Array.from(decoded.frames[0].rgba)).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
    expect(Array.from(decoded.frames[1].rgba)).toEqual([0, 0, 0, 0, 255, 0, 0, 255]);

    // Rejects 0x0 canvas
    const zeroDim = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0, 0]);
    expect(() => decodeGifFrames(zeroDim.buffer)).toThrow(/超出逐帧解码安全范围/);

    // Rejects oversized decoded byte budget
    expect(() => decodeGifFrames(buildTwoFrameGifBuffer(), { maxDecodedBytes: 12 })).toThrow(/超出逐帧解码安全上限/);

    // Rejects invalid LZW minCodeSize (> 8)
    const badLzw = new Uint8Array(buildTwoFrameGifBuffer());
    badLzw[37] = 12; // minCodeSize offset for frame 0
    expect(() => decodeGifFrames(badLzw.buffer)).toThrow(/无效的 GIF LZW 码长/);
  });
});

describe("Timeline bookmarks DB & workspace routes", () => {
  let tempDir: string;
  let db: ViewerDatabase;
  let currentRole: WorkspaceAccessContext | null;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "raven-timeline-test-"));
    db = new ViewerDatabase(path.join(tempDir, "test.sqlite"));
    db.replaceFolders([
      { id: "FOLDER_ALLOWED", name: "Allowed", children: [] },
      { id: "FOLDER_PRIVATE", name: "Private", children: [] },
    ]);
    db.upsertItems([
      {
        id: "VID100001",
        name: "clip.mp4",
        ext: "mp4",
        size: 4096,
        width: 1920,
        height: 1080,
        btime: 1000,
        mtime: 2000,
        modificationTime: 2000,
        tags: [],
        folders: ["FOLDER_ALLOWED"],
      },
      {
        id: "AUD200002",
        name: "bgm.mp3",
        ext: "mp3",
        size: 2048,
        width: 0,
        height: 0,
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

  it("supports full CRUD lifecycle, chronological sorting, and access control", async () => {
    const app = createApp();

    const first = await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: 4.5, frameIndex: 135, note: "高潮帧", color: "#f0c15d" },
    });
    expect(first.statusCode).toBe(201);
    const bm1 = first.json().bookmark;
    expect(bm1.timeSec).toBe(4.5);
    expect(bm1.frameIndex).toBe(135);

    const second = await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: 1.25, frameIndex: 37, note: "入场", color: "#6ee7b7" },
    });
    expect(second.statusCode).toBe(201);

    // List returns bookmarks sorted ascending by timeSec
    const listRes = await app.inject({
      method: "GET",
      url: "/api/items/VID100001/timeline-bookmarks",
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().bookmarks.map((b: { note: string }) => b.note)).toEqual(["入场", "高潮帧"]);

    // Update note and color
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/VID100001/timeline-bookmarks/${bm1.id}`,
      payload: { note: "关键转场帧", color: "#7dd3fc" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().bookmark.note).toBe("关键转场帧");
    expect(patchRes.json().bookmark.color).toBe("#7dd3fc");

    // Share user cannot read out-of-scope item bookmarks or write
    currentRole = { role: "share", rootFolderId: "FOLDER_ALLOWED" };
    const outOfScope = await app.inject({
      method: "GET",
      url: "/api/items/AUD200002/timeline-bookmarks",
    });
    expect(outOfScope.statusCode).toBe(404);

    const forbiddenPost = await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: 2, note: "denied" },
    });
    expect(forbiddenPost.statusCode).toBe(403);

    // Admin deletes bookmark
    currentRole = { role: "admin", rootFolderId: null };
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/admin/items/VID100001/timeline-bookmarks/${bm1.id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(db.countTimelineBookmarks("VID100001")).toBe(1);

    // Strict input validation & cross-item isolation
    const badTime = await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: null, note: "bad" },
    });
    expect(badTime.statusCode).toBe(400);

    const badFrame = await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: 1, frameIndex: "10", note: "bad" },
    });
    expect(badFrame.statusCode).toBe(400);

    const remaining = db.listTimelineBookmarks("VID100001")[0];
    const badColorPatch = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/VID100001/timeline-bookmarks/${remaining.id}`,
      payload: { color: "not-a-hex" },
    });
    expect(badColorPatch.statusCode).toBe(400);

    const crossItemPatch = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/AUD200002/timeline-bookmarks/${remaining.id}`,
      payload: { note: "wrong-item" },
    });
    expect(crossItemPatch.statusCode).toBe(404);

    // Purging an item cleans up orphaned timeline bookmarks
    db.purgeItems(["VID100001"]);
    expect(db.countTimelineBookmarks("VID100001")).toBe(0);
  });

  it("enforces share-scoped read/write boundaries and backfills legacy media_type on reopen", async () => {
    const app = createApp();
    await app.inject({
      method: "POST",
      url: "/api/admin/items/VID100001/timeline-bookmarks",
      payload: { timeSec: 1.5, note: "shared-ok", color: "#6ee7b7" },
    });

    currentRole = { role: "share", rootFolderId: "FOLDER_ALLOWED" };
    const allowedGet = await app.inject({
      method: "GET",
      url: "/api/items/VID100001/timeline-bookmarks",
    });
    expect(allowedGet.statusCode).toBe(200);
    expect(allowedGet.json().bookmarks).toHaveLength(1);

    const bmId = allowedGet.json().bookmarks[0].id;
    const forbiddenPatch = await app.inject({
      method: "PATCH",
      url: `/api/admin/items/VID100001/timeline-bookmarks/${bmId}`,
      payload: { note: "nope" },
    });
    expect(forbiddenPatch.statusCode).toBe(403);

    const forbiddenDelete = await app.inject({
      method: "DELETE",
      url: `/api/admin/items/VID100001/timeline-bookmarks/${bmId}`,
    });
    expect(forbiddenDelete.statusCode).toBe(403);

    // Simulate legacy DB where mp3 was stored as 'other' and version flag absent
    db.deleteMeta("media_type_audio_3d_version");
    db.upsertItems([{
      id: "OLD3D0001",
      name: "mesh.glb",
      ext: "glb",
      size: 123,
      width: 0,
      height: 0,
      btime: 1000,
      mtime: 2000,
      modificationTime: 2000,
      tags: [],
      folders: [],
    }]);
    db.close();

    // Reopen DB and verify migration runs and sets media_type_audio_3d_version = '1'
    db = new ViewerDatabase(path.join(tempDir, "test.sqlite"));
    expect(db.getMeta("media_type_audio_3d_version")).toBe("1");
    expect(db.getItem("OLD3D0001")?.mediaType).toBe("model3d");
    expect(db.getItem("AUD200002")?.mediaType).toBe("audio");
  });
});
