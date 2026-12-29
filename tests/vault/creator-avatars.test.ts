import { readCreatorAvatarBlobFromDb as readCreatorAvatarBlob, resolveCreatorAvatarFromDb as resolveCreatorAvatar, resolveAllCreatorAvatarsFromDb as resolveAllCreatorAvatars } from "../../src/server/vault/internal/creators.js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreatorAvatarService, clearBlueskyAvatarCache, defaultAvatarTransport, type AvatarFetchOutcome, type AvatarTransport } from "../../src/server/creator-avatars.js";
import { clearPixivAvatarCache, rememberPixivAvatarUrl } from "../../src/server/creator-gallery.js";
import { syncRateLimiter } from "../../src/server/sync-rate-limiter.js";
import type { AvatarAccount } from "../../src/server/avatar-sites.js";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";
import {
  creatorAvatarState,
  creatorIdsForAvatarBackfill,
  saveCreatorAvatarLinks,
  saveCreatorAvatarResult,
  selectCreatorAvatar,
} from "../../src/server/vault/internal/creator-avatars.js";
import { creatorDetail, listCreators, mutateCreator } from "../../src/server/vault/internal/creators.js";
import { initLibrarySchema } from "../../src/server/vault/internal/schema.js";
import { updateSyncSettings } from "../../src/server/vault/internal/sync-settings.js";
import { decideCandidate, saveCandidates } from "../../src/server/vault/internal/creator-discovery.js";

async function makeWebp(color: string): Promise<Extract<AvatarFetchOutcome, { status: "ready" }>> {
  const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: color } }).webp().toBuffer();
  const hash = createHash("sha256").update(bytes).digest("hex");
  return {
    status: "ready",
    sourceUrl: `https://example.test/${hash}.webp`,
    hash,
    mime: "image/webp",
    width: 64,
    height: 64,
    bytes,
  };
}

