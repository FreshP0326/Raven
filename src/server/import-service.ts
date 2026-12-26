import { setTimeout as delay } from "node:timers/promises";
import { createWriteStream } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { classifyMediaType, normalizeTag } from "./media-types.js";
import {
  applyItemMetadataPatch,
  createFolderOffline,
  createTagGroupId,
  deleteFolderOffline,
  emptyTrashOffline,
  moveFolderOffline,
  moveItemsOffline,
  mutateTagGroupsOffline,
  OfflineImportUncertainError,
  readTagGroupsOffline,
  renameFolderOffline,
  restoreItemsOffline,
  trashItemsOffline,
  updateItemsMetadataOffline,
  validateLibraryRoot,
  writeItemsOffline,
  type EmptyTrashOfflineOptions,
  type OfflineImportParams,
  type OfflineItemMetadataPatch,
  type OfflineItemMetadataResult,
  type RestoredOfflineItem,
} from "./offline-import.js";
import type { EagleTagGroup } from "./types.js";

export const IMPORT_MAX_FILE_BYTES = 1024 ** 3;

type ImportWriter =
  | { kind: "eagle-api" }
  | { kind: "offline-library"; libraryRoot: string };

interface ImportBatch {
  profileId: string;
  targetFolderId: string | null;
  stagingDir: string;
  folderCache: Map<string, string>;
  foldersLoaded: boolean;
  folderLock: Promise<unknown>;
  streams: Set<Readable>;
  active: number;
  canceled: boolean;
  retainSource: boolean;
  touchedAt: number;
  writer: ImportWriter;
  offlinePending: OfflineImportParams[];
}

export type FileUploadResult =
  | { outcome: "completed"; itemId?: string }
  | { outcome: "staged" }
  | { outcome: "failed"; error: string; uncertain?: boolean };

class UncertainImportError extends Error {}
class EagleConnectionRefusedError extends Error {}

export class PartialMetadataUpdateError extends Error {
  constructor(
    message: string,
    readonly succeeded: OfflineItemMetadataResult[],
    readonly failedCount: number,
  ) {
    super(message);
  }
}

export function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<object>();
  const visit = (current: unknown): boolean => {
    if (!current || typeof current !== "object" || seen.has(current)) return false;
    seen.add(current);
    if ("code" in current && Reflect.get(current, "code") === "ECONNREFUSED") return true;
    const cause = "cause" in current ? Reflect.get(current, "cause") : null;
    if (cause && visit(cause)) return true;
    const errors: unknown = "errors" in current ? Reflect.get(current, "errors") : null;
    return Array.isArray(errors) && errors.length > 0 && errors.every(visit);
  };
  return visit(error);
}

