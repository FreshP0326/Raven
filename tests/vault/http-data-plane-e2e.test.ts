import { makeTempDir } from "../temp-directory.js";
import { vi } from "vitest";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { CreatorSync } from "../../src/server/creator-sync.js";
import { mediaUrl } from "../../src/client/media.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import type { LinkBatch } from "../../src/server/links.js";
import type { TrashJobSnapshot } from "../../src/server/trash-job-manager.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";

async function waitForTrashJob(
  app: FastifyInstance,
  headers: Record<string, string>,
  timeoutMs = 10_000,
): Promise<TrashJobSnapshot> {
  const startedAt = Date.now();
  while (true) {
    const res = await app.inject({ method: "GET", url: "/api/admin/trash/status", headers });
    expect(res.statusCode).toBe(200);
    const { job } = res.json() as { job: TrashJobSnapshot };
    if (job.status === "completed" || job.status === "stopped" || job.status === "failed") {
      return job;
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for Vault trash job; last status=${JSON.stringify(job)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createMockEagleDir(dir: string): void {
  mkdirSync(join(dir, "images"), { recursive: true });
  writeFileSync(join(dir, "metadata.json"), JSON.stringify({ folders: [] }));
  writeFileSync(join(dir, "mtime.json"), JSON.stringify({ all: 0 }));
}

function createTestAuth(app: ReturnType<typeof Fastify>, dataDirectory: string) {
  const store = new SessionStore(createSessionStorePath(dataDirectory), 3600);
  const service = new AuthService(store, "unit-test-secret-key-32-chars-minimum!", false);
  const routes = registerAuthSessionRoutes(app, service);
  app.addHook("onClose", () => store.close());
  return {
    authService: service,
    getAuthSession: routes.getSession,
    setAuthCookie: routes.setCookie,
  };
}

describe("End-to-End Vault-V1 Fastify HTTP Data-Plane, Frontend Contract & Dual-Engine Switch", () => {
  it("serves 100% frontend-contract-aligned /api/health, /api/library, /api/bootstrap, /api/items, shapes, suggestions, region annotations, admin aliases, /media/*, shares & Safe-Eject-first switch", async () => {
    const root = makeTempDir("vault-e2e-http-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "Old.library");
    const vaultDir = join(root, "Prod.vault");
    createMockEagleDir(eagleDir);

    const pngPath = join(root, "sample-red.png");
    const pngBytes = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 230, g: 30, b: 30 } },
    })
      .png()
      .toBuffer();
    writeFileSync(pngPath, pngBytes);

    const pngPath2 = join(root, "sample-blue.png");
    const pngBytes2 = await sharp({
      create: { width: 128, height: 64, channels: 3, background: { r: 30, g: 60, b: 230 } },
    })
      .png()
      .toBuffer();
    writeFileSync(pngPath2, pngBytes2);

    const profiles = new LibraryProfileStore(dataDir, eagleDir);
    const eagleProfile = profiles.getActive();
    const vaultProfile = await profiles.createVault(vaultDir, "Production Vault");
    await profiles.activate(vaultProfile.id);

    const engineManager = new LibraryEngineManager(profiles, dataDir, {
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    const mountRes = await engineManager.tryMountActiveOnStartup();
    expect(mountRes.ok).toBe(true);

    let restartTriggered = false;
    const app = Fastify({ bodyLimit: 64 * 1024 * 1024 });
    await app.register(cookie);
    const auth = createTestAuth(app, dataDir);
    const downloaded: string[] = [];
    let failOnce = true;
    registerVaultHttpServer(app, profiles, engineManager, {
      galleryTransport: {
        async enumerate(source) {
          return (source.tag === "prints" ? ["22","23","24"] : ["21","22","23","24"]).map(id => ({ provider:source.provider,id,md5:"",rating:"g",tags:id === "24" ? ["skip"] : ["woodcut"] }));
        },
        async download(post,dir) {
          downloaded.push(post.id);
          if (post.id === "23" && failOnce) { failOnce = false; throw new Error("temporary"); }
          writeFileSync(join(dir,"original"), post.id === "22" ? pngBytes : pngBytes2);
        },
      },
      adminPassword: "strong-test-password-123",
      guestPassword: "",
      sessionSecret: "unit-test-secret-key-32-chars-minimum!",
      sessionTtlSeconds: 3600,
      secureCookies: false,
      eagleApiUrl: "http://127.0.0.1:41595",
      mediaCdnCache: true,
      mediaTokenWindowSeconds: 3600,
      ...auth,
      onScheduleRestart: () => {
        restartTriggered = true;
      },
    });
    await app.ready();

    try {
      const unauthenticatedSessions = await app.inject({ method: "GET", url: "/api/auth/sessions" });
      expect(unauthenticatedSessions.statusCode).toBe(401);

      // 1. Admin login (cookie name = raven_session matching legacy client)
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "strong-test-password-123" },
      });
      expect(login.statusCode).toBe(200);
      const adminCookie = login.headers["set-cookie"] as string;
      expect(adminCookie).toContain("raven_session=");
      expect(adminCookie).toContain("Max-Age=");
      const adminHeaders = { cookie: adminCookie, "x-raven-admin": "1" };

      const adminSessions = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: adminHeaders });
      expect(adminSessions.statusCode).toBe(200);
      expect((adminSessions.json() as { sessions: Array<{ id: string; role: string }> }).sessions).toHaveLength(1);
      expect((adminSessions.json() as { sessions: Array<{ id: string; role: string }> }).sessions[0]?.role).toBe("admin");

      const secondLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "strong-test-password-123" },
      });
      const secondCookie = secondLogin.headers["set-cookie"] as string;
      const sessionsAfterSecondLogin = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: adminHeaders });
      const secondSessionId = (sessionsAfterSecondLogin.json() as { sessions: Array<{ id: string }> }).sessions.find((session) => session.id !== (adminSessions.json() as { sessions: Array<{ id: string }> }).sessions[0]?.id)?.id;
      expect(secondSessionId).toBeTruthy();
      const revokeSecond = await app.inject({
        method: "DELETE",
        url: `/api/auth/sessions/${secondSessionId}`,
        headers: adminHeaders,
      });
      expect(revokeSecond.statusCode).toBe(200);
      const revokedHealth = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: secondCookie } });
      expect((revokedHealth.json() as { authenticated: boolean }).authenticated).toBe(false);

      // 2. Create two Vault folders
      const f1 = await app.inject({
        method: "POST",
        url: "/api/folders",
        headers: adminHeaders,
        payload: { name: "SharedFolder" },
      });
      expect(f1.statusCode).toBe(201);
      const sharedFolderId = (f1.json() as { id: string }).id;

      const f2 = await app.inject({
        method: "POST",
        url: "/api/folders",
        headers: adminHeaders,
        payload: { name: "PrivateFolder" },
      });
      expect(f2.statusCode).toBe(201);
      const privateFolderId = (f2.json() as { id: string }).id;

      // 3. Import two assets directly into Vault CAS via /api/vault/import
      const imp1 = await app.inject({
        method: "POST",
        url: "/api/vault/import",
        headers: adminHeaders,
        payload: {
          sourcePath: pngPath,
          name: "RedHero",
          ext: "png",
          folderUids: [sharedFolderId],
          tags: ["hero", "red"],
          annotation: "Vault native note",
        },
      });
      expect(imp1.statusCode).toBe(201);
      const asset1Uid = (imp1.json() as { item: { assetUid: string } }).item.assetUid;

      const imp2 = await app.inject({
        method: "POST",
        url: "/api/vault/import",
        headers: adminHeaders,
        payload: {
          sourcePath: pngPath2,
          name: "PrivateBlue",
          ext: "png",
          folderUids: [privateFolderId],
          tags: ["secret"],
        },
      });
      expect(imp2.statusCode).toBe(201);
      const asset2Uid = (imp2.json() as { item: { assetUid: string } }).item.assetUid;

      const creatorsUrl = "/api/admin/creators";
      const creatorPost = (action: string, data: Record<string, unknown> = {}) =>
        app.inject({ method: "POST", url: creatorsUrl, headers: adminHeaders, payload: { profileId: vaultProfile.id, action, ...data } });
      const creatorGet = (url: string) => app.inject({ method: "GET", url, headers: adminHeaders });
      expect((await creatorPost("create", { profileId: "stale", name: "wrong" })).statusCode).toBe(409);
      expect((await creatorPost("publicationStart", { profileId: "stale" })).statusCode).toBe(409);
      expect((await creatorPost("publicationStart")).json().state).toBe("running");
      await vi.waitFor(async () => {
        expect((await creatorPost("publicationStatus")).json()).toMatchObject({ state: "completed", checked: 2, updated: 0 });
      });
      const listUrl = creatorsUrl + "?profileId=" + vaultProfile.id;
      expect((await creatorGet(listUrl)).json().creators).toEqual([]);
      const prints = (await creatorPost("create", { name: "Prints" })).json().id;
      await creatorPost("assign", { id: prints, assetUids: [asset1Uid] });
      await creatorPost("setSource", { id: prints, provider: "gelbooru", tag: "prints" });
      await creatorPost("update", { id: prints, subscribed: true });
      await creatorPost("preferences", { id: prints, ratings: [], includeTags: [], excludeTags: ["skip"], maxItems: 0, initialAfter: "", convert: "" });
      const author = (await creatorGet(listUrl)).json().creators[0];
      expect(author).toMatchObject({ name: "Prints", count: 1, subscribed: true });
      const second = (await creatorPost("create", { name: "Designer" })).json().id;
      expect((await creatorPost("assign", { id: second, assetUids: [asset1Uid, asset2Uid] })).statusCode).toBe(200);
      expect((await creatorPost("update", { id: second, favorite: true })).statusCode).toBe(200);
      expect((await creatorPost("update", { id: author.id, note: "Print reference" })).statusCode).toBe(200);
      expect((await creatorPost("profileImage", { id: author.id, slot:"banner", assetUid:asset1Uid, position:72 })).statusCode).toBe(200);
      expect((await creatorGet(listUrl + "&creatorId=" + author.id)).json()).toMatchObject({
        note: "Print reference", unread: 0, banner: { id: asset1Uid }, avatar: { id: asset1Uid },
        customBanner:true, bannerPosition:72,
      });
      const byAuthor = "/api/items?creators=" + author.id;
      expect((await creatorGet(byAuthor + "&shape=landscape")).json().items).toEqual([]);
      expect((await creatorGet("/api/items/shapes?creators=" + author.id)).json().counts).toMatchObject({ square: 1, landscape: 0 });
      expect((await creatorGet("/api/items?creatorScope=favorites&shape=landscape")).json().items).toMatchObject([{ id: asset2Uid }]);
      const random = byAuthor + "," + second + "&sort=random&randomSeed=100&limit=1";
      const first = (await creatorGet(random)).json();
      const next = (await creatorGet(random + "&cursor=" + encodeURIComponent(first.nextCursor))).json();
      expect(new Set([first.items[0].id, next.items[0].id])).toEqual(new Set([asset1Uid,asset2Uid]));
      expect((await creatorPost("unassign", { id: author.id, assetUids: [asset1Uid] })).statusCode).toBe(200);
      expect((await creatorGet(byAuthor)).json().items).toEqual([]);

      const group = (await creatorPost("createGroup", { name: "Illustration" })).json().id;
      expect((await creatorPost("group", { id: second, groupId: group, member: true })).statusCode).toBe(200);
      expect((await creatorGet("/api/items?creatorGroup=" + group)).json().items).toHaveLength(2);
      expect((await creatorPost("group", { id: second, groupId: group, member: false })).statusCode).toBe(200);
      expect((await creatorGet("/api/items?creatorGroup=" + group)).json().items).toHaveLength(0);
      expect((await creatorPost("createWork", { assetUids: [asset1Uid, "missing"] })).statusCode).toBe(400);
      const work = (await creatorPost("createWork", { assetUids: [asset1Uid,asset2Uid] })).json();
      expect(work.id).toBeTruthy();
      const grouped = "/api/items?grouped=1&creators=" + second;
      expect((await creatorGet(grouped + "&sort=random")).json().items).toMatchObject([{ id: asset1Uid, work: { id: work.id, pages: 2 } }]);
      expect((await creatorGet(grouped + "&shape=landscape")).json().items).toMatchObject([{ id: asset2Uid }]);
      expect((await creatorGet("/api/items?workId=" + work.id)).json().items).toMatchObject([{id: asset1Uid},{id: asset2Uid}]);
      expect((await creatorPost("splitWork", { id: work.id })).statusCode).toBe(200);
      expect((await creatorGet(grouped)).json().items).toHaveLength(2);

      const sync = (action:string, planId?:string) => app.inject({ method:"POST",url:"/api/admin/creator-sync",headers:adminHeaders,
        payload:{profileId:vaultProfile.id,creatorId:author.id,action,planId} });
      const preview = (await sync("preview")).json().plan;
      expect(preview).toMatchObject({ total:2, scanned:3, next:0 });
      expect(downloaded).toEqual([]);
      expect((await sync("start","wrong")).statusCode).toBe(400);
      expect((await sync("discard",preview.id)).statusCode).toBe(200);

      // 4. Verify HealthResponse contract (prevents App.tsx 10s poll from crashing/logging out)
      const healthRes = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: adminCookie } });
      expect(healthRes.statusCode).toBe(200);
      const healthJson = healthRes.json() as {
        ok: boolean;
        authenticated: boolean;
        eagleConnected: boolean;
        itemCount?: number;
        index: { phase: string; indexed: number; operation: string; palette: { state: string }; metadata: { state: string }; recovery: { state: string } };
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.authenticated).toBe(true);
      expect(healthJson.eagleConnected).toBe(false);
      expect(healthJson.itemCount).toBe(2);
      expect(healthJson.index.phase).toBe("ready");
      expect(healthJson.index.indexed).toBe(2);
      expect(healthJson.index.operation).toBe("idle");
      expect(healthJson.index.palette.state).toBe("ready");
      expect(healthJson.index.metadata.state).toBe("ready");
      expect(healthJson.index.recovery.state).toBe("idle");

      // 5. Verify /api/library, /api/bootstrap (with skipFolders=1), /api/items, /api/items/:id exact client types
      const libRes = await app.inject({ method: "GET", url: "/api/library", headers: { cookie: adminCookie } });
      expect(libRes.statusCode).toBe(200);
      const libJson = libRes.json() as {
        engine: string;
        itemCount?: number;
        folders: Array<{ id: string; path: string; itemCount: number; totalCount: number; coverItemId?: string }>;
        index: { indexed: number };
        mediaAccess: { token: string; expiresAt: number } | null;
      };
      expect(libJson.engine).toBe("vault-v1");
      expect(libJson.itemCount).toBe(2);
      const sharedNode = libJson.folders.find((f) => f.id === sharedFolderId)!;
      expect(sharedNode.path).toBe("SharedFolder");
      expect(sharedNode.itemCount).toBe(1);
      expect(sharedNode.totalCount).toBe(1);
      expect(sharedNode.coverItemId).toBe(asset1Uid);
      expect(libJson.folders.find((folder) => folder.id === privateFolderId)?.coverItemId).toBe(asset2Uid);
      expect(libJson.index.indexed).toBe(2);
      expect(libJson.mediaAccess?.token).toBeTruthy();

      const structure = await app.inject({ url: "/api/library?covers=defer", headers: { cookie: adminCookie } });
      expect(structure.json()).toMatchObject({
        deferredCovers: true,
        folders: libJson.folders.map(({ id, path, itemCount, totalCount }) => ({ id, path, itemCount, totalCount })),
      });
      expect(structure.json().folders.every((folder: { coverItemId?: string }) => !folder.coverItemId)).toBe(true);
      const coverUrl = `/api/folder-covers?id=${sharedFolderId}&id=${privateFolderId}`;
      const covers = await app.inject({ url: coverUrl, headers: { cookie: adminCookie } });
      expect(covers.json()).toEqual(expect.arrayContaining([
        { uid: sharedFolderId, cover: asset1Uid }, { uid: privateFolderId, cover: asset2Uid },
      ]));
      expect((await app.inject({ url: "/api/folder-covers", headers: { cookie: adminCookie } })).statusCode).toBe(400);

      const foldersBoot = await app.inject({ url: "/api/bootstrap?limit=1", headers: { cookie: adminCookie } });
      expect(foldersBoot.statusCode).toBe(200);
      const foldersBootJson = foldersBoot.json<{
        library: { deferredCovers?: boolean; folders: Array<{ id: string; coverItemId?: string }> };
      }>();
      expect(foldersBootJson.library.deferredCovers).toBe(true);
      expect(foldersBootJson.library.folders.find((f) => f.id === sharedFolderId)).toBeTruthy();
      expect(foldersBootJson.library.folders.find((f) => f.id === sharedFolderId)?.coverItemId).toBeUndefined();

      const fullFoldersBoot = await app.inject({
        url: "/api/bootstrap?limit=1&deferCovers=false",
        headers: { cookie: adminCookie },
      });
      expect(fullFoldersBoot.statusCode).toBe(200);
      expect(
        fullFoldersBoot.json<{ library: { folders: Array<{ id: string; coverItemId?: string }> } }>().library.folders,
      ).toContainEqual(expect.objectContaining({ id: sharedFolderId, coverItemId: asset1Uid }));

      const bootRes = await app.inject({
        method: "GET",
        url: "/api/bootstrap?skipFolders=1&limit=20",
        headers: { cookie: adminCookie },
      });
      expect(bootRes.statusCode).toBe(200);
      const bootJson = bootRes.json() as {
        health: { index: { phase: string } };
        library: { folders: unknown[] };
        page: {
          items: Array<{ id: string; star: boolean; rating: number; aspectRatio: number; previewCapability: string; palette: string | null }>;
          mediaAccess: { token: string } | null;
        };
      };
      expect(bootJson.health.index.phase).toBe("ready");
      expect(bootJson.library.folders).toEqual([]);
      expect(bootJson.page.items).toHaveLength(2);
      expect(bootJson.page.items[0]).toMatchObject({ star: false, rating: 0, previewCapability: "native-image" });
      expect(bootJson.page.items[0].aspectRatio).toBeGreaterThan(0);

      // Search with frontend `query=` param
      const searchRes = await app.inject({
        method: "GET",
        url: "/api/items?query=RedHero",
        headers: { cookie: adminCookie },
      });
      expect(searchRes.statusCode).toBe(200);
      expect((searchRes.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([asset1Uid]);

      const searchSpy = vi.spyOn(engineManager.getVaultService()!, "searchAssets");
      try {
        expect(searchRes.headers.etag).toBeTruthy();
        const conditional = await app.inject({
          method: "GET", url: "/api/items?query=RedHero",
          headers: { cookie: adminCookie, "if-none-match": String(searchRes.headers.etag) },
        });
        expect(conditional.statusCode).toBe(304);
        expect(searchSpy).not.toHaveBeenCalled();
      } finally {
        searchSpy.mockRestore();
      }

      // Top-level ItemDetails contract
      const detailRes = await app.inject({
        method: "GET",
        url: `/api/items/${asset1Uid}`,
        headers: { cookie: adminCookie },
      });
      expect(detailRes.statusCode).toBe(200);
      const detailJson = detailRes.json() as {
        id: string;
        annotation: string;
        star: boolean;
        rating: number;
        folders: string[];
        folderIds: string[];
        tags: string[];
      };
      expect(detailJson.id).toBe(asset1Uid);
      expect(detailJson.annotation).toBe("Vault native note");
      expect(detailJson.star).toBe(false);
      expect(detailJson.rating).toBe(0);
      expect(detailJson.folderIds).toEqual([sharedFolderId]);
      expect(detailJson.folders).toEqual(["SharedFolder"]);
      expect(detailJson.tags).toEqual(["hero", "red"]);

      // 6. Newly aligned frontend routes: shapes, suggestions, media/access, admin/index, tags overview
      const shapesRes = await app.inject({ method: "GET", url: "/api/items/shapes", headers: { cookie: adminCookie } });
      expect(shapesRes.statusCode).toBe(200);
      const shapeCounts = (shapesRes.json() as { counts: Record<string, number> }).counts;
      expect(shapeCounts.square).toBe(1);
      expect(shapeCounts.landscape).toBe(1);

      const sugRes = await app.inject({
        method: "GET",
        url: "/api/search/suggestions?query=tag:he",
        headers: { cookie: adminCookie },
      });
      expect(sugRes.statusCode).toBe(200);
      expect((sugRes.json() as { suggestions: Array<{ label: string }> }).suggestions.map((s) => s.label)).toContain("hero");

      const mediaAccessRes = await app.inject({ method: "GET", url: "/api/media/access", headers: { cookie: adminCookie } });
      expect(mediaAccessRes.statusCode).toBe(200);
      const signedToken = (mediaAccessRes.json() as { mediaAccess: { token: string } }).mediaAccess.token;
      expect(signedToken).toBeTruthy();

      const adminIndexRes = await app.inject({ method: "GET", url: "/api/admin/index", headers: adminHeaders });
      expect(adminIndexRes.statusCode).toBe(200);
      expect((adminIndexRes.json() as { index: { phase: string }; database: { size: number } }).index.phase).toBe("ready");
      expect((adminIndexRes.json() as { database: { size: number } }).database.size).toBeGreaterThan(0);

      const tagsRes = await app.inject({ method: "GET", url: "/api/tags", headers: { cookie: adminCookie } });
      expect(tagsRes.statusCode).toBe(200);
      expect((tagsRes.json() as { tags: Array<{ tag: string; count: number }> }).tags.map((t) => t.tag)).toContain("hero");

      const annotationsUrl = `/api/admin/items/${asset1Uid}/annotations`;
      const readRegions = async () => (await creatorGet(`/api/items/${asset1Uid}/annotations`)).json().annotations;
      const region = await app.inject({
        method: "POST", url: annotationsUrl, headers: adminHeaders,
        payload: { x: 0.2, y: 0.3, width: 0.4, height: 0.1, note: "构图", color: "#6ee7b7" },
      });
      expect(region.statusCode).toBe(201);
      const { annotation } = region.json();
      expect(await readRegions()).toEqual([annotation]);
      const regionUrl = `${annotationsUrl}/${annotation.id}`;
      const update = await app.inject({
        method: "PATCH", url: regionUrl, headers: adminHeaders, payload: { x: 0.75, note: "边缘" },
      });
      expect(update.json().annotation).toMatchObject({ width: 0.25, note: "边缘", itemId: asset1Uid });
      expect((await app.inject({
        method: "DELETE", url: regionUrl.replace(asset1Uid, asset2Uid), headers: adminHeaders,
      })).statusCode).toBe(404);
      expect(await readRegions()).toEqual([update.json().annotation]);
      expect((await app.inject({ method: "DELETE", url: regionUrl, headers: adminHeaders })).statusCode).toBe(200);
      expect(await readRegions()).toEqual([]);

      // 7. /media/:id/download returns exact CAS bytes; /media/:id/thumbnail.webp works with signed ?access= token too!
      const dlRes = await app.inject({
        method: "GET",
        url: `/media/${asset1Uid}/download`,
        headers: { cookie: adminCookie },
      });
      expect(dlRes.statusCode).toBe(200);
      expect(Buffer.compare(dlRes.rawPayload, pngBytes)).toBe(0);

      const thumbRes = await app.inject({
        method: "GET",
        url: mediaUrl(sharedNode.coverItemId!, 0, "thumbnail", libJson.mediaAccess),
      });
      expect(thumbRes.statusCode).toBe(200);
      expect(thumbRes.headers["content-type"]).toBe("image/webp");
      const thumbMeta = await sharp(thumbRes.rawPayload).metadata();
      expect(thumbMeta.format).toBe("webp");

      const move = (ids: string[], target: string | null, source: string | null = null, profileId = vaultProfile.id) =>
        app.inject({ method: "POST", url: "/api/admin/items/move", headers: adminHeaders,
          payload: { itemIds: ids, sourceFolderId: source, targetFolderId: target, profileId } });
      expect((await move([asset1Uid], privateFolderId, null, "other-profile")).statusCode).toBe(409);
      expect((await move([asset1Uid], "missing-folder")).statusCode).toBe(400);
      expect((await move([asset1Uid, "missing-asset"], privateFolderId)).statusCode).toBe(400);
      // A failed batch must not leave the first asset in the new folder.
      expect((await move([asset1Uid, asset2Uid], privateFolderId)).json()).toMatchObject({ changedIds: [asset1Uid] });
      expect((await move([asset1Uid], null, privateFolderId)).json()).toMatchObject({ moved: 1 });

      // 8. Admin client contract mutations (/api/admin/items/:id, batch-update, trash, restore, tags/rename)
      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/admin/items/${asset1Uid}`,
        headers: adminHeaders,
        payload: { rating: 5, name: "RedHeroUpdated" },
      });
      expect(patchRes.statusCode).toBe(200);
      const patchedDetail = patchRes.json() as { star: boolean; rating: number; name: string };
      expect(patchedDetail.star).toBe(true);
      expect(patchedDetail.rating).toBe(5);
      expect((await creatorGet("/api/items?creators=" + second + "&minStar=1")).json().items).toMatchObject([{id:asset1Uid}]);
      expect((await creatorGet(byAuthor + "&minStar=1")).json().items).toHaveLength(0);

      const provenance = { author: "Artist", license: "CC BY", sourceType: "", restrictions: "", collectedAt: "2026-01-20" };
      const sourceUrl = "https://www.pixiv.net/artworks/123";
      const provenanceSaved = await app.inject({ method: "PATCH", url: `/api/admin/items/${asset1Uid}`,
        headers: adminHeaders, payload: { provenance, sourceUrl } });
      expect(provenanceSaved.json()).toMatchObject({ provenance, sourceUrl });
      const fill = () => app.inject({ method: "POST", url: "/api/admin/items/batch-update", headers: adminHeaders,
        payload: { itemIds: [asset1Uid], strategy: "fill", sourceUrl: "https://x.com/example",
          provenance: { ...provenance, author: "Other", restrictions: "署名" } } });
      expect((await fill()).json()).toMatchObject({ updated: 1, items: [{sourceUrl, provenance: { author: "Artist", restrictions: "署名" }}] });
      expect((await fill()).json()).toMatchObject({ updated: 0, skipped: 1 });

      const batchRes = await app.inject({
        method: "POST",
        url: "/api/admin/items/batch-update",
        headers: adminHeaders,
        payload: { itemIds: [asset1Uid], addTags: ["featured"] },
      });
      expect(batchRes.statusCode).toBe(200);
      expect((batchRes.json() as { updated: number }).updated).toBe(1);

      const filtered = await creatorGet("/api/items?q=" + encodeURIComponent('标签:"featured"'));
      expect(filtered.json().items).toMatchObject([{id:asset1Uid, rating:5, favorite:false}]);

      const compareHeaders = { ...adminHeaders, "x-require-idle": "1" };
      for (const action of ["trash", "restore"]) {
        const stale = await app.inject({
          method: "POST",
          url: "/api/admin/items/" + action,
          headers: compareHeaders,
          payload: { itemIds: [asset2Uid], profileId: "stale" },
        });
        expect(stale.statusCode).toBe(409);
      }
      const trashRes = await app.inject({
        method: "POST",
        url: "/api/admin/items/trash",
        headers: compareHeaders,
        payload: { itemIds: [asset2Uid], profileId: vaultProfile.id },
      });
      expect(trashRes.statusCode).toBe(202);
      const trashJob = await waitForTrashJob(app, adminHeaders);
      expect(trashJob.status).toBe("completed");
      expect(trashJob.kind).toBe("trash");
      expect(trashJob.succeeded).toBe(1);
      const afterTrash = await app.inject({ method: "GET", url: "/api/items", headers: { cookie: adminCookie } });
      expect((afterTrash.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([asset1Uid]);
      const foldersAfterTrash = await app.inject({ url: "/api/library", headers: { cookie: adminCookie } });
      expect(foldersAfterTrash.statusCode).toBe(200);
      expect(foldersAfterTrash.json<typeof libJson>().folders.find((folder) => folder.id === privateFolderId)?.coverItemId).toBeUndefined();

      const restoreRes = await app.inject({
        method: "POST",
        url: "/api/admin/items/restore",
        headers: compareHeaders,
        payload: { itemIds: [asset2Uid], profileId: vaultProfile.id },
      });
      expect(restoreRes.statusCode).toBe(202);
      const restoreJob = await waitForTrashJob(app, adminHeaders);
      expect(restoreJob.status).toBe("completed");
      expect(restoreJob.kind).toBe("restore");
      expect(restoreJob.succeeded).toBe(1);
      const foldersAfterRestore = await app.inject({ url: "/api/library", headers: { cookie: adminCookie } });
      expect(foldersAfterRestore.statusCode).toBe(200);
      expect(foldersAfterRestore.json<typeof libJson>().folders.find((folder) => folder.id === privateFolderId)?.coverItemId).toBe(asset2Uid);

      // 9. Vault-native Shares enforce Vault folder subtree + allowOriginalDownload=false!
      const shareCreate = await app.inject({
        method: "POST",
        url: "/api/admin/shares",
        headers: adminHeaders,
        payload: { name: "Client Share", rootFolderId: sharedFolderId, allowOriginalDownload: false },
      });
      expect(shareCreate.statusCode).toBe(201);
      const shareToken = (shareCreate.json() as { token: string }).token;

      const shareInfo = await app.inject({ method: "GET", url: `/api/share/${shareToken}` });
      expect(shareInfo.statusCode).toBe(200);
      expect((shareInfo.json() as { name: string }).name).toBe("Client Share");

      const shareLogin = await app.inject({ method: "POST", url: `/api/share/${shareToken}/session` });
      expect(shareLogin.statusCode).toBe(200);
      const shareCookie = shareLogin.headers["set-cookie"] as string;
      expect(shareCookie).toContain("raven_share_session=");
      const scopedCovers = await app.inject({ url: coverUrl, headers: { cookie: shareCookie } });
      expect(scopedCovers.json()).toEqual([{ uid: sharedFolderId, cover: asset1Uid }]);
      const shareSessions = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { cookie: shareCookie } });
      expect(shareSessions.statusCode).toBe(403);
      const adminStillActive = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: adminCookie } });
      expect((adminStillActive.json() as { authenticated: boolean; role: string }).role).toBe("admin");

      const shareItems = await app.inject({ method: "GET", url: "/api/items", headers: { cookie: shareCookie } });
      expect((shareItems.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([asset1Uid]);

      const shareThumb = await app.inject({
        method: "GET",
        url: `/media/${asset1Uid}/thumbnail.webp`,
        headers: { cookie: shareCookie },
      });
      expect(shareThumb.statusCode).toBe(200);

      const shareOrigBlocked = await app.inject({
        method: "GET",
        url: `/media/${asset1Uid}/original`,
        headers: { cookie: shareCookie },
      });
      expect(shareOrigBlocked.statusCode).toBe(403);

      const shareOutsideBlocked = await app.inject({
        method: "GET",
        url: `/media/${asset2Uid}/thumbnail.webp`,
        headers: { cookie: shareCookie },
      });
      expect(shareOutsideBlocked.statusCode).toBe(403);

      expect((await app.inject({ method: "GET", url: byAuthor, headers: { cookie: shareCookie } })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: listUrl, headers: { cookie: shareCookie } })).statusCode).toBe(401);

      // Non-admin (share session) is rejected on all trash control/status endpoints
      const shareAdminHeaders = { cookie: shareCookie, "x-raven-admin": "1" };
      expect((await app.inject({ method: "GET", url: "/api/admin/trash/status", headers: { cookie: shareCookie } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/trash/pause", headers: { cookie: shareCookie } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/admin/trash/pause", headers: shareAdminHeaders })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/trash/resume", headers: shareAdminHeaders })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/trash/stop", headers: shareAdminHeaders })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/trash/dismiss", headers: shareAdminHeaders })).statusCode).toBe(401);

      expect((await app.inject({ method: "POST", url: "/api/admin/import", headers: adminHeaders })).statusCode).toBe(503);

      const bytesPayload = Buffer.alloc(1_100_000, 7).toString("base64");
      const bytesImport = await app.inject({ method: "POST", url: "/api/vault/import", headers: adminHeaders, payload: { dataBase64: bytesPayload, name: "VaultBytes", ext: "png", requestKey: "vault-test-request-1", sourceUrl: "https://example.test/posts/1", folderUids: [sharedFolderId] } });
      expect(bytesImport.statusCode).toBe(201);
      const bytesUid = (bytesImport.json() as { item: { assetUid: string } }).item.assetUid;
      const replay = await app.inject({ method: "POST", url: "/api/vault/import", headers: adminHeaders, payload: { dataBase64: bytesPayload, name: "VaultBytes", ext: "png", requestKey: "vault-test-request-1", sourceUrl: "https://example.test/posts/1", folderUids: [sharedFolderId] } });
      expect(replay.statusCode).toBe(201);
      expect((replay.json() as { item: { assetUid: string } }).item.assetUid).toBe(bytesUid);

      // Bulk catalog endpoint & lite health check
      const liteHealth = await app.inject({ method: "GET", url: "/api/admin/vault/health?lite=1", headers: adminHeaders });
      expect(liteHealth.statusCode).toBe(200);
      expect((liteHealth.json() as { stats: { total: number; trash: number; contentRevision: string } }).stats).toMatchObject({
        total: 3,
        trash: 0,
      });

      const catalogPage1 = await app.inject({
        method: "GET",
        url: "/api/vault/catalog?scope=all&includeFolders=1&includeTags=1&limit=2",
        headers: adminHeaders,
      });
      expect(catalogPage1.statusCode).toBe(200);
      const cat1 = catalogPage1.json() as {
        contentRevision: string;
        items: Array<{ id: string; sourceUrl: string; folderIds?: string[]; tags?: string[] }>;
        nextCursor: string | null;
      };
      expect(cat1.items.length).toBe(2);
      expect(cat1.nextCursor).toBeTruthy();

      const catalogPage2 = await app.inject({
        method: "GET",
        url: `/api/vault/catalog?scope=all&includeFolders=1&includeTags=1&limit=2&cursor=${encodeURIComponent(cat1.nextCursor!)}`,
        headers: adminHeaders,
      });
      expect(catalogPage2.statusCode).toBe(200);
      const cat2 = catalogPage2.json() as {
        items: Array<{ id: string; sourceUrl: string; folderIds?: string[]; tags?: string[] }>;
        nextCursor: string | null;
      };
      const allCatItems = [...cat1.items, ...cat2.items];
      expect(allCatItems.map((i) => i.id)).toContain(bytesUid);
      expect(allCatItems.find((i) => i.id === bytesUid)?.sourceUrl).toBe("https://example.test/posts/1");
      expect(allCatItems.find((i) => i.id === asset1Uid)?.tags).toContain("hero");
      expect(allCatItems.find((i) => i.id === asset1Uid)?.folderIds).toContain(sharedFolderId);

      const folderCat = await app.inject({
        method: "GET",
        url: `/api/vault/catalog?scope=live&folderIds=${encodeURIComponent(sharedFolderId)}&includeFolders=1`,
        headers: adminHeaders,
      });
      expect(folderCat.statusCode).toBe(200);
      expect((folderCat.json() as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()).toEqual(
        [asset1Uid, bytesUid].sort(),
      );

      const wrongVaultCat = await app.inject({
        method: "GET",
        url: "/api/vault/catalog?scope=all",
        headers: { ...adminHeaders, "x-vault-expected-id": "wrong-vault-id" },
      });
      expect(wrongVaultCat.statusCode).toBe(409);

      // Empty trash through the same authenticated async job contract used by the client.
      const invalidEmpty = await app.inject({ method: "POST", url: "/api/admin/trash/empty", headers: adminHeaders, payload: {} });
      expect(invalidEmpty.statusCode).toBe(400);
      const trashBeforeEmpty = await app.inject({
        method: "POST",
        url: "/api/admin/items/trash",
        headers: adminHeaders,
        payload: { itemIds: [asset2Uid] },
      });
      expect(trashBeforeEmpty.statusCode).toBe(202);
      const trashBeforeEmptyJob = await waitForTrashJob(app, adminHeaders);
      expect(trashBeforeEmptyJob.status).toBe("completed");
      expect(trashBeforeEmptyJob.succeeded).toBe(1);

      const deletedCat = await app.inject({
        method: "GET",
        url: "/api/vault/catalog?scope=deleted",
        headers: adminHeaders,
      });
      expect(deletedCat.statusCode).toBe(200);
      expect((deletedCat.json() as { items: Array<{ id: string; isDeleted: boolean }> }).items).toMatchObject([
        { id: asset2Uid, isDeleted: true },
      ]);

      const empty = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        headers: adminHeaders,
        payload: { confirmation: "EMPTY_TRASH" },
      });
      expect(empty.statusCode).toBe(202);
      const emptyJob = await waitForTrashJob(app, adminHeaders);
      expect(emptyJob.status).toBe("completed");
      expect(emptyJob.kind).toBe("empty-trash");
      expect(emptyJob.succeeded).toBe(1);
      expect(emptyJob.reclaimedBlobs).toBeGreaterThanOrEqual(1);
      expect(emptyJob.reclaimedBytes).toBeGreaterThan(0);

      const statsAfterEmpty = await app.inject({ method: "GET", url: "/api/admin/vault/health", headers: adminHeaders });
      expect((statsAfterEmpty.json() as { stats: { total: number; trash: number } }).stats).toMatchObject({
        total: 2,
        trash: 0,
      });

      const emptyAgain = await app.inject({
        method: "POST",
        url: "/api/admin/trash/empty",
        headers: adminHeaders,
        payload: { confirmation: "EMPTY_TRASH" },
      });
      expect(emptyAgain.statusCode).toBe(202);
      const emptyAgainJob = await waitForTrashJob(app, adminHeaders);
      expect(emptyAgainJob.status).toBe("completed");
      expect(emptyAgainJob.succeeded).toBe(0);

      const dismissRes = await app.inject({ method: "POST", url: "/api/admin/trash/dismiss", headers: adminHeaders });
      expect(dismissRes.statusCode).toBe(200);
      const statusAfterDismiss = await app.inject({ method: "GET", url: "/api/admin/trash/status", headers: adminHeaders });
      expect(statusAfterDismiss.statusCode).toBe(200);
      expect((statusAfterDismiss.json() as { job: TrashJobSnapshot }).job.status).toBe("idle");

      const collect = await app.inject({
        method: "POST", url: "/api/vault/collect?profileId=" + vaultProfile.id + "&folderId=" + sharedFolderId,
        headers: { ...adminHeaders, "content-type": "application/octet-stream", "x-import-name": "sea.url",
          "x-import-relative-path": "sea.url", "x-import-source-url": encodeURIComponent("https://example.org/sea") },
        payload: Buffer.from("[InternetShortcut]\r\nURL=https://example.org/sea\r\n"),
      });
      expect(collect.statusCode, collect.body).toBe(200);
      const bookmark = await app.inject({ method: "GET", url: "/api/items/" + collect.json().itemId, headers: adminHeaders });
      expect(bookmark.json()).toMatchObject({ ext: "url", sourceUrl: "https://example.org/sea", folderIds: [sharedFolderId] });

      const vault = engineManager.getVaultService()!;
      const beforeMissingFolder = await vault.listAllAssetUids();
      await expect(vault.importFile({ sourcePath: pngPath, name: "missing-target", ext: "png",
        folderUids: ["removed-folder"], requireFolders: true })).rejects.toThrow("目标文件夹已移除");
      expect(await vault.listAllAssetUids()).toEqual(beforeMissingFolder);

      const queued = await app.inject({
        method: "POST", url: "/api/admin/links", headers: adminHeaders,
        payload: { profileId: vaultProfile.id, folderId: sharedFolderId, label: "测试",
          links: [{ url: "http://127.0.0.1/offline", title: "离线书签", kind: "bookmark" }] },
      });
      expect(queued.statusCode, queued.body).toBe(202);
      const deadline = Date.now() + 3000;
      let batch = queued.json<LinkBatch>();
      while (!batch.finished && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        batch = (await app.inject({ method: "GET", url: "/api/admin/links", headers: adminHeaders })).json<LinkBatch[]>()[0]!;
      }
      expect(batch.tasks[0]).toMatchObject({ state: "done", filename: "离线书签.url" });
      const saved = await app.inject({ method: "GET", url: "/api/items/" + batch.tasks[0]!.itemId, headers: adminHeaders });
      expect(saved.json()).toMatchObject({ ext: "url", sourceUrl: "http://127.0.0.1/offline", folderIds: [sharedFolderId] });

      const addNote = async () => (await app.inject({
        method: "POST", url: "/api/vault/collect?profileId=" + vaultProfile.id,
        headers: { ...adminHeaders, "content-type": "application/octet-stream", "x-import-name": "song.txt", "x-import-relative-path": "song.txt" },
        payload: Buffer.from("海风吹过的夏天"),
      })).json().itemId;
      const note = await addNote();
      const twin = await addNote();
      const noteUrl = (uid: string) => "/api/admin/notes/" + uid + "?profileId=" + vaultProfile.id;
      const read = async (uid: string) => (await app.inject({ method: "GET", url: noteUrl(uid), headers: adminHeaders })).json();
      const original = await read(note);
      expect(original.text).toBe("海风吹过的夏天");
      const search = async (q: string) => (await app.inject({ method: "GET", url: "/api/items?q=" + encodeURIComponent(q), headers: adminHeaders })).json().items;
      expect(await search("吹过")).toHaveLength(2);
      const save = (text: string) => app.inject({ method: "PUT", url: noteUrl(note), headers: adminHeaders, payload: { version: original.version, text } });
      const beforeEdit = await vault.countStats();
      const edited = await save("新的副歌旋律");
      expect(edited.statusCode, edited.body).toBe(200);
      expect((await save("过期覆盖")).statusCode).toBe(409);
      expect((await read(note)).text).toBe("新的副歌旋律");
      expect((await read(twin)).text).toBe(original.text);
      expect(await vault.countStats()).toMatchObject({ total: beforeEdit.total, blobs: beforeEdit.blobs + 1 });
      expect(await search("副歌旋律")).toMatchObject([{ id: note }]);
      expect(await search("吹过")).toMatchObject([{ id: twin }]);

      const latest = await read(note);
      const replace = await app.inject({ method: "PUT", url: noteUrl(note), headers: adminHeaders,
        payload: { version: latest.version, text: "独立修改后的正文" } });
      expect(replace.statusCode, replace.body).toBe(200);
      expect(await vault.countStats()).toMatchObject({ total: beforeEdit.total, blobs: beforeEdit.blobs + 1 });

      const policy = (patch?:Record<string,unknown>) => creatorPost("syncSettings",{patch});
      expect((await policy({downloads:20,hours:2})).statusCode).toBe(400);
      expect((await policy()).json()).toMatchObject({downloads:6,hours:24,autoConvert:false});
      expect((await policy({downloads:2,scans:2,hours:6})).json()).toMatchObject({downloads:2,hours:6});
      const job = (await sync("preview")).json().plan;
      expect((await sync("start",job.id)).statusCode).toBe(502);

      // 11. Manual Safe Eject -> online Remount works cleanly without full process restart!
      const repair = (path: string) => app.inject({
        method: "PUT", url: "/api/admin/libraries/" + vaultProfile.id + "/path", headers: adminHeaders, payload: { path },
      });
      expect((await repair(vaultDir)).statusCode).toBe(409);
      const ejectRes = await app.inject({ method: "POST", url: "/api/admin/vault/safe-eject", headers: adminHeaders });
      expect(ejectRes.statusCode).toBe(200);
      expect(engineManager.getVaultService()).toBeNull();

      expect((await repair(eagleDir)).statusCode).toBe(400);
      const movedVault = join(root, "Moved.vault");
      renameSync(vaultDir, movedVault);
      expect((await repair(movedVault)).statusCode).toBe(200);
      expect(engineManager.getActiveProfile().path).toBe(realpathSync.native(movedVault));
      const remountRes = await app.inject({ method: "POST", url: "/api/admin/vault/remount", headers: adminHeaders });
      expect(remountRes.statusCode).toBe(200);
      expect(engineManager.getVaultHealth()?.lifecycleState).toBe("RUNNING");

      expect((await policy()).json()).toMatchObject({downloads:2,scans:2,hours:6});
      expect((await sync("status")).json().plan).toMatchObject({ id:job.id, next:1, imported:1 });
      expect((await sync("start",job.id)).json().completed).toMatchObject({ imported:2, next:2 });
      expect(downloaded.slice(0,2).sort()).toEqual(["22","23"]);
      expect(downloaded.slice(2)).toEqual(["23"]);
      expect((await creatorGet(byAuthor)).json().items).toHaveLength(2);
      expect((await sync("preview")).json().plan.total).toBe(0);

      // A creator without a folder can claim the same posts without downloading a second copy.
      expect((await creatorPost("setSource",{id:second,provider:"gelbooru",tag:"woodcut"})).statusCode).toBe(200);
      const otherSync = (action:string,planId?:string) => app.inject({ method:"POST",url:"/api/admin/creator-sync",headers:adminHeaders,
        payload:{profileId:vaultProfile.id,creatorId:second,action,planId} });
      const other = (await otherSync("preview")).json().plan;
      expect(other.total).toBe(4);
      expect((await otherSync("start",other.id)).json().completed).toMatchObject({next:4,imported:0});
      expect(downloaded.slice(3).sort()).toEqual(["21","24"]);
      const originals = (await creatorGet(byAuthor)).json().items as {id:string}[];
      const reused = (await creatorGet("/api/items?creators=" + second)).json().items as {id:string}[];
      expect(reused.map(item => item.id).sort()).toEqual([asset1Uid,...originals.map(item => item.id)].sort());
      const emptyPlan = (await otherSync("preview")).json().plan;
      expect(emptyPlan.total).toBe(0);
      expect((await otherSync("start",emptyPlan.id)).statusCode).toBe(200);
      const times: (string | undefined)[] = [];
      const schedule = new CreatorSync(() => engineManager.getVaultService(), {
        async enumerate(source) { times.push(source.after); return []; },
        async download() { throw new Error("empty scan must not download"); },
      });
      await schedule.tick();
      expect(times).toHaveLength(0);
      expect((await creatorPost("schedule",{id:second,hours:1})).statusCode).toBe(400);
      await creatorPost("update",{id:second,subscribed:true});
      await creatorPost("schedule",{id:second,hours:-1});
      await policy({enabled:false});
      await schedule.tick();
      expect(times).toHaveLength(0);
      await policy({enabled:true,hours:12});
      const tomorrow=new Date();
      tomorrow.setDate(tomorrow.getDate()+1);
      await creatorPost("syncWindow",{start:22,end:5});
      await schedule.tick(tomorrow.setHours(12,0,0,0));
      expect(times).toHaveLength(0);
      await schedule.tick(tomorrow.setHours(23,0,0,0));
      await creatorPost("syncWindow",{start:0,end:0});
      expect(times).toHaveLength(1);
      expect(times[0]).toBeTruthy();
      await schedule.tick();
      expect(times).toHaveLength(1);
      await creatorPost("update",{id:second,subscribed:false});
      await schedule.tick(Date.now()+3_700_000);
      expect(times).toHaveLength(1);
      schedule.close();

      const center = (action:string, data:Record<string,unknown>={}) => app.inject({
        method:"POST",url:"/api/admin/creator-sync",headers:adminHeaders,payload:{profileId:vaultProfile.id,action,...data},
      });
      expect((await creatorGet("/api/items?creatorScope=unread")).json().items).toHaveLength(2);
      expect((await creatorGet(byAuthor + "&creatorScope=unread")).json().items).toHaveLength(2);
      const topic=(await creatorPost("create",{name:"Print series",topic:true})).json().id;
      expect((await creatorGet("/api/items?creators=" + topic + "&creatorScope=unread")).json().items).toHaveLength(0);
      expect((await creatorPost("readFeed",{assetUids:[originals[0].id]})).statusCode).toBe(200);
      expect((await creatorGet("/api/items?creatorScope=unread")).json().items).toHaveLength(1);
      expect((await creatorGet("/api/items?creatorScope=feed")).json().items).toHaveLength(2);
      expect((await center("scan")).json()).toMatchObject({candidates:expect.any(Array),issues:expect.any(Array)});
      const service=engineManager.getVaultService()!;
      const candidate={provider:"pixiv" as const,id:"654",name:"Test author",alias:"alias"};
      await service.creatorDiscovery(false,[candidate]);
      await creatorPost("candidate",{provider:"pixiv",externalId:"654",dismiss:true});
      expect((await center("discovery")).json().ignored).toContainEqual(candidate);
      await creatorPost("candidate",{provider:"pixiv",externalId:"654",restore:true});
      expect((await center("discovery")).json().candidates).toContainEqual(candidate);
      await service.enqueueCreatorTasks({kind:"sync",targets:[second]});
      expect((await otherSync("status")).json().task).toMatchObject({state:"queued"});
      expect((await sync("status")).json().task).toBeUndefined();
      const pending=await service.takeCreatorTask();
      await service.changeCreatorTask(pending!.id,"pause");
      expect((await otherSync("status")).json().task).toMatchObject({id:pending!.id,state:"paused"});
      expect(await service.takeCreatorTask()).toBeNull();
      await service.changeCreatorTask(pending!.id,"resume");
      expect((await service.takeCreatorTask())?.id).toBe(pending!.id);
      await service.changeCreatorTask(pending!.id,"cancel");
      await service.finishCreatorTask(pending!.id,"completed","late result");
      expect((await otherSync("status")).json().task).toBeUndefined();
      expect((await service.creatorTasks()).tasks.find(t=>t.id===pending!.id)?.state).toBe("cancelled");
      const options={format:"webp",quality:60,effort:3,minSaving:0,minBytes:0};
      expect((await center("enqueue",{kind:"convert",targets:[asset1Uid,asset1Uid],options})).json()).toEqual({added:1,skipped:1});
      await vi.waitFor(async()=>{
        const tasks=(await center("tasks")).json().tasks;
        expect(tasks[0]).toMatchObject({state:"completed",detail:"已另存副本"});
      },{timeout:3500});
      expect((await creatorGet("/api/items?creators="+second)).json().items).toHaveLength(4);
      expect((await center("enqueue",{kind:"sync",targets:[second]})).json().added).toBe(1);
      await vi.waitFor(async()=>{
        expect((await center("tasks")).json().tasks[0]).toMatchObject({state:"completed",kind:"sync"});
      });

      expect((await center("enqueue",{kind:"convert",targets:[asset1Uid],options:{...options,replace:true}})).json().added).toBe(1);
      await vi.waitFor(async()=>{
        expect((await center("tasks")).json().tasks[0]).toMatchObject({state:"completed",detail:"已转换原件"});
      },{timeout:3500});
      expect(await engineManager.getVaultService()!.getAssetDetail(asset1Uid)).toMatchObject({ext:"webp"});
      expect((await creatorPost("setSource",{id:topic,provider:"pixiv",tag:"https://www.pixiv.net/user/123/series/456"})).statusCode).toBe(200);
      expect((await creatorPost("setSource",{id:topic,provider:"danbooru",tag:"sea"})).statusCode).toBe(200);
      expect((await creatorPost("preferences",{id:topic,includeTags:["print"],excludeTags:[],ratings:[],initialAfter:"",maxItems:10,convert:"avif"})).statusCode).toBe(200);
      await creatorPost("subscription",{id:topic,policy:{mode:"priority",order:["pixiv","danbooru"],review:false}});
      const binding=await engineManager.getVaultService()!.creatorSyncBinding(topic,false);
      expect(binding.sources.map(s=>s.provider)).toEqual(["pixiv","danbooru"]);
      expect(binding.rules).toMatchObject({maxItems:10,convert:"avif"});
      const partial=new CreatorSync(()=>service,{
        async enumerate(source){if(source.provider==="pixiv")throw new Error("offline");return [];},
        async download(){throw new Error("empty");},
      });
      const partialPreview=await partial.handle(service,{action:"preview",creatorId:topic});
      expect(partialPreview.plan).toMatchObject({sources:["danbooru"],failedSources:["pixiv"]});
      await partial.handle(service,{action:"start",creatorId:topic,planId:partialPreview.plan!.id});
      const afterPartial=await service.creatorSyncBinding(topic,false);
      expect(afterPartial.sources.find(s=>s.provider==="pixiv")?.after).toBeUndefined();
      expect(afterPartial.sources.find(s=>s.provider==="danbooru")?.after).toBeTruthy();
      partial.close();
      expect((await creatorGet("/api/items?workId=pixiv:123")).statusCode).toBe(200);
      // 12. Switching Vault -> Eagle via HTTP executes Safe Eject FIRST, persists active profile SECOND, schedules restart!
      const switchRes = await app.inject({
        method: "POST",
        url: `/api/admin/libraries/${eagleProfile.id}/activate`,
        headers: adminHeaders,
      });
      expect(switchRes.statusCode).toBe(202);
      expect(restartTriggered).toBe(true);
      expect(engineManager.getVaultService()).toBeNull();
      expect(profiles.getActive().id).toBe(eagleProfile.id);
      expect(existsSync(join(movedVault, "library.db-shm"))).toBe(false);

      const sameRoleLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { cookie: adminCookie },
        payload: { password: "strong-test-password-123" },
      });
      expect(sameRoleLogin.statusCode).toBe(200);
      const replacedCookie = sameRoleLogin.headers["set-cookie"] as string;
      const oldSessionHealth = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: adminCookie } });
      expect((oldSessionHealth.json() as { authenticated: boolean }).authenticated).toBe(false);
      const newSessionHealth = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: replacedCookie } });
      expect((newSessionHealth.json() as { authenticated: boolean }).authenticated).toBe(true);
    } finally {
      await engineManager.safeEjectIfVault().catch(() => {});
      await app.close();
    }
  }, 20_000);

  it("boots cleanly into degraded admin recovery mode when Vault startup mount fails, keeping /api/admin/vault/health & /api/admin/libraries online", async () => {
    const root = makeTempDir("vault-e2e-degraded-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "Fallback.library");
    const vaultDir = join(root, "Broken.vault");
    createMockEagleDir(eagleDir);

    const profiles = new LibraryProfileStore(dataDir, eagleDir);
    const vaultProfile = await profiles.createVault(vaultDir, "Broken Vault");
    await profiles.activate(vaultProfile.id);

    // Corrupt vault.json so startup mount fails deterministically
    writeFileSync(join(vaultDir, "vault.json"), "{corrupted-json", "utf8");

    const engineManager = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
    const mountRes = await engineManager.tryMountActiveOnStartup();
    expect(mountRes.ok).toBe(false);
    expect(engineManager.getLastMountError()).toBeTruthy();

    const app = Fastify();
    await app.register(cookie);
    const auth = createTestAuth(app, dataDir);
    registerVaultHttpServer(app, profiles, engineManager, {
      adminPassword: "strong-test-password-123",
      guestPassword: "",
      sessionSecret: "unit-test-secret-key-32-chars-minimum!",
      sessionTtlSeconds: 3600,
      secureCookies: false,
      eagleApiUrl: "http://127.0.0.1:41595",
      ...auth,
    });
    await app.ready();

    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "strong-test-password-123" },
      });
      const adminCookie = login.headers["set-cookie"] as string;
      const adminHeaders = { cookie: adminCookie, "x-raven-admin": "1" };

      // Data-plane returns explicit 503 with mountError
      const itemsRes = await app.inject({ method: "GET", url: "/api/items", headers: { cookie: adminCookie } });
      expect(itemsRes.statusCode).toBe(503);

      // Control-plane stays 200 so admin can inspect mountError and switch back to Eagle!
      const healthRes = await app.inject({ method: "GET", url: "/api/health", headers: { cookie: adminCookie } });
      expect(healthRes.statusCode).toBe(200);
      expect((healthRes.json() as { ok: boolean; mountError: string | null }).ok).toBe(false);
      expect((healthRes.json() as { mountError: string | null }).mountError).toBeTruthy();

      const vaultAdminHealth = await app.inject({ method: "GET", url: "/api/admin/vault/health", headers: adminHeaders });
      expect(vaultAdminHealth.statusCode).toBe(200);
      expect((vaultAdminHealth.json() as { mounted: boolean; mountError: string | null }).mounted).toBe(false);

      const libsRes = await app.inject({ method: "GET", url: "/api/admin/libraries", headers: adminHeaders });
      expect(libsRes.statusCode).toBe(200);
      expect((libsRes.json() as { activeEngine: string }).activeEngine).toBe("vault-v1");
    } finally {
      await app.close();
    }
  });
});
