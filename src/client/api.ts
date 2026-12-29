import type { SimilarityCleanupMode, SimilarityCleanupSettings, SimilarityProgress, SimilarityScanResult } from "../server/similarity-cleanup";
import type { TrashJobKind, TrashJobPhase, TrashJobSnapshot, TrashJobStatus } from "../server/trash-job-manager";
import type {
  BatchMetadataUpdateResponse,
  ItemDetails,
  LibraryResponse,
  RegionAnnotation,
  TagGroup,
  TagMutationResponse,
  TagsOverviewResponse,
  TimelineBookmark,
} from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly start?: number,
    readonly end?: number,
    readonly uncertain?: boolean,
  ) {
    super(message);
  }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const { headers, ...rest } = init ?? {};
  const mergedHeaders = new Headers();
  if (rest.body !== undefined && typeof rest.body === "string") {
    mergedHeaders.set("Content-Type", "application/json");
  }
  if (headers) {
    new Headers(headers).forEach((value, key) => {
      mergedHeaders.set(key, value);
    });
  }
  const response = await fetch(url, {
    credentials: "same-origin",
    ...rest,
    headers: mergedHeaders,
  });
  if (!response.ok) {
    let message = "请求失败";
    let code: string | undefined;
    let start: number | undefined;
    let end: number | undefined;
    let uncertain: boolean | undefined;
    try {
      const body = await response.json() as { error?: string; message?: string; code?: string; start?: number; end?: number; uncertain?: boolean };
      if (body.message || body.error) message = body.message ?? body.error ?? message;
      code = body.code;
      start = body.start;
      end = body.end;
      uncertain = body.uncertain;
    } catch {
      // Keep the generic message.
    }
    throw new ApiError(message, response.status, code, start, end, uncertain);
  }
  return response.json() as Promise<T>;
}

export type FileUploadResult =
  | { outcome: "completed"; itemId?: string; itemIds?: string[] }
  | { outcome: "staged" }
  | { outcome: "failed"; error: string; uncertain?: boolean; batchExpired?: boolean };

export async function createImportBatch(profileId: string, folderId: string | null): Promise<string> {
  const result = await api<{ batchId: string }>("/api/admin/import/batch", {
    method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ profileId, folderId }),
  });
  return result.batchId;
}

export function uploadImportFile(
  batchId: string, file: File, relativePath: string,
  onProgress: (sent: number, total: number) => void,
  sourceUrl?: string,
  vault?: { profileId: string; folderId: string | null },
  collect = false,
): Promise<FileUploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const endpoint = vault
      ? "/api/vault/collect?" + new URLSearchParams({ profileId: vault.profileId, folderId: vault.folderId ?? "" })
      : "/api/admin/import/batch/" + encodeURIComponent(batchId) + "/file";
    xhr.open("POST", endpoint);
    if (collect) xhr.setRequestHeader("x-import-collect", "1");
    if (sourceUrl) xhr.setRequestHeader("x-import-source-url", encodeURIComponent(sourceUrl));
    xhr.setRequestHeader("x-raven-admin", "1");
    xhr.setRequestHeader("x-import-name", encodeURIComponent(file.name));
    xhr.setRequestHeader("x-import-relative-path", encodeURIComponent(relativePath));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded, event.total); };
    xhr.upload.onload = () => onProgress(file.size, file.size);
    xhr.onload = () => {
      try {
        const body: unknown = JSON.parse(xhr.responseText);
        if (body && typeof body === "object") {
          if (xhr.status === 200 && Reflect.get(body, "outcome") === "completed") {
            const itemId = Reflect.get(body, "itemId");
            resolve({ outcome: "completed", itemId: typeof itemId === "string" ? itemId : undefined });
            return;
          }
          if (xhr.status === 200 && Reflect.get(body, "outcome") === "staged") { resolve({ outcome: "staged" }); return; }
          const error = Reflect.get(body, "error");
          if (typeof error === "string") { resolve({ outcome: "failed", error, uncertain: Reflect.get(body, "uncertain") === true, batchExpired: xhr.status === 404 }); return; }
        }
      } catch { /* A lost response cannot establish whether Eagle imported the original. */ }
      resolve({ outcome: "failed", error: "服务器未确认结果，请先检查 Eagle", uncertain: true });
    };
    xhr.onerror = xhr.onabort = () => resolve({ outcome: "failed", error: "连接中断，结果未确认，请先检查 Eagle", uncertain: true });
    xhr.send(file);
  });
}