describe("creator avatar schema and resolution", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    initLibrarySchema(db, { vaultId: "test-vault" });
  });

  afterEach(() => {
    db.close();
  });

  it("discovers @ profiles and checks the Misskey proxy destination before downloading", async () => {
    const id = mutateCreator(db, { action: "create", name: "Ai" });
    const signal = new AbortController().signal;
    const media = "https://media.misskeyusercontent.jp/avatar.png";
    const profile = { avatarUrl: "https://proxy.misskeyusercontent.jp/avatar.webp" };
    const img = await makeWebp("#ff3366");
    const request = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json([{ url: "https://misskey.io/@ai" }]))
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.redirect(media, 307))
      .mockResolvedValueOnce(new Response(new Uint8Array(img.bytes)))
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.redirect("https://example.org/avatar.png", 307));
    try {
      saveCreatorAvatarLinks(db, id, await defaultAvatarTransport.discoverDanbooruUrls("42", signal));
      const [account] = creatorAvatarState(db, id).avatarAccounts;
      expect(account).toMatchObject({ site: "misskey", account: "ai" });
      expect(await defaultAvatarTransport.fetchAvatar(account, signal)).toMatchObject({ status: "ready", sourceUrl: media });
      expect(await defaultAvatarTransport.fetchAvatar(account, signal)).toMatchObject({ status: "error" });
      expect(request).toHaveBeenCalledTimes(6);
    } finally {
      request.mockRestore();
    }
  });

  it("deduplicates blobs, cleans up orphan blobs via triggers, and resolves priority & pins", async () => {
    const imgA = await makeWebp("#ff3366");
    const imgB = await makeWebp("#3366ff");
    const imgC = await makeWebp("#33aa66");

    const id1 = mutateCreator(db, { action: "create", name: "Alice" });
    const id2 = mutateCreator(db, { action: "create", name: "Bob" });

    saveCreatorAvatarResult(db, {
      creatorId: id1,
      site: "pixiv",
      account: "100",
      profileUrl: "https://www.pixiv.net/users/100",
      sourceUrl: imgA.sourceUrl,
      status: "ready",
      image: imgA,
    });
    saveCreatorAvatarResult(db, {
      creatorId: id1,
      site: "x",
      account: "alice",
      profileUrl: "https://x.com/alice",
      sourceUrl: imgB.sourceUrl,
      status: "ready",
      image: imgB,
    });
    // Reuse imgA on Bob to verify ref-safe blob cleanup.
    saveCreatorAvatarResult(db, {
      creatorId: id2,
      site: "pixiv",
      account: "200",
      profileUrl: "https://www.pixiv.net/users/200",
      sourceUrl: imgA.sourceUrl,
      status: "ready",
      image: imgA,
    });

    expect(db.prepare("SELECT count(*) FROM creator_avatar_blobs").pluck().get()).toBe(2);
    expect(resolveCreatorAvatar(db, id1).avatar).toMatchObject({ kind: "social", site: "pixiv", hash: imgA.hash });
    expect(resolveAllCreatorAvatars(db).get(id1)).toMatchObject({ kind: "social", site: "pixiv", hash: imgA.hash });

    // Reordering settings priority instantly re-resolves auto avatar.
    updateSyncSettings(db, { avatar: { autoFetchOnImport: true, order: ["x", "pixiv"] } });
    expect(resolveCreatorAvatar(db, id1).avatar).toMatchObject({ kind: "social", site: "x", hash: imgB.hash });
    expect(listCreators(db).creators.find((c) => c.id === id1)?.avatar).toMatchObject({
      kind: "social",
      site: "x",
      hash: imgB.hash,
    });

    // Pinning an artwork overrides auto social avatar; pinning a site overrides artwork; auto restores priority.
    db.exec(`INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
      INSERT INTO assets(uid,blob_id,name,name_norm,ext,media_type,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES ('art1',1,'Art','art','png','image',10,1,1,99,1,0,1);`);
    mutateCreator(db, { action: "assign", id: id1, assetUids: ["art1"] });

    selectCreatorAvatar(db, id1, { mode: "site", site: "pixiv", account: "100" });
    expect(creatorDetail(db, id1)).toMatchObject({
      avatar: { kind: "social", site: "pixiv", hash: imgA.hash },
      customAvatar: true,
      avatarSelection: { mode: "site", site: "pixiv", account: "100" },
    });

    mutateCreator(db, { action: "profileImage", id: id1, slot: "avatar", assetUid: "art1" });
    expect(creatorDetail(db, id1)).toMatchObject({
      avatar: { kind: "asset", id: "art1" },
      customAvatar: true,
      avatarSelection: { mode: "asset", assetUid: "art1" },
    });

    selectCreatorAvatar(db, id1, { mode: "auto" });
    expect(creatorDetail(db, id1)).toMatchObject({
      avatar: { kind: "social", site: "x", hash: imgB.hash },
      customAvatar: false,
      avatarSelection: null,
    });

    // Replacing Alice's X avatar removes imgB blob since nothing else references it.
    saveCreatorAvatarResult(db, {
      creatorId: id1,
      site: "x",
      account: "alice",
      profileUrl: "https://x.com/alice",
      sourceUrl: imgC.sourceUrl,
      status: "ready",
      image: imgC,
    });
    expect(readCreatorAvatarBlob(db, imgB.hash)).toBeNull();
    expect(readCreatorAvatarBlob(db, imgC.hash)?.mime).toBe("image/webp");

    // Deleting Alice keeps imgA because Bob still uses it, and drops imgC.
    db.prepare("DELETE FROM creators WHERE id=?").run(id1);
    expect(readCreatorAvatarBlob(db, imgA.hash)).not.toBeNull();
    expect(readCreatorAvatarBlob(db, imgC.hash)).toBeNull();

    // Deleting Bob drops imgA.
    db.prepare("DELETE FROM creators WHERE id=?").run(id2);
    expect(readCreatorAvatarBlob(db, imgA.hash)).toBeNull();
  });

  it("keeps discovered avatar links separate from creator_remote", () => {
    saveCandidates(db, [{ provider: "danbooru", id: "42", name: "artist42", alias: "" }]);
    const id = decideCandidate(db, { provider: "danbooru", externalId: "42" });
    saveCreatorAvatarLinks(db, id, ["https://www.pixiv.net/users/777", "https://x.com/artist42"]);

    expect(db.prepare("SELECT count(*) FROM creator_remote WHERE creator_id=?").pluck().get(id)).toBe(0);
    expect(creatorAvatarState(db, id).avatarAccounts.map((a) => a.site)).toEqual(["pixiv", "x"]);
    expect(creatorIdsForAvatarBackfill(db, false)).toContain(id);
  });
});

