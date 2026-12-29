import "./libuv-bootstrap.js";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { extname, join } from "node:path";
import { appendFile } from "node:fs/promises";
import { constants as zlibConstants } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { activeLibraryProfile, config, enforceSecureConfig, libraryProfiles, validateConfig } from "./config.js";
import type { StoredShare, ItemQuery, ShapeCounts, ShapeFilterKey } from "./db.js";
import type { AccessFallbackEnv } from "./access-settings.js";
import type { AccessFolderOption } from "./access-routes.js";
import type { SessionRole } from "./lib/auth.js";
import { AuthService, createSessionStorePath } from "./lib/auth-service.js";
import { registerAuthSessionRoutes } from "./lib/auth-routes.js";
import { SessionStore } from "./lib/session-store.js";
import type { MediaTier } from "./media.js";
import type { EagleFolder } from "./types.js";
import type { PreviewStatus } from "./design-preview.js";
import { LibraryEngineManager } from "./library-engine-manager.js";
import { HttpActivityTracker, isBackgroundHttpRequest } from "./http-activity.js";

enforceSecureConfig();

const launchMs = Number(process.env.RAVEN_LAUNCH_MS) || Math.round(performance.timeOrigin);
const startupStages: { stage: string; elapsedMs: number }[] = [];
function markStartup(stage: string) {
  startupStages.push({ stage, elapsedMs: Date.now() - launchMs });
}
function recordListening(url: string) {
  markStartup("listening");
  if (typeof process.send === "function") {
    try {
      process.send({ type: "raven-ready", url });
    } catch {
      // Ignore if parent IPC channel already closed.
    }
  }
  const line = JSON.stringify({ launchMs, pid: process.pid, stages: startupStages });
  void appendFile(join(config.dataDir, "startup.jsonl"), line + "\n").catch(error => app.log.warn({ err: error }, "Startup log unavailable"));
}
markStartup("server-modules");

// Fastify loads synchronously for much of its import. Overlap it with the reader process.
let readersStarting!: () => void;
const readerLaunch = new Promise<void>(resolve => { readersStarting = resolve; });
const libraryEngine = new LibraryEngineManager(libraryProfiles, config.dataDir, {
  onMountStage(stage) {
    markStartup(stage);
    if (stage === "vault-cleanup") readersStarting();
  },
});
async function mountStartupVault() {
  markStartup("mount-start");
  const result = await libraryEngine.tryMountActiveOnStartup();
  markStartup(result.ok ? "mounted" : "mount-failed");
  return result;
}
const pendingMount = libraryEngine.isVaultMode() ? mountStartupVault() : null;
// Failed mounts also need HTTP access for recovery. Never wait solely on a progress event.
if (pendingMount) await Promise.race([readerLaunch, pendingMount]);
const [{ default: Fastify }, { default: cookie }, { default: compress }, { default: rateLimit }, { default: fastifyStatic }, vaultHttpAdapterMod] =
  await Promise.all([
    import("fastify"), import("@fastify/cookie"), import("@fastify/compress"),
    import("@fastify/rate-limit"), import("@fastify/static"),
    pendingMount ? import("./vault-http-adapter.js") : Promise.resolve(null),
  ]);
markStartup("http-modules");
const app = Fastify({
  bodyLimit: 64 * 1024 * 1024,
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    // The default request URL includes search terms, signed media links and share IDs.
    serializers: {
      req: (request: { method: string }) => ({ method: request.method }),
    },
    redact: {
      paths: [
        "req.headers.cookie",
        "req.body.password",
        "req.body.currentPassword",
        "req.body.newPassword",
        "req.body.guestPassword",
        "req.body.apiKey",
        "req.body.pixivSessionId",
        "req.body.refreshToken",
        "req.body.phpsessid",
        "req.body.authToken",
        "req.body.ct0",
        "*.password",
        "*.apiKey",
        "*.refreshToken",
        "*.phpsessid",
        "*.authToken",
        "*.ct0",
        "*.path",
        "*.libraryPath",
        "req.headers.authorization",
      ],
      censor: "[REDACTED]",
    },
  },
  trustProxy: false,
});
const httpActivity = new HttpActivityTracker();
app.addHook("onRequest", async (request, reply) => {
  if (!isBackgroundHttpRequest(request.method, request.url)) httpActivity.track(reply.raw);
});

await app.register(cookie);
await app.register(compress, {
  global: true,
  encodings: ["br", "gzip", "deflate"],
  brotliOptions: {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
    },
  },
});
await app.register(rateLimit, { global: false });

const authStore = new SessionStore(createSessionStorePath(config.dataDir), config.sessionTtlSeconds);
const authService = new AuthService(authStore, config.sessionSecret, config.secureCookies);
const authSessionRoutes = registerAuthSessionRoutes(app, authService, config.allowLanHttp);
app.addHook("onClose", () => authStore.close());

// Allow empty body with Content-Type: application/json (Fastify 5 otherwise throws FST_ERR_CTP_EMPTY_JSON_BODY on zero-body POST actions)
app.removeContentTypeParser("application/json");
app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
  const text = typeof body === "string" ? body : body.toString("utf8");
  if (!text.trim()) {
    done(null, {});
    return;
  }
  try {
    done(null, JSON.parse(text));
  } catch (err) {
    const parseErr = err instanceof Error ? err : new Error("Invalid JSON");
    Object.assign(parseErr, { statusCode: 400 });
    done(parseErr, undefined);
  }
});

function requestUsesHttps(request: { headers: Record<string, string | string[] | undefined> }): boolean {
  const forwardedProto = request.headers["x-forwarded-proto"];
  if (typeof forwardedProto === "string" && forwardedProto.split(",")[0]?.trim().toLowerCase() === "https") return true;
  const cloudflareVisitor = request.headers["cf-visitor"];
  return typeof cloudflareVisitor === "string" && cloudflareVisitor.includes('"scheme":"https"');
}

