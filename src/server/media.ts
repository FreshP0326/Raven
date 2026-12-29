import { isIPv6 } from "node:net";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, extname, join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import sharp from "sharp";
import { parseThumbnailWidth, thumbnailHeight, type ThumbnailWidth } from "./thumbnail-size.js";
import { ViewerDatabase } from "./db.js";
import { mimeForExtension, workerPluginFor } from "./media-types.js";
import { DesignPreviewService, type PreviewStatus } from "./design-preview.js";
import { isImageExtension, resolveInsideRoot, safeRelativePath } from "./lib/paths.js";
import { PerformanceConfig, delayWithJitter } from "./performance-config.js";

// Disable libvips operation cache so Windows does not retain open file handles on
// cached WebP or Eagle library files (outputs are already cached on disk).
sharp.cache(false);

type BrowserRasterMime = "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif" | "image/bmp";

export type ThumbnailJobState = "idle" | "pending" | "ready" | "failed";

export interface ThumbnailJobStatus {
  state: ThumbnailJobState;
  pollAfterMs: number | null;
  message: string | null;
}

type ThumbnailSource =
  | { state: "ready"; path: string; contentType: BrowserRasterMime | "image/webp" }
  | { state: "pending"; pollAfterMs: number };

export type MediaTier = "standard" | "compact";

export function parseMediaTier(value: string | undefined): MediaTier {
  return value === "compact" ? "compact" : "standard";
}

const DIRECT_THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const COMPACT_THUMBNAIL_MAX_BYTES = 48 * 1024;
const MOBILE_THUMBNAIL_DIRECT_MAX_BYTES = 18 * 1024;
const MOBILE_THUMBNAIL_INLINE_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
// Give mobile gallery tiles more detail on high-DPR screens while keeping
// compact thumbnails bounded in size for slower connections.
const COMPACT_THUMBNAIL_WIDTH = 360;
const COMPACT_THUMBNAIL_HEIGHT = 640;
const COMPACT_THUMBNAIL_QUALITY = 72;
const COMPACT_PREVIEW_MAX_SIZE = 1080;
const COMPACT_PREVIEW_QUALITY = 72;
const COMPACT_PREVIEW_PASSTHROUGH_MAX_BYTES = 96 * 1024;
const COMPACT_PREVIEW_INLINE_SOURCE_MAX_BYTES = 6 * 1024 * 1024;
const DIRECT_ORIGINAL_THUMBNAIL_MAX_BYTES = 1024 * 1024;
const DIRECT_ORIGINAL_THUMBNAIL_MAX_PIXELS = 2_000_000;
const LAN_PREVIEW_PASSTHROUGH_MAX_BYTES = 16 * 1024 * 1024;
const LAN_PREVIEW_PASSTHROUGH_MAX_PIXELS = 40_000_000;
const PREVIEW_TRANSFORM_CONCURRENCY = PerformanceConfig.media.previewConcurrency;
const THUMBNAIL_TRANSFORM_CONCURRENCY = PerformanceConfig.media.thumbnailConcurrency;
const THUMBNAIL_FAILURE_LIMIT = 1_000;
const PREVIEW_FAILURE_TTL_MS = 30_000;
const MEDIA_CACHE_WRITE_RETRY_DELAYS_MS = PerformanceConfig.media.cacheWriteRetryDelays;

function browserRasterMime(header: Uint8Array): BrowserRasterMime | null {
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  if (
    header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) return "image/png";
  if (
    header.length >= 12 &&
    String.fromCharCode(...header.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...header.subarray(8, 12)) === "WEBP"
  ) return "image/webp";
  if (header.length >= 6) {
    const signature = String.fromCharCode(...header.subarray(0, 6));
    if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  }
  if (header.length >= 12 && String.fromCharCode(...header.subarray(4, 8)) === "ftyp") {
    for (let offset = 8; offset + 4 <= header.length; offset += 4) {
      const brand = String.fromCharCode(...header.subarray(offset, offset + 4));
      if (brand === "avif" || brand === "avis") return "image/avif";
    }
  }
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) return "image/bmp";
  return null;
}

