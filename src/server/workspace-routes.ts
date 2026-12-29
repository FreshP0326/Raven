import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ViewerDatabase } from "./db.js";

export interface WorkspaceAccessContext {
  role: "admin" | "guest" | "share";
  rootFolderId?: string | null;
}

export interface WorkspaceRoutesDeps {
  getDb: () => ViewerDatabase;
  accessContext: (request: FastifyRequest) => WorkspaceAccessContext | null;
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>;
  ensureFolderScopeReady: () => Promise<void>;
}

const ITEM_ID_PATTERN = /^[A-Za-z0-9-]{6,64}$/;
const UUID_OR_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{3,8}$/;

const MAX_NOTE_LENGTH = 2000;
const MAX_TIMELINE_BOOKMARKS_PER_ITEM = 200;
const MAX_TIME_SEC = 86_400 * 7; // 7 days

function sanitizeTimeSec(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_TIME_SEC) return null;
  return value;
}

function sanitizeFrameIndex(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10_000_000) return undefined;
  return Math.trunc(value);
}

function clampUnit(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(1, num));
}

function sanitizeColor(value: unknown, fallback = "#6ee7b7"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return COLOR_PATTERN.test(trimmed) ? trimmed : fallback;
}

function sanitizeNote(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length > MAX_NOTE_LENGTH) return null;
  return trimmed;
}