app.addHook("onSend", async (request, reply, payload) => {
  if (!reply.getHeader("Content-Security-Policy")) {
    reply.header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-src https://player.bilibili.com https://www.youtube-nocookie.com https://player.vimeo.com; frame-ancestors 'none'; form-action 'self'");
  }
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
  if (config.secureCookies && requestUsesHttps(request)) {
    reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return payload;
});

async function startServer(): Promise<void> {
if (pendingMount) {
  const startupMount = await pendingMount;
  if (!startupMount.ok) {
    app.log.error({ error: startupMount.error }, "Vault-V1 startup mount failed; running in degraded admin recovery mode");
  }
  const { registerVaultHttpServer } = vaultHttpAdapterMod!;
  registerVaultHttpServer(app, libraryProfiles, libraryEngine, {
    adminPassword: config.adminPassword,
    guestPassword: config.guestPassword,
    guestFolderName: config.guestFolderName,
    sessionSecret: config.sessionSecret,
    sessionTtlSeconds: config.sessionTtlSeconds,
    secureCookies: config.secureCookies,
    eagleApiUrl: config.eagleApiUrl,
    isHttpIdle: () => httpActivity.isIdle(),
    port: config.port,
    host: config.host,
    allowLanHttp: config.allowLanHttp,
    publicUrl: config.publicUrl ?? "",
    envPath: process.env.RAVEN_CONFIG_PATH,
    mediaCdnCache: config.mediaCdnCache,
    mediaTokenWindowSeconds: config.mediaTokenWindowSeconds,
    authService,
    getAuthSession: authSessionRoutes.getSession,
    setAuthCookie: authSessionRoutes.setCookie,
    onScheduleRestart: () => {
      const switchTimer = setTimeout(() => {
        void (async () => {
          await app.close();
          process.exit(75);
        })().catch((error: unknown) => {
          app.log.fatal({ err: error }, "Vault restart after switch failed");
          process.exit(1);
        });
      }, 500);
      switchTimer.unref();
    },
  });

  if (existsSync(config.clientDist)) {
    await app.register(fastifyStatic, {
      root: config.clientDist,
      prefix: "/",
      cacheControl: false,
      setHeaders: (response, filePath) => {
        if (/[\\/]assets[\\/]/.test(filePath)) {
          response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.endsWith("theme-boot.js")) {
          response.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
        } else if (filePath.endsWith("index.html")) {
          response.setHeader("Cache-Control", "no-cache");
        } else {
          response.setHeader("Cache-Control", "public, max-age=3600");
        }
      },
    });
    app.setNotFoundHandler(async (request, reply) => {
      const path = request.url.split("?")[0];
      const acceptsHtml = request.headers.accept?.includes("text/html") ?? false;
      if (request.method === "GET" && acceptsHtml && !extname(path) && !path.startsWith("/api/") && !path.startsWith("/media/")) {
        await reply.sendFile("index.html");
        return;
      }
      await reply.code(404).send({ error: "未找到" });
    });
  }

  const vaultAddress = await app.listen({ host: config.host, port: config.port });
  recordListening(vaultAddress);
  app.log.info(`Vault-V1 原生图库服务已启动：${vaultAddress}`);
  const vaultShutdown = async (): Promise<void> => {
    await app.close();
    await libraryEngine.safeEjectIfVault().catch((error: unknown) => {
      app.log.error({ err: error }, "Vault safe eject on shutdown failed");
    });
  };
  process.once("SIGINT", () => void vaultShutdown());
  process.once("SIGTERM", () => void vaultShutdown());
  return;
}

const [
  { createHash, randomUUID },
  { cpus },
  { stat },
  { ViewerDatabase },
  { EagleIndexer },
  { AccessSettingsStore },
  { registerAccessRoutes },
  { registerRemoteAccessRoutes },
  { registerSetupCenterRoutes },
  { createShareToken, hashSharePassword, hashShareToken, verifySharePassword },
  { normalizeTag },
  { MediaService, parseMediaTier },
  { applyPendingRestore, IndexBackupService },
  { PerformanceConfig },
  { LibrarySnapshotService },
  { createMediaAccess, readMediaAccess },
  { compareLibraryIdentity },
  { parseSearchQuery, SearchSyntaxError, searchUsesMetadataBackfill },
  { buildSearchSuggestions },
  { ImportService },
  { registerNotes, readNote },
  { eagleNotePath, saveEagleNote },
  { registerImportRoutes },
  { registerWorkspaceRoutes },
  { registerSimilarityRoutes },
  { registerOnlineGalleryRoutes },
  { readSimilarityThumbnailBuffer, SimilarityCleanupService },
  { getAutostartStatus, isLocalAutostartRequest, resolveProjectRoot, setAutostartEnabled },
  { registerVaultRoutes },
  { PhashPrecomputeService },
] = await Promise.all([
  import("node:crypto"),
  import("node:os"),
  import("node:fs/promises"),
  import("./db.js"),
  import("./indexer.js"),
  import("./access-settings.js"),
  import("./access-routes.js"),
  import("./remote-access.js"),
  import("./setup-center.js"),
  import("./lib/auth.js"),
  import("./media-types.js"),
  import("./media.js"),
  import("./maintenance.js"),
  import("./performance-config.js"),
  import("./library-snapshot.js"),
  import("./lib/media-access.js"),
  import("./library-profiles.js"),
  import("./search-query.js"),
  import("./search-suggestions.js"),
  import("./import-service.js"),
  import("./notes.js"),
  import("./offline-import.js"),
  import("./import-routes.js"),
  import("./workspace-routes.js"),
  import("./similarity-routes.js"),
  import("./online-gallery.js"),
  import("./similarity-cleanup.js"),
  import("./autostart.js"),
  import("./vault-routes.js"),
  import("./phash-precompute.js"),
]);

const restoreOutcome = await applyPendingRestore(config.databasePath, config.backupDir, config.dataDir);
if (restoreOutcome !== "none") app.log.info({ restoreOutcome }, "Applied pending index database restore");
const db = new ViewerDatabase(config.databasePath);
let lastForegroundMediaRequestAt = 0;
const foregroundMediaIdle = (): boolean => Date.now() - lastForegroundMediaRequestAt >= 1_500;
const noteForegroundMediaRequest = (): void => {
  lastForegroundMediaRequestAt = Date.now();
};
const indexer = new EagleIndexer(
  db,
  config.eagleApiUrl,
  config.configuredLibraryPath,
  app.log,
  libraryProfiles,
  config.activeLibraryProfileId,
  foregroundMediaIdle,
);
const backups = new IndexBackupService(db, config.databasePath, config.backupDir, config.dataDir);
const librarySnapshots = new LibrarySnapshotService(db, config.librarySnapshotPath);
const media = new MediaService(
  db,
  () => indexer.getLibraryPath(),
  config.previewCacheDir,
  config.previewMaxSize,
  (id, thumbnailPath, originalPath) => indexer.cachePaths(id, thumbnailPath, originalPath),
  (id) => indexer.invalidateMediaPaths(id),
  config.previewPassthroughMaxBytes,
  config.previewWarmQueueSize,
  config.previewWarmConcurrency,
  () => indexer.getStatus().operation === "idle" && foregroundMediaIdle(),
  (id, kind, relativePath, sourceVersion) => indexer.cacheMedia(id, kind, relativePath, sourceVersion),
);
const designPreviews = media.designPreviews;
const importService = new ImportService(config.eagleApiUrl, () => indexer.getLibraryPath(), config.dataDir, () => libraryProfiles.getActive().id);
const similarityCleanup = new SimilarityCleanupService(
  () => {
    const libraryPath = indexer.getLibraryPath();
    if (!libraryPath) return null;
    return {
      key: libraryPath,
      scanAnchor: (id, threshold) => db.scanAnchor(id, threshold),
      getArtistFolders: (id) => db.getArtistFolders(id),
      getSimilarityItems: (folderId) => db.getSimilarityItems(folderId),
      getCachedPhashes: (ids) => db.getCachedPhashes(ids),
      saveCachedPhashes: (entries) => db.saveCachedPhashes(entries),
      readThumbnail: (item) => readSimilarityThumbnailBuffer(libraryPath, item),
      moveToTrash: (itemIds) => importService.moveItemsToTrash(itemIds, activeLibraryProfile.id),
    };
  },
  join(config.dataDir, "similarity-cleanup.json"),
  () => indexer.getLibraryPath() ?? null,
);
await similarityCleanup.load();
const phashPrecompute = new PhashPrecomputeService(
  () => {
    const libraryPath = indexer.getLibraryPath();
    if (!libraryPath) return null;
    return {
      getPendingPhashItems: (afterId, limit) => db.getPendingPhashItems(afterId, limit),
      readThumbnail: (item) => readSimilarityThumbnailBuffer(libraryPath, item),
      saveCachedPhashes: (entries) => db.saveCachedPhashes(entries),
    };
  },
  () => httpActivity.isIdle() && !indexer.isBusy() && !similarityCleanup.isRunning(),
  (error) => app.log.warn({ err: error }, "Idle pHash precompute failed"),
);
phashPrecompute.start();

const accessStore = new AccessSettingsStore(config.dataDir);
const accessFallback = (): AccessFallbackEnv => ({
  adminPassword: config.adminPassword,
  guestPassword: config.guestPassword,
  guestFolderName: config.guestFolderName,
});

function guestRootFolder(): { id: string; name: string; path?: string } | null {
  const policy = accessStore.getGuestPolicy(config.activeLibraryProfileId, accessFallback());
  if (policy.configuredFolderId) {
    return db.getFolderById(policy.configuredFolderId);
  }
  if (!policy.hasCustomFile) {
    return db.getFolderByName(config.guestFolderName);
  }
  return null;
}

function flattenEagleFolders(folders: EagleFolder[], depth = 0): AccessFolderOption[] {
  return folders.flatMap((f) => [
    { id: f.id, name: f.name, path: f.path ?? f.name, depth },
    ...flattenEagleFolders(f.children ?? [], depth + 1),
  ]);
}

type AccessContext =
  | { kind: "admin"; role: "admin"; rootFolderId: null; allowOriginalDownload: true; guestUnauthorized?: false }
  | { kind: "legacyGuest"; role: "guest"; rootFolderId: string | null; allowOriginalDownload: boolean; guestUnauthorized?: boolean }
  | { kind: "share"; role: "share"; rootFolderId: string; allowOriginalDownload: boolean; share: StoredShare; guestUnauthorized?: false };

function sharedItemId(access: AccessContext | null) {
  return access?.kind === "share" && access.share.targetKind === "file" ? access.share.rootFolderId : undefined;
}

function inScope(access: AccessContext, id: string) {
  const file = sharedItemId(access);
  return file ? file === id : Boolean(access.rootFolderId && db.isItemInFolderScope(id, access.rootFolderId));
}

function activeShare(share: StoredShare | null, sessionVersion?: number): StoredShare | null {
  if (!share || share.revokedAt || (share.expiresAt !== null && share.expiresAt <= Date.now())) return null;
  if (sessionVersion !== undefined && share.sessionVersion !== sessionVersion) return null;
  if (!share.rootFolderPath) return null;
  return share;
}

function accessContext(request: FastifyRequest): AccessContext | null {
  const session = authSessionRoutes.getSession(request);
  if (session?.role === "admin") return { kind: "admin", role: "admin", rootFolderId: null, allowOriginalDownload: true };
  if (session?.role === "guest") {
    const policy = accessStore.getGuestPolicy(config.activeLibraryProfileId, accessFallback());
    if (!policy.enabled) return null;
    const root = guestRootFolder();
    if (!root) {
      return { kind: "legacyGuest", role: "guest", rootFolderId: null, allowOriginalDownload: false, guestUnauthorized: true };
    }
    return { kind: "legacyGuest", role: "guest", rootFolderId: root.id, allowOriginalDownload: policy.allowOriginalDownload };
  }
  if (session?.role === "share" && session.shareId && session.sessionVersion) {
    const share = activeShare(db.getShareById(session.shareId), session.sessionVersion);
    return share ? { kind: "share", role: "share", rootFolderId: share.rootFolderId, allowOriginalDownload: share.allowOriginalDownload, share } : null;
  }
  return null;
}

function mediaScope(access: AccessContext): string {
  if (access.kind === "admin") return "admin";
  if (access.kind === "share") return `share:${access.share.id}:${access.share.sessionVersion}`;
  return `folder:${access.rootFolderId ?? ""}:${access.allowOriginalDownload ? "1" : "0"}`;
}

function mediaAccessFor(access: AccessContext): { token: string; expiresAt: number } | null {
  return config.mediaCdnCache && !access.guestUnauthorized
    ? createMediaAccess(mediaScope(access), config.sessionSecret, config.mediaTokenWindowSeconds)
    : null;
}

/** Deleted items require a live admin session cookie; bearer signed media tokens never grant trash access. */
function canAccessDeleted(request: FastifyRequest): boolean {
  return accessContext(request)?.kind === "admin";
}

function previewStatusPayload(id: string, status: PreviewStatus, access: AccessContext, tier: MediaTier = "standard") {
  const activeItem = db.getMediaItem(id, false);
  const item = activeItem ?? (access.kind === "admin" ? db.getMediaItem(id, true) : null);
  const signed = activeItem ? mediaAccessFor(access) : null;
  const previewParams = new URLSearchParams({ v: String(item?.modificationTime ?? 0) });
  const thumbParams = new URLSearchParams({ v: String(item?.modificationTime ?? 0), thumb: "2" });
  if (tier === "compact") {
    previewParams.set("tier", "compact");
    thumbParams.set("tier", "compact");
  }
  if (signed) {
    previewParams.set("access", signed.token);
    thumbParams.set("access", signed.token);
  }
  const previewKind = signed ? "preview.webp" : "preview";
  const thumbKind = signed ? "thumbnail.webp" : "thumbnail";
  return {
    ...status,
    previewUrl: status.state === "ready" ? `/media/${encodeURIComponent(id)}/${previewKind}?${previewParams.toString()}` : null,
    fallbackUrl: `/media/${encodeURIComponent(id)}/${thumbKind}?${thumbParams.toString()}`,
  };
}

function signedAccessContext(token: string | undefined): { access: AccessContext; expiresAt: number } | null {
  const parsed = readMediaAccess(token, config.sessionSecret);
  if (!parsed) return null;
  if (parsed.scope === "admin") {
    return { access: { kind: "admin", role: "admin", rootFolderId: null, allowOriginalDownload: true }, expiresAt: parsed.expiresAt };
  }
  if (parsed.scope.startsWith("folder:")) {
    const rest = parsed.scope.slice("folder:".length);
    const [rootFolderId, allowFlag] = rest.includes(":") ? rest.split(":") : [rest, "1"];
    const policy = accessStore.getGuestPolicy(config.activeLibraryProfileId, accessFallback());
    if (!policy.enabled || !rootFolderId || !db.getFolderById(rootFolderId)) return null;
    const expected = policy.allowOriginalDownload ? "1" : "0";
    if (allowFlag !== expected) return null;
    return { access: { kind: "legacyGuest", role: "guest", rootFolderId, allowOriginalDownload: policy.allowOriginalDownload }, expiresAt: parsed.expiresAt };
  }
  if (parsed.scope.startsWith("share:")) {
    const match = /^share:([^:]+):(\d+)$/.exec(parsed.scope);
    if (!match) return null;
    const share = activeShare(db.getShareById(match[1]), Number(match[2]));
    if (!share) return null;
    return {
      access: { kind: "share", role: "share", rootFolderId: share.rootFolderId, allowOriginalDownload: share.allowOriginalDownload, share },
      expiresAt: parsed.expiresAt,
    };
  }
  return null;
}

function shareStatus(share: StoredShare): "active" | "expired" | "revoked" | "missing-folder" {
  if (share.revokedAt) return "revoked";
  if (share.expiresAt !== null && share.expiresAt <= Date.now()) return "expired";
  if (!share.rootFolderPath) return "missing-folder";
  return "active";
}

function shareSummary(share: StoredShare) {
  return {
    id: share.id,
    name: share.name,
    targetKind: share.targetKind,
    rootFolderId: share.rootFolderId,
    rootFolderPath: share.rootFolderPath,
    allowOriginalDownload: share.allowOriginalDownload,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
    expiresAt: share.expiresAt,
    revokedAt: share.revokedAt,
    lastAccessedAt: share.lastAccessedAt,
    accessCount: share.accessCount,
    passwordProtected: Boolean(share.passwordHash),
    status: shareStatus(share),
  };
}

function shareUrl(request: FastifyRequest, token: string): string {
  const base = config.publicUrl || `${request.protocol}://${request.headers.host ?? `127.0.0.1:${config.port}`}`;
  return `${base.replace(/\/$/, "")}/share/${token}`;
}

async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const access = accessContext(request);
  const hasWriteHeader = request.method === "GET" || request.headers["x-raven-admin"] === "1";
  const origin = request.headers.origin;
  const scheme = requestUsesHttps(request) ? "https" : request.protocol;
  const expectedOrigin = `${scheme}://${request.headers.host}`;
  const sameOrigin = !origin || origin === expectedOrigin || (Boolean(config.publicUrl) && origin === config.publicUrl);
  if (access?.kind === "admin" && hasWriteHeader && sameOrigin) return true;
  await reply.code(403).send({ error: "仅管理员可以管理索引" });
  return false;
}

const shapeFilterKeys = new Set<ShapeFilterKey>([
  "landscape", "portrait", "square", "panoramic-landscape", "panoramic-portrait",
  "4:3", "3:4", "16:9", "9:16", "custom",
]);

function parseShapeFilters(value: string | undefined): ShapeFilterKey[] {
  if (!value) return [];
  return value.split(",").filter((shape): shape is ShapeFilterKey => shapeFilterKeys.has(shape as ShapeFilterKey));
}

function parseShapeDimension(value: string | undefined): number | undefined {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 100_000) return undefined;
  return parsed;
}

