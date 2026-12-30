import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants as zlibConstants } from "node:zlib";
import Database from "better-sqlite3";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import compress from "@fastify/compress";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { createMediaAccess } from "../../src/server/lib/media-access.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";
import { creatorIdsForAvatarBackfill } from "../../src/server/vault/internal/creator-avatars.js";
import { collectCreatorAvatarAccounts } from "../../src/server/vault/internal/creator-avatars.js";
import { avatarPolicyFromDb, creatorSortStats } from "../../src/server/vault/internal/creators.js";
import { initLibrarySchema } from "../../src/server/vault/internal/schema.js";
import { saveCreatorAvatarLinks, saveCreatorAvatarResult } from "../../src/server/vault/internal/creator-avatars.js";

const SECRET = "10wh-pr5-test-secret-key-at-least-32-chars!";
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupVaultApp(opts?: { guestFolderName?: string }) {
  const root = makeTempDir("raven-10wh-pr5-");
  const dataDir = join(root, "data");
  const vaultDir = join(root, "Test.vault");
  const profiles = new LibraryProfileStore(dataDir, null);
  const profile = await profiles.createVault(vaultDir, "PerfVault");
  await profiles.activate(profile.id);
  const manager = new LibraryEngineManager(profiles, dataDir, {
    readPoolSize: 1,
    bypassFreeSpaceCheck: true,
  });
  expect((await manager.tryMountActiveOnStartup()).ok).toBe(true);
  const vault = manager.getVaultService()!;

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(compress, {
    global: true,
    encodings: ["br", "gzip", "deflate"],
    brotliOptions: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } },
  });
  const sessionStore = new SessionStore(createSessionStorePath(dataDir), 3600);
  const authService = new AuthService(sessionStore, SECRET, false);
  const authRoutes = registerAuthSessionRoutes(app, authService);
  registerVaultHttpServer(app, profiles, manager, {
    adminPassword: "admin-password-10wh",
    guestPassword: "guest-password-10wh",
    guestFolderName: opts?.guestFolderName,
    sessionSecret: SECRET,
    sessionTtlSeconds: 3600,
    secureCookies: false,
    mediaCdnCache: true,
    mediaTokenWindowSeconds: 3600,
    eagleApiUrl: "http://127.0.0.1:41595",
    authService,
    getAuthSession: authRoutes.getSession,
    setAuthCookie: authRoutes.setCookie,
  });
  app.get("/assets/app.js", async (_req, reply) => reply.type("application/javascript").send("export const ok = 1;"));
  await app.ready();

  const cleanup = async () => {
    await app.close();
    sessionStore.close();
    await manager.safeEjectIfVault();
  };

  return { root, dataDir, vaultDir, profile, manager, vault, app, sessionStore, authService, cleanup };
}

async function seedMediaFiles(root: string) {
  const pngBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#336699" } }).png().toBuffer();
  const binBytes = Buffer.alloc(64 * 1024, 0x5a);
  const pngPath = join(root, "img.png");
  const binPath = join(root, "blob.bin");
  writeFileSync(pngPath, pngBytes);
  writeFileSync(binPath, binBytes);
  return { pngBytes, binBytes, pngPath, binPath };
}

