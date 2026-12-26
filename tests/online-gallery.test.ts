import Fastify from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { registerOnlineGalleryRoutes, resolvePixivTagTranslations } from "../src/server/online-gallery.js";
import { clearSiteAccountsKeyCache } from "../src/server/site-accounts.js";

const dirs: string[] = [];
async function makeDataDir() {
  const dir = await mkdtemp(join(tmpdir(), "online-gallery-test-"));
  dirs.push(dir);
  return dir;
}

describe("online gallery", () => {
  beforeEach(() => {
    process.env.RAVEN_DISABLE_DPAPI = "1";
  });

  afterEach(async () => {
    delete process.env.RAVEN_DISABLE_DPAPI;
    clearSiteAccountsKeyCache();
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("serves repeated inline previews from memory and bypasses the cache for attachments", async () => {
    const app = Fastify();
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } }).png().toBuffer();
    const upstream = vi.fn(async () => new Response(new Uint8Array(png)));
    vi.stubGlobal("fetch", upstream);
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const url = "/api/admin/online-gallery/download?source=danbooru&url=https://cdn.donmai.us/a.png&inline=1";
      for (let i = 0; i < 3; i++) expect((await app.inject(url)).rawPayload).toEqual(png);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect((await app.inject(url + "&download=1")).headers["content-disposition"]).toContain("attachment");
      expect(upstream).toHaveBeenCalledTimes(2);
      const pixiv = "/api/admin/online-gallery/pixiv-image?thumbnail=https://i.pximg.net/t.png";
      for (let i = 0; i < 2; i++) expect((await app.inject(pixiv)).rawPayload).toEqual(png);
      expect(upstream).toHaveBeenCalledTimes(3);
    } finally { await app.close(); }
  });

  it("maps public Pixiv results to a server-side original image URL", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: false,
            body: {
              illust: {
                data: [
                  {
                    id: "123",
                    title: "Sample",
                    userId: "9",
                    userName: "artist",
                    tags: ["landscape"],
                    url: "https://i.pximg.net/c/250x250_80_a2/sample.jpg",
                    width: 1200,
                    height: 800,
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const response = await app.inject("/api/admin/online-gallery/search?source=pixiv&q=landscape");
      expect(response.statusCode).toBe(200);
      expect(response.json().items[0]).toMatchObject({
        id: "123",
        author: "artist",
        tags: ["landscape"],
        imageUrl: "/api/admin/online-gallery/pixiv-image?id=123",
      });
      expect(fetchMock.mock.calls[0]?.[0]?.toString()).toContain("word=landscape");
    } finally {
      await app.close();
    }
  });

  it("persists Pixiv credentials encrypted across restarts", async () => {
    const dataDir = await makeDataDir();
    const calls: RequestInit[] = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init) calls.push(init);
      return new Response(JSON.stringify({ error: false, body: { works: [], illust: { data: [] } } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const app1 = Fastify();
    registerOnlineGalleryRoutes(app1, async () => true, dataDir);
    try {
      const res = await app1.inject({
        method: "PUT",
        url: "/api/admin/online-gallery/settings",
        payload: { source: "pixiv", pixivSessionId: "123_session" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("123_session");
    } finally {
      await app1.close();
    }

    clearSiteAccountsKeyCache(dataDir);
    const app2 = Fastify();
    registerOnlineGalleryRoutes(app2, async () => true, dataDir);
    try {
      expect((await app2.inject("/api/admin/online-gallery/settings")).json()).toEqual({
        configured: { pixiv: true, danbooru: false, gelbooru: false },
      });
      await app2.inject("/api/admin/online-gallery/search?source=pixiv&q=landscape");
      expect(new Headers(calls.at(-1)?.headers).get("cookie")).toBe("PHPSESSID=123_session");
    } finally {
      await app2.close();
    }
  });

  it("prefers Pixiv Chinese translations and uses local translations for missing tags", () => {
    expect(
      resolvePixivTagTranslations(
        ["初音ミク", "blue_hair", "untranslated"],
        new Map([["初音ミク", "初音未来"]]),
        new Map([
          ["初音ミク", "本地译名"],
          ["blue_hair", "蓝发"],
        ]),
      ),
    ).toEqual({ "初音ミク": "初音未来", blue_hair: "蓝发" });
  });

  it("reads Pixiv Chinese tag translations from work details", async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      expect(String(input)).toContain("/ajax/illust/123?lang=zh");
      return new Response(
        JSON.stringify({
          error: false,
          body: { tags: { tags: [{ tag: "初音ミク", translation: { en: "初音未来" } }] } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/online-gallery/pixiv-details",
        payload: { id: "123", tags: ["初音ミク"] },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ translations: { "初音ミク": "初音未来" } });
    } finally {
      await app.close();
    }
  });

  it("rejects untrusted image hosts from remote search results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify([{ id: 123, file_url: "https://example.com/file.jpg" }]), { status: 200 }),
      ),
    );
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const response = await app.inject("/api/admin/online-gallery/search?source=danbooru&q=test");
      expect(response.statusCode).toBe(200);
      expect(response.json().items).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("serves validated Pixiv image bytes through its proxy", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes("/ajax/illust/123"))
        return new Response(
          JSON.stringify({ error: false, body: { urls: { original: "https://i.pximg.net/img-original/sample.png" } } }),
          { status: 200 },
        );
      return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const response = await app.inject("/api/admin/online-gallery/pixiv-image?id=123");
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("image/png");
      expect(response.rawPayload).toEqual(png);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const download = await app.inject("/api/admin/online-gallery/pixiv-image?id=123&download=1");
      expect(download.headers["content-disposition"]).toContain("pixiv-123.png");
    } finally {
      await app.close();
    }
  });

  it.each(["danbooru", "gelbooru"])("serves %s thumbnails and full images on the gallery origin", async (source) => {
    const host = source === "danbooru" ? "cdn.donmai.us" : "img1.gelbooru.com";
    const thumb = "https://" + host + "/thumbnail.png";
    const original = "https://" + host + "/original.png";
    const post = { id: 42, file_url: original, preview_url: thumb };
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "green" } }).png().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string) => {
      if (String(url) === thumb || String(url) === original) return new Response(png);
      return Response.json(source === "danbooru" ? [{ ...post, preview_file_url: thumb }] : { post: [post] });
    }));
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const result = await app.inject("/api/admin/online-gallery/search?source=" + source + "&q=landscape");
      const item = result.json().items[0];
      for (const [path, remote] of [[item.thumbnailUrl, thumb], [item.imageUrl, original]]) {
        expect(path).toMatch(/^\/api\/admin\/online-gallery\//);
        expect(new URL(path, "http://localhost").searchParams.get("url")).toBe(remote);
        const preview = await app.inject(path);
        expect(preview.headers["content-disposition"]).toBe("inline");
        expect(preview.headers["content-type"]).toContain("image/png");
        expect(preview.rawPayload).toEqual(png);
      }
      const download = await app.inject(item.imageUrl + "&download=1");
      expect(download.headers["content-disposition"]).toContain(source + "-42.png");
    } finally {
      await app.close();
    }
  });

  it("exports only validated booru image hosts as attachments", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(png, { status: 200 })));
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const response = await app.inject("/api/admin/online-gallery/download?source=danbooru&url=https%3A%2F%2Fcdn.donmai.us%2Fsample.png&filename=danbooru-1");
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-disposition"]).toContain("danbooru-1.png");
      expect(response.rawPayload).toEqual(png);
      const rejected = await app.inject("/api/admin/online-gallery/download?source=danbooru&url=https%3A%2F%2Fexample.com%2Fsample.png");
      expect(rejected.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("shares validated encrypted accounts across admin sessions and restarts while keeping credentials secret", async () => {
    const dataDir = await makeDataDir();
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push(url);
      expect(new Headers(init.headers).get("Authorization")).toMatch(/^Basic /);
      return Response.json(url.pathname === "/profile.json" ? { id: 1, name: "artist" } : []);
    });

    const url = "/api/admin/online-gallery/settings";
    const search = "/api/admin/online-gallery/search?source=danbooru&mode=favorites&q=face";
    const app1 = Fastify();
    registerOnlineGalleryRoutes(app1, async () => true, dataDir);
    try {
      const saved = await app1.inject({ method: "PUT", url, payload: { source: "danbooru", login: "artist", apiKey: "sample-key" } });
      expect(saved.json().configured.danbooru).toBe(true);
      expect(saved.body).not.toContain("sample-key");
      expect((await app1.inject(search)).statusCode).toBe(200);
      expect(calls[1].searchParams.get("tags")).toBe("face fav:artist");
    } finally {
      await app1.close();
    }

    // Simulate server restart and non-admin rejection
    clearSiteAccountsKeyCache(dataDir);
    const app2 = Fastify();
    registerOnlineGalleryRoutes(app2, async () => true, dataDir);
    try {
      expect((await app2.inject(search)).statusCode).toBe(200);
      await app2.inject({ method: "PUT", url, payload: { source: "danbooru", clear: true } });
      expect((await app2.inject(search)).statusCode).toBe(403);
    } finally {
      await app2.close();
    }

    const unauthApp = Fastify();
    registerOnlineGalleryRoutes(unauthApp, async (_req, reply) => {
      reply.code(401).send({ error: "unauthorized" });
      return false;
    }, dataDir);
    try {
      expect((await unauthApp.inject(url)).statusCode).toBe(401);
      expect((await unauthApp.inject(search)).statusCode).toBe(401);
    } finally {
      await unauthApp.close();
    }
  });

  it("preserves tags across batches and maps popular, random and Pixiv ranking modes", async () => {
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      calls.push(url);
      return Response.json(url.pathname === "/ranking.php"
        ? { contents: [{ illust_id: 45, user_name: "name", url: "https://i.pximg.net/art.jpg" }] } : []);
    });
    try {
      const endpoint = "/api/admin/online-gallery/search?";
      await app.inject(endpoint + "source=danbooru&q=face&mode=popular&page=2");
      expect(calls[0].searchParams.get("tags")).toBe("face order:score");
      expect(calls[0].searchParams.get("page")).toBe("2");
      await app.inject(endpoint + "source=gelbooru&q=face&random=1");
      expect(calls[1].searchParams.get("tags")).toBe("face sort:random");
      await app.inject(endpoint + "source=danbooru&q=landscape&random=1");
      expect(calls[2].searchParams.get("tags")).toBe("landscape random:40");
      const result = await app.inject(endpoint + "source=pixiv&mode=popular");
      expect(result.json().items[0]).toMatchObject({ id: "45", author: "name" });
      expect(calls[0].searchParams.get("only")).toBe("id,file_url,large_file_url,preview_file_url,tag_string_artist,tag_string,image_width,image_height");
    } finally {
      await app.close();
    }
  });

  it("deduplicates Pixiv illust metadata across details and original image routes and caches inline originals", async () => {
    const app = Fastify();
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).png().toBuffer();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/ajax/illust/555")) {
        return Response.json({
          error: false,
          body: {
            urls: { original: "https://i.pximg.net/img-original/555.png" },
            tags: { tags: [{ tag: "初音ミク", translation: { en: "初音未来" } }] },
          },
        });
      }
      return new Response(new Uint8Array(png));
    });
    registerOnlineGalleryRoutes(app, async () => true, await makeDataDir());
    try {
      const details = await app.inject({
        method: "POST",
        url: "/api/admin/online-gallery/pixiv-details",
        payload: { id: "555", tags: ["初音ミク"] },
      });
      expect(details.statusCode).toBe(200);
      expect(details.json()).toEqual({ translations: { "初音ミク": "初音未来" } });

      const image1 = await app.inject("/api/admin/online-gallery/pixiv-image?id=555");
      expect(image1.statusCode).toBe(200);
      expect(image1.headers["cache-control"]).toBe("private, max-age=300");
      expect(image1.rawPayload).toEqual(png);

      const image2 = await app.inject("/api/admin/online-gallery/pixiv-image?id=555");
      expect(image2.rawPayload).toEqual(png);

      expect(calls.filter((u) => u.includes("/ajax/illust/555"))).toHaveLength(1);
      expect(calls.filter((u) => u === "https://i.pximg.net/img-original/555.png")).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
