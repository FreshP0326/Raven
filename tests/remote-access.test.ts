import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { encodeQr } from "../src/client/qr.js";
import { parseEnvKeys, updateEnvKeys } from "../src/server/env-config.js";
import { AuthService, createSessionStorePath } from "../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../src/server/lib/auth-routes.js";
import { SessionStore } from "../src/server/lib/session-store.js";
import {
  buildFirewallCommand,
  discoverLanEndpoints,
  registerRemoteAccessRoutes,
  validateHttpsPublicUrl,
} from "../src/server/remote-access.js";

function assertFinderPattern(modules: boolean[][], row: number, col: number): void {
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const border = y === 0 || y === 6 || x === 0 || x === 6;
      const center = y >= 2 && y <= 4 && x >= 2 && x <= 4;
      expect(modules[row + y]?.[col + x]).toBe(border || center);
    }
  }
}

describe("P04 Remote Access (env-config, endpoint discovery, URL validation, QR encoder, HTTP API)", () => {
  it("atomically updates multiple .env keys while preserving comments, secrets and EOL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-env-"));
    try {
      const crlfPath = join(dir, "crlf.env");
      writeFileSync(
        crlfPath,
        "# Header comment\r\nVIEWER_PASSWORD='my strong pass'\r\nSESSION_SECRET=abc123def456\r\nHOST=127.0.0.1\r\nPORT=4177\r\n",
        "utf8",
      );
      await updateEnvKeys(
        {
          HOST: "0.0.0.0",
          PORT: "4188",
          ALLOW_LAN_HTTP: "true",
          SECURE_COOKIES: "false",
          PUBLIC_URL: "",
        },
        crlfPath,
      );
      const raw = readFileSync(crlfPath, "utf8");
      expect(raw).toContain("# Header comment\r\n");
      expect(raw).toContain("VIEWER_PASSWORD='my strong pass'\r\n");
      expect(raw).toContain("SESSION_SECRET=abc123def456\r\n");
      expect(raw).toContain("HOST=0.0.0.0\r\n");
      expect(raw).toContain("PORT=4188\r\n");
      expect(raw).toContain("ALLOW_LAN_HTTP=true\r\n");
      expect(raw).not.toMatch(/(?<!\r)\n/);

      const parsed = parseEnvKeys(crlfPath);
      expect(parsed.VIEWER_PASSWORD).toBe("my strong pass");
      expect(parsed.HOST).toBe("0.0.0.0");
      expect(parsed.PORT).toBe("4188");
      expect(parsed.PUBLIC_URL).toBe("");

      const lfPath = join(dir, "lf.env");
      writeFileSync(lfPath, "# LF\nHOST=127.0.0.1\n", "utf8");
      await updateEnvKeys({ HOST: "0.0.0.0", PUBLIC_URL: "https://gallery.example.com" }, lfPath);
      expect(readFileSync(lfPath, "utf8")).not.toContain("\r\n");
      expect(parseEnvKeys(lfPath).PUBLIC_URL).toBe("https://gallery.example.com");

      await expect(updateEnvKeys({ bad_key: "1" }, lfPath)).rejects.toThrow();
      await expect(updateEnvKeys({ HOST: "0.0.0.0\nPORT=1" }, lfPath)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies LAN, Tailscale and virtual adapters while filtering loopback and link-local", () => {
    const endpoints = discoverLanEndpoints(4177, {
      Loopback: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
      LinkLocal: [{ address: "169.254.10.5", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "169.254.10.5/16" }],
      IPv6Only: [{ address: "fe80::1", netmask: "ffff::", family: "IPv6", mac: "", internal: false, scopeid: 1, cidr: "fe80::1/64" }],
      "vEthernet (WSL)": [{ address: "172.24.16.1", netmask: "255.255.240.0", family: "IPv4", mac: "", internal: false, cidr: "172.24.16.1/20" }],
      Tailscale: [{ address: "100.88.12.34", netmask: "255.255.255.255", family: "IPv4", mac: "", internal: false, cidr: "100.88.12.34/32" }],
      WiFi: [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "192.168.1.42/24" }],
      "Mesh CGNAT": [{ address: "100.64.1.9", netmask: "255.192.0.0", family: "IPv4", mac: "", internal: false, cidr: "100.64.1.9/10" }],
    });

    expect(endpoints.map((e) => [e.interfaceName, e.kind, e.url])).toEqual([
      ["WiFi", "lan", "http://192.168.1.42:4177"],
      ["Mesh CGNAT", "tailscale", "http://100.64.1.9:4177"],
      ["Tailscale", "tailscale", "http://100.88.12.34:4177"],
      ["vEthernet (WSL)", "virtual", "http://172.24.16.1:4177"],
    ]);
    expect(buildFirewallCommand(4180)).toContain("-LocalPort 4180 -Profile Private");
  });

  it("enforces strict HTTPS origins for public URLs", () => {
    expect(validateHttpsPublicUrl("")).toBe("");
    expect(validateHttpsPublicUrl("https://raven.example.com/")).toBe("https://raven.example.com");
    expect(() => validateHttpsPublicUrl("http://raven.example.com")).toThrow(/https/);
    expect(() => validateHttpsPublicUrl("https://user:pass@raven.example.com")).toThrow();
    expect(() => validateHttpsPublicUrl("https://raven.example.com/subpath")).toThrow();
    expect(() => validateHttpsPublicUrl("https://raven.example.com?x=1")).toThrow();
    expect(() => validateHttpsPublicUrl("https://raven.example.com#hash")).toThrow();
  });

  it("encodes valid ISO/IEC 18004 QR matrices across Versions 1-6", () => {
    const samples = [
      { text: "http://1.2.3.4", expectedVersion: 1 },
      { text: "http://192.168.1.2:4177", expectedVersion: 2 },
      { text: "http://192.168.1.2:4177/share/abc123456", expectedVersion: 3 },
      { text: "https://gallery.example.com/share/" + "a".repeat(24), expectedVersion: 4 },
      { text: "https://gallery.example.com/share/" + "b".repeat(44), expectedVersion: 5 },
      { text: "https://gallery.example.com/share/" + "c".repeat(66), expectedVersion: 6 },
    ];
    for (const { text, expectedVersion } of samples) {
      const qr = encodeQr(text);
      expect(qr.version).toBe(expectedVersion);
      expect(qr.size).toBe(17 + expectedVersion * 4);
      expect(qr.modules.length).toBe(qr.size);
      for (const row of qr.modules) expect(row.length).toBe(qr.size);
      assertFinderPattern(qr.modules, 0, 0);
      assertFinderPattern(qr.modules, 0, qr.size - 7);
      assertFinderPattern(qr.modules, qr.size - 7, 0);
      for (let i = 8; i < qr.size - 8; i++) {
        expect(qr.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(qr.modules[i]?.[6]).toBe(i % 2 === 0);
      }
    }
  });

  it("protects and validates /api/admin/remote-access routes and runs loopback health checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-api-"));
    const blocker = createServer();
    try {
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
      const busyPort = (blocker.address() as { port: number }).port;

      const envPath = join(dir, ".env");
      writeFileSync(envPath, "HOST=127.0.0.1\nPORT=4177\nALLOW_LAN_HTTP=false\nSECURE_COOKIES=false\nPUBLIC_URL=\n", "utf8");
      const dataDir = join(dir, "data");
      const app = Fastify({ logger: false });
      await app.register(cookie);
      const authStore = new SessionStore(createSessionStorePath(dataDir), 3600);
      const authService = new AuthService(authStore, "secret-0123456789abcdef0123456789abcdef", false);
      const authRoutes = registerAuthSessionRoutes(app, authService);

      app.get("/api/health", async () => ({ ok: true, authenticated: false, eagleConnected: false }));
      app.post("/test/login", async (req, reply) => {
        const issued = authService.issue(req, { role: "admin" });
        authRoutes.setCookie(reply, issued);
        return { ok: true };
      });

      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
      const activePort = (probe.address() as { port: number }).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      let restartCount = 0;

      registerRemoteAccessRoutes(app, {
        envPath,
        dataDir,
        activeHost: "127.0.0.1",
        activePort,
        activeAllowLanHttp: false,
        activeSecureCookies: false,
        activePublicUrl: "",
        requireAdmin: async (req, reply) => {
          const session = authRoutes.getSession(req);
          if (!session || session.role !== "admin") {
            await reply.code(401).send({ error: "unauthorized" });
            return false;
          }
          if (req.method !== "GET" && req.headers["x-raven-admin"] !== "1") {
            await reply.code(403).send({ error: "missing header" });
            return false;
          }
          return true;
        },
        getSecurityState: async () => ({
          adminPasswordLength: 8,
          isDefaultAdminPassword: true,
          guestEnabled: true,
          guestScoped: false,
        }),
        onScheduleRestart: () => { restartCount += 1; },
      });
      await app.listen({ host: "127.0.0.1", port: activePort });

      try {
        expect((await app.inject({ method: "GET", url: "/api/admin/remote-access" })).statusCode).toBe(401);

        const loginRes = await app.inject({ method: "POST", url: "/test/login" });
        const adminCookie = loginRes.headers["set-cookie"]!.toString().split(";")[0]!;

        expect((await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie },
          payload: { mode: "lan", port: activePort },
        })).statusCode).toBe(403);

        const initial = await app.inject({ method: "GET", url: "/api/admin/remote-access", headers: { cookie: adminCookie } });
        expect(initial.statusCode).toBe(200);
        const initBody = initial.json();
        expect(initBody.securityChecklist.strongAdminPassword).toBe(false);
        expect(initBody.securityChecklist.guestScoped).toBe(false);
        expect(initBody.securityChecklist.warnings.length).toBeGreaterThanOrEqual(2);

        const badMode = await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { mode: "wan", port: activePort },
        });
        expect(badMode.statusCode).toBe(400);

        const httpPublic = await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { mode: "public", publicSubMode: "tunnel", port: activePort, publicUrl: "http://bad.example.com" },
        });
        expect(httpPublic.statusCode).toBe(400);

        const busy = await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { mode: "lan", port: busyPort },
        });
        expect(busy.statusCode).toBe(409);

        const lanSave = await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { mode: "lan", port: activePort, restartNow: false },
        });
        expect(lanSave.statusCode).toBe(200);
        expect(lanSave.json().restartRequired).toBe(true);
        expect(parseEnvKeys(envPath)).toMatchObject({
          HOST: "0.0.0.0",
          PORT: String(activePort),
          ALLOW_LAN_HTTP: "true",
          SECURE_COOKIES: "false",
          PUBLIC_URL: "",
        });
        expect(restartCount).toBe(0);

        const checkRes = await app.inject({
          method: "POST",
          url: "/api/admin/remote-access/check",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: {},
        });
        expect(checkRes.statusCode).toBe(200);
        const checkBody = checkRes.json();
        expect(checkBody.checks.find((c: { id: string }) => c.id === "local")?.status).toBe("pass");
        expect(checkBody.checks.find((c: { id: string }) => c.id === "lan")?.status).toBe("warn");

        const publicSave = await app.inject({
          method: "PUT",
          url: "/api/admin/remote-access",
          headers: { cookie: adminCookie, "x-raven-admin": "1" },
          payload: { mode: "public", publicSubMode: "tunnel", port: activePort, publicUrl: "https://vault.example.com/", restartNow: true },
        });
        expect(publicSave.statusCode).toBe(202);
        expect(publicSave.json().scheduled).toBe(true);
        expect(restartCount).toBe(1);
        expect(parseEnvKeys(envPath)).toMatchObject({
          HOST: "127.0.0.1",
          SECURE_COOKIES: "true",
          PUBLIC_URL: "https://vault.example.com",
        });
      } finally {
        await app.close();
        authStore.close();
      }
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
