import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer as streamToBuffer } from "node:stream/consumers";
import Database from "better-sqlite3";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertAsset } from "../../src/server/creator-conversion.js";
import { CreatorSync } from "../../src/server/creator-sync.js";
import { checkRemoteBatch } from "../../src/server/creator-lookup.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import {
  clearDanbooruOrCache,
  clearDanbooruTagCountCache,
  enumerateDanbooruFeed,
  enumerateDanbooruNative,
  galleryTransport,
  parseCustomPosts,
  type GalleryTransport,
  type Post,
  type Source,
} from "../../src/server/creator-gallery.js";
import { clearSiteAccountsKeyCache, saveSiteAccount } from "../../src/server/site-accounts.js";
import { syncRateLimiter } from "../../src/server/sync-rate-limiter.js";
import type { VaultApplicationService } from "../../src/server/vault/index.js";

async function withVault(
  transport: GalleryTransport,
  run: (vault: VaultApplicationService, sync: CreatorSync, root: string) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "creator-sync-perf-"));
  const profiles = new LibraryProfileStore(join(root, "data"), join(root, "unused.library"));
  const profile = await profiles.createVault(join(root, "Test.vault"), "Test");
  await profiles.activate(profile.id);
  const manager = new LibraryEngineManager(profiles, join(root, "data"), { readPoolSize: 1, bypassFreeSpaceCheck: true });
  const sync = new CreatorSync(() => manager.getVaultService(), transport);
  try {
    expect((await manager.tryMountActiveOnStartup()).ok).toBe(true);
    await run(manager.getVaultService()!, sync, root);
  } finally {
    sync.close();
    await manager.safeEjectIfVault();
    rmSync(root, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearSiteAccountsKeyCache();
  clearDanbooruTagCountCache();
  clearDanbooruOrCache();
  syncRateLimiter.reset();
});

