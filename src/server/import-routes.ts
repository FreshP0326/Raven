import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readSourceUrl, registerCollectRoutes } from "./collect-routes.js";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { ConfirmedFailure, registerLinkQueue } from "./link-queue.js";
import { Readable } from "node:stream";
import { IMPORT_MAX_FILE_BYTES, ImportService, PartialMetadataUpdateError } from "./import-service.js";
import { EmptyTrashPartialError, type OfflineItemMetadataPatch, type OfflineItemMetadataResult } from "./offline-import.js";
import type { ViewerDatabase } from "./db.js";
import { normalizeTag } from "./media-types.js";
import { parseTrashDeletion, TrashJobManager } from "./trash-job-manager.js";

type RequireAdmin = (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>;

type ImportRoutesDb = Pick<ViewerDatabase, "getFolderById" | "markDeletedMany" | "restoreItemsMany" | "purgeDeletedItems">
  & Partial<Pick<ViewerDatabase, "getItem" | "getItemsByIds" | "getItemIdsByTag" | "updateItemsMetadata" | "getFolderDetails" | "listDeletedItemIds">>;

function sanitizeTagList(raw: unknown, maxCount = 200): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > 100 || /[\r\n\0]/.test(trimmed)) return null;
    const key = normalizeTag(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length > maxCount) return null;
  }
  return result;
}

function validateSourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length > 2048 || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

import { validEdit, parseSourceProvenance } from "./source-provenance.js";

