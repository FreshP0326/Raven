import { makeTempDir } from "./temp-directory.js";
import Fastify from "fastify";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSiteAccount,
  clearSiteAccountsKeyCache,
  getGalleryDlCredentials,
  getSiteAccountStorageProtection,
  readSiteAccounts,
  saveSiteAccount,
  summarizeSiteAccounts,
} from "../src/server/site-accounts.js";
import { classifyDownloadError, writeGalleryDlTempConfig } from "../src/server/creator-gallery.js";
import { saveNetworkSettings } from "../src/server/network-settings.js";
import { registerOnlineGalleryRoutes } from "../src/server/online-gallery.js";

describe("unified site accounts", () => {
  beforeEach(() => {
    process.env.RAVEN_DISABLE_DPAPI = "1";
  });

  afterEach(() => {
    delete process.env.RAVEN_DISABLE_DPAPI;
    clearSiteAccountsKeyCache();
    vi.unstubAllGlobals();
  });

  it("encrypts credentials at rest and reloads them after clearing key cache", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    await saveSiteAccount(dataDir, "danbooru", { login: "my_user", apiKey: "super-secret-api-key-123" });
    await saveSiteAccount(dataDir, "pixiv", {
      phpsessid: "987654_pixivSessionSecret",
      refreshToken: "refresh_token_0123456789abcdef",
    });
    await saveSiteAccount(dataDir, "x", {
      authToken: "x_auth_token_0123456789abcdef",
      ct0: "x_ct0_token_0123456789abcdef",
    });

    const rawEncrypted = await readFile(join(dataDir, "site-accounts.enc.json"), "utf8");
    expect(rawEncrypted).not.toContain("super-secret-api-key-123");
    expect(rawEncrypted).not.toContain("pixivSessionSecret");
    expect(rawEncrypted).not.toContain("refresh_token_0123456789abcdef");
    expect(rawEncrypted).not.toContain("x_auth_token_0123456789abcdef");

    clearSiteAccountsKeyCache(dataDir);
    const loaded = await readSiteAccounts(dataDir);
    expect(loaded.danbooru?.apiKey).toBe("super-secret-api-key-123");
    expect(loaded.pixiv?.refreshToken).toBe("refresh_token_0123456789abcdef");
    expect(loaded.x?.ct0).toBe("x_ct0_token_0123456789abcdef");

    const creds = await getGalleryDlCredentials(dataDir);
    expect(creds.danbooru).toEqual({ username: "my_user", apiKey: "super-secret-api-key-123" });
    expect(creds.pixiv).toEqual({ refreshToken: "refresh_token_0123456789abcdef" });
    expect(creds.x).toEqual({ authToken: "x_auth_token_0123456789abcdef", ct0: "x_ct0_token_0123456789abcdef" });

    const summaries = summarizeSiteAccounts(loaded, false);
    const pixivSummary = summaries.find((s) => s.site === "pixiv");
    expect(pixivSummary?.capabilities.favorites).toBe("ready");
    expect(pixivSummary?.capabilities.sync).toBe("ready");
    expect(JSON.stringify(summaries)).not.toContain("super-secret-api-key-123");

    await clearSiteAccount(dataDir, "pixiv", "phpsessid");
    expect((await readSiteAccounts(dataDir)).pixiv?.phpsessid).toBeUndefined();
    expect((await readSiteAccounts(dataDir)).pixiv?.refreshToken).toBe("refresh_token_0123456789abcdef");
    const refreshOnly = summarizeSiteAccounts(await readSiteAccounts(dataDir), false).find((s) => s.site === "pixiv");
    expect(refreshOnly?.capabilities.sync).toBe("needs-tool");
  });

  it("writes temporary gallery-dl config and Netscape cookie file without exposing secrets on argv", async () => {
    const temp = await writeGalleryDlTempConfig({
      danbooru: { username: "artist", apiKey: "db-key-xyz" },
      pixiv: { refreshToken: "pixiv-refresh-1234567890" },
      x: { authToken: "x_auth_token_0123456789abcdef", ct0: "x_ct0_token_0123456789abcdef" },
    });
    expect(temp).not.toBeNull();
    try {
      const configText = await readFile(temp!.configPath, "utf8");
      const parsed = JSON.parse(configText) as { extractor: Record<string, Record<string, string>> };
      expect(parsed.extractor.danbooru["api-key"]).toBe("db-key-xyz");
      expect(parsed.extractor.pixiv["refresh-token"]).toBe("pixiv-refresh-1234567890");
      const cookiesPath = parsed.extractor.twitter.cookies;
      const cookies = await readFile(cookiesPath, "utf8");
      expect(cookies).toContain("auth_token\tx_auth_token_0123456789abcdef");
      expect(cookies).toContain(".x.com");
      expect((await stat(cookiesPath)).isFile()).toBe(true);
    } finally {
      await rm(temp!.dir, { recursive: true, force: true });
    }
  });

  it("classifies download failures into actionable categories", () => {
    expect(classifyDownloadError({ code: "ENOENT" }).code).toBe("tool-missing");
    expect(classifyDownloadError(null, "HTTP 429 Too Many Requests").code).toBe("rate-limited");
    expect(classifyDownloadError(null, "HTTP 403 Forbidden api key invalid").code).toBe("auth-failed");
    expect(classifyDownloadError(null, "Connection reset by peer 10054").code).toBe("network-timeout");
    expect(classifyDownloadError(new Error("响应超出单文件大小上限")).code).toBe("size-limit");
    expect(classifyDownloadError(new Error("下载内容与来源记录不一致")).code).toBe("integrity-mismatch");
    expect(classifyDownloadError({ code: "ENOSPC" }).code).toBe("disk-full");

    const undiciTimeout = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        name: "ConnectTimeoutError",
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    const directTimeout = classifyDownloadError(undiciTimeout, "", { channel: "direct", proxyActive: false });
    expect(directTimeout.code).toBe("network-timeout");
    expect(directTimeout.message).not.toContain("gallery-dl");
    expect(directTimeout.action).toContain("系统代理");

    const abortTimeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(classifyDownloadError(abortTimeout, "", { channel: "direct", proxyActive: false }).code).toBe("network-timeout");

    const directUnknown = classifyDownloadError(new Error("unexpected response"), "", { channel: "direct", proxyActive: false });
    expect(directUnknown.code).toBe("unknown");
    expect(directUnknown.message).not.toContain("gallery-dl");

    expect(classifyDownloadError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), "", { channel: "direct", proxyActive: true }).code).toBe("proxy-error");
  });

  it("reports nested fetch connect timeouts cleanly on verify-download without mentioning gallery-dl", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error (timeout: 10000ms)"), {
          name: "ConnectTimeoutError",
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      });
    }));

    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/admin/site-accounts/verify-download",
        payload: { source: "danbooru" },
      });
      expect(res.statusCode).toBe(200);
      const dd = res.json().directDownload;
      expect(dd.ok).toBe(false);
      expect(dd.errorCode).toBe("network-timeout");
      expect(dd.error).not.toContain("gallery-dl");
      expect(dd.advice).toMatch(/代理/);
    } finally {
      await app.close();
    }
  });

  it("requires consent to save an offline Pixiv session and never overrides a rejection", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    const fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));
    vi.stubGlobal("fetch", fetch);
    const save = (saveIfOffline: boolean) => app.inject({
      method: "PUT", url: "/api/admin/site-accounts/pixiv", payload: { phpsessid: "123_new", saveIfOffline },
    });
    try {
      await saveSiteAccount(dataDir, "pixiv", { phpsessid: "123_old", lastVerifiedAt: new Date().toISOString() });
      expect((await save(false)).json().code).toBe("pixiv-unreachable");
      fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
      const denied = await save(true);
      expect(denied.statusCode).toBe(502);
      expect(denied.json().code).toBe("pixiv-access-denied");
      expect((await readSiteAccounts(dataDir)).pixiv?.phpsessid).toBe("123_old");
      expect((await save(true)).statusCode).toBe(200);
      expect((await readSiteAccounts(dataDir)).pixiv).toMatchObject({ phpsessid: "123_new", lastVerifiedAt: null });
      fetch.mockResolvedValueOnce(Response.json({ body: { thumbnails: { illust: [] }, page: { ids: [] } } }));
      expect((await save(false)).statusCode).toBe(200);
      expect(fetch.mock.calls.every(([url]) => url.pathname === "/ajax/follow_latest/illust")).toBe(true);
      expect((await readSiteAccounts(dataDir)).pixiv?.lastVerifiedAt).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it("exposes unified site account CRUD, verification, and real download verification routes", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    const png = await sharp({ create: { width: 16, height: 12, channels: 3, background: "#4488cc" } }).png().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const target = String(input);
      if (target.includes("/profile.json")) return Response.json({ id: 99, name: "demo_user" });
      if (target.includes("cdn.donmai.us")) return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      if (target.includes("danbooru.donmai.us/posts.json")) {
        return Response.json([{ id: 555, preview_file_url: "https://cdn.donmai.us/sample.png", file_url: "https://cdn.donmai.us/sample.png" }]);
      }
      return Response.json([]);
    }));

    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      const saved = await app.inject({
        method: "PUT",
        url: "/api/admin/site-accounts/danbooru",
        payload: { login: "demo_user", apiKey: "secret-danbooru-key" },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain("secret-danbooru-key");
      expect(saved.json().sites.find((s: { site: string }) => s.site === "danbooru").configured).toBe(true);

      const verified = await app.inject({ method: "POST", url: "/api/admin/site-accounts/danbooru/verify" });
      expect(verified.statusCode).toBe(200);
      expect(verified.json().ok).toBe(true);

      const dlVerify = await app.inject({
        method: "POST",
        url: "/api/admin/site-accounts/verify-download",
        payload: { source: "danbooru" },
      });
      expect(dlVerify.statusCode).toBe(200);
      expect(dlVerify.json().directDownload).toMatchObject({
        ok: true,
        source: "danbooru",
        status: 200,
        bytes: png.byteLength,
        format: "png",
        width: 16,
        height: 12,
      });

      const deleted = await app.inject({ method: "DELETE", url: "/api/admin/site-accounts/danbooru" });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().sites.find((s: { site: string }) => s.site === "danbooru").configured).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("detects keyring marker metadata and falls back to local-keyfile when disabled", async () => {
    const dirMac = makeTempDir("site-accounts-test-");
    await writeFile(join(dirMac, "site-accounts.key.keyring"), JSON.stringify({
      version: 1, backend: "macos-keychain", account: "0123456789abcdef",
    }));
    await expect(getSiteAccountStorageProtection(dirMac)).resolves.toBe("macos-keychain");

    const dirLinux = makeTempDir("site-accounts-test-");
    await writeFile(join(dirLinux, "site-accounts.key.keyring"), JSON.stringify({
      version: 1, backend: "linux-secret-service", account: "fedcba9876543210",
    }));
    await expect(getSiteAccountStorageProtection(dirLinux)).resolves.toBe("linux-secret-service");

    const dirFallback = makeTempDir("site-accounts-test-");
    await expect(getSiteAccountStorageProtection(dirFallback)).resolves.toBe("local-keyfile");
    await saveSiteAccount(dirFallback, "danbooru", { login: "u", apiKey: "k-fallback" });
    await expect(getSiteAccountStorageProtection(dirFallback)).resolves.toBe("local-keyfile");
  });

  it("classifies Gelbooru HTTP 401 verify failures as auth-failed", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    await saveSiteAccount(dataDir, "gelbooru", { login: "123456", apiKey: "bad-key" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));

    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      const res = await app.inject({ method: "POST", url: "/api/admin/site-accounts/gelbooru/verify" });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe("站点拒绝访问或登录凭据已失效");
    } finally {
      await app.close();
    }
  });

  it("includes direct-mode proxy guidance on Gelbooru verify timeout", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    await saveSiteAccount(dataDir, "gelbooru", { login: "123456", apiKey: "secret-key" });
    await saveNetworkSettings(dataDir, {
      proxyMode: "direct",
      proxyUrl: "",
      maxFileSizeBytes: 1024 ** 3,
      downloads: 3,
      requestsPerSecond: 2,
    });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error (timeout: 10000ms)"), {
          name: "ConnectTimeoutError",
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      });
    }));

    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      const res = await app.inject({ method: "POST", url: "/api/admin/site-accounts/gelbooru/verify" });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toContain("直连模式");
      expect(res.json().error).toContain("系统代理");
    } finally {
      await app.close();
    }
  });

  it("requires the tool for gallery sources and rejects mismatched sites and cookies", async () => {
    const dir = makeTempDir("site-accounts-test-");
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dir);
    try {
      for (const site of ["behance", "artstation", "instagram", "pinterest"]) {
        expect(summarizeSiteAccounts({ version: 1 }, false).find(s => s.site === site)?.capabilities.sync).toBe("needs-tool");
        const path = "/api/admin/site-accounts/";
        expect((await app.inject({ method: "PUT", url: path + site, payload: { credential: ".example.com\tTRUE\t/\tTRUE\t0\tname\tvalue" } })).statusCode).toBe(400);
        expect((await app.inject({ method: "POST", url: path + "verify-site-download", payload: { site, url: "https://example.org/artist" } })).statusCode).toBe(400);
      }
    } finally { await app.close(); }
  });

  it("checks the bound instance profile and keeps failed auth distinct from configuration", async () => {
    const dir = makeTempDir("site-accounts-test-");
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dir);
    const url = "/api/admin/site-accounts/mastodon";
    try {
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: "1", username: "demo" })).mockResolvedValueOnce(new Response(null, { status: 401 }));
      vi.stubGlobal("fetch", fetch);
      expect((await app.inject({ method: "PUT", url, payload: { domain: "mastodon.social", credential: "example" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: url + "/verify" })).statusCode).toBe(200);
      expect(String(fetch.mock.calls[0][0])).toBe("https://mastodon.social/api/v1/accounts/verify_credentials");
      expect((await app.inject({ method: "POST", url: url + "/verify" })).statusCode).toBe(502);
    } finally { await app.close(); }
  });

  it("probes live media CDN hosts for gelbooru and danbooru network checks", async () => {
    const dataDir = makeTempDir("site-accounts-test-");
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      urls.push(String(input));
      return new Response(null, { status: 200 });
    }));

    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      const gelbooru = await app.inject({
        method: "POST",
        url: "/api/admin/network-settings/check",
        payload: { source: "gelbooru" },
      });
      expect(gelbooru.statusCode).toBe(200);
      expect(urls).toContain("https://gelbooru.com/");
      expect(urls).toContain("https://img4.gelbooru.com/");

      urls.length = 0;
      const danbooru = await app.inject({
        method: "POST",
        url: "/api/admin/network-settings/check",
        payload: { source: "danbooru" },
      });
      expect(danbooru.statusCode).toBe(200);
      expect(urls).toContain("https://danbooru.donmai.us/");
      expect(urls).toContain("https://cdn.donmai.us/");
    } finally {
      await app.close();
    }
  });
});