function parseHexColor(value: string | undefined): readonly [number, number, number] | undefined {
  if (!value || !/^#[0-9a-f]{6}$/i.test(value)) return undefined;
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function parseColorAccuracy(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(40, Math.max(5, Math.round(parsed))) : 20;
}

function cachedShapeCounts(options: Pick<ItemQuery, "sharedItemId" | "color" | "colorAccuracy" | "folder" | "grayscale" | "imagesOnly" | "includeSubfolders" | "query" | "search" | "trash">): ShapeCounts {
  // 直接使用数据库内置的缓存（已在 db.ts 中通过 QueryCacheManager 实现）
  return db.getShapeCounts(options);
}

app.addHook("onRequest", async (request, reply) => {
  const path = request.url.split("?")[0];
  const signedMediaPath = /^\/media\/[^/]+\/(thumbnail|preview)(?:\.webp)?$/.test(path) && /[?&]access=/.test(request.url);
  const publicPath = path === "/api/auth/login" || path === "/api/auth/logout" || path === "/api/auth/first-run" || path === "/api/auth/first-run/complete" || path === "/api/health" || path.startsWith("/api/share/") || signedMediaPath || !path.startsWith("/api/") && !path.startsWith("/media/");
  if (publicPath || accessContext(request)) return;
  await reply.code(401).send({ error: "需要登录" });
});

let firstRunSetupRequired = process.env.RAVEN_INSTALLED === "true" && process.env.RAVEN_FIRST_RUN_SETUP === "true"
  && config.host === "127.0.0.1" && !accessStore.getAdminMeta(accessFallback()).usingCustomPassword;
let initializingPassword = false;

app.get("/api/auth/first-run", async (_request, reply) => {
  reply.header("Cache-Control", "no-store");
  return { required: firstRunSetupRequired };
});

app.post<{ Body: { password?: unknown; confirmation?: unknown } }>(
  "/api/auth/first-run/complete",
  { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!firstRunSetupRequired) return reply.code(409).send({ error: "首次设置已完成，请使用访问口令登录" });
    const remote = request.socket.remoteAddress?.replace(/^::ffff:/, "");
    if (remote !== "127.0.0.1" || request.headers.origin !== 'http://127.0.0.1:' + config.port ||
        request.headers["x-raven-admin"] !== "1" || initializingPassword) return reply.code(403).send({ error: "首次设置只能在本机完成" });
    if (typeof request.body?.password !== "string" || request.body.password !== request.body.confirmation) {
      return reply.code(400).send({ error: "两次输入的访问口令不一致" });
    }
    try {
      initializingPassword = true;
      await accessStore.setAdminPassword(request.body.password, accessFallback());
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法保存访问口令" });
    } finally {
      initializingPassword = false;
    }
    firstRunSetupRequired = false;
    const issued = authService.issue(request, { role: "admin" });
    authSessionRoutes.setCookie(reply, issued);
    return { ok: true };
  },
);

app.post<{ Body: { password?: string } }>(
  "/api/auth/login",
  { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
  async (request, reply) => {
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const fallback = accessFallback();
    const adminMatch = accessStore.verifyAdminPassword(password, fallback);
    const guestMatch = !adminMatch && accessStore.verifyGuestPassword(password, fallback);
    const role: SessionRole | null = adminMatch ? "admin" : guestMatch ? "guest" : null;
    if (!role) {
      await reply.code(401).send({ error: "访问口令不正确" });
      return;
    }
    if (role === "guest" && !guestRootFolder()) {
      await reply.code(403).send({ error: "管理员尚未为当前图库设置访客授权文件夹" });
      return;
    }

    const previousSession = authSessionRoutes.getSession(request);
    if (previousSession) authService.revoke(previousSession.id);
    const policy = role === "guest" ? accessStore.getGuestPolicy(config.activeLibraryProfileId, fallback) : null;
    const issued = authService.issue(request, {
      role,
      hardExpiresAt: policy?.expiresAt ?? undefined,
    });
    authSessionRoutes.setCookie(reply, issued);
    await reply.send({ ok: true, role, expiresAt: issued.session.expiresAt });
  },
);

app.get<{ Params: { token: string } }>("/api/share/:token", async (request, reply) => {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(request.params.token)) return reply.code(404).send({ error: "分享不可用" });
  const share = activeShare(db.getShareByTokenHash(hashShareToken(request.params.token)));
  if (!share) return reply.code(410).send({ error: "分享已过期、撤销或不可用" });
  return {
    name: share.name,
    requiresPassword: Boolean(share.passwordHash),
    expiresAt: share.expiresAt,
  };
});

app.post<{ Params: { token: string }; Body: { password?: string } }>(
  "/api/share/:token/session",
  { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(request.params.token)) return reply.code(404).send({ error: "分享不可用" });
    const share = activeShare(db.getShareByTokenHash(hashShareToken(request.params.token)));
    if (!share) return reply.code(410).send({ error: "分享已过期、撤销或不可用" });
    if (share.passwordHash && share.passwordSalt) {
      const password = typeof request.body?.password === "string" ? request.body.password : "";
      if (!verifySharePassword(password, share.passwordSalt, share.passwordHash)) {
        return reply.code(401).send({ error: "访问口令不正确" });
      }
    }
    const issued = authService.issue(request, {
      role: "share",
      shareId: share.id,
      sessionVersion: share.sessionVersion,
      hardExpiresAt: share.expiresAt ?? undefined,
    });
    authSessionRoutes.setCookie(reply, issued);
    db.recordShareAccess(share.id, Date.now());
    return { ok: true, role: "share" };
  },
);

app.get("/api/admin/shares", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  return { shares: db.listShares().map(shareSummary), publicUrl: config.publicUrl };
});

app.post<{ Body: { name?: string; targetKind?: string; targetId?: string; rootFolderId?: string; expiresAt?: number | null; password?: string; allowOriginalDownload?: boolean } }>(
  "/api/admin/shares",
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
    const targetKind = request.body?.targetKind ?? "folder";
    if (targetKind !== "folder" && targetKind !== "file") return reply.code(400).send({ error: "分享类型无效" });
    const rootFolderId = String(request.body?.targetId ?? request.body?.rootFolderId ?? "").trim();
    const expiresAt = request.body?.expiresAt === null ? null : Number(request.body?.expiresAt);
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    if (!name || name.length > 80) return reply.code(400).send({ error: "分享名称长度必须为 1 至 80 个字符" });
    if (!(targetKind === "file" ? db.getItem(rootFolderId) : db.getFolderById(rootFolderId)))
      return reply.code(400).send({ error: "分享对象不存在" });
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) return reply.code(400).send({ error: "有效期必须晚于当前时间" });
    if (password && (password.length < 6 || password.length > 128)) return reply.code(400).send({ error: "访问口令长度必须为 6 至 128 个字符" });
    const secret = password ? hashSharePassword(password) : null;
    const token = createShareToken();
    const share = db.createShare({
      targetKind,
      id: randomUUID(),
      name,
      rootFolderId,
      tokenHash: hashShareToken(token),
      passwordHash: secret?.hash ?? null,
      passwordSalt: secret?.salt ?? null,
      allowOriginalDownload: request.body?.allowOriginalDownload === true,
      createdAt: Date.now(),
      expiresAt,
    });
    return reply.code(201).send({ share: shareSummary(share), token, shareUrl: shareUrl(request, token) });
  },
);