export async function completeImportBatch(batchId: string): Promise<FileUploadResult> {
  try { return await api<FileUploadResult>(`/api/admin/import/batch/${encodeURIComponent(batchId)}/complete`, { method: "POST", headers: { "x-raven-admin": "1" } }); }
  catch (error) {
    if (error instanceof ApiError) return { outcome: "failed", error: error.message, uncertain: error.uncertain ?? error.status >= 500 };
    return { outcome: "failed", error: "批次入库失败", uncertain: true };
  }
}

export async function cancelImportBatch(batchId: string): Promise<void> {
  await api("/api/admin/import/batch/" + encodeURIComponent(batchId), { method: "DELETE", headers: { "x-raven-admin": "1" } });
}

export type { TrashJobKind, TrashJobPhase, TrashJobSnapshot, TrashJobStatus };

export async function moveItemsToTrash(
  itemIds: string[],
  profileId: string,
  requireIdle = false,
): Promise<{ ok: boolean; accepted: boolean; count: number; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; accepted: boolean; count: number; job: TrashJobSnapshot }>("/api/admin/items/trash", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1", ...(requireIdle && { "X-Require-Idle": "1" }) },
    body: JSON.stringify({ itemIds, profileId }),
  });
}

export async function restoreItemsFromTrash(
  itemIds: string[],
  profileId: string,
  requireIdle = false,
): Promise<{ ok: boolean; accepted: boolean; count: number; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; accepted: boolean; count: number; job: TrashJobSnapshot }>("/api/admin/items/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1", ...(requireIdle && { "X-Require-Idle": "1" }) },
    body: JSON.stringify({ itemIds, profileId }),
  });
}

export async function emptyTrash(
  profileId: string,
  itemIds?: string[],
): Promise<{ ok: boolean; accepted: boolean; deduplicated?: boolean; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; accepted: boolean; deduplicated?: boolean; job: TrashJobSnapshot }>("/api/admin/trash/empty", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({
      profileId,
      confirmation: itemIds ? "DELETE_SELECTED" : "EMPTY_TRASH",
      ...(itemIds ? { itemIds } : {}),
    }),
  });
}

export async function fetchTrashJobStatus(signal?: AbortSignal): Promise<{ job: TrashJobSnapshot }> {
  return api<{ job: TrashJobSnapshot }>("/api/admin/trash/status", {
    headers: { "X-Raven-Admin": "1" },
    cache: "no-store",
    signal,
  });
}