export function registerWorkspaceRoutes(app: FastifyInstance, deps: WorkspaceRoutesDeps): void {
  // ── Image Region Annotations ───────────────────────────────────

  app.get<{ Params: { id: string } }>("/api/items/:id/annotations", async (request, reply) => {
    const access = deps.accessContext(request);
    if (!access) return reply.code(401).send({ error: "未登录" });
    const { id } = request.params;
    if (!ITEM_ID_PATTERN.test(id)) return reply.code(400).send({ error: "非法素材 ID" });
    const db = deps.getDb();
    const item = db.getItem(id);
    if (!item) return reply.code(404).send({ error: "素材不存在" });
    if (access.rootFolderId) {
      await deps.ensureFolderScopeReady();
      if (!db.isItemInFolderScope(id, access.rootFolderId)) {
        return reply.code(404).send({ error: "素材不存在" });
      }
    }
    return { annotations: db.listRegionAnnotations(id) };
  });

  registerAnnotationWrites(app, deps.requireAdmin, () => deps.getDb());

  // ── Timeline Bookmarks (Video / GIF / Audio) ───────────────────

  app.get<{ Params: { id: string } }>("/api/items/:id/timeline-bookmarks", async (request, reply) => {
    const access = deps.accessContext(request);
    if (!access) return reply.code(401).send({ error: "未登录" });
    const { id } = request.params;
    if (!ITEM_ID_PATTERN.test(id)) return reply.code(400).send({ error: "非法素材 ID" });
    const db = deps.getDb();
    const item = db.getItem(id);
    if (!item) return reply.code(404).send({ error: "素材不存在" });
    if (access.rootFolderId) {
      await deps.ensureFolderScopeReady();
      if (!db.isItemInFolderScope(id, access.rootFolderId)) {
        return reply.code(404).send({ error: "素材不存在" });
      }
    }
    return { bookmarks: db.listTimelineBookmarks(id) };
  });

  app.post<{
    Params: { id: string };
    Body: { timeSec?: unknown; frameIndex?: unknown; note?: unknown; color?: unknown };
  }>("/api/admin/items/:id/timeline-bookmarks", async (request, reply) => {
    if (!await deps.requireAdmin(request, reply)) return;
    const { id } = request.params;
    if (!ITEM_ID_PATTERN.test(id)) return reply.code(400).send({ error: "非法素材 ID" });
    const db = deps.getDb();
    if (!db.getItem(id)) return reply.code(404).send({ error: "素材不存在" });
    if (db.countTimelineBookmarks(id) >= MAX_TIMELINE_BOOKMARKS_PER_ITEM) {
      return reply.code(400).send({ error: `单个素材最多添加 ${MAX_TIMELINE_BOOKMARKS_PER_ITEM} 条时间轴书签` });
    }
    const body = request.body ?? {};
    const timeSec = sanitizeTimeSec(body.timeSec);
    const note = sanitizeNote(body.note ?? "");
    if (timeSec === null || note === null) {
      return reply.code(400).send({ error: "时间轴书签参数无效" });
    }
    const frameIndex = body.frameIndex === undefined ? null : sanitizeFrameIndex(body.frameIndex);
    if (frameIndex === undefined) {
      return reply.code(400).send({ error: "帧索引参数无效" });
    }
    const color = sanitizeColor(body.color, "#6ee7b7");
    const bookmark = db.createTimelineBookmark({
      itemId: id,
      timeSec,
      frameIndex,
      note,
      color,
    });
    return reply.code(201).send({ bookmark });
  });

  app.patch<{
    Params: { id: string; bookmarkId: string };
    Body: { timeSec?: unknown; frameIndex?: unknown; note?: unknown; color?: unknown };
  }>("/api/admin/items/:id/timeline-bookmarks/:bookmarkId", async (request, reply) => {
    if (!await deps.requireAdmin(request, reply)) return;
    const { id, bookmarkId } = request.params;
    if (!ITEM_ID_PATTERN.test(id) || !UUID_OR_ID_PATTERN.test(bookmarkId)) {
      return reply.code(400).send({ error: "非法参数" });
    }
    const body = request.body ?? {};
    const patch: Partial<{ timeSec: number; frameIndex: number | null; note: string; color: string }> = {};
    if (body.timeSec !== undefined) {
      const timeSec = sanitizeTimeSec(body.timeSec);
      if (timeSec === null) return reply.code(400).send({ error: "时间戳无效" });
      patch.timeSec = timeSec;
    }
    if (body.frameIndex !== undefined) {
      const frameIndex = sanitizeFrameIndex(body.frameIndex);
      if (frameIndex === undefined) return reply.code(400).send({ error: "帧索引无效" });
      patch.frameIndex = frameIndex;
    }
    if (body.note !== undefined) {
      const note = sanitizeNote(body.note);
      if (note === null) return reply.code(400).send({ error: "批注内容过长或无效" });
      patch.note = note;
    }
    if (body.color !== undefined) {
      if (typeof body.color !== "string" || !COLOR_PATTERN.test(body.color.trim())) {
        return reply.code(400).send({ error: "书签颜色无效" });
      }
      patch.color = body.color.trim();
    }
    const db = deps.getDb();
    if (!db.getItem(id)) return reply.code(404).send({ error: "素材不存在" });
    const updated = db.updateTimelineBookmark(id, bookmarkId, patch);
    if (!updated) return reply.code(404).send({ error: "时间轴书签不存在" });
    return { bookmark: updated };
  });

  app.delete<{ Params: { id: string; bookmarkId: string } }>(
    "/api/admin/items/:id/timeline-bookmarks/:bookmarkId",
    async (request, reply) => {
      if (!await deps.requireAdmin(request, reply)) return;
      const { id, bookmarkId } = request.params;
      if (!ITEM_ID_PATTERN.test(id) || !UUID_OR_ID_PATTERN.test(bookmarkId)) {
        return reply.code(400).send({ error: "非法参数" });
      }
      const db = deps.getDb();
      if (!db.getItem(id)) return reply.code(404).send({ error: "素材不存在" });
      const deleted = db.deleteTimelineBookmark(id, bookmarkId);
      if (!deleted) return reply.code(404).send({ error: "时间轴书签不存在" });
      return { ok: true };
    },
  );
}

type AnnotationStore = {
  [K in "createRegionAnnotation" | "updateRegionAnnotation" | "deleteRegionAnnotation"]:
    (...args: Parameters<ViewerDatabase[K]>) => ReturnType<ViewerDatabase[K]> | Promise<ReturnType<ViewerDatabase[K]> | null>;
};

