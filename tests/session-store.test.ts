import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSession, createShareSession } from "../src/server/lib/auth.js";
import { AuthService } from "../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../src/server/lib/auth-routes.js";
import { SessionStore } from "../src/server/lib/session-store.js";

const directories: string[] = [];
const stores: SessionStore[] = [];

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), "raven-auth-"));
  directories.push(directory);
  const store = new SessionStore(join(directory, "auth.sqlite"), 60 * 60 * 24 * 90);
  stores.push(store);
  return store;
}

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // A test may have already closed a store to simulate a restart.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("persistent sessions", () => {
  it("survives a store restart and records device activity", () => {
    const first = createStore();
    first.create({ id: "session-1", role: "admin", userAgent: "Test browser", now: 1_000_000 });
    first.close();

    const reopened = new SessionStore(join(directories[0]!, "auth.sqlite"), 60 * 60 * 24 * 90);
    stores.push(reopened);
    const touched = reopened.touch("session-1", 1_000_000 + 25 * 60 * 60 * 1000);

    expect(touched?.session.lastSeenAt).toBe(1_000_000 + 25 * 60 * 60 * 1000);
    expect(touched?.session.userAgent).toBe("Test browser");
    expect(touched?.refreshCookie).toBe(true);
    reopened.close();
  });

  it("expires inactive sessions and respects the absolute lifetime", () => {
    const store = createStore();
    const created = store.create({
      id: "short-session",
      role: "admin",
      userAgent: "",
      now: 1_000_000,
      absoluteTtlSeconds: 120,
    });

    expect(store.touch("short-session", created.expiresAt + 1)).toBeNull();
    expect(store.touch("short-session", created.createdAt + 120_001)).toBeNull();
    store.close();
  });

  it("revokes one session and can revoke all other devices", () => {
    const store = createStore();
    store.create({ id: "current", role: "admin", userAgent: "Current", now: 1_000_000 });
    store.create({ id: "other", role: "admin", userAgent: "Other", now: 1_000_000 });
    store.create({ id: "share", role: "share", shareId: "share-1", sessionVersion: 1, userAgent: "Share", now: 1_000_000 });

    expect(store.revokeOthers("current", 1_000_001)).toBe(1);
    expect(store.touch("other", 1_000_002)).toBeNull();
    expect(store.touch("share", 1_000_002)).not.toBeNull();
    expect(store.revoke("current", 1_000_003)).toBe(true);
    expect(store.touch("current", 1_000_004)).toBeNull();
    store.close();
  });

  it("keeps administrator and share cookies independent and migrates a legacy share cookie", () => {
    const store = createStore();
    const auth = new AuthService(store, "test-secret", true);
    const request = { headers: { "user-agent": "Test browser" }, protocol: "https" };
    const admin = auth.issue(request, { role: "admin" });
    const share = auth.issue(request, { role: "share", shareId: "share-1", sessionVersion: 1 });

    expect(admin.cookieName).toBe("raven_session");
    expect(share.cookieName).toBe("raven_share_session");
    expect(admin.cookie.secure).toBe(true);
    expect(auth.resolve(request, { admin: admin.token, share: share.token })?.session.role).toBe("admin");

    const legacyShare = createShareSession("test-secret", 60, "share-1", 1);
    const migrated = auth.resolve(request, { admin: legacyShare });
    expect(migrated?.session.role).toBe("share");
    expect(migrated?.cookie?.cookieName).toBe("raven_share_session");
    expect(migrated?.clearAdminCookie).toBe(true);
    store.close();
  });

  it("migrates a legacy cookie once and keeps its revocation effective", () => {
    const store = createStore();
    const auth = new AuthService(store, "test-secret", true);
    const request = { headers: { "user-agent": "Legacy browser" }, protocol: "https" };
    const legacy = createSession("test-secret", 60 * 60, Date.now() - 1_000, "admin");

    const first = auth.resolve(request, { admin: legacy });
    const second = auth.resolve(request, { admin: legacy });
    expect(first?.session.id).toBeTruthy();
    expect(second?.session.id).toBe(first?.session.id);
    expect(auth.listDevices()).toHaveLength(1);

    expect(auth.revokeToken(legacy)).toBe(true);
    expect(auth.resolve(request, { admin: legacy })).toBeNull();
    expect(auth.listDevices()).toHaveLength(0);
    store.close();
  });

  it("keeps revoked legacy cookies blocked after idle cleanup runs", () => {
    const start = 1_000_000;
    vi.useFakeTimers({ now: start });
    const store = new SessionStore(join(mkdtempSync(join(tmpdir(), "raven-auth-legacy-")), "auth.sqlite"), 60);
    stores.push(store);
    const auth = new AuthService(store, "test-secret", true);
    const request = { headers: { "user-agent": "Legacy browser" } };
    const legacy = createSession("test-secret", 60 * 60, start, "admin");

    expect(auth.resolve(request, { admin: legacy })?.session.role).toBe("admin");
    expect(auth.revokeToken(legacy)).toBe(true);

    vi.advanceTimersByTime(61_000);
    auth.issue(request, { role: "admin" });
    expect(auth.resolve(request, { admin: legacy })).toBeNull();
  });

  it("refreshes a cookie when sliding expiry moves beyond the signed token", () => {
    const start = 1_000_000;
    vi.useFakeTimers({ now: start });
    const directory = mkdtempSync(join(tmpdir(), "raven-auth-cookie-renewal-"));
    directories.push(directory);
    const store = new SessionStore(join(directory, "auth.sqlite"), 60 * 60);
    stores.push(store);
    const auth = new AuthService(store, "test-secret", true);
    const request = { headers: { "user-agent": "Active browser" } };
    const issued = auth.issue(request, { role: "admin" });

    vi.advanceTimersByTime(1_799_000);
    const renewed = auth.resolve(request, { admin: issued.token });
    expect(renewed?.cookie?.token).toBeTruthy();
    expect(renewed?.cookie?.cookie.maxAge).toBeGreaterThan(0);

    vi.advanceTimersByTime(1_802_000);
    expect(auth.resolve(request, { admin: renewed!.cookie!.token })?.session.id).toBe(issued.session.id);
  });

  it("allows HTTP cookies only for direct private IP access on a trusted LAN", async () => {
    const auth = new AuthService(createStore(), "test-secret", true);
    const app = Fastify();
    await app.register(cookie);
    app.addHook("onRequest", async request => {
      Object.defineProperty(request.socket, "localAddress", { value: "192.168.1.4" });
    });
    const routes = registerAuthSessionRoutes(app, auth, true);
    app.post("/login", async (request, reply) => {
      routes.setCookie(reply, auth.issue(request, { role: "admin" }));
      return { ok: true };
    });
    try {
      const host = "192.168.1.4:4177";
      const send = (headers: Record<string, string>, remoteAddress = "192.168.1.8", url = "/login") =>
        app.inject({ method: "POST", url, headers, remoteAddress });
      expect((await send({ host })).cookies[0]).toMatchObject({ httpOnly: true, sameSite: "Lax" });
      expect((await send({ host })).cookies[0].secure).toBeFalsy();
      expect((await send({ host }, undefined, "/api/auth/logout")).cookies[0].secure).toBeFalsy();
      expect((await send({ host: "gallery.example" })).cookies[0].secure).toBe(true);
      expect((await send({ host, "x-forwarded-proto": "https" })).cookies[0].secure).toBe(true);
      expect((await send({ host }, "203.0.113.8")).cookies[0].secure).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("revokes both cookie-backed sessions on logout", async () => {
    const store = createStore();
    const auth = new AuthService(store, "test-secret", false);
    const request = { headers: { "user-agent": "Test browser" } };
    const admin = auth.issue(request, { role: "admin" });
    const share = auth.issue(request, { role: "share", shareId: "share-1", sessionVersion: 1 });
    const app = Fastify();
    await app.register(cookie);
    registerAuthSessionRoutes(app, auth);
    app.addHook("onRequest", async (request, reply) => {
      if (request.url.split("?")[0] === "/api/auth/logout") return;
      await reply.code(401).send({ error: "需要登录" });
    });
    await app.ready();

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers: { cookie: `raven_session=${admin.token}; raven_share_session=${share.token}` },
      });
      expect(response.statusCode).toBe(200);
      expect(auth.resolve(request, { admin: admin.token })).toBeNull();
      expect(auth.resolve(request, { share: share.token })).toBeNull();

      const unauthenticatedLogout = await app.inject({ method: "POST", url: "/api/auth/logout" });
      expect(unauthenticatedLogout.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
