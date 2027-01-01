import { registerAnnotationWrites } from "./workspace-routes.js";
import { registerVaultWorkspaceRoutes } from "./vault-workspace-routes.js";
import {
  parseFollowing, parseXFollowing,
  isRecord,
  CreatorInputError,
  InsufficientStorageError,
  MissingImportFolderError,
} from "./vault/index.js";
import { parseStoredPalettes } from "./lib/color.js";
import { CreatorAvatarService, type AvatarTransport } from "./creator-avatars.js";
import { isAvatarSite } from "./avatar-sites.js";
import { PublicationBackfill } from "./publication-backfill.js";
import { CreatorSync } from "./creator-sync.js";
import { checkRemoteBatch, lookupArtists, lookupHomepageProfile, matchHomepage } from "./creator-lookup.js";
import { galleryDiagnostics, pixivFollowing, xFollowing, candidateImages, type GalleryTransport } from "./creator-gallery.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { ConfirmedFailure, registerLinkQueue } from "./link-queue.js";
import { registerNotes } from "./notes.js";
import { registerOnlineGalleryRoutes } from "./online-gallery.js";
import { readSourceUrl, registerCollectRoutes } from "./collect-routes.js";
import { validateImportPath } from "./import-service.js";
import { validEdit, parseSourceProvenance, decodeProvenance } from "./source-provenance.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getAutostartStatus, isLocalAutostartRequest, resolveProjectRoot, setAutostartEnabled } from "./autostart.js";
import { AccessSettingsStore, type AccessFallbackEnv } from "./access-settings.js";
import { registerAccessRoutes, type AccessFolderOption } from "./access-routes.js";
import { registerRemoteAccessRoutes } from "./remote-access.js";
import { registerSetupCenterRoutes } from "./setup-center.js";
import { createShareToken, hashSharePassword, hashShareToken, verifySharePassword } from "./lib/auth.js";
import { AuthService } from "./lib/auth-service.js";
import type { PersistentSession } from "./lib/session-store.js";
import { createMediaAccess, readMediaAccess } from "./lib/media-access.js";
import { RevisionJsonCache, sendCachedJson } from "./lib/http-cache.js";
import type { LibraryEngineManager } from "./library-engine-manager.js";
import { compareLibraryIdentity, type LibraryProfileStore } from "./library-profiles.js";
import { classifyMediaType, isRenderedPreview, previewCapabilityFor } from "./media-types.js";
import { parseTrashDeletion, parseTrashItemIds, trashBatchJob, TrashJobManager, MAX_TRASH_JOB_ITEMS } from "./trash-job-manager.js";
import { registerVaultRoutes } from "./vault-routes.js";
import { SimilarityCleanupService } from "./similarity-cleanup.js";
import { registerSimilarityRoutes } from "./similarity-routes.js";
import { PhashPrecomputeService } from "./phash-precompute.js";
import { vaultPhashPrecomputeSource, vaultSimilarityKey, vaultSimilaritySource } from "./vault-similarity.js";
import type {
  RgbTuple,
  VaultApplicationService,
  VaultAssetSummary,
  VaultHealthSnapshot,
  VaultSearchQuery,
} from "./vault/index.js";

export interface VaultServerConfig {
  galleryTransport?: GalleryTransport;
  avatarTransport?: AvatarTransport;
  adminPassword: string;
  guestPassword: string;
  guestFolderName?: string;
  sessionSecret: string;
  sessionTtlSeconds: number;
  secureCookies: boolean;
  eagleApiUrl: string;
  isHttpIdle?: () => boolean;
  port?: number;
  host?: string;
  allowLanHttp?: boolean;
  publicUrl?: string;
  envPath?: string;
  mediaCdnCache?: boolean;
  mediaTokenWindowSeconds?: number;
  authService: AuthService;
  getAuthSession(request: FastifyRequest): PersistentSession | null;
  setAuthCookie(reply: FastifyReply, issued: ReturnType<AuthService["issue"]>): void;
  /** Optional hook invoked after Safe Eject + active profile persistence on switch (defaults to process.exit(75) in production) */
  onScheduleRestart?: () => void;
}

import type { ShareTargetKind } from "./vault/index.js";

function targetKindOf(row: Record<string, unknown>): ShareTargetKind {
  const kind = row.target_kind;
  if (kind === "folder" || kind === "file" || kind === "creator") return kind;
  throw new Error("未知的分享对象类型");
}

function scopedQuery(kind: ShareTargetKind | undefined, id: string | null, folderUid?: string) {
  if (kind === "file" || kind === "creator") {
    if (!id) throw new Error("缺少分享对象");
    return kind === "file" ? { assetUid: id, folderUid: undefined } : { creatorIds: [id], folderUid: undefined };
  }
  if (id && folderUid) return { folderUid, folderRootUid: id };
  return id ? { folderUid: id, includeSubfolders: true } : {};
}

interface VaultAccessContext {
  targetKind?: ShareTargetKind;
  kind: "admin" | "guest" | "share";
  role: "admin" | "guest" | "share";
  rootFolderUid: string | null;
  allowOriginalDownload: boolean;
  guestUnauthorized?: boolean;
  shareId?: string;
  shareName?: string;
  expiresAt?: number | null;
  sessionVersion?: number;
}

interface FolderRow {
  id: number;
  uid: string;
  name: string;
  parent_id: number | null;
  depth: number;
  order_index: number;
  full_path: string;
  cover_asset_uid: string | null;
  cover_item_uid: string | null;
  direct_count: number;
  updated_at: number;
}

interface HierarchicalFolderNode {
  id: string;
  name: string;
  parentId: string | null;
  path: string;
  itemCount: number;
  totalCount: number;
  coverId?: string;
  coverItemId?: string;
  children: HierarchicalFolderNode[];
}

function buildFolderHierarchy(rows: FolderRow[]): HierarchicalFolderNode[] {
  const uidById = new Map<number, string>();
  for (const r of rows) uidById.set(r.id, r.uid);

  const nodeMap = new Map<number, HierarchicalFolderNode>();
  for (const r of rows) {
    nodeMap.set(r.id, {
      id: r.uid,
      name: r.name,
      parentId: r.parent_id !== null ? (uidById.get(r.parent_id) ?? null) : null,
      path: r.full_path,
      itemCount: r.direct_count,
      totalCount: r.direct_count,
      coverId: r.cover_asset_uid ?? undefined,
      coverItemId: r.cover_item_uid ?? undefined,
      children: [],
    });
  }

  const roots: HierarchicalFolderNode[] = [];
  for (const r of rows) {
    const node = nodeMap.get(r.id)!;
    if (r.parent_id !== null && nodeMap.has(r.parent_id)) {
      nodeMap.get(r.parent_id)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const rollup = (node: HierarchicalFolderNode): number => {
    let sum = node.itemCount;
    for (const child of node.children) sum += rollup(child);
    node.totalCount = sum;
    return sum;
  };
  for (const root of roots) rollup(root);
  return roots;
}

function computeAspectRatio(width: number, height: number): number {
  if (width > 0 && height > 0) return Number((width / height).toFixed(4));
  return 1;
}

function mapVaultSummaryToApiItem(row: VaultAssetSummary,admin:boolean) {
  const rating = Math.max(0, Math.min(5, Math.trunc(Number(row.star ?? 0))));
  const ext = String(row.ext ?? "");
  return {
    id: row.uid,
    favorite:admin?row.favorite:undefined,
    work: row.work_id ? { id: row.work_id, pages: row.pages } : undefined,
    name: row.name,
    ext,
    size: Number(row.size ?? 0),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
    aspectRatio: computeAspectRatio(Number(row.width ?? 0), Number(row.height ?? 0)),
    btime: Number(row.btime ?? 0),
    annotationCount: Number(row.annotation_count ?? 0),
    modificationTime: Number(row.modification_time ?? 0),
    palette: row.palette_primary_css ?? null,
    star: rating > 0,
    rating,
    mediaType: classifyMediaType(ext),
    previewCapability: previewCapabilityFor(ext),
    isDeleted: row.is_deleted === 1,
  };
}

function mapVaultDetailToApiItem(detail: Record<string, unknown>, admin = true) {
  const uid = String(detail.uid ?? "");
  const ext = String(detail.ext ?? "");
  const width = Number(detail.width ?? 0);
  const height = Number(detail.height ?? 0);
  const rating = Math.max(0, Math.min(5, Math.trunc(Number(detail.star ?? 0))));
  const folderIds = Array.isArray(detail.folders) ? detail.folders.map(String) : [];
  const folderPaths = Array.isArray(detail.folderPaths) ? detail.folderPaths.map(String) : folderIds;
  const rawSourceUrl = typeof detail.source_url === "string" ? detail.source_url : "";
  return {
    id: uid,
    name: String(detail.name ?? ""),
    ext,
    size: Number(detail.size ?? 0),
    width,
    height,
    aspectRatio: computeAspectRatio(width, height),
    btime: Number(detail.btime ?? 0),
    mtime: Number(detail.mtime ?? 0),
    modificationTime: Number(detail.modification_time ?? 0),
    isDeleted: Number(detail.is_deleted ?? 0) === 1,
    tags: Array.isArray(detail.tags) ? detail.tags.map(String) : [],
    folders: folderPaths,
    folderIds,
    annotation: typeof detail.annotation === "string" ? detail.annotation : "",
    artists: admin && Array.isArray(detail.artists) ? detail.artists : undefined,
    colors: parseStoredPalettes(detail.palettes_json, detail.palette_primary_css).slice(0, 5)
      .map(({ color }) => "#" + color.map(channel => channel.toString(16).padStart(2, "0")).join("")),
    sourceKeys: admin && Array.isArray(detail.sourceKeys) ? detail.sourceKeys.map(String) : undefined,
    sourceUrl: /^https?:\/\//i.test(rawSourceUrl) ? rawSourceUrl : "",
    importedAt: Number(detail.created_at ?? 0),
    provenance: admin ? decodeProvenance(detail.provenance_json) : undefined,
    palette: typeof detail.palette_primary_css === "string" ? detail.palette_primary_css : null,
    star: rating > 0,
    rating,
    mediaType: classifyMediaType(ext),
    previewCapability: previewCapabilityFor(ext),
  };
}

function parseRgbParam(raw?: string): RgbTuple | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(trimmed)) {
    const hex = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  }
  const parts = trimmed.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return undefined;
  return [Math.round(parts[0]), Math.round(parts[1]), Math.round(parts[2])];
}

const SEARCH_FIELDS = [
  { label: "tag:", insertText: "tag:" },
  { label: "ext:", insertText: "ext:" },
  { label: "type:", insertText: "type:" },
  { label: "star:", insertText: "star:" },
  { label: "folder:", insertText: "folder:" },
];

/**
 * Complete Vault-V1 Business Data-Plane + Control-Plane HTTP Server Registration.
 * Boots cleanly WITHOUT opening legacy ViewerDatabase, EagleIndexer, or MediaService,
 * while staying 100% contract-aligned with the existing React client (`src/client/types.ts` & `src/client/api.ts`).
 */
