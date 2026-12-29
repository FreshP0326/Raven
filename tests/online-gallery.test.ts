import { makeTempDir } from "./temp-directory.js";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { registerOnlineGalleryRoutes, resolvePixivTagTranslations } from "../src/server/online-gallery.js";
import { clearSiteAccountsKeyCache } from "../src/server/site-accounts.js";
import { PixivGallery } from "../src/server/pixiv-gallery.js";

describe("online gallery", () => {
  beforeEach(() => {
    process.env.RAVEN_DISABLE_DPAPI = "1";
  });

  afterEach(() => {
    delete process.env.RAVEN_DISABLE_DPAPI;
    clearSiteAccountsKeyCache();
    vi.unstubAllGlobals();
  });

  it("restricts local gallery connections and probes to this device and persists disconnects", async () => {
    const dir = makeTempDir("online-gallery-test-");
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dir, new PixivGallery(dir, async () => ({ rows: [], more: false })));
    const base = "/api/admin/site-accounts/";
    const connect = (enabled: boolean, remoteAddress = "127.0.0.1") => app.inject({
      method: "PUT", url: base + "local-gallery/pixiv", remoteAddress, payload: { enabled },
    });
    const probe = (remoteAddress: string) => app.inject({
      method: "POST", url: base + "verify-site-download", remoteAddress,
      payload: { site: "pixiv", url: "https://www.pixiv.net/users/123", localGallery: true },
    });
    try {
      expect((await connect(true, "192.0.2.1")).statusCode).toBe(403);
      expect((await probe("192.0.2.1")).statusCode).toBe(403);
      expect((await connect(true)).json().connection).toMatchObject({ connected: true, verified: true });
      expect(new PixivGallery(dir).enabled).toBe(true);
      expect((await connect(false)).json().connection.connected).toBe(false);
      expect(new PixivGallery(dir).enabled).toBe(false);
      expect((await probe("127.0.0.1")).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("uses gallery-dl for authenticated Pixiv pages including discovery without a web account", async () => {
    const dir = makeTempDir("online-gallery-test-");
    const app = Fastify();
    const gallery = new PixivGallery(dir, async (query, cursor) => {
      if (["recommended", "discovery"].includes(query.mode) && query.page === 2) expect(cursor).toEqual({ offset: "30" });
      if (query.mode === "latest" && query.page === 2) expect(query.lastId).toBe("42");
      return {
        rows: [{ id: "43", url: "https://i.pximg.net/preview.jpg", original: "https://i.pximg.net/full.jpg" }],
        cursor: { offset: "30" }, nextId: "42", more: true,
      };
    });
    registerOnlineGalleryRoutes(app, async () => true, dir, gallery);
    const enable = (pixivGalleryDl: boolean, remoteAddress = "127.0.0.1") => app.inject({
      method: "PUT", url: "/api/admin/online-gallery/settings", remoteAddress, payload: { source: "pixiv", pixivGalleryDl },
    });
    const url = "/api/admin/online-gallery/search?source=pixiv&mode=";
    try {
      expect((await enable(true, "192.0.2.1")).statusCode).toBe(403);
      expect((await enable(true)).json()).toMatchObject({ configured: { pixiv: true }, pixivWeb: false });
      expect(new PixivGallery(dir).enabled).toBe(true);
      const verified = await app.inject({ method: "POST", url: "/api/admin/site-accounts/pixiv/verify" });
      expect(verified.statusCode).toBe(200);
      expect(verified.json().sites).toContainEqual(expect.objectContaining({ site: "pixiv", hasGalleryDl: true, lastVerifiedAt: expect.any(String) }));
      expect((await app.inject(url + "discovery")).json().items).toMatchObject([{ id: "43" }]);
      const first = await app.inject(url + "latest");
      expect(first.json()).toMatchObject({ nextId: "42", items: [{ id: "43" }] });
      expect(first.body).not.toContain("full.jpg");
      expect(await gallery.original("43")).toBe("https://i.pximg.net/full.jpg");
      for (const query of ["discovery&page=2", "latest&page=2&lastId=42", "recommended", "recommended&page=2", "favorites", "following"]) {
        expect((await app.inject(url + query)).statusCode).toBe(200);
      }
      expect((await enable(false)).json().configured.pixiv).toBe(false);
      expect(new PixivGallery(dir).enabled).toBe(false);
      expect(await gallery.original("43")).toBeUndefined();
      expect((await app.inject(url + "latest")).statusCode).toBe(403);
      expect((await app.inject(url + "discovery")).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("serves repeated inline previews from memory and bypasses the cache for attachments", async () => {
    const app = Fastify();
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } }).png().toBuffer();
    const upstream = vi.fn(async () => new Response(new Uint8Array(png)));
    vi.stubGlobal("fetch", upstream);
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    const dataDir = makeTempDir("online-gallery-test-");
    const calls: RequestInit[] = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init) calls.push(init);
      return new Response(JSON.stringify({ error: false, body: { thumbnails: { illust: [] }, illust: { data: [] } } }), { status: 200 });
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
    const dataDir = makeTempDir("online-gallery-test-");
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

  it("keeps Pixiv feeds private, follows upstream IDs and advances past filtered posts", async () => {
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
    const calls: URL[] = [];
    const rows = ["9", "8", "7"].map(id => ({ id, url: "https://i.pximg.net/" + id + ".jpg", userName: "artist" }));
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push(url);
      expect(new Headers(init.headers).get("cookie")).toBe("PHPSESSID=123_session");
      const thumbnails = { illust: rows };
      const body = url.pathname === "/ajax/top/illust" ? { thumbnails, page: { recommend: { ids: ["7", "9"] } } }
        : url.pathname === "/ajax/discovery/artworks" ? { thumbnails, recommendedIllusts: [{ illustId: "8" }] }
        : url.pathname === "/ajax/follow_latest/illust" ? { thumbnails, page: { ids: ["9"] } }
        : { illusts: [...rows, { id: "6", isMasked: true }] };
      return Response.json({ error: false, body });
    });
    const endpoint = "/api/admin/online-gallery/search?source=pixiv&mode=";
    try {
      for (const mode of ["recommended", "discovery", "following", "latest"]) {
        expect((await app.inject(endpoint + mode)).statusCode).toBe(403);
      }
      expect((await app.inject(endpoint + "hot")).statusCode).toBe(400);
      expect((await app.inject(endpoint.replace("pixiv", "danbooru") + "following")).statusCode).toBe(400);
      expect((await app.inject(endpoint + "latest&lastId=invalid")).statusCode).toBe(400);
      expect(calls).toHaveLength(0);
      const login = await app.inject({ method: "PUT", url: "/api/admin/online-gallery/settings",
        payload: { source: "pixiv", pixivSessionId: "123_session" } });
      expect(login.statusCode).toBe(200);
      const recommended = await app.inject(endpoint + "recommended");
      expect(recommended.json().items.map((row: { id: string }) => row.id)).toEqual(["7", "9"]);
      expect((await app.inject(endpoint + "discovery")).json().items).toMatchObject([{ id: "8" }]);
      expect((await app.inject(endpoint + "following&page=2")).json().items).toMatchObject([{ id: "9" }]);
      expect(calls.at(-1)?.searchParams.get("p")).toBe("2");
      const latest = await app.inject(endpoint + "latest&page=2&lastId=10");
      expect(calls.at(-1)?.pathname).toBe("/ajax/illust/new");
      expect(calls.at(-1)?.searchParams.get("lastId")).toBe("10");
      expect(latest.json().items).toHaveLength(3);
      expect(latest.json().nextId).toBe("6");
      expect(latest.body).not.toContain("123_session");
    } finally {
      await app.close();
    }
  });

  it("preserves tags across batches and maps popular, random and Pixiv ranking modes", async () => {
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      calls.push(url);
      return Response.json(url.pathname === "/ranking.php"
        ? { contents: [{ illust_id: 45, rating_count: 2300, illust_page_count: "5", user_name: "name", url: "https://i.pximg.net/art.jpg" }] } : []);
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
      expect(result.json().items[0]).toMatchObject({ id: "45", author: "name", likes: 2300, pages: 5 });
      expect(calls[0].searchParams.get("only")).toBe("id,file_url,large_file_url,preview_file_url,tag_string_artist,tag_string,image_width,image_height,score,fav_count,rating");
      await app.inject(endpoint + "source=pixiv&mode=popular&period=monthly&date=2026-12-15");
      expect(calls.at(-1)?.searchParams.get("mode")).toBe("monthly");
      expect(calls.at(-1)?.searchParams.get("date")).toBe("20261215");
      await app.inject(endpoint + "source=danbooru&mode=popular&period=weekly&date=2026-12-15");
      expect(calls.at(-1)?.pathname).toBe("/explore/posts/popular.json");
      expect(calls.at(-1)?.searchParams.get("scale")).toBe("week");
      await app.inject(endpoint + "source=danbooru&mode=popular&period=hot");
      expect(calls.at(-1)?.searchParams.get("tags")).toBe("order:rank");
      expect((await app.inject(endpoint + "source=pixiv&mode=popular&period=daily&date=2026-02-30")).statusCode).toBe(400);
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
    registerOnlineGalleryRoutes(app, async () => true, makeTempDir("online-gallery-test-"));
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
