import { recycleLibrary } from "./library-removal.js";
import { isLocalAutostartRequest } from "./autostart.js";
import { registerRebuildRoutes } from "./vault-rebuild.js";
import { transferLibrary, type TransferRequest } from "./library-transfer.js";
import { inspectFormatTools } from "./format-tools.js";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LibraryEngineManager } from "./library-engine-manager.js";
import type { LibraryProfileStore } from "./library-profiles.js";
import {
  DEFAULT_SERVER_PORT,
  MAX_SERVER_PORT,
  MIN_SERVER_PORT,
  parseValidPort,
  probePortAvailable,
  readConfiguredPort,
  writeConfiguredPort,
} from "./port-config.js";
import { VaultMigrationManager } from "./vault-migration-manager.js";
import type { SnapshotKind } from "./vault/index.js";

type RequireAdminFn = (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>;

export interface VaultRoutesServerOptions {
  eagleApiUrl?: string;
  refreshEagle?: () => Promise<boolean>;
  currentPort?: number;
  host?: string;
  publicUrl?: string;
  envPath?: string;
  onScheduleRestart?: () => void;
  onBeforeSafeEject?: () => Promise<void>;
}

export function registerVaultRoutes(
  app: FastifyInstance,
  requireAdmin: RequireAdminFn,
  libraryProfiles: LibraryProfileStore,
  engineManager: LibraryEngineManager,
  serverOptions?: VaultRoutesServerOptions,
): void {
  registerRebuildRoutes(app, requireAdmin, libraryProfiles, engineManager);
  app.get("/api/admin/format-tools", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return { tools: await inspectFormatTools() };
  });

  app.post<{ Body: TransferRequest }>("/api/admin/libraries/transfer", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      return await engineManager.withLibraryOperation(() => transferLibrary(
        libraryProfiles, engineManager, request.body, serverOptions?.eagleApiUrl, serverOptions?.refreshEagle,
      ));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "素材库传输失败" });
    }
  });

  app.post<{ Body: { path?: unknown; name?: unknown } }>(
    "/api/admin/libraries/create-vault",
    { config: { rateLimit: { max: 4, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const path = typeof request.body?.path === "string" ? request.body.path : "";
      const name = typeof request.body?.name === "string" ? request.body.name : undefined;
      if (!path.trim()) return reply.code(400).send({ error: "请输入新 Vault-V1 图库路径" });
      try {
        const profile = await libraryProfiles.createVault(path, name);
        return reply.code(201).send({
          profile: { ...profile, identity: undefined },
          message: `已创建原生 Vault-V1 图库「${profile.name}」，可随时切换`,
        });
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "无法创建 Vault-V1 图库" });
      }
    },
  );

  app.get<{ Querystring: { lite?: string } }>("/api/admin/vault/health", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    if (!vault) {
      return {
        engine: engineManager.getActiveEngine(),
        mounted: false,
        mountError: engineManager.getLastMountError(),
        health: null,
        stats: null,
        snapshots: [],
      };
    }
    const health = vault.getHealth();
    const isLite = request.query?.lite === "1" || request.query?.lite === "true";
    const stats =
      health.lifecycleState !== "RUNNING"
        ? null
        : isLite
          ? (vault.getCachedStats() ?? {
              total: 0,
              trash: 0,
              blobs: 0,
              contentRevision: vault.getContentRevision(),
            })
          : await vault.countStats().catch(() => null);
    return {
      engine: "vault-v1",
      mounted: health.lifecycleState === "RUNNING",
      mountError: engineManager.getLastMountError(),
      health,
      stats,
      snapshots: isLite ? [] : vault.listSnapshots(),
    };
  });

  app.post("/api/admin/vault/remount", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    if (!engineManager.isVaultMode()) {
      return reply.code(409).send({ error: "当前活动库不是 Vault-V1 模式" });
    }
    try {
      const info = await engineManager.remountActiveVault();
      return { mounted: true, info, message: `Vault-V1 已重新挂载（Epoch ${info.vaultEpoch}）` };
    } catch (error) {
      return reply.code(500).send({ error: error instanceof Error ? error.message : "重新挂载失败" });
    }
  });

  app.post<{ Body: { kind?: unknown } }>("/api/admin/vault/snapshots", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
    const kind: SnapshotKind = request.body?.kind === "scheduled" ? "scheduled" : "manual";
    try {
      const snapshot = await vault.createSnapshot(kind);
      return reply.code(201).send({ snapshot, message: `快照 ${snapshot.id} 已创建并校验通过` });
    } catch (error) {
      return reply.code(500).send({ error: error instanceof Error ? error.message : "快照创建失败" });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/admin/vault/snapshots/:id", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
    if (request.headers["x-confirm-delete"] !== request.params.id) return reply.code(400).send({ error: "请确认要删除的快照" });
    try {
      const deleted = await engineManager.withLibraryOperation(() => vault.deleteSnapshot(request.params.id));
      if (!deleted) return reply.code(409).send({ error: "快照当前无法删除（可能正被外部备份引用或不存在）" });
      return { deleted: true, message: `快照 ${request.params.id} 已安全删除` };
    } catch (error) {
      return reply.code(500).send({ error: error instanceof Error ? error.message : "删除快照失败" });
    }
  });

  app.post<{ Body: { snapshotId?: unknown; confirmation?: unknown; deepVerifyHashes?: unknown } }>(
    "/api/admin/vault/restore",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const vault = engineManager.getVaultService();
      if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
      if (request.body?.confirmation !== "RESTORE") {
        return reply.code(400).send({ error: "需要确认字段 confirmation='RESTORE'" });
      }
      const snapshotId = typeof request.body?.snapshotId === "string" ? request.body.snapshotId : "";
      if (!snapshotId) return reply.code(400).send({ error: "缺少 snapshotId" });
      try {
        const result = await engineManager.withLibraryOperation(async () => {
          await serverOptions?.onBeforeSafeEject?.();
          return vault.restoreSnapshot(snapshotId, {
            deepVerifyHashes: request.body?.deepVerifyHashes === true,
          });
        });
        return { result, message: "已恢复快照。恢复前的状态已保存为保护快照。" };
      } catch (error) {
        return reply.code(500).send({ error: error instanceof Error ? error.message : "恢复失败" });
      }
    },
  );

  app.post<{ Body: { targetDir?: unknown; deepVerify?: unknown } }>("/api/admin/vault/backup", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
    const targetDir = typeof request.body?.targetDir === "string" ? request.body.targetDir.trim() : "";
    if (!targetDir) return reply.code(400).send({ error: "请提供异盘备份目标目录" });
    try {
      const result = await engineManager.withLibraryOperation(async () => {
        await vault.createSnapshot("manual");
        return vault.runExternalBackup(targetDir, { deepVerify: request.body.deepVerify !== false });
      });
      return { result, message: `异盘增量备份完成（新增 ${result.copiedObjects} / 复用 ${result.reusedObjects}）` };
    } catch (error) {
      return reply.code(500).send({ error: error instanceof Error ? error.message : "异盘备份失败" });
    }
  });

  app.post<{ Body: { verifyObjectHashes?: unknown; repairCounts?: unknown; cleanOrphans?: unknown } }>(
    "/api/admin/vault/audit",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const vault = engineManager.getVaultService();
      if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
      try {
        const report = await vault.runAudit({
          verifyObjectHashes: request.body?.verifyObjectHashes === true,
          repairCounts: request.body?.repairCounts === true,
          cleanOrphans: request.body?.cleanOrphans === true,
        });
        return {
          report,
          message: report.ok
            ? `审计通过（已核验 ${report.checkedBlobs} 个对象）`
            : `审计发现异常（缺失 ${report.missingObjects.length} / 损坏 ${report.corruptObjects.length}）`,
        };
      } catch (error) {
        return reply.code(500).send({ error: error instanceof Error ? error.message : "审计执行失败" });
      }
    },
  );

  app.post("/api/admin/vault/safe-eject", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = engineManager.getVaultService();
    if (!vault) return reply.code(409).send({ error: "当前未挂载 Vault-V1 图库" });
    try {
      await engineManager.withLibraryOperation(async () => {
        await serverOptions?.onBeforeSafeEject?.();
        await engineManager.safeEjectIfVault();
      });
      return { ejected: true, message: "Vault-V1 已安全弹出（WAL 已截断归零、排他锁已释放，可安全搬迁或点击重新挂载）" };
    } catch (error) {
      return reply.code(500).send({ error: error instanceof Error ? error.message : "安全弹出失败" });
    }
  });

  // ---- High-Performance Eagle -> Vault-V1 Migration Control Plane (available in BOTH Eagle & Vault-V1 modes) ----
  const migrationManager = new VaultMigrationManager(libraryProfiles, engineManager);
  const bootProfile = engineManager.getActiveProfile().id;
  app.post<{ Params: { id: string }; Body: { action?: unknown; path?: unknown; name?: unknown } }>(
    "/api/admin/libraries/:id/remove", async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      if (!isLocalAutostartRequest(request)) return reply.code(403).send({ error: "请在本机管理素材库" });
      const { action, path, name } = request.body ?? {};
      if (action !== "remove" && action !== "delete" && action !== "deactivate") {
        return reply.code(400).send({ error: "操作无效" });
      }
      try {
        const restartProfileId = await engineManager.withLibraryOperation(async () => {
          if (migrationManager.isRunning() || libraryProfiles.getActive().id !== bootProfile) throw new Error("正在迁移或切换素材库");
          const profile = libraryProfiles.get(request.params.id);
          if (!profile || profile.path !== path || name !== profile.name) throw new Error("素材库信息已改变，请刷新后确认");
          if (profile.id === bootProfile) {
            if (action === "delete") throw new Error("请先停用素材库");
            if (!serverOptions?.onScheduleRestart) throw new Error("当前服务不支持自动重启");
            await serverOptions.onBeforeSafeEject?.();
            await engineManager.safeEjectIfVault();
          }
          if (action === "delete") await recycleLibrary(libraryProfiles, profile, serverOptions?.eagleApiUrl);
          return libraryProfiles.remove(profile.id, action === "deactivate");
        });
        await reply.code(restartProfileId ? 202 : 200).send({ restartProfileId,
          message: action === "delete" ? "素材库已移入系统回收站" : action === "remove" ? "已移除素材库，磁盘文件已保留" : "已停用素材库",
        });
        if (restartProfileId) serverOptions?.onScheduleRestart?.();
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : "素材库操作失败" });
      }
    },
  );

  app.post<{ Body: { sourceEagleDir?: unknown } }>("/api/admin/vault/migrate/preview", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const sourceEagleDir = typeof request.body?.sourceEagleDir === "string" ? request.body.sourceEagleDir : "";
    if (!sourceEagleDir.trim()) return reply.code(400).send({ error: "请输入源 Eagle 素材库路径" });
    try {
      const preview = await migrationManager.preview(sourceEagleDir);
      return {
        preview,
        message: `扫描完成：共发现 ${preview.discoveredItems.toLocaleString()} 个素材、${preview.discoveredFolders.toLocaleString()} 个目录`,
      };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "预扫描 Eagle 库失败" });
    }
  });

  app.post<{
    Body: {
      sourceEagleDir?: unknown;
      destVaultDir?: unknown;
      name?: unknown;
      transferMode?: unknown;
      concurrency?: unknown;
      batchSize?: unknown;
      deepVerifyHashes?: unknown;
      strictPerFileFsync?: unknown;
      autoRegisterProfile?: unknown;
    };
  }>("/api/admin/vault/migrate/start", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const sourceEagleDir = typeof request.body?.sourceEagleDir === "string" ? request.body.sourceEagleDir : "";
    const destVaultDir = typeof request.body?.destVaultDir === "string" ? request.body.destVaultDir : "";
    const name = typeof request.body?.name === "string" ? request.body.name : undefined;
    const transferMode = request.body?.transferMode === "hardlink" ? "hardlink" : "copy";
    const concurrency = typeof request.body?.concurrency === "number" ? request.body.concurrency : undefined;
    const batchSize = typeof request.body?.batchSize === "number" ? request.body.batchSize : undefined;
    try {
      const job = migrationManager.start({
        sourceEagleDir,
        destVaultDir,
        name,
        transferMode,
        concurrency,
        batchSize,
        deepVerifyHashes: request.body?.deepVerifyHashes === true,
        strictPerFileFsync: request.body?.strictPerFileFsync === true,
        autoRegisterProfile: request.body?.autoRegisterProfile !== false,
      });
      return reply.code(202).send({
        job,
        message: "已启动高速并行迁移任务（支持随时暂停与断点续传）",
      });
    } catch (error) {
      const code = Number((error as { statusCode?: number }).statusCode ?? 400);
      return reply.code(code).send({ error: error instanceof Error ? error.message : "无法启动迁移任务" });
    }
  });

  app.get("/api/admin/vault/migrate/status", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return { job: migrationManager.getStatus() };
  });

  app.post("/api/admin/vault/migrate/cancel", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const res = migrationManager.cancel();
    return {
      ...res,
      message: res.cancelling
        ? "已请求暂停迁移：正在提交当前批次并安全弹出目标库，下次启动将自动从断点续传"
        : "当前没有运行中的迁移任务",
    };
  });

  // ---- Server / Vault HTTP Port Settings ----
  const envPath = serverOptions?.envPath ?? process.env.RAVEN_CONFIG_PATH ?? resolve(".env");
  const activePort = serverOptions?.currentPort ?? DEFAULT_SERVER_PORT;
  const host = serverOptions?.host ?? "127.0.0.1";
  const publicUrl = serverOptions?.publicUrl ?? "";

  app.get("/api/admin/server/port", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const configuredPort = readConfiguredPort(envPath, activePort);
    return {
      activePort,
      configuredPort,
      host,
      publicUrl,
      restartRequired: configuredPort !== activePort,
      minPort: MIN_SERVER_PORT,
      maxPort: MAX_SERVER_PORT,
      canAutoRestart: Boolean(serverOptions?.onScheduleRestart),
    };
  });

  let portRestartScheduled = false;
  let changingPort = false;
  app.post<{ Body: { port?: unknown; restartNow?: unknown } }>(
    "/api/admin/server/port",
    { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      if (portRestartScheduled || changingPort) {
        return reply.code(409).send({ error: "服务重启已经安排，请稍候" });
      }
      if (migrationManager.isRunning()) {
        return reply.code(409).send({ error: "当前有高速迁移任务正在运行，请先等待完成或暂停后再修改端口" });
      }
      const nextPort = parseValidPort(request.body?.port);
      if (nextPort === null) {
        return reply.code(400).send({ error: `端口必须是 ${MIN_SERVER_PORT} 到 ${MAX_SERVER_PORT} 之间的整数` });
      }
      changingPort = true;
      try {
        if (nextPort !== activePort) {
          const available = await probePortAvailable(nextPort, "127.0.0.1");
          if (!available) {
            return reply.code(409).send({ error: `端口 ${nextPort} 已被本机其他程序占用，请换一个端口` });
          }
        }
        try {
          await writeConfiguredPort(nextPort, envPath);
        } catch (error) {
          return reply.code(500).send({ error: error instanceof Error ? error.message : "写入 .env 端口配置失败" });
        }

        const restartNow = request.body?.restartNow === true;
        const localUrl = `http://127.0.0.1:${nextPort}/`;
        const restartRequired = nextPort !== activePort;

        if (restartNow && restartRequired && serverOptions?.onScheduleRestart) {
          if (engineManager.getVaultService()) {
            try {
              await serverOptions?.onBeforeSafeEject?.();
              await engineManager.safeEjectIfVault();
            } catch (error) {
              return reply.code(503).send({
                error: `端口已写入 .env（${nextPort}），但安全弹出 Vault 失败，已取消自动重启：${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
          const intentPayload = JSON.stringify({ kind: "port-change", port: nextPort, at: Date.now() }, null, 2);
          const intentTargets = new Set<string>([
            join(resolve(dirname(envPath), "data"), "restart-intent.json"),
            join(resolve(process.env.DATA_DIR ?? "data"), "restart-intent.json"),
          ]);
          for (const target of intentTargets) {
            try {
              mkdirSync(dirname(target), { recursive: true });
              await writeFile(target, intentPayload, "utf8");
            } catch {
              // Non-fatal: tray still picks up new PORT from .env on exit 75
            }
          }
          portRestartScheduled = true;
          await reply.code(202).send({
            ok: true,
            activePort,
            configuredPort: nextPort,
            restartRequired: true,
            scheduled: true,
            localUrl,
            message: `端口已更新为 ${nextPort}，服务正在自动重启，请稍候通过 ${localUrl} 访问`,
          });
          serverOptions.onScheduleRestart();
          return;
        }

        return {
          ok: true,
          activePort,
          configuredPort: nextPort,
          restartRequired,
          scheduled: false,
          localUrl,
          message: restartRequired
            ? `已保存端口 ${nextPort} 到 .env，重启服务后将生效`
            : `当前服务已运行在端口 ${nextPort}`,
        };
      } finally {
        changingPort = false;
      }
    },
  );
}
