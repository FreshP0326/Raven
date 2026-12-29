import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearNetworkSettingsCache,
  clearWindowsProxyCache,
  networkFetch,
  parseGnomeProxySettings,
  parseKdeProxyConfig,
  parseMacOsScutilProxy,
  readNetworkSettings,
  resolveEffectiveProxy,
  saveNetworkSettings,
  stageImage,
} from "../src/server/network-settings.js";
import Fastify from "fastify";
import { registerOnlineGalleryRoutes } from "../src/server/online-gallery.js";

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "network-settings-"));
  directories.push(path);
  return path;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearNetworkSettingsCache();
  clearWindowsProxyCache();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("network settings", () => {
  it("uses safe defaults and persists validated limits without credentials", async () => {
    const dataDir = await directory();
    expect(await readNetworkSettings(dataDir)).toEqual({
      proxyMode: "system", proxyUrl: "", maxFileSizeBytes: 1024 * 1024 * 1024, downloads: 3, requestsPerSecond: 2,
    });
    const saved = await saveNetworkSettings(dataDir, {
      proxyMode: "manual", proxyUrl: "http://127.0.0.1:7890", maxFileSizeBytes: 4 * 1024 * 1024 * 1024, downloads: 4, requestsPerSecond: 3,
    });
    expect(await readNetworkSettings(dataDir)).toEqual(saved);
    expect(await readFile(join(dataDir, "network-settings.json"), "utf8")).not.toContain("password");
  });

  it("resolves effective proxy across direct, manual, and system modes", async () => {
    const dataDir = await directory();
    for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
      vi.stubEnv(key, "");
    }

    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890");
    await saveNetworkSettings(dataDir, {
      proxyMode: "direct", proxyUrl: "", maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2,
    });
    expect(await resolveEffectiveProxy(dataDir)).toEqual({ mode: "direct", proxyUrl: null, source: "direct" });

    await saveNetworkSettings(dataDir, {
      proxyMode: "manual", proxyUrl: "http://127.0.0.1:8888", maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2,
    });
    expect(await resolveEffectiveProxy(dataDir)).toEqual({ mode: "manual", proxyUrl: "http://127.0.0.1:8888", source: "manual" });

    await saveNetworkSettings(dataDir, {
      proxyMode: "system", proxyUrl: "", maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2,
    });
    expect(await resolveEffectiveProxy(dataDir)).toEqual({ mode: "system", proxyUrl: "http://127.0.0.1:7890", source: "env" });

    vi.stubEnv("HTTPS_PROXY", "127.0.0.1:7891");
    expect(await resolveEffectiveProxy(dataDir)).toEqual({ mode: "system", proxyUrl: "http://127.0.0.1:7891", source: "env" });

    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("ALL_PROXY", "socks5://127.0.0.1:1080");
    expect(await resolveEffectiveProxy(dataDir)).toEqual({ mode: "system", proxyUrl: "socks5://127.0.0.1:1080", source: "env" });
  });

  it("uses stubbed global fetch in system proxy mode even when HTTPS_PROXY is set", async () => {
    const dataDir = await directory();
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890");
    await saveNetworkSettings(dataDir, {
      proxyMode: "system", proxyUrl: "", maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 10,
    });
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await networkFetch("https://example.test/system", {}, dataDir);
    expect(await response.text()).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects proxy credentials, unsupported protocols and undersized file limits", async () => {
    const dataDir = await directory();
    const defaults = { maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2 };
    for (const value of [
      { ...defaults, proxyUrl: "http://user:secret@127.0.0.1:7890" },
      { ...defaults, proxyUrl: "ftp://127.0.0.1:1080" },
      { ...defaults, proxyUrl: "", maxFileSizeBytes: 1024 },
    ]) {
      await expect(saveNetworkSettings(dataDir, value), value.proxyUrl || "file limit").rejects.toThrow();
    }
  });

  it("accepts HTTP, HTTPS and SOCKS5 proxy endpoints", async () => {
    const dataDir = await directory();
    for (const proxyUrl of ["http://127.0.0.1:7890", "https://proxy.example:8443", "socks5://127.0.0.1:1080", "socks5h://127.0.0.1:1080"]) {
      await expect(saveNetworkSettings(dataDir, {
        proxyMode: "manual", proxyUrl, maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2,
      })).resolves.toMatchObject({ proxyUrl });
    }
  });

  it("exposes network settings only to admins and validates updates", async () => {
    const dataDir = await directory();
    const app = Fastify();
    registerOnlineGalleryRoutes(app, async (_request, reply) => { reply.code(401).send({ error: "unauthorized" }); return false; }, dataDir);
    try {
      expect((await app.inject("/api/admin/network-settings")).statusCode).toBe(401);
      expect((await app.inject({ method: "PUT", url: "/api/admin/network-settings", payload: {} })).statusCode).toBe(401);
    } finally {
      await app.close();
    }

    const adminApp = Fastify();
    registerOnlineGalleryRoutes(adminApp, async () => true, dataDir);
    try {
      const saved = await adminApp.inject({
        method: "PUT", url: "/api/admin/network-settings",
        payload: { proxyMode: "manual", proxyUrl: "http://127.0.0.1:7890", maxFileSizeBytes: 3 * 1024 ** 3, downloads: 5, requestsPerSecond: 4 },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ downloads: 5, requestsPerSecond: 4, maxFileSizeBytes: 3 * 1024 ** 3 });
      expect((await adminApp.inject("/api/admin/network-settings")).json()).toEqual(saved.json());
      const invalid = await adminApp.inject({
        method: "PUT", url: "/api/admin/network-settings",
        payload: { proxyMode: "manual", proxyUrl: "ftp://127.0.0.1:1080", maxFileSizeBytes: 3 * 1024 ** 3, downloads: 5, requestsPerSecond: 4 },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await adminApp.close();
    }
  });

  it("checks only the selected domains with HEAD and reports independent failures", async () => {
    const app = Fastify();
    const dir = await directory();
    registerOnlineGalleryRoutes(app, async () => true, dir);
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.method).toBe("HEAD");
      expect(init.redirect).toBe("manual");
      return new Response(null, { status: url.includes("pximg") ? 503 : 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await app.inject({ method: "POST", url: "/api/admin/network-settings/check", payload: { source: "pixiv" } });
      expect(result.json().sites).toEqual([{ source: "pixiv", api: "ok", media: "failed", checkedAt: expect.any(String) }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it("holds a download slot until the response body is consumed", async () => {
    const dataDir = await directory();
    await saveNetworkSettings(dataDir, {
      proxyUrl: "", maxFileSizeBytes: 50 * 1024 * 1024, downloads: 1, requestsPerSecond: 10,
    });
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close(); } }));
    });
    const first = await networkFetch("https://example.test/one", {}, dataDir);
    const waiting = networkFetch("https://example.test/two", {}, dataDir);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    await first.arrayBuffer();
    const second = await waiting;
    await second.arrayBuffer();
    expect(calls).toBe(2);
  });

  it("removes aborted requests from the concurrency queue", async () => {
    const dataDir = await directory();
    await saveNetworkSettings(dataDir, {
      proxyUrl: "", maxFileSizeBytes: 50 * 1024 * 1024, downloads: 1, requestsPerSecond: 10,
    });
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close(); } }));
    });
    const first = await networkFetch("https://example.test/one", {}, dataDir);
    const controller = new AbortController();
    const waiting = networkFetch("https://example.test/two", { signal: controller.signal }, dataDir);
    controller.abort();
    await expect(waiting).rejects.toThrow();
    await first.arrayBuffer();
    const third = await networkFetch("https://example.test/three", {}, dataDir);
    await third.arrayBuffer();
    expect(calls).toBe(2);
  });

  it("rejects oversized streamed bodies even when content length is missing", async () => {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(8));
        controller.close();
      },
    }));
    await expect(stageImage(response, 12)).rejects.toThrow("超出单文件大小上限");
  });

  it("parses macOS scutil, GNOME gsettings, and KDE kioslaverc system proxies safely", () => {
    expect(parseMacOsScutilProxy(`
      <dictionary> {
        HTTPEnable : 1
        HTTPProxy : 127.0.0.1
        HTTPPort : 7890
        HTTPSEnable : 1
        HTTPSProxy : 127.0.0.1
        HTTPSPort : 7891
      }
    `)).toBe("http://127.0.0.1:7891");
    expect(parseMacOsScutilProxy(`
      <dictionary> {
        SOCKSEnable : 1
        SOCKSProxy : 127.0.0.1
        SOCKSPort : 1080
      }
    `)).toBe("socks5://127.0.0.1:1080");
    expect(parseMacOsScutilProxy(`HTTPEnable : 0\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890`)).toBeNull();

    expect(parseGnomeProxySettings({
      mode: "'manual'",
      httpHost: "'127.0.0.1'",
      httpPort: "8080",
    })).toBe("http://127.0.0.1:8080");
    expect(parseGnomeProxySettings({
      mode: "'manual'",
      socksHost: "'127.0.0.1'",
      socksPort: "1080",
    })).toBe("socks5://127.0.0.1:1080");
    expect(parseGnomeProxySettings({
      mode: "'none'",
      httpHost: "'127.0.0.1'",
      httpPort: "8080",
    })).toBeNull();
    expect(parseGnomeProxySettings({
      mode: "'manual'",
      httpHost: "'user:pass@127.0.0.1'",
      httpPort: "8080",
    })).toBeNull();

    expect(parseKdeProxyConfig(`
[Proxy Settings]
ProxyType=1
httpsProxy=http://127.0.0.1 7890
`)).toBe("http://127.0.0.1:7890");
    expect(parseKdeProxyConfig(`
[Proxy Settings]
ProxyType=1
socksProxy=socks://127.0.0.1:1080
`)).toBe("socks5://127.0.0.1:1080");
    expect(parseKdeProxyConfig(`
[Proxy Settings]
ProxyType=0
httpProxy=http://127.0.0.1 7890
`)).toBeNull();
  });
});
