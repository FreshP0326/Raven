import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildLinuxAutostartDesktopEntry,
  buildMacOsLaunchAgentPlist,
  getAutostartStatus,
  getLinuxAutostartFile,
  isLocalAutostartRequest,
  setAutostartEnabled,
} from "../src/server/autostart.js";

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

  it("formats Linux desktop entries and macOS LaunchAgent plists safely", () => {
    const desktop = buildLinuxAutostartDesktopEntry("/opt/My Raven", ["/opt/My Raven/node", "/opt/My Raven/raven-desktop-launcher.mjs"]);
    expect(desktop).toContain('Exec="/opt/My Raven/node" "/opt/My Raven/raven-desktop-launcher.mjs"');
    expect(desktop).toContain("Path=/opt/My Raven");
    expect(desktop).toContain("X-GNOME-Autostart-enabled=true");

    const plist = buildMacOsLaunchAgentPlist("/Applications/Raven & Friends", ["/usr/local/bin/node", "/Applications/Raven & Friends/launcher.mjs"], "/usr/local/bin:/usr/bin");
    expect(plist).toContain("<string>com.raven.desktop</string>");
    expect(plist).toContain("<string>/Applications/Raven &amp; Friends/launcher.mjs</string>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<key>PATH</key>");
  });

  it.skipIf(process.platform !== "linux")("manages Linux XDG autostart entries inside XDG_CONFIG_HOME", async () => {
    const tempConfig = await mkdtemp(join(tmpdir(), "raven-autostart-"));
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tempConfig;
    try {
      expect(await getAutostartStatus(process.cwd())).toEqual({ supported: true, enabled: false });
      expect(await setAutostartEnabled(process.cwd(), true)).toEqual({ supported: true, enabled: true });
      expect(await getAutostartStatus(process.cwd())).toEqual({ supported: true, enabled: true });
      const content = await readFile(getLinuxAutostartFile(), "utf8");
      expect(content).toContain("raven-desktop-launcher.mjs");
      expect(await setAutostartEnabled(process.cwd(), false)).toEqual({ supported: true, enabled: false });
      expect(await getAutostartStatus(process.cwd())).toEqual({ supported: true, enabled: false });
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await rm(tempConfig, { recursive: true, force: true });
    }
  });
});