export function registerVaultHttpServer(
  app: FastifyInstance,
  libraryProfiles: LibraryProfileStore,
  engineManager: LibraryEngineManager,
  cfg: VaultServerConfig,
): void {
  const trashJobs = new TrashJobManager();
  const startupProfile = engineManager.getActiveProfile();
  const getStartupVault = () =>
    engineManager.getActiveProfile().id === startupProfile.id ? engineManager.getVaultService() : null;
  const similarity = new SimilarityCleanupService(
    () => {
      const vault = getStartupVault();
      return vault ? vaultSimilaritySource(vault) : null;
    },
    join(libraryProfiles.storagePaths(startupProfile).backupDir, "..", "similarity-cleanup.json"),
    () => {
      const vault = getStartupVault();
      return vault ? vaultSimilarityKey(vault) : null;
    },
  );
  const phashPrecompute = new PhashPrecomputeService(
    () => {
      const vault = getStartupVault();
      return vault ? vaultPhashPrecomputeSource(vault) : null;
    },
    () => {
      if (!cfg.isHttpIdle?.() || similarity.isRunning()) return false;
      const health = getStartupVault()?.getHealth();
      const vault = getStartupVault();
      return (
        health?.lifecycleState === "RUNNING" &&
        health.walState === "NORMAL" &&
        vault?.isIdleForBackgroundWork() === true
      );
    },
    (error) => app.log.warn({ err: error }, "Idle pHash precompute failed"),
  );
  // Build in idle time. Coalesce edits and back off on a full or unavailable cache disk.
  let nextRefresh = 0;
  let observedRevision: string | undefined;
  let idleSince = Date.now();
  let nextPrune = Date.now() + 600_000;
  let refreshing = false;
  const statsTimer = setInterval(async () => {
    if (refreshing) return;
    const vault = getStartupVault();
    if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return;
    const revision = vault.getTreeRevision();
    if (revision !== observedRevision) {
      observedRevision = revision;
      idleSince = Date.now();
      nextRefresh = Math.min(nextRefresh, idleSince + 90_000);
    }
    if ((cfg.isHttpIdle && !cfg.isHttpIdle()) || !vault.isIdleForBackgroundWork() || similarity.isRunning()) return;
    refreshing = true;
    try {
      if (Date.now() >= nextPrune) {
        nextPrune = Date.now() + 600_000;
        await vault.pruneColorTombstones();
      }
      if (Date.now() >= nextRefresh && Date.now() - idleSince >= 90_000) try {
        const result = await vault.refreshQueryIndex();
        nextRefresh = Date.now() + (result === "stale" ? 120_000 : 600_000);
      } catch (error) {
        nextRefresh = Date.now() + 300_000;
        app.log.warn({ err: error }, "Vault query index unavailable, using original database");
      }
      if (vault.getHealth().lifecycleState === "RUNNING" && !vault.getCachedStats()) await vault.countStats();
    } catch (error) {
      app.log.warn({ err: error }, "Vault statistics backfill deferred");
    } finally {
      refreshing = false;
    }
  }, 5_000);
  statsTimer.unref();
  phashPrecompute.start();
  app.addHook("onReady", () => similarity.load());
  app.addHook("onClose", async () => {
    clearInterval(statsTimer);
    await phashPrecompute.stop();
    await trashJobs.stopAndDrain();
    await similarity.waitForRun().catch(() => {});
  });

  const accessStore = new AccessSettingsStore(engineManager.dataDir);
  const accessFallback = (): AccessFallbackEnv => ({
    adminPassword: cfg.adminPassword,
    guestPassword: cfg.guestPassword,
    guestFolderName: cfg.guestFolderName,
  });
  const libraryJsonCache = new RevisionJsonCache(16);
  const creatorsJsonCache = new RevisionJsonCache(8);
  let suggestionTagsCache: { key: string; tags: Array<{ name: string; lower: string; count: number }> } | null = null;
  let guestFolderCache: { key: string; folder: { id: string; name: string; path: string } | null } | null = null;
  let guestFolderLoading: {
    key: string;
    promise: Promise<{ id: string; name: string; path: string } | null>;
  } | null = null;
  const resolveVaultGuestFolder = async (
    vault: VaultApplicationService,
    profileId: string,
  ): Promise<{ id: string; name: string; path: string } | null> => {
    const policy = accessStore.getGuestPolicy(profileId, accessFallback());
    const health = vault.getHealth();
    const cacheKey = `${health.vaultId ?? ""}:${health.mountGeneration}:${profileId}:${vault.getFolderStructureRevision()}:${policy.configuredFolderId ?? ""}:${policy.hasCustomFile ? "1" : "0"}:${cfg.guestFolderName ?? ""}`;
    if (guestFolderCache?.key === cacheKey) return guestFolderCache.folder;
    if (guestFolderLoading?.key === cacheKey) return guestFolderLoading.promise;
    const promise = vault
      .getFolderTree("structure")
      .then((rows) => {
        const typedRows = rows as unknown as FolderRow[];
        let folder: { id: string; name: string; path: string } | null = null;
        if (policy.configuredFolderId) {
          const hit = typedRows.find((r) => r.uid === policy.configuredFolderId);
          folder = hit ? { id: hit.uid, name: hit.name, path: hit.full_path } : null;
        } else if (!policy.hasCustomFile && cfg.guestFolderName) {
          const match = typedRows.find((r) => r.name === cfg.guestFolderName);
          folder = match ? { id: match.uid, name: match.name, path: match.full_path } : null;
        }
        guestFolderCache = { key: cacheKey, folder };
        return folder;
      })
      .catch(() => null)
      .finally(() => {
        if (guestFolderLoading?.promise === promise) guestFolderLoading = null;
      });
    guestFolderLoading = { key: cacheKey, promise };
    return promise;
  };
  const flattenVaultFolders = (nodes: HierarchicalFolderNode[], depth = 0): AccessFolderOption[] =>
    nodes.flatMap((n) => [
      { id: n.id, name: n.name, path: n.path, depth },
      ...flattenVaultFolders(n.children, depth + 1),
    ]);
  const formatVaultShare = (share: Record<string, unknown>) => {
    const revokedAt = share.revoked_at !== null && share.revoked_at !== undefined ? Number(share.revoked_at) : null;
    const expiresAt = share.expires_at !== null && share.expires_at !== undefined ? Number(share.expires_at) : null;
    const rootFolderPath = typeof share.root_folder_path === "string" && share.root_folder_path ? share.root_folder_path : null;
    const status: "active" | "expired" | "revoked" | "missing-folder" =
      revokedAt || String(share.status) === "revoked"
        ? "revoked"
        : expiresAt !== null && expiresAt <= Date.now()
          ? "expired"
          : !rootFolderPath
            ? "missing-folder"
            : "active";
    return {
      id: String(share.id),
      name: String(share.name ?? ""),
      targetKind: targetKindOf(share),
      rootFolderId: String(share.root_folder_uid ?? ""),
      rootFolderPath,
      allowOriginalDownload: Number(share.allow_original_download) === 1,
      createdAt: Number(share.created_at ?? 0),
      updatedAt: Number(share.updated_at ?? 0),
      expiresAt,
      revokedAt,
      lastAccessedAt: share.last_accessed_at !== null && share.last_accessed_at !== undefined ? Number(share.last_accessed_at) : null,
      accessCount: Number(share.access_count ?? 0),
      passwordProtected: Boolean(share.password_hash),
      status,
    };
  };
  const buildShareUrl = (request: FastifyRequest, token: string): string => {
    const base = cfg.publicUrl || `${request.protocol}://${request.headers.host ?? `127.0.0.1:${cfg.port ?? 4177}`}`;
    return `${base.replace(/\/$/, "")}/share/${token}`;
  };

  const resolveAccess = async (request: FastifyRequest): Promise<VaultAccessContext | null> => {
    const session = cfg.getAuthSession(request);
    if (!session) return null;
    if (session.role === "admin") {
      return { kind: "admin", role: "admin", rootFolderUid: null, allowOriginalDownload: true };
    }
    if (session.role === "guest") {
      const profileId = engineManager.getActiveProfile().id;
      const policy = accessStore.getGuestPolicy(profileId, accessFallback());
      if (!policy.enabled) return null;
      const vault = engineManager.getVaultService();
      const folder = vault && vault.getHealth().lifecycleState === "RUNNING"
        ? await resolveVaultGuestFolder(vault, profileId)
        : null;
      if (!folder) {
        return {
          kind: "guest",
          role: "guest",
          rootFolderUid: null,
          allowOriginalDownload: false,
          guestUnauthorized: true,
        };
      }
      return {
        kind: "guest",
        role: "guest",
        rootFolderUid: folder.id,
        allowOriginalDownload: policy.allowOriginalDownload,
        expiresAt: policy.expiresAt,
      };
    }
    if (session.role === "share" && session.shareId && session.sessionVersion) {
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return null;
      const share = await vault.getShareById(session.shareId).catch(() => undefined);
      if (!share || String(share.status) !== "active" || share.revoked_at) return null;
      if (share.expires_at !== null && share.expires_at !== undefined && Number(share.expires_at) <= Date.now()) {
        return null;
      }
      if (Number(share.session_version) !== session.sessionVersion) {
        return null;
      }
      return {
        kind: "share",
        role: "share",
        targetKind: targetKindOf(share),
        rootFolderUid: String(share.root_folder_uid),
        allowOriginalDownload: Number(share.allow_original_download) === 1,
        shareId: String(share.id),
        shareName: String(share.name ?? ""),
        expiresAt: share.expires_at !== null && share.expires_at !== undefined ? Number(share.expires_at) : null,
        sessionVersion: Number(share.session_version ?? 1),
      };
    }
    return null;
  };

  const mediaScopeFor = (access: VaultAccessContext): string => {
    if (access.kind === "admin") return "admin";
    if (access.kind === "share") return `share:${access.shareId ?? ""}:${access.sessionVersion ?? 1}`;
    return `guest:${access.rootFolderUid ?? ""}:${access.allowOriginalDownload ? "1" : "0"}`;
  };

  const mediaAccessFor = (access: VaultAccessContext): { token: string; expiresAt: number } | null => {
    if (!cfg.mediaCdnCache || access.guestUnauthorized) return null;
    return createMediaAccess(mediaScopeFor(access), cfg.sessionSecret, cfg.mediaTokenWindowSeconds ?? 3600);
  };

  const resolveSignedMediaAccess = async (token: string | undefined): Promise<VaultAccessContext | null> => {
    if (!cfg.mediaCdnCache || !token) return null;
    const verified = readMediaAccess(token, cfg.sessionSecret);
    if (!verified) return null;
    if (verified.scope === "admin") {
      return { kind: "admin", role: "admin", rootFolderUid: null, allowOriginalDownload: true };
    }
    if (verified.scope.startsWith("guest:")) {
      const [, folderUid, allowFlag] = verified.scope.split(":");
      const profileId = engineManager.getActiveProfile().id;
      const policy = accessStore.getGuestPolicy(profileId, accessFallback());
      if (!policy.enabled) return null;
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return null;
      const folder = await resolveVaultGuestFolder(vault, profileId);
      if (!folder || folder.id !== folderUid) return null;
      if ((policy.allowOriginalDownload ? "1" : "0") !== allowFlag) return null;
      return {
        kind: "guest",
        role: "guest",
        rootFolderUid: folder.id,
        allowOriginalDownload: policy.allowOriginalDownload,
        expiresAt: policy.expiresAt,
      };
    }
    if (verified.scope.startsWith("share:")) {
      const [, shareId, versionText] = verified.scope.split(":");
      const version = Number(versionText);
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return null;
      const share = await vault.getShareById(shareId).catch(() => undefined);
      if (!share || String(share.status) !== "active" || share.revoked_at) return null;
      if (share.expires_at !== null && share.expires_at !== undefined && Number(share.expires_at) <= Date.now()) {
        return null;
      }
      if (Number(share.session_version) !== version) return null;
      return {
        kind: "share",
        role: "share",
        targetKind: targetKindOf(share),
        rootFolderUid: String(share.root_folder_uid),
        allowOriginalDownload: Number(share.allow_original_download) === 1,
        shareId: String(share.id),
        sessionVersion: version,
      };
    }
    return null;
  };

  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (request.method !== "GET" && request.headers["x-raven-admin"] !== "1") {
      await reply.code(403).send({ error: "需要管理员请求头" });
      return false;
    }
    const access = await resolveAccess(request);
    if (!access || access.role !== "admin") {
      await reply.code(401).send({ error: "需要管理员登录" });
      return false;
    }
    return true;
  };

  registerSimilarityRoutes(app, requireAdmin, similarity);

  app.post<{ Body: { runId: string; groups: { id: string; keep: string; copies: string[]; excludedTags: string[] }[] } }>(
    "/api/admin/similarity/merge", async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      const vault = getStartupVault();
      const result = similarity.getLastResult();
      const body = request.body;
      if (!vault || !result || similarity.isRunning() || result.mode !== "manual" ||
          result.runId !== body?.runId || similarity.getProgress().status !== "completed")
        return reply.code(409).send({ error: "筛查结果已失效，请重新筛查" });
      const invalid = () => reply.code(400).send({ error: "合并选择无效，请检查重复分组和已评分图片" });
      if (!Array.isArray(body.groups) || !body.groups.length) return invalid();
      const available = new Map(result.groups.map(group => [group.id, group]));
      const used = new Set<string>();
      const plans = [];
      for (const choice of body.groups) {
        const group = available.get(choice?.id);
        if (!group || !Array.isArray(choice.copies) || !choice.copies.length ||
            !Array.isArray(choice.excludedTags) || !choice.excludedTags.every(tag => typeof tag === "string")) return invalid();
        available.delete(group.id);
        const members = new Map(group.items.map(item => [item.id, item]));
        const keep = members.get(choice.keep);
        if (!keep || used.has(keep.id)) return invalid();
        used.add(keep.id);
        const copies = [];
        for (const id of choice.copies) {
          const item = members.get(id);
          if (!item || item.rating > 0 || used.has(id)) return invalid();
          used.add(id);
          copies.push(item);
        }
        plans.push({ keep, copies, excludedTags: choice.excludedTags });
      }
      if (used.size > 500) return reply.code(400).send({ error: "每批最多处理 500 张，请减少勾选组数" });
      const release = vault.acquireSimilarityScan();
      if (!release) return reply.code(409).send({ error: "当前库不可用" });
      try {
        const merged = await vault.mergeSimilarAssets(plans);
        similarity.removeMergedGroups(result, used);
        return merged;
      } finally { release(); }
    },
  );

  const requireRunningVault = async (
    reply: FastifyReply,
    expectedProfile?: string,
  ): Promise<VaultApplicationService | null> => {
    if (expectedProfile !== undefined && expectedProfile !== engineManager.getActiveProfile().id) {
      await reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
      return null;
    }
    const vault = engineManager.getVaultService();
    if (!vault || vault.getHealth().lifecycleState !== "RUNNING") {
      await reply.code(503).send({
        error: engineManager.getLastMountError()
          ? `Vault-V1 挂载失败：${engineManager.getLastMountError()}`
          : "Vault-V1 当前未处于运行态（请检查挂载或重新挂载）",
      });
      return null;
    }
    return vault;
  };

  let lastSync: { revision: string; at: number } | undefined;
  const buildVaultIndexStatus = (
    vaultHealth: VaultHealthSnapshot | null,
    stats: { total: number; trash: number; blobs: number; contentRevision: string } | null,
    mountError: string | null,
  ) => {
    const active = engineManager.getActiveProfile();
    const isRunning = vaultHealth?.lifecycleState === "RUNNING";
    const now = Date.now();
    // Health polls must not trigger another folder-tree read for unchanged content.
    if (isRunning && stats && stats.contentRevision !== lastSync?.revision) {
      lastSync = { revision: stats.contentRevision, at: now };
    }
    const indexed = stats?.total ?? 0;
    const blobs = stats?.blobs ?? 0;
    return {
      phase: isRunning ? ("ready" as const) : mountError ? ("error" as const) : ("degraded" as const),
      indexed,
      expected: indexed,
      message: isRunning
        ? "Vault-V1 原生引擎运行中"
        : mountError
          ? `Vault-V1 挂载失败：${mountError}`
          : "Vault-V1 当前未挂载",
      lastSyncAt: isRunning ? (lastSync?.at ?? null) : null,
      eagleConnected: false,
      source: {
        state: isRunning ? ("online" as const) : ("degraded" as const),
        profileId: active.id,
        filesystemAvailable: Boolean(active.path && existsSync(active.path)),
        eagleApiAvailable: false,
        apiAccelerationActive: false,
        pathSource: active.pathSource,
        lastSuccessfulReadAt: isRunning ? now : null,
        error: mountError,
      },
      operation: "idle" as const,
      operationStartedAt: null,
      processed: indexed,
      total: indexed,
      itemsPerSecond: 0,
      palette: {
        state: isRunning ? ("ready" as const) : ("idle" as const),
        processed: blobs,
        total: blobs,
        itemsPerSecond: 0,
        lastUpdatedAt: isRunning ? now : null,
        error: null,
      },
      metadata: {
        state: isRunning ? ("ready" as const) : ("idle" as const),
        processed: indexed,
        total: indexed,
        itemsPerSecond: 0,
        lastUpdatedAt: isRunning ? now : null,
        error: null,
      },
      verification: {
        state: "idle" as const,
        checked: 0,
        total: 0,
        missingFiles: 0,
        damagedThumbnails: 0,
        itemsPerSecond: 0,
        startedAt: null,
        lastRunAt: null,
        error: null,
      },
      reconciliation: {
        state: "idle" as const,
        scannedDirectories: 0,
        databaseItems: indexed,
        restoredItems: 0,
        importedItems: 0,
        deletedItems: 0,
        invalidMetadata: 0,
        startedAt: null,
        lastRunAt: null,
        error: null,
      },
      recovery: {
        state: "idle" as const,
        attempts: 0,
        retryAt: null,
        lastError: mountError,
      },
    };
  };

  const buildHealthPayload = (access: VaultAccessContext | null) => {
    const vault = engineManager.getVaultService();
    const health = engineManager.getVaultHealth();
    const mountError = engineManager.getLastMountError();
    const isRunning = health?.lifecycleState === "RUNNING";
    const stats = access?.kind === "admin" && vault && isRunning ? vault.getCachedStats() : null;
    const index = buildVaultIndexStatus(health, stats, mountError);

    if (!access) {
      return {
        ok: true,
        authenticated: false,
        role: null,
        eagleConnected: false,
        index: { ...index, phase: "idle" as const, indexed: 0, expected: 0, message: "", lastSyncAt: null },
        engine: "vault-v1" as const,
        vault: health,
        mountError,
      };
    }

    return {
      ok: isRunning,
      authenticated: true,
      role: access.role,
      access:
        access.kind === "share"
          ? {
              role: access.role,
              shareId: access.shareId,
              shareName: access.shareName,
              expiresAt: access.expiresAt,
              allowOriginalDownload: access.allowOriginalDownload,
            }
          : { role: access.role, allowOriginalDownload: access.allowOriginalDownload },
      eagleConnected: false,
      contentRevision: stats?.contentRevision ?? (isRunning ? vault?.getContentRevision() : undefined),
      itemCount: access.rootFolderUid ? undefined : (stats ? stats.total : undefined),
      trashCount: access.role === "admin" ? (stats?.trash ?? 0) : undefined,
      index,
      engine: "vault-v1" as const,
      vault: access.kind === "share" ? undefined : health,
      mountError,
    };
  };

  const buildLibraryPayload = async (
    vault: VaultApplicationService,
    access: VaultAccessContext,
    skipFolders = false,
    deferCovers = false,
    mediaAccess = mediaAccessFor(access),
  ) => {
    const { targetKind } = access;
    const nonFolder = targetKind === "file" || targetKind === "creator";
    const rawFolderRows = skipFolders || nonFolder ? [] : await vault.getFolderTree(deferCovers ? "structure" : "full");
    const stats = vault.getCachedStats();
    const folderRows = rawFolderRows as unknown as FolderRow[];
    const active = engineManager.getActiveProfile();
    let folders = skipFolders ? [] : buildFolderHierarchy(folderRows);
    let scoped: HierarchicalFolderNode | null = null;
    if (!skipFolders && access.rootFolderUid) {
      const findNode = (list: HierarchicalFolderNode[]): HierarchicalFolderNode | null => {
        for (const n of list) {
          if (n.id === access.rootFolderUid) return n;
          const sub = findNode(n.children);
          if (sub) return sub;
        }
        return null;
      };
      scoped = findNode(folders);
      folders = scoped ? [scoped] : [];
    }
    let itemCount = stats?.total;
    if (access.rootFolderUid) {
      itemCount = skipFolders ? undefined : nonFolder
        ? await vault.countSharedAssets(targetKind, access.rootFolderUid)
        : scoped?.totalCount ?? 0;
    }
    const index = buildVaultIndexStatus(vault.getHealth(), access.kind !== "admin" && stats
      ? { ...stats, total: itemCount ?? 0, blobs: 0, trash: 0 }
      : stats, null);
    return {
      engine: "vault-v1" as const,
      capabilities: { batchUpdatePrevious: true },
      contentRevision: stats?.contentRevision ?? vault.getContentRevision(),
      itemCount,
      trashCount: access.role === "admin" ? stats?.trash : undefined,
      tagCount: access.role === "admin" ? vault.getTagCount() : undefined,
      name: access.shareName ?? active.name,
      profileId: active.id,
      source: index.source,
      folders,
      deferredCovers: deferCovers || undefined,
      index,
      role: access.role,
      access:
        access.kind === "share"
          ? {
              role: access.role,
              shareId: access.shareId,
              shareName: access.shareName,
              expiresAt: access.expiresAt,
              allowOriginalDownload: access.allowOriginalDownload,
            }
          : { role: access.role, allowOriginalDownload: access.allowOriginalDownload },
      mediaAccess,
    };
  };

  app.post<{ Body: { password?: unknown; shareToken?: unknown } }>("/api/auth/login", async (request, reply) => {
    const shareToken = typeof request.body?.shareToken === "string" ? request.body.shareToken.trim() : "";
    if (shareToken) {
      const vault = await requireRunningVault(reply);
      if (!vault) return;
      const tokenHash = hashShareToken(shareToken);
      const share = await vault.getShareByTokenHash(tokenHash);
      if (!share) return reply.code(401).send({ error: "分享链接无效或已失效" });
      if (share.password_hash && !verifySharePassword(String(request.body?.password ?? ""), String(share.password_salt), String(share.password_hash)))
        return reply.code(401).send({ error: "访问口令错误" });
      const issued = cfg.authService.issue(request, {
        role: "share",
        shareId: String(share.id),
        sessionVersion: Number(share.session_version ?? 1),
        hardExpiresAt:
          share.expires_at !== null && share.expires_at !== undefined ? Number(share.expires_at) : undefined,
      });
      cfg.setAuthCookie(reply, issued);
      await vault.mutateWorkspace({ op: "recordShareAccess", id: String(share.id) }).catch(() => {});
      return { ok: true, role: "share", shareId: String(share.id) };
    }

    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const fallback = accessFallback();
    if (accessStore.verifyAdminPassword(password, fallback)) {
      const previousSession = cfg.getAuthSession(request);
      if (previousSession) cfg.authService.revoke(previousSession.id);
      const issued = cfg.authService.issue(request, { role: "admin" });
      cfg.setAuthCookie(reply, issued);
      return { ok: true, role: "admin" };
    }
    if (accessStore.verifyGuestPassword(password, fallback)) {
      const vault = engineManager.getVaultService();
      const profileId = engineManager.getActiveProfile().id;
      const folder = vault && vault.getHealth().lifecycleState === "RUNNING"
        ? await resolveVaultGuestFolder(vault, profileId)
        : null;
      if (!folder) {
        return reply.code(403).send({ error: "管理员尚未为当前图库设置访客授权文件夹" });
      }
      const policy = accessStore.getGuestPolicy(profileId, fallback);
      const previousSession = cfg.getAuthSession(request);
      if (previousSession) cfg.authService.revoke(previousSession.id);
      const issued = cfg.authService.issue(request, {
        role: "guest",
        hardExpiresAt: policy.expiresAt ?? undefined,
      });
      cfg.setAuthCookie(reply, issued);
      return { ok: true, role: "guest" };
    }
    return reply.code(401).send({ error: "口令错误" });
  });

  app.get<{ Params: { token: string } }>("/api/share/:token", async (request, reply) => {
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const share = await vault.getShareByTokenHash(hashShareToken(request.params.token));
    if (!share) return reply.code(410).send({ error: "分享已过期、撤销或不可用" });
    return {
      name: String(share.name ?? ""),
      requiresPassword: Boolean(share.password_hash),
      expiresAt: share.expires_at !== null && share.expires_at !== undefined ? Number(share.expires_at) : null,
    };
  });

  app.post<{ Params: { token: string }; Body: { password?: unknown } }>("/api/share/:token/session", async (request, reply) => {
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const share = await vault.getShareByTokenHash(hashShareToken(request.params.token));
    if (!share) return reply.code(410).send({ error: "分享已过期、撤销或不可用" });
    if (share.password_hash && share.password_salt) {
      const password = typeof request.body?.password === "string" ? request.body.password : "";
      if (!verifySharePassword(password, String(share.password_salt), String(share.password_hash))) {
        return reply.code(401).send({ error: "访问口令不正确" });
      }
    }
    const issued = cfg.authService.issue(request, {
      role: "share",
      shareId: String(share.id),
      sessionVersion: Number(share.session_version ?? 1),
      hardExpiresAt: share.expires_at !== null && share.expires_at !== undefined ? Number(share.expires_at) : undefined,
    });
    cfg.setAuthCookie(reply, issued);
    await vault.mutateWorkspace({ op: "recordShareAccess", id: String(share.id) }).catch(() => {});
    return { ok: true, role: "share" };
  });

  app.get("/api/health", async (request) => {
    const access = await resolveAccess(request);
    return buildHealthPayload(access);
  });

  app.get<{ Querystring: { covers?: string } }>("/api/library", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const deferCovers = request.query.covers === "defer";
    const health = vault.getHealth();
    const active = engineManager.getActiveProfile();
    const stats = vault.getCachedStats();
    const mediaAccess = mediaAccessFor(access);
    const folderRev = deferCovers ? vault.getFolderStructureRevision() : vault.getTreeRevision();
    const contentRev = stats?.contentRevision ?? vault.getContentRevision();
    const statsKey = stats ? `${stats.total}:${stats.trash}:${stats.blobs}` : "cold";
    const tagCount = access.role === "admin" ? (vault.getTagCount() ?? "pending") : "notags";
    const cacheKey = [
      health.vaultId ?? "",
      health.mountGeneration,
      active.id,
      active.name,
      deferCovers ? "defer" : "full",
      folderRev,
      contentRev,
      statsKey,
      tagCount,
      access.kind,
      access.role,
      access.targetKind ?? "",
      access.rootFolderUid ?? "",
      access.shareId ?? "",
      access.shareName ?? "",
      access.allowOriginalDownload ? "1" : "0",
      access.expiresAt ?? "",
      mediaAccess?.token ?? "",
    ].join("|");
    const slot = `library:${active.id}:${deferCovers ? "defer" : "full"}:${access.kind}:${access.shareId ?? ""}:${access.rootFolderUid ?? ""}`;
    return sendCachedJson(request, reply, libraryJsonCache, slot, "vault-library", cacheKey, () =>
      buildLibraryPayload(vault, access, false, deferCovers, mediaAccess),
    );
  });

  app.get<{ Querystring: { id?: string | string[] } }>("/api/folder-covers", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (
      access.guestUnauthorized ||
      (access.kind !== "admin" && !access.rootFolderUid) ||
      (access.targetKind && access.targetKind !== "folder")
    ) {
      return reply.code(403).send({ error: "无权访问文件夹" });
    }
    const ids = [request.query.id].flat();
    if (ids.length === 0 || ids.length > 32 || !ids.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128)) {
      return reply.code(400).send({ error: "每次查询 1 至 32 个文件夹" });
    }
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    reply.header("Cache-Control", "private, no-store");
    return vault.getFolderCovers(ids, access.rootFolderUid);
  });

  app.get<{ Querystring: Record<string, string | undefined> }>("/api/bootstrap", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const rawLimit = Number(request.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(120, Math.max(12, Math.trunc(rawLimit))) : 60;
    const skipFolders = request.query.skipFolders === "1";
    const deferCovers = request.query.deferCovers !== "0" && request.query.deferCovers !== "false";

    let bootstrapQuery: VaultSearchQuery;
    try {
      const built = buildVaultSearchQueryFromRequest(
        { ...request.query, limit: String(limit) },
        access,
        { allowTrash: false, maxLimit: 120 },
      );
      bootstrapQuery = built.searchQuery;
    } catch {
      bootstrapQuery = {
        ...scopedQuery(access.targetKind, access.rootFolderUid),
        limit,
      };
    }

    const [health, library, page] = await Promise.all([
      // The initial gallery must not wait for whole-library counts on spinning disks.
      buildHealthPayload(access),
      buildLibraryPayload(vault, access, skipFolders, deferCovers),
      vault.searchAssets(bootstrapQuery).catch(() =>
        vault.searchAssets({
          ...scopedQuery(access.targetKind, access.rootFolderUid),
          limit,
        }),
      ),
    ]);

    return {
      health,
      library,
      page: {
        contentRevision: library.contentRevision,
        items: page.items.map(row=>mapVaultSummaryToApiItem(row,access.role==="admin")),
        nextCursor: page.nextCursor,
        mediaAccess: library.mediaAccess,
      },
    };
  });

  app.get("/api/media/access", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    return { mediaAccess: mediaAccessFor(access) };
  });

  function creatorQuery(q: Record<string, string | undefined>, admin: boolean): VaultSearchQuery {
    const creatorIds = typeof q.creators === "string" ? q.creators.split(",") : undefined;
    const creatorScope = q.creatorScope;
    const creatorGroup = q.creatorGroup;
    if (
      q.workId !== undefined ||
      q.grouped !== undefined ||
      q.creators !== undefined ||
      creatorScope !== undefined ||
      creatorGroup !== undefined
    ) {
      if (!admin) throw Object.assign(new Error("仅管理员可筛选创作者"), { statusCode: 403 });
      const validId = (id: unknown) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
      if (
        (q.workId !== undefined &&
          (!(validId(q.workId) || (typeof q.workId === "string" && /^pixiv:\d{1,20}$/.test(q.workId))) ||
            q.grouped !== undefined)) ||
        (q.creators !== undefined && (!creatorIds || creatorIds.length > 100 || !creatorIds.every(validId))) ||
        (creatorGroup !== undefined && !validId(creatorGroup)) ||
        (creatorScope !== undefined &&
          creatorScope !== "feed" &&
          creatorScope !== "unread" &&
          creatorScope !== "favorites" &&
          creatorScope !== "subscriptions" &&
          creatorScope !== "unassigned") ||
        (creatorScope === "unassigned" && (creatorIds || creatorGroup))
      )
        throw new CreatorInputError("创作者筛选条件无效");
    }
    return {
      creatorIds,
      creatorGroup,
      grouped: q.grouped === "1",
      workId: q.workId,
      creatorScope:
        creatorScope === "feed" ||
        creatorScope === "unread" ||
        creatorScope === "favorites" ||
        creatorScope === "subscriptions" ||
        creatorScope === "unassigned"
          ? creatorScope
          : undefined,
    };
  }

  function buildVaultSearchQueryFromRequest(
    q: Record<string, string | undefined>,
    access: VaultAccessContext,
    options: { allowTrash: boolean; maxLimit: number },
  ): { searchQuery: VaultSearchQuery; sort: VaultSearchQuery["sort"] } {
    const numericFilters = [q.minStar, q.maxStar, q.updatedAfter, q.updatedBefore, q.randomSeed ?? q.seed, q.limit, q.colorAccuracy];
    if (numericFilters.some((value) => value && !Number.isFinite(Number(value)))) {
      throw Object.assign(new Error("无效的数值参数"), { statusCode: 400 });
    }
    const rawQuery = (q.query ?? q.q ?? "").trim();
    const terms: string[] = [];
    const excludedTerms: string[] = [];
    let parsedTag = q.tag || undefined;
    let parsedExt = q.ext || undefined;
    let parsedMinStar = q.minStar ? Number(q.minStar) : undefined;
    let parsedMediaType = q.mediaType || undefined;

    if (rawQuery) {
      for (const token of rawQuery.match(/(?:标签|tag):"(?:[^"]|"")+"|\S+/gi) ?? []) {
        const quotedTag = /^(?:标签|tag):"((?:[^"]|"")+)"$/i.exec(token);
        if (quotedTag) {
          parsedTag = quotedTag[1].replaceAll('""', '"');
          continue;
        }
        if (!token) continue;
        if (token.startsWith("-") && token.length > 1) {
          excludedTerms.push(token.slice(1));
        } else if (token.toLowerCase().startsWith("tag:") && token.length > 4) {
          parsedTag = token.slice(4);
        } else if (token.toLowerCase().startsWith("ext:") && token.length > 4) {
          parsedExt = token.slice(4).toLowerCase();
        } else if (token.toLowerCase().startsWith("type:") && token.length > 5) {
          parsedMediaType = token.slice(5).toLowerCase();
        } else if (token.toLowerCase().startsWith("star:") && token.length > 5) {
          const n = Number(token.slice(5));
          if (Number.isFinite(n)) parsedMinStar = n;
        } else {
          terms.push(token);
        }
      }
    }

    const wantDeleted = options.allowTrash && (q.trash === "1" || q.trash === "true" || q.deleted === "1" || q.deleted === "true");
    if (wantDeleted && access.role !== "admin") {
      throw Object.assign(new Error("仅管理员可访问回收站"), { statusCode: 403 });
    }

    const grayscaleOnly = q.grayscale === "1" || q.grayscale === "true" || q.color === "gray";
    const rgb = grayscaleOnly ? undefined : parseRgbParam(q.colorRgb ?? q.color);
    const folderUid = q.folder || q.folderId || undefined;
    const includeSubfolders = q.includeSubfolders === "1" || q.includeSubfolders === "true";
    const rawSeed = q.randomSeed ?? q.seed;
    const rawOrder = q.order === "asc" || q.order === "desc" ? q.order : undefined;
    const sort: VaultSearchQuery["sort"] = q.workId
      ? "updated"
      : q.sort === "oldest"
        ? "updated"
        : q.sort === "published" || q.sort === "btime" || q.sort === "name" || q.sort === "size" || q.sort === "rating" || q.sort === "ext" || q.sort === "random"
          ? q.sort
          : "updated";
    const sortOrder: VaultSearchQuery["sortOrder"] = q.workId
      ? undefined
      : q.sort === "oldest"
        ? "asc"
        : rawOrder;

    const width = Number(q.shapeWidth);
    const height = Number(q.shapeHeight);
    const parsedLimit = q.limit ? Number(q.limit) : 60;
    const limit = Number.isFinite(parsedLimit) ? Math.min(options.maxLimit, Math.max(1, Math.trunc(parsedLimit))) : 60;
    const searchQuery: VaultSearchQuery = {
      ...creatorQuery(q, access.role === "admin"),
      shapes: typeof q.shape === "string" && q.shape ? q.shape.split(",") : undefined,
      customRatio: [width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 100000)
        ? [width, height]
        : undefined,
      terms: terms.length > 0 ? terms : undefined,
      excludedTerms: excludedTerms.length > 0 ? excludedTerms : undefined,
      folderUid: wantDeleted ? undefined : folderUid,
      includeSubfolders: wantDeleted ? false : includeSubfolders,
      ...scopedQuery(access.targetKind, access.rootFolderUid, folderUid),
      tag: parsedTag,
      ext: parsedExt,
      mediaType: parsedMediaType,
      minStar: parsedMinStar,
      maxStar: q.maxStar ? Number(q.maxStar) : undefined,
      isDeleted: wantDeleted,
      updatedAfter: q.updatedAfter ? Number(q.updatedAfter) : undefined,
      updatedBefore: q.updatedBefore ? Number(q.updatedBefore) : undefined,
      sort,
      sortOrder,
      randomSeed: rawSeed ? Number(rawSeed) : undefined,
      cursor: q.cursor || null,
      limit,
      color:
        rgb || grayscaleOnly
          ? { targetRgb: rgb, accuracy: q.colorAccuracy ? Number(q.colorAccuracy) : undefined, grayscaleOnly }
          : undefined,
    };
    return { searchQuery, sort };
  }

  // ---- Items Query, Shapes, Suggestions & Detail ----
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/items", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;

    let built: { searchQuery: VaultSearchQuery; sort: VaultSearchQuery["sort"] };
    try {
      built = buildVaultSearchQueryFromRequest(request.query, access, { allowTrash: true, maxLimit: 200 });
    } catch (error) {
      const status = Number((error as { statusCode?: number }).statusCode ?? 400);
      return reply.code(status).send({ error: error instanceof Error ? error.message : "筛选条件无效" });
    }
    const { searchQuery, sort } = built;

    const creatorPage = request.headers["x-raven-browse"] === "creator" &&
      searchQuery.creatorIds?.length === 1 && !searchQuery.cursor && access.kind === "admin";
    if (creatorPage) vault.prioritizeCreatorBrowsing();
    const contentRevision = vault.getContentRevision();
    const mediaAccess = mediaAccessFor(access);
    if (sort !== "random") {
      const etagValue = createHash("sha256")
        .update(`${contentRevision}:${access.role}:${access.shareId ?? ""}:${access.rootFolderUid ?? ""}:${mediaAccess?.token ?? ""}:${request.url}`)
        .digest("base64url")
        .slice(0, 24);
      const etag = `W/"${etagValue}"`;
      reply.header("ETag", etag);
      reply.header("Vary", "Cookie, Accept-Encoding");
      reply.header("Cache-Control", "private, no-cache");
      if (request.headers["if-none-match"] === etag) {
        return reply.code(304).send();
      }
    }
    const page = await vault.searchAssets(searchQuery);
    if (creatorPage) vault.prioritizeCreatorBrowsing();
    return {
      contentRevision,
      items: page.items.map(row=>mapVaultSummaryToApiItem(row,access.role==="admin")),
      nextCursor: page.nextCursor,
      mediaAccess,
    };
  });

  app.get<{
    Querystring: {
      scope?: string;
      folderId?: string;
      folderIds?: string;
      includeFolders?: string;
      includeTags?: string;
      cursor?: string;
      limit?: string;
    };
  }>("/api/vault/catalog", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const expectedVaultId = request.headers["x-vault-expected-id"];
    const activeVaultId = vault.getHealth().vaultId;
    if (expectedVaultId && expectedVaultId !== activeVaultId) {
      return reply.code(409).send({
        error: `检测到服务端已切换图库（当前 ${activeVaultId ?? "无"} ≠ 绑定 ${expectedVaultId}），已阻断读取以防读错库`,
      });
    }
    const q = request.query;
    const scope = q.scope === "deleted" || q.scope === "live" ? q.scope : "all";
    const folderIds = [...(q.folderId ? [q.folderId] : []), ...(q.folderIds ? q.folderIds.split(",") : [])]
      .map((id) => id.trim())
      .filter(Boolean);
    const rawLimit = q.limit ? Number(q.limit) : 2000;
    const limit = Number.isFinite(rawLimit) ? Math.min(5000, Math.max(1, Math.trunc(rawLimit))) : 2000;
    const page = await vault.listCatalogPage({
      scope,
      folderIds: folderIds.length > 0 ? folderIds : undefined,
      includeFolders: q.includeFolders === "1" || q.includeFolders === "true",
      includeTags: q.includeTags === "1" || q.includeTags === "true",
      cursor: q.cursor || null,
      limit,
    });
    return {
      contentRevision: vault.getContentRevision(),
      items: page.items,
      nextCursor: page.nextCursor,
    };
  });

  app.get<{ Querystring: Record<string, string | undefined> }>("/api/items/shapes", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const q = request.query;
    const wantDeleted = q.trash === "1" || q.trash === "true";
    if (wantDeleted && access.role !== "admin") {
      return reply.code(403).send({ error: "仅管理员可以查看回收站" });
    }
    const folderUid = wantDeleted ? undefined : (q.folder || q.folderId || undefined);
    const includeSubfolders = !wantDeleted && (q.includeSubfolders === "true" || q.includeSubfolders === "1");
    const shapeRevision = vault.getShapeCountsRevision();
    const etagValue = createHash("sha256")
      .update(`${shapeRevision}:${access.role}:${access.shareId ?? ""}:${access.rootFolderUid ?? ""}:${access.targetKind ?? ""}:${request.url}`)
      .digest("base64url")
      .slice(0, 24);
    const etag = `W/"${etagValue}"`;
    reply.header("ETag", etag);
    reply.header("Vary", "Cookie, Accept-Encoding");
    reply.header("Cache-Control", "private, no-cache");
    const ifNoneMatch = request.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some((tag) => tag.trim() === etag)) {
      return reply.code(304).send();
    }
    const counts = await vault.getShapeCounts({
      ...creatorQuery(q, access.role === "admin"),
      folderUid,
      includeSubfolders,
      ...scopedQuery(access.targetKind, access.rootFolderUid, folderUid),
      isDeleted: wantDeleted,
    });
    return { counts };
  });

  app.get<{ Querystring: { query?: string; caret?: string } }>("/api/search/suggestions", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;

    const query = request.query.query ?? "";
    const caretRaw = Number(request.query.caret);
    const caret = Number.isFinite(caretRaw) ? Math.min(query.length, Math.max(0, Math.trunc(caretRaw))) : query.length;
    const before = query.slice(0, caret);
    const tokenStart = Math.max(0, before.lastIndexOf(" ") + 1);
    const token = before.slice(tokenStart);
    const lower = token.toLowerCase();

    const suggestions: Array<{
      kind: "field" | "value" | "operator";
      label: string;
      insertText: string;
      count: number | null;
    }> = [];
    const loadSuggestionTags = async () => {
      const health = vault.getHealth();
      const key = `${health.vaultId ?? ""}:${health.mountGeneration}:${vault.getTagsRevision()}`;
      if (suggestionTagsCache?.key === key) return suggestionTagsCache.tags;
      const rawTags = await vault.listTags();
      const next = rawTags.map((t) => ({ name: t.name, lower: t.name.toLowerCase(), count: t.count }));
      if (vault.getTagsRevision() === key.slice(key.lastIndexOf(":") + 1)) {
        suggestionTagsCache = { key, tags: next };
      }
      return next;
    };
    if (access.kind !== "admin") return { replace: { start: tokenStart, end: caret }, suggestions };
    if (lower.startsWith("tag:")) {
      const prefix = lower.slice(4);
      const tags = await loadSuggestionTags();
      for (const t of tags) {
        if (!prefix || t.lower.includes(prefix)) {
          suggestions.push({ kind: "value", label: t.name, insertText: `tag:${t.name} `, count: t.count });
          if (suggestions.length >= 12) break;
        }
      }
    } else {
      for (const f of SEARCH_FIELDS) {
        if (!lower || f.label.startsWith(lower)) {
          suggestions.push({ kind: "field", label: f.label, insertText: f.insertText, count: null });
        }
      }
      if (lower.length > 0) {
        const tags = await loadSuggestionTags();
        for (const t of tags) {
          if (t.lower.includes(lower)) {
            suggestions.push({ kind: "value", label: `#${t.name}`, insertText: `tag:${t.name} `, count: t.count });
            if (suggestions.length >= 16) break;
          }
        }
      }
    }

    return {
      replace: { start: tokenStart, end: caret },
      suggestions,
    };
  });

  async function canReadItem(vault: VaultApplicationService, access: VaultAccessContext, assetUid: string) {
    if (access.role === "admin") return true;
    if (!access.rootFolderUid || access.guestUnauthorized) return false;
    return (await vault.checkMediaAccess({
      assetUid, rootFolderUid: access.rootFolderUid, targetKind: access.targetKind, now: Date.now(),
    })).allowed;
  }

  app.get<{ Params: { id: string } }>("/api/items/:id", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    if (!await canReadItem(vault, access, request.params.id)) return reply.code(403).send({ error: "无权访问该素材" });
    const detail = await vault.getAssetDetail(request.params.id);
    if (!detail) return reply.code(404).send({ error: "素材不存在" });
    if (Number(detail.is_deleted) === 1 && access.role !== "admin") {
      return reply.code(404).send({ error: "素材不存在" });
    }
    const item = mapVaultDetailToApiItem(detail, access.role === "admin");
    return access.kind === "share" ? { ...item, folders: [], folderIds: [] } : item;
  });

  app.get<{ Params: { id: string } }>("/api/items/:id/annotations", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    if (access.guestUnauthorized) return reply.code(403).send({ error: "无权访问该素材" });
    const annotations = await vault.listRegionAnnotations(request.params.id, access.rootFolderUid, access.role === "admin", access.targetKind);
    if (!annotations) return reply.code(404).send({ error: "素材不存在" });
    return { annotations };
  });
  registerAnnotationWrites(app, requireAdmin, requireRunningVault);

  app.get<{ Params: { id: string } }>("/api/items/:id/thumbnail/status", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const status = await vault.getAssetStatusInfo(request.params.id, access);
    if (status.status === "forbidden") return reply.code(403).send({ error: "无权访问该素材" });
    if (status.status === "not_found") return reply.code(404).send({ error: "素材不存在" });
    return { state: "ready", pollAfterMs: null, message: null };
  });

  const handlePreviewStatus = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const status = await vault.getAssetStatusInfo(request.params.id, access);
    if (status.status === "forbidden") return reply.code(403).send({ error: "无权访问该素材" });
    if (status.status === "not_found") return reply.code(404).send({ error: "素材不存在" });
    const encoded = encodeURIComponent(request.params.id);
    const capability = previewCapabilityFor(status.ext);
    const design = isRenderedPreview(capability);
    const version = design ? "?design=1" : "";
    return {
      state: "ready",
      renderer: design ? capability : "native",
      previewUrl: `/media/${encoded}/preview.webp${version}`,
      fallbackUrl: `/media/${encoded}/thumbnail.webp${version}`,
      message: null,
      pollAfterMs: null,
    };
  };
  app.get<{ Params: { id: string } }>("/api/items/:id/preview/status", handlePreviewStatus);
  app.post<{ Params: { id: string } }>("/api/items/:id/preview/prepare", handlePreviewStatus);

  // ---- Item Mutations (both /api/items/* and /api/admin/items/* client contract paths) ----
  const handlePatchItem = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        profileId?: string;
        name?: string;
        star?: number;
        rating?: number;
        annotation?: string;
        sourceUrl?: string;
        provenance?: unknown;
        folderUids?: string[];
        tags?: string[];
      };
    }>,
    reply: FastifyReply,
  ) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply, request.body?.profileId);
    if (!vault) return;
    if (!validEdit({ sourceUrl: request.body?.sourceUrl, provenance: request.body?.provenance }))
      return reply.code(400).send({ error: "来源或授权信息无效" });
    const starValue = request.body?.rating !== undefined ? request.body.rating : request.body?.star;
    const res = await vault.mutateAssets({
      op: "update",
      assetUid: request.params.id,
      name: request.body?.name,
      star: starValue,
      annotation: request.body?.annotation,
      sourceEdit: request.body?.sourceUrl !== undefined || request.body?.provenance !== undefined
        ? { sourceUrl: request.body.sourceUrl, provenance: request.body.provenance === undefined ? undefined : parseSourceProvenance(request.body.provenance) }
        : undefined,
      folderUids: request.body?.folderUids,
      tags: request.body?.tags,
    });
    if (res.affected === 0) return reply.code(404).send({ error: "素材不存在" });
    const updated = await vault.getAssetDetail(request.params.id);
    return updated ? mapVaultDetailToApiItem(updated) : { ok: true, affected: res.affected };
  };
  app.patch("/api/admin/items/:id", handlePatchItem);

  app.post<{
    Body: {
      profileId?: string;
      itemIds?: string[];
      addTags?: string[];
      removeTags?: string[];
      setTags?: string[];
      rating?: number;
      annotation?: string;
      annotationMode?: "replace" | "append";
      sourceUrl?: string;
      provenance?: unknown;
      strategy?: "fill" | "overwrite";
      includePrevious?: boolean;
      expectedRating?: number;
      expectedTags?: string[];
      expectedHasTags?: string[];
      expectedMissingTags?: string[];
      updates?: unknown;
    };
  }>("/api/admin/items/batch-update", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply, request.body?.profileId);
    if (!vault) return;
    if (!validEdit({ sourceUrl: request.body?.sourceUrl, provenance: request.body?.provenance, strategy: request.body?.strategy }))
      return reply.code(400).send({ error: "来源或授权信息无效" });

    const isRatingInt = (v: unknown): v is number =>
      typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 5;
    const isStringArray = (v: unknown): v is string[] =>
      Array.isArray(v) && v.every((entry) => typeof entry === "string");

    const rawExpectedRating = request.body?.expectedRating;
    if (rawExpectedRating !== undefined && !isRatingInt(rawExpectedRating)) {
      return reply.code(400).send({ error: "预期星级必须是 0 到 5 的整数" });
    }
    for (const field of ["expectedTags", "expectedHasTags", "expectedMissingTags"] as const) {
      const value = request.body?.[field];
      if (value !== undefined && !isStringArray(value)) {
        return reply.code(400).send({ error: "预期标签格式无效" });
      }
    }

    let parsedUpdates: Array<{
      id: string;
      rating?: number;
      setTags?: string[];
      addTags?: string[];
      removeTags?: string[];
      expectedRating?: number;
      expectedTags?: string[];
    }> | undefined;
    if (request.body?.updates !== undefined) {
      if (!Array.isArray(request.body.updates) || request.body.updates.length === 0) {
        return reply.code(400).send({ error: "批量更新条目无效" });
      }
      parsedUpdates = [];
      for (const rawEntry of request.body.updates) {
        if (!rawEntry || typeof rawEntry !== "object") {
          return reply.code(400).send({ error: "批量更新条目格式无效" });
        }
        const entry = rawEntry as Record<string, unknown>;
        if (typeof entry.id !== "string" || !entry.id) {
          return reply.code(400).send({ error: "批量更新素材 ID 无效" });
        }
        if (entry.rating !== undefined && !isRatingInt(entry.rating)) {
          return reply.code(400).send({ error: "星级必须是 0 到 5 的整数" });
        }
        if (entry.expectedRating !== undefined && !isRatingInt(entry.expectedRating)) {
          return reply.code(400).send({ error: "预期星级必须是 0 到 5 的整数" });
        }
        for (const tagField of ["setTags", "addTags", "removeTags", "expectedTags"] as const) {
          if (entry[tagField] !== undefined && !isStringArray(entry[tagField])) {
            return reply.code(400).send({ error: "标签格式无效" });
          }
        }
        parsedUpdates.push({
          id: entry.id,
          rating: entry.rating as number | undefined,
          setTags: entry.setTags as string[] | undefined,
          addTags: entry.addTags as string[] | undefined,
          removeTags: entry.removeTags as string[] | undefined,
          expectedRating: entry.expectedRating as number | undefined,
          expectedTags: entry.expectedTags as string[] | undefined,
        });
      }
    }

    const ids = Array.isArray(request.body?.itemIds) ? request.body.itemIds : [];

    const { sourceUrl, provenance, strategy } = request.body ?? {};
    const sourceEdit = sourceUrl !== undefined || provenance !== undefined ? {
      sourceUrl, provenance: provenance === undefined ? undefined : parseSourceProvenance(provenance),
      strategy: strategy ?? "fill" as const,
    } : undefined;
    const result = await vault.batchUpdateAssets({
      itemIds: ids,
      addTags: Array.isArray(request.body?.addTags) ? request.body.addTags : undefined,
      removeTags: Array.isArray(request.body?.removeTags) ? request.body.removeTags : undefined,
      setTags: Array.isArray(request.body?.setTags) ? request.body.setTags : undefined,
      rating: request.body?.rating,
      annotation: request.body?.annotation,
      annotationMode: request.body?.annotationMode,
      sourceEdit,
      includePrevious: request.body?.includePrevious,
      expectedRating: rawExpectedRating,
      expectedTags: request.body?.expectedTags,
      expectedHasTags: request.body?.expectedHasTags,
      expectedMissingTags: request.body?.expectedMissingTags,
      updates: parsedUpdates,
    });
    const updatedItems = result.items.map(({ provenance_json, ...item }) => ({
      ...item,
      provenance: decodeProvenance(provenance_json),
    }));
    return { ok: true, updated: result.updated, skipped: result.skipped, failed: result.failed, items: updatedItems };
  });

  const handleTrash = (restore: boolean) => async (
    request: FastifyRequest<{ Body: { ids?: unknown; itemIds?: unknown; hard?: unknown; profileId?: unknown } }>,
    reply: FastifyReply,
  ) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const rawIds = request.body?.itemIds !== undefined ? request.body.itemIds : request.body?.ids;
    const uniqueIds = parseTrashItemIds(rawIds, "vault");
    if (!uniqueIds) {
      return reply.code(400).send({ error: `素材选择无效（需 1 ~ ${MAX_TRASH_JOB_ITEMS} 项有效 ID）` });
    }
    const hard = !restore && request.body?.hard === true;
    const profileId = engineManager.getActiveProfile().id;
    if (request.body?.profileId !== undefined && request.body.profileId !== profileId) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    if (request.headers["x-require-idle"] === "1" && trashJobs.isActive()) {
      return reply.code(409).send({ error: "回收站正在处理其他任务，请稍后重试" });
    }
    const operation = restore ? "restore" : hard ? "hardDelete" : "trash";
    const enqueued = trashJobs.enqueue(trashBatchJob(profileId, uniqueIds, operation, 250, async chunk => {
      const result = await vault.mutateAssets({
        op: restore ? "restoreSoftDeleted" : hard ? "hardDelete" : "softDelete",
        assetUids: chunk,
        priority: "P2",
      });
      return result.affected;
    }));
    return reply.code(202).send({ ok: true, accepted: true, count: uniqueIds.length, job: enqueued.job });
  };
  app.post("/api/admin/items/trash", handleTrash(false));
  app.post("/api/admin/items/restore", handleTrash(true));

  app.post<{ Body: { confirmation?: unknown; profileId?: unknown; itemIds?: unknown } }>("/api/admin/trash/empty", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const deletion = parseTrashDeletion(request.body);
    if (!deletion) return reply.code(400).send({ error: "永久删除确认或所选素材无效，每次最多选择 500 项" });
    if ((deletion.ids || request.body?.profileId !== undefined) && request.body?.profileId !== engineManager.getActiveProfile().id)
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const profileId = engineManager.getActiveProfile().id;
    const enqueued = trashJobs.enqueue({
      kind: deletion.kind,
      profileId,
      run: async (control) => {
        control.update({ phase: "scanning", message: "正在统计回收站素材..." });
        const emptyRes = await vault.emptyTrash({
          candidateUids: deletion.ids,
          sliceSize: 250,
          yieldMs: 5,
          waitIfPaused: () => control.waitIfPaused(),
          isStopped: () => control.isStopped(),
          onProgress: (p) => {
            control.update({
              phase: "deleting-records",
              processed: p.processed,
              total: p.total,
              succeeded: p.affected,
              skipped: p.skipped,
              message: p.total > 0 ? `正在删除回收站记录 (${p.processed}/${p.total})` : "回收站已无待删除记录",
            });
          },
        });
        if (control.isStopped()) return;

        control.update({ phase: "reclaiming-disk", message: "正在回收磁盘空间..." });
        const gcRes = await vault.drainPendingGc({
          batchSize: 250,
          yieldMs: 5,
          waitIfPaused: () => control.waitIfPaused(),
          isStopped: () => control.isStopped(),
          onProgress: (gc) => {
            control.update({
              phase: "reclaiming-disk",
              gcTotal: gc.gcTotal,
              gcProcessed: gc.gcProcessed,
              reclaimedBlobs: gc.reclaimedBlobs,
              reclaimedBytes: gc.reclaimedBytes,
              gcSkippedProtected: gc.gcSkippedProtected,
              gcSkippedBusy: gc.gcSkippedBusy,
              message: gc.gcTotal > 0 ? `正在回收磁盘空间 (${gc.gcProcessed}/${gc.gcTotal})` : "无待回收磁盘文件",
            });
          },
        });
        if (!control.isStopped()) {
          const parts: string[] = [`已清理 ${emptyRes.affected} 项记录`];
          if (gcRes.reclaimedBlobs > 0) parts.push(`已释放 ${gcRes.reclaimedBlobs} 个存储对象`);
          if (gcRes.gcSkippedProtected > 0) parts.push(`${gcRes.gcSkippedProtected} 个受快照保护暂缓回收`);
          if (gcRes.gcSkippedBusy > 0) parts.push(`${gcRes.gcSkippedBusy} 个读取中暂缓回收`);
          if (gcRes.abortedFailClosed) parts.push("快照保护目录未就绪，磁盘回收已安全暂缓");
          control.update({ message: parts.join("，") });
        }
      },
    });
    return reply.code(202).send({
      ok: true,
      accepted: true,
      deduplicated: enqueued.deduplicated,
      job: enqueued.job,
    });
  });

  app.get("/api/admin/trash/status", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    reply.header("Cache-Control", "no-store");
    return { job: trashJobs.getSnapshot() };
  });

  app.post("/api/admin/trash/pause", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const result = trashJobs.pause();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/resume", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const result = trashJobs.resume();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/stop", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const result = trashJobs.stop();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/dismiss", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return { ok: true, job: trashJobs.dismiss() };
  });

  app.post<{
    Body: { profileId?: string; itemIds?: string[]; sourceFolderId?: string | null; targetFolderId?: string | null };
  }>("/api/admin/items/move", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply, request.body?.profileId);
    if (!vault) return;
    const ids = Array.isArray(request.body?.itemIds) ? request.body.itemIds : [];
    const sourceId = request.body?.sourceFolderId ?? null;
    const targetId = request.body?.targetFolderId ?? null;
    return vault.moveMemberships(ids, sourceId, targetId);
  });

  registerVaultWorkspaceRoutes(app, { requireAdmin, requireRunningVault, resolveAccess });

  // ---- Shares (backed natively by Vault `shares` + `folders`) ----
  app.get("/api/admin/shares", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const rows = await vault.listShares();
    return { shares: rows.map(formatVaultShare), publicUrl: cfg.publicUrl || null };
  });

  app.post<{
    Body: { name?: string; targetKind?: ShareTargetKind; targetId?: string; rootFolderId?: string; allowOriginalDownload?: boolean; expiresAt?: number | null; password?: string };
  }>("/api/admin/shares", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const targetKind = request.body?.targetKind ?? "folder";
    if (!["file", "folder", "creator"].includes(targetKind)) return reply.code(400).send({ error: "分享类型无效" });
    const targetId = request.body?.targetId ?? (targetKind === "folder" ? request.body?.rootFolderId : undefined);
    const rootFolderUid = typeof targetId === "string" ? targetId.trim() : "";
    const name = String(request.body?.name ?? "").trim();
    const expiresAt = request.body?.expiresAt === null || request.body?.expiresAt === undefined
      ? null
      : Number(request.body.expiresAt);
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    if (!name || name.length > 80) return reply.code(400).send({ error: "分享名称长度必须为 1 至 80 个字符" });
    if (!rootFolderUid) return reply.code(400).send({ error: "缺少分享对象" });
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
      return reply.code(400).send({ error: "有效期必须晚于当前时间" });
    }
    if (password && (password.length < 6 || password.length > 128)) {
      return reply.code(400).send({ error: "访问口令长度必须为 6 至 128 个字符" });
    }
    const secret = password ? hashSharePassword(password) : null;
    const token = createShareToken();
    const id = randomUUID();
    try {
      await vault.mutateWorkspace({
        op: "createShare",
        targetKind,
        id,
        name,
        rootFolderUid,
        tokenHash: hashShareToken(token),
        passwordHash: secret?.hash ?? null,
        passwordSalt: secret?.salt ?? null,
        allowOriginalDownload: request.body?.allowOriginalDownload === true,
        expiresAt,
      });
      const rows = await vault.listShares();
      const created = rows.find((s) => String(s.id) === id);
      return reply.code(201).send({
        id,
        token,
        name,
        rootFolderId: rootFolderUid,
        share: created ? formatVaultShare(created) : null,
        shareUrl: buildShareUrl(request, token),
      });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "创建分享失败" });
    }
  });

  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      rootFolderId?: string;
      expiresAt?: number | null;
      allowOriginalDownload?: boolean;
      password?: { mode?: "keep" | "remove" | "replace"; value?: string };
    };
  }>("/api/admin/shares/:id", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const current = (await vault.listShares()).find((s) => String(s.id) === request.params.id);
    if (!current) return reply.code(404).send({ error: "分享不存在" });
    if (request.body?.name !== undefined && typeof request.body.name !== "string") return reply.code(400).send({ error: "分享名称无效" });
    const name = request.body?.name === undefined ? String(current.name ?? "") : request.body.name.trim();
    const rootFolderUid = request.body?.rootFolderId ?? String(current.root_folder_uid ?? "");
    const expiresAt = request.body?.expiresAt === undefined
      ? (current.expires_at !== null && current.expires_at !== undefined ? Number(current.expires_at) : null)
      : request.body.expiresAt;
    const allowOriginalDownload = request.body?.allowOriginalDownload ?? (Number(current.allow_original_download) === 1);
    if (!name || name.length > 80) return reply.code(400).send({ error: "分享名称长度必须为 1 至 80 个字符" });
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
      return reply.code(400).send({ error: "有效期必须晚于当前时间" });
    }
    let passwordHash = current.password_hash ? String(current.password_hash) : null;
    let passwordSalt = current.password_salt ? String(current.password_salt) : null;
    let passwordChanged = false;
    if (request.body?.password?.mode === "remove") {
      passwordHash = null;
      passwordSalt = null;
      passwordChanged = Boolean(current.password_hash);
    } else if (request.body?.password?.mode === "replace") {
      const value = request.body.password.value ?? "";
      if (value.length < 6 || value.length > 128) {
        return reply.code(400).send({ error: "访问口令长度必须为 6 至 128 个字符" });
      }
      const secret = hashSharePassword(value);
      passwordHash = secret.hash;
      passwordSalt = secret.salt;
      passwordChanged = true;
    }
    try {
      await vault.mutateWorkspace({
        op: "updateShare",
        id: request.params.id,
        name,
        rootFolderUid,
        expiresAt,
        allowOriginalDownload,
        passwordHash,
        passwordSalt,
        incrementSessionVersion:
          passwordChanged ||
          rootFolderUid !== String(current.root_folder_uid ?? "") ||
          allowOriginalDownload !== (Number(current.allow_original_download) === 1),
      });
      const updated = (await vault.listShares()).find((s) => String(s.id) === request.params.id);
      return { share: updated ? formatVaultShare(updated) : null };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "更新分享失败" });
    }
  });

  app.post<{ Params: { id: string } }>("/api/admin/shares/:id/rotate", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const exists = (await vault.listShares()).some((s) => String(s.id) === request.params.id);
    if (!exists) return reply.code(404).send({ error: "分享不存在" });
    const token = createShareToken();
    await vault.mutateWorkspace({ op: "rotateShareToken", id: request.params.id, tokenHash: hashShareToken(token) });
    const updated = (await vault.listShares()).find((s) => String(s.id) === request.params.id);
    return { share: updated ? formatVaultShare(updated) : null, token, shareUrl: buildShareUrl(request, token) };
  });

  app.post<{ Params: { id: string } }>("/api/admin/shares/:id/revoke", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const exists = (await vault.listShares()).some((s) => String(s.id) === request.params.id);
    if (!exists) return reply.code(404).send({ error: "分享不存在" });
    await vault.mutateWorkspace({ op: "revokeShare", id: request.params.id });
    const updated = (await vault.listShares()).find((s) => String(s.id) === request.params.id);
    return { share: updated ? formatVaultShare(updated) : null };
  });

  app.delete<{ Params: { id: string } }>("/api/admin/shares/:id", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    await vault.mutateWorkspace({ op: "revokeShare", id: request.params.id });
    return { ok: true };
  });

  registerAccessRoutes(app, {
    store: accessStore,
    authService: cfg.authService,
    getSession: cfg.getAuthSession,
    requireAdmin,
    getFallbackEnv: accessFallback,
    getActiveProfileId: () => engineManager.getActiveProfile().id,
    listFolderOptions: async () => {
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return [];
      const rows = (await vault.getFolderTree("structure").catch(() => [])) as unknown as FolderRow[];
      return flattenVaultFolders(buildFolderHierarchy(rows));
    },
    resolveGuestFolder: async (profileId) => {
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return null;
      return resolveVaultGuestFolder(vault, profileId);
    },
    folderExists: async (folderId) => {
      const vault = engineManager.getVaultService();
      if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return false;
      const rows = (await vault.getFolderTree("structure").catch(() => [])) as unknown as FolderRow[];
      return rows.some((r) => r.uid === folderId);
    },
    buildPreview: async (shareId) => {
      const vault = await requireRunningVault({ code: () => ({ send: () => undefined }) } as unknown as FastifyReply);
      if (!vault) throw new Error("图库未挂载");
      const profileId = engineManager.getActiveProfile().id;
      const rows = (await vault.getFolderTree().catch(() => [])) as unknown as FolderRow[];
      const hierarchy = buildFolderHierarchy(rows);
      const findSubtree = (list: HierarchicalFolderNode[], uid: string): HierarchicalFolderNode | null => {
        for (const n of list) {
          if (n.id === uid) return n;
          const hit = findSubtree(n.children, uid);
          if (hit) return hit;
        }
        return null;
      };
      if (shareId) {
        const share = (await vault.listShares()).find((s) => String(s.id) === shareId);
        if (!share) throw new Error("分享不存在");
        const formatted = formatVaultShare(share);
        const subtree = formatted.targetKind === "folder" ? findSubtree(hierarchy, formatted.rootFolderId) : null;
        const totalItems = formatted.targetKind === "folder" ? subtree?.totalCount ?? 0
          : await vault.countSharedAssets(formatted.targetKind, formatted.rootFolderId);
        const page = formatted.status === "active"
          ? await vault.searchAssets({ ...scopedQuery(formatted.targetKind, formatted.rootFolderId), limit: 12 })
          : { items: [] };
        return {
          mode: "share",
          label: formatted.name,
          enabled: formatted.status === "active",
          authorized: formatted.status === "active",
          reason: formatted.status !== "active" ? `当前状态：${formatted.status}` : undefined,
          rootFolderId: formatted.rootFolderId,
          rootFolderName: subtree?.name ?? formatted.rootFolderPath,
          allowOriginalDownload: formatted.allowOriginalDownload,
          expiresAt: formatted.expiresAt,
          folders: subtree ? [subtree] : [],
          totalItems,
          sampleItems: page.items.map((item) => ({
            id: item.uid,
            name: item.name,
            ext: item.ext,
            modificationTime: Number(item.modification_time ?? 0),
            width: Number(item.width ?? 0),
            height: Number(item.height ?? 0),
          })),
          mediaAccess: mediaAccessFor({ kind: "admin", role: "admin", rootFolderUid: null, allowOriginalDownload: true }),
        };
      }
      const policy = accessStore.getGuestPolicy(profileId, accessFallback());
      const folder = await resolveVaultGuestFolder(vault, profileId);
      const subtree = folder ? findSubtree(hierarchy, folder.id) : null;
      const authorized = policy.enabled && Boolean(subtree);
      const page = authorized && folder
        ? await vault.searchAssets({ folderUid: folder.id, includeSubfolders: true, limit: 12 })
        : { items: [] };
      return {
        mode: "guest",
        label: "访客口令访问",
        enabled: policy.enabled,
        authorized,
        reason: !policy.enabled
          ? policy.expired ? "访客权限已过期" : "访客登录未启用或未设置口令"
          : !subtree ? "尚未为当前图库配置有效的访客授权文件夹" : undefined,
        rootFolderId: folder?.id ?? null,
        rootFolderName: subtree?.name ?? null,
        allowOriginalDownload: policy.allowOriginalDownload,
        expiresAt: policy.expiresAt,
        folders: subtree ? [subtree] : [],
        totalItems: subtree?.totalCount ?? 0,
        sampleItems: page.items.map((item) => ({
          id: item.uid,
          name: item.name,
          ext: item.ext,
          modificationTime: Number(item.modification_time ?? 0),
          width: Number(item.width ?? 0),
          height: Number(item.height ?? 0),
        })),
        mediaAccess: mediaAccessFor({ kind: "admin", role: "admin", rootFolderUid: null, allowOriginalDownload: true }),
      };
    },
  });

  // ---- Admin Index Status & Autostart (keeps IndexManager.tsx 2s polling clean with 200!) ----
  app.get("/api/admin/index", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    const health = engineManager.getVaultHealth();
    const mountError = engineManager.getLastMountError();
    const isRunning = health?.lifecycleState === "RUNNING";
    const stats = vault && isRunning ? await vault.countStats().catch(() => null) : null;
    const active = engineManager.getActiveProfile();
    const dbPath = active.path ? join(active.path, "library.db") : null;
    const dbStat = dbPath ? await stat(dbPath).catch(() => null) : null;
    const snapshots = vault && isRunning ? vault.listSnapshots() : [];

    return {
      index: buildVaultIndexStatus(health, stats, mountError),
      database: {
        size: dbStat?.size ?? 0,
        modifiedAt: dbStat?.mtimeMs ?? null,
        backups: snapshots.map((s) => ({
          fileName: s.id,
          size: 0,
          createdAt: s.createdAt,
          kind: s.kind === "manual" ? ("manual" as const) : ("safety" as const),
        })),
      },
    };
  });

  app.get("/api/admin/autostart", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return getAutostartStatus(resolveProjectRoot());
  });

  app.put<{ Body: { enabled?: unknown } }>("/api/admin/autostart", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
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

  registerNotes(app, requireAdmin, (profileId) => {
    const vault = getStartupVault();
    if (!vault || profileId !== startupProfile.id) return;
    return {
      read: (id) => vault.readTextNote(id),
      save: (id, version, data) => vault.saveTextNote(id, version, data),
    };
  });
  registerCollectRoutes(app, requireAdmin);
  registerOnlineGalleryRoutes(app, requireAdmin, engineManager.dataDir);
  registerLinkQueue(app, requireAdmin, {
    root: libraryProfiles.storagePaths(startupProfile).previewCacheDir,
    active: () => engineManager.getActiveProfile().id,
    folderExists: async (id) => !!(await getStartupVault()?.getFolderTree("structure"))?.some((row) => row.uid === id),
    async save(batch, path, name, url) {
      const vault = getStartupVault();
      if (!vault || batch.profileId !== startupProfile.id) throw new ConfirmedFailure("活动图库已切换");
      const ext = extname(name);
      try {
        const item = await vault.importFile({
          sourcePath: path,
          name: basename(name, ext),
          ext: ext.slice(1),
          sourceUrl: url,
          sourceDomain: new URL(url).hostname,
          requireFolders: true,
          folderUids: batch.folderId ? [batch.folderId] : [],
        });
        return item.assetUid;
      } catch (error) {
        if (error instanceof MissingImportFolderError) throw new ConfirmedFailure(error.message);
        if (error instanceof InsufficientStorageError) throw new ConfirmedFailure("磁盘可用空间不足，请清理后重试");
        throw error;
      }
    },
  });
  app.register(async (uploads) => {
    const limit = 32 * 1024 * 1024;
    uploads.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer", bodyLimit: limit },
      (_request, body, done) => done(null, body),
    );
    uploads.post<{ Body: Buffer; Querystring: { profileId: string; folderId?: string } }>(
      "/api/vault/collect",
      {
        bodyLimit: limit,
        preParsing: async (request, reply, payload) => {
          if (!(await requireAdmin(request, reply))) return;
          return payload;
        },
      },
      async (request, reply) => {
        const vault = await requireRunningVault(reply);
        if (!vault) return;
        const { profileId, folderId } = request.query;
        if (profileId !== engineManager.getActiveProfile().id) return reply.code(409).send({ error: "活动库已切换" });
        const temp = join(vault.getCanonicalVaultRoot(), "tmp", randomUUID() + ".upload");
        try {
          const name = decodeURIComponent(String(request.headers["x-import-name"] ?? ""));
          const relative = decodeURIComponent(String(request.headers["x-import-relative-path"] ?? ""));
          const segments = relative.split("/");
          if (segments.length > 2) throw new Error("仅支持一级创作者目录");
          const error = validateImportPath(name, relative);
          if (error || !Buffer.isBuffer(request.body) || !request.body.length) throw new Error(error || "文件为空");
          if (folderId && !(await vault.getFolderTree("structure")).some((row) => row.uid === folderId))
            throw new Error("目标文件夹不存在");
          const sourceUrl = readSourceUrl(request);
          await writeFile(temp, request.body, { flag: "wx" });
          const ext = extname(name);
          const destination =
            segments.length === 2
              ? (
                  await vault.mutateFolders({
                    op: "create",
                    name: segments[0],
                    parentUid: folderId || null,
                    reuseExisting: true,
                  })
                ).folderUid
              : folderId;
          const item = await vault.importFile({
            sourcePath: temp,
            name: basename(name, ext),
            ext: ext.slice(1),
            sourceUrl,
            sourceDomain: sourceUrl && new URL(sourceUrl).hostname,
            requireFolders: true,
            folderUids: destination ? [destination] : [],
          });
          return { outcome: "completed", itemId: item.assetUid };
        } catch (error) {
          return reply.code(422).send({ error: error instanceof Error ? error.message : "写入失败" });
        } finally {
          await rm(temp, { force: true }).catch(() => undefined);
        }
      },
    );
  });

  // ---- Direct Vault Local File Import + Explicit 503 for Legacy Eagle-only Subsystems ----
  app.post<{
    Body: {
      sourcePath?: string;
      dataBase64?: string;
      name?: string;
      ext?: string;
      folderUids?: string[];
      tags?: string[];
      annotation?: string;
      requestKey?: string;
      sourceUrl?: string;
      sourceDomain?: string;
      btime?: number;
      mtime?: number;
      width?: number;
      height?: number;
    };
  }>("/api/vault/import", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const expectedVaultId = request.headers["x-vault-expected-id"];
    const activeVaultId = vault.getHealth().vaultId;
    if (expectedVaultId && expectedVaultId !== activeVaultId) {
      return reply
        .code(409)
        .send({
          error: `检测到服务端已切换图库（当前 ${activeVaultId ?? "无"} ≠ 绑定 ${expectedVaultId}），已阻断写入以防写错库`,
        });
    }
    const body = request.body ?? {};
    let sourcePath = String(body.sourcePath ?? "").trim();
    let temporaryPath: string | undefined;
    try {
      if (!sourcePath && body.dataBase64) {
        const data = Buffer.from(body.dataBase64, "base64");
        if (data.length === 0) return reply.code(400).send({ error: "dataBase64 不能为空" });
        temporaryPath = join(vault.getCanonicalVaultRoot(), "tmp", `vault-http-${randomUUID()}.upload`);
        await writeFile(temporaryPath, data, { flag: "wx" });
        sourcePath = temporaryPath;
      }
      if (!sourcePath) return reply.code(400).send({ error: "缺少 sourcePath 或 dataBase64" });
      const result = await vault.importFile({
        sourcePath,
        requestKey: body.requestKey,
        name: body.name ?? "Imported",
        ext: body.ext,
        folderUids: body.folderUids,
        tags: body.tags,
        annotation: body.annotation,
        sourceUrl: body.sourceUrl,
        sourceDomain: body.sourceDomain,
        btime: body.btime,
        mtime: body.mtime,
        width: body.width,
        height: body.height,
      });
      return reply.code(201).send({ item: result });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "导入失败" });
    } finally {
      if (temporaryPath) await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  });

  app.all("/api/admin/import*", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return reply.code(503).send({ error: "Vault-V1 模式下旧 Eagle 导入器已停用，请使用 /api/vault/import 或迁移 CLI" });
  });

  const creatorAvatars = new CreatorAvatarService(getStartupVault, cfg.avatarTransport);
  const enqueueAutoAvatars = async (vault: VaultApplicationService, creatorIds: readonly string[]) => {
    if (!creatorIds.length) return;
    try {
      const settings = await vault.creatorSettings();
      if (settings.avatar.autoFetchOnImport) {
        creatorAvatars.enqueue(vault, creatorIds, { mode: "priority", force: false });
      }
    } catch {
      // Never block creator mutations/imports on background avatar scheduling.
    }
  };
  const publications = new PublicationBackfill(() => engineManager.getVaultService());
  const creatorSync = new CreatorSync(getStartupVault, cfg.galleryTransport);
  const syncTimer = setInterval(() => {
    void creatorSync
      .tick()
      .catch(() => app.log.warn("定时同步检查未完成"));
  }, 30_000);
  syncTimer.unref();
  app.addHook("preClose", async () => {
    clearInterval(syncTimer);
    publications.stop();
    creatorAvatars.close();
    creatorSync.close();
  });
  app.post("/api/admin/creator-sync", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const body = request.body;
    if (!isRecord(body) || typeof body.profileId !== "string" || !body.profileId)
      return reply.code(400).send({ error: "缺少图库 ID" });
    const vault = await requireRunningVault(reply, body.profileId);
    if (!vault) return;
    try {
      if (body.action === "matchHomepage") {
        const { subscription } = await vault.creatorSettings();
        return await matchHomepage(body.homepage, subscription.order);
      }
      if (body.action === "inbox") return await vault.creatorReviews();
      if (body.action === "sourceDiagnostics") return await vault.creatorDiagnostics();
      if (body.action === "recheckSource") return await creatorSync.recheckSource(vault,body);
      if (body.action === "activity")
        return await creatorSync.activity(vault, typeof body.since === "number" ? body.since : 0);
      if (body.action === "preview") {
        const {provider,externalId}=body;
        if(typeof externalId!=="string" || (provider!=="pixiv" && provider!=="x" && provider!=="danbooru"))throw new CreatorInputError("无效候选");
        const name=await vault.candidateForPreview(provider,externalId);
        const controller=new AbortController();
        reply.raw.once("close",()=>controller.abort());
        return await candidateImages(provider,externalId,name,AbortSignal.any([controller.signal,AbortSignal.timeout(35000)]));
      }
      if (body.action === "recommend") {
        const controller=new AbortController();
        reply.raw.once("close",()=>controller.abort());
        const sources=await vault.creatorFollowSources();
        // A scan changes nextScan, so paginate by stable source identity.
        const cursor = typeof body.cursor === "string" ? body.cursor : "";
        const now = Date.now();
        const pending = sources
          .filter(s => body.force === true || !s.nextScan || now >= s.nextScan)
          .map(source => ({ source, key: JSON.stringify([source.creatorId, source.provider, source.tag]) }))
          .filter(item => item.key > cursor)
          .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        const batch = pending.slice(0, 4);
        let failed=0;
        for(const { source } of batch) {
          controller.signal.throwIfAborted();
          if(vault!==getStartupVault())throw new CreatorInputError("图库已切换");
          const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]);
          let entries;
          try {
            entries=source.provider==="x"?parseXFollowing(await xFollowing(source.tag,signal)):
              parseFollowing(await pixivFollowing(source.tag,signal));
          } catch {controller.signal.throwIfAborted();failed++;entries=null;}
          if(vault!==getStartupVault())throw new CreatorInputError("图库已切换");
          await vault.recordFollowScan(source,entries);
        }
        const result=await vault.creatorDiscovery();
        return {...result,found:result.candidates.filter(c=>c.via?.length).length,failed,scanned:batch.length,total:sources.length,cursor:pending.length > batch.length ? batch.at(-1)?.key : undefined};
      }
      if (
        body.action === "lookup" ||
        body.action === "discovery" ||
        body.action === "scan" ||
        body.action === "following"
      ) {
        const entries =
          body.action === "lookup"
            ? await lookupArtists(vault, body)
            : body.action === "following"
              ? body.provider==="x"
                ? parseXFollowing(await xFollowing(body.userId,AbortSignal.timeout(600_000)))
                : parseFollowing(await pixivFollowing(body.userId, AbortSignal.timeout(600_000)))
              : [];
        if (vault !== getStartupVault()) throw new CreatorInputError("图库已切换");
        return { ...(await vault.creatorDiscovery(body.action === "scan", entries)), found: entries.length };
      }
      if (
        body.action === "tasks" ||
        body.action === "enqueue" ||
        body.action === "pause" ||
        body.action === "resume" ||
        (body.action === "cancel" && (body.id !== undefined || body.batch !== undefined))
      )
        return await creatorSync.queue(vault, body);
      return await creatorSync.handle(vault, body);
    } catch (error) {
      if (error instanceof CreatorInputError) return reply.code(400).send({ error: error.message });
      const message =
        error instanceof Error && /^(gallery-dl|未找到 gallery-dl|下载内容|站点拒绝)/.test(error.message)
          ? error.message
          : "同步失败，请检查下载文件和图库状态。已保存的计划可继续。";
      return reply.code(502).send({ error: message });
    }
  });

  app.get<{ Querystring: { profileId?: string; creatorId?: string; view?: string } }>(
    "/api/admin/creators",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      if (!request.query.profileId) return reply.code(400).send({ error: "缺少图库 ID" });
      const vault = await requireRunningVault(reply, request.query.profileId);
      if (!vault) return;
      const { creatorId, view } = request.query;
      if (creatorId === undefined) {
        const mode = view === "sortStats" ? "sortStats" : view === "sidebar" ? "sidebar" : "full";
        const key = `${request.query.profileId}:${mode}:${vault.getCreatorsRevision()}`;
        const slot = `creators:${request.query.profileId}:${mode}`;
        return sendCachedJson(request, reply, creatorsJsonCache, slot, "vault-creators", key, () =>
          mode === "sortStats"
            ? vault.creatorSortStats()
            : mode === "sidebar"
              ? vault.listCreatorsSummary()
              : vault.listCreators(),
        );
      }
      if (typeof creatorId !== "string" || !creatorId) return reply.code(400).send({ error: "缺少创作者 ID" });
      return vault.creatorDetail(creatorId);
    },
  );

  app.post("/api/admin/creators", { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const input = request.body;
    if (!isRecord(input) || typeof input.profileId !== "string" || !input.profileId)
      return reply.code(400).send({ error: "缺少图库 ID" });
    const vault = await requireRunningVault(reply, input.profileId);
    if (!vault) return;
    try {
      if (input.action === "previews") {
        if (!Array.isArray(input.ids) || !input.ids.every((item): item is string => typeof item === "string")) {
          throw new CreatorInputError("缺少创作者列表");
        }
        return { previews: await vault.creatorPreviews(input.ids) };
      }
      if (input.action === "syncSettings") return await vault.creatorSettings(input.patch);
      if (input.action === "publicationStart") return publications.start(vault);
      if (input.action === "publicationStop") publications.stop(vault);
      if (input.action === "publicationStatus" || input.action === "publicationStop") return publications.status(vault);
      if (input.action === "avatarStatus") {
        return creatorAvatars.status(vault, typeof input.cursor === "number" ? input.cursor : undefined);
      }
      if (input.action === "cancelAvatars") {
        creatorAvatars.cancel();
        return { ok: true, status: creatorAvatars.status() };
      }
      if (input.action === "backfillAvatars") {
        const force = input.force === true;
        if (input.sidebar && creatorAvatars.status().running) {
          return { queued: 0, status: creatorAvatars.status() };
        }
        const ids = await vault.creatorIdsForAvatarBackfill(force);
        const queued = creatorAvatars.enqueue(vault, ids, { mode: "priority", force });
        return { queued, status: creatorAvatars.status() };
      }
      if (input.action === "fetchAvatars") {
        const creatorId = input.id;
        if (typeof creatorId !== "string" || !creatorId) throw new CreatorInputError("缺少创作者 ID");
        const site = input.site !== undefined ? (isAvatarSite(input.site) ? input.site : null) : undefined;
        if (site === null) throw new CreatorInputError("不支持的头像网站");
        const account = typeof input.account === "string" && input.account ? input.account : undefined;
        await creatorAvatars.fetchForCreator(vault, creatorId, {
          mode: "all",
          force: input.force === true,
          site,
          account,
        });
        return vault.creatorDetail(creatorId);
      }
      if (input.action === "diagnostics") {
        const device = await galleryDiagnostics();
        const { tasks, plans } = await vault.creatorTasks();
        return { ...device, plans: plans.length, failed: tasks.filter((t) => t.state === "failed").length };
      }
      if (input.action === "probe") {
        const targets = await vault.creatorProbes(input.ids);
        if (input.completeHomepage === true && !targets.length && Array.isArray(input.ids) && input.ids.length === 1) {
          const id = input.ids[0];
          const detail = await vault.creatorDetail(id);
          if (detail.remoteUrls.length === 1 && !detail.identities.some(i => i.provider === "danbooru")) {
            const homepage = detail.remoteUrls[0];
            const profile = await lookupHomepageProfile(homepage);
            if (getStartupVault() !== vault) throw new CreatorInputError("图库已切换");
            if (profile && await vault.completeHomepage(id, homepage, profile)) return { changed: 1 };
          }
        }
        const batchResults = await checkRemoteBatch(targets);
        if (request.raw.destroyed && reply.raw.destroyed) return { changed: 0 };
        if (getStartupVault() !== vault) throw new CreatorInputError("图库已切换");
        const entries = targets.flatMap((target) => {
          const findings = batchResults.get(target.id);
          return findings ? [{ probe: target, findings }] : [];
        });
        if (entries.length) await vault.saveCreatorProbesBatch(entries);
        return { changed: targets.length };
      }
      if (input.action === "reviewWorksBatch") {
        const ids = await vault.reviewWorksBatch(input);
        creatorSync.kick();
        return { ok: true, ids };
      }
      if (input.action === "approve" || (input.action === "candidate" && !input.dismiss && !input.restore && !input.creatorId)) {
        const result = await creatorSync.importCandidates(vault, input.action === "approve" ? input.entries : [input]);
        await enqueueAutoAvatars(vault, result.touchedCreatorIds);
        if (input.action === "candidate") return { ok: true, id: result.touchedCreatorIds[0], queued: result.queued };
        return result;
      }
      if (input.action === "retryFailed") {
        const result = await vault.creatorMaintenance(input);
        creatorSync.kick();
        return result;
      }
      if (
        [
          "defaults",
          "parallelism",
          "maintenance",
          "repair",
          "undo",
          "watch",
          "clearTasks",
        ].includes(String(input.action))
      ) {
        const result = await vault.creatorMaintenance(input);
        const record: unknown = result;
        if (input.action === "repair" && isRecord(record) && Array.isArray(record.touchedCreatorIds)) {
          await enqueueAutoAvatars(vault, record.touchedCreatorIds.filter((x): x is string => typeof x === "string"));
        }
        return result;
      }
      // A lookup failure must not prevent a direct subscription or a local archive.
      const profile = input.action === "addHomepage"
        ? await lookupHomepageProfile(input.homepage, input.intent === "matched" ? input.tag : undefined).catch(() => undefined)
        : undefined;
      if (input.action === "addHomepage" && getStartupVault() !== vault) throw new CreatorInputError("图库已切换");
      const id = await vault.changeCreator(input, profile);
      if (input.action === "reviewWorks") creatorSync.kick();
      if (
        (input.action === "addHomepage" && input.intent !== "archive") ||
        (input.action === "candidate" && !input.dismiss && !input.restore && id) ||
        (input.action === "setSource" && !input.remove && (input.provider === "pixiv" || input.provider === "x" || input.provider === "misskey" || input.provider === "mastodon" || input.provider === "bluesky" || input.provider === "gallery" || input.provider === "danbooru"))
      ) {
        await enqueueAutoAvatars(vault, [id]);
      }
      if (
        ((input.action === "schedule" || input.action === "saveSync") && input.hours === 0) ||
        (input.action === "update" && input.subscribed === false)
      )
        creatorSync.disable(id);
      return { ok: true, id };
    } catch (error) {
      if (error instanceof CreatorInputError) return reply.code(400).send({ error: error.message });
      throw error;
    }
  });

  // ---- Controlled CAS Media Streaming (ReadLease + Auth/Signed Token + Derived WebP Thumbnails) ----
  const registerMediaKind = (route: string, kind: "thumb" | "preview" | "original", forceDownload = false) => {
    app.get<{
      Params: { id: string };
      Querystring: { deleted?: string; access?: string; tier?: string; width?: string };
    }>(
      route,
      { compress: false },
      async (request, reply) => {
        const signed =
          kind === "thumb" || kind === "preview" ? await resolveSignedMediaAccess(request.query.access) : null;
        const access = signed ?? (await resolveAccess(request));
        if (!access) return reply.code(401).send({ error: "需要登录" });
        if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
        const vault = await requireRunningVault(reply);
        if (!vault) return;

        const rawRange =
          !forceDownload && typeof request.headers.range === "string" ? request.headers.range : undefined;
        let parsedRange: { start: number; end?: number } | undefined;
        if (rawRange && /^bytes=\d*-\d*$/i.test(rawRange.trim())) {
          const [startStr, endStr] = rawRange.trim().slice(6).split("-");
          const start = startStr ? Number(startStr) : 0;
          const end = endStr ? Number(endStr) : undefined;
          if (Number.isInteger(start) && start >= 0 && (end === undefined || (Number.isInteger(end) && end >= start))) {
            parsedRange = { start, end };
          }
        }
        const tier: "standard" | "compact" = request.query.tier === "compact" ? "compact" : "standard";
        const parsedWidth = request.query.width ? Number(request.query.width) : null;
        const thumbnailWidth =
          parsedWidth === 240 || parsedWidth === 360 || parsedWidth === 480 || parsedWidth === 640
            ? parsedWidth
            : null;
        const ifNoneMatch =
          !forceDownload && !parsedRange && typeof request.headers["if-none-match"] === "string"
            ? request.headers["if-none-match"]
            : undefined;
        const cdnMaxAgeSeconds =
          cfg.mediaCdnCache && access.kind !== "share" && kind !== "original" ? Math.max(60, cfg.mediaTokenWindowSeconds ?? 900) : 0;

        try {
          const leased = await vault.openMediaStreamWithCache({
            assetUid: request.params.id,
            kind,
            role: access.role,
            allowDeleted:
              !signed && access.role === "admin" && (request.query.deleted === "1" || request.query.deleted === "true"),
            targetKind: access.targetKind,
            rootFolderUid: access.rootFolderUid,
            allowOriginalDownload: access.allowOriginalDownload,
            tier,
            thumbnailWidth,
            range: parsedRange,
            ifNoneMatch,
          });
          if ("notModified" in leased) {
            reply.header("ETag", leased.etag);
            reply.header("Cache-Control", access.kind === "share" ? "private, no-store" : "private, max-age=31536000, immutable");
            if (cdnMaxAgeSeconds > 0) {
              reply.header("Cloudflare-CDN-Cache-Control", `public, max-age=${Math.floor(cdnMaxAgeSeconds)}`);
            }
            return reply.code(304).send();
          }
          const etagSuffix =
            kind === "thumb" && (thumbnailWidth ?? (tier === "compact" ? 360 : 480)) !== 480
              ? `-${thumbnailWidth ?? (tier === "compact" ? 360 : 480)}`
              : kind === "preview" && tier === "compact"
                ? "-1080"
                : "";
          const etag = `W/"${leased.contentHash}-${kind}${etagSuffix}"`;
          if (!forceDownload && !parsedRange && request.headers["if-none-match"] === etag) {
            leased.stream.destroy();
            leased.release();
            return reply.code(304).send();
          }
          reply.header("Content-Type", leased.mime);
          reply.header("ETag", etag);
          reply.header("Cache-Control", access.kind === "share" ? "private, no-store" : "private, max-age=31536000, immutable");
          if (cdnMaxAgeSeconds > 0) {
            reply.header("Cloudflare-CDN-Cache-Control", `public, max-age=${Math.floor(cdnMaxAgeSeconds)}`);
          }
          if (leased.mime === "image/svg+xml") {
            reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
          }
          const filename = leased.ext ? `${leased.name}.${leased.ext}` : leased.name;
          if (forceDownload) {
            reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
            reply.header("Content-Length", String(leased.size));
            return reply.send(leased.stream);
          }
          reply.header("Accept-Ranges", "bytes");
          if (leased.rangeStart !== undefined && leased.rangeEnd !== undefined) {
            reply.code(206);
            reply.header("Content-Range", `bytes ${leased.rangeStart}-${leased.rangeEnd}/${leased.totalSize}`);
            reply.header("Content-Length", String(leased.size));
            return reply.send(leased.stream);
          }
          if (kind === "original" && leased.rangeStart === undefined) {
            reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(filename)}`);
          }
          reply.header("Content-Length", String(leased.size));
          return reply.send(leased.stream);
        } catch (error) {
          const status = Number((error as { statusCode?: number }).statusCode ?? 404);
          if (status === 416) {
            const total = (error as { totalSize?: number }).totalSize;
            if (typeof total === "number") reply.header("Content-Range", `bytes */${total}`);
          }
          return reply.code(status).send({ error: error instanceof Error ? error.message : "无法读取素材文件" });
        }
      },
    );
  };

  const handleCreatorAvatarMedia = async (
    request: FastifyRequest<{ Params: { hash: string }; Querystring: { access?: string } }>,
    reply: FastifyReply,
  ) => {
    const signed = await resolveSignedMediaAccess(request.query.access);
    const access = signed ?? (await resolveAccess(request));
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.role !== "admin") return reply.code(403).send({ error: "仅管理员可访问画师头像" });
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const hash = request.params.hash.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return reply.code(400).send({ error: "头像标识无效" });
    const etag = `W/"avatar-${hash}"`;
    if (request.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }
    const blob = await vault.readCreatorAvatarBlobBytes(hash);
    if (!blob) return reply.code(404).send({ error: "头像不存在" });
    reply.header("Content-Type", blob.mime);
    reply.header("ETag", etag);
    reply.header("Cache-Control", "private, max-age=31536000, immutable");
    reply.header("Content-Length", String(blob.bytes.byteLength));
    return reply.send(blob.bytes);
  };
  app.get("/media/creator-avatar/:hash.webp", { compress: false }, handleCreatorAvatarMedia);
  app.get("/media/creator-avatar/:hash", { compress: false }, handleCreatorAvatarMedia);

  registerMediaKind("/media/:id/thumbnail", "thumb");
  registerMediaKind("/media/:id/thumbnail.webp", "thumb");
  registerMediaKind("/media/:id/preview", "preview");
  registerMediaKind("/media/:id/preview.webp", "preview");
  registerMediaKind("/media/:id/original", "original");
  registerMediaKind("/media/:id/download", "original", true);

  // ---- Library Management & Unified Safe-Eject-First Switcher ----
  app.get("/api/admin/libraries", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const active = engineManager.getActiveProfile();
    const vault = engineManager.getVaultService();
    const activeStats =
      vault && vault.getHealth().lifecycleState === "RUNNING" ? await vault.countStats().catch(() => null) : null;

    const profiles = await Promise.all(
      libraryProfiles.list().map(async (profile) => {
        const dbFilePath =
          profile.engine === "vault-v1" && profile.path
            ? join(profile.path, "library.db")
            : libraryProfiles.storagePaths(profile).databasePath;
        const databaseInfo = await stat(dbFilePath).catch(() => null);
        const isCurrent = profile.id === active.id;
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
          indexed: isCurrent ? (activeStats?.total ?? 0) : null,
          updatedAt: profile.updatedAt,
        };
      }),
    );

    return {
      activeProfileId: active.id,
      activeEngine: engineManager.getActiveEngine(),
      profiles,
      candidates: await libraryProfiles.discoverCandidates(cfg.eagleApiUrl),
    };
  });

  app.post<{ Body: { path?: unknown; repairProfileId?: unknown } }>(
    "/api/admin/libraries/validate",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const path = typeof request.body?.path === "string" ? request.body.path : "";
      if (!path) return reply.code(400).send({ error: "请输入素材库路径" });
      const validation = await libraryProfiles.validatePath(path);
      const repairProfile =
        typeof request.body?.repairProfileId === "string" ? libraryProfiles.get(request.body.repairProfileId) : null;
      return {
        ...validation,
        identity: undefined,
        identityMatch:
          validation.identity && repairProfile
            ? compareLibraryIdentity(repairProfile.identity, validation.identity)
            : "unknown",
      };
    },
  );

  app.post<{ Body: { path?: unknown; name?: unknown } }>("/api/admin/libraries", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const path = typeof request.body?.path === "string" ? request.body.path : "";
    const name = typeof request.body?.name === "string" ? request.body.name : undefined;
    try {
      const profile = await libraryProfiles.create(path, name);
      return reply.code(201).send({ profile: { ...profile, identity: undefined } });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法保存素材库" });
    }
  });

  app.put<{ Params: { id: string }; Body: { path?: unknown } }>(
    "/api/admin/libraries/:id/path",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const path = typeof request.body?.path === "string" ? request.body.path : "";
      if (request.params.id !== engineManager.getActiveProfile().id) {
        return reply.code(409).send({ error: "当前素材库已更改，请刷新后重试" });
      }
      try {
        const profile = await engineManager.withLibraryOperation(async () => {
          if (engineManager.getVaultService()) {
            throw Object.assign(new Error("请先在备份与维护中安全弹出 Vault，再修复路径"), { statusCode: 409 });
          }
          return libraryProfiles.repairPath(request.params.id, path);
        });
        return { profile: { ...profile, identity: undefined } };
      } catch (error) {
        return reply.code(Number((error as {statusCode?: number}).statusCode ?? 400))
          .send({ error: error instanceof Error ? error.message : "无法修复素材库路径" });
      }
    },
  );

  let switchScheduled = false;
  app.post<{ Params: { id: string } }>("/api/admin/libraries/:id/activate", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    if (switchScheduled) return reply.code(409).send({ error: "素材库切换已经安排" });
    if (request.params.id === engineManager.getActiveProfile().id) {
      return { scheduled: false, message: "该素材库已经处于活动状态" };
    }
    try {
      // STRICT ORDER: Stop background trash jobs -> Validate -> Safe Eject active Vault FIRST -> Persist active profile -> Schedule restart!
      await trashJobs.stopAndDrain();
      await engineManager.prepareSwitchForRestart(request.params.id);
    } catch (error) {
      const code = Number((error as { statusCode?: number }).statusCode ?? 409);
      return reply
        .code(code)
        .send({ error: error instanceof Error ? error.message : "切换前安全弹出失败，未修改活动库配置" });
    }
    switchScheduled = true;
    await reply.code(202).send({ scheduled: true, message: "已安全弹出并切换目标素材库，服务将重启以载入新引擎" });
    if (cfg.onScheduleRestart) {
      cfg.onScheduleRestart();
    }
  });

  // Register Vault-V1 control-plane routes (/api/admin/vault/* + create-vault + /api/admin/server/port)
  registerVaultRoutes(app, requireAdmin, libraryProfiles, engineManager, {
    eagleApiUrl: cfg.eagleApiUrl,
    currentPort: cfg.port,
    host: cfg.host,
    publicUrl: cfg.publicUrl,
    envPath: cfg.envPath,
    onScheduleRestart: cfg.onScheduleRestart,
    onBeforeSafeEject: () => trashJobs.stopAndDrain(),
  });

  registerRemoteAccessRoutes(app, {
    envPath: cfg.envPath,
    dataDir: engineManager.dataDir,
    activeHost: cfg.host ?? "127.0.0.1",
    activePort: cfg.port ?? 4177,
    activeAllowLanHttp: cfg.allowLanHttp ?? false,
    activeSecureCookies: cfg.secureCookies,
    activePublicUrl: cfg.publicUrl ?? "",
    requireAdmin,
    getSecurityState: async () => {
      const adminMeta = accessStore.getAdminMeta(accessFallback());
      const profileId = engineManager.getActiveProfile().id;
      const policy = accessStore.getGuestPolicy(profileId, accessFallback());
      const vault = engineManager.getVaultService();
      const folder = vault && vault.getHealth().lifecycleState === "RUNNING"
        ? await resolveVaultGuestFolder(vault, profileId)
        : null;
      return {
        adminPasswordLength: adminMeta.passwordLength,
        isDefaultAdminPassword: adminMeta.isDefaultPassword,
        guestEnabled: policy.enabled,
        guestScoped: Boolean(folder),
      };
    },
    onBeforeRestart: async () => {
      await trashJobs.stopAndDrain();
      await engineManager.safeEjectIfVault();
    },
    onScheduleRestart: cfg.onScheduleRestart,
  });

  registerSetupCenterRoutes(app, {
    dataDir: engineManager.dataDir,
    envPath: cfg.envPath,
    requireAdmin,
    getContext: async () => {
      const active = engineManager.getActiveProfile();
      const vault = engineManager.getVaultService();
      const running = Boolean(vault && vault.getHealth().lifecycleState === "RUNNING");
      const [stats, shares, syncCfg, candidates, guestFolder] = await Promise.all([
        running && vault ? vault.countStats().catch(() => null) : Promise.resolve(null),
        running && vault ? vault.listShares().catch(() => []) : Promise.resolve([]),
        running && vault ? vault.creatorSettings().catch(() => null) : Promise.resolve(null),
        libraryProfiles.discoverCandidates(cfg.eagleApiUrl).catch(() => []),
        running && vault ? resolveVaultGuestFolder(vault, active.id).catch(() => null) : Promise.resolve(null),
      ]);
      const adminMeta = accessStore.getAdminMeta(accessFallback());
      const policy = accessStore.getGuestPolicy(active.id, accessFallback());
      const snapshots = running && vault ? vault.listSnapshots() : [];
      const activeShares = shares.filter((s) => !s.revoked_at && String(s.status ?? "") === "active").length;
      return {
        engine: "vault-v1",
        profileId: active.id,
        profileName: active.name,
        profileCount: libraryProfiles.list().length,
        libraryAvailable: running && Boolean(active.path && existsSync(active.path)),
        indexedCount: stats?.total ?? 0,
        candidates: candidates
          .filter((c) => c.exists && c.path)
          .map((c) => ({ path: c.path!, name: c.path!.split(/[\\/]/).filter(Boolean).pop() || c.path!, source: c.source })),
        isDefaultAdminPassword: adminMeta.isDefaultPassword,
        adminPasswordLength: adminMeta.passwordLength,
        guestEnabled: policy.enabled,
        guestScoped: Boolean(guestFolder),
        shareCount: activeShares,
        backupCount: snapshots.length,
        syncConfigured: Boolean(syncCfg && (syncCfg as { enabled?: boolean }).enabled),
        autoConvertEnabled: Boolean(syncCfg && (syncCfg as { autoConvert?: boolean }).autoConvert),
        activeHost: cfg.host ?? "127.0.0.1",
        activePort: cfg.port ?? 4177,
        activeSecureCookies: cfg.secureCookies,
        activePublicUrl: cfg.publicUrl ?? "",
      };
    },
  });
}