export function registerAnnotationWrites(
  app: FastifyInstance,
  requireAdmin: WorkspaceRoutesDeps["requireAdmin"],
  getStore: (reply: FastifyReply) => AnnotationStore | null | Promise<AnnotationStore | null>,
) {
  app.post<{
    Params: { id: string };
    Body: { x?: unknown; y?: unknown; width?: unknown; height?: unknown; note?: unknown; color?: unknown };
  }>("/api/admin/items/:id/annotations", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { id } = request.params;
    if (!ITEM_ID_PATTERN.test(id)) return reply.code(400).send({ error: "非法素材 ID" });
    const body = request.body ?? {};
    const x = clampUnit(body.x);
    const y = clampUnit(body.y);
    const width = clampUnit(body.width ?? 0);
    const height = clampUnit(body.height ?? 0);
    const note = sanitizeNote(body.note ?? "");
    if (x === null || y === null || width === null || height === null || note === null) {
      return reply.code(400).send({ error: "区域批注参数无效" });
    }
    const clampedWidth = Math.min(width, 1 - x);
    const clampedHeight = Math.min(height, 1 - y);
    const color = sanitizeColor(body.color, "#6ee7b7");
    const store = await getStore(reply);
    if (!store) return;
    const annotation = await store.createRegionAnnotation({
      itemId: id,
      x,
      y,
      width: clampedWidth,
      height: clampedHeight,
      note,
      color,
    });
    if (!annotation) return reply.code(404).send({ error: "素材不存在" });
    return reply.code(201).send({ annotation });
  });

  app.patch<{
    Params: { id: string; annotationId: string };
    Body: { x?: unknown; y?: unknown; width?: unknown; height?: unknown; note?: unknown; color?: unknown };
  }>("/api/admin/items/:id/annotations/:annotationId", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const { id, annotationId } = request.params;
    if (!ITEM_ID_PATTERN.test(id) || !UUID_OR_ID_PATTERN.test(annotationId)) {
      return reply.code(400).send({ error: "非法参数" });
    }
    const body = request.body ?? {};
    const patch: Partial<{ x: number; y: number; width: number; height: number; note: string; color: string }> = {};
    if (body.x !== undefined) {
      const x = clampUnit(body.x);
      if (x === null) return reply.code(400).send({ error: "坐标 x 无效" });
      patch.x = x;
    }
    if (body.y !== undefined) {
      const y = clampUnit(body.y);
      if (y === null) return reply.code(400).send({ error: "坐标 y 无效" });
      patch.y = y;
    }
    if (body.width !== undefined) {
      const width = clampUnit(body.width);
      if (width === null) return reply.code(400).send({ error: "宽度无效" });
      patch.width = width;
    }
    if (body.height !== undefined) {
      const height = clampUnit(body.height);
      if (height === null) return reply.code(400).send({ error: "高度无效" });
      patch.height = height;
    }
    if (body.note !== undefined) {
      const note = sanitizeNote(body.note);
      if (note === null) return reply.code(400).send({ error: "批注内容过长或无效" });
      patch.note = note;
    }
    if (body.color !== undefined) {
      patch.color = sanitizeColor(body.color);
    }
    const store = await getStore(reply);
    if (!store) return;
    const updated = await store.updateRegionAnnotation(id, annotationId, patch);
    if (!updated) return reply.code(404).send({ error: "区域批注不存在" });
    return { annotation: updated };
  });

  app.delete<{ Params: { id: string; annotationId: string } }>(
    "/api/admin/items/:id/annotations/:annotationId",
    async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      const { id, annotationId } = request.params;
      if (!ITEM_ID_PATTERN.test(id) || !UUID_OR_ID_PATTERN.test(annotationId)) {
        return reply.code(400).send({ error: "非法参数" });
      }
      const store = await getStore(reply);
      if (!store) return;
      const deleted = await store.deleteRegionAnnotation(id, annotationId);
      if (!deleted) return reply.code(404).send({ error: "区域批注不存在" });
      return { ok: true };
    },
  );
}