app.patch<{ Params: { id: string }; Body: {
  name?: string;
  rootFolderId?: string;
  expiresAt?: number | null;
  allowOriginalDownload?: boolean;
  password?: { mode?: "keep" | "remove" | "replace"; value?: string };
} }>("/api/admin/shares/:id", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  const current = db.getShareById(request.params.id);
  if (!current) return reply.code(404).send({ error: "分享不存在" });
  const name = request.body?.name === undefined ? current.name : request.body.name.trim();
  const rootFolderId = request.body?.rootFolderId ?? current.rootFolderId;
  const expiresAt = request.body?.expiresAt === undefined ? current.expiresAt : request.body.expiresAt;
  const allowOriginalDownload = request.body?.allowOriginalDownload ?? current.allowOriginalDownload;
  if (!name || name.length > 80) return reply.code(400).send({ error: "分享名称长度必须为 1 至 80 个字符" });
  if (current.targetKind === "file" ? rootFolderId !== current.rootFolderId || !db.getItem(rootFolderId) : !db.getFolderById(rootFolderId))
    return reply.code(400).send({ error: "分享对象不存在" });
  if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) return reply.code(400).send({ error: "有效期必须晚于当前时间" });
  let passwordHash = current.passwordHash;
  let passwordSalt = current.passwordSalt;
  let passwordChanged = false;
  if (request.body?.password?.mode === "remove") {
    passwordHash = null;
    passwordSalt = null;
    passwordChanged = Boolean(current.passwordHash);
  } else if (request.body?.password?.mode === "replace") {
    const value = request.body.password.value ?? "";
    if (value.length < 6 || value.length > 128) return reply.code(400).send({ error: "访问口令长度必须为 6 至 128 个字符" });
    const secret = hashSharePassword(value);
    passwordHash = secret.hash;
    passwordSalt = secret.salt;
    passwordChanged = true;
  }
  const share = db.updateShare(current.id, {
    name,
    rootFolderId,
    expiresAt,
    allowOriginalDownload,
    passwordHash,
    passwordSalt,
    incrementSessionVersion: passwordChanged || rootFolderId !== current.rootFolderId || allowOriginalDownload !== current.allowOriginalDownload,
    updatedAt: Date.now(),
  });
  return { share: share ? shareSummary(share) : null };
});

app.post<{ Params: { id: string } }>("/api/admin/shares/:id/rotate", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  if (!db.getShareById(request.params.id)) return reply.code(404).send({ error: "分享不存在" });
  const token = createShareToken();
  const share = db.rotateShareToken(request.params.id, hashShareToken(token), Date.now());
  return { share: share ? shareSummary(share) : null, token, shareUrl: shareUrl(request, token) };
});

app.post<{ Params: { id: string } }>("/api/admin/shares/:id/revoke", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  const share = db.revokeShare(request.params.id, Date.now());
  if (!share) return reply.code(404).send({ error: "分享不存在" });
  return { share: shareSummary(share) };
});

function healthPayload(access: AccessContext | null) {
  if (!access) {
    return {
      ok: true,
      authenticated: false,
      role: null,
      eagleConnected: false,
      index: { phase: "idle", indexed: 0, expected: 0, message: "", lastSyncAt: null },
    };
  }
  const status = indexer.getStatus();
  if (access.rootFolderId) {
    const indexed = sharedItemId(access) ? 1 : db.countItemsInFolderScope(access.rootFolderId);
    return {
      ok: status.phase !== "error",
      authenticated: true,
      contentRevision: db.getContentRevision(),
      itemCount: indexed,
      role: access.role,
      access: access.kind === "share"
        ? { role: access.role, shareId: access.share.id, shareName: access.share.name, expiresAt: access.share.expiresAt, allowOriginalDownload: access.allowOriginalDownload }
        : { role: access.role, allowOriginalDownload: access.allowOriginalDownload },
      eagleConnected: status.eagleConnected,
      index: { ...status, indexed, expected: indexed },
    };
  }
  return {
    ok: status.phase !== "error",
    authenticated: true,
    contentRevision: db.getContentRevision(),
    itemCount: db.countItems(),
    trashCount: access.kind === "admin" ? db.countDeletedItems() : undefined,
    role: access.role,
    access: { role: access.role, allowOriginalDownload: access.allowOriginalDownload },
    eagleConnected: status.eagleConnected,
    index: status,
  };
}

async function libraryPayload(access: AccessContext, initial = false, waitForFresh = false) {
  const libraryPath = indexer.getLibraryPath();
  const file = sharedItemId(access);
  const root = file ? { id: file, name: access.kind === "share" ? access.share.name : "" }
    : access.rootFolderId ? db.getFolderById(access.rootFolderId) : null;
  if (access.rootFolderId && !root) return null;
  const status = indexer.getStatus();
  const scopedCount = file ? 1 : root ? db.countItemsInFolderScope(root.id) : 0;
  // First paint only needs folder names; full counts load independently afterwards.
  const snapshot = file ? { revision: db.getFolderSnapshotRevision(), folders: [] } : initial
    ? { revision: db.getFolderSnapshotRevision(), folders: db.getFolderTree(root?.id, false) }
    : await librarySnapshots.get(root?.id, waitForFresh);
  return {
    payload: {
      engine: "eagle" as const,
      capabilities: { batchUpdatePrevious: true },
      tagCount: access.kind === "admin" ? db.countTags(root?.id) : undefined,
      name: root?.name ?? (libraryPath ? libraryPath.replace(/[\\/]$/, "").split(/[\\/]/).at(-1)?.replace(/\.library$/i, "") ?? activeLibraryProfile.name : activeLibraryProfile.name),
      profileId: config.activeLibraryProfileId,
      contentRevision: db.getContentRevision(),
      itemCount: root ? scopedCount : db.countItems(),
      trashCount: access.kind === "admin" ? db.countDeletedItems() : undefined,
      source: status.source,
      folders: snapshot.folders,
      index: root ? { ...status, indexed: scopedCount, expected: scopedCount } : status,
      role: access.role,
      access: access.kind === "share"
        ? { role: access.role, shareId: access.share.id, shareName: access.share.name, expiresAt: access.share.expiresAt, allowOriginalDownload: access.allowOriginalDownload }
        : { role: access.role, allowOriginalDownload: access.allowOriginalDownload },
      mediaAccess: mediaAccessFor(access),
    },
    revision: snapshot.revision,
  };
}

function shallowFolderTree(folders: EagleFolder[], remainingDepth = 1): EagleFolder[] {
  return folders.map((folder) => ({
    ...folder,
    children: remainingDepth > 0 ? shallowFolderTree(folder.children ?? [], remainingDepth - 1) : [],
  }));
}

function scheduleThumbnailWarm(ids: string[], tier: MediaTier = "standard"): void {
  const timer = setTimeout(() => media.enqueueThumbnailWarm(ids, tier), 250);
  timer.unref();
}

app.get("/api/health", async (request) => {
  return healthPayload(accessContext(request));
});

app.get("/api/library", async (request, reply) => {
  const access = accessContext(request);
  if (!access) return reply.code(401).send({ error: "需要登录" });
  if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
  const waitForFresh = new URL(request.url, "http://localhost").searchParams.get("fresh") === "1";
  const library = await libraryPayload(access, false, waitForFresh);
  if (!library) return reply.code(503).send({ error: "共享文件夹不存在" });
  const etagValue = createHash("sha256")
    .update(`${library.revision}:${library.payload.contentRevision}:${library.payload.index.lastSyncAt}:${mediaScope(access)}`)
    .digest("base64url").slice(0, 24);
  const etag = `W/"${etagValue}"`;
  reply.header("ETag", etag);
  reply.header("Vary", "Cookie, Accept-Encoding");
  reply.header("Cache-Control", "private, no-cache");
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  return library.payload;
});

