import { bucketForUrl, syncRateLimiter } from "./sync-rate-limiter.js";
import { mkdir, mkdtemp, stat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { buildConnector, Agent, EnvHttpProxyAgent, ProxyAgent, fetch as proxyFetch, type RequestInit as UndiciRequestInit } from "undici";
import { SocksClient } from "socks";

const execFileAsync = promisify(execFile);

export type ProxyMode = "direct" | "system" | "manual";

export type NetworkSettings = {
  proxyMode: ProxyMode;
  proxyUrl: string;
  maxFileSizeBytes: number;
  downloads: number;
  requestsPerSecond: number;
};

export type EffectiveProxy = {
  mode: ProxyMode;
  proxyUrl: string | null;
  source: "direct" | "env" | "windows-system" | "manual";
};

const defaults: NetworkSettings = {
  proxyMode: "direct",
  proxyUrl: "",
  maxFileSizeBytes: 1024 * 1024 * 1024,
  downloads: 3,
  requestsPerSecond: 2,
};
const settingsPath = (dataDir: string) => join(dataDir, "network-settings.json");
const originalGlobalFetch = globalThis.fetch;
const DISPATCHER_CONNECTIONS = 64;
const MAX_DISPATCHER_POOL = 16;
const NETWORK_SETTINGS_TTL_MS = 2_000;
const dispatcherPool = new Map<string, ProxyAgent | Agent>();
let systemProxyAgent: EnvHttpProxyAgent | undefined;
let directAgent: Agent | undefined;
let activeRequests = 0;
let nextRequestAt = 0;
const requestQueue: Array<() => void> = [];
let winProxyCache: { at: number; url: string | null } | null = null;

function getDirectDispatcher(): Agent {
  directAgent ??= new Agent({
    connections: DISPATCHER_CONNECTIONS,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    allowH2: true,
  });
  return directAgent;
}

function normalizeProxyCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Windows ProxyServer can be "http=127.0.0.1:7890;https=127.0.0.1:7890" or bare "127.0.0.1:7890".
  let picked = trimmed;
  if (trimmed.includes("=")) {
    const entries = trimmed.split(";").map((part) => part.trim()).filter(Boolean);
    const preferred =
      entries.find((part) => /^https=/i.test(part)) ??
      entries.find((part) => /^http=/i.test(part)) ??
      entries.find((part) => /^socks=/i.test(part)) ??
      entries[0];
    if (!preferred) return null;
    const eq = preferred.indexOf("=");
    const proto = preferred.slice(0, eq).toLowerCase();
    const addr = preferred.slice(eq + 1).trim();
    if (!addr) return null;
    picked = addr.includes("://") ? addr : `${proto === "socks" ? "socks5" : "http"}://${addr}`;
  } else if (!picked.includes("://")) {
    picked = `http://${picked}`;
  }
  try {
    const parsed = new URL(picked);
    if (!parsed.hostname || parsed.port === "0" || parsed.username || parsed.password) return null;
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) return null;
    if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) return null;
    return parsed.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function clearWindowsProxyCache(): void {
  winProxyCache = null;
}

export async function readWindowsSystemProxy(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  if (winProxyCache && Date.now() - winProxyCache.at < 60_000) return winProxyCache.url;
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { windowsHide: true, timeout: 3_000, maxBuffer: 64 * 1024 },
    );
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im.exec(stdout);
    const enabled = enableMatch ? Number(enableMatch[1]) !== 0 : false;
    if (!enabled) {
      winProxyCache = { at: Date.now(), url: null };
      return null;
    }
    const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(stdout);
    const normalized = serverMatch ? normalizeProxyCandidate(serverMatch[1]) : null;
    winProxyCache = { at: Date.now(), url: normalized };
    return normalized;
  } catch {
    winProxyCache = { at: Date.now(), url: null };
    return null;
  }
}

