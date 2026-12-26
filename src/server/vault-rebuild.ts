import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RecoveryCoordinator } from "./vault/index.js";
import type { LibraryEngineManager } from "./library-engine-manager.js";
import type { LibraryProfileStore } from "./library-profiles.js";
import { isLocalAutostartRequest } from "./autostart.js";

export interface RebuildPreview {
  fingerprint: string;
  createdAt: number;
  count: number;
  required: number;
  available: number;
  existingName?: string;
}
export interface RebuildStatus {
  phase: "idle" | "checking" | "copying" | "verifying" | "completed" | "failed";
  done: number;
  count: number;
  destination: string;
  message: string;
}

function failure(error: unknown) {
  if (error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)) return error.message;
  if (error instanceof Error && "code" in error && error.code === "ENOSPC") return "磁盘空间不足，请释放空间后重试";
  return "无法校验或复制备份。请检查磁盘连接、读写权限和备份完整性，必要时更换备份。";
}

export function registerRebuildRoutes(
  app: FastifyInstance,
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>,
  profiles: LibraryProfileStore,
  engine: LibraryEngineManager,
) {
  let status: RebuildStatus = { phase: "idle", count: 0, done: 0, destination: "", message: "" };
  let running: Promise<void> | undefined;
  app.addHook("onClose", async () => { await running; });
  const route = "/api/admin/vault/rebuild";
  app.get(route, async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!isLocalAutostartRequest(request)) return reply.code(403).send({ error: "请在素材库所在电脑上操作" });
    return reply.header("Cache-Control", "no-store").send(status);
  });
  app.post<{ Body: { source?: unknown; destination?: unknown; fingerprint?: unknown; confirmation?: unknown } }>(
    route, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      if (!isLocalAutostartRequest(request)) return reply.code(403).send({ error: "请在素材库所在电脑上操作" });
      const { source, destination, fingerprint, confirmation } = request.body ?? {};
      if (typeof source !== "string" || typeof destination !== "string") return reply.code(400).send({ error: "请输入备份和目标路径" });
      if (running) return reply.code(409).send({ error: "已有重建任务，请等待完成" });
      try {
        const { manifest, required, available } = await RecoveryCoordinator.inspectExternalBackup(source, destination);
        const existing = profiles.list().find(p => p.vaultId === manifest.vaultId);
        if (confirmation === undefined) {
          return { fingerprint: manifest.sha256, count: manifest.objectCount, createdAt: manifest.createdAt,
            required, available, existingName: existing?.name } satisfies RebuildPreview;
        }
        if (confirmation !== "REBUILD" || fingerprint !== manifest.sha256 || running) {
          return reply.code(409).send({ error: "备份或任务状态发生变化，请重新检查" });
        }
        status = { phase: "checking", destination, count: manifest.objectCount, done: 0, message: "" };
        running = engine.withLibraryOperation(async () => {
          await RecoveryCoordinator.restoreFromExternalBackup(source, destination, {
            expectedManifest: manifest.sha256, minimumEpoch: profiles.getMaxKnownEpoch(manifest.vaultId),
            progress: (phase, done) => { status = { ...status, phase, done }; },
          });
          status = { ...status, phase: "completed", message: existing
            ? "核验通过。请在「我的素材库」中修复「" + existing.name + "」的路径，选择新目录。已挂载时请先安全弹出。"
            : "核验通过。请在「我的素材库」中添加已存在的素材库，选择新目录。" };
        }).catch(error => { status = { ...status, phase: "failed", message: failure(error) }; })
          .finally(() => { running = undefined; });
        return reply.code(202).send(status);
      } catch (error) {
        return reply.code(400).send({ error: failure(error) });
      }
    },
  );
}
