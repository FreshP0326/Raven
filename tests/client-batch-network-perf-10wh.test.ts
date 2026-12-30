import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBootstrapSearchParams,
  LAST_SEARCH_KEY_STORAGE,
  persistLastSearchKey,
  readSavedSearchForBootstrap,
  searchStorageKeyFor,
} from "../src/client/bootstrap-state";
import { ItemInspectorPanel } from "../src/client/components/ItemInspectorPanel";
import { Lightbox } from "../src/client/components/Lightbox";
import { LinkProgress } from "../src/client/components/LinkProgress";
import { itemDetailsCache } from "../src/client/item-details-cache";
import {
  editBatch,
  editSingle,
  resetOrganizeCapabilityCache,
  restoreChanges,
  setBatchPreviousSupport,
  type UndoEntry,
} from "../src/client/organize";
import { createResilientPoller } from "../src/client/resilient-poll";
import {
  collectSelectAllItems,
  SELECT_ALL_MAX_ITEMS,
  SELECT_ALL_MAX_PAGES,
} from "../src/client/select-all";
import type { BatchMetadataUpdateItem, GalleryItem, ItemDetails } from "../src/client/types";
import { ViewerDatabase } from "../src/server/db.js";
import { registerImportRoutes } from "../src/server/import-routes.js";
import { ImportService } from "../src/server/import-service.js";
import { AuthService, createSessionStorePath } from "../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../src/server/lib/auth-routes.js";
import { SessionStore } from "../src/server/lib/session-store.js";
import { LibraryEngineManager } from "../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../src/server/library-profiles.js";
import type { EagleItem } from "../src/server/types.js";
import { registerVaultHttpServer } from "../src/server/vault-http-adapter.js";
import { offlineEagle } from "./offline-eagle";

const realFetch = globalThis.fetch.bind(globalThis);
const openCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  globalThis.fetch = realFetch;
  resetOrganizeCapabilityCache();
  itemDetailsCache.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (openCleanups.length > 0) {
    const fn = openCleanups.pop()!;
    await fn();
  }
});

function withDomEnv<T>(run: (dom: JSDOM) => Promise<T> | T): Promise<T> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1/",
  });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const keys = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLImageElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "HTMLCanvasElement",
    "Element",
    "Node",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "PointerEvent",
    "DOMException",
    "AbortController",
    "AbortSignal",
    "localStorage",
    "sessionStorage",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
    "ResizeObserver",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;

  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const define = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  if (!dom.window.requestAnimationFrame) {
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number;
    dom.window.cancelAnimationFrame = (id: number) => clearTimeout(id);
  }
  if (!("ResizeObserver" in dom.window)) {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(dom.window, "ResizeObserver", { configurable: true, value: MockResizeObserver });
  }
  if (!dom.window.HTMLElement.prototype.animate) {
    dom.window.HTMLElement.prototype.animate = (() => ({
      onfinish: null,
      cancel() {},
      finish() {},
    })) as unknown as typeof dom.window.HTMLElement.prototype.animate;
  }

  define("window", dom.window);
  define("document", dom.window.document);
  define("navigator", dom.window.navigator);
  define("HTMLElement", dom.window.HTMLElement);
  define("HTMLImageElement", dom.window.HTMLImageElement);
  define("HTMLInputElement", dom.window.HTMLInputElement);
  define("HTMLTextAreaElement", dom.window.HTMLTextAreaElement);
  define("HTMLButtonElement", dom.window.HTMLButtonElement);
  define("HTMLCanvasElement", dom.window.HTMLCanvasElement);
  define("Element", dom.window.Element);
  define("Node", dom.window.Node);
  define("Event", dom.window.Event);
  define("MouseEvent", dom.window.MouseEvent);
  define("KeyboardEvent", dom.window.KeyboardEvent);
  define("PointerEvent", dom.window.MouseEvent);
  define("DOMException", dom.window.DOMException);
  define("localStorage", dom.window.localStorage);
  define("sessionStorage", dom.window.sessionStorage);
  define("requestAnimationFrame", dom.window.requestAnimationFrame.bind(dom.window));
  define("cancelAnimationFrame", dom.window.cancelAnimationFrame.bind(dom.window));
  define("getComputedStyle", dom.window.getComputedStyle.bind(dom.window));
  define("ResizeObserver", (dom.window as unknown as { ResizeObserver: unknown }).ResizeObserver);
  define("IS_REACT_ACT_ENVIRONMENT", true);

  const restore = () => {
    for (const key of keys) {
      const desc = saved.get(key);
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  };

  return Promise.resolve()
    .then(() => run(dom))
    .finally(restore);
}