export async function resolveEffectiveProxy(dataDir: string, preloaded?: NetworkSettings): Promise<EffectiveProxy> {
  const settings = preloaded ?? await readNetworkSettings(dataDir);
  if (settings.proxyMode === "direct") return { mode: "direct", proxyUrl: null, source: "direct" };
  if (settings.proxyMode === "manual") return { mode: "manual", proxyUrl: settings.proxyUrl, source: "manual" };
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  if (envProxy?.trim()) {
    const normalized = normalizeProxyCandidate(envProxy);
    return { mode: "system", proxyUrl: normalized ?? envProxy.trim(), source: "env" };
  }
  const winProxy = await readWindowsSystemProxy();
  if (winProxy) return { mode: "system", proxyUrl: winProxy, source: "windows-system" };
  return { mode: "system", proxyUrl: null, source: "direct" };
}

function createDispatcher(url: string): ProxyAgent | Agent {
  const parsed = new URL(url);
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    const secureConnect = buildConnector({});
    const port = Number(parsed.port || 1080);
    return new Agent({
      connections: DISPATCHER_CONNECTIONS,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
      allowH2: true,
      connect(options, callback) {
        void SocksClient.createConnection({
          command: "connect",
          proxy: { host: hostname, port, type: 5 },
          destination: { host: options.hostname, port: Number(options.port || (options.protocol === "https:" ? 443 : 80)) },
        }).then(({ socket }) => {
          if (options.protocol === "https:") secureConnect({ ...options, httpSocket: socket }, callback);
          else callback(null, socket);
        }, error => callback(error, null));
      },
    });
  }
  return new ProxyAgent({
    uri: url,
    connections: DISPATCHER_CONNECTIONS,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    allowH2: true,
  });
}

function getPooledDispatcher(url: string): ProxyAgent | Agent {
  const existing = dispatcherPool.get(url);
  if (existing) {
    // Refresh insertion order for simple LRU eviction.
    dispatcherPool.delete(url);
    dispatcherPool.set(url, existing);
    return existing;
  }
  if (dispatcherPool.size >= MAX_DISPATCHER_POOL) {
    const oldest = dispatcherPool.entries().next();
    if (!oldest.done) {
      dispatcherPool.delete(oldest.value[0]);
      void oldest.value[1].close();
    }
  }
  const created = createDispatcher(url);
  dispatcherPool.set(url, created);
  return created;
}

function validate(value: unknown): NetworkSettings {
  if (!value || typeof value !== "object") throw new Error("网络设置无效");
  const candidate = value as Partial<NetworkSettings>;
  const url = typeof candidate.proxyUrl === "string" ? candidate.proxyUrl.trim() : "";
  const proxyMode: ProxyMode = candidate.proxyMode === undefined ? (url ? "manual" : "direct") : candidate.proxyMode as ProxyMode;
  if (proxyMode !== "direct" && proxyMode !== "system" && proxyMode !== "manual") throw new Error("代理模式无效");
  if (url) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("代理地址无效"); }
    if (!parsed.hostname || parsed.port === "0" || !(parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") || parsed.username || parsed.password || (parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash)
      throw new Error("代理地址需为不含认证信息的 HTTP、HTTPS 或 SOCKS5 地址");
  }
  if (proxyMode === "manual" && !url) throw new Error("手动代理需要填写代理地址");
  const maxFileSizeBytes = candidate.maxFileSizeBytes;
  const downloads = candidate.downloads;
  const requestsPerSecond = candidate.requestsPerSecond;
  if (!Number.isSafeInteger(maxFileSizeBytes) || (maxFileSizeBytes ?? 0) < 50 * 1024 * 1024 || (maxFileSizeBytes ?? 0) > 20 * 1024 * 1024 * 1024)
    throw new Error("单文件上限需在 50 MiB 到 20 GiB 之间");
  if (!Number.isSafeInteger(downloads) || (downloads ?? 0) < 1 || (downloads ?? 0) > 10) throw new Error("下载并发需在 1 到 10 之间");
  if (!Number.isSafeInteger(requestsPerSecond) || (requestsPerSecond ?? 0) < 1 || (requestsPerSecond ?? 0) > 20)
    throw new Error("请求速率需在每秒 1 到 20 次之间");
  return { proxyMode, proxyUrl: proxyMode === "manual" ? url : "", maxFileSizeBytes: maxFileSizeBytes!, downloads: downloads!, requestsPerSecond: requestsPerSecond! };
}

