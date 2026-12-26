import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import {
  probePortAvailable,
  readConfiguredPort,
  writeConfiguredPort,
} from "../../src/server/port-config.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";

describe("Server / Vault Port Configuration (.env atomic update, occupancy probe & HTTP API)", () => {
  it("reads & atomically updates PORT in .env while preserving comments and other keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vault-port-env-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(
        envPath,
        "# Server config\r\nHOST=0.0.0.0\r\nPORT=4177\r\nPUBLIC_URL=https://example.test\r\n",
        "utf8",
      );

      expect(readConfiguredPort(envPath)).toBe(4177);
      await writeConfiguredPort(14177, envPath);
      expect(readConfiguredPort(envPath)).toBe(14177);

      const content = readFileSync(envPath, "utf8");
      expect(content).toContain("# Server config\r\n");
      expect(content).toContain("HOST=0.0.0.0\r\n");
      expect(content).toContain("PORT=14177\r\n");
      expect(content).toContain("PUBLIC_URL=https://example.test\r\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes GET/POST /api/admin/server/port with validation, busy-port detection & safe restart scheduling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vault-port-http-"));
    const blocker = createServer();
    let busyPort = 0;
    let freePort = 0;
    try {
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
      busyPort = (blocker.address() as { port: number }).port;
      expect(await probePortAvailable(busyPort)).toBe(false);

      // Find a guaranteed free ephemeral port
      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
      freePort = (probe.address() as { port: number }).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));

      const envPath = join(dir, ".env");
      writeFileSync(envPath, "HOST=0.0.0.0\nPORT=4177\n", "utf8");

      const dataDir = join(dir, "data");
      const vaultDir = join(dir, "sample.vault");
      const profiles = new LibraryProfileStore(dataDir, null);
      const created = await profiles.createVault(vaultDir, "Port Test Vault");
      await profiles.activate(created.id);

      const engine = new LibraryEngineManager(profiles, dataDir, { bypassFreeSpaceCheck: true });
      await engine.mountActiveIfVault();

      let restartCalls = 0;
      const app = Fastify({ logger: false });
      await app.register(cookie);
      const authStore = new SessionStore(createSessionStorePath(dataDir), 3600);
      const authService = new AuthService(authStore, "session-secret-0123456789abcdef0123456789abcdef", false);
      const authRoutes = registerAuthSessionRoutes(app, authService);
      app.addHook("onClose", () => authStore.close());
      registerVaultHttpServer(app, profiles, engine, {
        adminPassword: "admin-secret-password-123",
        guestPassword: "",
        sessionSecret: "session-secret-0123456789abcdef0123456789abcdef",
        sessionTtlSeconds: 3600,
        secureCookies: false,
        eagleApiUrl: "http://127.0.0.1:41595",
        port: 4177,
        host: "0.0.0.0",
        publicUrl: "https://vault.example.test",
        envPath,
        authService,
        getAuthSession: authRoutes.getSession,
        setAuthCookie: authRoutes.setCookie,
        onScheduleRestart: () => {
          restartCalls += 1;
        },
      });
      await app.ready();

      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "admin-secret-password-123" },
      });
      const adminCookie = (login.headers["set-cookie"] as string).split(";")[0];
      const headers = { cookie: adminCookie, "x-raven-admin": "1" };

      // 1. GET current port config
      const get1 = await app.inject({ method: "GET", url: "/api/admin/server/port", headers });
      expect(get1.statusCode).toBe(200);
      expect(get1.json()).toMatchObject({
        activePort: 4177,
        configuredPort: 4177,
        restartRequired: false,
        canAutoRestart: true,
      });

      // 2. Reject invalid port (< 1024)
      const bad = await app.inject({
        method: "POST",
        url: "/api/admin/server/port",
        headers,
        payload: { port: 80 },
      });
      expect(bad.statusCode).toBe(400);

      // 3. Reject occupied port with 409
      const busy = await app.inject({
        method: "POST",
        url: "/api/admin/server/port",
        headers,
        payload: { port: busyPort },
      });
      expect(busy.statusCode).toBe(409);

      // 4. Save valid free port without restarting
      const saved = await app.inject({
        method: "POST",
        url: "/api/admin/server/port",
        headers,
        payload: { port: freePort, restartNow: false },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({
        ok: true,
        activePort: 4177,
        configuredPort: freePort,
        restartRequired: true,
        scheduled: false,
      });
      expect(readConfiguredPort(envPath)).toBe(freePort);
      expect(restartCalls).toBe(0);

      // 5. Save & trigger Safe-Eject + restartNow
      const restarted = await app.inject({
        method: "POST",
        url: "/api/admin/server/port",
        headers,
        payload: { port: freePort, restartNow: true },
      });
      expect(restarted.statusCode).toBe(202);
      expect(restarted.json()).toMatchObject({
        ok: true,
        configuredPort: freePort,
        scheduled: true,
      });
      expect(restartCalls).toBe(1);
      // Vault must have been safely ejected before exit 75!
      expect(engine.getVaultService()).toBeNull();

      await app.close();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