describe("CreatorAvatarService & HTTP integration", () => {
  it("discovers 50 Danbooru artists in one request and uses single requests for incomplete batches", async () => {
    const root = mkdtempSync(join(tmpdir(), "raven-avatar-batch-"));
    const { VaultApplicationService } = await import("../../src/server/vault/index.js");
    const vault = new VaultApplicationService({ backupsParentDir: join(root, "backups"), bypassFreeSpaceCheck: true });
    const calls: string[] = [];
    const single = vi.fn(async () => []);
    const service = new CreatorAvatarService(() => vault, {
      discoverBatch: defaultAvatarTransport.discoverBatch,
      discoverDanbooruUrls: single,
      async fetchAvatar() { return { status: "missing" }; },
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      calls.push(new URL(String(input)).searchParams.get("search[artist_id]")!);
      return Response.json(calls.length === 1 ? [] : Array(1000).fill({ artist_id: 1 }));
    });
    try {
      await vault.mount(join(root, "avatar.vault"));
      const entries = Array.from({ length: 52 }, (_, i) => ({
        provider: "danbooru" as const, name: "Artist " + i, alias: "", id: String(i + 1),
      }));
      await vault.creatorDiscovery(false, entries);
      const ids: string[] = [];
      for (const entry of entries) ids.push(await vault.changeCreator({
        action: "candidate", provider: entry.provider, externalId: entry.id,
      }));
      expect(service.enqueue(vault, ids)).toBe(52);
      await vi.waitFor(() => expect(service.status().completed).toBe(52), { timeout: 8000 });
      expect(calls).toEqual([entries.slice(0, 50).map(e => e.id).join(","), "51,52"]);
      expect(single).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
      service.close();
      await vault.safeEject();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("fetches on import, discovers Danbooru URLs, serves cached WebP with ETag/304, and enforces admin auth", async () => {
    const root = mkdtempSync(join(tmpdir(), "creator-avatars-e2e-"));
    const dataDir = join(root, "data");
    const profiles = new LibraryProfileStore(dataDir, join(root, "unused.library"));
    const profile = await profiles.createVault(join(root, "Avatars.vault"), "Avatars");
    await profiles.activate(profile.id);
    const manager = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
    expect((await manager.tryMountActiveOnStartup()).ok).toBe(true);

    const pixivImg = await makeWebp("#119988");
    const xImg = await makeWebp("#8844ff");
    const calls: string[] = [];

    const transport: AvatarTransport = {
      async discoverDanbooruUrls(artistId) {
        calls.push(`danbooru:${artistId}`);
        return ["https://www.pixiv.net/users/501", "https://x.com/test_artist", "https://broken.fanbox.cc/"];
      },
      async fetchAvatar(account: AvatarAccount) {
        calls.push(`${account.site}:${account.account}`);
        if (account.site === "pixiv") return pixivImg;
        if (account.site === "x") return xImg;
        return { status: "error", error: "site down" };
      },
    };

    const app = Fastify();
    await app.register(cookie);
    const sessionStore = new SessionStore(createSessionStorePath(dataDir), 3600);
    const authService = new AuthService(sessionStore, "s".repeat(32), false);
    const authRoutes = registerAuthSessionRoutes(app, authService);

    registerVaultHttpServer(app, profiles, manager, {
      avatarTransport: transport,
      // Candidate approval also starts a gallery sync. Keep it off the live network.
      galleryTransport: {
        async enumerate() { return []; },
        async download() { throw new Error("Unexpected gallery download"); },
      },
      adminPassword: "admin-password",
      guestPassword: "guest-password",
      sessionSecret: "s".repeat(32),
      sessionTtlSeconds: 3600,
      secureCookies: false,
      mediaCdnCache: true,
      eagleApiUrl: "http://127.0.0.1:41595",
      authService,
      getAuthSession: authRoutes.getSession,
      setAuthCookie: authRoutes.setCookie,
    });

    try {
      const vault = manager.getVaultService()!;
      const guestFolderUid = (await vault.mutateFolders({ op: "create", name: "GuestFolder", parentUid: null })).folderUid;
      const loginAdmin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "admin-password" },
      });
      const adminCookie = loginAdmin.headers["set-cookie"] as string;
      const guestSetup = await app.inject({
        method: "PUT",
        url: "/api/admin/access/guest",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { enabled: true, folderId: guestFolderUid, allowOriginalDownload: false, expiresAt: null, password: { mode: "keep" } },
      });
      expect(guestSetup.statusCode).toBe(200);
      const loginGuest = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "guest-password" },
      });
      expect(loginGuest.statusCode).toBe(200);
      const guestCookie = loginGuest.headers["set-cookie"] as string;

      const creatorId = await vault.changeCreator({ action: "create", name: "Test Artist" });
      await vault.changeCreator({ action: "setSource", id: creatorId, provider: "pixiv", tag: "501" });

      // Trigger auto-fetch via candidate link/import using a separate Danbooru candidate.
      await vault.creatorDiscovery(false, [{ provider: "danbooru", id: "888", name: "ImportedArtist", alias: "" }]);
      const candidateRes = await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "candidate", provider: "danbooru", externalId: "888" },
      });
      expect(candidateRes.statusCode).toBe(200);
      const importedId = (candidateRes.json() as { id: string }).id;

      // Priority mode short-circuits after Pixiv succeeds.
      await vi.waitFor(async () => {
        const detail = await vault.creatorDetail(importedId);
        expect(detail.avatar).toMatchObject({ kind: "social", site: "pixiv", hash: pixivImg.hash });
      }, { timeout: 5000 });
      expect(calls).toContain("danbooru:888");
      expect(calls).toContain("pixiv:501");
      expect(calls).not.toContain("x:test_artist");

      // Serving avatar requires admin auth.
      const unauth = await app.inject({ method: "GET", url: `/media/creator-avatar/${pixivImg.hash}.webp` });
      expect(unauth.statusCode).toBe(401);
      const guest = await app.inject({
        method: "GET",
        url: `/media/creator-avatar/${pixivImg.hash}.webp`,
        headers: { cookie: guestCookie },
      });
      expect(guest.statusCode).toBe(403);

      const okRes = await app.inject({
        method: "GET",
        url: `/media/creator-avatar/${pixivImg.hash}.webp`,
        headers: { cookie: adminCookie },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.headers["content-type"]).toBe("image/webp");
      const etag = okRes.headers.etag as string;
      expect(etag).toBe(`W/"avatar-${pixivImg.hash}"`);

      const cached = await app.inject({
        method: "GET",
        url: `/media/creator-avatar/${pixivImg.hash}.webp`,
        headers: { cookie: adminCookie, "if-none-match": etag },
      });
      expect(cached.statusCode).toBe(304);

      // Detail picker "fetchAvatars" fetches ALL linked sites and isolates fanbox error.
      const fetchAll = await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "fetchAvatars", id: importedId, force: false },
      });
      expect(fetchAll.statusCode).toBe(200);
      const detailAll = fetchAll.json() as Awaited<ReturnType<typeof vault.creatorDetail>>;
      expect(detailAll.avatarItems.find((i) => i.site === "pixiv")?.status).toBe("ready");
      expect(detailAll.avatarItems.find((i) => i.site === "x")?.status).toBe("ready");
      expect(detailAll.avatarItems.find((i) => i.site === "fanbox")?.status).toBe("error");

      // User picks X avatar explicitly.
      const pickX = await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "selectAvatar", id: importedId, mode: "site", site: "x", account: "test_artist" },
      });
      expect(pickX.statusCode).toBe(200);
      expect((await vault.creatorDetail(importedId)).avatar).toMatchObject({ kind: "social", site: "x", hash: xImg.hash });

      // Changing settings priority & resetting to auto picks X first now.
      await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "syncSettings", patch: { avatar: { autoFetchOnImport: true, order: ["x", "pixiv"] } } },
      });
      await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "selectAvatar", id: importedId, mode: "auto" },
      });
      expect((await vault.creatorDetail(importedId)).avatar).toMatchObject({ kind: "social", site: "x", hash: xImg.hash });

      // Backfill queue works cleanly for existing creators.
      const backfill = await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "backfillAvatars", force: false },
      });
      expect(backfill.statusCode).toBe(200);
      expect((backfill.json() as { queued: number }).queued).toBeGreaterThanOrEqual(1);

      const statusRes = await app.inject({
        method: "POST",
        url: "/api/admin/creators",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { profileId: profile.id, action: "avatarStatus" },
      });
      expect(statusRes.statusCode).toBe(200);
      await vi.waitFor(async () => {
        const res = await app.inject({
          method: "POST", url: "/api/admin/creators",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { profileId: profile.id, action: "avatarStatus", cursor: 0 },
        });
        expect(res.json()).toMatchObject({
          running: false, failed: 0, updated: 1,
          changes: [{ id: creatorId, avatar: { hash: pixivImg.hash } }],
        });
      }, { timeout: 5000 });

      // Verify direct service reuse works as well.
      const svc = new CreatorAvatarService(() => vault, transport);
      await svc.fetchForCreator(vault, creatorId, { mode: "priority", force: true });
      const failId = await vault.changeCreator({ action: "create", name: "Unavailable" });
      await vault.saveCreatorAvatarLinks(failId, ["https://broken.fanbox.cc/"]);
      await vault.creatorSettings({ avatar: { autoFetchOnImport: true, order: ["pixiv", "fanbox"] } });
      expect(svc.enqueue(vault, [creatorId, failId], { force: true })).toBe(2);
      expect(svc.enqueue(vault, [creatorId, failId], { force: true })).toBe(0);
      expect(svc.status()).toMatchObject({ running: true, total: 2 });
      await vi.waitFor(() => expect(svc.status(vault, 0)).toMatchObject({
        running: false, total: 2, completed: 2, updated: 0, failed: 1, changes: [],
      }), { timeout: 5000 });
      svc.close();
      expect((await vault.creatorDetail(creatorId)).avatar).toMatchObject({ kind: "social", site: "pixiv" });
    } finally {
      await app.close();
      sessionStore.close();
      await manager.safeEjectIfVault();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reuses cached Pixiv avatar URL without calling /ajax/user/{id}", async () => {
    clearPixivAvatarCache();
    const img = await makeWebp("#33aa88");
    const cachedUrl = "https://i.pximg.net/user-profile/img/cached_99.png";
    rememberPixivAvatarUrl("99", cachedUrl);
    const urls: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = String(input);
      urls.push(u);
      return new Response(new Uint8Array(img.bytes));
    });
    try {
      const outcome = await defaultAvatarTransport.fetchAvatar(
        { site: "pixiv", account: "99", profileUrl: "https://www.pixiv.net/users/99" },
        AbortSignal.timeout(5000),
      );
      expect(outcome).toMatchObject({ status: "ready", sourceUrl: cachedUrl });
      expect(urls).toEqual([cachedUrl]);
    } finally {
      spy.mockRestore();
      clearPixivAvatarCache();
      syncRateLimiter.reset();
    }
  });

  it("bisects Danbooru discoverBatch when 50 valid artists hit the 1000-row cap", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => String(i + 1));
    const queried: string[][] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const param = new URL(String(input)).searchParams.get("search[artist_id]") ?? "";
      const list = param.split(",").filter(Boolean);
      queried.push(list);
      if (list.length === 50) {
        return Response.json(Array.from({ length: 1000 }, (_, i) => ({
          artist_id: Number(list[i % list.length]),
          url: `https://x.com/user_${i}`,
          is_active: true,
        })));
      }
      return Response.json(list.map((id) => ({
        artist_id: Number(id),
        url: `https://x.com/artist_${id}`,
        is_active: true,
      })));
    });
    try {
      const map = await defaultAvatarTransport.discoverBatch!(ids, AbortSignal.timeout(10_000));
      expect(queried).toHaveLength(3);
      expect(queried[0]).toHaveLength(50);
      expect(queried[1]).toHaveLength(25);
      expect(queried[2]).toHaveLength(25);
      expect(map.get("1")).toEqual(["https://x.com/artist_1"]);
      expect(map.get("50")).toEqual(["https://x.com/artist_50"]);
    } finally {
      spy.mockRestore();
      syncRateLimiter.reset();
    }
  });

  it("batches Bluesky getProfiles in chunks of 25 and batch-saves Danbooru links in pipelined prep", async () => {
    clearBlueskyAvatarCache();
    const root = mkdtempSync(join(tmpdir(), "raven-avatar-bsky-"));
    const { VaultApplicationService } = await import("../../src/server/vault/index.js");
    const vault = new VaultApplicationService({ backupsParentDir: join(root, "backups"), bypassFreeSpaceCheck: true });
    const img = await makeWebp("#4477ff");
    const profileCalls: number[] = [];
    const singleCalls: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/xrpc/app.bsky.actor.getProfiles") {
        const actors = u.searchParams.getAll("actors");
        profileCalls.push(actors.length);
        return Response.json({
          profiles: actors.map((handle) => ({
            handle,
            did: `did:plc:${handle}`,
            avatar: `https://cdn.bsky.app/img/${handle}.webp`,
          })),
        });
      }
      if (u.hostname === "cdn.bsky.app") {
        return new Response(new Uint8Array(img.bytes));
      }
      if (u.pathname === "/artist_urls.json") {
        const param = u.searchParams.get("search[artist_id]") ?? "";
        const ids = param.split(",").filter(Boolean);
        return Response.json(ids.map((id) => ({
          artist_id: Number(id),
          url: `https://bsky.app/profile/a${id}.bsky.social`,
          is_active: true,
        })));
      }
      if (u.hostname === "danbooru.donmai.us" || u.hostname === "public.api.bsky.app") {
        singleCalls.push(u.href);
      }
      return Response.json([]);
    });
    const service = new CreatorAvatarService(() => vault, defaultAvatarTransport);
    try {
      await vault.mount(join(root, "avatar.vault"));
      await vault.creatorSettings({ avatar: { autoFetchOnImport: true, order: ["bluesky"] } });
      const ids: string[] = [];
      for (let i = 0; i < 30; i++) {
        const id = await vault.changeCreator({ action: "create", name: `Bsky${i}` });
        await vault.saveCreatorAvatarLinks(id, [`https://bsky.app/profile/user${i}.bsky.social`]);
        ids.push(id);
      }
      // Also include 2 undiscovered Danbooru artists to verify saveCreatorAvatarLinksBatch.
      const entries = [
        { provider: "danbooru" as const, id: "701", name: "D701", alias: "" },
        { provider: "danbooru" as const, id: "702", name: "D702", alias: "" },
      ];
      await vault.creatorDiscovery(false, entries);
      for (const e of entries) {
        ids.push(await vault.changeCreator({ action: "candidate", provider: e.provider, externalId: e.id }));
      }
      const batchSaveSpy = vi.spyOn(vault, "saveCreatorAvatarLinksBatch");
      expect(service.enqueue(vault, ids)).toBe(32);
      await vi.waitFor(() => expect(service.status().completed).toBe(32), { timeout: 15_000 });
      expect(profileCalls).toEqual([25, 7]);
      expect(batchSaveSpy).toHaveBeenCalledTimes(1);
      expect(singleCalls).toEqual([]);
    } finally {
      spy.mockRestore();
      service.close();
      await vault.safeEject();
      clearBlueskyAvatarCache();
      syncRateLimiter.reset();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("commits avatar batches with a single content_revision bump and serves cached binary blobs", async () => {
    const root = mkdtempSync(join(tmpdir(), "raven-avatar-blob-batch-"));
    const { VaultApplicationService } = await import("../../src/server/vault/index.js");
    const vault = new VaultApplicationService({ backupsParentDir: join(root, "backups"), bypassFreeSpaceCheck: true });
    try {
      await vault.mount(join(root, "avatar.vault"));
      const id1 = await vault.changeCreator({ action: "create", name: "One" });
      const id2 = await vault.changeCreator({ action: "create", name: "Two" });
      const img1 = await makeWebp("#112233");
      const img2 = await makeWebp("#445566");
      const beforeRev = Number(vault.getContentRevision());
      const changed = await vault.saveCreatorAvatarBatch([
        { creatorId: id1, site: "pixiv", account: "1", profileUrl: "https://www.pixiv.net/users/1", sourceUrl: img1.sourceUrl, status: "ready", image: img1 },
        { creatorId: id2, site: "pixiv", account: "2", profileUrl: "https://www.pixiv.net/users/2", sourceUrl: img2.sourceUrl, status: "ready", image: img2 },
      ]);
      expect(changed.filter(Boolean)).toHaveLength(2);
      expect(Number(vault.getContentRevision())).toBe(beforeRev + 1);
      const b1 = await vault.readCreatorAvatarBlobBytes(img1.hash);
      const b2 = await vault.readCreatorAvatarBlobBytes(img1.hash);
      expect(b1?.bytes).toEqual(img1.bytes);
      expect(b2).toBe(b1);
    } finally {
      await vault.safeEject();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