export async function pauseTrashJob(): Promise<{ ok: boolean; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; job: TrashJobSnapshot }>("/api/admin/trash/pause", {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
}

export async function resumeTrashJob(): Promise<{ ok: boolean; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; job: TrashJobSnapshot }>("/api/admin/trash/resume", {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
}

export async function stopTrashJob(): Promise<{ ok: boolean; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; job: TrashJobSnapshot }>("/api/admin/trash/stop", {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
}

export async function dismissTrashJob(): Promise<{ ok: boolean; job: TrashJobSnapshot }> {
  return api<{ ok: boolean; job: TrashJobSnapshot }>("/api/admin/trash/dismiss", {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
}

/** Wait for the real index sync, so a completed batch can refresh its items and folders. */
export async function triggerIndexSync(): Promise<void> {
  let started = false;
  let previousSync: number | null = null;
  for (let attempt = 0; attempt < 240; attempt++) {
    const health = await api<{ index: { operation: string; lastSyncAt: number | null } }>("/api/health");
    if (health.index.operation === "idle") {
      if (started) {
        if (health.index.lastSyncAt === previousSync) throw new Error("索引未完成同步");
        return;
      }
      previousSync = health.index.lastSyncAt;
      try {
        await api("/api/admin/index/sync", { method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" }, body: "{}" });
        started = true;
      } catch (error) { if (!(error instanceof ApiError) || error.status !== 409) throw error; }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("索引仍在同步，请稍后刷新");
}

/** Delete folder structure while retaining the original media files. */
export async function deleteFolder(folderId: string, profileId: string): Promise<void> {
  await api("/api/admin/folders/delete", {
    method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ folderId, profileId }),
  });
}

/** Add item memberships to a target folder and drop the current source membership. */
export async function moveItemsToFolder(
  itemIds: string[],
  sourceFolderId: string | null,
  targetFolderId: string | null,
  profileId: string,
): Promise<{ moved: number; indexed: boolean; changedIds?: string[] }> {
  return api<{ moved: number; indexed: boolean; changedIds?: string[] }>("/api/admin/items/move", {
    method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ itemIds, sourceFolderId, targetFolderId, profileId }),
  });
}

/** Reparent a folder while keeping its subtree intact. */
export async function moveFolderToParent(
  folderId: string,
  targetParentId: string | null,
  profileId: string,
): Promise<{ indexed: boolean }> {
  return api<{ indexed: boolean }>("/api/admin/folders/move", {
    method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ folderId, targetParentId, profileId }),
  });
}

/** Rename a folder in the active library. */
export async function renameFolder(
  folderId: string,
  name: string,
  profileId: string,
): Promise<{ indexed: boolean }> {
  return api<{ indexed: boolean }>("/api/admin/folders/rename", {
    method: "POST", headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ folderId, name, profileId }),
  });
}

/** Update tags, 0..5 star rating, annotation, or sourceUrl for a single item. */
export async function updateItemMetadata(
  itemId: string,
  patch: {
    tags?: string[];
    rating?: number;
    annotation?: string;
    sourceUrl?: string;
    provenance?: import("../server/source-provenance").SourceProvenance;
  },
  profileId: string,
): Promise<ItemDetails> {
  return api<ItemDetails>(`/api/admin/items/${encodeURIComponent(itemId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ ...patch, profileId }),
  });
}

export interface BatchMetadataPerItemUpdate {
  id: string;
  rating?: number;
  setTags?: string[];
  addTags?: string[];
  removeTags?: string[];
  expectedRating?: number;
  expectedTags?: string[];
}

/** Batch-update tags, rating, annotation, or sourceUrl across multiple items. */
export async function batchUpdateItemsMetadata(params: {
  itemIds: string[];
  profileId: string;
  addTags?: string[];
  removeTags?: string[];
  setTags?: string[];
  rating?: number;
  annotation?: string;
  annotationMode?: "replace" | "append";
  sourceUrl?: string;
  provenance?: import("../server/source-provenance").SourceProvenance;
  strategy?: "fill" | "overwrite";
  includePrevious?: boolean;
  expectedRating?: number;
  expectedTags?: string[];
  expectedHasTags?: string[];
  expectedMissingTags?: string[];
  updates?: BatchMetadataPerItemUpdate[];
}): Promise<BatchMetadataUpdateResponse> {
  return api<BatchMetadataUpdateResponse>("/api/admin/items/batch-update", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify(params),
  });
}

/** Load all library tags, usage counts, and tag groups. */
export async function fetchTagsOverview(): Promise<TagsOverviewResponse> {
  return api<TagsOverviewResponse>("/api/tags");
}

/** Rename a tag globally across all items (and tag groups when Eagle is closed). */
export async function renameTag(from: string, to: string, profileId: string): Promise<TagMutationResponse> {
  return api<TagMutationResponse>("/api/admin/tags/rename", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ from, to, profileId }),
  });
}

/** Delete a tag globally from all items (and tag groups when Eagle is closed). */
export async function deleteTag(tag: string, profileId: string): Promise<TagMutationResponse> {
  return api<TagMutationResponse>("/api/admin/tags/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ tag, profileId }),
  });
}

/** Create a tag group in metadata.json. */
export async function createTagGroup(
  params: { name: string; tags?: string[]; color?: string },
  profileId: string,
): Promise<{ ok: boolean; groups: TagGroup[] }> {
  return api<{ ok: boolean; groups: TagGroup[] }>("/api/admin/tag-groups", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ ...params, profileId }),
  });
}

/** Update a tag group's name, tags, or color. */
export async function updateTagGroup(
  id: string,
  params: { name?: string; tags?: string[]; color?: string | null },
  profileId: string,
): Promise<{ ok: boolean; groups: TagGroup[] }> {
  return api<{ ok: boolean; groups: TagGroup[] }>(`/api/admin/tag-groups/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ ...params, profileId }),
  });
}