const settingsCache = new Map<string, { key: string; value: NetworkSettings; checkedAt: number }>();

export function clearNetworkSettingsCache(dataDir?: string): void {
  if (dataDir) settingsCache.delete(dataDir);
  else settingsCache.clear();
}

export async function readNetworkSettings(dataDir: string): Promise<NetworkSettings> {
  const cached = settingsCache.get(dataDir);
  const now = Date.now();
  if (cached && now - cached.checkedAt < NETWORK_SETTINGS_TTL_MS) {
    return { ...cached.value };
  }
  try {
    const path = settingsPath(dataDir);
    const info = await stat(path);
    const key = `${info.mtimeMs}:${info.size}:${info.ino}`;
    if (cached?.key === key) {
      cached.checkedAt = now;
      return { ...cached.value };
    }
    const value = validate(JSON.parse(await readFile(path, "utf8")));
    settingsCache.set(dataDir, { key, value, checkedAt: now });
    return { ...value };
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    throw error;
  }
}

export async function saveNetworkSettings(dataDir: string, value: unknown): Promise<NetworkSettings> {
  const settings = validate(value);
  await mkdir(dataDir, { recursive: true });
  const path = settingsPath(dataDir);
  const temporary = path + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(settings, null, 2), { mode: 0o600 });
  await rename(temporary, path);
  settingsCache.delete(dataDir);
  clearWindowsProxyCache();
  if (settings.proxyMode === "manual" && settings.proxyUrl) {
    getPooledDispatcher(settings.proxyUrl);
  }
  return settings;
}

export interface RawProxiedFetchOptions {
  timeoutMs?: number;
  overrideProxy?: string | null;
  settings?: NetworkSettings;
}

export async function rawProxiedFetch(
  input: string | URL,
  init: RequestInit,
  dataDir: string,
  opts?: RawProxiedFetchOptions,
): Promise<Response> {
  const settings = opts?.settings ?? await readNetworkSettings(dataDir);
  if (opts?.timeoutMs) {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    init = { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout };
  }
  if (opts?.overrideProxy) {
    return proxyFetch(input, { ...init, dispatcher: getPooledDispatcher(opts.overrideProxy) } as UndiciRequestInit) as unknown as Response;
  }
  if (settings.proxyMode === "direct") {
    if (globalThis.fetch === originalGlobalFetch) {
      return proxyFetch(input, { ...init, dispatcher: getDirectDispatcher() } as UndiciRequestInit) as unknown as Response;
    }
    return fetch(input, init);
  }
  if (settings.proxyMode === "system") {
    const hasEnvProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy);
    if (hasEnvProxy) {
      systemProxyAgent ??= new EnvHttpProxyAgent({
        connections: DISPATCHER_CONNECTIONS,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
        allowH2: true,
      });
      return proxyFetch(input, { ...init, dispatcher: systemProxyAgent } as UndiciRequestInit) as unknown as Response;
    }
    const winProxy = await readWindowsSystemProxy();
    if (winProxy) {
      return proxyFetch(input, { ...init, dispatcher: getPooledDispatcher(winProxy) } as UndiciRequestInit) as unknown as Response;
    }
    if (globalThis.fetch === originalGlobalFetch) {
      return proxyFetch(input, { ...init, dispatcher: getDirectDispatcher() } as UndiciRequestInit) as unknown as Response;
    }
    return fetch(input, init);
  }
  return proxyFetch(input, { ...init, dispatcher: getPooledDispatcher(settings.proxyUrl) } as UndiciRequestInit) as unknown as Response;
}