export function validateImportPath(name: string, relativePath: string): string | null {
  const segments = relativePath.split("/");
  if (relativePath.length > 4096 || segments.at(-1) !== name) return "相对路径与文件名不一致";
  for (const segment of segments) {
    if (!segment || segment.length > 255 || segment.endsWith(".") || segment.endsWith(" ")
      || /[<>:"/\\|?*]/.test(segment) || [...segment].some((char) => char.charCodeAt(0) < 32)
      || /^(\.{1,2}|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return "文件或文件夹名称不合法";
  }
  const kind = classifyMediaType(extname(name));
  if (kind === "other") return "不支持此文件格式";
  return null;
}

/** Stages uploads outside the library and writes through Eagle or a validated offline library path. */
export class ImportService {
  private readonly batches = new Map<string, ImportBatch>();
  private readonly stagingBase: string;

  constructor(
    private readonly eagleApiUrl: string,
    private readonly getLibraryPath: () => string | null,
    readonly dataDir: string,
    private readonly activeProfileId: () => string,
  ) {
    this.stagingBase = join(dataDir, "import-staging");
  }

  async createBatch(profileId: string, targetFolderId: string | null): Promise<{ batchId: string }> {
    // The desktop window can accept a paste before the delayed startup scan resolves its library.
    const deadline = Date.now() + 3500;
    while (!this.getLibraryPath() && Date.now() < deadline && this.activeProfileId() === profileId) await delay(100);
    const id = randomUUID();
    const stagingDir = join(this.stagingBase, id);
    await mkdir(stagingDir, { recursive: true });
    this.batches.set(id, {
      profileId, targetFolderId, stagingDir, folderCache: new Map(), foldersLoaded: false, folderLock: Promise.resolve(),
      streams: new Set(), active: 0, canceled: false, retainSource: false, touchedAt: Date.now(),
      writer: { kind: "eagle-api" }, offlinePending: [],
    });
    return { batchId: id };
  }

  hasBatch(id: string): boolean { return this.batches.has(id); }

  async deleteFolder(folderId: string, profileId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) throw new Error("文件夹选择无效");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法安全删除");
    const assertWritable = async (): Promise<void> => {
      if (this.activeProfileId() !== profileId || this.getLibraryPath() !== libraryRoot) throw new Error("活动库已切换，请刷新后重试");
      try {
        await fetch(`${this.eagleApiUrl}/api/library/info`, { signal: AbortSignal.timeout(5_000) });
      } catch (error) {
        if (!isConnectionRefused(error)) throw new Error("无法确认 Eagle 已关闭，未删除文件夹");
        if (this.activeProfileId() !== profileId || this.getLibraryPath() !== libraryRoot) throw new Error("活动库已切换，请刷新后重试");
        return;
      }
      throw new Error("请先关闭 Eagle，再删除文件夹；素材原文件将保留");
    };
    await deleteFolderOffline(libraryRoot, folderId, assertWritable);
  }

  /** Shared guard: require the same active library and that Eagle is closed before touching metadata. */
  private closedGuard(profileId: string, libraryRoot: string, actionLabel = "移动素材或文件夹"): () => Promise<void> {
    return async () => {
      if (this.activeProfileId() !== profileId || this.getLibraryPath() !== libraryRoot) throw new Error("活动库已切换，请刷新后重试");
      try {
        await fetch(`${this.eagleApiUrl}/api/library/info`, { signal: AbortSignal.timeout(5_000) });
      } catch (error) {
        if (!isConnectionRefused(error)) throw new Error("无法确认 Eagle 已关闭，请稍后重试");
        if (this.activeProfileId() !== profileId || this.getLibraryPath() !== libraryRoot) throw new Error("活动库已切换，请刷新后重试");
        return;
      }
      throw new Error(actionLabel.startsWith("请先关闭") ? actionLabel : `请先关闭 Eagle，再${actionLabel}`);
    };
  }

  /** Move item memberships offline; Eagle exposes no public folder-move API so it must be closed. */
  async moveItems(params: { itemIds: string[]; sourceFolderId: string | null; targetFolderId: string | null }, profileId: string): Promise<{ moved: number }> {
    const unique = [...new Set(params.itemIds)].filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id));
    if (unique.length === 0 || unique.length !== params.itemIds.length) throw new Error("素材选择无效");
    if (unique.length > 500) throw new Error("每次最多移动 500 项，请分批选择");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法安全移动");
    return moveItemsOffline(
      { libraryRoot, itemIds: unique, sourceFolderId: params.sourceFolderId, targetFolderId: params.targetFolderId },
      this.closedGuard(profileId, libraryRoot),
    );
  }

  /** Reparent a folder offline after the same safety checks as item moves. */
  async moveFolder(params: { folderId: string; targetParentId: string | null }, profileId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(params.folderId)) throw new Error("文件夹选择无效");
    if (params.targetParentId !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(params.targetParentId)) throw new Error("目标文件夹选择无效");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法安全移动");
    await moveFolderOffline({ libraryRoot, folderId: params.folderId, targetParentId: params.targetParentId }, this.closedGuard(profileId, libraryRoot));
  }

  async createFolder(parentId: string | null, name: string, profileId: string) {
    const root = this.getLibraryPath();
    if (!root) throw new Error("未配置素材库路径");
    return createFolderOffline(root, parentId, name, this.closedGuard(profileId, root, "新建文件夹"));
  }
  /** Rename a folder offline after verifying Eagle is closed. */
  async renameFolder(params: { folderId: string; name: string }, profileId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(params.folderId)) throw new Error("文件夹选择无效");
    const trimmed = params.name.trim();
    if (!trimmed || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) throw new Error("文件夹名称无效");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法重命名文件夹");
    await renameFolderOffline({ libraryRoot, folderId: params.folderId, name: trimmed }, this.closedGuard(profileId, libraryRoot, "重命名文件夹"));
  }

  /** Update only patched fields (tags, 0..5 star rating, annotation, source URL) via Eagle API or offline metadata files. */
  async updateItemsMetadata(
    patches: OfflineItemMetadataPatch[],
    profileId: string,
    fallbacksById?: ReadonlyMap<string, { tags: string[]; annotation: string; sourceUrl: string; rating: number }>,
  ): Promise<OfflineItemMetadataResult[]> {
    if (patches.length === 0) return [];
    if (patches.length > 500) throw new Error("每次最多编辑 500 项素材，请分批操作");
    for (const entry of patches) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(entry.id)) throw new Error("素材选择无效");
      if (entry.rating !== undefined && (!Number.isInteger(entry.rating) || entry.rating < 0 || entry.rating > 5)) {
        throw new Error("星级必须是 0 到 5 的整数");
      }
      if (entry.annotation !== undefined && entry.annotation.length > 20_000) {
        throw new Error("备注长度不能超过 20000 字符");
      }
      if (entry.tags !== undefined && entry.tags.length > 200) {
        throw new Error("单个素材最多允许 200 个标签");
      }
      if (entry.sourceUrl !== undefined && entry.sourceUrl !== "") {
        if (entry.sourceUrl.length > 2048 || !/^https?:\/\//i.test(entry.sourceUrl)) {
          throw new Error("来源链接必须以 http:// 或 https:// 开头");
        }
        try {
          const parsed = new URL(entry.sourceUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new Error("来源链接必须以 http:// 或 https:// 开头");
          }
        } catch {
          throw new Error("来源链接格式无效");
        }
      }
    }
    const expectedLibraryPath = this.getLibraryPath();
    if (!expectedLibraryPath) throw new Error("未配置素材库路径，无法保存修改");
    const assertActive = (message = "活动库已切换，未继续保存"): void => {
      if (this.activeProfileId() !== profileId || this.getLibraryPath() !== expectedLibraryPath) throw new Error(message);
    };
    assertActive();

    let eagleOnline = false;
    try {
      const infoResponse = await fetch(`${this.eagleApiUrl}/api/library/info`, { signal: AbortSignal.timeout(5_000) });
      if (!infoResponse.ok) throw new Error("library-info");
      const infoBody: unknown = await infoResponse.json();
      const data = infoBody && typeof infoBody === "object" ? Reflect.get(infoBody, "data") : null;
      const library = data && typeof data === "object" ? Reflect.get(data, "library") : null;
      const actualPath = library && typeof library === "object" ? Reflect.get(library, "path") : null;
      if (typeof actualPath !== "string") throw new Error("library-path");
      const [actual, expected] = await Promise.all([realpath(actualPath), realpath(expectedLibraryPath)]);
      const normalize = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
      if (normalize(actual) !== normalize(expected)) throw new Error("library-mismatch");
      eagleOnline = true;
    } catch (error) {
      if (isConnectionRefused(error)) {
        return updateItemsMetadataOffline(expectedLibraryPath, patches, assertActive);
      }
      assertActive();
      if (error instanceof Error && error.message === "library-mismatch") throw new Error("Eagle 当前库与画廊素材库不一致，未保存修改");
      if (error instanceof Error && error.message === "library-path") throw new Error("Eagle 未返回有效库路径，未保存修改");
      if (error instanceof Error && error.message === "library-info") throw new Error("无法读取 Eagle 素材库信息，未保存修改");
      throw new Error("无法连接 Eagle，未保存修改");
    }

    if (!eagleOnline) throw new Error("无法连接 Eagle，未保存修改");
    if (patches.some(p => p.provenance || p.strategy)) throw new Error("Eagle 接口无法安全写入授权档案，请退出 Eagle 后重试");
    const results: OfflineItemMetadataResult[] = [];
    for (let index = 0; index < patches.length; index++) {
      const patch = patches[index]!;
      const remaining = patches.length - results.length;
      try {
        assertActive();
        const needsFreshInfo = (patch.addTags?.length ?? 0) > 0
          || (patch.removeTags?.length ?? 0) > 0
          || Boolean(patch.replaceTag)
          || patch.annotationMode === "append";
        let current = fallbacksById?.get(patch.id) ?? { tags: [], annotation: "", sourceUrl: "", rating: 0 };
        if (needsFreshInfo) {
          try {
            const infoRes = await fetch(`${this.eagleApiUrl}/api/item/info?id=${encodeURIComponent(patch.id)}`, {
              signal: AbortSignal.timeout(5_000),
            });
            const infoJson: unknown = await infoRes.json().catch(() => null);
            const infoData = infoJson && typeof infoJson === "object" && Reflect.get(infoJson, "status") === "success"
              ? Reflect.get(infoJson, "data")
              : null;
            if (infoData && typeof infoData === "object") {
              const rawTags = Reflect.get(infoData, "tags");
              const rawStar = Reflect.get(infoData, "star");
              current = {
                tags: Array.isArray(rawTags) ? rawTags.filter((tag): tag is string => typeof tag === "string") : current.tags,
                annotation: typeof Reflect.get(infoData, "annotation") === "string" ? String(Reflect.get(infoData, "annotation")) : current.annotation,
                sourceUrl: typeof Reflect.get(infoData, "url") === "string" ? String(Reflect.get(infoData, "url")) : current.sourceUrl,
                rating: typeof rawStar === "number" && Number.isFinite(rawStar) ? Math.max(0, Math.min(5, Math.round(rawStar))) : current.rating,
              };
            }
          } catch {
            // Fall back to DB snapshot if Eagle /api/item/info is unavailable.
          }
        }
        const merged = applyItemMetadataPatch(current, patch);
        const tagsChanged = patch.tags !== undefined
          || (patch.addTags?.length ?? 0) > 0
          || (patch.removeTags?.length ?? 0) > 0
          || Boolean(patch.replaceTag);
        const eaglePayload: Record<string, unknown> = { id: patch.id };
        if (tagsChanged) eaglePayload.tags = merged.tags;
        if (patch.annotation !== undefined) eaglePayload.annotation = merged.annotation;
        if (patch.sourceUrl !== undefined) eaglePayload.url = merged.sourceUrl;
        if (patch.rating !== undefined) eaglePayload.star = merged.rating;

        const response = await fetch(`${this.eagleApiUrl}/api/item/update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(eaglePayload),
          signal: AbortSignal.timeout(15_000),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok || !(body && typeof body === "object" && Reflect.get(body, "status") === "success")) {
          throw new Error("Eagle 未确认素材修改");
        }
        const data = Reflect.get(body, "data");
        const dataObj = data && typeof data === "object" ? data : null;
        const hasReturnedTags = Boolean(dataObj && Array.isArray(Reflect.get(dataObj, "tags")));
        const hasReturnedAnnotation = Boolean(dataObj && typeof Reflect.get(dataObj, "annotation") === "string");
        const hasReturnedUrl = Boolean(dataObj && typeof Reflect.get(dataObj, "url") === "string");
        const rawReturnedStar = dataObj ? Reflect.get(dataObj, "star") : undefined;
        const hasReturnedStar = typeof rawReturnedStar === "number" && Number.isFinite(rawReturnedStar);
        const modified = dataObj && typeof Reflect.get(dataObj, "lastModified") === "number"
          ? Number(Reflect.get(dataObj, "lastModified"))
          : Date.now();
        results.push({
          id: patch.id,
          tags: hasReturnedTags
            ? (Reflect.get(dataObj!, "tags") as unknown[]).filter((tag): tag is string => typeof tag === "string")
            : merged.tags,
          annotation: hasReturnedAnnotation
            ? String(Reflect.get(dataObj!, "annotation"))
            : merged.annotation,
          sourceUrl: hasReturnedUrl
            ? String(Reflect.get(dataObj!, "url"))
            : merged.sourceUrl,
          rating: hasReturnedStar
            ? Math.max(0, Math.min(5, Math.round(rawReturnedStar as number)))
            : merged.rating,
          modificationTime: modified,
          changedFields: {
            tags: tagsChanged || hasReturnedTags,
            annotation: patch.annotation !== undefined || hasReturnedAnnotation,
            sourceUrl: patch.sourceUrl !== undefined || hasReturnedUrl,
            rating: patch.rating !== undefined || hasReturnedStar,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Eagle 未确认素材修改";
        if (results.length > 0) {
          throw new PartialMetadataUpdateError(
            `已更新 ${results.length} 项，但剩余 ${remaining} 项保存失败：${message}`,
            results,
            remaining,
          );
        }
        throw error;
      }
    }
    return results;
  }

  async readTagGroups(): Promise<EagleTagGroup[]> {
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) return [];
    return readTagGroupsOffline(libraryRoot);
  }

  private normalizeGroupTags(tags: string[] | undefined): string[] {
    if (!tags) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of tags) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 100 || /[\r\n\0]/.test(trimmed)) continue;
      const key = normalizeTag(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
    return result;
  }

  private validateGroupColor(color: string | undefined): string | undefined {
    if (!color) return undefined;
    const trimmed = color.trim().toLowerCase();
    const allowed = new Set(["red", "orange", "yellow", "green", "aqua", "blue", "purple", "pink"]);
    if (!allowed.has(trimmed)) throw new Error("标签群组颜色无效");
    return trimmed;
  }

  async createTagGroup(params: { name: string; tags?: string[]; color?: string }, profileId: string): Promise<EagleTagGroup[]> {
    const name = params.name.trim();
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) throw new Error("标签群组名称无效");
    const tags = this.normalizeGroupTags(params.tags);
    const color = this.validateGroupColor(params.color);
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法管理标签群组");
    return mutateTagGroupsOffline(
      libraryRoot,
      (groups) => {
        if (groups.some((group) => group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
          throw new Error("已存在同名标签群组");
        }
        return [...groups, { id: createTagGroupId(), name, tags, ...(color ? { color } : {}) }];
      },
      this.closedGuard(profileId, libraryRoot, "管理标签群组"),
    );
  }

  async updateTagGroup(params: { id: string; name?: string; tags?: string[]; color?: string | null }, profileId: string): Promise<EagleTagGroup[]> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(params.id)) throw new Error("标签群组无效");
    const nextName = params.name !== undefined ? params.name.trim() : undefined;
    if (nextName !== undefined && (!nextName || nextName.length > 100 || /[\r\n\0]/.test(nextName))) {
      throw new Error("标签群组名称无效");
    }
    const nextTags = params.tags !== undefined ? this.normalizeGroupTags(params.tags) : undefined;
    const nextColor = params.color === null ? null : this.validateGroupColor(params.color);
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法管理标签群组");
    return mutateTagGroupsOffline(
      libraryRoot,
      (groups) => {
        const target = groups.find((group) => group.id === params.id);
        if (!target) throw new Error("标签群组不存在，请刷新后重试");
        if (nextName !== undefined && groups.some((group) => group.id !== params.id && group.name.toLocaleLowerCase() === nextName.toLocaleLowerCase())) {
          throw new Error("已存在同名标签群组");
        }
        return groups.map((group) => {
          if (group.id !== params.id) return group;
          const updated: EagleTagGroup = {
            id: group.id,
            name: nextName ?? group.name,
            tags: nextTags ?? group.tags,
          };
          const color = nextColor === null ? undefined : (nextColor ?? group.color);
          if (color) updated.color = color;
          return updated;
        });
      },
      this.closedGuard(profileId, libraryRoot, "管理标签群组"),
    );
  }

  async deleteTagGroup(id: string, profileId: string): Promise<EagleTagGroup[]> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("标签群组无效");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法管理标签群组");
    return mutateTagGroupsOffline(
      libraryRoot,
      (groups) => {
        if (!groups.some((group) => group.id === id)) throw new Error("标签群组不存在，请刷新后重试");
        return groups.filter((group) => group.id !== id);
      },
      this.closedGuard(profileId, libraryRoot, "管理标签群组"),
    );
  }

  /** Best-effort sync of tagsGroups in metadata.json when Eagle is closed (used after global tag rename/delete). */
  async syncTagGroupsBestEffort(mutator: (groups: EagleTagGroup[]) => EagleTagGroup[], profileId: string): Promise<boolean> {
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) return false;
    try {
      await mutateTagGroupsOffline(libraryRoot, mutator, this.closedGuard(profileId, libraryRoot, "同步标签群组"));
      return true;
    } catch {
      return false;
    }
  }

  async completeBatch(id: string): Promise<{ outcome: "completed"; itemIds?: string[] } | { outcome: "failed"; error: string; uncertain?: boolean }> {
    const batch = this.batches.get(id);
    if (!batch || batch.canceled) return { outcome: "failed", error: "批次不存在或已取消" };
    if (batch.active > 0) return { outcome: "failed", error: "文件仍在上传，请等待后提交" };
    if (batch.writer.kind !== "offline-library" || batch.offlinePending.length === 0) return { outcome: "completed" };
    const pending = batch.offlinePending.splice(0);
    batch.active++;
    let uncertain = false;
    try {
      await this.checkLibraryIdentity(batch);
      const itemIds = await writeItemsOffline(pending);
      await Promise.all(pending.map((entry) => rm(entry.stagingPath, { force: true })));
      return { outcome: "completed", itemIds };
    } catch (error) {
      uncertain = error instanceof OfflineImportUncertainError;
      if (uncertain) { batch.canceled = true; batch.retainSource = true; }
      else await Promise.all(pending.map((entry) => rm(entry.stagingPath, { force: true })));
      return { outcome: "failed", error: error instanceof Error ? error.message : "批次入库失败", uncertain };
    } finally {
      batch.active--;
      batch.touchedAt = Date.now();
      if (batch.canceled && batch.active === 0) {
        this.batches.delete(id);
        if (!batch.retainSource) await rm(batch.stagingDir, { recursive: true, force: true });
      }
    }
  }

  /** Move selected items to Eagle's recycle bin after rechecking the active library. */
  async moveItemsToTrash(itemIds: string[], profileId: string): Promise<void> {
    const unique = [...new Set(itemIds)].filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id));
    if (unique.length > 500) throw new Error("每次最多移入回收站 500 项，请分批选择");
    if (unique.length === 0 || unique.length !== itemIds.length) throw new Error("素材选择无效");
    const expectedLibraryPath = this.getLibraryPath();
    if (!expectedLibraryPath) throw new Error("未配置素材库路径，无法安全删除");
    const assertActive = (message = "活动库已切换，未继续删除"): void => {
      if (this.activeProfileId() !== profileId || this.getLibraryPath() !== expectedLibraryPath) throw new Error(message);
    };
    assertActive();
    let response: Response;
    let body: unknown;
    let dispatched = false;
    try {
      const infoResponse = await fetch(`${this.eagleApiUrl}/api/library/info`, { signal: AbortSignal.timeout(5_000) });
      if (!infoResponse.ok) throw new Error("library-info");
      const infoBody: unknown = await infoResponse.json();
      const data = infoBody && typeof infoBody === "object" ? Reflect.get(infoBody, "data") : null;
      const library = data && typeof data === "object" ? Reflect.get(data, "library") : null;
      const actualPath = library && typeof library === "object" ? Reflect.get(library, "path") : null;
      if (typeof actualPath !== "string") throw new Error("library-path");
      const [actual, expected] = await Promise.all([realpath(actualPath), realpath(expectedLibraryPath)]);
      const normalize = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
      if (normalize(actual) !== normalize(expected)) throw new Error("library-mismatch");
      assertActive();
      dispatched = true;
      response = await fetch(`${this.eagleApiUrl}/api/item/moveToTrash`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemIds: unique }),
        signal: AbortSignal.timeout(30_000),
      });
      body = await response.json();
    } catch (error) {
      if (isConnectionRefused(error)) { await trashItemsOffline(expectedLibraryPath, unique, assertActive); return; }
      assertActive();
      if (error instanceof Error && error.message === "library-mismatch") throw new Error("Eagle 当前库与画廊素材库不一致，未执行删除");
      if (error instanceof Error && error.message === "library-path") throw new Error("Eagle 未返回有效库路径，未执行删除");
      if (error instanceof Error && error.message === "library-info") throw new Error("无法读取 Eagle 素材库信息，未执行删除");
      if (dispatched) throw new Error("Eagle 删除结果未确认，请刷新素材库检查");
      throw new Error("无法连接 Eagle，未执行删除");
    }
    if (!response.ok || !(body && typeof body === "object" && Reflect.get(body, "status") === "success")) {
      throw new Error("Eagle 未确认删除，未更新画廊");
    }
    assertActive("活动库已切换，未更新画廊，请刷新素材库检查");
  }

  /** Restore soft-deleted items from Eagle's recycle bin; Eagle exposes no public restore API so it must be closed. */
  async restoreItems(itemIds: string[], profileId: string): Promise<{ restored: number; restoredItems: RestoredOfflineItem[] }> {
    const unique = [...new Set(itemIds)].filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id));
    if (unique.length > 500) throw new Error("每次最多还原 500 项，请分批选择");
    if (unique.length === 0 || unique.length !== itemIds.length) throw new Error("素材选择无效");
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法安全还原");
    return restoreItemsOffline(libraryRoot, unique, this.closedGuard(profileId, libraryRoot, "请先关闭 Eagle，再还原回收站素材"));
  }

  /** Permanently remove all trashed items on disk; Eagle exposes no public empty-trash API so it must be closed. */
  async emptyTrash(profileId: string, opts?: EmptyTrashOfflineOptions): Promise<{ deleted: number; deletedIds: string[] }> {
    const libraryRoot = this.getLibraryPath();
    if (!libraryRoot) throw new Error("未配置素材库路径，无法清空回收站");
    return emptyTrashOffline(libraryRoot, this.closedGuard(profileId, libraryRoot, "请先关闭 Eagle，再清空回收站"), opts);
  }

  async expireIdleBatches(): Promise<void> {
    for (const [id, batch] of this.batches) {
      if (batch.active === 0 && Date.now() - batch.touchedAt > 3_600_000) await this.cancelBatch(id);
    }
  }

  async uploadFile(batchId: string, name: string, relativePath: string, stream: Readable, contentLength: number, sourceUrl?: string, collect = false): Promise<FileUploadResult> {
    const batch = this.batches.get(batchId);
    if (!batch || batch.canceled) return { outcome: "failed", error: "批次不存在或已取消" };
    const invalid = validateImportPath(name, relativePath);
    if (invalid) { stream.resume(); return { outcome: "failed", error: invalid }; }
    if (contentLength > IMPORT_MAX_FILE_BYTES) { stream.resume(); return { outcome: "failed", error: "单文件上限为 1 GiB" }; }
    const stagingPath = join(batch.stagingDir, `${randomUUID()}${extname(name)}`);
    batch.active++;
    batch.streams.add(stream);
    let uncertain = false;
    let staged = false;
    let itemId: string | undefined;
    try {
      let received = 0;
      await pipeline(stream, new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          callback(received > IMPORT_MAX_FILE_BYTES ? new Error("单文件上限为 1 GiB") : null, chunk);
        },
      }), createWriteStream(stagingPath, { flags: "wx" }));
      batch.streams.delete(stream);
      if (received === 0 || (contentLength > 0 && contentLength !== received)) throw new Error("文件为空或传输不完整");

      const segments = relativePath.split("/").slice(0, -1);

      if (batch.writer.kind === "offline-library") {
        await this.checkLibraryIdentity(batch);
        batch.offlinePending.push({
          libraryRoot: batch.writer.libraryRoot,
          stagingPath, sourceUrl,
          relativePath,
          targetFolderId: batch.targetFolderId,
        });
        staged = true;
      } else {
        // API mode: use Eagle API
        try {
          await this.checkLibraryIdentity(batch);
          let folderId: string | null;
          try {
            folderId = await this.resolveFolder(batch, segments);
          } catch (error) {
            if (!isConnectionRefused(error)) throw error;
            throw new EagleConnectionRefusedError("Eagle 未启动，将直接写入当前素材库");
          }
          await this.checkLibraryIdentity(batch);
          const marker = collect ? "viewer" + randomUUID().replaceAll("-", "") : undefined;
          const response = await this.mutate("/api/item/addFromPath", {
            ...(marker ? { annotation: marker } : {}),
            ...(sourceUrl ? { website: sourceUrl } : {}),
            path: stagingPath,
            name: basename(name, extname(name)),
            ...(folderId ? { folderId } : {})
          });
          const data = response && typeof response === "object" ? Reflect.get(response, "data") : null;
          const id = data && typeof data === "object" ? Reflect.get(data, "id") : data;
          if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id)) itemId = id;
          // Never fall back to a second write once addFromPath has succeeded.
          if (marker) itemId = await this.resolveCollectionId(batch, marker, itemId).catch(() => itemId);
        } catch (error) {
          // Check if this is ECONNREFUSED at the fetch level (Eagle not running)
          const refused = error instanceof EagleConnectionRefusedError || isConnectionRefused(error);

          if (refused) {
            const currentLibraryPath = this.getLibraryPath();
            if (!currentLibraryPath) throw new Error("未配置素材库路径，无法导入");
            const libraryRoot = await validateLibraryRoot(currentLibraryPath);
            this.assertBatchActive(batch);
            batch.writer = { kind: "offline-library", libraryRoot };
            await this.checkLibraryIdentity(batch);
            batch.offlinePending.push({
              libraryRoot,
              stagingPath, sourceUrl,
              relativePath,
              targetFolderId: batch.targetFolderId,
            });
            staged = true;
          } else {
            throw error;
          }
        }
      }

      return staged ? { outcome: "staged" } : { outcome: "completed", itemId };
    } catch (error) {
      uncertain = error instanceof UncertainImportError || error instanceof OfflineImportUncertainError;
      return { outcome: "failed", error: error instanceof Error ? error.message : "导入失败", uncertain };
    } finally {
      batch.streams.delete(stream);
      batch.active--;
      batch.touchedAt = Date.now();
      // An unacknowledged Eagle write may still be reading this path. Retain its source for recovery.
      if (!uncertain && !staged) await rm(stagingPath, { force: true });
      else if (uncertain) { batch.canceled = true; batch.retainSource = true; }
      if (batch.canceled && batch.active === 0) {
        this.batches.delete(batchId);
        if (!batch.retainSource) await rm(batch.stagingDir, { recursive: true, force: true });
      }
    }
  }

  async cancelBatch(id: string): Promise<void> {
    const batch = this.batches.get(id);
    if (!batch) return;
    batch.canceled = true;
    for (const stream of batch.streams) stream.destroy(new Error("上传已取消"));
    if (batch.active === 0) {
      this.batches.delete(id);
      if (!batch.retainSource) await rm(batch.stagingDir, { recursive: true, force: true });
    }
  }

  async checkNoteLibrary(profileId: string, root: string): Promise<boolean> {
    if (this.activeProfileId() !== profileId || this.getLibraryPath() !== root) throw new Error("活动库已切换");
    try {
      await this.verifyOpenLibrary(root);
    } catch (error) {
      if (!isConnectionRefused(error)) throw error;
      if (this.activeProfileId() !== profileId || this.getLibraryPath() !== root) throw new Error("活动库已切换");
      return false;
    }
    if (this.activeProfileId() !== profileId || this.getLibraryPath() !== root) throw new Error("活动库已切换");
    return true;
  }

  private async checkLibraryIdentity(batch: ImportBatch): Promise<void> {
    this.assertBatchActive(batch);
    const expectedLibraryPath = this.getLibraryPath();
    if (!expectedLibraryPath) throw new Error("未配置素材库路径，无法安全导入");

    if (batch.writer.kind === "offline-library") {
      const libraryRoot = await realpath(expectedLibraryPath);
      const normalize = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
      if (normalize(libraryRoot) !== normalize(batch.writer.libraryRoot)) throw new Error("活动素材库路径已变化，拒绝继续导入");
      this.assertBatchActive(batch);
      return;
    }

    await this.verifyOpenLibrary(expectedLibraryPath);
    this.assertBatchActive(batch);
  }

  private async verifyOpenLibrary(expectedLibraryPath: string) {
    let body: unknown;
    try {
      const response = await fetch(`${this.eagleApiUrl}/api/library/info`, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = await response.json();
    } catch (error) {
      if (isConnectionRefused(error)) throw error;
      throw new Error("无法连接 Eagle，请在本机启动 Eagle 后重试");
    }
    const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
    const library = data && typeof data === "object" ? Reflect.get(data, "library") : null;
    const path = library && typeof library === "object" ? Reflect.get(library, "path") : null;
    if (typeof path !== "string") throw new Error("Eagle 未返回库路径，无法验证库身份");
    const [actual, expected] = await Promise.all([realpath(path), realpath(expectedLibraryPath)]);
    const normalize = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
    if (normalize(actual) !== normalize(expected)) throw new Error("Eagle 当前库与画廊素材库不一致，拒绝导入");
  }

  private assertBatchActive(batch: ImportBatch): void {
    if (batch.canceled) throw new Error("批次已取消");
    if (batch.profileId !== this.activeProfileId()) throw new Error("活动库已切换，拒绝导入");
  }

  private async resolveFolder(batch: ImportBatch, segments: string[]): Promise<string | null> {
    const resolve = async (): Promise<string | null> => {
      if (segments.length > 0 && !batch.foldersLoaded) {
        await this.checkLibraryIdentity(batch);
        const response = await fetch(`${this.eagleApiUrl}/api/folder/list`, { signal: AbortSignal.timeout(5_000) });
        const body: unknown = await response.json();
        const data: unknown = body && typeof body === "object" ? Reflect.get(body, "data") : null;
        if (!response.ok || !body || typeof body !== "object" || Reflect.get(body, "status") !== "success" || !Array.isArray(data)) {
          throw new Error("无法读取 Eagle 文件夹列表，未创建文件夹");
        }
        const collect = (folders: unknown[], parentId: string | null): void => {
          for (const folder of folders) {
            if (!folder || typeof folder !== "object") throw new Error("Eagle 文件夹数据无效");
            const id: unknown = Reflect.get(folder, "id");
            const name: unknown = Reflect.get(folder, "name");
            const children: unknown = Reflect.get(folder, "children");
            if (typeof id !== "string" || typeof name !== "string" || (children !== undefined && !Array.isArray(children))) throw new Error("Eagle 文件夹数据无效");
            batch.folderCache.set(JSON.stringify([parentId, name]), id);
            if (Array.isArray(children)) collect(children, id);
          }
        };
        collect(data, null);
        batch.foldersLoaded = true;
      }
      let parent = batch.targetFolderId;
      for (const segment of segments) {
        const key = JSON.stringify([parent, segment]);
        const cached = batch.folderCache.get(key);
        if (cached) { parent = cached; continue; }
        await this.checkLibraryIdentity(batch);
        const data = await this.mutate("/api/folder/create", { folderName: segment, ...(parent ? { parent } : {}) });
        const folder = data && typeof data === "object" ? Reflect.get(data, "data") : null;
        const id = folder && typeof folder === "object" ? Reflect.get(folder, "id") : null;
        if (typeof id !== "string" || !id) throw new UncertainImportError("Eagle 未确认文件夹 ID，请检查 Eagle 后重新导入");
        batch.folderCache.set(key, id);
        parent = id;
      }
      return parent;
    };
    const result = batch.folderLock.then(resolve);
    batch.folderLock = result.catch(() => undefined);
    return result;
  }

  private async resolveCollectionId(batch: ImportBatch, marker: string, knownId?: string): Promise<string | undefined> {
    for (const wait of [0, 150, 400, 900, 1600]) {
      if (wait) await delay(wait);
      await this.checkLibraryIdentity(batch);
      const endpoint = knownId ? "/api/item/info?id=" + knownId :
        "/api/item/list?limit=100&orderBy=-CREATEDATE" + (wait === 150 || wait === 900 ? "" : "&keyword=" + marker);
      const response = await fetch(this.eagleApiUrl + endpoint, { signal: AbortSignal.timeout(4000) }).catch(() => null);
      if (!response) continue;
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok || !result || typeof result !== "object") continue;
      const data: unknown = Reflect.get(result, "data");
      const matches = (Array.isArray(data) ? data : [data]).filter(item =>
        item && typeof item === "object" && Reflect.get(item, "annotation") === marker);
      if (matches.length !== 1) continue;
      const id: unknown = Reflect.get(matches[0], "id");
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || (knownId && knownId !== id)) continue;
      await this.checkLibraryIdentity(batch);
      await this.mutate("/api/item/update", { id, annotation: "" }).catch(() => undefined);
      return id;
    }
    return knownId;
  }

  private async mutate(endpoint: string, data: Record<string, string>): Promise<unknown> {
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(`${this.eagleApiUrl}${endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
        signal: AbortSignal.timeout(120_000),
      });
      body = await response.json();
    } catch (error) {
      if (isConnectionRefused(error)) throw new EagleConnectionRefusedError("Eagle 未启动，将直接写入当前素材库");
      throw new UncertainImportError("Eagle 响应中断或超时，结果未确认。请先检查 Eagle，避免重复导入");
    }
    const status = body && typeof body === "object" ? Reflect.get(body, "status") : null;
    if (!response.ok || status !== "success") {
      if (status === "error") throw new Error("Eagle 拒绝导入，请检查文件后重试");
      throw new UncertainImportError("Eagle 未确认结果，请先检查 Eagle，避免重复导入");
    }
    return body;
  }
}
