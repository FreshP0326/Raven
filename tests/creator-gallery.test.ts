import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFollowing } from "../src/server/vault/internal/creator-discovery.js";
import {
  buildRangeSpec,
  clearPixivAvatarCache,
  clearPixivTokenCache,
  enumerateDanbooruFeed,
  enumerateDanbooruNative,
  enumerateGelbooruBatch,
  enumerateGelbooruFeed,
  enumeratePixivFollowFeed,
  enumeratePixivNative,
  galleryTransport,
  getCachedPixivAvatarUrl,
  matchesRules,
  parseCustomPosts,
  parsePosts,
  postKey,
  postUrl,
  safeMediaUrl,
  writeGalleryDlTempConfig,
} from "../src/server/creator-gallery.js";
import { clearSiteAccountsKeyCache, saveSiteAccount } from "../src/server/site-accounts.js";
import { syncRateLimiter } from "../src/server/sync-rate-limiter.js";

const tempDirs: string[] = [];
async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "creator-gallery-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearPixivTokenCache();
  clearPixivAvatarCache();
  clearSiteAccountsKeyCache();
  syncRateLimiter.reset();
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("creator gallery transport", () => {
  it("passes a standalone Netscape cookie file to the matching extractor", async () => {
    const credential = ".example.org\tTRUE\t/\tTRUE\t0\tpreference\tcompact";
    const config = await writeGalleryDlTempConfig({ generic: { pinterest: { credential } } });
    if (!config) throw new Error("Missing gallery-dl config");
    tempDirs.push(config.dir);
    const cookies = join(config.dir, "pinterest-cookies.txt");
    expect(JSON.parse(await readFile(config.configPath, "utf8"))).toEqual({ extractor: { pinterest: { cookies } } });
    expect(await readFile(cookies, "utf8")).toContain(credential);
  });

  it("accepts list and space-separated tags, normalizes ratings and requires all requested tags", () => {
    const hash = "ABCDEF01".repeat(4);
    const posts = parsePosts("gelbooru", [
      "21\t" + hash + "\tg\t['woodcut', 'sea']",
      "22\tNone\tgeneral\tsea woodcut night",
      "23\tNone\tg\twoodcut",
      "24\tNone\tNone\tsea woodcut",
    ].join("\r\n"));
    expect(posts.filter(matchesRules({ ratings: ["general"], includeTags: ["SEA", "woodcut"], excludeTags: ["night"] })))
      .toEqual([{ provider: "gelbooru", id: "21", md5: hash.toLowerCase(), rating: "g", tags: ["woodcut", "sea"] }]);
    expect(postUrl(posts[0])).toBe("https://gelbooru.com/index.php?page=post&s=view&id=21");
    expect(postUrl({ ...posts[0], provider: "danbooru" })).toBe("https://danbooru.donmai.us/posts/21");
  });

  it("parses optional trailing direct media URLs on booru, pixiv, and custom posts", () => {
    const [dan] = parsePosts("danbooru", "99\tNone\tg\tsea\thttps://cdn.donmai.us/original/ab/cd.png");
    expect(dan.mediaUrl).toBe("https://cdn.donmai.us/original/ab/cd.png");

    const [px] = parsePosts("pixiv", "123\tNone\t0\tsea\t0\t2\thttps://i.pximg.net/img-original/img/123_p0.png");
    expect(px.mediaUrl).toBe("https://i.pximg.net/img-original/img/123_p0.png");
    expect(px.referer).toBe("https://www.pixiv.net/");

    const [custom] = parseCustomPosts("photos\t42\tphoto\t1\tNone\tg\tsea\thttps://pbs.twimg.com/media/abc.jpg", "https://example.org/photos");
    expect(custom.mediaUrl).toBe("https://pbs.twimg.com/media/abc.jpg");
  });

  it("validates safeMediaUrl against SSRF and host allowlists", () => {
    expect(safeMediaUrl("danbooru", "https://cdn.donmai.us/original/1.png")).toBe("https://cdn.donmai.us/original/1.png");
    expect(safeMediaUrl("danbooru", "http://cdn.donmai.us/original/1.png")).toBeUndefined();
    expect(safeMediaUrl("danbooru", "https://cdn.donmai.us:8443/original/1.png")).toBeUndefined();
    expect(safeMediaUrl("danbooru", "https://evil.example/1.png")).toBeUndefined();
    expect(safeMediaUrl("gelbooru", "https://img3.gelbooru.com/images/1.jpg")).toBe("https://img3.gelbooru.com/images/1.jpg");
    expect(safeMediaUrl("pixiv", "https://i.pximg.net/img-original/1.png")).toBe("https://i.pximg.net/img-original/1.png");
    expect(safeMediaUrl("gallery", "https://pbs.twimg.com/media/a.jpg")).toBe("https://pbs.twimg.com/media/a.jpg");
    expect(safeMediaUrl("gallery", "https://media.example.org/a.png", "https://example.org/gallery")).toBe("https://media.example.org/a.png");
    expect(safeMediaUrl("gallery", "https://127.0.0.1/a.png", "https://127.0.0.1/gallery")).toBeUndefined();
    expect(safeMediaUrl("gallery", "https://[::ffff:127.0.0.1]/a.png", "https://example.org/gallery")).toBeUndefined();
    expect(safeMediaUrl("gallery", "https://10.0.0.5/a.png", "https://example.org/gallery")).toBeUndefined();
    expect(safeMediaUrl("gallery", "https://169.254.169.254/latest/meta-data", "https://example.org/gallery")).toBeUndefined();
    expect(safeMediaUrl("gallery", "https://cdn.bsky.app/stream.m3u8")).toBeUndefined();
    expect(safeMediaUrl("gallery", "ytdl:https://example.org/video")).toBeUndefined();
  });

  it("compacts gallery-dl --range specifications", () => {
    expect(buildRangeSpec([1, 2, 3, 7, 9, 10, 10, 2])).toBe("1-3,7,9-10");
    expect(buildRangeSpec([5])).toBe("5");
    expect(buildRangeSpec([])).toBe("");
  });

  it("keeps Pixiv page identities separate and de-duplicates following records", () => {
    const pages = parsePosts("pixiv", "123\tNone\t0\tsea\t0\t2\n123\tNone\t0\tsea\t1\t2");
    expect(pages.map(postKey)).toEqual(["pixiv:123:p0", "pixiv:123:p1"]);
    expect(pages.every(matchesRules({ ratings: ["general"] }))).toBe(true);
    expect(() => parsePosts("pixiv", "123\tNone\t0\tsea\t2\t2")).toThrow();
    const line = JSON.stringify([6, "https://www.pixiv.net/users/42", { id: 42, name: "Sample", account: "sample" }]);
    expect(parseFollowing([line, "invalid", line].join("\n"))).toEqual([{ provider: "pixiv", id: "42", name: "Sample", alias: "sample" }]);
  });

  it("keeps custom gallery identities stable when the remote order changes", () => {
    const url = "https://example.org/photos";
    const row = "photos\t42\tphoto\t1\tNone\tg\tsea";
    const next = row.replace("42", "43");
    const first = parseCustomPosts(row, url)[0];
    const moved = parseCustomPosts(next + "\n" + row, url);
    expect(moved[1].custom?.position).toBe(2);
    expect(postKey(first)).toBe(postKey(moved[1]));
    expect(postKey(first)).not.toBe(postKey(moved[0]));
    expect(() => parseCustomPosts("unknown", url)).toThrow();
  });

  it("rejects malformed enumerations before advancing the last successful scan", () => {
    expect(() => parsePosts("danbooru", "invalid\tNone\tg\twoodcut")).toThrow();
    expect(() => parsePosts("danbooru", "12\tNone\tg")).toThrow();
    expect(() => matchesRules({ excludeTags: "night" })).toThrow();
  });

  it("enumerates Danbooru natively with limit=200, id:>afterId, keyset paging and 422 fallback", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const u = String(input);
      urls.push(u);
      if (u.includes("id%3A%3E100") || u.includes("id:>100")) {
        return new Response("tag limit", { status: 422 });
      }
      if (!u.includes("page=b")) {
        const rows = Array.from({ length: 200 }, (_, i) => ({
          id: 350 - i,
          md5: "a".repeat(32),
          rating: "g",
          tag_string: "artist1 sea",
          file_url: `https://cdn.donmai.us/original/${350 - i}.png`,
          created_at: "2026-12-20T00:00:00Z",
        }));
        return Response.json(rows);
      }
      return Response.json([
        { id: 150, md5: "b".repeat(32), rating: "g", tag_string: "artist1", file_url: "https://cdn.donmai.us/original/150.png" },
        { id: 99, md5: "c".repeat(32), rating: "g", tag_string: "artist1", file_url: "https://cdn.donmai.us/original/99.png" },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const posts = await enumerateDanbooruNative(
      { provider: "danbooru", tag: "artist1", afterId: "100" },
      AbortSignal.timeout(5000),
    );
    expect(urls[0]).toContain("limit=200");
    expect(urls[2]).toContain("page=b151");
    expect(posts).toHaveLength(201);
    expect(posts.every((p) => Number(p.id) > 100)).toBe(true);
    expect(posts[0].mediaUrl).toBe("https://cdn.donmai.us/original/350.png");
  });

  it("batches multiple incremental Gelbooru artists into one OR API request", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      urls.push(String(input));
      return Response.json({
        post: [
          {
            id: 500,
            md5: "d".repeat(32),
            rating: "general",
            tags: "alice tom&amp;jerry",
            file_url: "https://img3.gelbooru.com/images/500.jpg",
            created_at: "Sun Dec 20 12:00:00 +0000 2026",
          },
          {
            id: 400,
            md5: "e".repeat(32),
            rating: "general",
            tags: "bob",
            file_url: "https://img3.gelbooru.com/images/400.jpg",
            created_at: "Sun Dec 20 11:00:00 +0000 2026",
          },
          {
            id: 250,
            md5: "f".repeat(32),
            rating: "general",
            tags: "alice",
            file_url: "https://img3.gelbooru.com/images/250.jpg",
            created_at: "Sun Dec 20 10:00:00 +0000 2026",
          },
        ],
      });
    }));

    const results = await enumerateGelbooruBatch(
      [
        { provider: "gelbooru", tag: "alice", afterId: "300" },
        { provider: "gelbooru", tag: "bob", afterId: "200" },
      ],
      AbortSignal.timeout(5000),
    );
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get("tags")).toBe("{ alice ~ bob } id:>200");
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject({ status: "fulfilled" });
    if (results[0].status === "fulfilled") {
      expect(results[0].value.map((p) => p.id)).toEqual(["500"]);
      expect(results[0].value[0].tags).toContain("tom&jerry");
    }
    if (results[1].status === "fulfilled") {
      expect(results[1].value.map((p) => p.id)).toEqual(["400"]);
    }
  });

  it("caches Pixiv OAuth access tokens and expands multi-page artworks natively", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("RAVEN_DISABLE_DPAPI", "1");
    await saveSiteAccount(dataDir, "pixiv", { refreshToken: "r".repeat(32) });

    let oauthCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("oauth.secure.pixiv.net")) {
        oauthCalls += 1;
        return Response.json({ access_token: "tok-123", expires_in: 3600 });
      }
      return Response.json({
        illusts: [
          {
            id: 999,
            type: "illust",
            x_restrict: 0,
            page_count: 2,
            tags: [{ name: "landscape" }],
            create_date: "2026-12-20T00:00:00+09:00",
            meta_pages: [
              { image_urls: { original: "https://i.pximg.net/img-original/999_p0.png" } },
              { image_urls: { original: "https://i.pximg.net/img-original/999_p1.png" } },
            ],
          },
          {
            id: 500,
            type: "illust",
            x_restrict: 0,
            page_count: 1,
            tags: [],
            create_date: "2026-12-19T00:00:00+09:00",
            meta_single_page: { original_image_url: "https://i.pximg.net/img-original/500_p0.png" },
          },
        ],
        next_url: null,
      });
    }));

    const first = await enumeratePixivNative({ provider: "pixiv", tag: "42", afterId: "600" }, AbortSignal.timeout(5000));
    const second = await enumeratePixivNative({ provider: "pixiv", tag: "42", afterId: "600" }, AbortSignal.timeout(5000));
    expect(oauthCalls).toBe(1);
    expect(first?.map((p) => [postKey(p), p.mediaUrl])).toEqual([
      ["pixiv:999:p0", "https://i.pximg.net/img-original/999_p0.png"],
      ["pixiv:999:p1", "https://i.pximg.net/img-original/999_p1.png"],
    ]);
    expect(second).toHaveLength(2);
  });

  it("sends the Gelbooru post referer even for saved plans without one", async () => {
    const dir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dir);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#4477aa" } }).png().toBuffer();
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) =>
      new Headers(init?.headers).get("referer") === "https://gelbooru.com/index.php?page=post&s=view&id=2989885"
        ? new Response(new Uint8Array(png))
        : new Response("<!DOCTYPE html><html></html>", { headers: { "content-type": "text/html" } }),
    );
    const result = await galleryTransport.downloadDirect!(
      { provider: "gelbooru", id: "2989885", md5: "", rating: "g", tags: [], mediaUrl: "https://img4.gelbooru.com//images/test.png" },
      join(dir, "original"), AbortSignal.timeout(5000),
    );
    expect(result?.ext).toBe("png");
  });

  it("streams downloadDirect in one pass computing md5, sha256, ext and rejecting mismatches", async () => {
    const dir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dir);
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#4477aa" } }).png().toBuffer();
    const expectedMd5 = createHash("md5").update(png).digest("hex");
    const expectedSha256 = createHash("sha256").update(png).digest("hex");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(png), {
      status: 200,
      headers: { "content-length": String(png.length) },
    })));

    const okPath = join(dir, "ok.bin");
    const result = await galleryTransport.downloadDirect!(
      { provider: "danbooru", id: "1", md5: expectedMd5, rating: "g", tags: [], mediaUrl: "https://cdn.donmai.us/original/1.png" },
      okPath,
      AbortSignal.timeout(5000),
    );
    expect(result).toEqual({ ext: "png", size: png.length, md5: expectedMd5, sha256: expectedSha256 });

    const badPath = join(dir, "bad.bin");
    await expect(
      galleryTransport.downloadDirect!(
        { provider: "danbooru", id: "1", md5: "0".repeat(32), rating: "g", tags: [], mediaUrl: "https://cdn.donmai.us/original/1.png" },
        badPath,
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow("与来源记录不一致");
    await expect(stat(badPath)).rejects.toThrow();
  });

  it("fans out Danbooru global feed with safe maxId and tags.json post_count pre-filter", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    const urls: string[] = [];
    const now = Date.now();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      urls.push(u.href);
      if (u.pathname === "/posts.json") {
        return Response.json([
          {
            id: 1200,
            md5: "a".repeat(32),
            rating: "g",
            tag_string: "artist_a solo",
            tag_string_artist: "artist_a",
            file_url: "https://cdn.donmai.us/original/1200.png",
          },
          {
            id: 900,
            md5: "b".repeat(32),
            rating: "g",
            tag_string: "other",
            tag_string_artist: "other",
            file_url: "https://cdn.donmai.us/original/900.png",
          },
        ]);
      }
      if (u.pathname === "/tags.json") {
        return Response.json([
          { name: "artist_zero", post_count: 0 },
          { name: "artist_same_fresh", post_count: 42 },
          { name: "artist_same_stale", post_count: 77 },
          { name: "artist_changed", post_count: 11 },
        ]);
      }
      throw new Error("unexpected URL " + u.href);
    }));

    const results = await enumerateDanbooruFeed(
      [
        { provider: "danbooru", tag: "artist_a", afterId: "1000" },
        { provider: "danbooru", tag: "artist_b", afterId: "1000" },
        { provider: "danbooru", tag: "artist_c", afterId: "1000" },
        { provider: "danbooru", tag: "artist_d", afterId: "1000" },
        { provider: "danbooru", tag: "artist_e", afterId: "1000" },
        { provider: "danbooru", tag: "artist_zero" },
        { provider: "danbooru", tag: "artist_same_fresh", lastPostCount: 42, postCountVerifiedAt: now - 60_000 },
        { provider: "danbooru", tag: "artist_same_stale", lastPostCount: 77, postCountVerifiedAt: now - 8 * 24 * 3600_000 },
        { provider: "danbooru", tag: "artist_changed", lastPostCount: 10, postCountVerifiedAt: now - 60_000 },
      ],
      AbortSignal.timeout(10_000),
    );
    expect(urls.filter((u) => u.includes("/posts.json"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("/tags.json"))).toHaveLength(1);
    expect(results[0]).toMatchObject({ maxId: "1200" });
    expect(results[0]?.posts.map((p) => p.id)).toEqual(["1200"]);
    expect(results[1]).toEqual({ posts: [], maxId: "1150" });
    expect(results[5]).toEqual({ posts: [], postCount: 0 });
    expect(results[6]).toEqual({ posts: [], postCount: 42 });
    expect(results[7]).toBeNull();
    expect(results[8]).toBeNull();
  }, 15_000);

  it("supports hyphenated Gelbooru tags, partitions afterId vs date-only, and keeps completed targets on overflow", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      urls.push(u.href);
      const tags = u.searchParams.get("tags") ?? "";
      if (tags.includes("id:<")) {
        const upper = Number(tags.match(/id:<(\d+)/)![1]);
        return Response.json({
          post: Array.from({ length: 100 }, (_, i) => ({
            id: upper - 1 - i,
            md5: "d".repeat(32),
            rating: "general",
            tags: i === 0 ? "artist-one" : "artist-two",
            file_url: `https://img3.gelbooru.com/images/${upper - 1 - i}.jpg`,
            created_at: "Sun Dec 20 12:00:00 +0000 2026",
          })),
        });
      }
      if (tags.includes("artist-one")) {
        return Response.json({
          post: Array.from({ length: 100 }, (_, i) => ({
            id: 2000 - i,
            md5: "d".repeat(32),
            rating: "general",
            tags: i === 0 ? "artist-one" : "artist-two",
            file_url: `https://img3.gelbooru.com/images/${2000 - i}.jpg`,
            created_at: "Sun Dec 20 12:00:00 +0000 2026",
          })),
        });
      }
      if (tags.includes("date-a")) {
        return Response.json({ post: [] });
      }
      // Standalone fallback for unreached artist-two (afterId 100).
      return Response.json({
        post: [
          {
            id: 150,
            md5: "e".repeat(32),
            rating: "general",
            tags: "artist-two",
            file_url: "https://img3.gelbooru.com/images/150.jpg",
          },
        ],
      });
    }));

    const results = await enumerateGelbooruBatch(
      [
        { provider: "gelbooru", tag: "artist-one", afterId: "1500" },
        { provider: "gelbooru", tag: "artist-two", afterId: "100" },
        { provider: "gelbooru", tag: "date-a", after: "2026-12-19T00:00:00Z" },
        { provider: "gelbooru", tag: "date-b", after: "2026-12-18T00:00:00Z" },
      ],
      AbortSignal.timeout(15_000),
    );
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    if (results[0].status === "fulfilled") {
      expect(results[0].value.some((p) => p.id === "2000")).toBe(true);
    }
    expect(results[1]).toMatchObject({ status: "fulfilled" });
    if (results[1].status === "fulfilled") {
      expect(results[1].value.some((p) => p.id === "150")).toBe(true);
    }
    // artist-one reached cutoff inside the batch and must NOT trigger a standalone query.
    expect(urls.some((u) => {
      const t = new URL(u).searchParams.get("tags") ?? "";
      return t.startsWith("artist-one");
    })).toBe(false);
    expect(urls.some((u) => {
      const t = new URL(u).searchParams.get("tags") ?? "";
      return t.startsWith("artist-two");
    })).toBe(true);
    // date-only sources must be in their own chunk separate from afterId sources.
    expect(urls.some((u) => {
      const t = new URL(u).searchParams.get("tags") ?? "";
      return t.includes("date-a") && !t.includes("artist-one");
    })).toBe(true);
  }, 15_000);

  it("fans out Gelbooru global feed across 20+ creators", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    let globalCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      if (!u.searchParams.has("tags")) globalCalls += 1;
      return Response.json({
        post: [
          {
            id: 5000,
            md5: "a".repeat(32),
            rating: "general",
            tags: "g_artist_0",
            file_url: "https://img3.gelbooru.com/images/5000.jpg",
          },
          {
            id: 4000,
            md5: "b".repeat(32),
            rating: "general",
            tags: "other_tag",
            file_url: "https://img3.gelbooru.com/images/4000.jpg",
          },
        ],
      });
    }));

    const sources = Array.from({ length: 22 }, (_, i) => ({
      provider: "gelbooru" as const,
      tag: `g_artist_${i}`,
      afterId: "4500",
    }));
    const entries = await enumerateGelbooruFeed(sources, AbortSignal.timeout(10_000));
    expect(globalCalls).toBe(1);
    expect(entries[0]?.posts.map((p) => p.id)).toEqual(["5000"]);
    expect(entries[0]?.maxId).toBe("5000");
    expect(entries[1]).toEqual({ posts: [], maxId: "4950" });
    expect(entries.every((e) => e !== null)).toBe(true);
  }, 15_000);

  it("distributes Pixiv follow feed only to followed artists and caches profile_image_urls", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("RAVEN_DISABLE_DPAPI", "1");
    await saveSiteAccount(dataDir, "pixiv", { refreshToken: "r".repeat(32) });

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      if (u.host === "oauth.secure.pixiv.net") {
        return Response.json({ access_token: "tok", expires_in: 3600, user: { id: 999 } });
      }
      if (u.pathname === "/v1/user/following") {
        if (u.searchParams.get("restrict") === "public") {
          return Response.json({
            user_previews: [
              { user: { id: 101, profile_image_urls: { medium: "https://i.pximg.net/user-profile/img/101.png" } } },
              { user: { id: 102, profile_image_urls: { medium: "https://i.pximg.net/user-profile/img/102.png" } } },
              { user: { id: 103, profile_image_urls: { medium: "https://i.pximg.net/user-profile/img/103.png" } } },
            ],
            next_url: null,
          });
        }
        return Response.json({ user_previews: [], next_url: null });
      }
      if (u.pathname === "/v2/illust/follow") {
        return Response.json({
          illusts: [
            {
              id: 800,
              type: "illust",
              x_restrict: 0,
              page_count: 1,
              tags: [{ name: "sky" }],
              user: { id: 101, profile_image_urls: { medium: "https://i.pximg.net/user-profile/img/101_fresh.png" } },
              meta_single_page: { original_image_url: "https://i.pximg.net/img-original/800_p0.png" },
            },
            {
              id: 500,
              type: "illust",
              x_restrict: 0,
              page_count: 1,
              tags: [],
              user: { id: 102 },
              meta_single_page: { original_image_url: "https://i.pximg.net/img-original/500_p0.png" },
            },
          ],
          next_url: null,
        });
      }
      throw new Error("unexpected URL " + u.href);
    }));

    const entries = await enumeratePixivFollowFeed(
      [
        { provider: "pixiv", tag: "101", afterId: "600" },
        { provider: "pixiv", tag: "102", afterId: "600" },
        { provider: "pixiv", tag: "103", afterId: "600" },
        { provider: "pixiv", tag: "404", afterId: "600" },
      ],
      AbortSignal.timeout(15_000),
    );
    expect(entries[0]?.posts.map((p) => p.id)).toEqual(["800"]);
    expect(entries[1]).toEqual({ posts: [], maxId: "750" });
    expect(entries[2]).toEqual({ posts: [], maxId: "750" });
    expect(entries[3]).toBeNull();
    expect(getCachedPixivAvatarUrl("101")).toBe("https://i.pximg.net/user-profile/img/101_fresh.png");
    expect(getCachedPixivAvatarUrl("102")).toBe("https://i.pximg.net/user-profile/img/102.png");
  }, 15_000);

  it("enumerates Pixiv natively with PHPSESSID Web AJAX fast-skip and page expansion", async () => {
    const dataDir = await makeTempDir();
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("RAVEN_DISABLE_DPAPI", "1");
    await saveSiteAccount(dataDir, "pixiv", { phpsessid: "12345_session" });

    const calls: string[] = [];
    let hasNew = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      calls.push(u.pathname);
      if (u.pathname === "/ajax/user/55/profile/all") {
        return Response.json({
          error: false,
          body: { illusts: hasNew ? { "700": null, "500": null } : { "500": null }, manga: {} },
        });
      }
      if (u.pathname === "/ajax/user/55/profile/illusts") {
        return Response.json({
          error: false,
          body: {
            works: {
              "700": { id: "700", pageCount: 2, xRestrict: 0, tags: ["cat"], illustType: 0, createDate: "2026-12-20T00:00:00+09:00" },
            },
          },
        });
      }
      if (u.pathname === "/ajax/illust/700/pages") {
        return Response.json({
          error: false,
          body: [
            { urls: { original: "https://i.pximg.net/img-original/700_p0.png" } },
            { urls: { original: "https://i.pximg.net/img-original/700_p1.png" } },
          ],
        });
      }
      throw new Error("unexpected URL " + u.href);
    }));

    const empty = await enumeratePixivNative({ provider: "pixiv", tag: "55", afterId: "600" }, AbortSignal.timeout(10_000));
    expect(empty).toEqual([]);
    expect(calls).toEqual(["/ajax/user/55/profile/all"]);

    hasNew = true;
    calls.length = 0;
    const posts = await enumeratePixivNative({ provider: "pixiv", tag: "55", afterId: "600" }, AbortSignal.timeout(10_000));
    expect(posts?.map((p) => [postKey(p), p.mediaUrl])).toEqual([
      ["pixiv:700:p0", "https://i.pximg.net/img-original/700_p0.png"],
      ["pixiv:700:p1", "https://i.pximg.net/img-original/700_p1.png"],
    ]);
    expect(calls).toEqual([
      "/ajax/user/55/profile/all",
      "/ajax/user/55/profile/illusts",
      "/ajax/illust/700/pages",
    ]);
  }, 15_000);
});