async function setupVaultServer(itemCount: number) {
  const root = mkdtempSync(join(tmpdir(), "raven-10wh-test-"));
  const dataDir = join(root, "data");
  const eagleDir = join(root, "Unused.library");
  const vaultDir = join(root, "Test.vault");
  mkdirSync(join(eagleDir, "images"), { recursive: true });
  writeFileSync(join(eagleDir, "metadata.json"), JSON.stringify({ folders: [] }));
  writeFileSync(join(eagleDir, "mtime.json"), JSON.stringify({ all: 0 }));

  const pngPath = join(root, "pixel.png");
  const pngBytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 80, g: 120, b: 190 } },
  }).png().toBuffer();
  writeFileSync(pngPath, pngBytes);

  const profiles = new LibraryProfileStore(dataDir, eagleDir);
  const vaultProfile = await profiles.createVault(vaultDir, "Test Vault");
  await profiles.activate(vaultProfile.id);

  const engineManager = new LibraryEngineManager(profiles, dataDir, {
    readPoolSize: 1,
    bypassFreeSpaceCheck: true,
  });
  const mount = await engineManager.tryMountActiveOnStartup();
  if (!mount.ok) throw new Error(`Failed to mount vault: ${JSON.stringify(mount)}`);

  const vault = engineManager.getVaultService()!;
  const folder = await vault.mutateFolders({ op: "create", name: "SavedFolder", parentUid: null });
  const prepared = await vault.prepareObjectForBatch(pngPath);

  const batchItems = Array.from({ length: itemCount }, (_, i) => ({
    input: {
      uid: `T10WH_${String(i).padStart(6, "0")}`,
      sourcePath: pngPath,
      name: `Asset ${i}`,
      ext: "png",
      width: 8,
      height: 8,
      star: i % 5,
      tags: [`group-${i}`],
      folderUids: i < Math.min(40, itemCount) ? [folder.folderUid] : [],
      annotation: i < 10 ? `note-${i}` : "",
    },
    prepared,
  }));
  await vault.commitAssetsBatch(batchItems);

  const app = Fastify({ bodyLimit: 64 * 1024 * 1024 });
  await app.register(cookie);
  const store = new SessionStore(createSessionStorePath(dataDir), 3600);
  const authService = new AuthService(store, "unit-test-secret-key-32-chars-minimum!", false);
  const routes = registerAuthSessionRoutes(app, authService);
  app.addHook("onClose", () => store.close());

  registerVaultHttpServer(app, profiles, engineManager, {
    adminPassword: "test-password-123",
    guestPassword: "",
    sessionSecret: "unit-test-secret-key-32-chars-minimum!",
    sessionTtlSeconds: 3600,
    secureCookies: false,
    eagleApiUrl: "http://127.0.0.1:41595",
    mediaCdnCache: true,
    mediaTokenWindowSeconds: 3600,
    authService,
    getAuthSession: routes.getSession,
    setAuthCookie: routes.setCookie,
    onScheduleRestart: () => {},
  });

  let address = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    address = await app.listen({ port: 0, host: "127.0.0.1" });
    const port = Number(new URL(address).port);
    if (port !== 4177 && port >= 1024) {
      try {
        await realFetch(`${address}/api/health`);
        break;
      } catch {
        await app.close();
      }
    }
  }

  const loginRes = await realFetch(`${address}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password-123" }),
  });
  const activeCookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  openCleanups.push(async () => {
    await app.close();
    await engineManager.safeEjectIfVault();
    rmSync(root, { recursive: true, force: true });
  });

  return {
    origin: address,
    cookie: activeCookie,
    profileId: vaultProfile.id,
    folderUid: folder.folderUid,
    vault,
    ids: batchItems.map((b) => b.input.uid),
  };
}

function installFetchCounter(origin: string, cookieHeader: string, rttMs = 0) {
  const calls: Array<{ method: string; path: string }> = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const fullUrl = rawUrl.startsWith("http") ? rawUrl : `${origin}${rawUrl}`;
    const parsed = new URL(fullUrl);
    calls.push({ method: init?.method ?? "GET", path: parsed.pathname });
    if (rttMs > 0) await sleep(rttMs);
    const headers = new Headers(init?.headers);
    if (cookieHeader && !headers.has("cookie")) headers.set("cookie", cookieHeader);
    return realFetch(fullUrl, { ...init, headers });
  }) as typeof fetch;
  return calls;
}

describe("10WH PR6: batch previous snapshots, undo grouping, bootstrap, and network resilience", () => {
  it("Vault batch edit + undo uses 2 HTTP requests for 48 and 1000 items (homo, hetero ratings, hetero tags, stale skip, 200ms RTT)", async () => {
    const ctx = await setupVaultServer(1000);
    const ids48 = ctx.ids.slice(0, 48);

    // Bootstrap advertises batchUpdatePrevious capability and honors saved folder filters in 1 request.
    const bootRes = await realFetch(
      `${ctx.origin}/api/bootstrap?limit=60&folder=${encodeURIComponent(ctx.folderUid)}&type=all`,
      { headers: { cookie: ctx.cookie } },
    );
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as {
      library: { capabilities?: { batchUpdatePrevious?: boolean } };
      page: { items: GalleryItem[] };
    };
    expect(bootBody.library.capabilities?.batchUpdatePrevious).toBe(true);
    expect(bootBody.page.items).toHaveLength(40);

    // Stale/invalid saved filters fall back gracefully without 400/404.
    const fallbackBoot = await realFetch(
      `${ctx.origin}/api/bootstrap?limit=60&creatorScope=invalid&folder=missing-folder&type=all`,
      { headers: { cookie: ctx.cookie } },
    );
    expect(fallbackBoot.status).toBe(200);
    const fallbackBody = (await fallbackBoot.json()) as { page: { items: GalleryItem[] } };
    expect(fallbackBody.page.items).toHaveLength(60);

    // 48-item heterogeneous rating edit + undo (localhost)
    const calls48 = installFetchCounter(ctx.origin, ctx.cookie, 0);
    const recorded48: UndoEntry["changes"] = [];
    await editBatch({ itemIds: ids48, profileId: ctx.profileId, rating: 5 }, (c) => recorded48.push(...c));
    expect(calls48).toHaveLength(1);
    expect(recorded48).toHaveLength(48);

    // Externally mutate item 0 before undo to verify stale-overwrite skip.
    await ctx.vault.batchUpdateAssets({ itemIds: [ids48[0]!], rating: 2 });
    const restored48: BatchMetadataUpdateItem[] = [];
    const skipped48 = await restoreChanges(
      { changes: [...recorded48] },
      ctx.profileId,
      () => true,
      () => {},
      (item) => restored48.push(item),
    );
    expect(calls48).toHaveLength(2);
    expect(skipped48).toBe(1);
    expect(restored48).toHaveLength(47);
    expect(await ctx.vault.getAssetDetail(ids48[0]!)).toMatchObject({ star: 2 });
    for (let i = 1; i < 48; i++) {
      expect(await ctx.vault.getAssetDetail(ids48[i]!)).toMatchObject({ star: i % 5 });
    }

    // 48-item heterogeneous tags edit + undo under simulated 200ms RTT
    const calls200 = installFetchCounter(ctx.origin, ctx.cookie, 200);
    const tagRecorded: UndoEntry["changes"] = [];
    const t0 = performance.now();
    await editBatch({ itemIds: ids48, profileId: ctx.profileId, addTags: ["batch-200ms"] }, (c) => tagRecorded.push(...c));
    const tagRestored: BatchMetadataUpdateItem[] = [];
    const tagSkipped = await restoreChanges(
      { changes: [...tagRecorded] },
      ctx.profileId,
      () => true,
      () => {},
      (item) => tagRestored.push(item),
    );
    const elapsed200 = performance.now() - t0;
    expect(calls200).toHaveLength(2);
    expect(tagSkipped).toBe(0);
    expect(tagRestored).toHaveLength(48);
    expect(elapsed200).toBeLessThan(2_500);
    expect((await ctx.vault.getAssetDetail(ids48[0]!))?.tags).toEqual(["group-0"]);
    expect((await ctx.vault.getAssetDetail(ids48[47]!))?.tags).toEqual(["group-47"]);

    // 1,000-item homogeneous rating + heterogeneous tags edit & undo (2 HTTP requests each)
    await ctx.vault.batchUpdateAssets({ itemIds: ctx.ids, rating: 0 });
    const calls1kHomo = installFetchCounter(ctx.origin, ctx.cookie, 0);
    const rec1kHomo: UndoEntry["changes"] = [];
    await editBatch({ itemIds: ctx.ids, profileId: ctx.profileId, rating: 4 }, (c) => rec1kHomo.push(...c));
    const rest1kHomo: BatchMetadataUpdateItem[] = [];
    await restoreChanges({ changes: [...rec1kHomo] }, ctx.profileId, () => true, () => {}, (i) => rest1kHomo.push(i));
    expect(calls1kHomo).toHaveLength(2);
    expect(rest1kHomo).toHaveLength(1000);

    const calls1kTags = installFetchCounter(ctx.origin, ctx.cookie, 0);
    const rec1kTags: UndoEntry["changes"] = [];
    await editBatch({ itemIds: ctx.ids, profileId: ctx.profileId, addTags: ["tag-1k"] }, (c) => rec1kTags.push(...c));
    const rest1kTags: BatchMetadataUpdateItem[] = [];
    const skip1kTags = await restoreChanges({ changes: [...rec1kTags] }, ctx.profileId, () => true, () => {}, (i) => rest1kTags.push(i));
    expect(calls1kTags).toHaveLength(2);
    expect(skip1kTags).toBe(0);
    expect(rest1kTags).toHaveLength(1000);
    expect((await ctx.vault.getAssetDetail(ctx.ids[999]!))?.tags).toEqual(["group-999"]);

    // editSingle reuses warm itemDetailsCache (1 PATCH, 0 GETs) and cold cache falls back cleanly.
    const detail = (await (await realFetch(`${ctx.origin}/api/items/${ctx.ids[10]}`, {
      headers: { cookie: ctx.cookie },
    })).json()) as ItemDetails;
    itemDetailsCache.set(detail.id, detail);
    const warmCalls = installFetchCounter(ctx.origin, ctx.cookie, 0);
    await editSingle(detail.id, { rating: 3 }, ctx.profileId, () => {}, detail);
    expect(warmCalls).toHaveLength(1);
    expect(warmCalls[0]?.method).toBe("PATCH");

    itemDetailsCache.clear();
    const coldCalls = installFetchCounter(ctx.origin, ctx.cookie, 0);
    await editSingle(detail.id, { rating: 1 }, ctx.profileId, () => {}, detail);
    expect(coldCalls).toHaveLength(2);
    expect(coldCalls[0]?.method).toBe("GET");
    expect(coldCalls[1]?.method).toBe("PATCH");
  }, 60_000);

  it("Eagle adapter returns previous snapshots, supports per-item stale-checked updates, and db.countTags matches", async () => {
    const root = mkdtempSync(join(tmpdir(), "raven-10wh-eagle-"));
    const libraryDir = join(root, "test.library");
    const dataDir = join(root, "data");
    mkdirSync(join(libraryDir, "images"), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const items: EagleItem[] = [
      { id: "EAG001", name: "One", ext: "png", tags: ["alpha", "shared"], folders: ["F1"], annotation: "old", url: "", star: 1, modificationTime: 1000 },
      { id: "EAG002", name: "Two", ext: "png", tags: ["beta", "shared"], folders: ["F1"], annotation: "", url: "", star: 4, modificationTime: 1000 },
      { id: "EAG003", name: "Del", ext: "png", tags: ["deleted-only"], folders: [], annotation: "", url: "", star: 0, modificationTime: 1000 },
    ];
    for (const item of items) {
      const infoDir = join(libraryDir, "images", `${item.id}.info`);
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(join(infoDir, "metadata.json"), JSON.stringify(item));
    }
    writeFileSync(join(libraryDir, "metadata.json"), JSON.stringify({ folders: [{ id: "F1", name: "F1", children: [] }], tagsGroups: [] }));
    writeFileSync(join(libraryDir, "mtime.json"), JSON.stringify({ all: items.length }));

    const db = new ViewerDatabase(join(dataDir, "viewer.db"));
    db.replaceFolders([{ id: "F1", name: "F1", children: [] }]);
    db.upsertItems(items);
    db.markDeletedMany(["EAG003"]);
    const service = new ImportService(offlineEagle(), () => libraryDir, dataDir, () => "eagle-1");
    const app = Fastify();
    registerImportRoutes(app, async () => true, service, () => "eagle-1", db);
    await app.ready();

    openCleanups.push(async () => {
      await app.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    expect(db.countTags()).toBe(3);

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/items/batch-update",
      payload: { profileId: "eagle-1", itemIds: ["EAG001", "EAG002"], rating: 5, addTags: ["fresh"] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { updated: number; items: BatchMetadataUpdateItem[] };
    expect(body.updated).toBe(2);
    expect(body.items.find((i) => i.id === "EAG001")?.previous).toEqual({ rating: 1, star: true, tags: ["alpha", "shared"] });
    expect(body.items.find((i) => i.id === "EAG002")?.previous).toEqual({ rating: 4, star: true, tags: ["beta", "shared"] });
    expect(db.countTags()).toBe(4);

    // Undo via heterogeneous per-item updates with stale check (EAG002 externally changed -> skipped).
    const undoRes = await app.inject({
      method: "POST",
      url: "/api/admin/items/batch-update",
      payload: {
        profileId: "eagle-1",
        includePrevious: false,
        updates: [
          { id: "EAG001", rating: 1, setTags: ["alpha", "shared"], expectedRating: 5, expectedTags: ["alpha", "shared", "fresh"] },
          { id: "EAG002", rating: 4, setTags: ["beta", "shared"], expectedRating: 2 },
        ],
      },
    });
    expect(undoRes.statusCode).toBe(200);
    expect(undoRes.json()).toMatchObject({ updated: 1, skipped: 1 });
    expect(undoRes.json().items[0].previous).toBeUndefined();
    expect(db.getItem("EAG001")).toMatchObject({ rating: 1, tags: ["alpha", "shared"] });
    expect(db.getItem("EAG002")).toMatchObject({ rating: 5, tags: ["beta", "shared", "fresh"] });
  });

  it("legacy backend fallback without previous/updates restores heterogeneous rating and tag edits cleanly", async () => {
    const db = new Map<string, { id: string; rating: number; tags: string[] }>([
      ["A", { id: "A", rating: 1, tags: ["x", "y"] }],
      ["B", { id: "B", rating: 1, tags: ["z"] }],
      ["C", { id: "C", rating: 3, tags: ["x", "y"] }],
    ]);

    const makeItem = (row: { id: string; rating: number; tags: string[] }): ItemDetails => ({
      id: row.id,
      name: row.id,
      ext: "png",
      size: 10,
      width: 10,
      height: 10,
      aspectRatio: 1,
      btime: 1,
      mtime: 1,
      modificationTime: 1,
      palette: null,
      star: row.rating > 0,
      rating: row.rating,
      mediaType: "image",
      previewCapability: "native-image",
      tags: [...row.tags],
      folders: [],
      folderIds: [],
      annotation: "",
      sourceUrl: "",
    });

    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url}`);
      if (method === "GET" && url.startsWith("/api/items/")) {
        const id = decodeURIComponent(url.slice("/api/items/".length));
        return new Response(JSON.stringify(makeItem(db.get(id)!)), { status: 200 });
      }
      if (method === "POST" && url === "/api/admin/items/batch-update") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          itemIds?: string[];
          rating?: number;
          addTags?: string[];
          removeTags?: string[];
          setTags?: string[];
          updates?: unknown;
        };
        if (body.updates !== undefined) {
          return new Response(JSON.stringify({ error: "unsupported" }), { status: 400 });
        }
        const updated: BatchMetadataUpdateItem[] = [];
        for (const id of body.itemIds ?? []) {
          const row = db.get(id)!;
          if (body.rating !== undefined) row.rating = body.rating;
          if (body.setTags !== undefined) row.tags = [...body.setTags];
          else {
            if (body.removeTags) row.tags = row.tags.filter((t) => !body.removeTags!.includes(t));
            if (body.addTags) for (const t of body.addTags) if (!row.tags.includes(t)) row.tags.push(t);
          }
          updated.push(makeItem(row));
        }
        // Intentionally omit `previous` like a legacy backend.
        return new Response(JSON.stringify({ ok: true, updated: updated.length, items: updated }), { status: 200 });
      }
      if (method === "PATCH" && url.startsWith("/api/admin/items/")) {
        const id = decodeURIComponent(url.slice("/api/admin/items/".length));
        const body = JSON.parse(String(init?.body ?? "{}")) as { rating?: number; tags?: string[] };
        const row = db.get(id)!;
        if (body.rating !== undefined) row.rating = body.rating;
        if (body.tags !== undefined) row.tags = [...body.tags];
        return new Response(JSON.stringify(makeItem(row)), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    setBatchPreviousSupport("legacy-1", false);
    const recRating: UndoEntry["changes"] = [];
    await editBatch({ itemIds: ["A", "B", "C"], profileId: "legacy-1", rating: 5 }, (c) => recRating.push(...c));
    expect(db.get("A")?.rating).toBe(5);
    await restoreChanges({ changes: [...recRating] }, "legacy-1", () => true, () => {}, () => {});
    expect(db.get("A")?.rating).toBe(1);
    expect(db.get("B")?.rating).toBe(1);
    expect(db.get("C")?.rating).toBe(3);

    // Auto-detect legacy backend on unprobed profile when updates returns 400.
    resetOrganizeCapabilityCache();
    db.get("A")!.tags.push("new");
    db.get("B")!.tags.push("new");
    db.get("C")!.tags.push("new");
    const restoredTagIds: string[] = [];
    const skippedTags = await restoreChanges(
      {
        changes: [
          { kind: "tags", id: "A", before: ["x", "y"], after: ["x", "y", "new"] },
          { kind: "tags", id: "B", before: ["z"], after: ["z", "new"] },
          { kind: "tags", id: "C", before: ["x", "y"], after: ["x", "y", "new"] },
        ],
      },
      "legacy-auto",
      () => true,
      () => {},
      (item) => restoredTagIds.push(item.id),
    );
    expect(skippedTags).toBe(0);
    expect(restoredTagIds).toHaveLength(3);
    expect(db.get("A")?.tags).toEqual(["x", "y"]);
    expect(db.get("B")?.tags).toEqual(["z"]);
    expect(db.get("C")?.tags).toEqual(["x", "y"]);
    expect(requests.some((r) => r.startsWith("POST /api/admin/items/batch-update"))).toBe(true);
  });

  it("collectSelectAllItems caps 100K+ library requests and supports AbortController", async () => {
    let pageCalls = 0;
    const out = await collectSelectAllItems({
      initialItems: Array.from({ length: 60 }, (_, i) => ({ id: `I${i}` })),
      initialCursor: "c60",
      fetchPage: async (cursor, limit) => {
        pageCalls += 1;
        const start = Number(cursor.slice(1));
        const items = Array.from({ length: Math.min(limit, 100_000 - start) }, (_, i) => ({ id: `I${start + i}` }));
        const nextCursor = start + items.length >= 100_000 ? null : `c${start + items.length}`;
        return { items, nextCursor };
      },
    });
    expect(pageCalls).toBeLessThanOrEqual(SELECT_ALL_MAX_PAGES);
    expect(out.items).toHaveLength(SELECT_ALL_MAX_ITEMS);
    expect(out.selectedIds).toHaveLength(SELECT_ALL_MAX_ITEMS);
    expect(out.truncated).toBe(true);
    expect(out.nextCursor).toBe("c2000");

    const controller = new AbortController();
    const aborted = await collectSelectAllItems({
      initialItems: [{ id: "I0" }],
      initialCursor: "c1",
      signal: controller.signal,
      fetchPage: async () => {
        controller.abort();
        return { items: [{ id: "I1" }], nextCursor: "c2" };
      },
    });
    expect(aborted.aborted).toBe(true);
    expect(aborted.items).toHaveLength(1);
  });

  it("bootstrap-state persists last search key, builds filter params, and ignores invalid JSON", () => {
    const store = new Map<string, string>();
    const mockStorage = {
      get length() { return store.size; },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };

    const key = searchStorageKeyFor({ profileId: "p1", role: "admin" });
    mockStorage.setItem(key, JSON.stringify({
      query: "cat",
      folder: "F42",
      includeSubfolders: true,
      sort: "rating",
      sortOrder: "asc",
      shapes: ["custom"],
      customShapeWidth: "16",
      customShapeHeight: "9",
      color: "#112233",
      colorAccuracy: 15,
    }));
    persistLastSearchKey(key, mockStorage);
    expect(mockStorage.getItem(LAST_SEARCH_KEY_STORAGE)).toBe(key);

    const read = readSavedSearchForBootstrap(mockStorage);
    expect(read?.key).toBe(key);
    const params = buildBootstrapSearchParams(read?.state ?? null, {
      pageLimit: 60,
      tier: "standard",
      skipFolders: true,
      shuffleSeed: 7,
    });
    expect(params.get("folder")).toBe("F42");
    expect(params.get("type")).toBe("all");
    expect(params.get("includeSubfolders")).toBe("true");
    expect(params.get("q")).toBe("cat");
    expect(params.get("sort")).toBe("rating");
    expect(params.get("order")).toBe("asc");
    expect(params.get("shape")).toBe("custom");
    expect(params.get("shapeWidth")).toBe("16");
    expect(params.get("shapeHeight")).toBe("9");
    expect(params.get("color")).toBe("#112233");
    expect(params.get("colorAccuracy")).toBe("15");
    expect(params.get("skipFolders")).toBe("1");

    mockStorage.setItem(key, "{bad-json");
    expect(readSavedSearchForBootstrap(mockStorage)).toBeNull();
  });

  it("resilient-poll pauses on hidden/offline, applies exponential backoff on 503s, and aborts cleanly with 0 unhandled rejections", async () => {
    await withDomEnv(async (dom) => {
      vi.useFakeTimers();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      openCleanups.push(() => { process.off("unhandledRejection", onUnhandled); });

      let hidden = true;
      let online = true;
      Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
      Object.defineProperty(dom.window.document, "hidden", { configurable: true, get: () => hidden });
      Object.defineProperty(dom.window.navigator, "onLine", { configurable: true, get: () => online });

      const backoffDelays: number[] = [];
      let calls = 0;
      let failMode = true;
      let activeSignal: AbortSignal | null = null;
      let resolveInFlight: (() => void) | null = null;

      const poller = createResilientPoller({
        baseBackoffMs: 1000,
        maxBackoffMs: 4000,
        onError: (_err, _count, nextDelayMs) => backoffDelays.push(nextDelayMs),
        async poll(signal) {
          calls += 1;
          activeSignal = signal;
          if (failMode) throw new Error("503 Service Unavailable");
          await new Promise<void>((resolve, reject) => {
            resolveInFlight = resolve;
            signal.addEventListener("abort", () => reject(new dom.window.DOMException("Aborted", "AbortError")), { once: true });
          });
          return 500;
        },
      });

      // Hidden tab issues 0 polls.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(0);

      // Visible triggers immediate poll -> exponential backoff 1000 -> 2000 -> 4000 -> 4000.
      hidden = false;
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(4000);
      expect(calls).toBe(4);
      expect(backoffDelays).toEqual([1000, 2000, 4000, 4000]);

      // Offline transition pauses polling and resets backoff on online.
      failMode = false;
      online = false;
      dom.window.dispatchEvent(new dom.window.Event("offline"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(4);

      online = true;
      dom.window.dispatchEvent(new dom.window.Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(5);
      const firstInFlight = activeSignal!;
      expect(firstInFlight.aborted).toBe(false);

      // Superseded triggerNow aborts previous in-flight request cleanly.
      poller.triggerNow();
      expect(firstInFlight.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(6);

      // Stop aborts current in-flight request cleanly.
      const secondInFlight = activeSignal!;
      poller.stop();
      expect(secondInFlight.aborted).toBe(true);
      resolveInFlight?.();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(6);
      expect(unhandled).toHaveLength(0);
    });
  });

  it("Lightbox skips /annotations when annotationCount === 0 (50 steps -> 0 fetches) and fetches for >0 or undefined", async () => {
    await withDomEnv(async (dom) => {
      const annotationFetches: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/annotations")) {
          annotationFetches.push(url);
          return new Response(JSON.stringify({ annotations: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const makeGalleryItem = (id: string, annotationCount?: number): GalleryItem => ({
        id,
        name: id,
        ext: "png",
        size: 100,
        width: 100,
        height: 100,
        aspectRatio: 1,
        modificationTime: 1,
        palette: null,
        star: false,
        rating: 0,
        mediaType: "image",
        previewCapability: "native-image",
        annotationCount,
      });

      const container = dom.window.document.getElementById("root")!;
      const root = createRoot(container);
      const noop = () => {};
      const renderItem = (item: GalleryItem) => act(() => {
        root.render(createElement(Lightbox, {
          item,
          currentIndex: 0,
          itemCount: 52,
          hasMoreItems: false,
          hasPrevious: false,
          hasNext: true,
          onPrevious: noop,
          onNext: noop,
          onClose: noop,
          onSelectFolder: noop,
          onSelectTag: noop,
          onSelectColor: noop,
          mediaAccess: null,
          onRefreshMediaAccess: async () => null,
          isAdmin: false,
          record: noop,
          onEditing: noop,
          review: {
            active: false,
            rejected: 0,
            start: noop,
            finish: noop,
            decide: noop,
            busy: false,
            canUndo: false,
            undo: noop,
            repeat: noop,
            names: [],
          },
        }));
      });

      try {
        for (let i = 0; i < 50; i++) {
          renderItem(makeGalleryItem(`ZERO_${i}`, 0));
        }
        expect(annotationFetches).toHaveLength(0);

        renderItem(makeGalleryItem("WITH_ANN", 2));
        renderItem(makeGalleryItem("UNKNOWN_ANN", undefined));
        expect(annotationFetches).toHaveLength(2);
        expect(annotationFetches[0]).toContain("/WITH_ANN/annotations");
        expect(annotationFetches[1]).toContain("/UNKNOWN_ANN/annotations");
      } finally {
        act(() => root.unmount());
      }
    });
  });

  it("ItemInspectorPanel passes tagsChanged=false for non-tag edits and tagsChanged=true for tag edits", async () => {
    await withDomEnv(async (dom) => {
      const baseDetails: ItemDetails = {
        id: "INS_1",
        name: "Inspector Item",
        ext: "png",
        size: 100,
        width: 100,
        height: 100,
        aspectRatio: 1,
        btime: 1,
        mtime: 1,
        modificationTime: 1,
        palette: null,
        star: false,
        rating: 0,
        mediaType: "image",
        previewCapability: "native-image",
        tags: ["init"],
        folders: [],
        folderIds: [],
        annotation: "",
        sourceUrl: "",
      };
      const secondDetails: ItemDetails = { ...baseDetails, id: "INS_2", name: "Inspector Item 2" };
      itemDetailsCache.set(baseDetails.id, baseDetails);
      itemDetailsCache.set(secondDetails.id, secondDetails);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const body = JSON.parse(String(init?.body ?? "{}")) as { itemIds?: string[]; rating?: number; tags?: string[] };
        if (url.includes("/api/admin/items/batch-update")) {
          const items = (body.itemIds ?? []).map((id) => ({
            ...baseDetails,
            id,
            rating: body.rating ?? baseDetails.rating,
            star: (body.rating ?? baseDetails.rating) > 0,
            tags: baseDetails.tags,
            previous: { rating: 0, star: false, tags: [...baseDetails.tags] },
          }));
          return new Response(JSON.stringify({ ok: true, updated: items.length, skipped: 0, failed: 0, items }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ...baseDetails,
          rating: body.rating ?? baseDetails.rating,
          star: (body.rating ?? baseDetails.rating) > 0,
          tags: body.tags ?? baseDetails.tags,
        }), { status: 200 });
      }) as typeof fetch;

      const singleEvents: Array<{ tagsChanged?: boolean }> = [];
      const batchEvents: Array<{ tagsChanged?: boolean }> = [];
      const container = dom.window.document.getElementById("root")!;
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(ItemInspectorPanel, {
          itemIds: [baseDetails.id],
          itemsById: new Map([[baseDetails.id, baseDetails]]),
          mediaAccess: null,
          isAdmin: true,
          profileId: "p1",
          allTags: [],
          onClose: () => {},
          onSelectFolder: () => {},
          onSelectTag: () => {},
          record: () => {},
          onEditing: () => {},
          onSingleUpdated: (_item, meta) => { singleEvents.push(meta ?? {}); },
          onBatchUpdated: (_items, meta) => { batchEvents.push(meta ?? {}); },
          onNotify: () => {},
        }));
      });

      const starBtn = container.querySelector<HTMLButtonElement>('button[aria-label="评为 4 星"]');
      expect(starBtn).not.toBeNull();
      await act(async () => {
        starBtn!.click();
      });
      expect(singleEvents).toEqual([{ tagsChanged: false }]);

      const removeTagBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除标签 init"]');
      expect(removeTagBtn).not.toBeNull();
      await act(async () => {
        removeTagBtn!.click();
      });
      expect(singleEvents).toEqual([{ tagsChanged: false }, { tagsChanged: true }]);

      await act(async () => {
        root.render(createElement(ItemInspectorPanel, {
          itemIds: [baseDetails.id, secondDetails.id],
          itemsById: new Map([[baseDetails.id, baseDetails], [secondDetails.id, secondDetails]]),
          mediaAccess: null,
          isAdmin: true,
          profileId: "p1",
          allTags: [],
          onClose: () => {},
          onSelectFolder: () => {},
          onSelectTag: () => {},
          record: () => {},
          onEditing: () => {},
          onSingleUpdated: (_item, meta) => { singleEvents.push(meta ?? {}); },
          onBatchUpdated: (_items, meta) => { batchEvents.push(meta ?? {}); },
          onNotify: () => {},
        }));
      });

      const batchStarBtn = container.querySelector<HTMLButtonElement>('button[aria-label="评为 5 星"]');
      expect(batchStarBtn).not.toBeNull();
      await act(async () => {
        batchStarBtn!.click();
      });
      expect(batchEvents).toEqual([{ tagsChanged: false }]);

      act(() => root.unmount());
    });
  });

  it("LinkProgress pauses when hidden and aborts in-flight poll on unmount without unhandled rejections", async () => {
    await withDomEnv(async (dom) => {
      vi.useFakeTimers();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      openCleanups.push(() => { process.off("unhandledRejection", onUnhandled); });

      let hidden = true;
      Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
      Object.defineProperty(dom.window.document, "hidden", { configurable: true, get: () => hidden });

      let fetches = 0;
      let capturedSignal: AbortSignal | null = null;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetches += 1;
        capturedSignal = init?.signal ?? null;
        return await new Promise<Response>((_resolve, reject) => {
          capturedSignal?.addEventListener("abort", () => reject(new dom.window.DOMException("Aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch;

      const container = dom.window.document.getElementById("root")!;
      const root = createRoot(container);
      act(() => {
        root.render(createElement(LinkProgress, {
          profileId: "p1",
          revision: 1,
          history: [],
          busy: false,
          onBookmarks: () => {},
          onComplete: () => {},
          onUndo: () => {},
          onEdit: () => {},
        }));
      });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetches).toBe(0);

      hidden = false;
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetches).toBe(1);
      expect(capturedSignal).not.toBeNull();
      expect(capturedSignal!.aborted).toBe(false);

      act(() => root.unmount());
      expect(capturedSignal!.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(unhandled).toHaveLength(0);
    });
  });
});
