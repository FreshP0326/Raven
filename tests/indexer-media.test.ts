import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { EagleIndexer } from "../src/server/indexer.js";
import { MediaService, isPrivateNetworkRequest } from "../src/server/media.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function testLibrary(): Promise<{ root: string; databasePath: string }> {
  const root = join(tmpdir(), `raven-library-${Date.now()}-${Math.random()}`);
  roots.push(root);
  await mkdir(join(root, "images", "ITEM100.info"), { recursive: true });
  await writeFile(join(root, "metadata.json"), JSON.stringify({ folders: [{ id: "F1", name: "测试", children: [] }] }));
  await writeFile(join(root, "mtime.json"), JSON.stringify({ all: 1 }));
  await writeFile(join(root, "images", "ITEM100.info", "metadata.json"), JSON.stringify({
    id: "ITEM100", name: "sample", ext: "png", size: 16, width: 2, height: 2,
    folders: ["F1"], tags: ["test"], modificationTime: 100,
  }));
  await writeFile(join(root, "images", "ITEM100.info", "sample.png"), Buffer.from("0123456789abcdef"));
  await writeFile(join(root, "images", "ITEM100.info", "sample_thumbnail.png"), Buffer.from("thumb"));
  return { root, databasePath: join(root, "viewer.sqlite") };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for indexer state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForThumbnailReady(media: MediaService, id: string, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  while ((await media.thumbnailStatus(id))?.state !== "ready") {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for thumbnail");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForNativePreviewReady(media: MediaService, id: string, timeoutMs = 6_000): Promise<void> {
  const startedAt = Date.now();
  while ((await media.nativePreviewStatus(id)).state !== "ready") {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for native preview");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForNativePreviewSettled(media: MediaService, id: string, timeoutMs = 6_000): Promise<void> {
  const startedAt = Date.now();
  while (["queued", "rendering", "busy"].includes((await media.nativePreviewStatus(id)).state)) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for native preview to settle");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("EagleIndexer", () => {
  it("indexes a filesystem library when the API is unavailable", async () => {
    const fixture = await testLibrary();
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    const indexer = new EagleIndexer(db, "http://127.0.0.1:1", fixture.root, app.log);
    try {
      await indexer.start();
      expect(indexer.getStatus().phase).toBe("ready");
      expect(db.getItem("ITEM100")?.name).toBe("sample");
      expect(db.getFolderTree()[0]?.name).toBe("测试");
      expect(db.getMeta("index_state")).toBe("complete");
      expect(db.getMeta("expected_count")).toBe("1");
      expect(indexer.getStatus().eagleConnected).toBe(false);
      expect(indexer.startVerification().started).toBe(true);
      await waitFor(() => ["ready", "error"].includes(indexer.getStatus().verification.state));
      expect(indexer.getStatus().verification).toMatchObject({
        state: "ready",
        checked: 1,
        missingFiles: 0,
        damagedThumbnails: 1,
      });
    } finally {
      await indexer.stop();
      db.close();
      await app.close();
    }
  });

  it("removes stale database items whose Eagle directories no longer exist", async () => {
    const fixture = await testLibrary();
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "STALE99", name: "已删除素材", ext: "jpg" }]);
    db.setMeta("index_state", "complete");
    db.setMeta("mtime_marker", String(Date.now()));
    const indexer = new EagleIndexer(db, "http://127.0.0.1:1", fixture.root, app.log);
    try {
      await indexer.start();
      expect(db.getItem("STALE99")).toBeNull();
      expect(db.getMeta("directory_reconciliation")).toBe("1");
    } finally {
      await indexer.stop();
      db.close();
      await app.close();
    }
  });

  it("never imports API data from a different active Eagle library", async () => {
    const fixture = await testLibrary();
    const otherLibrary = join(fixture.root, "Other.library");
    await mkdir(otherLibrary, { recursive: true });
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/api/library/info")) {
        response.end(JSON.stringify({ status: "success", data: { library: { path: otherLibrary } } }));
        return;
      }
      response.end(JSON.stringify({ status: "success", data: [{ id: "POISON1", name: "wrong-library", ext: "jpg" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    const indexer = new EagleIndexer(db, `http://127.0.0.1:${address.port}`, fixture.root, app.log);
    try {
      await indexer.start();
      expect(db.getItem("ITEM100")?.name).toBe("sample");
      expect(db.getItem("POISON1")).toBeNull();
      expect(indexer.getStatus().source).toMatchObject({ eagleApiAvailable: true, apiAccelerationActive: false });
    } finally {
      await indexer.stop();
      db.close();
      await app.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("pauses metadata backfill for foreground media and persists discovered paths", async () => {
    const fixture = await testLibrary();
    const app = Fastify({ logger: false });
    const db = new ViewerDatabase(fixture.databasePath);
    let foregroundIdle = false;
    const indexer = new EagleIndexer(
      db,
      "http://127.0.0.1:1",
      fixture.root,
      app.log,
      undefined,
      undefined,
      () => foregroundIdle,
    );
    try {
      await indexer.start();
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      expect(indexer.getStatus().metadata).toMatchObject({ state: "building", processed: 0 });
      foregroundIdle = true;
      await waitFor(() => indexer.getStatus().metadata.state === "ready");
      expect(db.getMediaItem("ITEM100")).toMatchObject({
        thumbnailPath: expect.stringContaining("sample_thumbnail.png"),
        originalPath: expect.stringContaining("sample.png"),
      });
    } finally {
      await indexer.stop();
      db.close();
      await app.close();
    }
  });
});

describe("MediaService", () => {
  it("serves indexed Viewer caches while the Eagle library is offline", async () => {
    const fixture = await testLibrary();
    const cacheDir = join(fixture.root, "cache");
    await mkdir(cacheDir, { recursive: true });
    const cachedPath = join(cacheDir, "ITEM100-100-2048-q82.webp");
    await writeFile(cachedPath, Buffer.from("cached-preview"));
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "ITEM100", name: "sample", ext: "png", modificationTime: 100 }]);
    db.upsertMediaCache("ITEM100", "preview", "ITEM100-100-2048-q82.webp", 100);
    const media = new MediaService(db, () => null, cacheDir, 2048);
    const app = Fastify({ logger: false });
    app.get<{ Params: { id: string } }>("/media/:id/preview", async (request, reply) => media.send("preview", request.params.id, request, reply));
    app.get<{ Params: { id: string } }>("/media/:id/original", async (request, reply) => media.send("original", request.params.id, request, reply));
    try {
      const preview = await app.inject({ method: "GET", url: "/media/ITEM100/preview" });
      const original = await app.inject({ method: "GET", url: "/media/ITEM100/original" });
      expect(preview.statusCode).toBe(200);
      expect(preview.rawPayload.toString()).toBe("cached-preview");
      expect(original.statusCode).toBe(503);
    } finally {
      db.close();
      await app.close();
    }
  });

  it("queues oversized originals without holding the thumbnail response open", async () => {
    const fixture = await testLibrary();
    const itemDir = join(fixture.root, "images", "LARGETHUMB.info");
    await mkdir(itemDir, { recursive: true });
    const pixels = Buffer.alloc(1800 * 1800 * 3);
    for (let index = 0; index < pixels.length; index += 3) {
      pixels[index] = (index / 3) % 251;
      pixels[index + 1] = Math.floor(index / 251) % 241;
      pixels[index + 2] = Math.floor(index / 997) % 239;
    }
    const source = await sharp(pixels, { raw: { width: 1800, height: 1800, channels: 3 } }).png().toBuffer();
    await writeFile(join(itemDir, "large.png"), source);
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "LARGETHUMB", name: "large", ext: "png", size: source.length, width: 1800, height: 1800, modificationTime: 304 }]);
    const cacheDir = join(fixture.root, "cache");
    const media = new MediaService(db, () => fixture.root, cacheDir, 2048);
    const app = Fastify({ logger: false });
    app.get<{ Params: { id: string } }>("/media/:id/thumbnail", async (request, reply) => {
      await media.send("thumbnail", request.params.id, request, reply);
    });

    try {
      const startedAt = Date.now();
      const pending = await app.inject({ method: "GET", url: "/media/LARGETHUMB/thumbnail" });
      expect(pending.statusCode).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(500);
      expect(await media.thumbnailStatus("LARGETHUMB")).toMatchObject({ state: "pending" });
      await waitForThumbnailReady(media, "LARGETHUMB");
      const ready = await app.inject({ method: "GET", url: "/media/LARGETHUMB/thumbnail" });
      const metadata = await sharp(ready.rawPayload).metadata();
      expect(ready.statusCode).toBe(200);
      expect(ready.headers["content-type"]).toContain("image/webp");
      expect(metadata.width).toBeLessThanOrEqual(480);
      expect(metadata.height).toBeLessThanOrEqual(960);
    } finally {
      db.close();
      await app.close();
    }
  });

  it("keeps animated GIFs available after a restricted share caches a still frame", async () => {
    const fixture = await testLibrary();
    const dir = join(fixture.root, "images", "ANIM100.info");
    await mkdir(dir, { recursive: true });
    const gif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), {
      raw: { width: 1, height: 2, channels: 3, pageHeight: 1 },
    }).gif({ delay: [100, 100] }).toBuffer();
    expect((await sharp(gif).metadata()).pages).toBe(2);
    await writeFile(join(dir, "loop.gif"), gif);
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "ANIM100", name: "loop", ext: "gif", size: gif.length, width: 1, height: 1, modificationTime: 303 }]);
    const media = new MediaService(db, () => fixture.root, join(fixture.root, "cache"), 2048);
    const app = Fastify({ logger: false });
    for (const tier of ["standard", "compact"] as const) {
      app.get("/" + tier, (request, reply) => media.send("preview", "ANIM100", request, reply, undefined, false, tier, request.headers.cookie === "admin"));
    }
    try {
      for (const url of ["/standard", "/compact"]) {
        const authorized = () => app.inject({ url, headers: { cookie: "admin" } });
        expect((await authorized()).rawPayload).toEqual(gif);
        const still = await app.inject(url);
        expect(still.headers["content-type"]).toBe("image/webp");
        expect(still.headers.vary).toContain("Cookie");
        expect((await authorized()).rawPayload).toEqual(gif);
      }
    } finally {
      await app.close();
      db.close();
    }
  });

  it("never serves an original named *_thumbnail as a restricted share thumbnail", async () => {
    const fixture = await testLibrary();
    const dir = join(fixture.root, "images", "ALIAS100.info");
    await mkdir(dir, { recursive: true });
    const original = await sharp({ create: { width: 32, height: 16, channels: 3, background: "red" } }).png().toBuffer();
    await writeFile(join(dir, "art_thumbnail.png"), original);
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "ALIAS100", name: "art_thumbnail", ext: "png", size: original.length, width: 32, height: 16, modificationTime: 303 }]);
    const media = new MediaService(db, () => fixture.root, join(fixture.root, "cache"), 2048);
    const app = Fastify({ logger: false });
    app.get("/thumbnail", (request, reply) => media.send("thumbnail", "ALIAS100", request, reply, undefined, false, "standard", false));
    try {
      const response = await app.inject("/thumbnail");
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).not.toEqual(original);
      expect((await sharp(response.rawPayload).metadata()).format).toBe("webp");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("deduplicates concurrent conversions for browser-incompatible Eagle thumbnails", async () => {
    const fixture = await testLibrary();
    const itemDir = join(fixture.root, "images", "TIFF100.info");
    await mkdir(itemDir, { recursive: true });
    const original = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#84623a" } }).png().toBuffer();
    const thumbnail = await sharp(original).tiff().toBuffer();
    await writeFile(join(itemDir, "tiff.png"), original);
    await writeFile(join(itemDir, "tiff_thumbnail.tiff"), thumbnail);
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "TIFF100", name: "tiff", ext: "png", size: original.length, width: 640, height: 360, modificationTime: 303 }]);
    const media = new MediaService(db, () => fixture.root, join(fixture.root, "cache"), 2048);
    const app = Fastify({ logger: false });
    app.get<{ Params: { id: string } }>("/media/:id/thumbnail", async (request, reply) => {
      await media.send("thumbnail", request.params.id, request, reply);
    });

    try {
      const responses = await Promise.all(Array.from({ length: 6 }, () => app.inject({ method: "GET", url: "/media/TIFF100/thumbnail" })));
      expect(responses.every((response) => response.statusCode === 202)).toBe(true);
      await waitForThumbnailReady(media, "TIFF100");
      const ready = await app.inject({ method: "GET", url: "/media/TIFF100/thumbnail" });
      expect(ready.statusCode).toBe(200);
      expect(ready.headers["content-type"]?.includes("image/webp")).toBe(true);
      expect((await sharp(ready.rawPayload).metadata()).format).toBe("webp");
      expect(db.getMediaCache("TIFF100", "thumbnail")).not.toBeNull();
    } finally {
      db.close();
      await app.close();
    }
  });

  it("serves byte ranges and resolves paths only from indexed IDs", async () => {
    const fixture = await testLibrary();
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "ITEM100", name: "sample", ext: "png", size: 16, width: 2, height: 2, modificationTime: 100 }]);
    const missing: string[] = [];
    const media = new MediaService(
      db,
      () => fixture.root,
      join(fixture.root, "cache"),
      2048,
      () => undefined,
      (id) => missing.push(id),
    );
    const app = Fastify({ logger: false });
    app.get<{ Params: { id: string } }>("/media/:id/original", async (request, reply) => {
      await media.send("original", request.params.id, request, reply);
    });
    app.get<{ Params: { id: string } }>("/media/:id/preview", async (request, reply) => {
      await media.send("preview", request.params.id, request, reply);
    });

    try {
      const response = await app.inject({ method: "GET", url: "/media/ITEM100/original", headers: { range: "bytes=2-5" } });
      expect(response.statusCode).toBe(206);
      expect(response.rawPayload.toString()).toBe("2345");
      expect(response.headers["content-range"]).toBe("bytes 2-5/16");

      const preview = await app.inject({ method: "GET", url: "/media/ITEM100/preview" });
      expect(preview.statusCode).toBe(202);
      await waitForNativePreviewSettled(media, "ITEM100");

      const invalid = await app.inject({ method: "GET", url: "/media/../../secret/original" });
      expect(invalid.statusCode).toBe(404);

      await rm(join(fixture.root, "images", "ITEM100.info"), { recursive: true, force: true });
      await app.inject({ method: "GET", url: "/media/ITEM100/original" });
      expect(missing).toContain("ITEM100");
    } finally {
      db.close();
      await app.close();
    }
  });

  it("queues oversized native previews instead of blocking the media response", async () => {
    const fixture = await testLibrary();
    const itemDir = join(fixture.root, "images", "HUGEPREVIEW.info");
    await mkdir(itemDir, { recursive: true });
    const source = await sharp({ create: { width: 2600, height: 1800, channels: 3, background: "#47698a" } }).png().toBuffer();
    const sourcePath = join(itemDir, "huge.png");
    await writeFile(sourcePath, source);
    await utimes(sourcePath, new Date(1_000_000), new Date(1_000_000));
    const metadataVersion = 2_000_000_000_000;
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "HUGEPREVIEW", name: "huge", ext: "png", size: source.length, width: 7000, height: 6000, mtime: 1_000_000, modificationTime: metadataVersion }]);
    const originalUpsertMediaCache = db.upsertMediaCache.bind(db);
    let cacheWriteAttempts = 0;
    vi.spyOn(db, "upsertMediaCache").mockImplementation((...args) => {
      cacheWriteAttempts += 1;
      if (cacheWriteAttempts === 1) throw Object.assign(new Error("database is busy"), { code: "SQLITE_BUSY" });
      originalUpsertMediaCache(...args);
    });
    const media = new MediaService(db, () => fixture.root, join(fixture.root, "cache"), 2048);
    const app = Fastify({ logger: false });
    app.get<{ Params: { id: string } }>("/media/:id/preview", async (request, reply) => {
      await media.send("preview", request.params.id, request, reply);
    });

    try {
      const startedAt = Date.now();
      const pending = await app.inject({ method: "GET", url: "/media/HUGEPREVIEW/preview", headers: { host: "192.168.1.6:4177" } });
      expect(pending.statusCode).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(500);
      await waitForNativePreviewReady(media, "HUGEPREVIEW");
      const ready = await app.inject({ method: "GET", url: "/media/HUGEPREVIEW/preview", headers: { host: "192.168.1.6:4177" } });
      expect(ready.statusCode).toBe(200);
      expect(ready.headers["content-type"]).toContain("image/webp");
      expect((await sharp(ready.rawPayload).metadata()).width).toBeLessThanOrEqual(2048);
      expect(db.getMediaCache("HUGEPREVIEW", "preview")?.sourceVersion).toBe(metadataVersion);
      expect(cacheWriteAttempts).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
      await app.close();
    }
  });

  it("retries a failed native preview when the source version changes", async () => {
    const fixture = await testLibrary();
    const itemDir = join(fixture.root, "images", "RETRY100.info");
    const cacheDir = join(fixture.root, "cache");
    await mkdir(itemDir, { recursive: true });
    await writeFile(join(itemDir, "retry.png"), Buffer.from("source"));
    const db = new ViewerDatabase(fixture.databasePath);
    db.upsertItems([{ id: "RETRY100", name: "retry", ext: "png", size: 6, width: 3000, height: 2000, modificationTime: 1 }]);
    const media = new MediaService(db, () => fixture.root, cacheDir, 2048);
    let attempts = 0;
    vi.spyOn(media as unknown as { previewPath(id: string, source: string, sourceVersion: number): Promise<string> }, "previewPath")
      .mockImplementation(async (id, _source, sourceVersion) => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary conversion failure");
        const destination = join(cacheDir, `${id}-${sourceVersion}.webp`);
        await mkdir(cacheDir, { recursive: true });
        await writeFile(destination, Buffer.from("preview"));
        db.upsertMediaCache(id, "preview", `${id}-${sourceVersion}.webp`, sourceVersion);
        return destination;
      });
    const app = Fastify({ logger: false });
    app.post("/prepare", async (request) => media.prepareNativePreview("RETRY100", request));

    try {
      expect((await app.inject({ method: "POST", url: "/prepare", headers: { host: "viewer.example.com" } })).json()).toMatchObject({ state: "queued" });
      await waitForNativePreviewSettled(media, "RETRY100");
      expect((await media.nativePreviewStatus("RETRY100")).state).toBe("fallback");
      expect((await app.inject({ method: "POST", url: "/prepare", headers: { host: "viewer.example.com" } })).json()).toMatchObject({ state: "fallback" });
      expect(attempts).toBe(1);

      db.upsertItems([{ id: "RETRY100", name: "retry", ext: "png", size: 6, width: 3000, height: 2000, modificationTime: 100 }]);
      expect((await app.inject({ method: "POST", url: "/prepare", headers: { host: "viewer.example.com" } })).json()).toMatchObject({ state: "queued" });
      await waitForNativePreviewReady(media, "RETRY100");
      expect(attempts).toBe(2);
    } finally {
      db.close();
      await app.close();
    }
  });

  it("never classifies Cloudflare Tunnel or reverse-proxied requests as private LAN traffic", async () => {
    const app = Fastify({ logger: false });
    app.get("/check", async (request) => ({ isPrivate: isPrivateNetworkRequest(request) }));
    try {
      const local = await app.inject({ method: "GET", url: "/check", headers: { host: "localhost:4177" } });
      expect(local.json()).toEqual({ isPrivate: true });

      const cf = await app.inject({
        method: "GET",
        url: "/check",
        headers: { host: "localhost:4177", "cf-ray": "8c1234567890abcd-SJC" },
      });
      expect(cf.json()).toEqual({ isPrivate: false });

      const forwarded = await app.inject({
        method: "GET",
        url: "/check",
        headers: { host: "127.0.0.1:4177", "x-forwarded-for": "203.0.113.10" },
      });
      expect(forwarded.json()).toEqual({ isPrivate: false });
    } finally {
      await app.close();
    }
  });
});
