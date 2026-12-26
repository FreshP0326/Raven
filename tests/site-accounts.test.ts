import Fastify from "fastify";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

const dirs: string[] = [];
async function makeDataDir() {
  const dir = await mkdtemp(join(tmpdir(), "site-accounts-test-"));
  dirs.push(dir);
  return dir;
}

describe("unified site accounts", () => {
  beforeEach(() => {
    process.env.RAVEN_DISABLE_DPAPI = "1";
  });

  afterEach(async () => {
    delete process.env.RAVEN_DISABLE_DPAPI;
    clearSiteAccountsKeyCache();
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("encrypts credentials at rest and reloads them after clearing key cache", async () => {
    const dataDir = await makeDataDir();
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
    const dataDir = await makeDataDir();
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

  it("exposes unified site account CRUD, verification, and real download verification routes", async () => {
    const dataDir = await makeDataDir();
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
    const dirMac = await makeDataDir();
    await writeFile(join(dirMac, "site-accounts.key.keyring"), JSON.stringify({
      version: 1, backend: "macos-keychain", account: "0123456789abcdef",
    }));
    await expect(getSiteAccountStorageProtection(dirMac)).resolves.toBe("macos-keychain");

    const dirLinux = await makeDataDir();
    await writeFile(join(dirLinux, "site-accounts.key.keyring"), JSON.stringify({
      version: 1, backend: "linux-secret-service", account: "fedcba9876543210",
    }));
    await expect(getSiteAccountStorageProtection(dirLinux)).resolves.toBe("linux-secret-service");

    const dirFallback = await makeDataDir();
    await expect(getSiteAccountStorageProtection(dirFallback)).resolves.toBe("local-keyfile");
    await saveSiteAccount(dirFallback, "danbooru", { login: "u", apiKey: "k-fallback" });
    await expect(getSiteAccountStorageProtection(dirFallback)).resolves.toBe("local-keyfile");
  });

  it("classifies Gelbooru HTTP 401 verify failures as auth-failed", async () => {
    const dataDir = await makeDataDir();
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
    const dataDir = await makeDataDir();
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

  it("marks behance, artstation, instagram, and pinterest as unsupported across summary and routes", async () => {
    const dataDir = await makeDataDir();
    const summaries = summarizeSiteAccounts({ version: 1 }, false);
    for (const site of ["behance", "artstation", "instagram", "pinterest"] as const) {
      expect(summaries.find((s) => s.site === site)?.capabilities).toEqual({
        browse: "unsupported",
        favorites: "unsupported",
        original: "unsupported",
        sync: "unsupported",
      });
    }
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async () => true, dataDir);
    try {
      for (const site of ["behance", "artstation", "instagram", "pinterest"]) {
        const putRes = await app.inject({ method: "PUT", url: `/api/admin/site-accounts/${site}`, payload: { credential: "abc" } });
        expect(putRes.statusCode).toBe(400);
        expect(putRes.json().error).toBe("该站点暂不支持");
        const verifyRes = await app.inject({ method: "POST", url: `/api/admin/site-accounts/${site}/verify` });
        expect(verifyRes.statusCode).toBe(400);
        const dlRes = await app.inject({ method: "POST", url: "/api/admin/site-accounts/verify-site-download", payload: { site, url: `https://www.${site}.com/test` } });
        expect(dlRes.statusCode).toBe(400);
        const delRes = await app.inject({ method: "DELETE", url: `/api/admin/site-accounts/${site}` });
        expect(delRes.statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }
  });

  it("probes live media CDN hosts for gelbooru and danbooru network checks", async () => {
    const dataDir = await makeDataDir();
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
