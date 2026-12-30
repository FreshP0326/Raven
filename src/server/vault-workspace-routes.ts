import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { makeWeakEtag, matchesIfNoneMatch, RevisionJsonCache, sendCachedJson } from "./lib/http-cache.js";
import type { VaultApplicationService } from "./vault/index.js";

interface WorkspaceAccess {
  requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  requireRunningVault(reply: FastifyReply): Promise<VaultApplicationService | null>;
  resolveAccess(request: FastifyRequest): Promise<{ role: string; guestUnauthorized?: boolean } | null>;
}

export function registerVaultWorkspaceRoutes(app: FastifyInstance, { requireAdmin, requireRunningVault, resolveAccess }: WorkspaceAccess) {
  const tagsJsonCache = new RevisionJsonCache(4);
  // ---- Folders & Tags ----
  app.post<{ Body: { name?: string; parentId?: string | null } }>("/api/folders", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    try {
      const created = await vault.mutateFolders({
        op: "create",
        name: String(request.body?.name ?? ""),
        parentUid: request.body?.parentId ?? null,
      });
      return reply.code(201).send({ ok: true, id: created.folderUid });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "创建目录失败" });
    }
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; parentId?: string | null } }>(
    "/api/folders/:id",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const vault = await requireRunningVault(reply);
      if (!vault) return;
      try {
        if (request.body?.name !== undefined) {
          await vault.mutateFolders({ op: "rename", uid: request.params.id, name: request.body.name });
        }
        if (request.body?.parentId !== undefined) {
          await vault.mutateFolders({ op: "move", uid: request.params.id, newParentUid: request.body.parentId });
        }
        return { ok: true };
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "修改目录失败" });
      }
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>(
    "/api/folders/:id",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const vault = await requireRunningVault(reply);
      if (!vault) return;
      try {
        await vault.mutateFolders({ op: "delete", uid: request.params.id, force: request.query.force === "1" });
        return { ok: true };
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "删除目录失败" });
      }
    },
  );

  app.post<{ Body: { folderId?: string; name?: string } }>("/api/admin/folders/rename", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    try {
      await vault.mutateFolders({
        op: "rename",
        uid: String(request.body?.folderId ?? ""),
        name: String(request.body?.name ?? ""),
      });
      return { ok: true, indexed: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "重命名目录失败" });
    }
  });

  app.post<{ Body: { folderId?: string; targetParentId?: string | null } }>(
    "/api/admin/folders/move",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const vault = await requireRunningVault(reply);
      if (!vault) return;
      try {
        await vault.mutateFolders({
          op: "move",
          uid: String(request.body?.folderId ?? ""),
          newParentUid: request.body?.targetParentId ?? null,
        });
        return { ok: true, indexed: true };
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "移动目录失败" });
      }
    },
  );

  app.post<{ Body: { folderId?: string } }>("/api/admin/folders/delete", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    try {
      await vault.mutateFolders({ op: "delete", uid: String(request.body?.folderId ?? ""), force: true });
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "删除目录失败" });
    }
  });

  app.get("/api/tags", async (request, reply) => {
    const access = await resolveAccess(request);
    if (!access) return reply.code(401).send({ error: "需要登录" });
    if (access.guestUnauthorized) return reply.code(403).send({ error: "管理员尚未为当前图库配置访客授权文件夹" });
    if (access.role === "share") return { tags: [], groups: [], totalTaggedItems: 0, totalUntaggedItems: 0 };
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const health = vault.getHealth();
    const tagsRevision = vault.getTagsRevision();
    const cachedStats = vault.getCachedStats();
    const buildPayload = async (statsTotal: number) => {
      // Finish the small interactive read before starting either cold scan on HDD.
      const rawGroups = await vault.listTagGroups();
      const rawTags = await vault.listTags();
      const tags = rawTags.map((t) => ({ tag: t.name, count: t.count }));
      const groups = rawGroups.map((g) => ({
        id: g.id,
        name: g.name,
        tags: g.tags,
        color: g.color ?? undefined,
      }));
      const taggedEstimate = rawTags.reduce((acc, t) => Math.max(acc, t.count), 0);
      return {
        tags,
        groups,
        totalTaggedItems: taggedEstimate,
        totalUntaggedItems: Math.max(0, statsTotal - taggedEstimate),
      };
    };
    if (cachedStats) {
      const key = `${health.vaultId ?? ""}:${health.mountGeneration}:${tagsRevision}:${cachedStats.total}`;
      return sendCachedJson(request, reply, tagsJsonCache, "tags", "vault-tags", key, () =>
        buildPayload(cachedStats.total),
      );
    }
    const stats = await vault.countStats();
    const key = `${health.vaultId ?? ""}:${health.mountGeneration}:${vault.getTagsRevision()}:${stats.total}`;
    const etag = makeWeakEtag("vault-tags", key);
    reply.header("ETag", etag);
    reply.header("Vary", "Cookie, Accept-Encoding");
    reply.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
      return reply.code(304).send();
    }
    const entry = await tagsJsonCache.getOrBuild("tags", "vault-tags", key, () => buildPayload(stats.total));
    return reply.type("application/json; charset=utf-8").send(entry.body);
  });

  const handleRenameTag = async (
    request: FastifyRequest<{ Body: { from?: string; to?: string; oldName?: string; newName?: string } }>,
    reply: FastifyReply,
  ) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const oldName = String(request.body?.from ?? request.body?.oldName ?? "");
    const newName = String(request.body?.to ?? request.body?.newName ?? "");
    const res = await vault.mutateTags({ op: "rename", oldName, newName });
    return { ok: true, updated: res.affected, affected: res.affected, tagGroupsSynced: true };
  };
  app.post("/api/tags/rename", handleRenameTag);
  app.post("/api/admin/tags/rename", handleRenameTag);

  app.post<{ Body: { tag?: string; name?: string } }>("/api/admin/tags/delete", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const vault = await requireRunningVault(reply);
    if (!vault) return;
    const name = String(request.body?.tag ?? request.body?.name ?? "");
    const res = await vault.mutateTags({ op: "delete", name });
    return { ok: true, updated: res.affected, affected: res.affected, tagGroupsSynced: true };
  });
}