app.get<{ Querystring: Record<string, string | undefined> }>("/api/bootstrap", async (request, reply) => {
  const access = accessContext(request);
  if (!access) return reply.code(401).send({ error: "需要登录" });
  if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
  const q = request.query;
  const tier = parseMediaTier(q.tier);
  const rawLimit = Number(q.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(120, Math.max(12, Math.trunc(rawLimit))) : 60;
  const skipFolders = q.skipFolders === "1";
  const library = await libraryPayload(access, true);
  if (!library) return reply.code(503).send({ error: "共享文件夹不存在" });
  if (access.rootFolderId) await indexer.ensureFolderScopeReady();
  const mediaAccess = library.payload.mediaAccess;
  const defaultQuery = {
    limit,
    sort: "newest" as const,
    imagesOnly: !sharedItemId(access),
    sharedItemId: sharedItemId(access),
    folder: sharedItemId(access) ? undefined : access.rootFolderId ?? undefined,
    includeSubfolders: Boolean(access.rootFolderId),
  };
  let page: ReturnType<typeof db.queryItems>;
  try {
    const query = q.query ?? q.q ?? "";
    const search = parseSearchQuery(query);
    if (searchUsesMetadataBackfill(search) && indexer.getStatus().metadata.state !== "ready") {
      throw new Error("METADATA_INDEXING");
    }
    let folder = q.folder || undefined;
    let includeSubfolders = q.includeSubfolders === "true" || q.includeSubfolders === "1";
    if (sharedItemId(access)) {
      folder = undefined;
      includeSubfolders = false;
    } else if (access.rootFolderId) {
      if (folder && !db.isFolderWithin(access.rootFolderId, folder)) {
        folder = access.rootFolderId;
        includeSubfolders = true;
      } else if (!folder) {
        folder = access.rootFolderId;
        includeSubfolders = true;
      }
    }
    const sortValue = q.sort;
    const sort = sortValue === "oldest" || sortValue === "btime" || sortValue === "name" || sortValue === "size" || sortValue === "rating" || sortValue === "ext" || sortValue === "random"
      ? sortValue
      : "newest";
    const order = q.order === "asc" || q.order === "desc" ? q.order : undefined;
    const requestedRandomSeed = Number(q.randomSeed);
    const noteRoot = indexer.getLibraryPath();
    if (noteRoot && search.textTerms.length) await db.indexNotes(async id => (await readNote(await eagleNotePath(noteRoot, id))).text);
    if (sort === "random") await indexer.ensureRandomKeysReady();
    if (folder && includeSubfolders) await indexer.ensureFolderScopeReady();
    if (folder) {
      const scope = db.getFolderScope(folder, includeSubfolders);
      if (scope.length <= 24) await Promise.all(scope.map((folderId) => indexer.ensureFolderIndexed(folderId)));
    }
    page = db.queryItems({
      sharedItemId: sharedItemId(access),
      limit,
      query,
      search,
      folder,
      includeSubfolders,
      sort,
      order,
      imagesOnly: !sharedItemId(access) && q.type !== "all" && !search.requiresAllMedia,
      randomSeed: Number.isFinite(requestedRandomSeed) ? requestedRandomSeed : undefined,
      shapes: parseShapeFilters(q.shape),
      customShapeWidth: parseShapeDimension(q.shapeWidth),
      customShapeHeight: parseShapeDimension(q.shapeHeight),
      color: parseHexColor(q.color),
      colorAccuracy: parseColorAccuracy(q.colorAccuracy),
      grayscale: q.color === "gray",
    });
  } catch {
    page = db.queryItems(defaultQuery);
  }
  scheduleThumbnailWarm(page.items.slice(0, tier === "compact" ? 12 : 16).map((item) => item.id), tier);
  reply.header("Cache-Control", "private, no-store");
  reply.header("Vary", "Cookie, Accept-Encoding");
  return {
    health: healthPayload(access),
    library: { ...library.payload, folders: skipFolders ? [] : shallowFolderTree(library.payload.folders) },
    page: { ...page, contentRevision: library.payload.contentRevision, mediaAccess },
  };
});

app.get("/api/media/access", async (request, reply) => {
  const access = accessContext(request);
  if (!access) return reply.code(401).send({ error: "需要登录" });
  return { mediaAccess: mediaAccessFor(access) };
});

app.post("/api/media/warm", async (request, reply) => {
  const access = accessContext(request);
  if (!access) return reply.code(401).send({ error: "需要登录" });
  return reply.code(202).send({ accepted: 0 });
});

app.get("/api/admin/autostart", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  return getAutostartStatus(resolveProjectRoot());
});

app.put<{ Body: { enabled?: unknown } }>("/api/admin/autostart", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  if (!isLocalAutostartRequest(request)) {
    return reply.code(403).send({ error: "开机自动启动仅允许在本机访问时修改" });
  }
  if (typeof request.body?.enabled !== "boolean") {
    return reply.code(400).send({ error: "enabled 必须是布尔值" });
  }
  try {
    return await setAutostartEnabled(resolveProjectRoot(), request.body.enabled);
  } catch (error) {
    return reply.code(400).send({ error: error instanceof Error ? error.message : "无法更新开机自动启动设置" });
  }
});

app.get("/api/admin/index", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  const databaseInfo = await stat(config.databasePath).catch(() => null);
  return {
    index: indexer.getStatus(),
    database: {
      size: databaseInfo?.size ?? 0,
      modifiedAt: databaseInfo?.mtimeMs ?? null,
      backups: await backups.list(),
    },
  };
});

registerVaultRoutes(app, requireAdmin, libraryProfiles, libraryEngine, {
  eagleApiUrl: config.eagleApiUrl,
  onBeforeSafeEject: async () => {
    if (indexer.getStatus().operation !== "idle") throw new Error("请等待当前索引操作完成");
  },
  refreshEagle: () => indexer.syncAfterMove(() => libraryProfiles.getActive().id === activeLibraryProfile.id),
  currentPort: config.port,
  host: config.host,
  publicUrl: config.publicUrl ?? "",
  onScheduleRestart: () => {
    const restartTimer = setTimeout(() => {
      void (async () => {
        await app.close();
        await designPreviews.close();
        await indexer.stop();
        db.close();
        process.exit(75);
      })().catch((error: unknown) => {
        app.log.fatal({ err: error }, "Server restart after port change failed");
        process.exit(1);
      });
    }, 600);
    restartTimer.unref();
  },
});

app.get("/api/admin/performance", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  const memUsage = process.memoryUsage();
  return {
    memory: {
      heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
      heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
      rssMB: Math.round(memUsage.rss / 1024 / 1024),
      externalMB: Math.round(memUsage.external / 1024 / 1024),
      usagePercent: Math.round((memUsage.heapUsed / memUsage.heapTotal) * 100),
    },
    caches: {
      database: db.getCacheStats(),
      media: media.getCacheStats(),
    },
    config: {
      cpuCount: cpus().length,
      previewConcurrency: PerformanceConfig.media.previewConcurrency,
      thumbnailConcurrency: PerformanceConfig.media.thumbnailConcurrency,
      scanReadConcurrency: PerformanceConfig.indexer.scanReadConcurrency,
    },
    uptime: process.uptime(),
  };
});

app.get("/api/admin/libraries", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  const activeVaultStats = libraryEngine.isVaultMode()
    ? await libraryEngine.getVaultService()?.countStats().catch(() => null)
    : null;
  const profiles = await Promise.all(libraryProfiles.list().map(async (profile) => {
    const dbFilePath = profile.engine === "vault-v1" && profile.path
      ? join(profile.path, "library.db")
      : libraryProfiles.storagePaths(profile).databasePath;
    const databaseInfo = await stat(dbFilePath).catch(() => null);
    const isCurrent = profile.id === activeLibraryProfile.id;
    return {
      id: profile.id,
      name: profile.name,
      engine: profile.engine,
      vaultId: profile.vaultId ?? null,
      path: profile.path,
      pathSource: profile.pathSource,
      active: isCurrent,
      available: Boolean(profile.path && existsSync(profile.path)),
      databaseSize: databaseInfo?.size ?? 0,
      indexed: isCurrent
        ? (profile.engine === "vault-v1" ? (activeVaultStats?.total ?? 0) : db.countItems())
        : null,
      updatedAt: profile.updatedAt,
    };
  }));
  return {
    activeProfileId: activeLibraryProfile.id,
    activeEngine: libraryEngine.getActiveEngine(),
    profiles,
    candidates: await libraryProfiles.discoverCandidates(config.eagleApiUrl),
  };
});

app.post<{ Body: { path?: unknown; repairProfileId?: unknown } }>(
  "/api/admin/libraries/validate",
  { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const path = typeof request.body?.path === "string" ? request.body.path : "";
    if (!path) return reply.code(400).send({ error: "请输入素材库路径" });
    const validation = await libraryProfiles.validatePath(path);
    const repairProfile = typeof request.body?.repairProfileId === "string" ? libraryProfiles.get(request.body.repairProfileId) : null;
    return {
      ...validation,
      identity: undefined,
      identityMatch: validation.identity && repairProfile ? compareLibraryIdentity(repairProfile.identity, validation.identity) : "unknown",
    };
  },
);