/** Delete a tag group (tags on items remain intact). */
export async function deleteTagGroup(id: string, profileId: string): Promise<{ ok: boolean; groups: TagGroup[] }> {
  return api<{ ok: boolean; groups: TagGroup[] }>(`/api/admin/tag-groups/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify({ profileId }),
  });
}

// ── Region Annotations ──────────────────────────────────────────

export async function fetchRegionAnnotations(itemId: string, signal?: AbortSignal): Promise<RegionAnnotation[]> {
  const result = await api<{ annotations: RegionAnnotation[] }>(`/api/items/${encodeURIComponent(itemId)}/annotations`, { signal });
  return result.annotations;
}

export async function createRegionAnnotation(
  itemId: string,
  input: { x: number; y: number; width: number; height: number; note: string; color: string },
): Promise<RegionAnnotation> {
  const result = await api<{ annotation: RegionAnnotation }>(`/api/admin/items/${encodeURIComponent(itemId)}/annotations`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify(input),
  });
  return result.annotation;
}

export async function updateRegionAnnotation(
  itemId: string,
  annotationId: string,
  patch: Partial<{ x: number; y: number; width: number; height: number; note: string; color: string }>,
): Promise<RegionAnnotation> {
  const result = await api<{ annotation: RegionAnnotation }>(
    `/api/admin/items/${encodeURIComponent(itemId)}/annotations/${encodeURIComponent(annotationId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
      body: JSON.stringify(patch),
    },
  );
  return result.annotation;
}

export async function deleteRegionAnnotation(itemId: string, annotationId: string): Promise<void> {
  await api(`/api/admin/items/${encodeURIComponent(itemId)}/annotations/${encodeURIComponent(annotationId)}`, {
    method: "DELETE",
    headers: { "x-raven-admin": "1" },
  });
}

// ── Timeline Bookmarks ──────────────────────────────────────────

export async function fetchTimelineBookmarks(itemId: string, signal?: AbortSignal): Promise<TimelineBookmark[]> {
  const result = await api<{ bookmarks: TimelineBookmark[] }>(`/api/items/${encodeURIComponent(itemId)}/timeline-bookmarks`, { signal });
  return result.bookmarks;
}

export async function createTimelineBookmark(
  itemId: string,
  input: { timeSec: number; frameIndex?: number | null; note: string; color: string },
): Promise<TimelineBookmark> {
  const result = await api<{ bookmark: TimelineBookmark }>(`/api/admin/items/${encodeURIComponent(itemId)}/timeline-bookmarks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
    body: JSON.stringify(input),
  });
  return result.bookmark;
}

export async function updateTimelineBookmark(
  itemId: string,
  bookmarkId: string,
  patch: Partial<{ timeSec: number; frameIndex: number | null; note: string; color: string }>,
): Promise<TimelineBookmark> {
  const result = await api<{ bookmark: TimelineBookmark }>(
    `/api/admin/items/${encodeURIComponent(itemId)}/timeline-bookmarks/${encodeURIComponent(bookmarkId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-raven-admin": "1" },
      body: JSON.stringify(patch),
    },
  );
  return result.bookmark;
}

export async function deleteTimelineBookmark(itemId: string, bookmarkId: string): Promise<void> {
  await api(`/api/admin/items/${encodeURIComponent(itemId)}/timeline-bookmarks/${encodeURIComponent(bookmarkId)}`, {
    method: "DELETE",
    headers: { "x-raven-admin": "1" },
  });
}

export async function fetchSimilaritySettings(): Promise<SimilarityCleanupSettings> {
  return api<SimilarityCleanupSettings>("/api/admin/similarity/settings", { headers: { "X-Raven-Admin": "1" } });
}

export async function saveSimilaritySettings(patch: Partial<SimilarityCleanupSettings>): Promise<SimilarityCleanupSettings> {
  return api<SimilarityCleanupSettings>("/api/admin/similarity/settings", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" }, body: JSON.stringify(patch),
  });
}

export async function startSimilarityScan(input: { folderId?: string | null; mode?: SimilarityCleanupMode; threshold?: number; resume?: boolean }): Promise<{ started: boolean; runId: string | null; message: string }> {
  return api<{ started: boolean; runId: string | null; message: string }>("/api/admin/similarity/scan", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" }, body: JSON.stringify(input),
  });
}

export async function fetchSimilarityStatus(): Promise<{ progress: SimilarityProgress; result: SimilarityScanResult | null }> {
  return api<{ progress: SimilarityProgress; result: SimilarityScanResult | null }>("/api/admin/similarity/status", { headers: { "X-Raven-Admin": "1" } });
}

const RESTART_TIMEOUT_MS = 120_000;

export async function activateLibraryAndWait(profileId: string): Promise<void> {
  const result = await api<{ scheduled: boolean }>(`/api/admin/libraries/${encodeURIComponent(profileId)}/activate`, {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
  if (!result.scheduled) {
    return;
  }

  await waitForLibraryRestart(profileId);
}

export async function waitForLibraryRestart(profileId: string): Promise<void> {
  const deadline = Date.now() + RESTART_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    try {
      const active = await api<LibraryResponse>("/api/library?fresh=1", { cache: "no-store" });
      if (active.profileId === profileId) {
        window.location.reload();
        return;
      }
    } catch {
      // The service briefly drops its connection while loading the new library.
    }
  }
  throw new Error("素材库服务未能在时限内恢复");
}
