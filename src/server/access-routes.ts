import { registerDesktopMaintenance } from "./desktop-maintenance.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AccessFallbackEnv, AccessSettingsStore } from "./access-settings.js";
import type { AuthService } from "./lib/auth-service.js";
import type { PersistentSession } from "./lib/session-store.js";

export interface AccessFolderOption {
  id: string;
  name: string;
  path: string;
  depth: number;
}

export interface GuestPreviewData {
  mode: "guest" | "share";
  label: string;
  enabled: boolean;
  authorized: boolean;
  reason?: string;
  rootFolderId: string | null;
  rootFolderName: string | null;
  allowOriginalDownload: boolean;
  expiresAt: number | null;
  folders: Array<{ id: string; name: string; path: string; children?: unknown[] }>;
  totalItems: number;
  sampleItems: Array<{ id: string; name: string; ext: string; modificationTime: number; width: number; height: number }>;
  mediaAccess: { token: string; expiresAt: number } | null;
}

export interface AccessRoutesDeps {
  store: AccessSettingsStore;
  authService: AuthService;
  getSession(request: FastifyRequest): PersistentSession | null;
  requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  getFallbackEnv(): AccessFallbackEnv;
  getActiveProfileId(): string;
  listFolderOptions(): Promise<AccessFolderOption[]>;
  resolveGuestFolder(profileId: string): Promise<{ id: string; name: string; path: string } | null>;
  folderExists(folderId: string): Promise<boolean>;
  buildPreview(shareId?: string): Promise<GuestPreviewData>;
}

export function registerAccessRoutes(app: FastifyInstance, deps: AccessRoutesDeps): void {
  registerDesktopMaintenance(app, deps);
  const buildState = async () => {
    const profileId = deps.getActiveProfileId();
    const fallback = deps.getFallbackEnv();
    const policy = deps.store.getGuestPolicy(profileId, fallback);
    const resolvedFolder = await deps.resolveGuestFolder(profileId);
    const folders = await deps.listFolderOptions();
    const activeSessions = deps.authService.listDevices().filter((s) => s.role === "guest").length;
    const rawEnabled = policy.hasCustomFile ? deps.store.hasRawGuestEnabledFlag() : policy.enabled;
    const folderMissing = Boolean(policy.configuredFolderId && !resolvedFolder);

    return {
      admin: deps.store.getAdminMeta(fallback),
      guest: {
        enabled: rawEnabled,
        active: policy.enabled && Boolean(resolvedFolder),
        expired: policy.expired,
        hasPassword: policy.hasPassword,
        folderId: resolvedFolder?.id ?? policy.configuredFolderId,
        folderName: resolvedFolder?.name ?? null,
        folderPath: resolvedFolder?.path ?? null,
        folderMissing,
        allowOriginalDownload: policy.allowOriginalDownload,
        expiresAt: policy.expiresAt,
        activeSessions,
      },
      activeProfileId: profileId,
      folders,
    };
  };

  app.get("/api/admin/access", async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    return buildState();
  });

  app.post<{
    Body: { currentPassword?: unknown; newPassword?: unknown; revokeOtherSessions?: unknown };
  }>(
    "/api/admin/access/admin-password",
    { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!(await deps.requireAdmin(request, reply))) return;
      const currentPassword = typeof request.body?.currentPassword === "string" ? request.body.currentPassword : "";
      const newPassword = request.body?.newPassword;
      const fallback = deps.getFallbackEnv();
      if (!deps.store.verifyAdminPassword(currentPassword, fallback)) {
        return reply.code(401).send({ error: "当前管理员口令不正确" });
      }
      try {
        await deps.store.setAdminPassword(String(newPassword ?? ""), fallback);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "无法修改管理员口令" });
      }
      let revoked = 0;
      if (request.body?.revokeOtherSessions !== false) {
        const current = deps.getSession(request);
        if (current) revoked = deps.authService.revokeOthers(current.id);
      }
      return { ok: true, revoked, ...(await buildState()) };
    },
  );

  app.put<{
    Body: {
      enabled?: unknown;
      folderId?: unknown;
      allowOriginalDownload?: unknown;
      expiresAt?: unknown;
      password?: { mode?: unknown; value?: unknown };
    };
  }>("/api/admin/access/guest", async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    const body = request.body ?? {};
    const enabled = body.enabled === true;
    const allowOriginalDownload = body.allowOriginalDownload === true;
    const folderId = typeof body.folderId === "string" && body.folderId.trim() ? body.folderId.trim() : null;
    const expiresAt = body.expiresAt === null || body.expiresAt === undefined || body.expiresAt === ""
      ? null
      : Number(body.expiresAt);
    if (folderId && !(await deps.folderExists(folderId))) {
      return reply.code(400).send({ error: "所选访客授权文件夹不存在" });
    }
    if (enabled && !folderId) {
      return reply.code(400).send({ error: "启用访客登录前，请选择访客可访问的授权文件夹" });
    }
    const modeRaw = body.password?.mode;
    const mode: "keep" | "replace" | "clear" =
      modeRaw === "replace" || modeRaw === "clear" ? modeRaw : "keep";
    try {
      const { revokeGuestSessions } = await deps.store.updateGuestSettings(
        deps.getActiveProfileId(),
        {
          enabled,
          folderId,
          allowOriginalDownload,
          expiresAt,
          password: {
            mode,
            value: typeof body.password?.value === "string" ? body.password.value : undefined,
          },
        },
        deps.getFallbackEnv(),
      );
      const revoked = revokeGuestSessions ? deps.authService.revokeByRole("guest") : 0;
      return { ok: true, revoked, ...(await buildState()) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法保存访客权限设置" });
    }
  });

  app.post("/api/admin/access/guest/revoke-sessions", async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    const revoked = deps.authService.revokeByRole("guest");
    return { ok: true, revoked, ...(await buildState()) };
  });

  app.get<{ Querystring: { shareId?: string } }>("/api/admin/access/guest-preview", async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    const shareId = typeof request.query.shareId === "string" && request.query.shareId.trim()
      ? request.query.shareId.trim()
      : undefined;
    try {
      return await deps.buildPreview(shareId);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法生成预览范围" });
    }
  });
}