export async function networkFetch(input: string | URL, init: RequestInit, dataDir: string, timeoutMs?: number): Promise<Response> {
  const settings = await readNetworkSettings(dataDir);
  await acquire(settings.downloads, settings.requestsPerSecond, init.signal ?? undefined);
  return fetchWithLease(input, init, dataDir, timeoutMs, settings, release);
}

export async function siteFetch(input: string | URL, init: RequestInit, dataDir: string, timeoutMs: number,
  kind: "api" | "cdn" = "api"): Promise<Response> {
  const settings = await readNetworkSettings(dataDir);
  const bucket = bucketForUrl(new URL(input), kind);
  const done = await syncRateLimiter.acquire(bucket, init.signal ?? undefined);
  return fetchWithLease(input, init, dataDir, timeoutMs, settings, done, bucket);
}

async function fetchWithLease(input: string | URL, init: RequestInit, dataDir: string, timeoutMs: number | undefined,
  settings: NetworkSettings, release: () => void, bucket?: string): Promise<Response> {
  try {
    // Start the transport timeout only after the rate limiter admits the request.
    const response = await rawProxiedFetch(input, init, dataDir, { timeoutMs, settings });
    if (bucket) {
      if (response.status === 429 || response.status === 503) {
        syncRateLimiter.reportRateLimit(bucket, response.status, response.headers.get("retry-after"));
      } else if (response.ok) syncRateLimiter.reportSuccess(bucket);
    }
    if (!response.ok) await response.body?.cancel();
    if (!response.ok || !response.body) {
      release();
      return response;
    }
    const reader = response.body.getReader();
    let released = false;
    const finish = () => {
      if (released) return;
      released = true;
      release();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            finish();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason); } finally { finish(); }
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    release();
    throw error;
  }
}

export class FileLimitError extends Error {
  constructor() { super("响应超出单文件大小上限"); }
}

// Validate the full image before serving it, without buffering large originals in memory.
export async function stageImage(response: Response, maxBytes: number) {
  const body = response.body;
  if (!body) throw new Error("响应内容为空");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await body.cancel();
    throw new FileLimitError();
  }
  let directory: string | undefined;
  const cleanup = async () => {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  };
  async function* chunks(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader();
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        length += value.byteLength;
        if (length > maxBytes) throw new FileLimitError();
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  try {
    directory = await mkdtemp(join(tmpdir(), "raven-image-"));
    const path = join(directory, "original");
    await pipeline(chunks(body), createWriteStream(path, { mode: 0o600 }));
    return { path, cleanup, open() {
      const stream = createReadStream(path);
      stream.once("close", () => { void cleanup().catch(() => {}); });
      return stream;
    } };
  } catch (error) {
    if (!body.locked) await body.cancel().catch(() => {});
    await cleanup();
    throw error;
  }
}

async function acquire(concurrency: number, requestsPerSecond: number, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  while (activeRequests >= concurrency) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        const index = requestQueue.indexOf(wake);
        if (index >= 0) requestQueue.splice(index, 1);
        reject(signal?.reason ?? new Error("请求已取消"));
      };
      requestQueue.push(wake);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    signal?.throwIfAborted();
  }
  activeRequests++;
  const now = Date.now();
  const startAt = Math.max(now, nextRequestAt);
  nextRequestAt = startAt + 1000 / requestsPerSecond;
  if (startAt > now) {
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const timer = setTimeout(finish, startAt - now);
        const cancel = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          reject(signal?.reason ?? new Error("请求已取消"));
        };
        signal?.addEventListener("abort", cancel, { once: true });
        timer.unref?.();
      });
      signal?.throwIfAborted();
    } catch (error) {
      release();
      throw error;
    }
  }
}

function release(): void {
  activeRequests--;
  requestQueue.shift()?.();
}
