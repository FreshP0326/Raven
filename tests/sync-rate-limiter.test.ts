import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncRateLimiter, bucketForUrl, parseRetryAfterMs } from "../src/server/sync-rate-limiter.js";

describe("SyncRateLimiter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("separates API and CDN buckets across sites", () => {
    expect(bucketForUrl(new URL("https://danbooru.donmai.us/posts.json"), "api")).toBe("danbooru-api");
    expect(bucketForUrl(new URL("https://cdn.donmai.us/original/ab/cd.png"), "cdn")).toBe("danbooru-cdn");
    expect(bucketForUrl(new URL("https://gelbooru.com/index.php"), "api")).toBe("gelbooru-api");
    expect(bucketForUrl(new URL("https://img3.gelbooru.com/images/a.jpg"), "cdn")).toBe("gelbooru-cdn");
    expect(bucketForUrl(new URL("https://app-api.pixiv.net/v1/user/illusts"), "api")).toBe("pixiv-api");
    expect(bucketForUrl(new URL("https://oauth.secure.pixiv.net/auth/token"), "api")).toBe("pixiv-api");
    expect(bucketForUrl(new URL("https://i.pximg.net/img-original/a.png"), "cdn")).toBe("pixiv-cdn");
    expect(bucketForUrl(new URL("https://example.org/page"), "api")).toBe("gallery-api:example.org");
    expect(bucketForUrl(new URL("https://cdn.example.org/a.png"), "cdn")).toBe("gallery-cdn:cdn.example.org");
  });

  it("parses Retry-After numeric and HTTP-date headers with safe clamping", () => {
    const now = Date.UTC(2026, 11, 24, 0, 0, 0);
    expect(parseRetryAfterMs("5", 429, now)).toBe(5_000);
    expect(parseRetryAfterMs("0", 429, now)).toBe(2_000);
    expect(parseRetryAfterMs("999", 429, now)).toBe(999_000);
    expect(parseRetryAfterMs(new Date(now + 12_000).toUTCString(), 503, now)).toBe(12_000);
    expect(parseRetryAfterMs(null, 429, now)).toBe(15_000);
    expect(parseRetryAfterMs(null, 503, now)).toBe(3_000);
  });

  it("keeps distinct site buckets completely independent under concurrency caps", async () => {
    const limiter = new SyncRateLimiter({
      "danbooru-api": { baseRps: 20, minRps: 1, burst: 4, maxConcurrent: 1 },
      "gelbooru-api": { baseRps: 20, minRps: 1, burst: 4, maxConcurrent: 1 },
    });
    const relDan = await limiter.acquire("danbooru-api");
    const relGel = await limiter.acquire("gelbooru-api");
    expect(limiter.getSnapshot("danbooru-api").active).toBe(1);
    expect(limiter.getSnapshot("gelbooru-api").active).toBe(1);

    let danSecondAcquired = false;
    const waiting = limiter.acquire("danbooru-api").then((rel) => {
      danSecondAcquired = true;
      rel();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(danSecondAcquired).toBe(false);

    relDan();
    relGel();
    await waiting;
    expect(danSecondAcquired).toBe(true);
    expect(limiter.getSnapshot("danbooru-api").active).toBe(0);
    limiter.reset();
  });

  it("halves effective rate on 429 and recovers after consecutive successes", () => {
    const limiter = new SyncRateLimiter({
      "danbooru-api": { baseRps: 4, minRps: 0.5, burst: 4, maxConcurrent: 3 },
    });
    const waitMs = limiter.reportRateLimit("danbooru-api", 429, "7");
    expect(waitMs).toBe(7_000);
    expect(limiter.getSnapshot("danbooru-api").effectiveRps).toBe(2);

    for (let i = 0; i < 4; i++) limiter.reportSuccess("danbooru-api");
    expect(limiter.getSnapshot("danbooru-api").effectiveRps).toBe(2);

    limiter.reportSuccess("danbooru-api");
    expect(limiter.getSnapshot("danbooru-api").effectiveRps).toBe(2.5);
    limiter.reset();
  });

  it("releases only a single probe token immediately after a 429 cooldown instead of a full burst", async () => {
    vi.useFakeTimers();
    const limiter = new SyncRateLimiter({
      "danbooru-cdn": { baseRps: 2, minRps: 1, burst: 8, maxConcurrent: 8 },
    });
    const waitMs = limiter.reportRateLimit("danbooru-cdn", 429, "2");
    expect(waitMs).toBe(2_000);
    await vi.advanceTimersByTimeAsync(2_000);

    const rel1 = await limiter.acquire("danbooru-cdn");
    let secondImmediate = false;
    const secondWait = limiter.acquire("danbooru-cdn").then((rel) => {
      secondImmediate = true;
      rel();
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(secondImmediate).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    rel1();
    await secondWait;
    expect(secondImmediate).toBe(true);
    limiter.reset();
  });

  it("admits only eligible waiters with different per-request caps", async () => {
    const limiter = new SyncRateLimiter();
    const first = await limiter.acquire("danbooru-api");
    let granted = false;
    const strict = limiter.acquire("danbooru-api", undefined, 1).then(release => {
      granted = true;
      return release;
    });
    const second = await limiter.acquire("danbooru-api", undefined, 2);
    first();
    expect(granted).toBe(false);
    expect(limiter.getSnapshot("danbooru-api").active).toBe(1);
    second();
    const release = await strict;
    expect(granted).toBe(true);
    release();
    expect(limiter.getSnapshot("danbooru-api").active).toBe(0);
  });

  it("configures higher preset concurrency for known avatar API hosts while keeping unknown hosts strict", async () => {
    const limiter = new SyncRateLimiter();
    const bskyReleases = await Promise.all([
      limiter.acquire(bucketForUrl(new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles"), "api")),
      limiter.acquire(bucketForUrl(new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile"), "api")),
      limiter.acquire(bucketForUrl(new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile"), "api")),
      limiter.acquire(bucketForUrl(new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile"), "api")),
    ]);
    expect(limiter.getSnapshot("gallery-api:public.api.bsky.app").active).toBe(4);
    for (const rel of bskyReleases) rel();

    const vxReleases = await Promise.all([
      limiter.acquire(bucketForUrl(new URL("https://api.vxtwitter.com/a"), "api")),
      limiter.acquire(bucketForUrl(new URL("https://api.vxtwitter.com/b"), "api")),
      limiter.acquire(bucketForUrl(new URL("https://api.vxtwitter.com/c"), "api")),
    ]);
    expect(limiter.getSnapshot("gallery-api:api.vxtwitter.com").active).toBe(3);
    for (const rel of vxReleases) rel();

    const unknownBucket = bucketForUrl(new URL("https://example.org/api"), "api");
    expect(unknownBucket).toBe("gallery-api:example.org");
    const relUnknown = await limiter.acquire(unknownBucket);
    let secondAcquired = false;
    const waiting = limiter.acquire(unknownBucket).then((rel) => {
      secondAcquired = true;
      rel();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondAcquired).toBe(false);
    relUnknown();
    await waiting;
    expect(secondAcquired).toBe(true);
    limiter.reset();
  });

  it("cleans up aborted waiters without leaking active slots", async () => {
    const limiter = new SyncRateLimiter({
      "pixiv-api": { baseRps: 10, minRps: 1, burst: 2, maxConcurrent: 1 },
    });
    const rel = await limiter.acquire("pixiv-api");
    const ac = new AbortController();
    const pending = limiter.acquire("pixiv-api", ac.signal);
    ac.abort();
    await expect(pending).rejects.toThrow();
    rel();
    expect(limiter.getSnapshot("pixiv-api").active).toBe(0);

    const rel2 = await limiter.acquire("pixiv-api");
    rel2();
    expect(limiter.getSnapshot("pixiv-api").active).toBe(0);
    limiter.reset();
  });
});
