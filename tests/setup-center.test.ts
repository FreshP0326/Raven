import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it, vi } from "vitest";
import { AuthService, createSessionStorePath } from "../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../src/server/lib/auth-routes.js";
import { SessionStore } from "../src/server/lib/session-store.js";
import {
  computeSetupCenter,
  readSetupState,
  registerSetupCenterRoutes,
  type SetupCenterContext,
} from "../src/server/setup-center.js";

function baseCtx(overrides: Partial<SetupCenterContext> = {}): SetupCenterContext {
  return {
    engine: "vault-v1",
    profileId: "p1",
    profileName: "Default",
    profileCount: 1,
    libraryAvailable: false,
    indexedCount: 0,
    candidates: [],
    isDefaultAdminPassword: false,
    adminPasswordLength: 16,
    guestEnabled: false,
    guestScoped: false,
    shareCount: 0,
    backupCount: 0,
    syncConfigured: false,
    autoConvertEnabled: false,
    activeHost: "127.0.0.1",
    activePort: 4177,
    activeSecureCookies: false,
    activePublicUrl: "",
    ...overrides,
  };
}

describe("P05 Setup Center & First-Run Wizard", () => {
  it("distinguishes brand-new installs from upgrading users with existing data", async () => {
    const freshDir = mkdtempSync(join(tmpdir(), "setup-fresh-"));
    const upgradeDir = mkdtempSync(join(tmpdir(), "setup-upgrade-"));
    try {
      const envPath = join(freshDir, ".env");
      writeFileSync(envPath, "HOST=127.0.0.1\nPORT=4177\n", "utf8");

      const fresh = await computeSetupCenter(freshDir, baseCtx(), envPath);
      expect(fresh.isFirstRun).toBe(true);
      expect(fresh.isUpgrading).toBe(false);
      expect(fresh.shouldShowWizard).toBe(true);
      expect(fresh.showUpgradeBanner).toBe(false);
      expect(fresh.items.find((i) => i.id === "library")?.status).toBe("needs-setup");
      expect(fresh.environment.defaultVaultDir).toContain("Raven.vault");

      const upgradeByItems = await computeSetupCenter(freshDir, baseCtx({ libraryAvailable: true, indexedCount: 5 }), envPath);
      expect(upgradeByItems.isUpgrading).toBe(true);
      expect(upgradeByItems.shouldShowWizard).toBe(false);
      expect(upgradeByItems.showUpgradeBanner).toBe(true);
      expect(upgradeByItems.items.find((i) => i.id === "library")?.status).toBe("ready");
      expect(upgradeByItems.items.find((i) => i.id === "backup")?.status).toBe("attention");

      writeFileSync(join(upgradeDir, "network-settings.json"), "{}", "utf8");
      const upgradeByFile = await computeSetupCenter(upgradeDir, baseCtx(), envPath);
      expect(upgradeByFile.isUpgrading).toBe(true);
      expect(upgradeByFile.shouldShowWizard).toBe(false);
      expect(upgradeByFile.showUpgradeBanner).toBe(true);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });

  it("distinguishes installed upgrades from a restart after first password setup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-installed-"));
    const envPath = join(dir, ".env");
    vi.stubEnv("RAVEN_INSTALLED", "true");
    try {
      const ctx = baseCtx({ libraryAvailable: true, indexedCount: 5 });
      writeFileSync(envPath, "PORT=4178\n");
      expect(await computeSetupCenter(dir, ctx, envPath)).toMatchObject({
        isUpgrading: true, shouldShowWizard: false, showUpgradeBanner: true,
      });
      writeFileSync(envPath, "RAVEN_FIRST_RUN_SETUP=true\n");
      writeFileSync(join(dir, "access-settings.json"), "{}");
      expect(await computeSetupCenter(dir, ctx, envPath)).toMatchObject({
        isFirstRun: true, shouldShowWizard: true, showUpgradeBanner: false,
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes live attention states for default admin password, unscoped guest, and insecure publicUrl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-attention-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "HOST=127.0.0.1\nPORT=4177\nPUBLIC_URL=https://gallery.example.com\nSECURE_COOKIES=false\n", "utf8");

      const res = await computeSetupCenter(
        dir,
        baseCtx({
          isDefaultAdminPassword: true,
          adminPasswordLength: 5,
          guestEnabled: true,
          guestScoped: false,
          engine: "eagle",
        }),
        envPath,
      );
      expect(res.items.find((i) => i.id === "admin-account")?.status).toBe("attention");
      expect(res.items.find((i) => i.id === "guest-sharing")?.status).toBe("attention");
      expect(res.items.find((i) => i.id === "remote-access")?.status).toBe("attention");
      expect(res.items.find((i) => i.id === "creator-sync")?.status).toBe("disabled");
      expect(res.counts.attention).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces admin auth and persists goals, disabled items, wizardStep and completion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-api-"));
    const dataDir = join(dir, "data");
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "HOST=127.0.0.1\nPORT=4177\n", "utf8");

    const app = Fastify({ logger: false });
    await app.register(cookie);
    const authStore = new SessionStore(createSessionStorePath(dataDir), 3600);
    const authService = new AuthService(authStore, "setup-secret-0123456789abcdef0123456789", false);
    const authRoutes = registerAuthSessionRoutes(app, authService);

    app.post("/test/login", async (req, reply) => {
      const issued = authService.issue(req, { role: "admin" });
      authRoutes.setCookie(reply, issued);
      return { ok: true };
    });

    registerSetupCenterRoutes(app, {
      dataDir,
      envPath,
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
      getContext: async () => baseCtx({ libraryAvailable: true }),
    });
    await app.ready();

    try {
      expect((await app.inject({ method: "GET", url: "/api/admin/setup-center" })).statusCode).toBe(401);

      const login = await app.inject({ method: "POST", url: "/test/login" });
      const adminCookie = login.headers["set-cookie"]!.toString().split(";")[0]!;

      writeFileSync(join(dataDir, "setup-state.json"), JSON.stringify({
        version: 1, completedAt: null, dismissedAt: new Date().toISOString(), wizardStep: 0,
      }));
      const init = await app.inject({ method: "GET", url: "/api/admin/setup-center", headers: { cookie: adminCookie } });
      expect(init.statusCode).toBe(200);
      expect(init.json().shouldShowWizard).toBe(true);
      const patch = (payload: Record<string, boolean>) => app.inject({
        method: "PUT", url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie, "x-raven-admin": "1" }, payload,
      });
      expect((await patch({ dismissBanner: true })).json().shouldShowWizard).toBe(true);
      expect((await patch({ deferWizard: true })).json().shouldShowWizard).toBe(false);
      expect((await patch({ reopenWizard: true })).json().shouldShowWizard).toBe(true);

      expect((await app.inject({
        method: "PUT",
        url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie },
        payload: { goals: ["local"] },
      })).statusCode).toBe(403);

      expect((await app.inject({
        method: "PUT",
        url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { wizardStep: 9 },
      })).statusCode).toBe(400);

      const updated = await app.inject({
        method: "PUT",
        url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: {
          goals: ["local", "online-gallery", "remote"],
          // Required item "library" must be ignored; optional "auto-conversion" accepted.
          disabledItems: ["library", "auto-conversion"],
          wizardStep: 2,
        },
      });
      expect(updated.statusCode).toBe(200);
      const body = updated.json();
      expect(body.state.goals).toEqual(["local", "online-gallery", "remote"]);
      expect(body.state.disabledItems).toEqual(["auto-conversion"]);
      expect(body.state.wizardStep).toBe(2);
      expect(body.items.find((i: { id: string }) => i.id === "library")?.status).toBe("ready");
      expect(body.items.find((i: { id: string }) => i.id === "auto-conversion")?.status).toBe("disabled");
      expect(body.items.find((i: { id: string }) => i.id === "remote-access")?.status).toBe("needs-setup");

      const completed = await app.inject({
        method: "PUT",
        url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { markCompleted: true },
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.json().shouldShowWizard).toBe(false);
      expect(completed.json().state.completedAt).toBeTruthy();

      const reloaded = readSetupState(dataDir);
      expect(reloaded.exists).toBe(true);
      expect(reloaded.state.wizardStep).toBe(4);
      expect(reloaded.state.disabledItems).toEqual(["auto-conversion"]);
      expect(reloaded.state.completedAt).toBeTruthy();

      const reopened = await app.inject({
        method: "PUT",
        url: "/api/admin/setup-center/state",
        headers: { cookie: adminCookie, "x-raven-admin": "1" },
        payload: { reopenWizard: true },
      });
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().shouldShowWizard).toBe(true);
      expect(reopened.json().state.wizardStep).toBe(0);
    } finally {
      await app.close();
      authStore.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