function toDbMetadataUpdates(results: OfflineItemMetadataResult[]) {
  return results.map((entry) => ({
    id: entry.id,
    provenance: entry.provenance,
    ...(entry.changedFields === undefined || entry.changedFields.tags ? { tags: entry.tags } : {}),
    ...(entry.changedFields === undefined || entry.changedFields.annotation ? { annotation: entry.annotation } : {}),
    ...(entry.changedFields === undefined || entry.changedFields.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
    ...(entry.changedFields === undefined || entry.changedFields.rating ? { rating: entry.rating } : {}),
    modificationTime: entry.modificationTime,
  }));
}

/** Admin-only raw uploads bypass buffering and remain outside the Eagle library. */
export function registerImportRoutes(
  app: FastifyInstance,
  requireAdmin: RequireAdmin,
  service: ImportService,
  activeProfileId: () => string,
  db: ImportRoutesDb,
  syncAfterMove: (profileId: string) => Promise<boolean> = async () => false,
): void {
  registerCollectRoutes(app, requireAdmin);
  registerLinkQueue(app, requireAdmin, {
    root: service.dataDir, active: activeProfileId, sync: syncAfterMove,
    folderExists: async id => !!db.getFolderById(id),
    async save(batch, path, name, url) {
      const { batchId } = await service.createBatch(batch.profileId, batch.folderId)
        .catch(() => { throw new ConfirmedFailure("无法创建导入批次，请检查活动图库"); });
      try {
        const { size } = await stat(path);
        const upload = await service.uploadFile(batchId, name, name, createReadStream(path), size, url, true);
        if (upload.outcome === "completed") return upload.itemId;
        const result = upload.outcome === "staged" ? await service.completeBatch(batchId) : upload;
        if (result.outcome === "completed") return result.itemIds?.[0];
        throw result.uncertain ? new Error(result.error) : new ConfirmedFailure(result.error);
      } finally { await service.cancelBatch(batchId); }
    },
  });
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
  app.post<{ Body: { folderId?: unknown; profileId?: unknown } }>("/api/admin/folders/delete", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { folderId, profileId } = request.body ?? {};
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) return reply.code(400).send({ error: "文件夹选择无效" });
    try {
      await service.deleteFolder(folderId, profileId);
      return { ok: true };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "文件夹删除失败" });
    }
  });
  const isFolderRef = (value: unknown): value is string | null =>
    value === null || (typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value));
  app.post<{ Body: { itemIds?: unknown; sourceFolderId?: unknown; targetFolderId?: unknown; profileId?: unknown } }>("/api/admin/items/move", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const itemIds = Reflect.get(body, "itemIds");
    const rawSource = Reflect.get(body, "sourceFolderId");
    const rawTarget = Reflect.get(body, "targetFolderId");
    const sourceFolderId = rawSource === undefined ? null : rawSource;
    const targetFolderId = rawTarget === undefined ? null : rawTarget;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    if (!Array.isArray(itemIds) || itemIds.length === 0 || itemIds.some((id) => typeof id !== "string")) return reply.code(400).send({ error: "素材选择无效" });
    if (!isFolderRef(sourceFolderId) || !isFolderRef(targetFolderId)) return reply.code(400).send({ error: "文件夹选择无效" });
    if (sourceFolderId !== null && sourceFolderId === targetFolderId) return reply.code(400).send({ error: "来源与目标相同" });
    try {
      const result = await service.moveItems({ itemIds: itemIds as string[], sourceFolderId, targetFolderId }, profileId);
      const indexed = result.moved === 0 || await syncAfterMove(profileId).catch(() => false);
      return { ok: true, moved: result.moved, indexed };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "移动失败" });
    }
  });
  app.post<{ Body: { folderId?: unknown; targetParentId?: unknown; profileId?: unknown } }>("/api/admin/folders/move", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const folderId = Reflect.get(body, "folderId");
    const rawParent = Reflect.get(body, "targetParentId");
    const targetParentId = rawParent === undefined ? null : rawParent;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) return reply.code(400).send({ error: "文件夹选择无效" });
    if (!isFolderRef(targetParentId)) return reply.code(400).send({ error: "目标文件夹选择无效" });
    if (targetParentId === folderId) return reply.code(400).send({ error: "不能将文件夹移动到自身" });
    try {
      await service.moveFolder({ folderId, targetParentId }, profileId);
      const indexed = await syncAfterMove(profileId).catch(() => false);
      return { ok: true, indexed };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "移动失败" });
    }
  });
  app.post<{ Body: { profileId?: unknown; name?: unknown; parentId?: unknown } }>(
    "/api/folders",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const { profileId, name, parentId = null } = request.body ?? {};
      if (typeof profileId !== "string" || profileId !== activeProfileId())
        return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 200 ||
        /[\r\n\0]/.test(name) ||
        (parentId !== null && (typeof parentId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(parentId)))
      )
        return reply.code(400).send({ error: "文件夹名称或父目录无效" });
      try {
        const id = await service.createFolder(parentId, name.trim(), profileId);
        const indexed = await syncAfterMove(profileId).catch(() => false);
        return reply.code(201).send({ id, indexed });
      } catch (error) {
        return reply.code(422).send({ error: error instanceof Error ? error.message : "创建失败" });
      }
    },
  );
  app.post<{ Body: { folderId?: unknown; name?: unknown; profileId?: unknown } }>("/api/admin/folders/rename", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const folderId = Reflect.get(body, "folderId");
    const name = Reflect.get(body, "name");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) return reply.code(400).send({ error: "文件夹选择无效" });
    if (typeof name !== "string" || !name.trim() || name.trim().length > 200 || /[\r\n\0]/.test(name)) {
      return reply.code(400).send({ error: "文件夹名称无效" });
    }
    try {
      await service.renameFolder({ folderId, name: name.trim() }, profileId);
      const indexed = await syncAfterMove(profileId).catch(() => false);
      return { ok: true, indexed };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "重命名失败" });
    }
  });
  app.post<{ Body: { profileId?: unknown; folderId?: unknown } }>("/api/admin/import/batch", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { profileId, folderId = null } = request.body ?? {};
    if (typeof profileId !== "string" || (folderId !== null && (typeof folderId !== "string" || !folderId))) {
      return reply.code(400).send({ error: "素材库或目标文件夹格式无效" });
    }
    if (profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    if (folderId && !db.getFolderById(folderId)) return reply.code(404).send({ error: "目标文件夹不存在" });
    return reply.code(201).send(await service.createBatch(profileId, folderId));
  });
  app.post<{ Params: { id: string } }>("/api/admin/import/batch/:id/file", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!service.hasBatch(request.params.id)) return reply.code(404).send({ error: "批次不存在或已结束" });
    let name: string;
    let relativePath: string;
    let sourceUrl: string | undefined;
    try {
      sourceUrl = readSourceUrl(request);
      const headerName = request.headers["x-import-name"];
      const headerPath = request.headers["x-import-relative-path"];
      name = typeof headerName === "string" ? decodeURIComponent(headerName) : "";
      relativePath = typeof headerPath === "string" ? decodeURIComponent(headerPath) : name;
    } catch { return reply.code(400).send({ error: "文件名或来源地址无效" }); }
    if (!name) return reply.code(400).send({ error: "缺少文件名" });
    if (!(request.body instanceof Readable)) return reply.code(415).send({ error: "需要原始文件流" });
    const length = Number(request.headers["content-length"] ?? 0);
    if (length > IMPORT_MAX_FILE_BYTES) return reply.code(413).send({ error: "单文件上限为 1 GiB" });
    const result = await service.uploadFile(request.params.id, name, relativePath, request.body, length, sourceUrl, request.headers["x-import-collect"] === "1");
    return reply.code(result.outcome === "failed" ? 422 : 200).send(result);
  });
  app.delete<{ Params: { id: string } }>("/api/admin/import/batch/:id", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    await service.cancelBatch(request.params.id);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/admin/import/batch/:id/complete", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!service.hasBatch(request.params.id)) return reply.code(404).send({ error: "批次不存在或已结束" });
    const result = await service.completeBatch(request.params.id);
    return reply.code(result.outcome === "completed" ? 200 : 422).send(result);
  });
  const trashJobs = new TrashJobManager();
  const MAX_TRASH_JOB_ITEMS = 50_000;
  const TRASH_SLICE_SIZE = 100;
  const TRASH_SLICE_YIELD_MS = 15;
  const yieldTrashSlice = (ms = TRASH_SLICE_YIELD_MS): Promise<void> =>
    ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : new Promise((resolve) => setImmediate(resolve));

  const parseEagleTrashItemIds = (raw: unknown): string[] | null => {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (typeof entry !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(entry)) return null;
      if (seen.has(entry)) continue;
      seen.add(entry);
      unique.push(entry);
      if (unique.length > MAX_TRASH_JOB_ITEMS) return null;
    }
    return unique.length > 0 ? unique : null;
  };

  app.post<{ Body: { itemIds?: unknown; profileId?: unknown } }>("/api/admin/items/trash", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const itemIds = request.body && typeof request.body === "object" ? Reflect.get(request.body, "itemIds") : null;
    const profileId = request.body && typeof request.body === "object" ? Reflect.get(request.body, "profileId") : null;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    const uniqueIds = parseEagleTrashItemIds(itemIds);
    if (!uniqueIds) return reply.code(400).send({ error: "素材选择无效" });

    if (request.headers["x-require-idle"] === "1" && trashJobs.isActive()) {
      return reply.code(409).send({ error: "回收站正在处理其他任务，请稍后重试" });
    }
    const enqueued = trashJobs.enqueue({
      kind: "trash",
      profileId,
      total: uniqueIds.length,
      run: async (control) => {
        let processed = 0;
        let succeeded = 0;
        control.update({
          phase: "moving",
          total: uniqueIds.length,
          processed: 0,
          succeeded: 0,
          skipped: 0,
          message: `正在移入回收站 (0/${uniqueIds.length})`,
        });

        for (let offset = 0; offset < uniqueIds.length; offset += TRASH_SLICE_SIZE) {
          if (control.isStopped()) return;
          if (!(await control.waitIfPaused())) return;
          const chunk = uniqueIds.slice(offset, offset + TRASH_SLICE_SIZE);
          await service.moveItemsToTrash(chunk, profileId);
          if (profileId !== activeProfileId()) {
            throw new Error("活动库已切换，未更新画廊，请刷新素材库检查");
          }
          try {
            db.markDeletedMany(chunk);
          } catch {
            throw new Error("素材已移入回收站，但画廊索引更新失败，请同步索引");
          }
          processed += chunk.length;
          succeeded += chunk.length;
          control.update({
            processed,
            succeeded,
            skipped: 0,
            message: `正在移入回收站 (${processed}/${uniqueIds.length})`,
          });
          if (offset + TRASH_SLICE_SIZE < uniqueIds.length && !control.isStopped()) {
            await yieldTrashSlice();
          }
        }

        if (!control.isStopped()) {
          control.update({ message: `已将 ${succeeded} 项素材移入回收站` });
        }
      },
    });
    return reply.code(202).send({ ok: true, accepted: true, count: uniqueIds.length, job: enqueued.job });
  });
  app.post<{ Body: { itemIds?: unknown; profileId?: unknown } }>("/api/admin/items/restore", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const itemIds = request.body && typeof request.body === "object" ? Reflect.get(request.body, "itemIds") : null;
    const profileId = request.body && typeof request.body === "object" ? Reflect.get(request.body, "profileId") : null;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    const uniqueIds = parseEagleTrashItemIds(itemIds);
    if (!uniqueIds) return reply.code(400).send({ error: "素材选择无效" });

    if (request.headers["x-require-idle"] === "1" && trashJobs.isActive()) {
      return reply.code(409).send({ error: "回收站正在处理其他任务，请稍后重试" });
    }
    const enqueued = trashJobs.enqueue({
      kind: "restore",
      profileId,
      total: uniqueIds.length,
      run: async (control) => {
        let processed = 0;
        let succeeded = 0;
        let skipped = 0;
        control.update({
          phase: "restoring",
          total: uniqueIds.length,
          processed: 0,
          succeeded: 0,
          skipped: 0,
          message: `正在还原素材 (0/${uniqueIds.length})`,
        });

        for (let offset = 0; offset < uniqueIds.length; offset += TRASH_SLICE_SIZE) {
          if (control.isStopped()) return;
          if (!(await control.waitIfPaused())) return;
          const chunk = uniqueIds.slice(offset, offset + TRASH_SLICE_SIZE);
          const result = await service.restoreItems(chunk, profileId);
          if (profileId !== activeProfileId()) {
            throw new Error("活动库已切换，未更新画廊，请刷新素材库检查");
          }
          try {
            if (result.restoredItems.length > 0) db.restoreItemsMany(result.restoredItems);
          } catch {
            throw new Error("素材已还原，但画廊索引更新失败，请同步索引");
          }
          processed += chunk.length;
          succeeded += result.restored;
          skipped += Math.max(0, chunk.length - result.restored);
          control.update({
            processed,
            succeeded,
            skipped,
            message: `正在还原素材 (${processed}/${uniqueIds.length})`,
          });
          if (offset + TRASH_SLICE_SIZE < uniqueIds.length && !control.isStopped()) {
            await yieldTrashSlice();
          }
        }

        if (!control.isStopped()) {
          control.update({ message: `已还原 ${succeeded} 项素材` });
        }
      },
    });
    return reply.code(202).send({ ok: true, accepted: true, count: uniqueIds.length, job: enqueued.job });
  });
  app.post<{ Body: { profileId?: unknown; confirmation?: unknown; itemIds?: unknown } }>("/api/admin/trash/empty", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const profileId = request.body && typeof request.body === "object" ? Reflect.get(request.body, "profileId") : null;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    const deletion = parseTrashDeletion(request.body);
    if (!deletion) return reply.code(400).send({ error: "永久删除确认或所选素材无效，每次最多选择 500 项" });
    const enqueued = trashJobs.enqueue({
      kind: deletion.kind,
      profileId,
      run: async (control) => {
        control.update({ phase: "scanning", message: "正在扫描回收站素材..." });
        const candidateIds = deletion.ids ?? db.listDeletedItemIds?.();
        try {
          const result = await service.emptyTrash(profileId, {
            candidateIds,
            sliceSize: 50,
            yieldMs: 15,
            waitIfPaused: () => control.waitIfPaused(),
            isStopped: () => control.isStopped(),
            onSliceCommitted: (sliceDeletedIds) => {
              if (sliceDeletedIds.length > 0 && profileId === activeProfileId()) {
                try {
                  db.purgeDeletedItems(sliceDeletedIds);
                } catch {
                  throw new Error("回收站文件已删除，但画廊索引更新失败，请同步索引");
                }
              }
            },
            onProgress: (p) => {
              control.update({
                phase: p.phase,
                processed: p.processed,
                total: p.total,
                succeeded: p.deletedIds.length,
                skipped: Math.max(0, p.processed - p.deletedIds.length),
                reclaimedBlobs: p.deletedIds.length,
                reclaimedBytes: p.reclaimedBytes ?? 0,
                message: p.phase === "scanning"
                  ? "正在核验回收站素材..."
                  : p.phase === "reclaiming-disk"
                    ? `正在清理磁盘文件 (${p.deletedIds.length}/${p.total})`
                    : `正在清空回收站 (${p.processed}/${p.total})`,
              });
            },
          });
          if (!control.isStopped()) {
            control.update({
              succeeded: result.deleted,
              reclaimedBlobs: result.deleted,
              message: `已彻底清理 ${result.deleted} 项素材`,
            });
          }
        } catch (error) {
          if (error instanceof EmptyTrashPartialError && error.deletedIds.length > 0 && profileId === activeProfileId()) {
            try { db.purgeDeletedItems(error.deletedIds); } catch { /* Preserve partial deletion error. */ }
          }
          throw error;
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
    if (!await requireAdmin(request, reply)) return;
    reply.header("Cache-Control", "no-store");
    return { job: trashJobs.getSnapshot() };
  });

  app.post("/api/admin/trash/pause", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const result = trashJobs.pause();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/resume", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const result = trashJobs.resume();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/stop", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const result = trashJobs.stop();
    return { ok: result.ok, job: result.job };
  });

  app.post("/api/admin/trash/dismiss", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return { ok: true, job: trashJobs.dismiss() };
  });

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/admin/items/:id", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { id } = request.params;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return reply.code(400).send({ error: "非法素材 ID" });
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    if (!db.getItem || !db.updateItemsMetadata) {
      return reply.code(500).send({ error: "数据库不支持元数据更新" });
    }
    const existing = db.getItem(id);
    if (!existing) return reply.code(404).send({ error: "素材不存在" });

    const patch: OfflineItemMetadataPatch = { id };
    if (!validEdit(body)) return reply.code(400).send({ error: "来源或授权信息无效" });
    if (body.provenance !== undefined) patch.provenance = parseSourceProvenance(body.provenance);
    if ("tags" in body) {
      const sanitized = sanitizeTagList(Reflect.get(body, "tags"), 200);
      if (!sanitized) return reply.code(400).send({ error: "标签格式无效或数量超过 200 个" });
      patch.tags = sanitized;
    }
    if ("rating" in body) {
      const rawRating = Reflect.get(body, "rating");
      if (typeof rawRating !== "number" || !Number.isInteger(rawRating) || rawRating < 0 || rawRating > 5) {
        return reply.code(400).send({ error: "星级必须是 0 到 5 的整数" });
      }
      patch.rating = rawRating;
    }
    if ("annotation" in body) {
      const rawAnnotation = Reflect.get(body, "annotation");
      if (typeof rawAnnotation !== "string" || rawAnnotation.length > 20_000) {
        return reply.code(400).send({ error: "备注格式无效或超过 20000 字符" });
      }
      patch.annotation = rawAnnotation;
    }
    if ("sourceUrl" in body) {
      const validated = validateSourceUrl(Reflect.get(body, "sourceUrl"));
      if (validated === null) return reply.code(400).send({ error: "来源链接必须是有效的 http:// 或 https:// 网址" });
      patch.sourceUrl = validated;
    }

    const fallbacks = new Map([[id, {
      tags: existing.tags,
      annotation: existing.annotation,
      sourceUrl: existing.sourceUrl,
      provenance: existing.provenance,
      rating: existing.rating,
    }]]);

    let persisted: Awaited<ReturnType<ImportService["updateItemsMetadata"]>>;
    try {
      persisted = await service.updateItemsMetadata([patch], profileId, fallbacks);
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "保存修改失败" });
    }
    if (profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    const result = persisted[0]!;
    try {
      db.updateItemsMetadata(toDbMetadataUpdates([result]));
    } catch {
      return reply.code(500).send({ error: "修改已写入素材库，但画廊索引更新失败，请同步索引" });
    }
    const refreshed = db.getItem(id);
    if (!refreshed) return reply.code(404).send({ error: "素材不存在" });
    const itemFolders = db.getFolderDetails ? db.getFolderDetails(refreshed.folders, null) : [];
    return {
      id: refreshed.id,
      name: refreshed.name,
      ext: refreshed.ext,
      size: refreshed.size,
      width: refreshed.width,
      height: refreshed.height,
      aspectRatio: refreshed.aspectRatio,
      btime: refreshed.btime,
      mtime: refreshed.mtime,
      modificationTime: refreshed.modificationTime,
      tags: refreshed.tags,
      folders: itemFolders.map((folder) => folder.path),
      folderIds: itemFolders.map((folder) => folder.id),
      annotation: refreshed.annotation,
      provenance: refreshed.provenance,
      sourceUrl: /^https?:\/\//i.test(refreshed.sourceUrl) ? refreshed.sourceUrl : "",
      palette: refreshed.palette,
      star: refreshed.star,
      rating: refreshed.rating,
      mediaType: refreshed.mediaType,
      previewCapability: refreshed.previewCapability,
    };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/admin/items/batch-update", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const includePrevious = Reflect.get(body, "includePrevious") !== false;
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    if (!db.getItemsByIds || !db.updateItemsMetadata) {
      return reply.code(500).send({ error: "数据库不支持批量更新" });
    }

    const isValidItemId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
    const isRatingInt = (v: unknown): v is number =>
      typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 5;
    const sameTagList = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((tag, index) => tag === b[index]);
    const hasAllTagsNorm = (curTags: readonly string[], expected: readonly string[]) => {
      if (expected.length === 0) return true;
      const present = new Set(curTags.map((t) => normalizeTag(t)).filter(Boolean));
      return expected.every((t) => present.has(normalizeTag(t)));
    };
    const hasNoneTagsNorm = (curTags: readonly string[], missing: readonly string[]) => {
      if (missing.length === 0) return true;
      const present = new Set(curTags.map((t) => normalizeTag(t)).filter(Boolean));
      return missing.every((t) => !present.has(normalizeTag(t)));
    };

    const rawUpdates = Reflect.get(body, "updates");
    type ParsedUpdate = {
      id: string;
      rating?: number;
      setTags?: string[];
      addTags?: string[];
      removeTags?: string[];
      expectedRating?: number;
      expectedTags?: string[];
    };
    let parsedUpdates: Map<string, ParsedUpdate> | null = null;
    if (rawUpdates !== undefined) {
      if (!Array.isArray(rawUpdates) || rawUpdates.length === 0) {
        return reply.code(400).send({ error: "批量更新条目无效" });
      }
      parsedUpdates = new Map<string, ParsedUpdate>();
      for (const rawEntry of rawUpdates) {
        if (!rawEntry || typeof rawEntry !== "object") {
          return reply.code(400).send({ error: "批量更新条目格式无效" });
        }
        const entry = rawEntry as Record<string, unknown>;
        if (!isValidItemId(entry.id)) {
          return reply.code(400).send({ error: "素材选择无效" });
        }
        const u: ParsedUpdate = { id: entry.id };
        if (entry.rating !== undefined) {
          if (!isRatingInt(entry.rating)) return reply.code(400).send({ error: "星级必须是 0 到 5 的整数" });
          u.rating = entry.rating;
        }
        if (entry.expectedRating !== undefined) {
          if (!isRatingInt(entry.expectedRating)) return reply.code(400).send({ error: "预期星级必须是 0 到 5 的整数" });
          u.expectedRating = entry.expectedRating;
        }
        if (entry.addTags !== undefined) {
          const sanitized = sanitizeTagList(entry.addTags);
          if (sanitized === null) return reply.code(400).send({ error: "标签格式无效" });
          u.addTags = sanitized;
        }
        if (entry.removeTags !== undefined) {
          const sanitized = sanitizeTagList(entry.removeTags);
          if (sanitized === null) return reply.code(400).send({ error: "标签格式无效" });
          u.removeTags = sanitized;
        }
        if (entry.setTags !== undefined) {
          const sanitized = sanitizeTagList(entry.setTags);
          if (sanitized === null) return reply.code(400).send({ error: "标签格式无效" });
          u.setTags = sanitized;
        }
        if (entry.expectedTags !== undefined) {
          if (!Array.isArray(entry.expectedTags) || entry.expectedTags.some((t) => typeof t !== "string")) {
            return reply.code(400).send({ error: "预期标签格式无效" });
          }
          u.expectedTags = entry.expectedTags as string[];
        }
        parsedUpdates.set(u.id, u);
      }
    }

    const rawItemIds = Reflect.get(body, "itemIds");
    let uniqueIds: string[];
    if (parsedUpdates) {
      uniqueIds = [...parsedUpdates.keys()];
    } else {
      if (!Array.isArray(rawItemIds) || rawItemIds.length === 0 || rawItemIds.some((id) => !isValidItemId(id))) {
        return reply.code(400).send({ error: "素材选择无效" });
      }
      uniqueIds = [...new Set(rawItemIds as string[])];
    }
    if (uniqueIds.length > 500) {
      return reply.code(400).send({ error: "每次最多批量编辑 500 项素材" });
    }

    const expectedRating = "expectedRating" in body && Reflect.get(body, "expectedRating") !== undefined
      ? Reflect.get(body, "expectedRating")
      : undefined;
    if (expectedRating !== undefined && !isRatingInt(expectedRating)) {
      return reply.code(400).send({ error: "预期星级必须是 0 到 5 的整数" });
    }
    const readExpectedTagList = (key: string): string[] | undefined | null => {
      if (!(key in body) || Reflect.get(body, key) === undefined) return undefined;
      const raw = Reflect.get(body, key);
      if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) return null;
      return raw as string[];
    };
    const expectedTags = readExpectedTagList("expectedTags");
    const expectedHasTags = readExpectedTagList("expectedHasTags");
    const expectedMissingTags = readExpectedTagList("expectedMissingTags");
    if (expectedTags === null || expectedHasTags === null || expectedMissingTags === null) {
      return reply.code(400).send({ error: "预期标签格式无效" });
    }

    const addTags = "addTags" in body ? sanitizeTagList(Reflect.get(body, "addTags")) : [];
    const removeTags = "removeTags" in body ? sanitizeTagList(Reflect.get(body, "removeTags")) : [];
    const setTags = "setTags" in body ? sanitizeTagList(Reflect.get(body, "setTags")) : undefined;
    if (addTags === null || removeTags === null || setTags === null) {
      return reply.code(400).send({ error: "标签格式无效" });
    }

    let rating: number | undefined;
    if ("rating" in body && Reflect.get(body, "rating") !== undefined) {
      const rawRating = Reflect.get(body, "rating");
      if (!isRatingInt(rawRating)) {
        return reply.code(400).send({ error: "星级必须是 0 到 5 的整数" });
      }
      rating = rawRating;
    }

    let annotation: string | undefined;
    let annotationMode: "replace" | "append" = "replace";
    if ("annotation" in body && Reflect.get(body, "annotation") !== undefined) {
      const rawAnnotation = Reflect.get(body, "annotation");
      if (typeof rawAnnotation !== "string" || rawAnnotation.length > 20_000) {
        return reply.code(400).send({ error: "备注格式无效或超过 20000 字符" });
      }
      annotation = rawAnnotation;
      const rawMode = Reflect.get(body, "annotationMode");
      if (rawMode === "append") annotationMode = "append";
    }

    let sourceUrl: string | undefined;
    if ("sourceUrl" in body && Reflect.get(body, "sourceUrl") !== undefined) {
      const validated = validateSourceUrl(Reflect.get(body, "sourceUrl"));
      if (validated === null) return reply.code(400).send({ error: "来源链接必须是有效的 http:// 或 https:// 网址" });
      sourceUrl = validated;
    }

    if (!validEdit(body)) return reply.code(400).send({ error: "来源或授权信息无效" });
    const existingItems = db.getItemsByIds(uniqueIds);
    if (existingItems.length === 0) return reply.code(404).send({ error: "未找到可编辑的素材" });

    const fallbacks = new Map(existingItems.map((item) => [item.id, {
      tags: item.tags,
      annotation: item.annotation,
      sourceUrl: item.sourceUrl,
      provenance: item.provenance,
      rating: item.rating,
    }]));

    const eligibleItems = existingItems.filter((item) => {
      const u = parsedUpdates?.get(item.id);
      if (u) {
        if (u.expectedRating !== undefined && item.rating !== u.expectedRating) return false;
        if (u.expectedTags !== undefined && !sameTagList(item.tags, u.expectedTags)) return false;
        return true;
      }
      if (expectedRating !== undefined && item.rating !== expectedRating) return false;
      if (expectedTags !== undefined && !sameTagList(item.tags, expectedTags)) return false;
      if (expectedHasTags !== undefined && !hasAllTagsNorm(item.tags, expectedHasTags)) return false;
      if (expectedMissingTags !== undefined && !hasNoneTagsNorm(item.tags, expectedMissingTags)) return false;
      return true;
    });

    const formatBatchItems = (list: Awaited<ReturnType<ImportService["updateItemsMetadata"]>>) => list.map((entry) => {
      const prev = includePrevious ? fallbacks.get(entry.id) : undefined;
      return {
        id: entry.id,
        tags: entry.tags,
        annotation: entry.annotation,
        sourceUrl: entry.sourceUrl,
        provenance: entry.provenance,
        rating: entry.rating,
        star: entry.rating > 0,
        modificationTime: entry.modificationTime,
        ...(prev
          ? {
              previous: {
                rating: prev.rating,
                star: prev.rating > 0,
                tags: [...prev.tags],
                ...(annotation !== undefined ? { annotation: prev.annotation } : {}),
                ...(sourceUrl !== undefined || body.provenance !== undefined ? { sourceUrl: prev.sourceUrl } : {}),
              },
            }
          : {}),
      };
    });

    if (eligibleItems.length === 0) {
      return {
        ok: true,
        updated: 0,
        skipped: existingItems.length,
        failed: uniqueIds.length - existingItems.length,
        items: [],
      };
    }

    const patches: OfflineItemMetadataPatch[] = eligibleItems.map((item) => {
      const u = parsedUpdates?.get(item.id);
      const entry: OfflineItemMetadataPatch = { id: item.id };
      if (u) {
        if (u.setTags !== undefined) entry.tags = [...u.setTags];
        else {
          if (u.addTags && u.addTags.length > 0) entry.addTags = u.addTags;
          if (u.removeTags && u.removeTags.length > 0) entry.removeTags = u.removeTags;
        }
        if (u.rating !== undefined) entry.rating = u.rating;
        return entry;
      }
      if (setTags !== undefined) entry.tags = [...setTags];
      else {
        if (addTags.length > 0) entry.addTags = addTags;
        if (removeTags.length > 0) entry.removeTags = removeTags;
      }
      if (annotation !== undefined) {
        entry.annotation = annotation;
        entry.annotationMode = annotationMode;
      }
      if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl;
      if (body.provenance !== undefined || body.strategy !== undefined) {
        entry.strategy = body.strategy === "overwrite" ? "overwrite" : "fill";
        if (body.provenance !== undefined) entry.provenance = parseSourceProvenance(body.provenance);
      }
      if (rating !== undefined) entry.rating = rating;
      return entry;
    });

    let persisted: Awaited<ReturnType<ImportService["updateItemsMetadata"]>>;
    try {
      persisted = await service.updateItemsMetadata(patches, profileId, fallbacks);
    } catch (error) {
      if (error instanceof PartialMetadataUpdateError) {
        if (profileId === activeProfileId() && error.succeeded.length > 0) {
          try { db.updateItemsMetadata(toDbMetadataUpdates(error.succeeded)); }
          catch { /* Report partial failure cleanly below. */ }
        }
        return reply.code(207).send({
          ok: false,
          partial: true,
          error: error.message,
          updated: error.succeeded.length,
          failed: error.failedCount,
          items: formatBatchItems(error.succeeded),
        });
      }
      return reply.code(422).send({ error: error instanceof Error ? error.message : "批量保存失败" });
    }
    if (profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    try {
      db.updateItemsMetadata(toDbMetadataUpdates(persisted));
    } catch {
      return reply.code(500).send({ error: "批量修改已写入素材库，但画廊索引更新失败，请同步索引" });
    }
    return {
      ok: true,
      updated: persisted.length,
      skipped: existingItems.length - persisted.length,
      failed: uniqueIds.length - existingItems.length,
      items: formatBatchItems(persisted),
    };
  });

  app.post<{ Body: { from?: unknown; to?: unknown; profileId?: unknown } }>("/api/admin/tags/rename", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const fromRaw = Reflect.get(body, "from");
    const toRaw = Reflect.get(body, "to");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    const from = typeof fromRaw === "string" ? fromRaw.trim() : "";
    const to = typeof toRaw === "string" ? toRaw.trim() : "";
    if (!from || !to || to.length > 100 || /[\r\n\0]/.test(to)) {
      return reply.code(400).send({ error: "标签名称无效" });
    }
    if (from === to) return { ok: true, updated: 0, tagGroupsSynced: true };
    if (!db.getItemIdsByTag || !db.getItemsByIds || !db.updateItemsMetadata) {
      return reply.code(500).send({ error: "数据库不支持标签重命名" });
    }
    const fromNorm = normalizeTag(from);
    const ids = db.getItemIdsByTag(from);
    const items = db.getItemsByIds(ids);
    const fallbacks = new Map(items.map((item) => [item.id, {
      tags: item.tags,
      annotation: item.annotation,
      sourceUrl: item.sourceUrl,
      provenance: item.provenance,
      rating: item.rating,
    }]));
    const patches: OfflineItemMetadataPatch[] = items.map((item) => ({
      id: item.id,
      replaceTag: { from, to },
    }));
    let totalUpdated = 0;
    try {
      for (let offset = 0; offset < patches.length; offset += 500) {
        const chunk = patches.slice(offset, offset + 500);
        const persisted = await service.updateItemsMetadata(chunk, profileId, fallbacks);
        if (profileId !== activeProfileId()) {
          return reply.code(409).send({ error: "活动库已切换，部分修改可能已写入，请刷新后重试" });
        }
        try {
          db.updateItemsMetadata(toDbMetadataUpdates(persisted));
        } catch {
          return reply.code(500).send({ error: "标签重命名已写入素材库，但画廊索引更新失败，请同步索引" });
        }
        totalUpdated += persisted.length;
      }
    } catch (error) {
      if (error instanceof PartialMetadataUpdateError) {
        if (profileId === activeProfileId() && error.succeeded.length > 0) {
          try { db.updateItemsMetadata(toDbMetadataUpdates(error.succeeded)); }
          catch { /* Ignore DB error during partial reporting. */ }
        }
        totalUpdated += error.succeeded.length;
        return reply.code(207).send({
          ok: false,
          partial: true,
          updated: totalUpdated,
          failed: patches.length - totalUpdated,
          tagGroupsSynced: false,
          error: error.message,
        });
      }
      if (totalUpdated > 0) {
        return reply.code(207).send({
          ok: false,
          partial: true,
          updated: totalUpdated,
          failed: patches.length - totalUpdated,
          tagGroupsSynced: false,
          error: error instanceof Error ? error.message : "部分标签重命名失败，请重试剩余素材",
        });
      }
      return reply.code(422).send({ error: error instanceof Error ? error.message : "标签重命名失败" });
    }
    const tagGroupsSynced = await service.syncTagGroupsBestEffort(
      (groups) => groups.map((group) => {
        const seen = new Set<string>();
        const nextTags: string[] = [];
        for (const current of group.tags) {
          const replaced = normalizeTag(current) === fromNorm ? to : current;
          const norm = normalizeTag(replaced);
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          nextTags.push(replaced);
        }
        return { ...group, tags: nextTags };
      }),
      profileId,
    );
    return { ok: true, updated: totalUpdated, tagGroupsSynced };
  });

  app.post<{ Body: { tag?: unknown; profileId?: unknown } }>("/api/admin/tags/delete", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const tagRaw = Reflect.get(body, "tag");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    const tag = typeof tagRaw === "string" ? tagRaw.trim() : "";
    if (!tag) return reply.code(400).send({ error: "标签名称无效" });
    if (!db.getItemIdsByTag || !db.getItemsByIds || !db.updateItemsMetadata) {
      return reply.code(500).send({ error: "数据库不支持标签删除" });
    }
    const targetNorm = normalizeTag(tag);
    const ids = db.getItemIdsByTag(tag);
    const items = db.getItemsByIds(ids);
    const fallbacks = new Map(items.map((item) => [item.id, {
      tags: item.tags,
      annotation: item.annotation,
      sourceUrl: item.sourceUrl,
      provenance: item.provenance,
      rating: item.rating,
    }]));
    const patches: OfflineItemMetadataPatch[] = items.map((item) => ({
      id: item.id,
      removeTags: [tag],
    }));
    let totalUpdated = 0;
    try {
      for (let offset = 0; offset < patches.length; offset += 500) {
        const chunk = patches.slice(offset, offset + 500);
        const persisted = await service.updateItemsMetadata(chunk, profileId, fallbacks);
        if (profileId !== activeProfileId()) {
          return reply.code(409).send({ error: "活动库已切换，部分修改可能已写入，请刷新后重试" });
        }
        try {
          db.updateItemsMetadata(toDbMetadataUpdates(persisted));
        } catch {
          return reply.code(500).send({ error: "删除标签已写入素材库，但画廊索引更新失败，请同步索引" });
        }
        totalUpdated += persisted.length;
      }
    } catch (error) {
      if (error instanceof PartialMetadataUpdateError) {
        if (profileId === activeProfileId() && error.succeeded.length > 0) {
          try { db.updateItemsMetadata(toDbMetadataUpdates(error.succeeded)); }
          catch { /* Ignore DB error during partial reporting. */ }
        }
        totalUpdated += error.succeeded.length;
        return reply.code(207).send({
          ok: false,
          partial: true,
          updated: totalUpdated,
          failed: patches.length - totalUpdated,
          tagGroupsSynced: false,
          error: error.message,
        });
      }
      if (totalUpdated > 0) {
        return reply.code(207).send({
          ok: false,
          partial: true,
          updated: totalUpdated,
          failed: patches.length - totalUpdated,
          tagGroupsSynced: false,
          error: error instanceof Error ? error.message : "部分标签删除失败，请重试剩余素材",
        });
      }
      return reply.code(422).send({ error: error instanceof Error ? error.message : "删除标签失败" });
    }
    const tagGroupsSynced = await service.syncTagGroupsBestEffort(
      (groups) => groups.map((group) => ({
        ...group,
        tags: group.tags.filter((current) => normalizeTag(current) !== targetNorm),
      })),
      profileId,
    );
    return { ok: true, updated: totalUpdated, tagGroupsSynced };
  });

  app.post<{ Body: { name?: unknown; tags?: unknown; color?: unknown; profileId?: unknown } }>("/api/admin/tag-groups", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    const name = Reflect.get(body, "name");
    const rawTags = Reflect.get(body, "tags");
    const color = Reflect.get(body, "color");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    if (typeof name !== "string" || !name.trim()) return reply.code(400).send({ error: "请输入标签群组名称" });
    const tags = rawTags === undefined ? [] : sanitizeTagList(rawTags, 1000);
    if (tags === null) return reply.code(400).send({ error: "标签列表无效" });
    try {
      const groups = await service.createTagGroup(
        { name, tags, color: typeof color === "string" ? color : undefined },
        profileId,
      );
      return reply.code(201).send({ ok: true, groups });
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "创建标签群组失败" });
    }
  });

  app.patch<{ Params: { id: string }; Body: { name?: unknown; tags?: unknown; color?: unknown; profileId?: unknown } }>("/api/admin/tag-groups/:id", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { id } = request.params;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    const name = "name" in body ? Reflect.get(body, "name") : undefined;
    const rawTags = "tags" in body ? Reflect.get(body, "tags") : undefined;
    const color = "color" in body ? Reflect.get(body, "color") : undefined;
    if (name !== undefined && typeof name !== "string") return reply.code(400).send({ error: "标签群组名称无效" });
    const tags = rawTags === undefined ? undefined : sanitizeTagList(rawTags, 1000);
    if (tags === null) return reply.code(400).send({ error: "标签列表无效" });
    if (color !== undefined && color !== null && typeof color !== "string") {
      return reply.code(400).send({ error: "标签群组颜色无效" });
    }
    try {
      const groups = await service.updateTagGroup(
        { id, name: name as string | undefined, tags, color: color as string | null | undefined },
        profileId,
      );
      return { ok: true, groups };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "更新标签群组失败" });
    }
  });

  app.delete<{ Params: { id: string }; Body: { profileId?: unknown } }>("/api/admin/tag-groups/:id", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { id } = request.params;
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const profileId = Reflect.get(body, "profileId");
    if (typeof profileId !== "string" || profileId !== activeProfileId()) {
      return reply.code(409).send({ error: "活动库已切换，请刷新后重试" });
    }
    try {
      const groups = await service.deleteTagGroup(id, profileId);
      return { ok: true, groups };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : "删除标签群组失败" });
    }
  });
  const timer = setInterval(() => {
    void service.expireIdleBatches().catch((error: unknown) => app.log.warn({ err: error }, "Import cleanup failed"));
  }, 600_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await trashJobs.stopAndDrain();
  });
}
