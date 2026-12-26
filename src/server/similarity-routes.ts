import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SimilarityCleanupService } from "./similarity-cleanup.js";

type RequireAdmin = (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>;

export function registerSimilarityRoutes(app: FastifyInstance, requireAdmin: RequireAdmin, service: SimilarityCleanupService): void {
  app.get("/api/admin/similarity/settings", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return service.getSettings();
  });
  app.put<{ Body: Record<string, unknown> }>("/api/admin/similarity/settings", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    try { return await service.saveSettings(request.body); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "无法保存相似度设置" }); }
  });
  app.get("/api/admin/similarity/status", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    reply.header("Cache-Control", "no-store");
    return { progress: service.getProgress(), result: service.getLastResult() };
  });
  app.post<{ Body: { folderId?: unknown; mode?: unknown; threshold?: unknown; resume?: unknown } }>("/api/admin/similarity/scan", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    const body = request.body ?? {};
    const folderId = body.folderId === undefined || body.folderId === null || body.folderId === "" ? null : body.folderId;
    if (folderId !== null && (typeof folderId !== "string" || !/^(?:(?:item|creator):)?[A-Za-z0-9_-]{1,128}$/.test(folderId))) return reply.code(400).send({ error: "画师文件夹选择无效" });
    const mode = folderId?.includes(":") ? "manual" : body.mode === undefined ? undefined : body.mode === "automatic" ? "automatic" : "manual";
    const rawThreshold = body.threshold;
    const threshold = rawThreshold === undefined ? undefined : typeof rawThreshold === "number" ? rawThreshold : Number(rawThreshold);
    if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 80 || threshold > 100)) return reply.code(400).send({ error: "相似度阈值必须在 80% 到 100% 之间" });
    if (body.resume !== undefined && typeof body.resume !== "boolean") return reply.code(400).send({ error: "继续任务参数无效" });
    const result = await service.startScan(folderId, mode, threshold, { resume: body.resume === true });
    return reply.code(result.started ? 202 : 409).send(result);
  });
}