app.post<{ Body: { path?: unknown; name?: unknown } }>(
  "/api/admin/libraries",
  { config: { rateLimit: { max: 4, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const path = typeof request.body?.path === "string" ? request.body.path : "";
    const name = typeof request.body?.name === "string" ? request.body.name : undefined;
    try {
      const profile = await libraryProfiles.create(path, name);
      return reply.code(201).send({ profile: { ...profile, identity: undefined } });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法保存素材库" });
    }
  },
);

app.put<{ Params: { id: string }; Body: { path?: unknown; confirmation?: unknown } }>(
  "/api/admin/libraries/:id/path",
  { config: { rateLimit: { max: 4, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const path = typeof request.body?.path === "string" ? request.body.path : "";
    try {
      const profile = await libraryProfiles.repairPath(request.params.id, path, request.body?.confirmation === "REPAIR_LIBRARY_PATH");
      return { profile: { ...profile, identity: undefined } };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法修复素材库路径" });
    }
  },
);

let librarySwitchScheduled = false;
app.post<{ Params: { id: string } }>(
  "/api/admin/libraries/:id/activate",
  { config: { rateLimit: { max: 2, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (librarySwitchScheduled) return reply.code(409).send({ error: "素材库切换已经安排" });
    if (request.params.id === activeLibraryProfile.id) return { scheduled: false, message: "该素材库已经处于活动状态" };
    try {
      await libraryEngine.prepareSwitchForRestart(request.params.id);
    } catch (error) {
      const code = Number((error as { statusCode?: number }).statusCode ?? 400);
      return reply.code(code).send({ error: error instanceof Error ? error.message : "无法切换素材库" });
    }
    librarySwitchScheduled = true;
    await reply.code(202).send({ scheduled: true, message: "素材库切换已安排，服务将自动重启" });
    const switchTimer = setTimeout(() => {
      void (async () => {
        await app.close();
        await designPreviews.close();
        await indexer.stop();
        db.close();
        process.exit(75);
      })().catch((error: unknown) => {
        app.log.fatal({ err: error }, "Library switch failed");
        process.exit(1);
      });
    }, 700);
    switchTimer.unref();
  },
);

app.post<{ Body: { folderId?: string } }>(
  "/api/admin/index/sync",
  { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const folderId = typeof request.body?.folderId === "string" && request.body.folderId ? request.body.folderId : undefined;
    if (folderId && !/^[A-Za-z0-9-]{6,64}$/.test(folderId)) {
      await reply.code(400).send({ error: "非法文件夹 ID" });
      return;
    }
    const result = indexer.startManualSync(folderId);
    await reply.code(result.started ? 202 : 409).send(result);
  },
);

app.post(
  "/api/admin/index/verify",
  { config: { rateLimit: { max: 2, timeWindow: "5 minutes" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const result = indexer.startVerification(false);
    await reply.code(result.started ? 202 : 409).send(result);
  },
);

app.post(
  "/api/admin/index/reconcile",
  { config: { rateLimit: { max: 2, timeWindow: "5 minutes" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const result = indexer.startReconciliation();
    await reply.code(result.started ? 202 : 409).send(result);
  },
);

app.post(
  "/api/admin/index/backups",
  { config: { rateLimit: { max: 3, timeWindow: "10 minutes" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    try {
      const backup = await indexer.runMaintenance("backup", "正在创建索引数据库备份", () => backups.create("manual"));
      await reply.code(201).send({ backup });
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法创建备份";
      await reply.code(message.includes("已有索引任务") ? 409 : 500).send({ error: message });
    }
  },
);

let restoreScheduled = false;
app.post<{ Body: { fileName?: string; confirmation?: string } }>(
  "/api/admin/index/restore",
  { config: { rateLimit: { max: 1, timeWindow: "10 minutes" } } },
  async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (restoreScheduled) {
      await reply.code(409).send({ error: "恢复任务已经安排" });
      return;
    }
    const fileName = typeof request.body?.fileName === "string" ? request.body.fileName : "";
    if (request.body?.confirmation !== "RESTORE") {
      await reply.code(400).send({ error: "恢复确认无效" });
      return;
    }
    try {
      const staged = await indexer.runMaintenance("restore", "正在准备恢复索引数据库", () => backups.stageRestore(fileName));
      restoreScheduled = true;
      await reply.code(202).send({
        scheduled: true,
        safetyBackup: staged.safetyBackup,
        message: "恢复已安排，服务将自动重启",
      });
      const restoreTimer = setTimeout(() => {
        void (async () => {
          try {
            await app.close();
            await designPreviews.close();
            await indexer.stop();
            db.close();
            const outcome = await applyPendingRestore(config.databasePath, config.backupDir, config.dataDir);
            app.log.info({ outcome }, "Index database restore completed; restarting process");
            process.exit(75);
          } catch (error) {
            app.log.fatal({ err: error }, "Index database restore failed");
            process.exit(1);
          }
        })();
      }, 700);
      restoreTimer.unref();
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法准备恢复";
      await reply.code(message.includes("已有索引任务") ? 409 : 400).send({ error: message });
    }
  },
);

app.get<{ Querystring: Record<string, string | undefined> }>("/api/items", async (request, reply) => {
  const limit = Number(request.query.limit ?? 60);
  const sortValue = request.query.sort;
  const sort = sortValue === "oldest" || sortValue === "btime" || sortValue === "name" || sortValue === "size" || sortValue === "rating" || sortValue === "ext" || sortValue === "random"
    ? sortValue
    : "newest";
  const order = request.query.order === "asc" || request.query.order === "desc" ? request.query.order : undefined;
  let includeSubfolders = request.query.includeSubfolders === "true";
  let folder = request.query.folder;
  const requestedRandomSeed = Number(request.query.randomSeed);
  try {
    const query = request.query.query ?? request.query.q ?? "";
    const search = parseSearchQuery(query);
    const noteRoot = indexer.getLibraryPath();
    if (noteRoot && search.textTerms.length) await db.indexNotes(async id => (await readNote(await eagleNotePath(noteRoot, id))).text);
    if (searchUsesMetadataBackfill(search) && indexer.getStatus().metadata.state !== "ready") {
      await reply.code(409).send({ error: "星标和缩略图元数据仍在建立索引", code: "METADATA_INDEXING" });
      return;
    }
    const access = accessContext(request);
    if (access?.guestUnauthorized) {
      await reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
      return;
    }
    const trash = request.query.trash === "true";
    if (trash) {
      if (access?.kind !== "admin") {
        await reply.code(403).send({ error: "仅管理员可以查看回收站" });
        return;
      }
      folder = undefined;
      includeSubfolders = false;
    } else if (sharedItemId(access)) {
      folder = undefined;
    } else if (access?.rootFolderId) {
      await indexer.ensureFolderScopeReady();
      if (folder && !db.isFolderWithin(access.rootFolderId, folder)) {
        await reply.code(404).send({ error: "文件夹不存在" });
        return;
      }
      if (!folder) {
        folder = access.rootFolderId;
        includeSubfolders = true;
      }
    }
    if (sort === "random") await indexer.ensureRandomKeysReady();
    if (folder && includeSubfolders) await indexer.ensureFolderScopeReady();
    if (folder && !request.query.cursor) {
      const scope = db.getFolderScope(folder, includeSubfolders);
      if (scope.length <= 24) await Promise.all(scope.map((folderId) => indexer.ensureFolderIndexed(folderId)));
    }
    const tier = parseMediaTier(request.query.tier);
    const contentRevision = db.getContentRevision();
    const mediaAccess = access ? mediaAccessFor(access) : null;
    if (sort !== "random") {
      const etagValue = createHash("sha256")
        .update(`${contentRevision}:${access ? mediaScope(access) : "anon"}:${mediaAccess?.token ?? ""}:${request.url}`)
        .digest("base64url").slice(0, 24);
      const etag = `W/"${etagValue}"`;
      reply.header("ETag", etag);
      reply.header("Vary", "Cookie, Accept-Encoding");
      reply.header("Cache-Control", "private, no-cache");
      if (request.headers["if-none-match"] === etag) return reply.code(304).send();
    }
    const page = db.queryItems({
      sharedItemId: sharedItemId(access),
      limit: Number.isFinite(limit) ? limit : 60,
      cursor: request.query.cursor,
      query,
      search,
      folder,
      includeSubfolders,
      sort,
      order,
      imagesOnly: !sharedItemId(access) && !trash && request.query.type !== "all" && !search.requiresAllMedia,
      trash,
      randomSeed: Number.isFinite(requestedRandomSeed) ? requestedRandomSeed : undefined,
      shapes: parseShapeFilters(request.query.shape),
      customShapeWidth: parseShapeDimension(request.query.shapeWidth),
      customShapeHeight: parseShapeDimension(request.query.shapeHeight),
      color: parseHexColor(request.query.color),
      colorAccuracy: parseColorAccuracy(request.query.colorAccuracy),
      grayscale: request.query.color === "gray",
    });
    scheduleThumbnailWarm(page.items.slice(0, tier === "compact" ? 12 : 16).map((item) => item.id), tier);
    return { ...page, contentRevision, mediaAccess };
  } catch (error) {
    if (error instanceof SearchSyntaxError) {
      await reply.code(400).send({ error: error.message, code: error.code, start: error.start, end: error.end });
      return;
    }
    request.log.warn({ err: error }, "Item query failed");
    await reply.code(400).send({ error: "无法完成搜索，请尝试更简单的关键词" });
  }
});

app.get<{ Querystring: Record<string, string | undefined> }>("/api/items/shapes", async (request, reply) => {
  let includeSubfolders = request.query.includeSubfolders === "true";
  let folder = request.query.folder;
  try {
    const query = request.query.query ?? request.query.q ?? "";
    const search = parseSearchQuery(query);
    const noteRoot = indexer.getLibraryPath();
    if (noteRoot && search.textTerms.length) await db.indexNotes(async id => (await readNote(await eagleNotePath(noteRoot, id))).text);
    const access = accessContext(request);
    if (access?.guestUnauthorized) {
      await reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
      return;
    }
    const trash = request.query.trash === "true";
    if (trash) {
      if (access?.kind !== "admin") {
        await reply.code(403).send({ error: "仅管理员可以查看回收站" });
        return;
      }
      folder = undefined;
      includeSubfolders = false;
    } else if (sharedItemId(access)) {
      folder = undefined;
    } else if (access?.rootFolderId) {
      await indexer.ensureFolderScopeReady();
      if (folder && !db.isFolderWithin(access.rootFolderId, folder)) {
        await reply.code(404).send({ error: "文件夹不存在" });
        return;
      }
      if (!folder) {
        folder = access.rootFolderId;
        includeSubfolders = true;
      }
    }
    if (folder && includeSubfolders) await indexer.ensureFolderScopeReady();
    return {
      counts: cachedShapeCounts({
        sharedItemId: sharedItemId(access),
        query,
        search,
        folder,
        includeSubfolders,
        imagesOnly: !sharedItemId(access) && !trash && request.query.type !== "all" && !search.requiresAllMedia,
        trash,
        color: parseHexColor(request.query.color),
        colorAccuracy: parseColorAccuracy(request.query.colorAccuracy),
        grayscale: request.query.color === "gray",
      }),
    };
  } catch (error) {
    if (error instanceof SearchSyntaxError) {
      await reply.code(400).send({ error: error.message, code: error.code, start: error.start, end: error.end });
      return;
    }
    request.log.warn({ err: error }, "Shape count query failed");
    await reply.code(400).send({ error: "无法统计图片形状" });
  }
});

app.get<{ Querystring: Record<string, string | undefined> }>("/api/search/suggestions", async (request, reply) => {
  let includeSubfolders = request.query.includeSubfolders === "true";
  let folder = request.query.folder;
  const query = request.query.query ?? "";
  const caretValue = Number(request.query.caret);
  const caret = Number.isFinite(caretValue) ? Math.min(query.length, Math.max(0, Math.trunc(caretValue))) : query.length;
  try {
    const access = accessContext(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const trash = request.query.trash === "true";
    if (trash) {
      if (access.kind !== "admin") return reply.code(403).send({ error: "仅管理员可以查看回收站" });
      folder = undefined;
      includeSubfolders = false;
    } else if (sharedItemId(access)) {
      return { replace: { start: caret, end: caret }, suggestions: [] };
    } else if (access.rootFolderId) {
      await indexer.ensureFolderScopeReady();
      if (folder && !db.isFolderWithin(access.rootFolderId, folder)) return reply.code(404).send({ error: "文件夹不存在" });
      if (!folder) {
        folder = access.rootFolderId;
        includeSubfolders = true;
      }
    }
    if (folder && includeSubfolders) await indexer.ensureFolderScopeReady();
    return buildSearchSuggestions(db, { query, caret, folder, includeSubfolders, trash });
  } catch (error) {
    request.log.warn({ err: error }, "Search suggestions failed");
    return reply.code(400).send({ error: "无法生成搜索建议" });
  }
});

app.post<{ Params: { id: string }; Querystring: { tier?: string } }>(
  "/api/items/:id/preview/prepare",
  { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
  async (request, reply) => {
    const { id } = request.params;
    const tier = parseMediaTier(request.query.tier);
    if (!/^[A-Za-z0-9-]{6,64}$/.test(id)) return reply.code(404).send({ error: "素材不存在" });
    const access = accessContext(request);
    const includeDeleted = canAccessDeleted(request);
    const item = db.getMediaItem(id, includeDeleted);
    if (!access || !item) return reply.code(404).send({ error: "素材不存在" });
    if (access.rootFolderId) {
      await indexer.ensureFolderScopeReady();
      if (!inScope(access, id)) return reply.code(404).send({ error: "素材不存在" });
    }
    try {
      noteForegroundMediaRequest();
      const status = item.previewCapability === "native-image"
        ? await media.prepareNativePreview(id, request, includeDeleted, tier)
        : await designPreviews.prepare(id, includeDeleted);
      return reply.code(status.state === "queued" || status.state === "rendering" || status.state === "busy" ? 202 : 200)
        .send(previewStatusPayload(id, status, access, item.previewCapability === "native-image" ? tier : "standard"));
    } catch (error) {
      request.log.warn({ err: error, id }, "Unable to prepare design preview");
      return reply.code(200).send(previewStatusPayload(id, {
        state: "fallback",
        renderer: "thumbnail-fallback",
        message: error instanceof Error ? error.message : "预览处理失败，已使用缩略图",
        pollAfterMs: null,
      }, access, tier));
    }
  },
);

app.get<{ Params: { id: string }; Querystring: { tier?: string } }>("/api/items/:id/preview/status", async (request, reply) => {
  const { id } = request.params;
  const tier = parseMediaTier(request.query.tier);
  if (!/^[A-Za-z0-9-]{6,64}$/.test(id)) return reply.code(404).send({ error: "素材不存在" });
  const access = accessContext(request);
  const includeDeleted = canAccessDeleted(request);
  const item = db.getMediaItem(id, includeDeleted);
  if (!access || !item) return reply.code(404).send({ error: "素材不存在" });
  if (access.rootFolderId) {
    await indexer.ensureFolderScopeReady();
    if (!inScope(access, id)) return reply.code(404).send({ error: "素材不存在" });
  }
  noteForegroundMediaRequest();
  const status = item.previewCapability === "native-image"
    ? await media.nativePreviewStatus(id, includeDeleted, tier)
    : designPreviews.status(id);
  return previewStatusPayload(id, status, access, item.previewCapability === "native-image" ? tier : "standard");
});

app.get<{ Params: { id: string } }>("/api/items/:id", async (request, reply) => {
  if (!/^[A-Za-z0-9-]{6,64}$/.test(request.params.id)) {
    await reply.code(400).send({ error: "非法素材 ID" });
    return;
  }
  const access = accessContext(request);
  if (!access) {
    await reply.code(401).send({ error: "未登录" });
    return;
  }
  if (access.guestUnauthorized) {
    await reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    return;
  }
  const item = db.getItem(request.params.id, canAccessDeleted(request));
  if (!item) {
    await reply.code(404).send({ error: "素材不存在" });
    return;
  }
  if (access.rootFolderId) {
    await indexer.ensureFolderScopeReady();
    if (!inScope(access, item.id)) {
      await reply.code(404).send({ error: "素材不存在" });
      return;
    }
  }
  const itemFolders = sharedItemId(access) ? [] : db.getFolderDetails(item.folders, access.rootFolderId);
  return {
    id: item.id,
    name: item.name,
    ext: item.ext,
    size: item.size,
    width: item.width,
    height: item.height,
    aspectRatio: item.aspectRatio,
    btime: item.btime,
    mtime: item.mtime,
    modificationTime: item.modificationTime,
    isDeleted: item.isDeleted,
    tags: item.tags,
    folders: itemFolders.map((folder) => folder.path),
    folderIds: itemFolders.map((folder) => folder.id),
    annotation: item.annotation,
    provenance: access.role === "admin" ? item.provenance : undefined,
    sourceUrl: /^https?:\/\//i.test(item.sourceUrl) ? item.sourceUrl : "",
    palette: item.palette,
    star: item.star,
    rating: item.rating,
    mediaType: item.mediaType,
    previewCapability: item.previewCapability,
  };
});

app.get("/api/tags", async (request, reply) => {
  const access = accessContext(request);
  if (!access) {
    await reply.code(401).send({ error: "未登录" });
    return;
  }
  if (access.guestUnauthorized) {
    await reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    return;
  }
  if (access.rootFolderId) {
    await indexer.ensureFolderScopeReady();
  }
  if (sharedItemId(access)) return { tags: [], groups: [], totalTaggedItems: 0, totalUntaggedItems: 0 };
  const overview = db.listTagsOverview(access.rootFolderId);
  const rawGroups = await importService.readTagGroups();
  const visibleTagKeys = access.rootFolderId
    ? new Set(overview.tags.map((entry) => normalizeTag(entry.tag)))
    : null;
  const groups = visibleTagKeys
    ? rawGroups
      .map((group) => ({ ...group, tags: group.tags.filter((tag) => visibleTagKeys.has(normalizeTag(tag))) }))
      .filter((group) => group.tags.length > 0)
    : rawGroups;
  return {
    ...overview,
    groups,
  };
});

app.get<{ Params: { id: string }; Querystring: { tier?: string } }>("/api/items/:id/thumbnail/status", async (request, reply) => {
  if (!/^[A-Za-z0-9-]{6,64}$/.test(request.params.id)) {
    return reply.code(400).send({ error: "非法素材 ID" });
  }
  const access = accessContext(request);
  if (!access) return reply.code(401).send({ error: "需要登录" });
  if (access.rootFolderId) {
    await indexer.ensureFolderScopeReady();
    if (!inScope(access, request.params.id)) {
      return reply.code(404).send({ error: "素材不存在" });
    }
  }
  noteForegroundMediaRequest();
  const status = await media.thumbnailStatus(request.params.id, canAccessDeleted(request), parseMediaTier(request.query.tier));
  return status ?? reply.code(404).send({ error: "素材不存在" });
});

for (const kind of ["thumbnail", "preview", "original"] as const) {
  const serveMedia = async (request: FastifyRequest<{ Params: { id: string }; Querystring: { access?: string; tier?: string } }>, reply: FastifyReply) => {
    try {
      const signed = kind === "thumbnail" || kind === "preview" ? signedAccessContext(request.query.access) : null;
      // Long-lived gallery tabs may retain an expired CDN URL; a valid session remains authoritative.
      const access = signed?.access ?? accessContext(request);
      if (!access) return reply.code(401).send({ error: request.query.access ? "图片访问签名已失效" : "需要登录" });
      if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
      if (kind === "original" && !access.allowOriginalDownload) return reply.code(403).send({ error: "此分享不允许下载原图" });
      if (access?.rootFolderId) {
        await indexer.ensureFolderScopeReady();
        if (!inScope(access, request.params.id)) {
          await reply.code(404).send({ error: "无法读取素材文件" });
          return;
        }
      }
      noteForegroundMediaRequest();
      const includeDeleted = canAccessDeleted(request);
      const isDeletedItem = includeDeleted && !db.getMediaItem(request.params.id, false);
      const cdnMaxAge = signed && access.kind !== "share" && config.mediaCdnCache && !isDeletedItem
        ? Math.max(1, Math.floor((signed.expiresAt - Date.now()) / 1_000))
        : undefined;
      const tier = kind === "thumbnail" || kind === "preview" ? parseMediaTier(request.query.tier) : "standard";
      await media.send(kind, request.params.id, request, reply, cdnMaxAge, includeDeleted, tier, access.allowOriginalDownload);
    } catch (error) {
      request.log.warn({ err: error, id: request.params.id, kind }, "Media delivery failed");
      if (!reply.sent) await reply.code(404).send({ error: "无法读取素材文件" });
    }
  };
  app.get<{ Params: { id: string }; Querystring: { access?: string; tier?: string } }>(`/media/:id/${kind}`, { compress: false }, serveMedia);
  if (kind === "thumbnail" || kind === "preview") {
    app.get<{ Params: { id: string }; Querystring: { access?: string; tier?: string } }>(`/media/:id/${kind}.webp`, { compress: false }, serveMedia);
  }
}

app.get<{ Params: { id: string } }>("/media/:id/download", { compress: false }, async (request, reply) => {
  try {
    const access = accessContext(request);
    if (access?.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    if (!access?.allowOriginalDownload) return reply.code(403).send({ error: "此分享不允许下载原图" });
    if (access.rootFolderId) {
      await indexer.ensureFolderScopeReady();
      if (!inScope(access, request.params.id)) return reply.code(404).send({ error: "无法读取素材文件" });
    }
    await media.send("download", request.params.id, request, reply, undefined, canAccessDeleted(request));
  } catch (error) {
    request.log.warn({ err: error, id: request.params.id }, "Media download failed");
    if (!reply.sent) await reply.code(404).send({ error: "无法读取素材文件" });
  }
});

if (existsSync(config.clientDist)) {
  await app.register(fastifyStatic, {
    root: config.clientDist,
    prefix: "/",
    cacheControl: false,
    setHeaders: (response, filePath) => {
      if (/[\\/]assets[\\/]/.test(filePath)) {
        response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (filePath.endsWith("theme-boot.js")) {
        response.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
      } else if (filePath.endsWith("index.html")) {
        response.setHeader("Cache-Control", "no-cache");
      } else {
        response.setHeader("Cache-Control", "public, max-age=3600");
      }
    },
  });
  app.setNotFoundHandler(async (request, reply) => {
    const path = request.url.split("?")[0];
    const acceptsHtml = request.headers.accept?.includes("text/html") ?? false;
    if (request.method === "GET" && acceptsHtml && !extname(path) && !path.startsWith("/api/") && !path.startsWith("/media/")) {
      await reply.sendFile("index.html");
      return;
    }
    await reply.code(404).send({ error: "未找到" });
  });
} else {
  app.get("/", async (_request, reply) => {
    await reply.type("text/plain; charset=utf-8").send("前端尚未构建，请先运行 pnpm build");
  });
}

registerNotes(app, requireAdmin, profileId => {
  const root = indexer.getLibraryPath();
  if (!root || profileId !== libraryProfiles.getActive().id) return;
  return {
    async read(id) {
      if (db.getMediaItem(id)?.ext !== "txt") throw new Error("笔记不存在");
      return readNote(await eagleNotePath(root, id));
    },
    async save(id, version, data) {
      if (db.getMediaItem(id)?.ext !== "txt") throw new Error("笔记不存在");
      const stamp = await saveEagleNote(root, id, version, data, () => importService.checkNoteLibrary(profileId, root));
      db.noteSaved(id, data.toString("utf8"), stamp);
    },
  };
});
registerImportRoutes(app, requireAdmin, importService, () => libraryProfiles.getActive().id, db, (profileId) =>
  indexer.syncAfterMove(() => libraryProfiles.getActive().id === profileId));
registerSimilarityRoutes(app, requireAdmin, similarityCleanup);
registerOnlineGalleryRoutes(app, requireAdmin, config.dataDir);
registerAccessRoutes(app, {
  store: accessStore,
  authService,
  getSession: authSessionRoutes.getSession,
  requireAdmin,
  getFallbackEnv: accessFallback,
  getActiveProfileId: () => config.activeLibraryProfileId,
  listFolderOptions: async () => flattenEagleFolders(db.getFolderTree(undefined, false)),
  resolveGuestFolder: async () => {
    const folder = guestRootFolder();
    if (!folder) return null;
    return { id: folder.id, name: folder.name, path: folder.path ?? folder.name };
  },
  folderExists: async (folderId) => Boolean(db.getFolderById(folderId)),
  buildPreview: async (shareId) => {
    if (shareId) {
      const share = db.getShareById(shareId);
      if (!share) throw new Error("分享不存在");
      const status = shareStatus(share);
      const file = share.targetKind === "file";
      const tree = file ? [] : db.getFolderTree(share.rootFolderId, true);
      const totalItems = file ? Number(Boolean(share.rootFolderPath)) : tree.length ? db.countItemsInFolderScope(share.rootFolderId) : 0;
      const sample = file ? db.queryItems({ sharedItemId: share.rootFolderId, limit: 1, sort: "newest", imagesOnly: false }) : tree.length
        ? db.queryItems({ folder: share.rootFolderId, includeSubfolders: true, limit: 12, sort: "newest", imagesOnly: true })
        : { items: [] };
      return {
        mode: "share",
        label: share.name,
        enabled: status === "active",
        authorized: status === "active" && (file || tree.length > 0),
        reason: status !== "active" ? `当前状态：${status}` : !file && tree.length === 0 ? "目标文件夹已不存在" : undefined,
        rootFolderId: share.rootFolderId,
        rootFolderName: tree[0]?.name ?? share.rootFolderPath,
        allowOriginalDownload: share.allowOriginalDownload,
        expiresAt: share.expiresAt,
        folders: tree.map((f) => ({ id: f.id, name: f.name, path: f.path ?? f.name, children: f.children })),
        totalItems,
        sampleItems: sample.items.map((item) => ({
          id: item.id,
          name: item.name,
          ext: item.ext,
          modificationTime: item.modificationTime,
          width: item.width,
          height: item.height,
        })),
        mediaAccess: mediaAccessFor({ kind: "admin", role: "admin", rootFolderId: null, allowOriginalDownload: true }),
      };
    }
    const policy = accessStore.getGuestPolicy(config.activeLibraryProfileId, accessFallback());
    const root = guestRootFolder();
    const tree = root ? db.getFolderTree(root.id, true) : [];
    const authorized = policy.enabled && Boolean(root && tree.length > 0);
    const totalItems = authorized && root ? db.countItemsInFolderScope(root.id) : 0;
    const sample = authorized && root
      ? db.queryItems({ folder: root.id, includeSubfolders: true, limit: 12, sort: "newest", imagesOnly: true })
      : { items: [] };
    return {
      mode: "guest",
      label: "访客口令访问",
      enabled: policy.enabled,
      authorized,
      reason: !policy.enabled
        ? policy.expired ? "访客权限已过期" : "访客登录未启用或未设置口令"
        : !root ? "尚未为当前图库配置有效的访客授权文件夹" : undefined,
      rootFolderId: root?.id ?? null,
      rootFolderName: root?.name ?? null,
      allowOriginalDownload: policy.allowOriginalDownload,
      expiresAt: policy.expiresAt,
      folders: tree.map((f) => ({ id: f.id, name: f.name, path: f.path ?? f.name, children: f.children })),
      totalItems,
      sampleItems: sample.items.map((item) => ({
        id: item.id,
        name: item.name,
        ext: item.ext,
        modificationTime: item.modificationTime,
        width: item.width,
        height: item.height,
      })),
      mediaAccess: mediaAccessFor({ kind: "admin", role: "admin", rootFolderId: null, allowOriginalDownload: true }),
    };
  },
});
registerWorkspaceRoutes(app, {
  getDb: () => db,
  accessContext,
  requireAdmin,
  ensureFolderScopeReady: () => indexer.ensureFolderScopeReady(),
});
registerRemoteAccessRoutes(app, {
  envPath: process.env.RAVEN_CONFIG_PATH,
  dataDir: config.dataDir,
  activeHost: config.host,
  activePort: config.port,
  activeAllowLanHttp: config.allowLanHttp,
  activeSecureCookies: config.secureCookies,
  activePublicUrl: config.publicUrl ?? "",
  requireAdmin,
  getSecurityState: async () => {
    const adminMeta = accessStore.getAdminMeta(accessFallback());
    const policy = accessStore.getGuestPolicy(config.activeLibraryProfileId, accessFallback());
    const folder = guestRootFolder();
    return {
      adminPasswordLength: adminMeta.passwordLength,
      isDefaultAdminPassword: adminMeta.isDefaultPassword,
      guestEnabled: policy.enabled,
      guestScoped: Boolean(folder),
    };
  },
  onScheduleRestart: () => {
    const timer = setTimeout(() => {
      void (async () => {
        await app.close();
        await designPreviews.close();
        await indexer.stop();
        db.close();
        process.exit(75);
      })().catch((error: unknown) => {
        app.log.fatal({ err: error }, "Remote access restart failed");
        process.exit(1);
      });
    }, 700);
    timer.unref();
  },
});
registerSetupCenterRoutes(app, {
  dataDir: config.dataDir,
  envPath: process.env.RAVEN_CONFIG_PATH,
  requireAdmin,
  getContext: async () => {
    const active = libraryProfiles.getActive();
    const libraryPath = indexer.getLibraryPath();
    const [backupList, candidates] = await Promise.all([
      backups.list().catch(() => []),
      libraryProfiles.discoverCandidates(config.eagleApiUrl).catch(() => []),
    ]);
    const adminMeta = accessStore.getAdminMeta(accessFallback());
    const policy = accessStore.getGuestPolicy(active.id, accessFallback());
    const folder = guestRootFolder();
    const activeShares = db.listShares().filter((s) => shareStatus(s) === "active").length;
    return {
      engine: "eagle",
      profileId: active.id,
      profileName: active.name,
      profileCount: libraryProfiles.list().length,
      libraryAvailable: Boolean(libraryPath && existsSync(libraryPath)),
      indexedCount: db.countItems(),
      candidates: candidates
        .filter((c) => c.exists && c.path)
        .map((c) => ({ path: c.path!, name: c.path!.split(/[\\/]/).filter(Boolean).pop() || c.path!, source: c.source })),
      isDefaultAdminPassword: adminMeta.isDefaultPassword,
      adminPasswordLength: adminMeta.passwordLength,
      guestEnabled: policy.enabled,
      guestScoped: Boolean(folder),
      shareCount: activeShares,
      backupCount: backupList.length,
      syncConfigured: false,
      autoConvertEnabled: false,
      activeHost: config.host,
      activePort: config.port,
      activeSecureCookies: config.secureCookies,
      activePublicUrl: config.publicUrl ?? "",
    };
  },
});

const address = await app.listen({ host: config.host, port: config.port });
recordListening(address);
app.log.info(`Raven 已启动：${address}`);
for (const warning of validateConfig()) app.log.warn(warning);
for (const [name, entries] of Object.entries(networkInterfaces())) {
  for (const entry of entries ?? []) {
    if (entry.family === "IPv4" && !entry.internal) app.log.info(`局域网地址（${name}）：http://${entry.address}:${config.port}`);
  }
}
const indexStartTimer = setTimeout(() => {
  if (!libraryEngine.isVaultMode()) void indexer.start();
}, 1_500);
indexStartTimer.unref();
const cacheIndexTimer = setTimeout(() => {
  if (!libraryEngine.isVaultMode()) {
    void media.backfillCacheIndex().catch((error: unknown) => app.log.warn({ err: error }, "Unable to backfill media cache index"));
  }
}, 2_500);
cacheIndexTimer.unref();

// 数据库定期优化（每6小时）
const dbOptimizeTimer = setInterval(() => {
  void db.optimize().catch((error: unknown) => app.log.warn({ err: error }, "Database optimization failed"));
}, 6 * 60 * 60_000);
dbOptimizeTimer.unref();

// 缓存预热（启动后30秒）
const cacheWarmupTimer = setTimeout(() => {
  void db.warmupCache().catch((error: unknown) => app.log.warn({ err: error }, "Cache warmup failed"));
}, 30_000);
cacheWarmupTimer.unref();

const shutdown = async (): Promise<void> => {
  clearTimeout(indexStartTimer);
  clearTimeout(cacheIndexTimer);
  clearTimeout(cacheWarmupTimer);
  clearInterval(dbOptimizeTimer);
  await phashPrecompute.stop();
  await libraryEngine.safeEjectIfVault().catch((error: unknown) => {
    app.log.error({ err: error }, "Vault safe eject on shutdown failed");
  });
  await designPreviews.close();
  await indexer.stop();
  db.close();
  await app.close();
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
}

await startServer();