export function isPrivateNetworkRequest(request: FastifyRequest): boolean {
  // Never treat Cloudflare Tunnel or reverse-proxied WAN requests as private LAN traffic,
  // even when the tunnel forwards Host: localhost / 127.0.0.1.
  const proxyHeaders = ["cf-ray", "cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip", "forwarded"];
  for (const header of proxyHeaders) {
    const value = request.headers[header];
    if (typeof value === "string" ? value.trim().length > 0 : Array.isArray(value) && value.length > 0) {
      return false;
    }
  }
  const hostname = request.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname === "::1" || hostname.endsWith(".local")) return true;
  if (/^127\./.test(hostname) || /^10\./.test(hostname) || /^192\.168\./.test(hostname)) return true;
  const private172 = /^172\.(\d{1,2})\./.exec(hostname);
  if (private172) {
    const second = Number(private172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return isIPv6(hostname) && /^(?:fc|fd|fe8|fe9|fea|feb)/i.test(hostname);
}

export class MediaService {
  private readonly assetPaths = new Map<string, { thumbnail: string | null; original: string | null }>();
  private readonly pathLookups = new Map<string, Promise<{ thumbnail: string | null; original: string | null }>>();
  private readonly verifiedFiles = new Map<string, string>();
  private readonly rootPaths = new Map<string, Promise<string>>();
  private readonly previewJobs = new Map<string, Promise<void>>();
  private readonly previewTransformWaiters: Array<() => void> = [];
  private previewTransformsRunning = 0;
  private readonly thumbnailJobs = new Map<string, Promise<void>>();
  private readonly warmQueue: string[] = [];
  private readonly warmQueued = new Set<string>();
  private warmRunning = 0;
  private readonly thumbnailWarmQueue: Array<{ id: string; tier: MediaTier }> = [];
  private readonly thumbnailWarmQueued = new Set<string>();
  private thumbnailWarmRunning = 0;
  private readonly compactMediaPaths = new Map<string, { path: string; sourceVersion: number }>();
  private readonly thumbnailTransformWaiters: Array<() => void> = [];
  private thumbnailTransformsRunning = 0;
  private readonly pendingThumbnailIds = new Set<string>();
  private readonly thumbnailFailures = new Map<string, number>();
  private readonly pendingPreviewIds = new Set<string>();
  private readonly previewFailures = new Map<string, { sourceVersion: number; failedAt: number }>();

  constructor(
    private readonly db: ViewerDatabase,
    private readonly getLibraryPath: () => string | null,
    private readonly cacheDir: string,
    private readonly previewMaxSize: number,
    private readonly persistPaths: (id: string, thumbnailPath: string | null, originalPath: string | null) => void = () => undefined,
    private readonly invalidateMediaPaths: (id: string) => void = () => undefined,
    private readonly previewPassthroughMaxBytes = 256 * 1024,
    private readonly warmQueueSize = 48,
    private readonly warmConcurrency = 1,
    private readonly canWarm: () => boolean = () => true,
    private readonly writeMediaCache: (id: string, kind: "thumbnail" | "preview", relativePath: string, sourceVersion: number) => void | Promise<void>
      = (id, kind, relativePath, sourceVersion) => this.db.upsertMediaCache(id, kind, relativePath, sourceVersion),
  ) {
    this.designPreviews = new DesignPreviewService(db, getLibraryPath, cacheDir, previewMaxSize, 8, persistPaths);
  }

  readonly designPreviews: DesignPreviewService;

  async send(
    kind: "thumbnail" | "preview" | "original" | "download",
    id: string,
    request: FastifyRequest,
    reply: FastifyReply,
    cdnMaxAgeSeconds?: number,
    includeDeleted = false,
    tier: MediaTier = "standard",
    allowOriginal = true,
  ): Promise<void> {
    if (!/^[A-Za-z0-9-]{6,64}$/.test(id)) {
      reply.code(400).send({ error: "非法素材 ID" });
      return;
    }
    const item = this.db.getMediaItem(id, includeDeleted);
    const libraryPath = this.getLibraryPath();
    if (!item) {
      reply.code(404).send({ error: "素材不存在" });
      return;
    }
    if (!cdnMaxAgeSeconds) reply.header("Vary", "Cookie");
    const sourceVersion = this.itemSourceVersion(item);
    const design = workerPluginFor(item.ext);
    const requestedWidth = kind === "thumbnail" && request.query && typeof request.query === "object"
      ? Reflect.get(request.query, "width") : undefined;
    const thumbnailWidth = parseThumbnailWidth(requestedWidth);
    if (requestedWidth !== undefined && kind === "thumbnail") {
      if (!thumbnailWidth) {
        reply.code(400).send({ error: "缩略图宽度须为 240、360、480 或 640" });
        return;
      }
      const cached = join(this.cacheDir, "thumbnails", "sized", `${id}-${sourceVersion}-${thumbnailWidth}x${thumbnailHeight(thumbnailWidth)}-q72.webp`);
      if (existsSync(cached)) {
        await this.sendFile(cached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
        return;
      }
      let source: string | null = null;
      if (libraryPath) {
        const paths = await this.ensurePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
        const relative = isImageExtension(item.ext) ? paths.original ?? paths.thumbnail : paths.thumbnail;
        if (relative) source = await this.verifiedFile(libraryPath, relative);
      } else {
        source = await this.cachedMediaPath(id, "thumbnail", sourceVersion);
      }
      if (!source && design) {
        return this.sendDesignThumbnail(id, sourceVersion, includeDeleted, request, reply, cdnMaxAgeSeconds, "compact", thumbnailWidth);
      }
      if (!source) {
        reply.code(503).send({ error: "缩略图源文件当前不可用" });
        return;
      }
      const generated = await this.thumbnailPath(id, source, sourceVersion, "compact", thumbnailWidth);
      await this.sendFile(generated, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
      return;
    }
    // Restricted shares cache a static WebP. Authorized native previews need the animation or vector source.
    const nativePreview = kind === "preview" && ["gif", "svg"].includes(item.ext);
    if (kind === "thumbnail" || (kind === "preview" && !(nativePreview && allowOriginal && libraryPath))) {
      if (tier === "compact") {
        const compactCached = this.cachedCompactMediaPath(id, kind, sourceVersion);
        if (compactCached) {
          await this.sendFile(compactCached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
          return;
        }
        const standardCached = await this.cachedMediaPath(id, kind, sourceVersion);
        if (standardCached) {
          try {
            const derived = kind === "thumbnail"
              ? await this.thumbnailPath(id, standardCached, sourceVersion, "compact")
              : await this.previewPath(id, standardCached, sourceVersion, "compact");
            await this.sendFile(derived, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
            return;
          } catch {
            // Fall back to the standard cached WebP if downscaling fails.
            await this.sendFile(standardCached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
            return;
          }
        }
      } else {
        const cached = await this.cachedMediaPath(id, kind, sourceVersion);
        if (cached) {
          await this.sendFile(cached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
          return;
        }
      }
    }
    if (kind === "preview" && design) {
      reply.code(404).send({ error: "预览尚未生成" });
      return;
    }
    if (!libraryPath) {
      if (kind === "thumbnail" || kind === "preview") {
        if (tier === "compact") {
          const compactCached = this.cachedCompactMediaPath(id, kind);
          if (compactCached) {
            await this.sendFile(compactCached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
            return;
          }
        }
        const cached = await this.cachedMediaPath(id, kind);
        if (cached) {
          await this.sendFile(cached, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
          return;
        }
      }
      reply.code(503).send({ error: "素材库当前不可用" });
      return;
    }
    let source: string;
    let isEagleThumbnail = false;
    try {
      const paths = await this.ensurePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
      const sourceRel = kind === "thumbnail"
        ? paths.thumbnail ?? (isImageExtension(item.ext) ? paths.original : null)
        : paths.original;
      if (!sourceRel && kind === "thumbnail" && design) {
        return this.sendDesignThumbnail(id, sourceVersion, includeDeleted, request, reply, cdnMaxAgeSeconds, tier);
      }
      if (!sourceRel) {
        this.invalidatePaths(id);
        reply.code(404).send({ error: "素材文件不存在" });
        return;
      }
      isEagleThumbnail = kind === "thumbnail" && paths.thumbnail !== null && sourceRel === paths.thumbnail;
      source = await this.verifiedFile(libraryPath, sourceRel);
      if (kind === "original" || kind === "download") {
        await this.sendFile(source, mimeForExtension(extname(source)), request, reply, true, kind === "download", cdnMaxAgeSeconds);
        return;
      }
    } catch (error) {
      const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
      if (code === "ENOENT" || code === "ENOTDIR") this.invalidatePaths(id);
      throw error;
    }

    // Even a cached Eagle thumbnail path can point at the original (e.g. art_thumbnail.png).
    // Restricted shares only receive generated derivatives, never a file selected by name.
    if (!allowOriginal && (kind === "thumbnail" || (kind === "preview" && isImageExtension(item.ext)))) {
      const derived = kind === "thumbnail"
        ? await this.thumbnailPath(id, source, sourceVersion, tier)
        : await this.previewPath(id, source, sourceVersion, tier);
      return this.sendFile(derived, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
    }
    if (kind === "preview" && isImageExtension(item.ext) && !nativePreview) {
      const direct = await this.directPreviewSource(source, item.width, item.height, request, tier);
      if (direct) {
        await this.sendFile(source, direct, request, reply, false, false, cdnMaxAgeSeconds);
        return;
      }
      if (tier === "compact") {
        const sourceInfo = await stat(source);
        if (sourceInfo.size <= COMPACT_PREVIEW_INLINE_SOURCE_MAX_BYTES) {
          const generated = await this.previewPath(id, source, sourceVersion, "compact");
          await this.sendFile(generated, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
          return;
        }
      }
      this.queuePreview(id, source, sourceVersion, tier);
      reply.header("Cache-Control", "no-store");
      reply.header("Retry-After", "1");
      reply.code(202).send({ state: "rendering", pollAfterMs: 500 });
      return;
    }
    if (kind === "preview" && !isImageExtension(item.ext)) {
      reply.code(404).send({ error: "该格式不支持图片预览" });
      return;
    }
    if (kind === "thumbnail") {
      try {
        const thumbnail = await this.thumbnailSource(
          id,
          source,
          sourceVersion,
          isEagleThumbnail,
          item.width,
          item.height,
          isPrivateNetworkRequest(request),
          tier,
        );
        if (thumbnail.state === "pending") {
          reply.header("Cache-Control", "no-store");
          reply.header("Retry-After", String(Math.max(1, Math.ceil(thumbnail.pollAfterMs / 1_000))));
          reply.code(202).send({ state: "pending", pollAfterMs: thumbnail.pollAfterMs });
          return;
        }
        await this.sendFile(thumbnail.path, thumbnail.contentType, request, reply, false, false, cdnMaxAgeSeconds);
        return;
      } catch (error) {
        const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
        request.log.warn({ id, code: typeof code === "string" ? code : "THUMBNAIL_CONVERSION_FAILED" }, "Thumbnail conversion failed");
        // Unusual or damaged Eagle thumbnails still fall back to the original thumbnail.
      }
    }
    const contentType = mimeForExtension(extname(source));
    await this.sendFile(source, contentType, request, reply, false, false, cdnMaxAgeSeconds);
  }

  private async designThumbnailStatus(id: string, includeDeleted: boolean): Promise<ThumbnailJobStatus> {
    const status = await this.designPreviews.prepare(id, includeDeleted);
    if (status.state === "ready") return { state: "ready", pollAfterMs: null, message: null };
    if (status.state === "fallback" || status.state === "failed") {
      return { state: "failed", pollAfterMs: null, message: status.message };
    }
    // A full preview queue is transient. The next status poll retries admission.
    return { state: "pending", pollAfterMs: status.pollAfterMs ?? 750, message: null };
  }

  private async sendDesignThumbnail(
    id: string, version: number, includeDeleted: boolean, request: FastifyRequest, reply: FastifyReply,
    cdnMaxAgeSeconds: number | undefined, tier: MediaTier, width?: ThumbnailWidth,
  ): Promise<void> {
    let source = await this.cachedMediaPath(id, "preview", version);
    if (!source) {
      const status = await this.designThumbnailStatus(id, includeDeleted);
      if (status.state !== "ready") {
        reply.header("Cache-Control", "no-store");
        reply.code(status.state === "failed" ? 422 : 202).send(status);
        return;
      }
      source = await this.cachedMediaPath(id, "preview", version);
    }
    if (source) {
      const path = await this.thumbnailPath(id, source, version, tier, width);
      return this.sendFile(path, "image/webp", request, reply, false, false, cdnMaxAgeSeconds);
    }
    reply.code(404).send({ error: "预览缓存不可用" });
  }

  async thumbnailStatus(id: string, includeDeleted = false, tier: MediaTier = "standard"): Promise<ThumbnailJobStatus | null> {
    const item = this.db.getMediaItem(id, includeDeleted);
    if (!item) return null;
    const sourceVersion = this.itemSourceVersion(item);
    const cached = tier === "compact"
      ? this.cachedCompactMediaPath(id, "thumbnail", sourceVersion)
      : await this.cachedMediaPath(id, "thumbnail", sourceVersion);
    if (cached) return { state: "ready", pollAfterMs: null, message: null };
    const jobKey = this.tierJobKey(id, tier);
    if (this.pendingThumbnailIds.has(jobKey)) return { state: "pending", pollAfterMs: 750, message: null };
    if (this.thumbnailFailures.has(jobKey)) return { state: "failed", pollAfterMs: null, message: "缩略图生成失败" };
    if (!item.thumbnailPath && workerPluginFor(item.ext)) {
      return this.designThumbnailStatus(id, includeDeleted);
    }
    return { state: "idle", pollAfterMs: null, message: null };
  }

  async prepareNativePreview(id: string, request: FastifyRequest, includeDeleted = false, tier: MediaTier = "standard"): Promise<PreviewStatus> {
    const item = this.db.getMediaItem(id, includeDeleted);
    const libraryPath = this.getLibraryPath();
    if (!item || !libraryPath || item.previewCapability !== "native-image") {
      return { state: "fallback", renderer: "thumbnail-fallback", message: "该素材不支持图片预览", pollAfterMs: null };
    }
    const sourceVersion = this.itemSourceVersion(item);
    const cached = tier === "compact"
      ? this.cachedCompactMediaPath(id, "preview", sourceVersion)
      : await this.cachedMediaPath(id, "preview", sourceVersion);
    if (cached) return { state: "ready", renderer: "native", message: "清晰预览已缓存", pollAfterMs: null };
    if (tier === "compact") {
      const standardCached = await this.cachedMediaPath(id, "preview", sourceVersion);
      if (standardCached) {
        return { state: "ready", renderer: "native", message: "清晰预览已缓存", pollAfterMs: null };
      }
    }
    const paths = await this.ensurePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
    if (!paths.original) return { state: "fallback", renderer: "thumbnail-fallback", message: "原文件不存在", pollAfterMs: null };
    const source = await this.verifiedFile(libraryPath, paths.original);
    if (await this.directPreviewSource(source, item.width, item.height, request, tier)) {
      return { state: "ready", renderer: "native", message: null, pollAfterMs: null };
    }
    const jobKey = this.tierJobKey(id, tier);
    if (this.hasRecentPreviewFailure(jobKey, sourceVersion)) {
      return { state: "fallback", renderer: "thumbnail-fallback", message: "清晰预览生成失败，已保留缩略图", pollAfterMs: null };
    }
    this.queuePreview(id, source, sourceVersion, tier);
    return { state: "queued", renderer: "native", message: "正在准备清晰预览", pollAfterMs: 350 };
  }

  async nativePreviewStatus(id: string, includeDeleted = false, tier: MediaTier = "standard"): Promise<PreviewStatus> {
    const item = this.db.getMediaItem(id, includeDeleted);
    if (!item) return { state: "fallback", renderer: "thumbnail-fallback", message: "素材不存在", pollAfterMs: null };
    const sourceVersion = this.itemSourceVersion(item);
    const cached = tier === "compact"
      ? this.cachedCompactMediaPath(id, "preview", sourceVersion)
      : await this.cachedMediaPath(id, "preview", sourceVersion);
    if (cached) return { state: "ready", renderer: "native", message: "清晰预览已缓存", pollAfterMs: null };
    const jobKey = this.tierJobKey(id, tier);
    if (this.pendingPreviewIds.has(jobKey)) return { state: "rendering", renderer: "native", message: "正在生成清晰预览", pollAfterMs: 500 };
    if (this.hasRecentPreviewFailure(jobKey, sourceVersion)) {
      return { state: "fallback", renderer: "thumbnail-fallback", message: "清晰预览生成失败，已保留缩略图", pollAfterMs: null };
    }
    return { state: "idle", renderer: "native", message: null, pollAfterMs: null };
  }

  enqueueWarm(ids: string[], priority = false): number {
    let accepted = 0;
    for (const id of ids) {
      if (!/^[A-Za-z0-9-]{6,64}$/.test(id) || this.warmQueued.has(id) || this.warmQueue.length >= this.warmQueueSize) continue;
      this.warmQueued.add(id);
      if (priority) this.warmQueue.unshift(id);
      else this.warmQueue.push(id);
      accepted += 1;
    }
    this.processWarmQueue();
    return accepted;
  }

  enqueueThumbnailWarm(ids: string[], tier: MediaTier = "standard"): number {
    let accepted = 0;
    for (const id of ids) {
      const queueKey = this.tierJobKey(id, tier);
      if (!/^[A-Za-z0-9-]{6,64}$/.test(id) || this.thumbnailWarmQueued.has(queueKey) || this.thumbnailWarmQueue.length >= this.warmQueueSize) continue;
      this.thumbnailWarmQueued.add(queueKey);
      this.thumbnailWarmQueue.push({ id, tier });
      accepted += 1;
    }
    this.processThumbnailWarmQueue();
    return accepted;
  }

  private processWarmQueue(): void {
    if (!this.canWarm()) {
      const timer = setTimeout(() => this.processWarmQueue(), 1_000);
      timer.unref();
      return;
    }
    while (this.warmRunning < this.warmConcurrency && this.warmQueue.length > 0) {
      const id = this.warmQueue.shift();
      if (!id) break;
      this.warmQueued.delete(id);
      this.warmRunning += 1;
      void this.warm(id).catch(() => undefined).finally(() => {
        this.warmRunning -= 1;
        this.processWarmQueue();
      });
    }
  }

  private processThumbnailWarmQueue(): void {
    if (!this.canWarm()) {
      const timer = setTimeout(() => this.processThumbnailWarmQueue(), 1_000);
      timer.unref();
      return;
    }
    while (this.thumbnailWarmRunning < 2 && this.thumbnailWarmQueue.length > 0) {
      const entry = this.thumbnailWarmQueue.shift();
      if (!entry) break;
      this.thumbnailWarmQueued.delete(this.tierJobKey(entry.id, entry.tier));
      this.thumbnailWarmRunning += 1;
      void this.warmThumbnail(entry.id, entry.tier).catch(() => undefined).finally(() => {
        this.thumbnailWarmRunning -= 1;
        this.processThumbnailWarmQueue();
      });
    }
  }

  private async warm(id: string): Promise<void> {
    const item = this.db.getMediaItem(id);
    const libraryPath = this.getLibraryPath();
    if (!item || !libraryPath || item.previewCapability !== "native-image" || ["gif", "svg"].includes(item.ext)) return;
    if (
      ["jpg", "jpeg", "png", "webp", "avif"].includes(item.ext) &&
      item.size <= LAN_PREVIEW_PASSTHROUGH_MAX_BYTES &&
      Math.max(item.width, item.height) > 0 &&
      Math.max(item.width, item.height) <= this.previewMaxSize
    ) return;
    const paths = await this.ensurePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
    if (!paths.original) return;
    const source = await this.verifiedFile(libraryPath, paths.original);
    await this.previewPath(id, source, this.itemSourceVersion(item));
  }

  private async warmThumbnail(id: string, tier: MediaTier = "standard"): Promise<void> {
    const item = this.db.getMediaItem(id);
    const libraryPath = this.getLibraryPath();
    if (!item || !libraryPath) return;
    const sourceVersion = this.itemSourceVersion(item);
    if (tier === "compact") {
      if (this.cachedCompactMediaPath(id, "thumbnail", sourceVersion)) return;
      const standardCached = await this.cachedMediaPath(id, "thumbnail", sourceVersion);
      if (standardCached) {
        await this.thumbnailPath(id, standardCached, sourceVersion, "compact");
        return;
      }
    } else if (await this.cachedMediaPath(id, "thumbnail", sourceVersion)) {
      return;
    }
    const paths = await this.ensurePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
    const sourceRel = paths.thumbnail ?? (isImageExtension(item.ext) ? paths.original : null);
    if (!sourceRel) return;
    const source = await this.verifiedFile(libraryPath, sourceRel);
    const isEagleThumbnail = paths.thumbnail !== null && sourceRel === paths.thumbnail;
    await this.thumbnailSource(id, source, sourceVersion, isEagleThumbnail, item.width, item.height, tier !== "compact", tier);
  }

  private invalidatePaths(id: string): void {
    this.assetPaths.delete(id);
    this.pathLookups.delete(id);
    this.compactMediaPaths.delete(this.compactCacheKey(id, "thumbnail"));
    this.compactMediaPaths.delete(this.compactCacheKey(id, "preview"));
    this.invalidateMediaPaths(id);

    for (const key of this.verifiedFiles.keys()) {
      if (key.includes(`${id}.info`)) {
        this.verifiedFiles.delete(key);
      }
    }
  }

  invalidatePathCache(itemIds?: string[]): void {
    if (itemIds) {
      for (const id of itemIds) {
        this.invalidatePaths(id);
      }
    } else {
      this.rootPaths.clear();
      this.assetPaths.clear();
      this.pathLookups.clear();
      this.verifiedFiles.clear();
      this.compactMediaPaths.clear();
    }
  }

  private async ensurePaths(
    id: string,
    name: string,
    ext: string,
    knownThumbnail: string | null,
    knownOriginal: string | null,
    libraryPath: string,
  ): Promise<{ thumbnail: string | null; original: string | null }> {
    const cached = this.getCached(this.assetPaths, id);
    if (cached) return cached;
    const pending = this.pathLookups.get(id);
    if (pending) return pending;
    const lookup = this.discoverPaths(id, name, ext, knownThumbnail, knownOriginal, libraryPath);
    this.pathLookups.set(id, lookup);
    try {
      const paths = await lookup;
      this.setCached(this.assetPaths, id, paths, PerformanceConfig.media.pathCacheSize);
      return paths;
    } finally {
      this.pathLookups.delete(id);
    }
  }

  private async discoverPaths(
    id: string,
    name: string,
    ext: string,
    knownThumbnail: string | null,
    knownOriginal: string | null,
    libraryPath: string,
  ): Promise<{ thumbnail: string | null; original: string | null }> {
    if (
      knownOriginal && existsSync(join(libraryPath, knownOriginal)) &&
      (!knownThumbnail || existsSync(join(libraryPath, knownThumbnail)))
    ) {
      return { thumbnail: knownThumbnail, original: knownOriginal };
    }
    const itemDir = join(libraryPath, "images", `${id}.info`);
    const files = await readdir(itemDir, { withFileTypes: true });
    const fileNames = files.filter((entry) => entry.isFile()).map((entry) => entry.name);
    const normalizedExt = ext.toLowerCase().replace(/^\./, "");
    const thumbnailName = fileNames.find((file) => /_thumbnail\.[^.]+$/i.test(file)) ?? null;
    const expectedName = `${name}.${normalizedExt}`.toLowerCase();
    const originalName = fileNames.find((file) => file.toLowerCase() === expectedName)
      ?? fileNames.find((file) => !/_thumbnail\./i.test(file) && extname(file).slice(1).toLowerCase() === normalizedExt)
      ?? null;
    const thumbnail = thumbnailName ? safeRelativePath(libraryPath, join(itemDir, thumbnailName)) : null;
    const original = originalName ? safeRelativePath(libraryPath, join(itemDir, originalName)) : null;
    this.persistPaths(id, thumbnail, original);
    return { thumbnail, original };
  }

  private async verifiedFile(libraryPath: string, relativePath: string): Promise<string> {
    const cacheKey = `${libraryPath}\0${relativePath}`;
    const cached = this.getCached(this.verifiedFiles, cacheKey);
    if (cached) return cached;
    const verified = await resolveInsideRoot(libraryPath, relativePath, await this.realRoot(libraryPath));
    this.setCached(this.verifiedFiles, cacheKey, verified, PerformanceConfig.media.verifiedFileCacheSize);
    return verified;
  }

  private realRoot(path: string) {
    let root = this.rootPaths.get(path);
    if (!root) {
      root = realpath(path).catch(error => {
        this.rootPaths.delete(path);
        throw error;
      });
      this.rootPaths.set(path, root);
    }
    return root;
  }

  private async previewPath(id: string, source: string, sourceMtime: number, tier: MediaTier = "standard"): Promise<string> {
    const isCompact = tier === "compact";
    const directory = isCompact ? join(this.cacheDir, "compact") : this.cacheDir;
    await mkdir(directory, { recursive: true });
    let version = sourceMtime;
    if (!isCompact) {
      const sourceInfo = await stat(source);
      version = Math.max(sourceMtime, Math.floor(sourceInfo.mtimeMs), sourceInfo.size);
    }
    const maxSize = isCompact ? Math.min(this.previewMaxSize, COMPACT_PREVIEW_MAX_SIZE) : this.previewMaxSize;
    const quality = isCompact ? COMPACT_PREVIEW_QUALITY : 82;
    const key = isCompact ? `${id}-${version}-${maxSize}-q${quality}.webp` : `${id}-${version}-${this.previewMaxSize}-q82.webp`;
    const destination = join(directory, key);
    if (!existsSync(destination)) {
      let job = this.previewJobs.get(destination);
      if (!job) {
        job = this.withPreviewTransformSlot(async () => {
          const temporary = `${destination}.${randomUUID()}.tmp`;
          try {
            await sharp(source, { failOn: "none" })
              .rotate()
              .resize({ width: maxSize, height: maxSize, fit: "inside", withoutEnlargement: true })
              .webp({ quality, effort: isCompact ? 2 : 1, smartSubsample: isCompact })
              .toFile(temporary)
              .catch((error: unknown) => {
                if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOSPC") {
                  throw new Error("磁盘空间不足");
                }
                throw error;
              });
            await rename(temporary, destination);
          } finally {
            await rm(temporary, { force: true });
          }
        });
        this.previewJobs.set(destination, job);
      }
      try {
        await job;
      } finally {
        this.previewJobs.delete(destination);
      }
    }
    if (isCompact) {
      this.setCached(this.compactMediaPaths, this.compactCacheKey(id, "preview"), { path: destination, sourceVersion: version }, 20_000);
    } else {
      const relative = safeRelativePath(this.cacheDir, destination);
      if (relative) await this.persistMediaCache(id, "preview", relative, version);
    }
    return destination;
  }

  private async directPreviewSource(
    source: string,
    width: number,
    height: number,
    request: FastifyRequest,
    tier: MediaTier = "standard",
  ): Promise<BrowserRasterMime | null> {
    const maxDimension = Math.max(width, height);
    if (maxDimension <= 0) return null;
    if (tier === "compact") {
      if (maxDimension > Math.min(this.previewMaxSize, COMPACT_PREVIEW_MAX_SIZE)) return null;
      const sourceInfo = await stat(source);
      if (sourceInfo.size > COMPACT_PREVIEW_PASSTHROUGH_MAX_BYTES) return null;
      return this.detectBrowserRasterMime(source);
    }
    const privateNetwork = isPrivateNetworkRequest(request);
    const pixels = Math.max(0, width) * Math.max(0, height);
    if (privateNetwork) {
      if (pixels <= 0 || pixels > LAN_PREVIEW_PASSTHROUGH_MAX_PIXELS) return null;
    } else if (maxDimension > this.previewMaxSize) {
      return null;
    }
    const sourceInfo = await stat(source);
    const maximumBytes = privateNetwork
      ? Math.max(this.previewPassthroughMaxBytes, LAN_PREVIEW_PASSTHROUGH_MAX_BYTES)
      : this.previewPassthroughMaxBytes;
    if (sourceInfo.size > maximumBytes) return null;
    return this.detectBrowserRasterMime(source);
  }

  private queuePreview(id: string, source: string, sourceVersion: number, tier: MediaTier = "standard"): void {
    const jobKey = this.tierJobKey(id, tier);
    if (this.pendingPreviewIds.has(jobKey)) return;
    this.pendingPreviewIds.add(jobKey);
    this.previewFailures.delete(jobKey);
    void this.previewPath(id, source, sourceVersion, tier)
      .catch(() => this.recordPreviewFailure(jobKey, sourceVersion))
      .finally(() => this.pendingPreviewIds.delete(jobKey));
  }

  private hasRecentPreviewFailure(id: string, sourceVersion: number): boolean {
    const failure = this.previewFailures.get(id);
    if (!failure) return false;
    if (failure.sourceVersion !== sourceVersion || Date.now() - failure.failedAt >= PREVIEW_FAILURE_TTL_MS) {
      this.previewFailures.delete(id);
      return false;
    }
    return true;
  }

  private recordPreviewFailure(id: string, sourceVersion: number): void {
    this.previewFailures.delete(id);
    this.previewFailures.set(id, { sourceVersion, failedAt: Date.now() });
    while (this.previewFailures.size > THUMBNAIL_FAILURE_LIMIT) {
      const oldest = this.previewFailures.keys().next().value as string | undefined;
      if (!oldest) break;
      this.previewFailures.delete(oldest);
    }
  }

  private async thumbnailPath(id: string, source: string, sourceMtime: number, tier: MediaTier = "standard", width?: ThumbnailWidth): Promise<string> {
    const isCompact = tier === "compact";
    const directory = width ? join(this.cacheDir, "thumbnails", "sized") : isCompact ? join(this.cacheDir, "thumbnails", "compact") : join(this.cacheDir, "thumbnails");
    await mkdir(directory, { recursive: true });
    let version = sourceMtime;
    if (!isCompact) {
      const sourceInfo = await stat(source);
      version = Math.max(sourceMtime, Math.floor(sourceInfo.mtimeMs), sourceInfo.size);
    }
    const destination = isCompact
      ? join(directory, `${id}-${version}-${width ?? COMPACT_THUMBNAIL_WIDTH}x${width ? thumbnailHeight(width) : COMPACT_THUMBNAIL_HEIGHT}-q${COMPACT_THUMBNAIL_QUALITY}.webp`)
      : join(directory, `${id}-${version}-480x960-q80.webp`);
    let job = this.thumbnailJobs.get(destination);
    if (!job && !existsSync(destination)) {
      job = this.withThumbnailTransformSlot(async () => {
        const temporary = `${destination}.${randomUUID()}.tmp`;
        try {
          await sharp(source, { failOn: "none", animated: false })
            .rotate()
            .resize({
              width: width ?? (isCompact ? COMPACT_THUMBNAIL_WIDTH : 400),
              height: width ? thumbnailHeight(width) : isCompact ? COMPACT_THUMBNAIL_HEIGHT : 640,
              fit: "inside",
              withoutEnlargement: true,
            })
            .webp({
              quality: isCompact ? COMPACT_THUMBNAIL_QUALITY : 65,
              alphaQuality: isCompact ? 65 : 70,
              effort: isCompact ? 2 : 1,
              smartSubsample: true,
            })
            .toFile(temporary)
            .catch((error: unknown) => {
              if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOSPC") {
                throw new Error("磁盘空间不足");
              }
              throw error;
            });
          await rename(temporary, destination);
        } finally {
          await rm(temporary, { force: true });
        }
      });
      this.thumbnailJobs.set(destination, job);
    }
    if (job) {
      try {
        await job;
      } finally {
        this.thumbnailJobs.delete(destination);
      }
    }
    if (width) return destination;
    if (isCompact) {
      this.setCached(this.compactMediaPaths, this.compactCacheKey(id, "thumbnail"), { path: destination, sourceVersion: version }, 20_000);
    } else {
      const relative = safeRelativePath(this.cacheDir, destination);
      if (relative) await this.persistMediaCache(id, "thumbnail", relative, version);
    }
    return destination;
  }

  private async persistMediaCache(
    id: string,
    kind: "thumbnail" | "preview",
    relativePath: string,
    sourceVersion: number,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.writeMediaCache(id, kind, relativePath, sourceVersion);
        return;
      } catch (error) {
        const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
        const delay = MEDIA_CACHE_WRITE_RETRY_DELAYS_MS[attempt];
        if ((code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED") || delay === undefined) throw error;
        // 使用带抖动的延迟，避免多个并发请求同时重试
        await delayWithJitter(delay, 0.3);
      }
    }
  }

  private async thumbnailSource(
    id: string,
    source: string,
    sourceMtime: number,
    isEagleThumbnail: boolean,
    width: number,
    height: number,
    privateNetwork = true,
    tier: MediaTier = "standard",
  ): Promise<ThumbnailSource> {
    const sourceInfo = await stat(source);
    const sourceMime = await this.detectBrowserRasterMime(source);
    const jobKey = this.tierJobKey(id, tier);

    if (tier === "compact") {
      if (sourceMime && sourceInfo.size <= MOBILE_THUMBNAIL_DIRECT_MAX_BYTES) {
        this.thumbnailFailures.delete(jobKey);
        return { state: "ready", path: source, contentType: sourceMime };
      }
      if (sourceMime && (isEagleThumbnail ? sourceInfo.size <= DIRECT_THUMBNAIL_MAX_BYTES : sourceInfo.size <= MOBILE_THUMBNAIL_INLINE_SOURCE_MAX_BYTES)) {
        this.thumbnailFailures.delete(jobKey);
        return { state: "ready", path: await this.thumbnailPath(id, source, sourceMtime, "compact"), contentType: "image/webp" };
      }
      this.queueThumbnail(id, source, sourceMtime, "compact");
      return { state: "pending", pollAfterMs: 750 };
    }

    if (sourceMime && isEagleThumbnail && sourceInfo.size <= DIRECT_THUMBNAIL_MAX_BYTES) {
      this.thumbnailFailures.delete(jobKey);
      const mustCompress = privateNetwork
        ? (sourceInfo.size > COMPACT_THUMBNAIL_MAX_BYTES && sourceMime !== "image/webp" && sourceMime !== "image/avif")
        : sourceInfo.size > COMPACT_THUMBNAIL_MAX_BYTES;
      if (mustCompress) {
        return { state: "ready", path: await this.thumbnailPath(id, source, sourceMtime, "standard"), contentType: "image/webp" };
      }
      return { state: "ready", path: source, contentType: sourceMime };
    }
    const pixels = Math.max(0, width) * Math.max(0, height);
    if (!privateNetwork) {
      if (sourceMime && sourceInfo.size <= COMPACT_THUMBNAIL_MAX_BYTES) {
        this.thumbnailFailures.delete(jobKey);
        return { state: "ready", path: source, contentType: sourceMime };
      }
      if (sourceMime && sourceInfo.size <= MOBILE_THUMBNAIL_INLINE_SOURCE_MAX_BYTES) {
        this.thumbnailFailures.delete(jobKey);
        return { state: "ready", path: await this.thumbnailPath(id, source, sourceMtime, "standard"), contentType: "image/webp" };
      }
      this.queueThumbnail(id, source, sourceMtime, "standard");
      return { state: "pending", pollAfterMs: 750 };
    }
    if (
      sourceMime && !isEagleThumbnail &&
      sourceInfo.size <= DIRECT_ORIGINAL_THUMBNAIL_MAX_BYTES &&
      pixels > 0 && pixels <= DIRECT_ORIGINAL_THUMBNAIL_MAX_PIXELS
    ) {
      this.thumbnailFailures.delete(jobKey);
      return { state: "ready", path: source, contentType: sourceMime };
    }
    this.queueThumbnail(id, source, sourceMtime, "standard");
    return { state: "pending", pollAfterMs: 750 };
  }

  private queueThumbnail(id: string, source: string, sourceMtime: number, tier: MediaTier = "standard"): void {
    const jobKey = this.tierJobKey(id, tier);
    if (this.pendingThumbnailIds.has(jobKey)) return;
    this.pendingThumbnailIds.add(jobKey);
    this.thumbnailFailures.delete(jobKey);
    void this.thumbnailPath(id, source, sourceMtime, tier)
      .catch(() => this.recordThumbnailFailure(jobKey))
      .finally(() => this.pendingThumbnailIds.delete(jobKey));
  }

  private recordThumbnailFailure(id: string): void {
    this.thumbnailFailures.delete(id);
    this.thumbnailFailures.set(id, Date.now());
    while (this.thumbnailFailures.size > THUMBNAIL_FAILURE_LIMIT) {
      const oldest = this.thumbnailFailures.keys().next().value as string | undefined;
      if (!oldest) break;
      this.thumbnailFailures.delete(oldest);
    }
  }

  private async detectBrowserRasterMime(path: string): Promise<BrowserRasterMime | null> {
    const file = await open(path, "r");
    try {
      const header = Buffer.allocUnsafe(32);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      return browserRasterMime(header.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  }

  private async withThumbnailTransformSlot(task: () => Promise<void>): Promise<void> {
    if (this.thumbnailTransformsRunning >= THUMBNAIL_TRANSFORM_CONCURRENCY) {
      await new Promise<void>((resolve) => this.thumbnailTransformWaiters.push(resolve));
    } else {
      this.thumbnailTransformsRunning += 1;
    }

    try {
      await task();
    } finally {
      const next = this.thumbnailTransformWaiters.shift();
      if (next) next();
      else this.thumbnailTransformsRunning -= 1;
    }
  }

  private async withPreviewTransformSlot(task: () => Promise<void>): Promise<void> {
    if (this.previewTransformsRunning >= PREVIEW_TRANSFORM_CONCURRENCY) {
      await new Promise<void>((resolve) => this.previewTransformWaiters.push(resolve));
    } else {
      this.previewTransformsRunning += 1;
    }

    try {
      await task();
    } finally {
      const next = this.previewTransformWaiters.shift();
      if (next) next();
      else this.previewTransformsRunning -= 1;
    }
  }

  async backfillCacheIndex(): Promise<void> {
    if (this.db.getMeta("media_cache_index_version") === "1") return;
    await mkdir(this.cacheDir, { recursive: true });
    const scan = async (directory: string, kind: "thumbnail" | "preview"): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".webp")) continue;
        const match = kind === "preview"
          ? /^([A-Za-z0-9-]{6,64})-(\d+)-\d+(?:-q\d+)?\.webp$/i.exec(entry.name)
          : /^([A-Za-z0-9-]{6,64})-(\d+)-480x960-q\d+\.webp$/i.exec(entry.name);
        if (!match) continue;
        const path = join(directory, entry.name);
        const relative = safeRelativePath(this.cacheDir, path);
        if (relative) this.db.upsertMediaCache(match[1], kind, relative, Number(match[2]));
      }
    };
    await scan(this.cacheDir, "preview");
    await scan(join(this.cacheDir, "thumbnails"), "thumbnail");
    this.db.setMeta("media_cache_index_version", "1");
  }

  private tierJobKey(id: string, tier: MediaTier): string {
    return tier === "compact" ? `${id}:compact` : id;
  }

  private compactCacheKey(id: string, kind: "thumbnail" | "preview"): string {
    return `${id}:${kind}`;
  }

  private cachedCompactMediaPath(id: string, kind: "thumbnail" | "preview", minimumSourceVersion = 0): string | null {
    const key = this.compactCacheKey(id, kind);
    const cached = this.getCached(this.compactMediaPaths, key);
    if (cached && cached.sourceVersion >= minimumSourceVersion && existsSync(cached.path)) {
      return cached.path;
    }
    if (minimumSourceVersion > 0) {
      const deterministic = kind === "thumbnail"
        ? join(this.cacheDir, "thumbnails", "compact", `${id}-${minimumSourceVersion}-${COMPACT_THUMBNAIL_WIDTH}x${COMPACT_THUMBNAIL_HEIGHT}-q${COMPACT_THUMBNAIL_QUALITY}.webp`)
        : join(this.cacheDir, "compact", `${id}-${minimumSourceVersion}-${Math.min(this.previewMaxSize, COMPACT_PREVIEW_MAX_SIZE)}-q${COMPACT_PREVIEW_QUALITY}.webp`);
      if (existsSync(deterministic)) {
        this.setCached(this.compactMediaPaths, key, { path: deterministic, sourceVersion: minimumSourceVersion }, 20_000);
        return deterministic;
      }
    }
    return null;
  }

  private async cachedMediaPath(id: string, kind: "thumbnail" | "preview", minimumSourceVersion = 0): Promise<string | null> {
    const entry = this.db.getMediaCache(id, kind);
    if (!entry || entry.sourceVersion < minimumSourceVersion) return null;
    try {
      return await resolveInsideRoot(this.cacheDir, entry.relativePath, await this.realRoot(this.cacheDir));
    } catch {
      return null;
    }
  }

  private itemSourceVersion(item: { size: number; mtime: number; modificationTime: number }): number {
    return Math.max(0, item.size, item.mtime, item.modificationTime);
  }

  private async sendFile(path: string, contentType: string, request: FastifyRequest, reply: FastifyReply, allowRange: boolean, download = false, cdnMaxAgeSeconds?: number): Promise<void> {
    const info = await stat(path);
    reply.header("Content-Type", contentType);
    reply.header("Cache-Control", "private, max-age=31536000, immutable");
    if (cdnMaxAgeSeconds && cdnMaxAgeSeconds > 0) {
      reply.header("Cloudflare-CDN-Cache-Control", `public, max-age=${Math.floor(cdnMaxAgeSeconds)}`);
    }
    reply.header("ETag", `W/"${info.size}-${Math.floor(info.mtimeMs)}"`);
    reply.header("X-Content-Type-Options", "nosniff");
    if (contentType === "image/svg+xml") reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    if (request.headers["if-none-match"] === reply.getHeader("ETag")) {
      reply.code(304).send();
      return;
    }

    const range = allowRange ? request.headers.range : undefined;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        reply.code(416).header("Content-Range", `bytes */${info.size}`).send();
        return;
      }
      const suffix = !match[1];
      const start = suffix ? Math.max(0, info.size - Number(match[2])) : Number(match[1]);
      const end = !suffix && match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= info.size) {
        reply.code(416).header("Content-Range", `bytes */${info.size}`).send();
        return;
      }
      reply.code(206);
      reply.header("Accept-Ranges", "bytes");
      reply.header("Content-Range", `bytes ${start}-${end}/${info.size}`);
      reply.header("Content-Length", end - start + 1);
      await reply.send(createReadStream(path, { start, end }));
      return;
    }
    reply.header("Content-Length", info.size);
    reply.header("Content-Disposition", `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(basename(path))}`);
    await reply.send(createReadStream(path));
  }

  private getCached<K, V>(cache: Map<K, V>, key: K): V | undefined {
    const value = cache.get(key);
    if (value === undefined) {
      // 追踪缓存未命中
      if (cache === this.assetPaths) {
        this.pathCacheMisses++;
      } else if (cache === this.verifiedFiles) {
        this.verifiedFilesMisses++;
      }
      return undefined;
    }

    // 追踪缓存命中
    if (cache === this.assetPaths) {
      this.pathCacheHits++;
    } else if (cache === this.verifiedFiles) {
      this.verifiedFilesHits++;
    }

    cache.delete(key);
    cache.set(key, value);
    return value;
  }

  private setCached<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /**
   * 获取缓存统计信息
   */
  getCacheStats() {
    return {
      assetPaths: {
        size: this.assetPaths.size,
        limit: PerformanceConfig.media.pathCacheSize,
        hitRate: this.pathCacheHitRate,
        hits: this.pathCacheHits,
        misses: this.pathCacheMisses,
      },
      verifiedFiles: {
        size: this.verifiedFiles.size,
        limit: PerformanceConfig.media.verifiedFileCacheSize,
        hitRate: this.verifiedFilesHitRate,
        hits: this.verifiedFilesHits,
        misses: this.verifiedFilesMisses,
      },
      thumbnailWarmQueued: { size: this.thumbnailWarmQueued.size },
      transforms: {
        thumbnailJobs: this.thumbnailJobs.size,
        previewJobs: this.previewJobs.size,
        thumbnailConcurrency: PerformanceConfig.media.thumbnailConcurrency,
        previewConcurrency: PerformanceConfig.media.previewConcurrency,
      },
    };
  }

  private pathCacheHits = 0;
  private pathCacheMisses = 0;
  private verifiedFilesHits = 0;
  private verifiedFilesMisses = 0;

  private get pathCacheHitRate(): number {
    const total = this.pathCacheHits + this.pathCacheMisses;
    return total > 0 ? this.pathCacheHits / total : 0;
  }

  private get verifiedFilesHitRate(): number {
    const total = this.verifiedFilesHits + this.verifiedFilesMisses;
    return total > 0 ? this.verifiedFilesHits / total : 0;
  }
}