describe("creator sync performance & durability", () => {
  it("keeps an oversized original during automatic AVIF conversion and reports the limit on manual conversion", async () => {
    await withVault(galleryTransport, async (vault, _sync, root) => {
      const sourcePath = join(root, "long.png");
      await sharp({ create: { width: 16385, height: 2, channels: 3, background: "#3377aa" } }).png().toFile(sourcePath);
      const asset = await vault.importFile({ sourcePath, name: "long", ext: "png" });
      const options = { ...(await vault.creatorSettings()).conversion, format: "avif", minBytes: 0, replace: true };
      await vault.enqueueCreatorTasks({ kind: "convert", targets: [asset.assetUid], options });
      const task = await vault.takeCreatorTask(true);
      if (!task) throw new Error("Missing conversion task");
      const auto = { ...task, options: { ...task.options, planId: "sync" } };
      await expect(convertAsset(vault, auto, AbortSignal.timeout(5000))).resolves.toContain("跳过转码并保留原图");
      await expect(convertAsset(vault, task, AbortSignal.timeout(5000))).rejects.toThrow("AVIF 的 16384 像素上限");
      expect(await vault.getAssetDetail(asset.assetUid)).toMatchObject({ ext: "png", content_hash: asset.contentHash });
    });
  });

  it("runs distinct providers concurrently while keeping same-provider tasks serialized", async () => {
    const activeByProvider = new Map<string, number>();
    let maxSameProvider = 0;
    let maxDistinctProviders = 0;
    let gelbooruRelease!: () => void;
    let pixivRelease!: () => void;
    const bothEntered = Promise.withResolvers<void>();
    const gated = new Set<string>();
    let entered = 0;

    await withVault(
      {
        async enumerate({ provider }) {
          const cur = (activeByProvider.get(provider) ?? 0) + 1;
          activeByProvider.set(provider, cur);
          maxSameProvider = Math.max(maxSameProvider, cur);
          maxDistinctProviders = Math.max(maxDistinctProviders, [...activeByProvider.values()].filter((n) => n > 0).length);
          if (!gated.has(provider) && (provider === "gelbooru" || provider === "pixiv")) {
            gated.add(provider);
            entered += 1;
            if (entered === 2) bothEntered.resolve();
            await new Promise<void>((resolve) => {
              if (provider === "gelbooru") gelbooruRelease = resolve;
              else pixivRelease = resolve;
            });
          }
          activeByProvider.set(provider, (activeByProvider.get(provider) ?? 1) - 1);
          return [];
        },
        async download() {
          throw new Error("unused");
        },
      },
      async (vault, sync) => {
        const g1 = await vault.changeCreator({ action: "create", name: "G1" });
        const g2 = await vault.changeCreator({ action: "create", name: "G2" });
        const p1 = await vault.changeCreator({ action: "create", name: "P1" });
        await vault.changeCreator({ action: "setSource", id: g1, provider: "gelbooru", tag: "g1" });
        await vault.changeCreator({ action: "setSource", id: g2, provider: "gelbooru", tag: "g2" });
        await vault.changeCreator({ action: "setSource", id: p1, provider: "pixiv", tag: "111" });
        await vault.changeCreator({ action: "subscription", id: g1, policy: { mode: "priority", order: ["gelbooru"], review: false } });
        await vault.changeCreator({ action: "subscription", id: g2, policy: { mode: "priority", order: ["gelbooru"], review: false } });
        await vault.changeCreator({ action: "subscription", id: p1, policy: { mode: "priority", order: ["pixiv"], review: false } });

        await vault.enqueueCreatorTasks({ kind: "sync", targets: [g1, g2, p1] });
        const drainPromise = sync.drain();
        await Promise.race([
          bothEntered.promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("providers did not overlap")), 5_000)),
        ]);
        gelbooruRelease();
        pixivRelease();
        await drainPromise;

        expect(maxDistinctProviders).toBeGreaterThanOrEqual(2);
        expect(maxSameProvider).toBe(1);
        expect((await vault.creatorTasks()).tasks.every((t) => t.state === "completed")).toBe(true);
      },
    );
  }, 20_000);

  it("scans the next creator during downloads but defers claiming their task", async () => {
    const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: "green" } }).png().toBuffer();
    const downloading = Promise.withResolvers<void>();
    const scanned = Promise.withResolvers<void>();
    const tags: string[] = [];
    await withVault({
      async enumerate({ provider, tag }) {
        tags.push(tag);
        if (tag === "first") return [{ provider, id: "12", md5: "", rating: "g", tags: [] }];
        await downloading.promise;
        scanned.resolve();
        return [];
      },
      async download(_post, dir) {
        downloading.resolve();
        await scanned.promise;
        writeFileSync(join(dir, "original"), image);
      },
    }, async (vault, sync) => {
      const targets: string[] = [];
      for (const tag of ["first", "second"]) {
        const id = await vault.changeCreator({ action: "create", name: tag });
        await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag });
        await vault.changeCreator({ action: "subscription", id, policy: { mode: "priority", order: ["gelbooru"], review: false } });
        targets.push(id);
      }
      await vault.enqueueCreatorTasks({ kind: "sync", targets });
      await sync.drain();
      expect(tags).toEqual(["first", "second"]);
      expect((await vault.creatorTasks()).tasks.map(t => t.state)).toEqual(["completed", "completed"]);
    });
  }, 15000);

  it("pipelines sliding-window direct downloads with batched commits, zero 500ms sleeps, and same-batch MD5 dedup", async () => {
    const count = 16;
    const buffers: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      // Reuse buffer 0 for item 15 to verify same-batch MD5 deduplication.
      if (i === 15) {
        buffers.push(buffers[0]);
      } else {
        buffers.push(
          await sharp({
            create: {
              width: 32,
              height: 32,
              channels: 3,
              background: { r: (i * 19) % 255, g: (i * 37) % 255, b: (i * 73) % 255 },
            },
          }).png().toBuffer(),
        );
      }
    }
    const md5s = buffers.map((b) => createHash("md5").update(b).digest("hex"));
    const sha256s = buffers.map((b) => createHash("sha256").update(b).digest("hex"));
    let inFlight = 0;
    let maxInFlight = 0;

    await withVault(
      {
        async enumerate({ provider }) {
          return Array.from({ length: count }, (_, i): Post => ({
            provider,
            id: String(1000 + i),
            md5: "",
            rating: "g",
            tags: ["batch_test"],
            mediaUrl: `https://img3.gelbooru.com/images/${1000 + i}.png`,
          }));
        },
        async download() {
          throw new Error("should use downloadDirect");
        },
        async downloadDirect(post, targetPath) {
          const idx = Number(post.id) - 1000;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          writeFileSync(targetPath, buffers[idx]);
          inFlight -= 1;
          return { ext: "png", size: buffers[idx].length, md5: md5s[idx], sha256: sha256s[idx] };
        },
      },
      async (vault, sync) => {
        const id = await vault.changeCreator({ action: "create", name: "FastArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: "fast_artist" });
        await vault.creatorSettings({ downloads: 6 });

        const { plan } = await sync.handle(vault, { action: "preview", creatorId: id });
        const startedAt = Date.now();
        const { completed } = await sync.handle(vault, { action: "start", creatorId: id, planId: plan!.id });
        const elapsedMs = Date.now() - startedAt;

        expect(completed).toMatchObject({ total: count, next: count, imported: count - 1 });
        expect((await vault.listCreators()).creators[0].count).toBe(count - 1);
        expect(maxInFlight).toBeGreaterThanOrEqual(2);
        const hash = sha256s[0];
        const thumb = join(vault.getCanonicalVaultRoot(), "derived", "thumbs", hash.slice(0, 2), hash.slice(2, 3),
          `${hash}_v1_480.webp`);
        expect(await sharp(thumb).metadata()).toMatchObject({ format: "webp", width: 32, height: 32 });
        // Serial 500 ms sleeps alone would consume the entire budget.
        expect(elapsedMs).toBeLessThan(8_000);
      },
    );
  }, 20_000);

  it("resumes an interrupted scan and drains ten batches without refetching historical pages", async () => {
    const requests: URL[] = [];
    let interrupted = false;
    await withVault({
      enumerate: enumerateDanbooruNative,
      async download() { throw new Error("review only"); },
    }, async (vault, sync, root) => {
      vi.stubEnv("DATA_DIR", join(root, "data"));
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const url = new URL(input);
        requests.push(url);
        const upper = Number(url.searchParams.get("page")?.slice(1) ?? 5001);
        if (upper === 4601 && !interrupted) {
          interrupted = true;
          return new Response(null, {status:400});
        }
        if (url.searchParams.get("tags")?.includes("id:>")) return Response.json([]);
        return Response.json(Array.from({length: Math.min(200, upper-1)}, (_, i) => ({
          id: upper-i-1, rating: "g", tag_string: "backfill",
          file_url: `https://cdn.donmai.us/original/${upper-i-1}.png`,
        })));
      });
      const id = await vault.changeCreator({action:"create",name:"Backfill"});
      await vault.changeCreator({action:"setSource",id,provider:"danbooru",tag:"backfill"});
      await vault.changeCreator({action:"subscription",id,policy:{mode:"priority",order:["danbooru"],review:true}});
      await vault.creatorSettings({maxItems:500});
      const preview = () => sync.handle(vault,{action:"preview",creatorId:id});
      await expect(preview()).rejects.toThrow("400");
      for (let i=0; i<10; i++) {
        const {plan} = await preview();
        expect(plan).toMatchObject({total:500,scanned:5000,limited:i<9});
        const saved = await vault.getCreatorSync(id);
        expect(saved?.posts[0].id).toBe(String(5000-i*500));
        await vault.changeCreator({action:"reviewWorks",id,planId:plan!.id,accepted:[]});
      }
      expect(requests).toHaveLength(27); // 25 pages, an empty page and one failed attempt.
      await preview();
      expect(requests.at(-1)?.searchParams.get("tags")).toBe("backfill id:>5000");
    });
  }, 20000);

  it("defaults creator syncs to unlimited and honors the configured batch cap", async () => {
    const count = 501;
    await withVault({
      async enumerate({provider}) {
        return Array.from({length: count}, (_, i): Post => ({
          provider, id: String(i + 1), md5: "", rating: "g", tags: [],
        }));
      },
      async download() { throw new Error("unused"); },
    }, async (vault, sync) => {
      const id = await vault.changeCreator({action:"create",name:"Unlimited"});
      await vault.changeCreator({action:"setSource",id,provider:"gelbooru",tag:"unlimited"});
      await vault.changeCreator({action:"subscription",id,policy:{mode:"priority",order:["gelbooru"],review:true}});
      const preview = async () => {
        const {plan} = await sync.handle(vault,{action:"preview",creatorId:id});
        await sync.handle(vault,{action:"discard",creatorId:id,planId:plan!.id});
        return plan!;
      };
      expect(await preview()).toMatchObject({total: count, limited: false});
      await vault.creatorSettings({maxItems: 500});
      expect(await preview()).toMatchObject({total: 500, limited: true});
      await vault.changeCreator({action:"preferences",id,ratings:[],includeTags:[],excludeTags:[],maxItems:0,initialAfter:"",convert:""});
      expect(await preview()).toMatchObject({total: count, limited: false});
    });
  }, 15_000);

  it("persists lastPostId cursor and passes source.afterId on the next incremental sync", async () => {
    const seenSources: Source[] = [];
    await withVault(
      {
        async enumerate(source) {
          seenSources.push(source);
          if (source.afterId) return [];
          return [
            { provider: source.provider, id: "400", md5: "", rating: "g", tags: [] },
            { provider: source.provider, id: "900", md5: "", rating: "g", tags: [] },
          ];
        },
        async download() {
          throw new Error("unused");
        },
      },
      async (vault, sync) => {
        const id = await vault.changeCreator({ action: "create", name: "CursorArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: "cursor_artist" });
        const first = await sync.handle(vault, { action: "preview", creatorId: id });
        // Discard download items by syncing empty after marking skipped or finishing a small plan:
        await sync.handle(vault, { action: "discard", creatorId: id, planId: first.plan!.id });
        // Re-plan with review=true -> accept none -> completes plan and persists lastPostId=900.
        await vault.changeCreator({ action: "subscription", id, policy: { mode: "priority", order: ["gelbooru"], review: true } });
        const reviewPlan = await sync.handle(vault, { action: "preview", creatorId: id });
        await vault.changeCreator({ action: "reviewWorks", id, planId: reviewPlan.plan!.id, accepted: [] });
        await vault.changeCreator({ action: "subscription", id, policy: { mode: "priority", order: ["gelbooru"], review: false } });

        await sync.handle(vault, { action: "preview", creatorId: id });
        expect(seenSources.at(-1)?.afterId).toBe("900");
      },
    );
  }, 20_000);

  it("indexes unindexed originals in parallel batches across the 50-item flush boundary", async () => {
    const sample = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#225588" } }).png().toBuffer();
    const count = 51;
    await withVault(
      {
        async enumerate() { return []; },
        async download() { throw new Error("unused"); },
      },
      async (vault, _sync, root) => {
        const id = await vault.changeCreator({ action: "create", name: "IndexArtist" });
        // Prepare real objects, then seed all rows in one transaction. Only indexing
        // needs to cross the 50-item flush boundary.
        const items = await Promise.all(Array.from({ length: count }, async (_, i) => {
          const buf = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: i * 4, g: (i * 7 + 40) % 256, b: (i * 11 + 80) % 256 } },
          }).png().toBuffer();
          const uid = "orig-" + i;
          const sourcePath = join(root, uid + ".png");
          writeFileSync(sourcePath, buf);
          return {
            input: { uid, sourcePath, name: uid, ext: "png" },
            prepared: await vault.prepareObjectForBatch(sourcePath),
            md5: createHash("md5").update(buf).digest("hex"),
          };
        }));
        expect((await vault.commitAssetsBatch(items)).imported).toBe(count);
        const md5s = items.map(item => item.md5);
        await vault.changeCreator({ action: "assign", id, assetUids: items.map(item => item.input.uid) });
        await vault.indexCreatorOriginals(id, AbortSignal.timeout(10_000));
        const sampleMd5 = createHash("md5").update(sample).digest("hex");
        expect((await vault.findKnownCreatorSyncItems(id, [], [sampleMd5])).knownMd5s.size).toBe(0);
        const found = await vault.findKnownCreatorSyncItems(id, [], md5s);
        expect(found.knownMd5s.size).toBe(count);
      },
    );
  }, 20_000);

  it("batches Danbooru remote probes into 2 requests and respects 7-day TTL", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "probe-batch-"));
    vi.stubEnv("DATA_DIR", dataDir);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = String(input);
      calls.push(u);
      if (u.includes("/artists.json")) {
        return Response.json([
          { id: 1, name: "a1", is_deleted: false },
          { id: 2, name: "a2", is_deleted: false },
        ]);
      }
      if (u.includes("/artist_urls.json")) {
        return Response.json([
          { artist_id: 1, url: "https://example.org/a1", is_active: true },
          { artist_id: 2, url: "https://example.org/a2", is_active: true },
        ]);
      }
      return Response.json([]);
    }));
    try {
      await withVault(
        {
          async enumerate() { return []; },
          async download() { throw new Error("unused"); },
        },
        async (vault) => {
          const id1 = await vault.changeCreator({ action: "create", name: "a1" });
          const id2 = await vault.changeCreator({ action: "create", name: "a2" });
          await vault.changeCreator({ action: "setSource", id: id1, provider: "danbooru", tag: "a1" });
          await vault.changeCreator({ action: "setSource", id: id2, provider: "danbooru", tag: "a2" });
          // Insert danbooru identities via discovery candidate approval so remoteTargets matches them.
          const { candidates } = await vault.creatorDiscovery(false, [
            { provider: "danbooru", id: "1", name: "a1", alias: "" },
            { provider: "danbooru", id: "2", name: "a2", alias: "" },
          ]);
          expect(candidates).toHaveLength(2);
          await vault.changeCreator({ action: "candidate", provider: "danbooru", externalId: "1", creatorId: id1 });
          await vault.changeCreator({ action: "candidate", provider: "danbooru", externalId: "2", creatorId: id2 });

          const probes = await vault.creatorStaleProbes([id1, id2], 7 * 24 * 60 * 60 * 1000);
          expect(probes).toHaveLength(2);
          const results = await checkRemoteBatch(probes);
          expect(calls.filter((u) => u.includes("danbooru.donmai.us"))).toHaveLength(2);
          for (const probe of probes) {
            await vault.saveCreatorProbe(probe, results.get(probe.id)!);
          }
          expect(await vault.creatorStaleProbes([id1, id2], 7 * 24 * 60 * 60 * 1000)).toHaveLength(0);
        },
      );
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("handles out-of-order concurrent downloads with identical SHA-256 bytes without deadlocking", async () => {
    const sharedPng = await sharp({
      create: { width: 32, height: 32, channels: 3, background: "#cc4466" },
    }).png().toBuffer();
    const sharedMd5 = createHash("md5").update(sharedPng).digest("hex");
    const sharedSha256 = createHash("sha256").update(sharedPng).digest("hex");

    await withVault(
      {
        async enumerate({ provider }) {
          return ["1", "2", "3", "4"].map((id) => ({
            provider,
            id,
            md5: "",
            rating: "g",
            tags: ["dup"],
            mediaUrl: `https://img3.gelbooru.com/images/${id}.png`,
          }));
        },
        async download() {
          throw new Error("should use downloadDirect");
        },
        async downloadDirect(post, targetPath) {
          // Force indices 1–3 to complete prepareSyncObject before index 0.
          await new Promise((r) => setTimeout(r, post.id === "1" ? 60 : 1));
          writeFileSync(targetPath, sharedPng);
          return { ext: "png", size: sharedPng.length, md5: sharedMd5, sha256: sharedSha256 };
        },
      },
      async (vault, sync) => {
        const id = await vault.changeCreator({ action: "create", name: "DupArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: "dup_artist" });
        await vault.creatorSettings({ downloads: 4 });

        const { plan } = await sync.handle(vault, { action: "preview", creatorId: id });
        const { completed } = await sync.handle(vault, { action: "start", creatorId: id, planId: plan!.id });
        expect(completed).toMatchObject({ total: 4, next: 4, imported: 1 });
        expect((await vault.listCreators()).creators[0].count).toBe(1);
        const asset = (await vault.creatorDetail(id)).banner!;
        const detail = await vault.getAssetDetail(asset.id);
        expect([...((detail?.sourceKeys as string[]) ?? [])].sort()).toEqual([
          "gelbooru:1",
          "gelbooru:2",
          "gelbooru:3",
          "gelbooru:4",
        ]);
      },
    );
  }, 20_000);

  it("flushes before consecutive perceptual upgrades hit the same asset and cleans up failed Stage-1 init", async () => {
    const makePatternPng = async (dim: number) => {
      const raw = Buffer.alloc(dim * dim * 3);
      for (let y = 0; y < dim; y++) {
        const v = (2 * Math.PI * (y + 0.5)) / dim;
        for (let x = 0; x < dim; x++) {
          const u = (2 * Math.PI * (x + 0.5)) / dim;
          const off = (y * dim + x) * 3;
          raw[off] = Math.round(128 + 100 * Math.sin(u * 2));
          raw[off + 1] = Math.round(128 + 100 * Math.cos(v * 2));
          raw[off + 2] = Math.round(128 + 100 * Math.sin(u * 3 + v * 2));
        }
      }
      return sharp(raw, { raw: { width: dim, height: dim, channels: 3 } }).png().toBuffer();
    };
    const img64 = await makePatternPng(64);
    const img128 = await makePatternPng(128);
    const img256 = await makePatternPng(256);
    const byId: Record<string, Buffer> = { "101": img64, "102": img128, "103": img256 };
    let phase = 1;

    await withVault(
      {
        async enumerate({ provider }) {
          if (phase === 1 && provider === "pixiv") {
            return [{ provider, id: "101", md5: "", rating: "g", tags: [], mediaUrl: "https://i.pximg.net/img-original/101.png" }];
          }
          if (phase === 2 && provider === "danbooru") {
            return [{ provider, id: "102", md5: "", rating: "g", tags: [], mediaUrl: "https://cdn.donmai.us/original/102.png" }];
          }
          if (phase === 2 && provider === "gelbooru") {
            return [{ provider, id: "103", md5: "", rating: "g", tags: [], mediaUrl: "https://img3.gelbooru.com/images/103.png" }];
          }
          return [];
        },
        async download() {
          throw new Error("should use downloadDirect");
        },
        async downloadDirect(post, targetPath) {
          const buf = byId[post.id];
          writeFileSync(targetPath, buf);
          return {
            ext: "png",
            size: buf.length,
            md5: createHash("md5").update(buf).digest("hex"),
            sha256: createHash("sha256").update(buf).digest("hex"),
          };
        },
      },
      async (vault, sync, root) => {
        const id = await vault.changeCreator({ action: "create", name: "UpgradeArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "pixiv", tag: "9001" });
        await vault.changeCreator({
          action: "subscription",
          id,
          policy: { mode: "all", order: ["pixiv", "danbooru", "gelbooru"], review: false },
        });
        const first = await sync.handle(vault, { action: "preview", creatorId: id });
        await sync.handle(vault, { action: "start", creatorId: id, planId: first.plan!.id });

        phase = 2;
        await vault.changeCreator({ action: "setSource", id, provider: "danbooru", tag: "up_artist" });
        await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: "up_artist" });
        const second = await sync.handle(vault, { action: "preview", creatorId: id });
        const { completed } = await sync.handle(vault, { action: "start", creatorId: id, planId: second.plan!.id });
        expect(completed).toMatchObject({ total: 2, next: 2, imported: 0, upgraded: 2 });
        expect((await vault.listCreators()).creators[0].count).toBe(1);

        const asset = (await vault.creatorDetail(id)).banner!;
        const media = await vault.openMediaStream({ assetUid: asset.id, role: "admin", kind: "original" });
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of media.stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          const meta = await sharp(Buffer.concat(chunks)).metadata();
          expect(meta.width).toBe(256);
          expect(meta.height).toBe(256);
        } finally {
          media.stream.destroy();
          media.release();
        }

        await expect(vault.prepareSyncObject({ sourcePath: join(root, "nonexistent-stage1.png") })).rejects.toThrow();
      },
    );
  }, 20_000);

  it("batch-probes past creator #100 using saveCreatorProbesBatch and never drops to single probes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "probe-105-"));
    vi.stubEnv("DATA_DIR", dataDir);
    const singleCalls: string[] = [];
    const batchCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const u = new URL(input);
      if (/^\/artists\/\d+\.json$/.test(u.pathname)) {
        singleCalls.push(u.pathname);
        return Response.json({});
      }
      if (u.pathname === "/artists.json") {
        const ids = (u.searchParams.get("search[id]") ?? "").split(",").filter(Boolean);
        batchCalls.push(u.searchParams.get("search[id]") ?? "");
        return Response.json(ids.map((id) => ({ id: Number(id), name: `artist_${id}`, is_deleted: false })));
      }
      if (u.pathname === "/artist_urls.json") {
        return Response.json([]);
      }
      if (u.pathname === "/posts.json") {
        return Response.json([]);
      }
      if (u.pathname === "/tags.json") {
        const names = (u.searchParams.get("search[name_comma]") ?? "").split(",").filter(Boolean);
        return Response.json(names.map((name) => ({ name, post_count: 0 })));
      }
      if (u.hostname === "gelbooru.com") {
        return Response.json([]);
      }
      return Response.json([]);
    }));
    try {
      await withVault(galleryTransport, async (vault, sync) => {
        await vault.creatorSettings({ subscription: { mode: "priority", order: ["danbooru", "gelbooru"], review: false } });
        const entries = Array.from({ length: 105 }, (_, i) => ({
          provider: "danbooru" as const,
          id: String(i + 1),
          name: `artist_${i + 1}`,
          alias: "",
        }));
        await vault.creatorDiscovery(false, entries);
        const ids: string[] = [];
        for (const entry of entries) {
          const id = await vault.changeCreator({ action: "create", name: entry.name });
          await vault.changeCreator({ action: "setSource", id, provider: "danbooru", tag: entry.name });
          await vault.changeCreator({ action: "candidate", provider: "danbooru", externalId: entry.id, creatorId: id });
          await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: entry.name, append: true });
          ids.push(id);
        }
        await vault.enqueueCreatorTasks({ kind: "sync", targets: ids });
        await sync.drain();
        expect(singleCalls).toEqual([]);
        expect(batchCalls).toHaveLength(3);
        expect(await vault.creatorStaleProbes(ids.slice(0, 100), 7 * 24 * 3600_000)).toHaveLength(0);
        expect(await vault.creatorStaleProbes(ids.slice(100), 7 * 24 * 3600_000)).toHaveLength(0);
        expect((await vault.creatorTasks()).tasks.every((t) => t.state === "completed")).toBe(true);
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports Danbooru auth with 401 fallback, artist_urls pagination, and Gelbooru batch tag verification", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "probe-auth-"));
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("RAVEN_DISABLE_DPAPI", "1");
    await saveSiteAccount(dataDir, "danbooru", { login: "alice", apiKey: "secret-key" });
    await saveSiteAccount(dataDir, "gelbooru", { login: "123", apiKey: "gel-key" });

    let sawAuth = false;
    let urlPages = 0;
    let gelbooruNames = "";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const u = new URL(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (u.pathname === "/artists.json") {
        if (auth) {
          sawAuth = true;
          return new Response(null, { status: 401 });
        }
        return Response.json([
          { id: 1, name: "one", is_deleted: false },
          { id: 2, name: "two", is_deleted: false },
        ]);
      }
      if (u.pathname === "/artist_urls.json") {
        urlPages += 1;
        if (urlPages === 1) {
          return Response.json(Array.from({ length: 1000 }, (_, i) => ({
            id: 5000 - i,
            artist_id: i % 2 === 0 ? 1 : 2,
            url: `https://example.org/${5000 - i}`,
            is_active: true,
          })));
        }
        return Response.json([{ id: 3999, artist_id: 2, url: "https://example.org/final", is_active: true }]);
      }
      if (u.hostname === "gelbooru.com") {
        gelbooruNames = u.searchParams.get("names") ?? "";
        return Response.json({
          tag: [{ name: "one", type: 1 }, { name: "two", type: 0 }],
        });
      }
      throw new Error("unexpected URL " + u.href);
    }));

    try {
      const res = await checkRemoteBatch([
        { id: "c1", artist: "1", name: "one", urls: [] },
        { id: "c2", artist: "2", name: "two", urls: [] },
      ]);
      expect(sawAuth).toBe(true);
      expect(urlPages).toBe(2);
      expect(gelbooruNames).toBe("one two");
      expect(res.get("c1")?.some((f) => f.kind === "verifiedTag" && f.value === "one")).toBe(true);
      expect(res.get("c2")?.some((f) => f.kind === "verifiedTag")).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("decouples healthy download phases across creators on the same provider while keeping scans serialized", async () => {
    const img = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#33aa77" } }).png().toBuffer();
    const md5 = createHash("md5").update(img).digest("hex");
    const sha256 = createHash("sha256").update(img).digest("hex");
    let activeScans = 0;
    let maxScans = 0;
    let activeDownloadCreators = 0;
    let maxDownloadCreators = 0;
    const bothDownloading = Promise.withResolvers<void>();
    const activeSet = new Set<string>();

    await withVault(
      {
        async enumerate({ provider, tag }) {
          activeScans++;
          maxScans = Math.max(maxScans, activeScans);
          await new Promise((r) => setTimeout(r, 15));
          activeScans--;
          return [{
            provider,
            id: tag === "c1" ? "10" : "20",
            md5: "",
            rating: "g",
            tags: [tag],
            mediaUrl: `https://img3.gelbooru.com/images/${tag}.png`,
          }];
        },
        async download() { throw new Error("should use downloadDirect"); },
        async downloadDirect(post, targetPath) {
          const key = post.tags[0];
          if (!activeSet.has(key)) {
            activeSet.add(key);
            activeDownloadCreators++;
            maxDownloadCreators = Math.max(maxDownloadCreators, activeDownloadCreators);
            if (activeDownloadCreators >= 2) bothDownloading.resolve();
          }
          await Promise.race([bothDownloading.promise, new Promise((r) => setTimeout(r, 2000))]);
          writeFileSync(targetPath, img);
          activeSet.delete(key);
          activeDownloadCreators--;
          return { ext: "png", size: img.length, md5, sha256 };
        },
      },
      async (vault, sync) => {
        await vault.creatorSettings({ downloads: 4 });
        const ids: string[] = [];
        for (const tag of ["c1", "c2"]) {
          const id = await vault.changeCreator({ action: "create", name: tag });
          await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag });
          ids.push(id);
        }
        await vault.enqueueCreatorTasks({ kind: "sync", targets: ids });
        await sync.drain();
        expect(maxScans).toBe(1);
        expect(maxDownloadCreators).toBeGreaterThanOrEqual(2);
        expect((await vault.creatorTasks()).tasks.every((t) => t.state === "completed")).toBe(true);
      },
    );
  }, 20_000);

  it("batch-completes zero-update creators returned by enumerateFeed in one batch commit", async () => {
    let feedCalls = 0;
    let enumerateCalls = 0;
    await withVault(
      {
        async enumerateFeed(_provider, sources) {
          feedCalls += 1;
          return sources.map((s) => ({ posts: [], maxId: s.afterId ? String(BigInt(s.afterId) + 50n) : "500" }));
        },
        async enumerate() {
          enumerateCalls += 1;
          return [];
        },
        async download() { throw new Error("unused"); },
      },
      async (vault, sync) => {
        await vault.creatorSettings({ subscription: { mode: "priority", order: ["danbooru"], review: false } });
        const ids: string[] = [];
        for (let i = 0; i < 60; i++) {
          const id = await vault.changeCreator({ action: "create", name: `Zero${i}` });
          await vault.changeCreator({ action: "setSource", id, provider: "danbooru", tag: `zero_${i}` });
          ids.push(id);
        }
        await vault.enqueueCreatorTasks({ kind: "sync", targets: ids });
        await sync.drain();
        expect(feedCalls).toBe(1);
        expect(enumerateCalls).toBe(0); // All 60 served directly from the single feed call!
        expect((await vault.creatorTasks()).tasks.filter((t) => t.state === "completed")).toHaveLength(60);
        expect((await vault.creatorSyncBinding(ids[59], false)).sources[0].afterId).toBe("500");
      },
    );
  }, 20_000);

  it("batches expired gallery direct downloads into one downloadGalleryBatch call and short-circuits after 3 nulls", async () => {
    vi.stubEnv("RAVEN_GALLERY_HOSTS", "example.org");
    const url = "https://example.org/gallery";
    const lines = Array.from({ length: 6 }, (_, i) =>
      `photos\t${100 + i}\tphoto\t1\tNone\tg\tsea\thttps://pbs.twimg.com/media/${100 + i}.jpg`,
    ).join("\n");
    const parsedPosts = parseCustomPosts(lines, url);
    const img = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#2244aa" } }).png().toBuffer();
    let directCalls = 0;
    let batchCalls = 0;
    let singleDownloadCalls = 0;

    await withVault(
      {
        async enumerate() { return parsedPosts; },
        async downloadDirect() {
          directCalls += 1;
          return null;
        },
        async downloadGalleryBatch(posts, dir) {
          batchCalls += 1;
          const out = new Map<string, string>();
          for (const p of posts) {
            const fp = join(dir, `${p.id}.png`);
            writeFileSync(fp, img);
            out.set(p.id, fp);
          }
          return out;
        },
        async download() {
          singleDownloadCalls += 1;
          throw new Error("should not call single download");
        },
      },
      async (vault, sync) => {
        await vault.creatorSettings({ downloads: 1, subscription: { mode: "priority", order: ["gallery"], review: false } });
        const id = await vault.changeCreator({ action: "create", name: "GalleryArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "gallery", tag: url });
        const { plan } = await sync.handle(vault, { action: "preview", creatorId: id });
        const { completed } = await sync.handle(vault, { action: "start", creatorId: id, planId: plan!.id });
        expect(completed).toMatchObject({ total: 6, next: 6, imported: 1 });
        expect(directCalls).toBe(3); // Short-circuited after 3 consecutive null responses.
        expect(batchCalls).toBe(1);
        expect(singleDownloadCalls).toBe(0);
      },
    );
  }, 20_000);

  it("caches $.provider on queued sync tasks and invalidates when policy changes", async () => {
    await withVault(
      {
        async enumerate() { return []; },
        async download() { throw new Error("unused"); },
      },
      async (vault) => {
        const g = await vault.changeCreator({ action: "create", name: "GArtist" });
        const p = await vault.changeCreator({ action: "create", name: "PArtist" });
        await vault.changeCreator({ action: "setSource", id: g, provider: "gelbooru", tag: "g_art" });
        await vault.changeCreator({ action: "setSource", id: g, provider: "pixiv", tag: "700" });
        await vault.changeCreator({ action: "setSource", id: p, provider: "pixiv", tag: "800" });
        await vault.changeCreator({ action: "subscription", id: g, policy: { mode: "priority", order: ["gelbooru", "pixiv"], review: false } });
        await vault.changeCreator({ action: "subscription", id: p, policy: { mode: "priority", order: ["pixiv"], review: false } });

        await vault.enqueueCreatorTasks({ kind: "sync", targets: [g, p] });
        const first = await vault.takeCreatorTask(false, new Set(["gelbooru"]));
        expect(first?.target).toBe(p);
        await vault.finishCreatorTask(first!.id, "completed", "done");

        // Switch g from gelbooru -> pixiv; queued task must invalidate cached $.provider cleanly.
        await vault.changeCreator({ action: "subscription", id: g, policy: { mode: "priority", order: ["pixiv"], review: false } });
        expect(await vault.takeCreatorTask(false, new Set(["pixiv"]))).toBeNull();
        const picked = await vault.takeCreatorTask(false, new Set(["gelbooru"]));
        expect(picked?.target).toBe(g);
      },
    );
  }, 15_000);

  it("caches Danbooru tag counts, persists postCount across plans, and caches OR 422 fallback", async () => {
    await withVault(
      {
        enumerate: enumerateDanbooruNative,
        enumerateFeed: (provider, sources, signal, settings) =>
          provider === "danbooru"
            ? enumerateDanbooruFeed(sources, signal, settings)
            : Promise.resolve(sources.map(() => null)),
        async download() { throw new Error("unused"); },
      },
      async (vault, sync, root) => {
        const dataDir = join(root, "data");
        vi.stubEnv("DATA_DIR", dataDir);
        vi.stubEnv("RAVEN_DISABLE_DPAPI", "1");
        await saveSiteAccount(dataDir, "danbooru", { login: "golduser", apiKey: "secretkey123456" });
        const tagsCalls: string[] = [];
        const orCalls: string[] = [];
        vi.stubGlobal("fetch", async (input: string | URL) => {
          const u = new URL(input);
          if (u.pathname === "/tags.json") {
            tagsCalls.push(u.searchParams.get("search[name_comma]") ?? "");
            return Response.json([
              { name: "artist_a", post_count: 10 },
              { name: "artist_b", post_count: 20 },
              { name: "artist_c", post_count: 30 },
            ]);
          }
          const q = u.searchParams.get("tags") ?? "";
          if (q.includes("~")) {
            orCalls.push(q);
            return new Response(null, { status: 422 });
          }
          return Response.json([]);
        });

        const feed = await enumerateDanbooruFeed(
          [
            { provider: "danbooru", tag: "artist_a", afterId: "100" },
            { provider: "danbooru", tag: "artist_b", afterId: "100" },
            { provider: "danbooru", tag: "artist_c", afterId: "100" },
          ],
          AbortSignal.timeout(10_000),
        );
        expect(tagsCalls).toHaveLength(1);
        expect(orCalls).toHaveLength(1);
        expect(feed).toEqual([null, null, null]);

        // Second call must skip OR batching because 422 was negatively cached for golduser.
        await enumerateDanbooruFeed(
          [
            { provider: "danbooru", tag: "artist_a", afterId: "100" },
            { provider: "danbooru", tag: "artist_b", afterId: "100" },
            { provider: "danbooru", tag: "artist_c", afterId: "100" },
          ],
          AbortSignal.timeout(10_000),
        );
        expect(orCalls).toHaveLength(1);

        // Verify cached postCount flows through scanSource -> planPosts -> checkpointSync.
        const id = await vault.changeCreator({ action: "create", name: "CountedArtist" });
        await vault.changeCreator({ action: "setSource", id, provider: "danbooru", tag: "artist_a" });
        await vault.changeCreator({ action: "subscription", id, policy: { mode: "priority", order: ["danbooru"], review: true } });
        const { plan } = await sync.handle(vault, { action: "preview", creatorId: id });
        expect(plan).toMatchObject({ total: 0 });
        await vault.saveCreatorSync(await vault.getCreatorSync(id) as NonNullable<Awaited<ReturnType<typeof vault.getCreatorSync>>>, "finish");
        const binding = await vault.creatorSyncBinding(id, false);
        expect(binding.sources[0].lastPostCount).toBe(10);
        expect(binding.sources[0].postCountVerifiedAt).toBeGreaterThan(0);
      },
    );
  }, 20_000);

  it("loads feed prefetch candidates without scanning exclusions or assets", async () => {
    await withVault(
      {
        async enumerate() { return []; },
        async download() { throw new Error("unused"); },
      },
      async (vault) => {
        const a = await vault.changeCreator({ action: "create", name: "Alpha" });
        const b = await vault.changeCreator({ action: "create", name: "Beta" });
        await vault.changeCreator({ action: "setSource", id: a, provider: "gelbooru", tag: "alpha_tag" });
        await vault.changeCreator({ action: "setSource", id: b, provider: "pixiv", tag: "12345" });
        await vault.appendCreatorScan(a, JSON.stringify(["gelbooru", "alpha_tag"]), {
          signature: "sig", started: "2026-01-01", page: 1, scanned: 1, complete: false,
        }, []);

        const c = await vault.changeCreator({ action: "create", name: "Gamma" });
        await vault.changeCreator({ action: "setSource", id: c, provider: "gelbooru", tag: "gamma_tag" });
        const list = await vault.readFeedPrefetchCandidates("gelbooru", [a, b, c]);
        expect(list.map((x) => x.creatorId)).toEqual([c]);
        expect(list[0]).toMatchObject({ canAutoComplete: true, source: { provider: "gelbooru", tag: "gamma_tag" } });
      },
    );
  }, 15_000);

  it("converts assets in memory, caches listCreators, batches updates, serves thumbs without double I/O, and batches review decisions", async () => {
    await withVault(
      {
        async enumerate({ provider }) {
          return [{ provider, id: "9001", md5: "", rating: "g", tags: [] }];
        },
        async download() { throw new Error("unused"); },
      },
      async (vault, sync, root) => {
        const png = await sharp({ create: { width: 320, height: 240, channels: 3, background: "#3377aa" } })
          .png({ compressionLevel: 0 })
          .toBuffer();
        const src = join(root, "sample.png");
        writeFileSync(src, png);
        const a1 = await vault.importFile({ sourcePath: src, name: "A1", ext: "png", tags: ["old", "keep"] });
        const a2 = await vault.importFile({ sourcePath: src, name: "A2", ext: "png", tags: ["old"] });

        // 1. openImageForHash does not generate a WebP thumbnail.
        const hashPath = join(
          vault.getCanonicalVaultRoot(),
          "derived",
          "thumbs",
          a1.contentHash.slice(0, 2),
          a1.contentHash.slice(2, 3),
          `${a1.contentHash}_v1_480.webp`,
        );
        const forHash = await vault.openImageForHash(a1.assetUid);
        try {
          expect(await streamToBuffer(forHash.stream)).toEqual(png);
        } finally {
          forHash.release();
        }
        expect(existsSync(hashPath)).toBe(false);

        // 2. openMediaStreamWithCache returns generated WebP buffer immediately on first paint and persists asynchronously.
        const thumbRes = await vault.openMediaStreamWithCache({ assetUid: a1.assetUid, kind: "thumb", role: "admin" });
        if ("notModified" in thumbRes) throw new Error("unexpected 304");
        try {
          const thumbBuf = await streamToBuffer(thumbRes.stream);
          expect(thumbRes.mime).toBe("image/webp");
          expect((await sharp(thumbBuf).metadata()).format).toBe("webp");
        } finally {
          thumbRes.release();
        }
        await vi.waitFor(() => expect(existsSync(hashPath)).toBe(true), { timeout: 5_000 });

        // 3. batchUpdateAssets commits tags, rating, and annotation in one transaction and reports missing IDs.
        const revBefore = Number(vault.getContentRevision());
        const batchRes = await vault.batchUpdateAssets({
          itemIds: [a1.assetUid, a2.assetUid, "missing-uid"],
          addTags: ["new"],
          removeTags: ["old"],
          rating: 4,
          annotation: "batch note",
          annotationMode: "append",
        });
        expect(batchRes.updated).toBe(2);
        expect(batchRes.failed).toBe(1);
        expect(Number(vault.getContentRevision())).toBe(revBefore + 1);
        expect(batchRes.items.find((x) => x.id === a1.assetUid)?.tags).toEqual(["keep", "new"]);
        expect(batchRes.items.find((x) => x.id === a2.assetUid)).toMatchObject({ tags: ["new"], rating: 4, annotation: "batch note" });

        // 4. listCreators caches result across repeated reads and invalidates after creator mutation.
        const list1 = await vault.listCreators();
        const list2 = await vault.listCreators();
        expect(list2).toBe(list1);
        const creator1 = await vault.changeCreator({ action: "create", name: "CachedOne" });
        const list3 = await vault.listCreators();
        expect(list3).not.toBe(list1);
        expect(list3.creators.some((c) => c.id === creator1)).toBe(true);

        // 5. convertAsset uses in-memory sourceBuffer + precomputedSha256 and replaces cleanly.
        const defaults = await vault.creatorSettings();
        await vault.enqueueCreatorTasks({
          kind: "convert",
          targets: [a1.assetUid],
          options: { ...defaults.conversion, format: "webp", minBytes: 0, replace: true },
        });
        const convTask = await vault.takeCreatorTask(true);
        expect(convTask).not.toBeNull();
        const detail = await convertAsset(vault, convTask!, AbortSignal.timeout(10_000));
        expect(detail).toBe("已转换原件");
        expect(await vault.getAssetDetail(a1.assetUid)).toMatchObject({ ext: "webp" });

        // 6. reviewWorksBatch settles multiple review plans in a single call.
        const creator2 = await vault.changeCreator({ action: "create", name: "ReviewTwo" });
        await vault.changeCreator({ action: "setSource", id: creator1, provider: "gelbooru", tag: "r1" });
        await vault.changeCreator({ action: "setSource", id: creator2, provider: "gelbooru", tag: "r2" });
        await vault.changeCreator({ action: "subscription", id: creator1, policy: { mode: "priority", order: ["gelbooru"], review: true } });
        await vault.changeCreator({ action: "subscription", id: creator2, policy: { mode: "priority", order: ["gelbooru"], review: true } });
        const p1 = (await sync.handle(vault, { action: "preview", creatorId: creator1 })).plan!;
        const p2 = (await sync.handle(vault, { action: "preview", creatorId: creator2 })).plan!;
        const ids = await vault.reviewWorksBatch({
          items: [
            { id: creator1, planId: p1.id, accepted: [] },
            { id: creator2, planId: p2.id, accepted: [] },
          ],
        });
        expect(ids).toEqual([creator1, creator2]);
        expect(await vault.getCreatorSync(creator1)).toBeNull();
        expect(await vault.getCreatorSync(creator2)).toBeNull();
      },
    );
  }, 20_000);

  it("backfills unseeded creator_usage on listCreators and returns batched creatorPreviews", async () => {
    await withVault(
      {
        async enumerate() { return []; },
        async download() { throw new Error("unused"); },
      },
      async (vault, _sync, root) => {
        const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#44aa88" } })
          .png({ compressionLevel: 0 })
          .toBuffer();
        const src = join(root, "preview.png");
        writeFileSync(src, png);
        const asset = await vault.importFile({ sourcePath: src, name: "Preview1", ext: "png" });
        const creatorId = await vault.changeCreator({ action: "create", name: "BackfillArtist" });
        await vault.changeCreator({ action: "assign", id: creatorId, assetUids: [asset.assetUid] });

        const dbPath = join(vault.getCanonicalVaultRoot(), "library.db");
        const direct = new Database(dbPath);
        try {
          direct.transaction(() => {
            direct.exec("DELETE FROM creator_usage");
            direct.prepare("UPDATE meta SET value='0' WHERE key='creator_usage_ready'").run();
          })();
        } finally {
          direct.close();
        }

        const [summary0, dir0] = await Promise.all([
          vault.listCreatorsSummary(),
          vault.listCreators(),
        ]);
        expect(summary0.countsReady).toBe(false);
        expect(summary0.partial).toBe(true);
        expect(summary0.creators.some((c) => c.id === creatorId)).toBe(true);
        expect(dir0.countsReady).toBe(false);
        expect(dir0.partial).toBe(false);
        expect(dir0.creators.some((c) => c.id === creatorId)).toBe(true);

        await vi.waitFor(() => {
          const check = new Database(dbPath, { readonly: true });
          try {
            const ready = check.prepare("SELECT value FROM meta WHERE key='creator_usage_ready'").pluck().get();
            const row = check.prepare("SELECT n, updated FROM creator_usage WHERE creator_id=?").get(creatorId) as { n: number; updated: number } | undefined;
            expect(ready).toBe("1");
            expect(row?.n).toBe(1);
            expect(row?.updated).toBeGreaterThan(0);
          } finally {
            check.close();
          }
        }, { timeout: 5_000 });

        const summary1 = await vault.listCreatorsSummary();
        expect(summary1.countsReady).toBe(true);
        expect(summary1.partial).toBe(true);
        const summaryEntry = summary1.creators.find((c) => c.id === creatorId);
        expect(summaryEntry).toMatchObject({ id: creatorId, count: 1 });
        expect(summaryEntry!.updated).toBeGreaterThan(0);

        const dir1 = await vault.listCreators();
        const entry1 = dir1.creators.find((c) => c.id === creatorId);
        expect(dir1.countsReady).toBe(true);
        expect(dir1.partial).toBe(false);
        expect(entry1).toMatchObject({ id: creatorId, count: 1, updated: summaryEntry!.updated });

        const previews = await vault.creatorPreviews([creatorId, "missing-id"]);
        expect(previews[creatorId]).toHaveLength(1);
        expect(previews[creatorId][0].id).toBe(asset.assetUid);
        expect(previews["missing-id"]).toBeUndefined();
      },
    );
  }, 20_000);
});