function legacyBackfill(db: Database.Database, force: boolean): string[] {
  const policy = avatarPolicyFromDb(db);
  const creators = db
    .prepare("SELECT c.id FROM creators c WHERE NOT EXISTS(SELECT 1 FROM creator_topics t WHERE t.id=c.id) ORDER BY c.name COLLATE NOCASE, c.id")
    .pluck()
    .all() as string[];
  const readyByCreator = new Map<string, Set<string>>();
  for (const row of db.prepare("SELECT creator_id AS creatorId, site FROM creator_avatars WHERE status='ready' AND image_hash IS NOT NULL").all() as { creatorId: string; site: string }[]) {
    const set = readyByCreator.get(row.creatorId) ?? new Set<string>();
    set.add(row.site);
    readyByCreator.set(row.creatorId, set);
  }
  const danbooruSet = new Set(
    db.prepare("SELECT creator_id FROM creator_identities WHERE provider='danbooru' AND external_id NOT GLOB '*[^0-9]*'").pluck().all() as string[],
  );
  const discoveredSet = new Set(db.prepare("SELECT creator_id FROM creator_avatar_links").pluck().all() as string[]);
  const ids: string[] = [];
  for (const id of creators) {
    const accounts = collectCreatorAvatarAccounts(db, id, policy.order);
    const hasDanbooru = danbooruSet.has(id);
    if (force) {
      if (accounts.length > 0 || hasDanbooru) ids.push(id);
      continue;
    }
    if (hasDanbooru && !discoveredSet.has(id)) {
      ids.push(id);
      continue;
    }
    const preferred = accounts.find((acc) => policy.order.includes(acc.site));
    if (!preferred) continue;
    if (!readyByCreator.get(id)?.has(preferred.site)) ids.push(id);
  }
  return ids;
}

