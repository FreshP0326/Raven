import { desktopMaintenance } from "../src/server/desktop-maintenance.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { AccessSettingsStore } from "../src/server/access-settings.js";
import { AuthService, createSessionStorePath, SHARE_SESSION_COOKIE } from "../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../src/server/lib/auth-routes.js";
import { SessionStore } from "../src/server/lib/session-store.js";
import { LibraryProfileStore } from "../src/server/library-profiles.js";
import { LibraryEngineManager } from "../src/server/library-engine-manager.js";
import { registerVaultHttpServer } from "../src/server/vault-http-adapter.js";

const dirs: string[] = [];
async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
});

describe("unified access settings, guest scoping and Vault shares", () => {
  it("enforces admin password rotation, guest fail-closed folder scope, original download limits, preview, and password-protected Vault shares", async () => {
    const root = await makeTempDir("vault-access-e2e-");
    const dataDir = join(root, "data");
    const vaultDir = join(root, "library.vault");
    const profiles = new LibraryProfileStore(dataDir, null);
    const created = await profiles.createVault(vaultDir, "AccessVault");
    await profiles.activate(created.id);
    const manager = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
    const mounted = await manager.tryMountActiveOnStartup();
    expect(mounted.ok).toBe(true);
    const vault = manager.getVaultService()!;

    const pngA = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#3366cc" } }).png().toBuffer();
    const pngB = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#cc6633" } }).png().toBuffer();
    const fileA = join(vault.getCanonicalVaultRoot(), "tmp", "a.png");
    const fileB = join(vault.getCanonicalVaultRoot(), "tmp", "b.png");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(fileA, pngA);
    await writeFile(fileB, pngB);
    const folderA = (await vault.mutateFolders({ op: "create", name: "FolderA", parentUid: null })).folderUid;
    const folderB = (await vault.mutateFolders({ op: "create", name: "FolderB", parentUid: null })).folderUid;
    const assetA = (await vault.importFile({ sourcePath: fileA, name: "ItemA", ext: "png", folderUids: [folderA] })).assetUid;
    const assetB = (await vault.importFile({ sourcePath: fileB, name: "ItemB", ext: "png", folderUids: [folderB] })).assetUid;

    const app = Fastify();
    await app.register(cookie);
    const sessionStore = new SessionStore(createSessionStorePath(dataDir), 3600);
    const authService = new AuthService(sessionStore, "x".repeat(40), false);
    const authRoutes = registerAuthSessionRoutes(app, authService);

    registerVaultHttpServer(app, profiles, manager, {
      adminPassword: "initial-admin-password-1",
      guestPassword: "legacy-guest-password-1",
      sessionSecret: "x".repeat(40),
      sessionTtlSeconds: 3600,
      secureCookies: false,
      mediaCdnCache: true,
      eagleApiUrl: "http://127.0.0.1:41595",
      authService,
      getAuthSession: authRoutes.getSession,
      setAuthCookie: authRoutes.setCookie,
    });

    try {
      // 1. Legacy guest without configured folder MUST FAIL CLOSED on login & data routes.
      const unconfiguredGuestLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "legacy-guest-password-1" },
      });
      expect(unconfiguredGuestLogin.statusCode).toBe(403);

      // Even if a guest session cookie was issued directly, data routes fail closed with 403 while avatar stays 403.
      const forcedGuest = authService.issue({ headers: { "user-agent": "test" } }, { role: "guest" });
      const forcedCookie = `${forcedGuest.cookieName}=${forcedGuest.token}`;
      expect((await app.inject({ url: "/api/library", headers: { cookie: forcedCookie } })).statusCode).toBe(403);
      expect((await app.inject({ url: "/api/items", headers: { cookie: forcedCookie } })).statusCode).toBe(403);
      expect((await app.inject({ url: `/media/${assetA}/thumbnail.webp`, headers: { cookie: forcedCookie } })).statusCode).toBe(403);

      // 2. Admin login + password change revokes other sessions & rejects old password.
      const login1 = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "initial-admin-password-1" } });
      expect(login1.statusCode).toBe(200);
      const adminCookie1 = (login1.headers["set-cookie"] as string).split(";")[0]!;
      const login2 = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "initial-admin-password-1" } });
      const adminCookie2 = (login2.headers["set-cookie"] as string).split(";")[0]!;

      const changePwd = await app.inject({
        method: "POST",
        url: "/api/admin/access/admin-password",
        headers: { cookie: adminCookie1, "x-raven-admin": "1" },
        payload: { currentPassword: "initial-admin-password-1", newPassword: "rotated-admin-password-2", revokeOtherSessions: true },
      });
      expect(changePwd.statusCode).toBe(200);
      expect(changePwd.json().revoked).toBeGreaterThanOrEqual(1);
      expect((await app.inject({ url: "/api/library", headers: { cookie: adminCookie2 } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "initial-admin-password-1" } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "rotated-admin-password-2" } })).statusCode).toBe(200);

      // 3. Configure guest scoped to FolderA with allowOriginalDownload=false.
      const adminHeaders = { cookie: adminCookie1, "x-raven-admin": "1" };
      const guestCfg = await app.inject({
        method: "PUT",
        url: "/api/admin/access/guest",
        headers: adminHeaders,
        payload: {
          enabled: true,
          folderId: folderA,
          allowOriginalDownload: false,
          expiresAt: null,
          password: { mode: "replace", value: "guest-scoped-password-9" },
        },
      });
      expect(guestCfg.statusCode).toBe(200);

      const guestLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "guest-scoped-password-9" },
      });
      expect(guestLogin.statusCode).toBe(200);
      const guestCookie = (guestLogin.headers["set-cookie"] as string).split(";")[0]!;

      const guestItems = await app.inject({ url: "/api/items", headers: { cookie: guestCookie } });
      expect(guestItems.statusCode).toBe(200);
      expect((guestItems.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([assetA]);
      expect((await app.inject({ url: `/media/${assetA}/thumbnail.webp`, headers: { cookie: guestCookie } })).statusCode).toBe(200);
      expect((await app.inject({ url: `/media/${assetA}/original`, headers: { cookie: guestCookie } })).statusCode).toBe(403);
      expect((await app.inject({ url: `/media/${assetA}/download`, headers: { cookie: guestCookie } })).statusCode).toBe(403);
      expect((await app.inject({ url: `/media/${assetB}/thumbnail.webp`, headers: { cookie: guestCookie } })).statusCode).toBe(403);

      // 4. Guest preview accurately simulates scoped visibility.
      const preview = await app.inject({ url: "/api/admin/access/guest-preview", headers: { cookie: adminCookie1 } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({
        mode: "guest",
        authorized: true,
        rootFolderId: folderA,
        allowOriginalDownload: false,
        totalItems: 1,
      });

      // 5. Disabling guest revokes active guest sessions immediately.
      await app.inject({
        method: "PUT",
        url: "/api/admin/access/guest",
        headers: adminHeaders,
        payload: { enabled: false, folderId: folderA, allowOriginalDownload: false, expiresAt: null, password: { mode: "keep" } },
      });
      expect((await app.inject({ url: "/api/items", headers: { cookie: guestCookie } })).statusCode).toBe(401);

      const creator = await vault.changeCreator({ action: "create", name: "Artist A" });
      await vault.changeCreator({ action: "assign", id: creator, assetUids: [assetA] });
      for (const [targetKind, targetId] of [["file", assetA], ["creator", creator]] as const) {
        const result = await app.inject({
          method: "POST", url: "/api/admin/shares", headers: adminHeaders,
          payload: { targetKind, targetId, name: "Scoped" },
        });
        expect(result.statusCode, result.body).toBe(201);
        const { token, id } = result.json();
        expect(result.json().share).toMatchObject({ targetKind, allowOriginalDownload: false, status: "active" });
        const login = await app.inject({ method: "POST", url: `/api/share/${token}/session`, payload: {} });
        const headers = { cookie: (login.headers["set-cookie"] as string).split(";")[0]! };
        const boot = (await app.inject({ url: "/api/bootstrap", headers })).json();
        expect(boot.library).toMatchObject({ folders: [], itemCount: 1 });
        const preview = await app.inject({ url: "/api/admin/access/guest-preview?shareId=" + id, headers: adminHeaders });
        expect(preview.json()).toMatchObject({ authorized: true, totalItems: 1, folders: [], sampleItems: [{ id: assetA }] });
        const signed = encodeURIComponent(boot.page.mediaAccess.token);
        expect((await app.inject({ url: `/media/${assetA}/thumbnail.webp?access=${signed}` })).statusCode).toBe(200);
        expect((await app.inject({ url: `/media/${assetB}/thumbnail.webp?access=${signed}` })).statusCode).toBe(403);
        expect(boot.page.items.map((item: { id: string }) => item.id)).toEqual([assetA]);
        expect((await app.inject({ url: `/api/items?folder=${folderB}`, headers })).json().items).toHaveLength(1);
        expect((await app.inject({ url: `/api/items/${assetA}`, headers })).json()).toMatchObject({ folders: [], folderIds: [] });
        expect((await app.inject({ url: `/api/items/${assetB}`, headers })).statusCode).toBe(403);
        expect((await app.inject({ url: `/media/${assetA}/thumbnail.webp`, headers })).statusCode).toBe(200);
        expect((await app.inject({ url: `/media/${assetB}/thumbnail.webp`, headers })).statusCode).toBe(403);
        expect((await app.inject({ url: `/media/${assetA}/download`, headers })).statusCode).toBe(403);
        if (targetKind === "creator") {
          await vault.changeCreator({ action: "unassign", id: creator, assetUids: [assetA] });
          expect((await app.inject({ url: "/api/items", headers })).json().items).toEqual([]);
          expect((await app.inject({ url: `/media/${assetA}/thumbnail.webp?access=${signed}` })).statusCode).toBe(403);
          await vault.changeCreator({ action: "assign", id: creator, assetUids: [assetB] });
          expect((await app.inject({ url: "/api/items", headers })).json().items).toMatchObject([{ id: assetB }]);
        }
        expect((await app.inject({ method: "PATCH", url: `/api/admin/shares/${id}`, headers: adminHeaders,
          payload: { allowOriginalDownload: true } })).statusCode).toBe(200);
        expect((await app.inject({ url: "/api/items", headers })).statusCode).toBe(401);
        const reopened = await app.inject({ method: "POST", url: `/api/share/${token}/session`, payload: {} });
        const cookie = (reopened.headers["set-cookie"] as string).split(";")[0]!;
        const allowed = targetKind === "file" ? assetA : assetB;
        expect((await app.inject({ url: `/media/${allowed}/download`, headers: { cookie } })).statusCode).toBe(200);
        const orig = await app.inject({ url: `/media/${allowed}/original`, headers: { cookie } });
        expect(orig.statusCode).toBe(200);
        expect(orig.headers["content-disposition"]).toBe(
          `inline; filename*=UTF-8''${encodeURIComponent(targetKind === "file" ? "ItemA.png" : "ItemB.png")}`,
        );
      }

      const fileShare = (await app.inject({
        method: "POST", url: "/api/admin/shares", headers: adminHeaders,
        payload: { name: "Temporary", targetKind: "file", targetId: assetA },
      })).json();
      await vault.mutateAssets({ op: "softDelete", assetUids: [assetA] });
      expect((await app.inject({ url: "/api/share/" + fileShare.token })).statusCode).toBe(410);
      expect((await app.inject({ method: "POST", url: `/api/admin/shares/${fileShare.id}/revoke`, headers: adminHeaders })).statusCode).toBe(200);
      await vault.mutateAssets({ op: "restoreSoftDeleted", assetUids: [assetA] });
      expect((await app.inject({ url: "/api/share/" + fileShare.token })).statusCode).toBe(410);

      // 6. Password-protected Vault share CRUD: create, reject wrong pwd, unlock, edit bumps sessionVersion, rotate, revoke.
      const createdShare = await app.inject({
        method: "POST",
        url: "/api/admin/shares",
        headers: adminHeaders,
        payload: { name: "Friends", rootFolderId: folderA, allowOriginalDownload: false, password: "share-password-1" },
      });
      expect(createdShare.statusCode).toBe(201);
      const { id: shareId, token: shareToken } = createdShare.json() as { id: string; token: string };
      expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { shareToken } })).statusCode).toBe(401);
      expect((await app.inject({ url: `/api/share/${shareToken}` })).json()).toMatchObject({
        name: "Friends",
        requiresPassword: true,
      });
      expect((await app.inject({
        method: "POST",
        url: `/api/share/${shareToken}/session`,
        payload: { password: "wrong-password" },
      })).statusCode).toBe(401);

      const unlocked = await app.inject({
        method: "POST",
        url: `/api/share/${shareToken}/session`,
        payload: { password: "share-password-1" },
      });
      expect(unlocked.statusCode).toBe(200);
      const shareCookie = (unlocked.headers["set-cookie"] as string).split(";")[0]!;
      expect((await app.inject({ url: "/api/items", headers: { cookie: shareCookie } })).json().items.map((i: { id: string }) => i.id)).toEqual([assetA]);

      const shared = { cookie: shareCookie };
      expect((await app.inject({ url: "/api/tags", headers: shared })).json()).toEqual({
        tags: [], groups: [], totalTaggedItems: 0, totalUntaggedItems: 0,
      });
      const child = (await vault.mutateFolders({ op: "create", name: "Child", parentUid: folderA })).folderUid;
      const broken = join(vault.getCanonicalVaultRoot(), "tmp", "broken.png");
      await writeFile(broken, pngA.subarray(0, 32));
      const brokenId = (await vault.importFile({ sourcePath: broken, name: "Broken", ext: "png", folderUids: [child] })).assetUid;
      expect((await app.inject({ url: "/api/items?folder=" + child, headers: shared })).json().items).toMatchObject([{ id: brokenId }]);
      expect((await app.inject({ url: "/api/items?folder=" + folderB, headers: shared })).json().items).toEqual([]);
      expect((await app.inject({ url: "/api/items/shapes?folder=" + folderB, headers: shared })).json().counts.square).toBe(0);
      for (const variant of ["thumbnail", "preview"]) {
        const response = await app.inject({ url: `/media/${brokenId}/${variant}.webp`, headers: shared });
        expect(response.statusCode).toBe(422);
      }

      const visitor = authService.issue({ headers: {} }, { role: "guest" });
      const visitorHeaders = { cookie: visitor.cookieName + "=" + visitor.token };
      const enter = (password: string) => app.inject({
        method: "POST", url: `/api/share/${shareToken}/session`, headers: visitorHeaders, payload: { password },
      });
      expect((await enter("incorrect")).statusCode).toBe(401);
      expect(authService.resolve({ headers: {} }, { admin: visitor.token })?.session.role).toBe("guest");
      const switched = await enter("share-password-1");
      expect(switched.statusCode).toBe(200);
      expect(switched.cookies.find(c => c.name === visitor.cookieName)?.value).toBe("");
      const newCookie = switched.cookies.find(c => c.name === SHARE_SESSION_COOKIE);
      expect(authService.resolve({ headers: {} }, { admin: visitor.token, share: newCookie?.value })?.session.role).toBe("share");

      // Edit bumps sessionVersion -> old share cookie rejected.
      const patched = await app.inject({
        method: "PATCH",
        url: `/api/admin/shares/${shareId}`,
        headers: adminHeaders,
        payload: { allowOriginalDownload: true },
      });
      expect(patched.statusCode).toBe(200);
      expect((await app.inject({ url: "/api/items", headers: { cookie: shareCookie } })).statusCode).toBe(401);

      // Rotate invalidates old token.
      const rotated = await app.inject({
        method: "POST",
        url: `/api/admin/shares/${shareId}/rotate`,
        headers: adminHeaders,
      });
      expect(rotated.statusCode).toBe(200);
      const nextToken = rotated.json().token as string;
      expect((await app.inject({ url: `/api/share/${shareToken}` })).statusCode).toBe(410);
      expect((await app.inject({ url: `/api/share/${nextToken}` })).statusCode).toBe(200);

      // Revoke disables new token too.
      const revokedShare = await app.inject({
        method: "POST",
        url: `/api/admin/shares/${shareId}/revoke`,
        headers: adminHeaders,
      });
      expect(revokedShare.statusCode).toBe(200);
      expect((await app.inject({ url: `/api/share/${nextToken}` })).statusCode).toBe(410);
    } finally {
      await app.close();
      sessionStore.close();
      await manager.safeEjectIfVault();
    }
  }, 30_000);

  it("resets only the administrator password and ends desktop and guest sessions after consent", async () => {
    const dir = await makeTempDir("desktop-reset-");
    const store = new AccessSettingsStore(dir);
    const fallback = { adminPassword: "old-admin-password", guestPassword: "" };
    const sessions = new SessionStore(createSessionStorePath(dir), 3600);
    const authService = new AuthService(sessions, "test-session-secret-for-recovery-1234", false);
    const deps = { store, authService, getFallbackEnv: () => fallback };
    try {
      await store.updateGuestSettings("p1", {
        enabled: true, folderId: "F1", allowOriginalDownload: false, expiresAt: null,
        password: { mode: "replace", value: "guest-sample" },
      }, fallback);
      authService.issue({ headers: {} }, { role: "admin" });
      authService.issue({ headers: {} }, { role: "guest" });
      await expect(desktopMaintenance({ action: "reset", password: "guest-sample" }, deps)).rejects.toThrow("访客");
      expect(authService.listDevices()).toHaveLength(2);
      await desktopMaintenance({ action: "reset", password: "new-admin-password" }, deps);
      expect(authService.listDevices()).toHaveLength(0);
      const reopened = new AccessSettingsStore(dir);
      expect(reopened.verifyAdminPassword("old-admin-password", fallback)).toBe(false);
      expect(reopened.verifyAdminPassword("new-admin-password", fallback)).toBe(true);
      expect(reopened.getGuestPolicy("p1", fallback).configuredFolderId).toBe("F1");
      await expect(desktopMaintenance({ action: "choose", tool: "gallery", path: "wrong.exe" }, deps)).rejects.toThrow("程序文件");
    } finally {
      sessions.close();
    }
  });

  it("rejects matching admin and guest passwords", async () => {
    const dir = await makeTempDir("access-store-");
    const store = new AccessSettingsStore(dir);
    const fallback = { adminPassword: "admin-password-123", guestPassword: "" };
    await expect(store.updateGuestSettings("p1", {
      enabled: true,
      folderId: "f1",
      allowOriginalDownload: false,
      expiresAt: null,
      password: { mode: "replace", value: "admin-password-123" },
    }, fallback)).rejects.toThrow("不能与管理员口令相同");
  });
});
