import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AuthService } from "../../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import type { SimilarityProgress, SimilarityScanResult } from "../../src/server/similarity-cleanup.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";

it("matches Vault images in the selected artist subtree and only trashes unrated copies in automatic mode", async () => {
  const tempRoot = await realpath(tmpdir());
  const root = await mkdtemp(join(tempRoot, "vault-similarity-"));
  const dataDir = join(root, "appdata");
  const profiles = new LibraryProfileStore(dataDir, null);
  const profile = await profiles.createVault(join(root, "Test.vault"), "Similarity test");
  await profiles.activate(profile.id);
  const engines = new LibraryEngineManager(profiles, dataDir, { readPoolSize: 1, bypassFreeSpaceCheck: true });
  const app = Fastify();
  try {
    expect((await engines.tryMountActiveOnStartup()).ok).toBe(true);
    await app.register(cookie);
    const password = "vault-similarity-test-password";
    const sessionSecret = "test-session-secret-for-vault-similarity";
    const store = new SessionStore(":memory:", 3600);
    const authService = new AuthService(store, sessionSecret, false);
    const { getSession, setCookie } = registerAuthSessionRoutes(app, authService);
    app.addHook("onClose", () => store.close());
    registerVaultHttpServer(app, profiles, engines, {
      authService,
      getAuthSession: getSession,
      setAuthCookie: setCookie,
      adminPassword: password,
      guestPassword: "",
      sessionSecret,
      sessionTtlSeconds: 3600,
      secureCookies: false,
      eagleApiUrl: "http://127.0.0.1:41595",
    });
    const path = "/api/admin/similarity";
    expect((await app.inject(`${path}/status`)).statusCode).toBe(401);
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password } });
    expect(login.statusCode).toBe(200);
    const headers = { cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-raven-admin": "1" };

    const createFolder = async (name: string, parentId?: string): Promise<string> => {
      const response = await app.inject({ method: "POST", url: "/api/folders", headers, payload: { name, parentId } });
      expect(response.statusCode).toBe(201);
      return response.json<{ id: string }>().id;
    };
    const category = await createFolder("0X_画师分类");
    const artist = await createFolder("Artist", category);
    const child = await createFolder("Sketches", artist);
    const otherArtist = await createFolder("Other artist", category);
    const pixels = Buffer.from(Array.from({ length: 64 * 64 }, (_, i) => (i % 64 * 3 + (i >> 6)) % 256));
    const image = (compressionLevel: number, data = pixels) => sharp(data, { raw: { width: 64, height: 64, channels: 1 } }).png({ compressionLevel }).toBuffer();
    const original = await image(0);
    const recompressed = await image(9);
    expect(original.equals(recompressed)).toBe(false);

    const importImage = async (name: string, folder: string, bytes: Buffer, rating = 0): Promise<string> => {
      const response = await app.inject({
        method: "POST", url: "/api/vault/import", headers,
        payload: { dataBase64: bytes.toString("base64"), ext: "png", name, folderUids: [folder], width: 64, height: 64 },
      });
      expect(response.statusCode, response.body).toBe(201);
      const { item: { assetUid } } = response.json<{ item: { assetUid: string } }>();
      if (rating) {
        expect((await app.inject({ method: "PATCH", url: `/api/admin/items/${assetUid}`, headers, payload: { rating } })).statusCode).toBe(200);
      }
      return assetUid;
    };
    const keeper = await importImage("Original", artist, original, 5);
    const ratedCopy = await importImage("Rated copy", child, recompressed, 3);
    const copy = await importImage("Copy", child, await image(3));
    const outside = await importImage("Other artist's copy", otherArtist, await image(5));
    const different = await importImage("Different picture", artist, await image(9, Buffer.from(pixels).reverse()));
    const settings = await app.inject({ method: "PUT", url: `${path}/settings`, headers, payload: { manualThreshold: 100 } });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({ manualThreshold: 100 });

    const scan = async (mode: "manual" | "automatic", folderId = artist): Promise<SimilarityScanResult> => {
      const started = await app.inject({ method: "POST", url: `${path}/scan`, headers, payload: { folderId, mode, threshold: 100 } });
      expect(started.statusCode, started.body).toBe(202);
      return vi.waitFor(async () => {
        const status = await app.inject({ url: `${path}/status`, headers });
        expect(status.statusCode).toBe(200);
        const { progress, result } = status.json<{ progress: SimilarityProgress; result: SimilarityScanResult | null }>();
        expect(progress.status, progress.error ?? undefined).toBe("completed");
        if (!result) throw new Error("Completed scan has no result");
        expect(result.mode).toBe(mode);
        expect(result.folderId).toBe(folderId);
        return result;
      }, { timeout: 5000 });
    };
    const activeIds = async () => {
      const response = await app.inject({ url: "/api/items", headers });
      expect(response.statusCode).toBe(200);
      return response.json<{ items: { id: string }[] }>().items.map((item) => item.id);
    };

    const extra = await importImage("Extra", child, await image(4));
    expect((await app.inject({ method: "PATCH", url: `/api/admin/items/${extra}`, headers,
      payload: { tags: ["selected", "excluded"], annotation: "sample" } })).statusCode).toBe(200);
    const before = await scan("manual");
    const merge = (id: string) => app.inject({ method: "POST", url: `${path}/merge`, headers,
      payload: { runId: before.runId, groups: [{ id: before.groups[0].id, keep: keeper, copies: [id], excludedTags: ["excluded"] }] } });
    expect((await merge(outside)).statusCode).toBe(400);
    expect((await merge(ratedCopy)).statusCode).toBe(400);
    const merged = await merge(extra);
    expect(merged.statusCode, merged.body).toBe(200);
    expect((await merge(extra)).statusCode).toBe(409);
    expect((await app.inject({ url: `/api/items/${keeper}`, headers })).json()).toMatchObject({
      tags: ["selected"], annotation: "sample", rating: 5, folderIds: expect.arrayContaining([artist, child]),
    });
    const manual = await scan("manual");
    expect(manual.groups).toHaveLength(1);
    expect(manual.groups[0]).toMatchObject({ folderId: artist, representativeId: keeper });
    expect(manual.groups[0].items.map((item) => item.id).sort()).toEqual([keeper, ratedCopy, copy].sort());
    const selected = await scan("manual", "item:" + keeper);
    expect(selected.scannedItems).toBe(5);
    expect(selected.groups).toHaveLength(1);
    expect(selected.groups[0].items.map(item => item.id).sort()).toEqual([keeper, ratedCopy, copy, outside].sort());
    const scoped = await scan("manual", child);
    expect(scoped.groups).toHaveLength(1);
    expect(scoped.groups[0].items.map((item) => item.id).sort()).toEqual([keeper, ratedCopy, copy].sort());
    expect(await activeIds()).toContain(copy);
    await scan("automatic");
    expect((await activeIds()).sort()).toEqual([keeper, ratedCopy, outside, different].sort());
    const trash = await app.inject({ url: "/api/items?trash=1", headers });
    expect(trash.statusCode).toBe(200);
    expect(trash.json<{ items: { id: string }[] }>().items.map((item) => item.id).sort()).toEqual([copy, extra].sort());
  } finally {
    await app.close();
    await engines.safeEjectIfVault();
    const cleanupRoot = await realpath(root);
    expect(dirname(cleanupRoot)).toBe(tempRoot);
    await rm(cleanupRoot, { recursive: true, force: true });
  }
}, 20_000);