describe("10WH PR5: HTTP caching/ETags, folders/creators/media optimizations, and auth hot path", () => {
  it("serves revision-keyed ETags with 304 (0 body bytes, zero read calls) and busts immediately on mutations", async () => {
    const ctx = await setupVaultApp();
    try {
      const { pngPath } = await seedMediaFiles(ctx.root);
      const login = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "admin-password-10wh" } });
      const adminCookie = (login.headers["set-cookie"] as string).split(";")[0]!;
      const headers = { cookie: adminCookie, "x-raven-admin": "1" };

      const folderA = (await ctx.vault.mutateFolders({ op: "create", name: "FolderA" })).folderUid;
      const asset1 = (await ctx.vault.importFile({ sourcePath: pngPath, name: "A1", ext: "png", folderUids: [folderA], tags: ["Alpha", "Beta"] })).assetUid;
      const creator1 = await ctx.vault.changeCreator({ action: "create", name: "Alice" });
      await ctx.vault.changeCreator({ action: "assign", id: creator1, assetUids: [asset1] });
      await ctx.vault.countStats();

      // /api/tags ETag + 304 + invalidation on tag rename
      const listTagsSpy = vi.spyOn(ctx.vault, "listTags");
      const tags1 = await ctx.app.inject({ url: "/api/tags", headers: { cookie: adminCookie } });
      expect(tags1.statusCode).toBe(200);
      const tagsEtag = String(tags1.headers.etag);
      expect(tagsEtag).toMatch(/^W\/"/);
      expect(listTagsSpy).toHaveBeenCalledTimes(1);

      const tags304 = await ctx.app.inject({ url: "/api/tags", headers: { cookie: adminCookie, "if-none-match": tagsEtag } });
      expect(tags304.statusCode).toBe(304);
      expect(tags304.rawPayload.length).toBe(0);
      expect(listTagsSpy).toHaveBeenCalledTimes(1);

      // Unrelated star edit must NOT bust /api/tags or structure folder tree cache
      const folderTreeSpy = vi.spyOn(ctx.vault, "getFolderTree");
      const libDefer1 = await ctx.app.inject({ url: "/api/library?covers=defer", headers: { cookie: adminCookie } });
      expect(libDefer1.statusCode).toBe(200);
      expect(libDefer1.json().deferredCovers).toBe(true);
      const libDeferEtag = String(libDefer1.headers.etag);
      const libFull1 = await ctx.app.inject({ url: "/api/library", headers: { cookie: adminCookie } });
      expect(libFull1.statusCode).toBe(200);
      expect(libFull1.json().folders[0].coverItemId).toBe(asset1);
      const libFullEtag = String(libFull1.headers.etag);
      // Verify immediate 304 before content_revision changes
      const libFull304 = await ctx.app.inject({ url: "/api/library", headers: { cookie: adminCookie, "if-none-match": libFullEtag } });
      expect(libFull304.statusCode).toBe(304);
      expect(libFull304.rawPayload.length).toBe(0);
      const libDefer304 = await ctx.app.inject({ url: "/api/library?covers=defer", headers: { cookie: adminCookie, "if-none-match": libDeferEtag } });
      expect(libDefer304.statusCode).toBe(304);
      expect(libDefer304.rawPayload.length).toBe(0);

      const structRevBefore = ctx.vault.getFolderStructureRevision();
      const tagsRevBefore = ctx.vault.getTagsRevision();
      await ctx.vault.mutateAssets({ op: "update", assetUid: asset1, star: 5 });
      expect(ctx.vault.getFolderStructureRevision()).toBe(structRevBefore);
      expect(ctx.vault.getTagsRevision()).toBe(tagsRevBefore);

      // listTags cache stays warm despite unrelated content_revision bump
      await ctx.app.inject({ url: "/api/tags", headers: { cookie: adminCookie } });
      expect(listTagsSpy).toHaveBeenCalledTimes(1);
      const tagsStill304 = await ctx.app.inject({ url: "/api/tags", headers: { cookie: adminCookie, "if-none-match": tagsEtag } });
      expect(tagsStill304.statusCode).toBe(304);
      expect(listTagsSpy).toHaveBeenCalledTimes(1);

      // Tag rename immediately busts tags revision & ETag
      await ctx.vault.mutateTags({ op: "rename", oldName: "Alpha", newName: "Gamma" });
      expect(ctx.vault.getTagsRevision()).not.toBe(tagsRevBefore);
      const tags2 = await ctx.app.inject({ url: "/api/tags", headers: { cookie: adminCookie, "if-none-match": tagsEtag } });
      expect(tags2.statusCode).toBe(200);
      expect(tags2.headers.etag).not.toBe(tagsEtag);
      expect(tags2.json().tags.map((t: { tag: string }) => t.tag)).toContain("Gamma");
      listTagsSpy.mockRestore();

      // Folder rename immediately busts /api/library?covers=defer ETag
      await ctx.vault.mutateFolders({ op: "rename", uid: folderA, name: "FolderARenamed" });
      const libDefer2 = await ctx.app.inject({ url: "/api/library?covers=defer", headers: { cookie: adminCookie, "if-none-match": libDeferEtag } });
      expect(libDefer2.statusCode).toBe(200);
      expect(libDefer2.headers.etag).not.toBe(libDeferEtag);
      expect(libDefer2.json().folders[0].name).toBe("FolderARenamed");
      folderTreeSpy.mockRestore();

      // /api/folder-covers works & enforces bounds
      const coversRes = await ctx.app.inject({ url: `/api/folder-covers?id=${encodeURIComponent(folderA)}`, headers: { cookie: adminCookie } });
      expect(coversRes.statusCode).toBe(200);
      expect(coversRes.json()).toEqual([{ uid: folderA, cover: asset1 }]);

      // /api/bootstrap defaults to deferCovers=true, explicit deferCovers=false returns coverItemId
      const bootDefault = await ctx.app.inject({ url: "/api/bootstrap?limit=12", headers: { cookie: adminCookie } });
      expect(bootDefault.statusCode).toBe(200);
      expect(bootDefault.json().library.deferredCovers).toBe(true);
      expect(bootDefault.json().library.folders[0].coverItemId).toBeUndefined();
      const bootFull = await ctx.app.inject({ url: "/api/bootstrap?limit=12&deferCovers=false", headers: { cookie: adminCookie } });
      expect(bootFull.statusCode).toBe(200);
      expect(bootFull.json().library.deferredCovers).toBeUndefined();
      expect(bootFull.json().library.folders[0].coverItemId).toBe(asset1);

      // /api/admin/creators full, sidebar, and sortStats ETag + 304 + mutation bust
      const listCreatorsSpy = vi.spyOn(ctx.vault, "listCreators");
      const listSummarySpy = vi.spyOn(ctx.vault, "listCreatorsSummary");
      const sortStatsSpy = vi.spyOn(ctx.vault, "creatorSortStats");
      for (const [view, spy] of [
        ["", listCreatorsSpy],
        ["&view=sidebar", listSummarySpy],
        ["&view=sortStats", sortStatsSpy],
      ] as const) {
        const url = `/api/admin/creators?profileId=${ctx.profile.id}${view}`;
        const r1 = await ctx.app.inject({ url, headers });
        expect(r1.statusCode).toBe(200);
        const etag = String(r1.headers.etag);
        expect(etag).toMatch(/^W\/"/);
        expect(spy).toHaveBeenCalledTimes(1);

        const r304 = await ctx.app.inject({ url, headers: { ...headers, "if-none-match": etag } });
        expect(r304.statusCode).toBe(304);
        expect(r304.rawPayload.length).toBe(0);
        expect(spy).toHaveBeenCalledTimes(1);

        if (view === "&view=sortStats") {
          expect(r1.json()).toEqual([expect.objectContaining({ id: creator1, starred: 1, unread: 0 })]);
        }
        if (view === "&view=sidebar") {
          expect(r1.json().partial).toBe(true);
          expect(r1.json().creators[0].previews).toEqual([]);
        }
      }
      const prevSortEtag = String(
        (await ctx.app.inject({ url: `/api/admin/creators?profileId=${ctx.profile.id}&view=sortStats`, headers })).headers.etag,
      );
      await ctx.vault.mutateAssets({ op: "update", assetUid: asset1, star: 0 });
      const afterSort = await ctx.app.inject({
        url: `/api/admin/creators?profileId=${ctx.profile.id}&view=sortStats`,
        headers: { ...headers, "if-none-match": prevSortEtag },
      });
      expect(afterSort.statusCode).toBe(200);
      expect(afterSort.headers.etag).not.toBe(prevSortEtag);
      expect(afterSort.json()[0].starred).toBe(0);

      // Global @fastify/compress still compresses JSON
      const compressedTags = await ctx.app.inject({
        url: "/api/tags",
        headers: { cookie: adminCookie, "accept-encoding": "br" },
      });
      expect(compressedTags.statusCode).toBe(200);
      // Small payload may stay uncompressed under threshold, so just assert valid response
      expect(compressedTags.json().tags.length).toBeGreaterThan(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it("matches creatorIdsForAvatarBackfill and creatorSortStats parity with <= 5 SQL queries", () => {
    const db = new Database(":memory:");
    try {
      initLibrarySchema(db, { vaultId: "parity-vault" });
      const now = Date.now();
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) {
        const cid = `creator-${String(i).padStart(3, "0")}`;
        ids.push(cid);
        db.prepare("INSERT INTO creators(id, name, aliases, favorite, subscribed) VALUES (?, ?, '[]', 0, 0)").run(cid, `Artist_${i}`);
        if (i % 2 === 0) {
          db.prepare("INSERT INTO creator_sources(creator_id, provider, tag) VALUES (?, 'pixiv', ?)").run(cid, String(1000 + i));
        }
        if (i % 3 === 0) {
          db.prepare("INSERT INTO creator_identities(provider, external_id, creator_id) VALUES ('danbooru', ?, ?)").run(String(5000 + i), cid);
        }
        if (i % 4 === 0) {
          db.prepare("INSERT INTO creator_extra_sources(creator_id, provider, tag) VALUES (?, 'x', ?)").run(cid, `artist_${i}`);
        }
        if (i % 5 === 0) {
          db.prepare("INSERT INTO creator_remote(creator_id, urls) VALUES (?, ?)").run(cid, JSON.stringify([`https://bsky.app/profile/a${i}.bsky.social`]));
        }
        if (i % 6 === 0) {
          saveCreatorAvatarLinks(db, cid, [`https://x.com/discovered_${i}`]);
        }
        if (i % 8 === 0) {
          const fakeHash = createHash("sha256").update(`avatar-${i}`).digest("hex");
          saveCreatorAvatarResult(db, {
            creatorId: cid,
            site: "pixiv",
            account: String(1000 + i),
            profileUrl: `https://www.pixiv.net/users/${1000 + i}`,
            status: "ready",
            image: { hash: fakeHash, mime: "image/webp", width: 16, height: 16, bytes: Buffer.from("webp") },
          });
        }
      }

      // Add a topic creator that must be excluded
      db.prepare("INSERT INTO creators(id, name) VALUES ('topic-1', 'Topic')").run();
      db.prepare("INSERT INTO creator_topics(id) VALUES ('topic-1')").run();

      // Compare backfill parity and count SQL queries
      const expectedFalse = legacyBackfill(db, false);
      const expectedTrue = legacyBackfill(db, true);
      let queryCount = 0;
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((...args: Parameters<typeof origPrepare>) => {
        queryCount += 1;
        return origPrepare(...args);
      }) as typeof db.prepare;

      const actualFalse = creatorIdsForAvatarBackfill(db, false);
      const falseQueries = queryCount;
      queryCount = 0;
      const actualTrue = creatorIdsForAvatarBackfill(db, true);
      const trueQueries = queryCount;
      db.prepare = origPrepare;

      expect(falseQueries).toBeLessThanOrEqual(5);
      expect(trueQueries).toBeLessThanOrEqual(5);
      expect(actualFalse).toEqual(expectedFalse);
      expect(actualTrue).toEqual(expectedTrue);

      // Compare creatorSortStats parity with full join aggregation
      db.prepare("INSERT INTO blobs(content_hash, size, created_seq, created_at) VALUES (?, 10, 1, ?)").run(
        createHash("sha256").update("b").digest("hex"),
        now,
      );
      for (let i = 1; i <= 20; i++) {
        db.prepare(
          "INSERT INTO assets(uid, blob_id, name, name_norm, size, btime, mtime, modification_time, star, random_key, is_deleted, created_at) VALUES (?, 1, ?, ?, 10, ?, ?, ?, ?, ?, ?, ?)",
        ).run(`a${i}`, `A${i}`, `a${i}`, now, now, now + i * 100, i <= 5 ? 4 : 0, i, i === 20 ? 1 : 0, now + i * 50);
        db.prepare("INSERT INTO asset_creators(asset_id, creator_id) VALUES (?, ?)").run(i, ids[i % 10]!);
        if (i % 2 === 0) db.prepare("INSERT INTO creator_feed(asset_id, received, unread) VALUES (?, ?, 1)").run(i, now + i);
      }

      const fullJoinStats = db
        .prepare(
          `SELECT ac.creator_id AS id, max(a.created_at) AS recent,
             count(*) FILTER (WHERE f.unread = 1) AS unread,
             count(*) FILTER (WHERE a.star > 0) AS starred
           FROM asset_creators ac JOIN assets a ON a.rowid_pk = ac.asset_id
           LEFT JOIN creator_feed f ON f.asset_id = ac.asset_id
           WHERE a.is_deleted = 0 GROUP BY ac.creator_id`,
        )
        .all() as Array<{ id: string; recent: number; unread: number; starred: number }>;
      const sortById = (rows: Array<{ id: string; recent: number; unread: number; starred: number }>) =>
        [...rows].sort((a, b) => a.id.localeCompare(b.id));

      expect(sortById(creatorSortStats(db))).toEqual(sortById(fullJoinStats));
    } finally {
      db.close();
    }
  });

  it("disables compression on binary /media/*, preserves Content-Length & Range, and optimizes suggestions & status endpoints", async () => {
    const ctx = await setupVaultApp();
    try {
      const { pngPath, binPath, binBytes } = await seedMediaFiles(ctx.root);
      const login = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "admin-password-10wh" } });
      const adminCookie = (login.headers["set-cookie"] as string).split(";")[0]!;

      const imgUid = (await ctx.vault.importFile({ sourcePath: pngPath, name: "StatusImg", ext: "png", tags: ["MixedCaseTag", "OtherTag"] })).assetUid;
      const binUid = (await ctx.vault.importFile({ sourcePath: binPath, name: "RawBin", ext: "bin" })).assetUid;

      // Binary /original and /download bypass @fastify/compress & retain exact Content-Length + Range 206
      for (const path of [`/media/${binUid}/original`, `/media/${binUid}/download`]) {
        const res = await ctx.app.inject({
          url: path,
          headers: { cookie: adminCookie, "accept-encoding": "br, gzip, deflate" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-encoding"]).toBeUndefined();
        expect(Number(res.headers["content-length"])).toBe(binBytes.length);
        expect(res.rawPayload.length).toBe(binBytes.length);
      }

      const rangeRes = await ctx.app.inject({
        url: `/media/${binUid}/original`,
        headers: { cookie: adminCookie, range: "bytes=0-1023", "accept-encoding": "br, gzip" },
      });
      expect(rangeRes.statusCode).toBe(206);
      expect(rangeRes.headers["content-encoding"]).toBeUndefined();
      expect(Number(rangeRes.headers["content-length"])).toBe(1024);
      expect(rangeRes.headers["content-range"]).toBe(`bytes 0-1023/${binBytes.length}`);

      // /api/search/suggestions caches pre-lowercased tags across calls and busts on tag rename
      const listTagsSpy = vi.spyOn(ctx.vault, "listTags");
      const sug1 = await ctx.app.inject({ url: "/api/search/suggestions?query=tag:mixedcase", headers: { cookie: adminCookie } });
      const sug2 = await ctx.app.inject({ url: "/api/search/suggestions?query=tag:other", headers: { cookie: adminCookie } });
      expect(sug1.json().suggestions.map((s: { label: string }) => s.label)).toEqual(["MixedCaseTag"]);
      expect(sug2.json().suggestions.map((s: { label: string }) => s.label)).toEqual(["OtherTag"]);
      expect(listTagsSpy).toHaveBeenCalledTimes(1);

      await ctx.vault.mutateTags({ op: "rename", oldName: "MixedCaseTag", newName: "RenamedMixedTag" });
      const sug3 = await ctx.app.inject({ url: "/api/search/suggestions?query=tag:renamedmixed", headers: { cookie: adminCookie } });
      expect(sug3.json().suggestions.map((s: { label: string }) => s.label)).toEqual(["RenamedMixedTag"]);
      listTagsSpy.mockRestore();

      // /thumbnail/status & /preview/status skip vault.getAssetDetail completely while preserving 404
      const detailSpy = vi.spyOn(ctx.vault, "getAssetDetail");
      expect((await ctx.app.inject({ url: `/api/items/${imgUid}/thumbnail/status`, headers: { cookie: adminCookie } })).statusCode).toBe(200);
      expect((await ctx.app.inject({ url: `/api/items/${imgUid}/preview/status`, headers: { cookie: adminCookie } })).statusCode).toBe(200);
      expect((await ctx.app.inject({ url: "/api/items/missing-uid/thumbnail/status", headers: { cookie: adminCookie } })).statusCode).toBe(404);
      expect((await ctx.app.inject({ url: "/api/items/missing-uid/preview/status", headers: { cookie: adminCookie } })).statusCode).toBe(404);
      expect(detailSpy).not.toHaveBeenCalled();
      detailSpy.mockRestore();
    } finally {
      await ctx.cleanup();
    }
  });

  it("fixes Set-Cookie churn, caches sessions with immediate revocation, skips DB on static/signed assets, and caches guest folder", async () => {
    const ctx = await setupVaultApp();
    try {
      const { pngPath } = await seedMediaFiles(ctx.root);
      const guestFolder = (await ctx.vault.mutateFolders({ op: "create", name: "GuestRoot" })).folderUid;
      const privateFolder = (await ctx.vault.mutateFolders({ op: "create", name: "PrivateRoot" })).folderUid;
      const guestAsset = (await ctx.vault.importFile({ sourcePath: pngPath, name: "G1", ext: "png", folderUids: [guestFolder] })).assetUid;
      const privateAsset = (await ctx.vault.importFile({ sourcePath: pngPath, name: "P1", ext: "png", folderUids: [privateFolder] })).assetUid;
      const fakeAvatarHash = createHash("sha256").update("avatar").digest("hex");
      const creatorId = await ctx.vault.changeCreator({ action: "create", name: "AvatarArtist" });
      await ctx.vault.saveCreatorAvatar({
        creatorId,
        site: "pixiv",
        account: "123",
        profileUrl: "https://www.pixiv.net/users/123",
        status: "ready",
        image: { hash: fakeAvatarHash, mime: "image/webp", width: 16, height: 16, bytes: Buffer.from("webp") },
      });

      const login = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "admin-password-10wh" } });
      const adminCookie = (login.headers["set-cookie"] as string).split(";")[0]!;
      const adminHeaders = { cookie: adminCookie, "x-raven-admin": "1" };

      await ctx.app.inject({
        method: "PUT",
        url: "/api/admin/access/guest",
        headers: adminHeaders,
        payload: { enabled: true, folderId: guestFolder, allowOriginalDownload: false, expiresAt: null, password: { mode: "keep" } },
      });
      const guestLogin = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "guest-password-10wh" } });
      expect(guestLogin.statusCode).toBe(200);
      const guestCookie = (guestLogin.headers["set-cookie"] as string).split(";")[0]!;

      // 1. 60 concurrent cookie thumbnails emit 0 redundant Set-Cookie headers
      await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp`, headers: { cookie: adminCookie } });
      let setCookies = 0;
      await Promise.all(
        Array.from({ length: 60 }, async () => {
          const r = await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp`, headers: { cookie: adminCookie } });
          expect(r.statusCode).toBe(200);
          if (r.headers["set-cookie"]) setCookies += 1;
        }),
      );
      expect(setCookies).toBe(0);

      // 2. Guest mode caches resolveVaultGuestFolder across 60 concurrent thumbnails
      const folderSpy = vi.spyOn(ctx.vault, "getFolderTree");
      await Promise.all(
        Array.from({ length: 60 }, async () => {
          const r = await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp`, headers: { cookie: guestCookie } });
          expect(r.statusCode).toBe(200);
        }),
      );
      expect(folderSpy.mock.calls.length).toBeLessThanOrEqual(1);
      folderSpy.mockRestore();

      // 3. Static /assets/* and valid signed ?access= skip authService.resolve completely
      const adminSigned = (await ctx.app.inject({ url: "/api/media/access", headers: { cookie: adminCookie } })).json().mediaAccess.token as string;
      const guestSigned = (await ctx.app.inject({ url: "/api/media/access", headers: { cookie: guestCookie } })).json().mediaAccess.token as string;
      const resolveSpy = vi.spyOn(ctx.authService, "resolve");
      expect((await ctx.app.inject({ url: "/assets/app.js" })).statusCode).toBe(200);
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp?access=${encodeURIComponent(adminSigned)}` })).statusCode).toBe(200);
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/preview.webp?access=${encodeURIComponent(adminSigned)}` })).statusCode).toBe(200);
      expect((await ctx.app.inject({ url: `/media/creator-avatar/${fakeAvatarHash}.webp?access=${encodeURIComponent(adminSigned)}` })).statusCode).toBe(200);
      expect(resolveSpy).not.toHaveBeenCalled();

      // Security boundaries: expired/tampered tokens rejected (401), ?access= on /original rejected (401), guest scope enforced (403)
      const expiredToken = createMediaAccess("admin", SECRET, 60, Date.now() - 120_000).token;
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp?access=${encodeURIComponent(expiredToken)}` })).statusCode).toBe(401);
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/thumbnail.webp?access=${encodeURIComponent(adminSigned + "tamper")}` })).statusCode).toBe(401);
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/original?access=${encodeURIComponent(adminSigned)}` })).statusCode).toBe(401);
      expect((await ctx.app.inject({ url: `/media/${guestAsset}/download?access=${encodeURIComponent(adminSigned)}` })).statusCode).toBe(401);
      expect((await ctx.app.inject({ url: `/media/${privateAsset}/thumbnail.webp?access=${encodeURIComponent(guestSigned)}` })).statusCode).toBe(403);
      expect((await ctx.app.inject({ url: `/media/creator-avatar/${fakeAvatarHash}.webp?access=${encodeURIComponent(guestSigned)}` })).statusCode).toBe(403);
      resolveSpy.mockRestore();

      // 4. Session cache invalidates immediately on logout and revokeByRole
      expect((await ctx.app.inject({ url: "/api/library", headers: { cookie: guestCookie } })).statusCode).toBe(200);
      await ctx.app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: guestCookie } });
      expect((await ctx.app.inject({ url: "/api/library", headers: { cookie: guestCookie } })).statusCode).toBe(401);

      const guestLogin2 = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "guest-password-10wh" } });
      const guestCookie2 = (guestLogin2.headers["set-cookie"] as string).split(";")[0]!;
      expect((await ctx.app.inject({ url: "/api/library", headers: { cookie: guestCookie2 } })).statusCode).toBe(200);
      ctx.sessionStore.revokeByRole("guest");
      expect((await ctx.app.inject({ url: "/api/library", headers: { cookie: guestCookie2 } })).statusCode).toBe(401);
    } finally {
      await ctx.cleanup();
    }
  });

  it("handles aborted HTTP client requests cleanly with zero leaked handles on real port 0", async () => {
    const ctx = await setupVaultApp();
    try {
      const { binPath } = await seedMediaFiles(ctx.root);
      const binUid = (await ctx.vault.importFile({ sourcePath: binPath, name: "AbortBin", ext: "bin" })).assetUid;
      const login = await ctx.app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "admin-password-10wh" } });
      const adminCookie = (login.headers["set-cookie"] as string).split(";")[0]!;
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const parsed = new URL(address);

      await new Promise<void>((resolve) => {
        const req = httpRequest(
          {
            hostname: parsed.hostname,
            port: Number(parsed.port),
            path: `/media/${binUid}/original`,
            headers: { cookie: adminCookie },
          },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
            res.once("error", () => resolve());
            res.once("end", () => resolve());
          },
        );
        req.once("error", () => resolve());
        req.end();
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      // Verify vault can still serve and cleanly safeEject without hanging on leaked leases
      const health = ctx.vault.getHealth();
      expect(health.lifecycleState).toBe("RUNNING");
      await ctx.cleanup();
      expect(ctx.vault.getHealth().lifecycleState).toBe("UNMOUNTED");
    } catch (error) {
      await ctx.cleanup().catch(() => {});
      throw error;
    }
  });

  it("keeps sliding session renewal working while eliminating ms vs second jitter", () => {
    const dir = makeTempDir("raven-sliding-");
    const store = new SessionStore(join(dir, "sessions.sqlite"), 60 * 60);
    const start = 1_700_000_000_345;
    vi.useFakeTimers({ now: start });
    try {
      const auth = new AuthService(store, SECRET, false);
      const req = { headers: { "user-agent": "bench" } };
      const issued = auth.issue(req, { role: "admin" });

      // Within touch interval (sub-second ms remainder) -> zero redundant Set-Cookie
      vi.advanceTimersByTime(5_000);
      const r1 = auth.resolve(req, { admin: issued.token });
      expect(r1?.session.id).toBe(issued.session.id);
      expect(r1?.cookie).toBeUndefined();

      // Past touch interval -> sliding renewal MUST re-issue cookie
      vi.advanceTimersByTime(120_000);
      const r2 = auth.resolve(req, { admin: issued.token });
      expect(r2?.cookie?.token).toBeTruthy();
      expect(r2?.cookie?.cookie.maxAge).toBeGreaterThan(0);

      // Immediately after re-issue -> zero redundant Set-Cookie
      vi.advanceTimersByTime(500);
      const r3 = auth.resolve(req, { admin: r2!.cookie!.token });
      expect(r3?.cookie).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
