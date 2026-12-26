import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { getAutostartStatus, isLocalAutostartRequest, setAutostartEnabled } from "../src/server/autostart.js";

function createApp() {
  const app = Fastify();
  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers["x-raven-admin"] !== "1") {
      await reply.code(request.headers["x-raven-authenticated"] === "1" ? 403 : 401).send({ error: "需要管理员权限" });
      return false;
    }
    return true;
  };
  app.get("/api/admin/autostart", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return getAutostartStatus(process.cwd());
  });
  app.put<{ Body: { enabled?: unknown } }>("/api/admin/autostart", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!isLocalAutostartRequest(request)) return reply.code(403).send({ error: "开机自动启动仅允许在本机访问时修改" });
    if (typeof request.body?.enabled !== "boolean") return reply.code(400).send({ error: "enabled 必须是布尔值" });
    return setAutostartEnabled(process.cwd(), request.body.enabled);
  });
  return app;
}

describe("autostart admin routes", () => {
  it("requires admin authentication", async () => {
    const app = createApp();
    expect((await app.inject({ method: "GET", url: "/api/admin/autostart" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/admin/autostart", headers: { "x-raven-authenticated": "1" } })).statusCode).toBe(403);
  });

  it("rejects remote or proxied mutations", async () => {
    const app = createApp();
    const remote = await app.inject({ method: "PUT", url: "/api/admin/autostart", headers: { "x-raven-admin": "1", host: "localhost:4177", "x-forwarded-for": "192.168.1.5" }, payload: { enabled: true } });
    expect(remote.statusCode).toBe(403);
  });

  it("rejects non-boolean enabled values", async () => {
    const app = createApp();
    const response = await app.inject({ method: "PUT", url: "/api/admin/autostart", headers: { "x-raven-admin": "1", host: "127.0.0.1:4177" }, payload: { enabled: "yes" } });
    expect(response.statusCode).toBe(400);
  });
});
