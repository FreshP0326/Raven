import { type SyncSettings, CreatorInputError, isRecord, validateGalleryUrl } from "./vault/index.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileTypeFromBuffer } from "file-type";
import ipaddr from "ipaddr.js";
import { rawProxiedFetch, readNetworkSettings, resolveEffectiveProxy, type NetworkSettings } from "./network-settings.js";
import { getGalleryDlCredentials, readSiteAccounts, type GalleryDlCredentials } from "./site-accounts.js";
import { bucketForUrl, syncRateLimiter } from "./sync-rate-limiter.js";
import type { Provider } from "./subscription.js";

export type { Provider } from "./subscription.js";

export type DownloadErrorCode =
  | "tool-missing"
  | "auth-failed"
  | "rate-limited"
  | "network-timeout"
  | "proxy-error"
  | "not-found"
  | "size-limit"
  | "integrity-mismatch"
  | "disk-full"
  | "format-unsupported"
  | "unknown";

export interface ClassifiedDownloadError {
  code: DownloadErrorCode;
  message: string;
  action: string;
}

export interface ClassifyDownloadErrorOptions {
  channel?: "gallery-dl" | "direct";
  proxyActive?: boolean;
}

export interface DirectDownloadResult {
  ext: string;
  size: number;
  md5: string;
  sha256: string;
  buffer?: Buffer;
}

function collectErrorText(error: unknown, maxDepth = 5): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): void => {
    if (value === null || value === undefined || depth > maxDepth) return;
    if (typeof value === "string") {
      if (value) parts.push(value);
      return;
    }
    if (typeof value !== "object") {
      parts.push(String(value));
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    const rec = value as {
      name?: unknown;
      code?: unknown;
      errno?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (typeof rec.name === "string" && rec.name) parts.push(rec.name);
    if (rec.code !== undefined && rec.code !== null && String(rec.code)) parts.push(String(rec.code));
    if (rec.errno !== undefined && rec.errno !== null && String(rec.errno)) parts.push(String(rec.errno));
    if (typeof rec.message === "string" && rec.message) parts.push(rec.message);
    if (rec.cause !== undefined) visit(rec.cause, depth + 1);
    if (Array.isArray(rec.errors)) {
      for (const item of rec.errors) visit(item, depth + 1);
    }
  };
  visit(error, 0);
  return parts.join("\n");
}

export function classifyDownloadError(
  error: unknown,
  stderr = "",
  options?: ClassifyDownloadErrorOptions,
): ClassifiedDownloadError {
  const channel = options?.channel ?? "gallery-dl";
  const proxyActive = Boolean(options?.proxyActive);
  const code = isRecord(error) ? String(error.code ?? "") : "";
  const combined = `${collectErrorText(error)}\n${stderr}`;
  if (code === "ENOENT" || /未找到 gallery-dl|not found.*gallery-dl/i.test(combined)) {
    return { code: "tool-missing", message: "未找到 gallery-dl 下载组件", action: "请安装 gallery-dl 并加入 PATH，或设置 RAVEN_GALLERY_DL" };
  }
  if (/ENOSPC|no space left|磁盘空间不足/i.test(combined)) {
    return { code: "disk-full", message: "磁盘空间不足，无法保存下载文件", action: "请清理磁盘空间或更换素材库目录后重试" };
  }
  if (/超出单文件大小上限|filesize-max|FileLimitError/i.test(combined)) {
    return { code: "size-limit", message: "文件超过单文件大小上限", action: "可在「网络与下载」中调高单文件大小上限" };
  }
  if (/与来源记录不一致|md5|integrity/i.test(combined)) {
    return { code: "integrity-mismatch", message: "下载内容校验失败，与来源记录不一致", action: "请稍后重试下载" };
  }
  if (/不是支持的图片或视频|不支持的图片格式/i.test(combined)) {
    return { code: "format-unsupported", message: "下载内容不是支持的图片或视频格式", action: "当前仅支持 jpg、png、gif、webp、avif、mp4、webm" };
  }
  if (/429|too many requests|rate.?limit/i.test(combined)) {
    return { code: "rate-limited", message: "站点触发限流（HTTP 429），已暂停重试", action: "请降低请求速率或等待几分钟后重试" };
  }
  if (/\b401\b|\b403\b|api.?key|authentication|refresh.?token|unauthori/i.test(combined)) {
    return { code: "auth-failed", message: "站点拒绝访问或登录凭据已失效", action: "请在「站点与账号」中检查并更新凭据" };
  }
  if (/\b404\b|\b410\b|not found/i.test(combined)) {
    return { code: "not-found", message: "作品不存在或已被删除", action: "可跳过此作品并继续同步其他内容" };
  }
  if (/proxy|socks|ECONNREFUSED.*(789|1080|10808|10809)/i.test(combined) || (proxyActive && /\bECONNREFUSED\b/i.test(combined))) {
    return { code: "proxy-error", message: "代理连接失败，请检查代理服务是否运行", action: "可在「网络与下载」中测试连接或切换代理模式" };
  }
  if (/timed? ?out|TimeoutError|AbortError|ConnectTimeoutError|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|reset by peer|10054|ENOTFOUND|EAI_AGAIN|socket hang up|ERR_TLS|CERT_|TLS|fetch failed/i.test(combined)) {
    if (channel === "direct" && !proxyActive) {
      return {
        code: "network-timeout",
        message: "网络连接超时或无法直连站点",
        action: "当前为直连模式，请在「网络与下载」中切换为「系统代理」或配置手动代理后重试",
      };
    }
    return { code: "network-timeout", message: "网络连接超时或被重置", action: "请在「网络与下载」中检查代理与站点连通性后重试" };
  }
  if (channel === "direct") {
    return {
      code: "unknown",
      message: "站点直连下载失败，请检查网络及代理配置后重试",
      action: "可检查「网络与下载」和「站点与账号」状态后重试",
    };
  }
  return { code: "unknown", message: "gallery-dl 执行失败，请检查网络及站点配置后重试", action: "可检查「网络与下载」和「站点与账号」状态后重试" };
}

export async function writeGalleryDlTempConfig(
  creds: GalleryDlCredentials,
  disableDanbooruAuth = false,
): Promise<{ dir: string; configPath: string } | null> {
  const extractor: Record<string, Record<string, unknown>> = {};
  if (!disableDanbooruAuth && creds.danbooru) {
    extractor.danbooru = { username: creds.danbooru.username, "api-key": creds.danbooru.apiKey };
  } else if (disableDanbooruAuth) {
    extractor.danbooru = { username: null, password: null, "api-key": null };
  }
  if (creds.gelbooru) {
    extractor.gelbooru = { "user-id": creds.gelbooru.userId, "api-key": creds.gelbooru.apiKey };
  }
  if (creds.pixiv?.refreshToken) {
    extractor.pixiv = { "refresh-token": creds.pixiv.refreshToken };
  }
  const genericEntries = Object.entries(creds.generic ?? {});
  const cookieSources: Record<string, string> = {};
  for (const [site, record] of genericEntries) {
    if (!record?.credential) continue;
    if (site === "misskey") extractor.misskey = { "access-token": record.credential };
    else if (site === "mastodon") extractor.mastodon = { "access-token": record.credential };
    else if (site === "bluesky") extractor.bluesky = { username: record.credential };
    else if (record.credential.includes("\t") || record.credential.includes("=")) cookieSources[site] = record.credential;
  }
  const hasTwitter = Boolean(creds.x?.authToken && creds.x?.ct0);
  if (!Object.keys(extractor).length && !Object.keys(cookieSources).length && !hasTwitter) return null;

  const dir = await mkdtemp(join(tmpdir(), "raven-gdl-"));
  if (hasTwitter && creds.x) {
    const cookiePath = join(dir, "cookies.txt");
    const expiry = Math.floor(Date.now() / 1000) + 86_400 * 30;
    const lines = [
      "# Netscape HTTP Cookie File",
      `.x.com\tTRUE\t/\tTRUE\t${expiry}\tauth_token\t${creds.x.authToken}`,
      `.x.com\tTRUE\t/\tTRUE\t${expiry}\tct0\t${creds.x.ct0}`,
      `.twitter.com\tTRUE\t/\tTRUE\t${expiry}\tauth_token\t${creds.x.authToken}`,
      `.twitter.com\tTRUE\t/\tTRUE\t${expiry}\tct0\t${creds.x.ct0}`,
      "",
    ];
    await writeFile(cookiePath, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
    extractor.twitter = { cookies: cookiePath };
  }
  for (const [site, cookie] of Object.entries(cookieSources)) {
    const cookiePath = join(dir, `${site}-cookies.txt`);
    const content = cookie.includes("\t") && !cookie.startsWith("# Netscape")
      ? `# Netscape HTTP Cookie File\n${cookie}\n` : cookie;
    await writeFile(cookiePath, content, { encoding: "utf8", mode: 0o600 });
    extractor[site] = { ...(extractor[site] ?? {}), cookies: cookiePath };
  }
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ extractor }), { encoding: "utf8", mode: 0o600 });
  return { dir, configPath };
}

export type Post = {
  provider: Provider;
  id: string;
  custom?: { url: string; position: number; after?: string; postUrl?: string };
  page?: number;
  pages?: number;
  md5: string;
  rating: string;
  tags: string[];
  mediaUrl?: string;
  referer?: string;
  createdAt?: string;
};

export type Source = {
  probeOnly?: boolean;
  provider: Provider;
  tag: string;
  after?: string;
  afterId?: string;
  lastPostCount?: number;
  postCountVerifiedAt?: number;
};

export type FeedEntry = { posts: Post[]; maxId?: string; postCount?: number };

/** Cursor for the next request. append persists this page before advancing. */
export interface ScanPages {
  page: number;
  cursor?: string;
  append(posts: Post[], next?: string): Promise<void>;
}

export interface GalleryTransport {
  probeUser?(id:string,signal:AbortSignal,settings:SyncSettings):Promise<"账号已注销"|"用户不存在"|"用户已删除"|null>;
  enumerate(source: Source, signal: AbortSignal, settings?: SyncSettings, discovered?: (count: number) => void, pages?: ScanPages, opts?: { knownPixivIds?: ReadonlySet<string> }): Promise<Post[]>;
  download(post: Post, directory: string, signal: AbortSignal, settings?: SyncSettings): Promise<void>;
  downloadDirect?(post: Post, targetFilePath: string, signal: AbortSignal, settings?: SyncSettings, opts?: { maxInMemoryBytes?: number }): Promise<DirectDownloadResult | null>;
  enumerateFeed?(provider: Provider, sources: Source[], signal: AbortSignal, settings?: SyncSettings): Promise<Array<FeedEntry | null>>;
  enumerateBatch?(
    sources: Source[],
    signal: AbortSignal,
    settings?: SyncSettings,
    discovered?: (index: number, count: number) => void,
  ): Promise<Array<{ status: "fulfilled"; value: Post[] } | { status: "rejected"; reason: unknown }>>;
  downloadGalleryBatch?(
    posts: Post[],
    directory: string,
    signal: AbortSignal,
    settings?: SyncSettings,
  ): Promise<Map<string, string>>;
}

const GALLERY_CDN_EXACT_HOSTS = new Set([
  "pbs.twimg.com",
  "video.twimg.com",
  "ton.twimg.com",
  "cdn.bsky.app",
  "video.bsky.app",
  "files.mastodon.social",
  "media.mstdn.jp",
  "media.fedibird.com",
  "i0.hdslb.com",
  "i1.hdslb.com",
  "i2.hdslb.com",
  "cdnb.artstation.com",
  "i.pinimg.com", "v1.pinimg.com", "v2.pinimg.com", "v3.pinimg.com",
  "cdn.artstation.com", "cdna.artstation.com", "cdn.artstation.rocks",
  "mir-s3-cdn-cf.behance.net", "a5.behance.net",
  "i3.hdslb.com", "i4.hdslb.com", "i5.hdslb.com",
  "cdn.bsky.social", "media.tumblr.com", "scontent.cdninstagram.com",
  "abs.twimg.com", "files.mastodon.online", "media.misskeyusercontent.jp",
  "downloads.fanbox.cc", "pixiv.pximg.net",
]);

function isPrivateOrLocalHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) {
    return true;
  }
  if (ipaddr.isValid(host)) {
    return ipaddr.process(host).range() !== "unicast";
  }
  return false;
}

export function safeMediaUrl(provider: Provider, rawUrl: unknown, sourceUrl?: string): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "None" || /^(?:ytdl|hls):/i.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return undefined;
  if (/\.(?:m3u8|mpd)(?:$|\?)/i.test(parsed.pathname)) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return undefined;

  if (provider === "danbooru") {
    return host === "danbooru.donmai.us" || host.endsWith(".donmai.us") ? parsed.href : undefined;
  }
  if (provider === "gelbooru") {
    return host === "gelbooru.com" || host.endsWith(".gelbooru.com") ? parsed.href : undefined;
  }
  if (provider === "pixiv") {
    return host === "i.pximg.net" || host === "s.pximg.net" || host.endsWith(".pximg.net") ? parsed.href : undefined;
  }
  if (
    GALLERY_CDN_EXACT_HOSTS.has(host) ||
    host.endsWith(".misskeyusercontent.jp") ||
    host.endsWith(".pawoo.net") ||
    host.endsWith(".baraag.net") ||
    host.endsWith(".media.tumblr.com") ||
    host.endsWith(".cdninstagram.com") ||
    host.endsWith(".fbcdn.net") ||
    host.endsWith(".pinimg.com") ||
    host.endsWith(".hdslb.com") ||
    host.endsWith(".twimg.com") ||
    host.endsWith(".bsky.app") ||
    host.endsWith(".bsky.social") ||
    host.endsWith(".artstation.com") ||
    host.endsWith(".behance.net") ||
    host.endsWith(".wixmp.com")
  ) {
    return parsed.href;
  }
  if (sourceUrl) {
    try {
      const sourceHost = new URL(sourceUrl).hostname.toLowerCase();
      if (sourceHost && !isPrivateOrLocalHost(sourceHost) && (host === sourceHost || host.endsWith("." + sourceHost))) {
        return parsed.href;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildRangeSpec(positions: readonly number[]): string {
  const sorted = [...new Set(positions.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
  if (!sorted.length) return "";
  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const val = sorted[i];
    if (val === end + 1) {
      end = val;
    } else {
      ranges.push(start === end ? String(start) : `${start}-${end}`);
      start = val;
      end = val;
    }
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges.join(",");
}

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#039;", "'")
    .replaceAll("&#39;", "'");
}

export function postUrl({ provider, id, custom }: Post) {
  if (provider === "gallery" && custom) return validateGalleryUrl(custom.url);
  if (!/^\d+$/.test(id)) throw new CreatorInputError("无效的作品编号");
  if (provider === "pixiv") return "https://www.pixiv.net/artworks/" + id;
  return provider === "gelbooru" ? "https://gelbooru.com/index.php?page=post&s=view&id=" + id
    : "https://danbooru.donmai.us/posts/" + id;
}

const galleryFields = "{category}\t{id}\t{filename}\t{num}\t{md5}\t{rating}\t{tags}\t{_url}";
const galleryBatchFields = "after:{_path}\t{category}\t{id}\t{filename}\t{num}\t{md5}\t{rating}\t{tags}";

export function parseCustomPosts(output: string, url: string, after?: string): Post[] {
  return output.split(/\r?\n/).filter(Boolean).map((line, index) => {
    const fields = line.split("\t");
    if ((fields.length !== 7 && fields.length !== 8) || !fields[0] || (!fields[1] || fields[1] === "None") && (!fields[2] || fields[2] === "None"))
      throw new CreatorInputError("此来源未提供可核对的文件标识");
    const [post] = parsePosts("gallery", ["1", ...fields.slice(4, 7)].join("\t"));
    const id = createHash("sha256").update(JSON.stringify([new URL(url).hostname, ...fields.slice(0, 4)])).digest("hex");
    const mediaUrl = fields.length === 8 ? safeMediaUrl("gallery", fields[7], url) : undefined;
    return {
      ...post,
      id,
      ...(mediaUrl ? { mediaUrl } : {}),
      custom: { url, position: index + 1, after },
    };
  });
}

function dateArgs(after?: string) {
  if (!after) return [];
  const date = Date.parse(after);
  if (!Number.isFinite(date)) throw new CreatorInputError("同步日期无效");
  return ["--date-after", new Date(date - 86_400_000).toISOString()];
}

export function parsePosts(provider: Provider, output: string) {
  const posts: Post[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const [id, hash, rating, raw, page, pages, rawUrl] = parts;
    if (!/^\d+$/.test(id) || raw === undefined) throw new Error("gallery-dl 返回了无法识别的作品信息");
    const tags = raw === "None" ? [] : raw.replace(/^\[|\]$/g, "").split(/[ ,]+/).map(t => t.replace(/^['"]|['"]$/g, "")).filter(Boolean);
    if (provider === "pixiv" && (!/^\d+$/.test(page) || !/^\d+$/.test(pages) || Number(page) >= Number(pages))) {
      throw new Error("gallery-dl 返回了无效页码");
    }
    const candidateUrl = provider === "pixiv" ? rawUrl : page;
    const mediaUrl = (provider === "pixiv" ? parts.length >= 7 : parts.length >= 5)
      ? safeMediaUrl(provider, candidateUrl)
      : undefined;
    posts.push({
      provider,
      id,
      ...(provider === "pixiv" ? { page: Number(page), pages: Number(pages) } : {}),
      md5: /^[a-f0-9]{32}$/i.test(hash) ? hash.toLowerCase() : "",
      rating,
      tags,
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(provider === "pixiv" && mediaUrl ? { referer: "https://www.pixiv.net/" } : {}),
    });
  }
  return posts;
}

export function postKey(post: Post) {
  return post.provider + ":" + post.id + (post.page === undefined ? "" : ":p" + post.page);
}

export async function pixivFollowing(id: unknown, signal: AbortSignal) {
  if (typeof id !== "string" || !/^\d+$/.test(id)) throw new CreatorInputError("请填写 Pixiv 用户 ID");
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const token = (await getGalleryDlCredentials(dataDir)).pixiv?.refreshToken;
  if (token) {
    try {
      const network = await readNetworkSettings(dataDir);
      const access = await getPixivAccessToken(token, dataDir, network, signal);
      const headers = new Headers({ Authorization: "Bearer " + access, "App-OS": "ios",
        "User-Agent": "PixivIOSApp/7.19.1 (iOS 16.7.2; iPhone12,8)", Accept: "application/json" });
      let url = new URL("https://app-api.pixiv.net/v1/user/following");
      url.search = new URLSearchParams({ user_id: id, restrict: "public", filter: "for_ios" }).toString();
      const lines: string[] = [];
      const seen = new Set<string>();
      while (seen.size < MAX_ENUMERATE_PAGES && !seen.has(url.href) &&
        url.origin === "https://app-api.pixiv.net" && url.pathname === "/v1/user/following") {
        seen.add(url.href);
        const { data } = await fetchJsonWithLimiter(url, headers, { signal, network, dataDir });
        if (!isRecord(data) || !Array.isArray(data.user_previews)) break;
        for (const entry of data.user_previews) {
          if (isRecord(entry) && isRecord(entry.user)) {
            if (entry.user.id !== undefined && isRecord(entry.user.profile_image_urls)) {
              rememberPixivAvatarUrl(String(entry.user.id), entry.user.profile_image_urls.medium);
            }
            lines.push(JSON.stringify([6, null, { user: entry.user }]));
          }
        }
        if (!data.next_url) return lines.join("\n");
        url = new URL(String(data.next_url));
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  return gallery(["--dump-json", "--no-download", "-o", "output.jsonl=true", "https://www.pixiv.net/users/" + id + "/following"], signal);
}

const exec = promisify(execFile);

// Executable paths belong to the host. Never run a path supplied by a browser or a portable Vault.
const galleryExecutable = () => process.env.RAVEN_GALLERY_DL?.trim() || "gallery-dl";

async function galleryProxies(dataDir: string, preloaded?: NetworkSettings): Promise<string[]> {
  const effective = await resolveEffectiveProxy(dataDir, preloaded);
  if (effective.mode === "manual" && effective.proxyUrl) return [effective.proxyUrl];
  if (effective.mode === "direct") return [];
  if (effective.proxyUrl) return [effective.proxyUrl];
  return (process.env.RAVEN_GALLERY_PROXIES ?? "").split(",").map(s => s.trim()).filter(Boolean);
}

function isTransientNetworkError(error: unknown): boolean {
  const text = collectErrorText(error);
  return /timed? ?out|TimeoutError|ConnectTimeoutError|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|ETIMEDOUT|ECONNRESET|socket hang up|reset by peer|10054|EAI_AGAIN|fetch failed/i.test(text);
}

interface SyncHttpResult {
  response: Response;
  release: () => void;
}

async function syncHttpFetch(
  input: string | URL,
  init: RequestInit,
  opts: {
    dataDir: string;
    kind: "api" | "cdn";
    settings?: SyncSettings;
    network?: NetworkSettings;
    concurrencyCap?: number;
    timeoutMs?: number;
    isGelbooruMedia?: boolean;
    allowStatuses?: readonly number[];
  },
): Promise<SyncHttpResult> {
  const url = typeof input === "string" ? new URL(input) : input;
  const bucketId = bucketForUrl(url, opts.kind);
  const maxRetries = opts.settings?.retries ?? 2;
  const allowSet = new Set(opts.allowStatuses ?? []);
  const network = opts.network ?? await readNetworkSettings(opts.dataDir);
  let proxies: string[] | undefined;

  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    const release = await syncRateLimiter.acquire(bucketId, init.signal ?? undefined, opts.concurrencyCap);
    let handedOff = false;
    try {
      const useWarp = Boolean(opts.settings?.warp && opts.isGelbooruMedia);
      if (!useWarp && attempt > 0 && opts.settings?.rotate !== false && proxies === undefined) {
        proxies = await galleryProxies(opts.dataDir, network);
      }
      const overrideProxy = useWarp
        ? "socks5h://127.0.0.1:" + opts.settings!.warpPort
        : attempt > 0 && proxies && proxies.length > 0 && opts.settings?.rotate !== false
          ? proxies[attempt % proxies.length]
          : null;
      if (overrideProxy && !/^(https?|socks5h?):\/\/[^@\s]+$/.test(overrideProxy)) {
        throw new CreatorInputError("设备代理配置无效");
      }
      const response = await rawProxiedFetch(url, init, opts.dataDir, {
        timeoutMs: opts.timeoutMs ?? 30_000,
        overrideProxy,
        settings: network,
      });

      if (response.status === 429 || response.status === 503) {
        const retryAfter = response.headers.get("retry-after");
        await response.body?.cancel();
        const waitMs = syncRateLimiter.reportRateLimit(bucketId, response.status, retryAfter);
        release();
        handedOff = true;
        if (attempt < maxRetries) {
          await delay(waitMs, undefined, { signal: init.signal ?? undefined });
          continue;
        }
        throw new Error(`HTTP ${response.status} 限流`);
      }

      if (!response.ok && !allowSet.has(response.status) && response.status >= 500 && response.status < 600) {
        await response.body?.cancel();
        release();
        handedOff = true;
        if (attempt < maxRetries) {
          await delay(1500 * (attempt + 1), undefined, { signal: init.signal ?? undefined });
          continue;
        }
        return { response, release: () => {} };
      }

      if (response.ok) syncRateLimiter.reportSuccess(bucketId);
      handedOff = true;
      return { response, release };
    } catch (error) {
      if (!handedOff) release();
      init.signal?.throwIfAborted();
      if (error instanceof CreatorInputError) throw error;
      if (attempt < maxRetries && isTransientNetworkError(error)) {
        await delay(1500 * (attempt + 1), undefined, { signal: init.signal ?? undefined });
        continue;
      }
      throw error;
    }
  }
}

async function fetchJsonWithLimiter(
  url: URL,
  headers: Headers,
  opts: {
    dataDir: string;
    settings?: SyncSettings;
    network?: NetworkSettings;
    signal: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ status: number; data: unknown }> {
  const { response, release } = await syncHttpFetch(
    url,
    { headers, redirect: "error", signal: opts.signal },
    {
      dataDir: opts.dataDir,
      kind: "api",
      settings: opts.settings,
      network: opts.network,
      timeoutMs: opts.timeoutMs ?? 20_000,
      allowStatuses: [401, 403, 404, 422],
    },
  );
  try {
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, data: null };
    }
    const data: unknown = await response.json();
    return { status: response.status, data };
  } finally {
    release();
  }
}

function normalizeDanbooruRating(raw: unknown): string {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return val || "g";
}

function parseDanbooruRows(rows: unknown[], cutoffMs: number | null, afterId: bigint | null): {
  posts: Post[];
  minId: bigint | null;
  reachedCutoff: boolean;
} {
  const posts: Post[] = [];
  let minId: bigint | null = null;
  let reachedCutoff = false;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rawId = String(row.id ?? "");
    if (!/^\d+$/.test(rawId)) continue;
    const idBig = BigInt(rawId);
    if (minId === null || idBig < minId) minId = idBig;
    if (afterId !== null && idBig <= afterId) {
      reachedCutoff = true;
      continue;
    }
    const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
    if (cutoffMs !== null && createdAt) {
      const ts = Date.parse(createdAt);
      if (Number.isFinite(ts) && ts < cutoffMs) {
        reachedCutoff = true;
        continue;
      }
    }
    if (row.is_deleted === true) continue;
    const mediaUrl = safeMediaUrl("danbooru", row.file_url) ?? safeMediaUrl("danbooru", row.large_file_url);
    if (!mediaUrl) continue;
    const rawMd5 = typeof row.md5 === "string" ? row.md5 : "";
    const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
    posts.push({
      provider: "danbooru",
      id: rawId,
      md5: /^[a-f0-9]{32}$/i.test(rawMd5) ? rawMd5.toLowerCase() : "",
      rating: normalizeDanbooruRating(row.rating),
      tags: tagString.split(/\s+/).filter(Boolean),
      mediaUrl,
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return { posts, minId, reachedCutoff };
}

const MAX_ENUMERATE_PAGES = 500;
const PIXIV_AVATAR_CACHE_TTL_MS = 60 * 60_000;
const PIXIV_AVATAR_CACHE_MAX = 10_000;
const pixivAvatarUrlCache = new Map<string, { url: string; expiresAt: number }>();

export function rememberPixivAvatarUrl(userId: string, rawUrl: unknown): void {
  if (!/^\d+$/.test(userId) || typeof rawUrl !== "string" || !rawUrl || /no_profile/i.test(rawUrl)) return;
  const safe = safeMediaUrl("pixiv", rawUrl);
  if (!safe) return;
  if (pixivAvatarUrlCache.size >= PIXIV_AVATAR_CACHE_MAX && !pixivAvatarUrlCache.has(userId)) {
    const oldest = pixivAvatarUrlCache.keys().next().value;
    if (oldest !== undefined) pixivAvatarUrlCache.delete(oldest);
  }
  pixivAvatarUrlCache.set(userId, { url: safe, expiresAt: Date.now() + PIXIV_AVATAR_CACHE_TTL_MS });
}

export function getCachedPixivAvatarUrl(userId: string): string | undefined {
  const entry = pixivAvatarUrlCache.get(userId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    pixivAvatarUrlCache.delete(userId);
    return undefined;
  }
  return entry.url;
}

export function clearPixivAvatarCache(): void {
  pixivAvatarUrlCache.clear();
}

function computeSafeMaxId(posts: Post[], topId: bigint | null, afterId: bigint): string | undefined {
  let candidate = topId !== null && topId > 50n ? topId - 50n : topId;
  for (const post of posts) {
    if (/^\d+$/.test(post.id)) {
      const id = BigInt(post.id);
      if (candidate === null || id > candidate) candidate = id;
    }
  }
  return candidate !== null && candidate > afterId ? candidate.toString() : undefined;
}

const DANBOORU_TAG_COUNT_CACHE_TTL_MS = 10 * 60_000;
const DANBOORU_TAG_COUNT_CACHE_MAX = 10_000;
const danbooruTagCountCache = new Map<string, { count: number; expiresAt: number }>();
const DANBOORU_OR_UNSUPPORTED_TTL_MS = 30 * 60_000;
const danbooruOrUnsupportedCache = new Map<string, number>();

function rememberDanbooruTagCount(tag: string, count: number): void {
  const key = tag.toLowerCase();
  if (!key || !Number.isSafeInteger(count) || count < 0) return;
  if (danbooruTagCountCache.size >= DANBOORU_TAG_COUNT_CACHE_MAX && !danbooruTagCountCache.has(key)) {
    const oldest = danbooruTagCountCache.keys().next().value;
    if (oldest !== undefined) danbooruTagCountCache.delete(oldest);
  }
  danbooruTagCountCache.delete(key);
  danbooruTagCountCache.set(key, { count, expiresAt: Date.now() + DANBOORU_TAG_COUNT_CACHE_TTL_MS });
}

export function getCachedDanbooruTagCount(tag: string): number | undefined {
  const key = tag.toLowerCase();
  const entry = danbooruTagCountCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    danbooruTagCountCache.delete(key);
    return undefined;
  }
  return entry.count;
}

export function clearDanbooruTagCountCache(): void {
  danbooruTagCountCache.clear();
}

export function clearDanbooruOrCache(): void {
  danbooruOrUnsupportedCache.clear();
}

export async function fetchDanbooruTagCounts(
  tags: readonly string[],
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const singleTags = [...new Set(tags.filter((t) => t.length > 0 && !/[\s:]/.test(t)))];
  if (!singleTags.length) return counts;

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const hasAuth = Boolean(creds.danbooru?.username && creds.danbooru?.apiKey);
  let useAuth = hasAuth;

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;
  for (const tag of singleTags) {
    const addLen = tag.length + (current.length ? 1 : 0);
    if (current.length >= 200 || (current.length > 0 && currentLen + addLen > 1500)) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(tag);
    currentLen += tag.length + 1;
  }
  if (current.length) chunks.push(current);

  for (const chunk of chunks) {
    signal.throwIfAborted();
    const url = new URL("https://danbooru.donmai.us/tags.json");
    url.searchParams.set("search[name_comma]", chunk.join(","));
    url.searchParams.set("limit", "1000");
    url.searchParams.set("only", "name,post_count");
    const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });
    if (useAuth && creds.danbooru) {
      headers.set("Authorization", "Basic " + Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64"));
    }
    let res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
    if (res.status === 401 && useAuth) {
      useAuth = false;
      res = await fetchJsonWithLimiter(
        url,
        new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" }),
        { dataDir, settings, network, signal },
      );
    }
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new Error(`Danbooru tags 请求失败（HTTP ${res.status}）`);
    }
    const found = new Set<string>();
    for (const row of res.data) {
      if (!isRecord(row) || typeof row.name !== "string" || typeof row.post_count !== "number") continue;
      const key = row.name.toLowerCase();
      counts.set(key, row.post_count);
      rememberDanbooruTagCount(key, row.post_count);
      found.add(key);
    }
    for (const tag of chunk) {
      const key = tag.toLowerCase();
      if (!found.has(key)) {
        counts.set(key, 0);
        rememberDanbooruTagCount(key, 0);
      }
    }
  }
  return counts;
}

export async function enumerateDanbooruFeed(
  sources: Source[],
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<Array<FeedEntry | null>> {
  const results: Array<FeedEntry | null> = new Array(sources.length).fill(null);
  const eligible: Array<{
    idx: number;
    tagLower: string;
    afterId: bigint;
    posts: Post[];
    seenIds: Set<string>;
    complete: boolean;
  }> = [];

  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (
      s.provider === "danbooru" &&
      s.tag.length > 0 &&
      !/[\s:]/.test(s.tag) &&
      Boolean(s.afterId && /^\d+$/.test(s.afterId))
    ) {
      eligible.push({
        idx: i,
        tagLower: s.tag.toLowerCase(),
        afterId: BigInt(s.afterId!),
        posts: [],
        seenIds: new Set(),
        complete: false,
      });
    }
  }

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  if (eligible.length >= 5) {
    const [network, creds] = await Promise.all([
      readNetworkSettings(dataDir),
      getGalleryDlCredentials(dataDir),
    ]);
    const hasAuth = Boolean(creds.danbooru?.username && creds.danbooru?.apiKey);
    let useAuth = hasAuth;
    const tagIndex = new Map<string, typeof eligible>();
    for (const target of eligible) {
      const list = tagIndex.get(target.tagLower) ?? [];
      list.push(target);
      tagIndex.set(target.tagLower, list);
    }

    let pageCursor: string | null = null;
    let prevMinId: bigint | null = null;
    let topId: bigint | null = null;
    for (let page = 0; page < 25; page++) {
      signal.throwIfAborted();
      const url = new URL("https://danbooru.donmai.us/posts.json");
      url.searchParams.set("limit", "200");
      url.searchParams.set("only", "id,created_at,is_deleted,file_url,large_file_url,md5,rating,tag_string,tag_string_artist");
      if (pageCursor) url.searchParams.set("page", pageCursor);
      const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });
      if (useAuth && creds.danbooru) {
        headers.set("Authorization", "Basic " + Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64"));
      }
      const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
      if (res.status === 401 && useAuth) {
        useAuth = false;
        page--;
        continue;
      }
      if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
        throw new Error(`Danbooru feed 请求失败（HTTP ${res.status}）`);
      }
      if (res.data.length === 0) {
        for (const t of eligible) t.complete = true;
        break;
      }
      let pageMinId: bigint | null = null;
      for (const row of res.data) {
        if (!isRecord(row)) continue;
        const rawId = String(row.id ?? "");
        if (!/^\d+$/.test(rawId)) continue;
        const idBig = BigInt(rawId);
        if (page === 0 && (topId === null || idBig > topId)) topId = idBig;
        if (pageMinId === null || idBig < pageMinId) pageMinId = idBig;
        if (row.is_deleted === true) continue;
        const mediaUrl = safeMediaUrl("danbooru", row.file_url) ?? safeMediaUrl("danbooru", row.large_file_url);
        if (!mediaUrl) continue;
        const artistRaw = typeof row.tag_string_artist === "string" && row.tag_string_artist.trim()
          ? row.tag_string_artist
          : typeof row.tag_string === "string"
            ? row.tag_string
            : "";
        if (!artistRaw) continue;
        const matchedTargets = new Set<(typeof eligible)[number]>();
        for (const tag of artistRaw.split(/\s+/)) {
          if (!tag) continue;
          const list = tagIndex.get(tag.toLowerCase());
          if (!list) continue;
          for (const target of list) {
            if (idBig > target.afterId && !target.seenIds.has(rawId)) matchedTargets.add(target);
          }
        }
        if (matchedTargets.size === 0) continue;
        const rawMd5 = typeof row.md5 === "string" ? row.md5 : "";
        const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
        const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
        const post: Post = {
          provider: "danbooru",
          id: rawId,
          md5: /^[a-f0-9]{32}$/i.test(rawMd5) ? rawMd5.toLowerCase() : "",
          rating: normalizeDanbooruRating(row.rating),
          tags: tagString.split(/\s+/).filter(Boolean),
          mediaUrl,
          ...(createdAt ? { createdAt } : {}),
        };
        for (const target of matchedTargets) {
          target.seenIds.add(rawId);
          target.posts.push(post);
        }
      }
      if (pageMinId !== null) {
        for (const target of eligible) {
          if (target.afterId >= pageMinId) target.complete = true;
        }
      }
      if (res.data.length < 200) {
        for (const target of eligible) target.complete = true;
        break;
      }
      if (eligible.every((t) => t.complete)) break;
      if (pageMinId === null || (prevMinId !== null && pageMinId >= prevMinId)) break;
      prevMinId = pageMinId;
      pageCursor = "b" + pageMinId.toString();
    }

    for (const target of eligible) {
      if (target.complete) {
        const lastCount = sources[target.idx].lastPostCount;
        results[target.idx] = {
          posts: target.posts,
          maxId: computeSafeMaxId(target.posts, topId, target.afterId),
          ...(target.posts.length === 0 && lastCount !== undefined ? { postCount: lastCount } : {}),
        };
      }
    }
  }

  const uncoveredIndices: number[] = [];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (results[i] === null && s.provider === "danbooru" && s.tag.length > 0 && !/[\s:]/.test(s.tag)) {
      uncoveredIndices.push(i);
    }
  }
  const counts = new Map<string, number>();
  if (uncoveredIndices.length >= 2) {
    const fetched = await fetchDanbooruTagCounts(uncoveredIndices.map((i) => sources[i].tag), signal, settings);
    for (const [k, v] of fetched) counts.set(k, v);
    const now = Date.now();
    for (const idx of uncoveredIndices) {
      const s = sources[idx];
      const count = counts.get(s.tag.toLowerCase());
      if (count === undefined) continue;
      if (count === 0) {
        results[idx] = { posts: [], postCount: 0 };
      } else if (
        s.lastPostCount !== undefined &&
        s.lastPostCount === count &&
        s.postCountVerifiedAt &&
        now - s.postCountVerifiedAt < 7 * 24 * 3600_000
      ) {
        results[idx] = { posts: [], postCount: count };
      }
    }
  }

  // Phase C: Opportunistic authenticated Danbooru OR batching (4 artist tags + id:>minAfterId = 5 tags, fits Gold 6-tag limit).
  const orEligible: number[] = [];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (
      results[i] === null &&
      s.provider === "danbooru" &&
      s.tag.length > 0 &&
      !/[\s~{}:]|^-/.test(s.tag) &&
      Boolean(s.afterId && /^\d+$/.test(s.afterId))
    ) {
      orEligible.push(i);
    }
  }
  if (orEligible.length >= 3) {
    const [network, creds] = await Promise.all([
      readNetworkSettings(dataDir),
      getGalleryDlCredentials(dataDir),
    ]);
    const username = creds.danbooru?.username;
    const apiKey = creds.danbooru?.apiKey;
    const blockedUntil = username ? (danbooruOrUnsupportedCache.get(username) ?? 0) : Infinity;
    if (username && apiKey && blockedUntil <= Date.now()) {
      const authHeader = "Basic " + Buffer.from(username + ":" + apiKey).toString("base64");
      orEligible.sort((a, b) => {
        const av = BigInt(sources[a].afterId!);
        const bv = BigInt(sources[b].afterId!);
        return bv > av ? 1 : bv < av ? -1 : a - b;
      });
      let stopOrBatch = false;
      for (let offset = 0; offset < orEligible.length && !stopOrBatch; offset += 4) {
        const chunk = orEligible.slice(offset, offset + 4);
        if (chunk.length < 2) break;
        const minAfterId = chunk.reduce((min, idx) => {
          const v = BigInt(sources[idx].afterId!);
          return v < min ? v : min;
        }, BigInt(sources[chunk[0]].afterId!));
        const targets = chunk.map((idx) => ({
          idx,
          tagLower: sources[idx].tag.toLowerCase(),
          afterId: BigInt(sources[idx].afterId!),
          posts: [] as Post[],
          seenIds: new Set<string>(),
          complete: false,
        }));
        const tagIndex = new Map<string, typeof targets>();
        for (const target of targets) {
          const list = tagIndex.get(target.tagLower) ?? [];
          list.push(target);
          tagIndex.set(target.tagLower, list);
        }
        const orQuery = `${chunk.map((idx) => `~${sources[idx].tag}`).join(" ")} id:>${minAfterId.toString()}`;
        let pageCursor: string | null = null;
        let prevMinId: bigint | null = null;
        let topId: bigint | null = null;
        let chunkFailed = false;
        for (let page = 0; page < 10; page++) {
          signal.throwIfAborted();
          const url = new URL("https://danbooru.donmai.us/posts.json");
          url.searchParams.set("limit", "200");
          url.searchParams.set("tags", orQuery);
          url.searchParams.set("only", "id,created_at,is_deleted,file_url,large_file_url,md5,rating,tag_string,tag_string_artist");
          if (pageCursor) url.searchParams.set("page", pageCursor);
          const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json", Authorization: authHeader });
          const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
          if (res.status === 422) {
            danbooruOrUnsupportedCache.set(username, Date.now() + DANBOORU_OR_UNSUPPORTED_TTL_MS);
            stopOrBatch = true;
            chunkFailed = true;
            break;
          }
          if (res.status === 401) {
            stopOrBatch = true;
            chunkFailed = true;
            break;
          }
          if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
            chunkFailed = true;
            break;
          }
          if (res.data.length === 0) {
            for (const t of targets) t.complete = true;
            break;
          }
          let pageMinId: bigint | null = null;
          for (const row of res.data) {
            if (!isRecord(row)) continue;
            const rawId = String(row.id ?? "");
            if (!/^\d+$/.test(rawId)) continue;
            const idBig = BigInt(rawId);
            if (page === 0 && (topId === null || idBig > topId)) topId = idBig;
            if (pageMinId === null || idBig < pageMinId) pageMinId = idBig;
            if (row.is_deleted === true) continue;
            const mediaUrl = safeMediaUrl("danbooru", row.file_url) ?? safeMediaUrl("danbooru", row.large_file_url);
            if (!mediaUrl) continue;
            const artistRaw = typeof row.tag_string_artist === "string" && row.tag_string_artist.trim()
              ? row.tag_string_artist
              : typeof row.tag_string === "string"
                ? row.tag_string
                : "";
            if (!artistRaw) continue;
            const matchedTargets = new Set<(typeof targets)[number]>();
            for (const tag of artistRaw.split(/\s+/)) {
              if (!tag) continue;
              const list = tagIndex.get(tag.toLowerCase());
              if (!list) continue;
              for (const target of list) {
                if (idBig > target.afterId && !target.seenIds.has(rawId)) matchedTargets.add(target);
              }
            }
            if (matchedTargets.size === 0) continue;
            const rawMd5 = typeof row.md5 === "string" ? row.md5 : "";
            const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
            const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
            const post: Post = {
              provider: "danbooru",
              id: rawId,
              md5: /^[a-f0-9]{32}$/i.test(rawMd5) ? rawMd5.toLowerCase() : "",
              rating: normalizeDanbooruRating(row.rating),
              tags: tagString.split(/\s+/).filter(Boolean),
              mediaUrl,
              ...(createdAt ? { createdAt } : {}),
            };
            for (const target of matchedTargets) {
              target.seenIds.add(rawId);
              target.posts.push(post);
            }
          }
          if (pageMinId !== null) {
            for (const target of targets) {
              if (target.afterId >= pageMinId) target.complete = true;
            }
          }
          if (res.data.length < 200) {
            for (const target of targets) target.complete = true;
            break;
          }
          if (targets.every((t) => t.complete)) break;
          if (pageMinId === null || (prevMinId !== null && pageMinId >= prevMinId)) break;
          prevMinId = pageMinId;
          pageCursor = "b" + pageMinId.toString();
        }
        if (!chunkFailed) {
          for (const target of targets) {
            if (target.complete) {
              const cachedCount = counts.get(target.tagLower) ?? getCachedDanbooruTagCount(target.tagLower);
              results[target.idx] = {
                posts: target.posts,
                maxId: computeSafeMaxId(target.posts, topId, target.afterId),
                ...(cachedCount !== undefined ? { postCount: cachedCount } : {}),
              };
            }
          }
        }
      }
    }
  }

  return results;
}

export async function enumerateDanbooruNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const hasAuth = Boolean(creds.danbooru?.username && creds.danbooru?.apiKey);
  const canDropAuth = !source.tag.includes(":");
  let useAuth = hasAuth;
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = !afterId && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const singleTag = source.tag.trim().split(/\s+/).length === 1;
  let useServerIdFilter = Boolean(afterId && singleTag && !source.tag.includes("id:"));

  const collected: Post[] = [];
  let pageCursor: string | null = pages?.cursor ?? null;
  let prevMinId: bigint | null = pageCursor ? BigInt(pageCursor.slice(1)) : null;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const url = new URL("https://danbooru.donmai.us/posts.json");
    const tags = useServerIdFilter ? `${source.tag} id:>${source.afterId}` : source.tag;
    url.searchParams.set("limit", "200");
    url.searchParams.set("only", "id,created_at,is_deleted,file_url,large_file_url,md5,rating,tag_string");
    url.searchParams.set("tags", tags);
    if (pageCursor) url.searchParams.set("page", pageCursor);
    const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });
    if (useAuth && creds.danbooru) {
      headers.set("Authorization", "Basic " + Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64"));
    }

    const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
    if (res.status === 401 && useAuth && canDropAuth) {
      useAuth = false;
      page--;
      continue;
    }
    if (res.status === 422 && useServerIdFilter) {
      useServerIdFilter = false;
      page--;
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Danbooru 请求失败（HTTP ${res.status}）`);
    }
    if (!Array.isArray(res.data)) {
      throw new Error("Danbooru 返回了无效数据");
    }
    if (res.data.length === 0) break;

    const parsed = parseDanbooruRows(res.data, Number.isFinite(cutoffMs) ? cutoffMs : null, afterId);
    if (!pages) {
      collected.push(...parsed.posts);
      discovered?.(collected.length);
    }

    if (source.probeOnly || parsed.reachedCutoff || res.data.length < 200 || parsed.minId === null) {
      await pages?.append(parsed.posts);
      break;
    }
    if (prevMinId !== null && parsed.minId >= prevMinId) {
      truncated = true;
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    prevMinId = parsed.minId;
    pageCursor = "b" + parsed.minId.toString();
    await pages?.append(parsed.posts, pageCursor);
  }
  if (truncated) {
    throw new Error("Danbooru 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

function parseGelbooruRows(rows: unknown[], cutoffMs: number | null, afterId: bigint | null): {
  posts: Post[];
  minId: bigint | null;
  reachedCutoff: boolean;
} {
  const posts: Post[] = [];
  let minId: bigint | null = null;
  let reachedCutoff = false;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rawId = String(row.id ?? "");
    if (!/^\d+$/.test(rawId)) continue;
    const idBig = BigInt(rawId);
    if (minId === null || idBig < minId) minId = idBig;
    if (afterId !== null && idBig <= afterId) {
      reachedCutoff = true;
      continue;
    }
    const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
    if (cutoffMs !== null && createdAt) {
      const ts = Date.parse(createdAt);
      if (Number.isFinite(ts) && ts < cutoffMs) {
        reachedCutoff = true;
        continue;
      }
    }
    const mediaUrl = safeMediaUrl("gelbooru", row.file_url);
    if (!mediaUrl) continue;
    const rawMd5 = typeof row.md5 === "string" ? row.md5 : "";
    const rawTags = typeof row.tags === "string" ? decodeHtmlEntities(row.tags) : "";
    posts.push({
      provider: "gelbooru",
      id: rawId,
      md5: /^[a-f0-9]{32}$/i.test(rawMd5) ? rawMd5.toLowerCase() : "",
      rating: typeof row.rating === "string" && row.rating.trim() ? row.rating.trim().toLowerCase() : "general",
      tags: rawTags.split(/\s+/).filter(Boolean),
      mediaUrl,
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return { posts, minId, reachedCutoff };
}

function buildGelbooruUrl(tags: string, creds: GalleryDlCredentials, pid?: number): URL {
  const url = new URL("https://gelbooru.com/index.php?page=dapi&s=post&q=index&json=1");
  url.searchParams.set("limit", "100");
  if (tags.trim().length > 0) url.searchParams.set("tags", tags);
  if (pid !== undefined) url.searchParams.set("pid", String(pid));
  const userId = creds.gelbooru?.userId ?? process.env.GELBOORU_USER_ID;
  const apiKey = creds.gelbooru?.apiKey ?? process.env.GELBOORU_API_KEY;
  if (userId && apiKey) {
    url.searchParams.set("user_id", userId);
    url.searchParams.set("api_key", apiKey);
  }
  return url;
}

export async function enumerateGelbooruNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = !afterId && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const canKeyset = !source.tag.includes("id:");
  const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });

  const collected: Post[] = [];
  let upperId: bigint | null = canKeyset && pages?.cursor ? BigInt(pages.cursor) : null;
  let prevMinId: bigint | null = upperId;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const tagParts = [source.tag];
    if (afterId !== null && canKeyset) tagParts.push(`id:>${afterId.toString()}`);
    if (upperId !== null && canKeyset) tagParts.push(`id:<${upperId.toString()}`);
    const url = buildGelbooruUrl(tagParts.join(" "), creds, canKeyset ? undefined : page);

    const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
    if (res.status === 401) throw new Error("站点拒绝访问或登录凭据已失效（HTTP 401）");
    if (res.status < 200 || res.status >= 300) throw new Error(`Gelbooru 请求失败（HTTP ${res.status}）`);
    if (!isRecord(res.data) || (!Array.isArray(res.data.post) &&
        !(isRecord(res.data["@attributes"]) && Number(res.data["@attributes"].count)===0)))
      throw new Error("Gelbooru 返回了无效数据");
    const rows = Array.isArray(res.data.post) ? res.data.post : [];
    if (rows.length === 0) break;

    const parsed = parseGelbooruRows(rows, Number.isFinite(cutoffMs) ? cutoffMs : null, afterId);
    if (!pages) {
      collected.push(...parsed.posts);
      discovered?.(collected.length);
    }

    if (source.probeOnly || parsed.reachedCutoff || rows.length < 100 || parsed.minId === null) {
      await pages?.append(parsed.posts);
      break;
    }
    if (canKeyset && prevMinId !== null && parsed.minId >= prevMinId) {
      truncated = true;
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    prevMinId = parsed.minId;
    upperId = parsed.minId;
    await pages?.append(parsed.posts, upperId.toString());
  }
  if (truncated) {
    throw new Error("Gelbooru 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

export async function enumerateGelbooruBatch(
  sources: Source[],
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (index: number, count: number) => void,
): Promise<Array<{ status: "fulfilled"; value: Post[] } | { status: "rejected"; reason: unknown }>> {
  const results: Array<{ status: "fulfilled"; value: Post[] } | { status: "rejected"; reason: unknown }> =
    new Array(sources.length);
  const withAfterId: number[] = [];
  const dateOnly: number[] = [];
  const standalone: number[] = [];

  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (
      s.provider === "gelbooru" &&
      s.tag.length > 0 &&
      !/[\s~{}:]|^-/.test(s.tag) &&
      Boolean(s.afterId || s.after)
    ) {
      if (s.afterId && /^\d+$/.test(s.afterId)) withAfterId.push(i);
      else dateOnly.push(i);
    } else {
      standalone.push(i);
    }
  }

  withAfterId.sort((a, b) => {
    const av = BigInt(sources[a].afterId!);
    const bv = BigInt(sources[b].afterId!);
    return bv > av ? 1 : bv < av ? -1 : a - b;
  });
  dateOnly.sort((a, b) => {
    const av = Date.parse(sources[a].after ?? "") || 0;
    const bv = Date.parse(sources[b].after ?? "") || 0;
    return bv - av || a - b;
  });

  const runStandalone = async (idx: number) => {
    try {
      const posts = await galleryTransport.enumerate(
        sources[idx],
        signal,
        settings,
        discovered ? (count) => discovered(idx, count) : undefined,
      );
      results[idx] = { status: "fulfilled", value: posts };
    } catch (reason) {
      results[idx] = { status: "rejected", reason };
    }
  };

  // Chunk each partition separately into OR queries (<= 30 tags, <= 1400 chars).
  const chunks: number[][] = [];
  for (const partition of [withAfterId, dateOnly]) {
    let current: number[] = [];
    let currentLen = 0;
    for (const idx of partition) {
      const tagLen = sources[idx].tag.length + 3;
      if (current.length >= 30 || (current.length > 0 && currentLen + tagLen > 1400)) {
        chunks.push(current);
        current = [];
        currentLen = 0;
      }
      current.push(idx);
      currentLen += tagLen;
    }
    if (current.length > 0) chunks.push(current);
  }

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = chunks.some((c) => c.length >= 2)
    ? await Promise.all([readNetworkSettings(dataDir), getGalleryDlCredentials(dataDir)])
    : [undefined, undefined];
  const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });

  for (const chunk of chunks) {
    signal.throwIfAborted();
    if (chunk.length < 2 || !network || !creds) {
      standalone.push(...chunk);
      continue;
    }
    try {
      const allHaveAfterId = chunk.every((idx) => Boolean(sources[idx].afterId && /^\d+$/.test(sources[idx].afterId!)));
      const minAfterId = allHaveAfterId
        ? chunk.reduce((min, idx) => {
            const v = BigInt(sources[idx].afterId!);
            return v < min ? v : min;
          }, BigInt(sources[chunk[0]].afterId!))
        : null;
      const cutoffs = chunk.map((idx) => {
        const s = sources[idx];
        const aId = s.afterId && /^\d+$/.test(s.afterId) ? BigInt(s.afterId) : null;
        const cMs = !aId && s.after ? Date.parse(s.after) - 86_400_000 : null;
        return { idx, tagLower: s.tag.toLowerCase(), afterId: aId, cutoffMs: Number.isFinite(cMs) ? cMs : null };
      });
      const buckets = new Map<number, Post[]>(chunk.map((idx) => [idx, []]));
      const orExpr = `{ ${chunk.map((idx) => sources[idx].tag).join(" ~ ")} }`;
      let upperId: bigint | null = null;
      let lastMinId: bigint | null = null;
      let lastOldestTs = Infinity;
      let overflow = false;

      for (let page = 0; page < 10; page++) {
        signal.throwIfAborted();
        const tagParts = [orExpr];
        if (minAfterId !== null) tagParts.push(`id:>${minAfterId.toString()}`);
        if (upperId !== null) tagParts.push(`id:<${upperId.toString()}`);
        const url = buildGelbooruUrl(tagParts.join(" "), creds);
        const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
        if (res.status < 200 || res.status >= 300) throw new Error(`Gelbooru HTTP ${res.status}`);
        const rows = isRecord(res.data) && Array.isArray(res.data.post) ? res.data.post : [];
        if (rows.length === 0) break;

        const parsed = parseGelbooruRows(rows, null, null);
        if (parsed.minId !== null && (lastMinId === null || parsed.minId < lastMinId)) {
          lastMinId = parsed.minId;
        }
        let oldestTs = Infinity;
        for (const post of parsed.posts) {
          const postId = BigInt(post.id);
          const postTs = post.createdAt ? Date.parse(post.createdAt) : NaN;
          if (Number.isFinite(postTs) && postTs < oldestTs) oldestTs = postTs;
          const postTags = new Set(post.tags.map((t) => t.toLowerCase()));
          for (const target of cutoffs) {
            if (!postTags.has(target.tagLower)) continue;
            if (target.afterId !== null && postId <= target.afterId) continue;
            if (target.cutoffMs !== null && Number.isFinite(postTs) && postTs < target.cutoffMs) continue;
            const list = buckets.get(target.idx)!;
            list.push(post);
            discovered?.(target.idx, list.length);
          }
        }
        if (Number.isFinite(oldestTs) && oldestTs < lastOldestTs) {
          lastOldestTs = oldestTs;
        }

        const allPastCutoff = cutoffs.every((target) => {
          if (target.afterId !== null && lastMinId !== null) return lastMinId <= target.afterId;
          if (target.cutoffMs !== null && Number.isFinite(lastOldestTs)) return lastOldestTs < target.cutoffMs;
          return false;
        });
        if (allPastCutoff || rows.length < 100 || parsed.minId === null) break;
        if (page === 9) {
          overflow = true;
          break;
        }
        upperId = parsed.minId;
      }

      if (overflow) {
        for (const target of cutoffs) {
          const reached =
            (target.afterId !== null && lastMinId !== null && lastMinId <= target.afterId) ||
            (target.cutoffMs !== null && Number.isFinite(lastOldestTs) && lastOldestTs < target.cutoffMs);
          if (reached) {
            results[target.idx] = { status: "fulfilled", value: buckets.get(target.idx) ?? [] };
          } else {
            standalone.push(target.idx);
          }
        }
      } else {
        for (const idx of chunk) {
          results[idx] = { status: "fulfilled", value: buckets.get(idx) ?? [] };
        }
      }
    } catch {
      signal.throwIfAborted();
      standalone.push(...chunk);
    }
  }

  for (const idx of standalone) {
    signal.throwIfAborted();
    await runStandalone(idx);
  }

  return results;
}

export async function enumerateGelbooruFeed(
  sources: Source[],
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<Array<FeedEntry | null>> {
  const results: Array<FeedEntry | null> = new Array(sources.length).fill(null);
  const eligible: Array<{
    idx: number;
    tagLower: string;
    afterId: bigint;
    posts: Post[];
    seenIds: Set<string>;
    complete: boolean;
  }> = [];

  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (
      s.provider === "gelbooru" &&
      s.tag.length > 0 &&
      !/[\s~{}:]|^-/.test(s.tag) &&
      Boolean(s.afterId && /^\d+$/.test(s.afterId))
    ) {
      eligible.push({
        idx: i,
        tagLower: s.tag.toLowerCase(),
        afterId: BigInt(s.afterId!),
        posts: [],
        seenIds: new Set(),
        complete: false,
      });
    }
  }

  if (eligible.length >= 20) {
    const dataDir = resolve(process.env.DATA_DIR ?? "data");
    const [network, creds] = await Promise.all([
      readNetworkSettings(dataDir),
      getGalleryDlCredentials(dataDir),
    ]);
    const headers = new Headers({ "User-Agent": "Raven/1.0", Accept: "application/json" });
    const tagIndex = new Map<string, typeof eligible>();
    for (const target of eligible) {
      const list = tagIndex.get(target.tagLower) ?? [];
      list.push(target);
      tagIndex.set(target.tagLower, list);
    }

    let upperId: bigint | null = null;
    let prevMinId: bigint | null = null;
    let topId: bigint | null = null;
    for (let page = 0; page < 20; page++) {
      signal.throwIfAborted();
      const url = buildGelbooruUrl(upperId ? `id:<${upperId.toString()}` : "", creds);
      const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
      if (res.status < 200 || res.status >= 300) throw new Error(`Gelbooru feed HTTP ${res.status}`);
      const rows = isRecord(res.data) && Array.isArray(res.data.post) ? res.data.post : [];
      if (rows.length === 0) {
        for (const t of eligible) t.complete = true;
        break;
      }
      const parsed = parseGelbooruRows(rows, null, null);
      if (page === 0) {
        for (const row of rows) {
          if (!isRecord(row)) continue;
          const rawId = String(row.id ?? "");
          if (/^\d+$/.test(rawId)) {
            const idBig = BigInt(rawId);
            if (topId === null || idBig > topId) topId = idBig;
          }
        }
      }
      for (const post of parsed.posts) {
        const postId = BigInt(post.id);
        const matchedTargets = new Set<(typeof eligible)[number]>();
        for (const tag of post.tags) {
          const list = tagIndex.get(tag.toLowerCase());
          if (!list) continue;
          for (const target of list) {
            if (postId > target.afterId && !target.seenIds.has(post.id)) matchedTargets.add(target);
          }
        }
        for (const target of matchedTargets) {
          target.seenIds.add(post.id);
          target.posts.push(post);
        }
      }
      if (parsed.minId !== null) {
        for (const target of eligible) {
          if (target.afterId >= parsed.minId) target.complete = true;
        }
      }
      if (rows.length < 100) {
        for (const target of eligible) target.complete = true;
        break;
      }
      if (eligible.every((t) => t.complete)) break;
      if (parsed.minId === null || (prevMinId !== null && parsed.minId >= prevMinId)) break;
      prevMinId = parsed.minId;
      upperId = parsed.minId;
    }

    for (const target of eligible) {
      if (target.complete) {
        results[target.idx] = {
          posts: target.posts,
          maxId: computeSafeMaxId(target.posts, topId, target.afterId),
        };
      }
    }
  }

  const remaining: number[] = [];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (
      results[i] === null &&
      s.provider === "gelbooru" &&
      s.tag.length > 0 &&
      !/[\s~{}:]|^-/.test(s.tag) &&
      Boolean(s.afterId || s.after)
    ) {
      remaining.push(i);
    }
  }
  if (remaining.length >= 2) {
    const batchResults = await enumerateGelbooruBatch(
      remaining.map((i) => sources[i]),
      signal,
      settings,
    );
    for (let j = 0; j < remaining.length; j++) {
      const r = batchResults[j];
      if (r?.status === "fulfilled") {
        const idx = remaining[j];
        const aId = sources[idx].afterId && /^\d+$/.test(sources[idx].afterId!) ? BigInt(sources[idx].afterId!) : null;
        results[idx] = {
          posts: r.value,
          ...(aId !== null ? { maxId: computeSafeMaxId(r.value, null, aId) } : {}),
        };
      }
    }
  }

  return results;
}

type PixivAuthSession = { token: string; expiresAt: number; userId?: string };
const pixivTokenCache = new Map<string, PixivAuthSession>();
const pixivTokenInFlight = new Map<string, Promise<PixivAuthSession>>();
const pixivFollowedCache = new Map<string, { ids: Set<string>; expiresAt: number }>();

export function clearPixivTokenCache(): void {
  pixivTokenCache.clear();
  pixivTokenInFlight.clear();
  pixivFollowedCache.clear();
}

async function getPixivAuthSession(
  refreshToken: string,
  dataDir: string,
  network: NetworkSettings,
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<PixivAuthSession> {
  const cached = pixivTokenCache.get(refreshToken);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached;
  const existing = pixivTokenInFlight.get(refreshToken);
  if (existing) return existing;

  const task = (async () => {
    const { PIXIV_CLIENT_ID, PIXIV_CLIENT_SECRET, PIXIV_HASH_SECRET } = process.env;
    if (!PIXIV_CLIENT_ID || !PIXIV_CLIENT_SECRET || !PIXIV_HASH_SECRET) {
      throw new Error("Pixiv 直连授权需要配置客户端参数，请参阅 README。");
    }
    const clientTime = new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
    const clientHash = createHash("md5").update(clientTime + PIXIV_HASH_SECRET).digest("hex");
    const body = new URLSearchParams({
      client_id: PIXIV_CLIENT_ID,
      client_secret: PIXIV_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      include_policy: "true",
    });
    const { response, release } = await syncHttpFetch(
      "https://oauth.secure.pixiv.net/auth/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "PixivIOSApp/7.19.1 (iOS 16.7.2; iPhone12,8)",
          "App-OS": "ios",
          "App-OS-Version": "16.7.2",
          "App-Version": "7.19.1",
          "X-Client-Time": clientTime,
          "X-Client-Hash": clientHash,
        },
        body: body.toString(),
        redirect: "error",
        signal,
      },
      { dataDir, kind: "api", settings, network, timeoutMs: 15_000 },
    );
    try {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Pixiv OAuth 失败（HTTP ${response.status}）`);
      }
      const data: unknown = await response.json();
      const token = isRecord(data) && typeof data.access_token === "string" ? data.access_token : "";
      const expiresIn = isRecord(data) && typeof data.expires_in === "number" ? data.expires_in : 3600;
      const userId = isRecord(data) && isRecord(data.user) && data.user.id !== undefined ? String(data.user.id) : undefined;
      if (!token) throw new Error("Pixiv OAuth 未返回访问令牌");
      const session: PixivAuthSession = {
        token,
        expiresAt: Date.now() + expiresIn * 1000,
        ...(userId && /^\d+$/.test(userId) ? { userId } : {}),
      };
      pixivTokenCache.set(refreshToken, session);
      return session;
    } finally {
      release();
    }
  })().finally(() => {
    pixivTokenInFlight.delete(refreshToken);
  });
  pixivTokenInFlight.set(refreshToken, task);
  return task;
}

async function getPixivAccessToken(
  refreshToken: string,
  dataDir: string,
  network: NetworkSettings,
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<string> {
  return (await getPixivAuthSession(refreshToken, dataDir, network, signal, settings)).token;
}

function pixivAppHeaders(accessToken: string): Headers {
  return new Headers({
    Authorization: "Bearer " + accessToken,
    "User-Agent": "PixivIOSApp/7.19.1 (iOS 16.7.2; iPhone12,8)",
    "App-OS": "ios",
    "App-OS-Version": "16.7.2",
    "App-Version": "7.19.1",
    Referer: "https://app-api.pixiv.net/",
    Accept: "application/json",
  });
}

function expandPixivAppIllust(
  raw: unknown,
  afterId: bigint | null,
  cutoffMs: number | null,
): { posts: Post[]; reachedCutoff: boolean; idBig?: bigint; userId?: string } {
  if (!isRecord(raw)) return { posts: [], reachedCutoff: false };
  const id = String(raw.id ?? "");
  if (!/^\d+$/.test(id)) return { posts: [], reachedCutoff: false };
  const idBig = BigInt(id);
  const userId = isRecord(raw.user) && raw.user.id !== undefined ? String(raw.user.id) : undefined;
  if (userId && isRecord(raw.user) && isRecord(raw.user.profile_image_urls)) {
    rememberPixivAvatarUrl(userId, raw.user.profile_image_urls.medium);
  }
  if (afterId !== null && idBig <= afterId) {
    return { posts: [], reachedCutoff: true, idBig, userId };
  }
  const createdAt = typeof raw.create_date === "string" ? raw.create_date : undefined;
  if (cutoffMs !== null && Number.isFinite(cutoffMs) && createdAt) {
    const ts = Date.parse(createdAt);
    if (Number.isFinite(ts) && ts < cutoffMs) {
      return { posts: [], reachedCutoff: true, idBig, userId };
    }
  }
  const pageCount = typeof raw.page_count === "number" && raw.page_count >= 1 ? Math.trunc(raw.page_count) : 1;
  const rating = String(raw.x_restrict ?? 0);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.flatMap((t) => (isRecord(t) && typeof t.name === "string" && t.name ? [t.name] : []))
    : [];
  const isUgoira = raw.type === "ugoira";
  const posts: Post[] = [];
  if (pageCount === 1) {
    const single = isRecord(raw.meta_single_page) ? raw.meta_single_page.original_image_url : undefined;
    const mediaUrl = isUgoira ? undefined : safeMediaUrl("pixiv", single);
    posts.push({
      provider: "pixiv",
      id,
      page: 0,
      pages: 1,
      md5: "",
      rating,
      tags,
      ...(mediaUrl ? { mediaUrl, referer: "https://www.pixiv.net/" } : {}),
      ...(createdAt ? { createdAt } : {}),
    });
  } else {
    const metaPages = Array.isArray(raw.meta_pages) ? raw.meta_pages : [];
    for (let p = 0; p < pageCount; p++) {
      const entry = metaPages[p];
      const urls = isRecord(entry) && isRecord(entry.image_urls) ? entry.image_urls : null;
      const mediaUrl = isUgoira ? undefined : safeMediaUrl("pixiv", urls?.original);
      posts.push({
        provider: "pixiv",
        id,
        page: p,
        pages: pageCount,
        md5: "",
        rating,
        tags,
        ...(mediaUrl ? { mediaUrl, referer: "https://www.pixiv.net/" } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  }
  return { posts, reachedCutoff: false, idBig, userId };
}

async function getPixivFollowedSet(
  refreshToken: string,
  selfUserId: string,
  accessToken: string,
  dataDir: string,
  network: NetworkSettings,
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<Set<string>> {
  const cached = pixivFollowedCache.get(refreshToken);
  if (cached && cached.expiresAt > Date.now()) return cached.ids;
  const ids = new Set<string>();
  const headers = pixivAppHeaders(accessToken);
  for (const restrict of ["public", "private"] as const) {
    let url: URL | null = new URL("https://app-api.pixiv.net/v1/user/following");
    url.search = new URLSearchParams({ user_id: selfUserId, restrict, filter: "for_ios" }).toString();
    const seen = new Set<string>();
    for (let page = 0; page < 50 && url; page++) {
      signal.throwIfAborted();
      if (url.origin !== "https://app-api.pixiv.net" || seen.has(url.href)) break;
      seen.add(url.href);
      const res = await fetchJsonWithLimiter(url, headers, { dataDir, settings, network, signal });
      if (res.status < 200 || res.status >= 300 || !isRecord(res.data) || !Array.isArray(res.data.user_previews)) break;
      for (const entry of res.data.user_previews) {
        if (!isRecord(entry) || !isRecord(entry.user)) continue;
        const uid = String(entry.user.id ?? "");
        if (/^\d+$/.test(uid)) {
          ids.add(uid);
          if (isRecord(entry.user.profile_image_urls)) {
            rememberPixivAvatarUrl(uid, entry.user.profile_image_urls.medium);
          }
        }
      }
      const rawNext = typeof res.data.next_url === "string" && res.data.next_url ? res.data.next_url : "";
      try {
        url = rawNext ? new URL(rawNext) : null;
      } catch {
        url = null;
      }
    }
  }
  pixivFollowedCache.set(refreshToken, { ids, expiresAt: Date.now() + 30 * 60_000 });
  return ids;
}

export async function enumeratePixivFollowFeed(
  sources: Source[],
  signal: AbortSignal,
  settings?: SyncSettings,
): Promise<Array<FeedEntry | null>> {
  const results: Array<FeedEntry | null> = new Array(sources.length).fill(null);
  const eligible: Array<{
    idx: number;
    userId: string;
    afterId: bigint;
    posts: Post[];
    seenKeys: Set<string>;
    complete: boolean;
  }> = [];

  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (s.provider !== "pixiv" || !s.afterId || !/^\d+$/.test(s.afterId)) continue;
    const parsed = parsePixivUserTag(s.tag);
    if (!parsed || parsed.type) continue;
    eligible.push({
      idx: i,
      userId: parsed.userId,
      afterId: BigInt(s.afterId),
      posts: [],
      seenKeys: new Set(),
      complete: false,
    });
  }
  if (eligible.length < 3) return results;

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const refreshToken = creds.pixiv?.refreshToken;
  if (!refreshToken) return results;

  const session = await getPixivAuthSession(refreshToken, dataDir, network, signal, settings);
  if (!session.userId) return results;

  const followed = await getPixivFollowedSet(refreshToken, session.userId, session.token, dataDir, network, signal, settings);
  const targets = eligible.filter((t) => followed.has(t.userId));
  if (targets.length < 3) return results;

  const byUser = new Map<string, typeof targets>();
  for (const target of targets) {
    const list = byUser.get(target.userId) ?? [];
    list.push(target);
    byUser.set(target.userId, list);
  }

  const headers = pixivAppHeaders(session.token);
  let nextUrl: URL | null = new URL("https://app-api.pixiv.net/v2/illust/follow");
  nextUrl.searchParams.set("restrict", "all");
  nextUrl.searchParams.set("filter", "for_ios");
  const seenUrls = new Set<string>();
  let topId: bigint | null = null;

  for (let page = 0; page < 20 && nextUrl; page++) {
    signal.throwIfAborted();
    if (nextUrl.origin !== "https://app-api.pixiv.net" || seenUrls.has(nextUrl.href)) break;
    seenUrls.add(nextUrl.href);
    const res = await fetchJsonWithLimiter(nextUrl, headers, { dataDir, settings, network, signal });
    if (res.status === 401) {
      pixivTokenCache.delete(refreshToken);
      throw new Error("Pixiv 访问令牌失效");
    }
    if (res.status < 200 || res.status >= 300 || !isRecord(res.data) || !Array.isArray(res.data.illusts)) {
      throw new Error(`Pixiv follow feed 请求失败（HTTP ${res.status}）`);
    }
    let pageMinId: bigint | null = null;
    for (const raw of res.data.illusts) {
      const expanded = expandPixivAppIllust(raw, null, null);
      if (expanded.idBig === undefined) continue;
      if (page === 0 && (topId === null || expanded.idBig > topId)) topId = expanded.idBig;
      if (pageMinId === null || expanded.idBig < pageMinId) pageMinId = expanded.idBig;
      if (!expanded.userId) continue;
      const matched = byUser.get(expanded.userId);
      if (!matched) continue;
      for (const target of matched) {
        if (expanded.idBig <= target.afterId) continue;
        for (const post of expanded.posts) {
          const pk = postKey(post);
          if (!target.seenKeys.has(pk)) {
            target.seenKeys.add(pk);
            target.posts.push(post);
          }
        }
      }
    }
    if (pageMinId !== null) {
      for (const target of targets) {
        if (target.afterId >= pageMinId) target.complete = true;
      }
    }
    const rawNext = typeof res.data.next_url === "string" && res.data.next_url ? res.data.next_url : "";
    if (!rawNext) {
      for (const target of targets) target.complete = true;
      break;
    }
    if (targets.every((t) => t.complete)) break;
    try {
      nextUrl = new URL(rawNext);
    } catch {
      break;
    }
  }

  for (const target of targets) {
    if (target.complete) {
      results[target.idx] = {
        posts: target.posts,
        maxId: computeSafeMaxId(target.posts, topId, target.afterId),
      };
    }
  }
  return results;
}

async function enumeratePixivWebAjax(
  user: { userId: string; type?: "illust" | "manga" },
  source: Source,
  phpsessid: string,
  dataDir: string,
  network: NetworkSettings,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
  knownPixivIds?: ReadonlySet<string>,
): Promise<Post[] | null> {
  const headers = new Headers({
    Cookie: `PHPSESSID=${phpsessid}`,
    Referer: `https://www.pixiv.net/users/${user.userId}`,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  const profileUrl = new URL(`https://www.pixiv.net/ajax/user/${user.userId}/profile/all`);
  profileUrl.searchParams.set("lang", "en");
  const profileRes = await fetchJsonWithLimiter(profileUrl, headers, { dataDir, settings, network, signal });
  if (profileRes.status === 401 || profileRes.status === 403) return null;
  if (profileRes.status < 200 || profileRes.status >= 300 || !isRecord(profileRes.data) || profileRes.data.error === true) {
    return null;
  }
  const body = isRecord(profileRes.data.body) ? profileRes.data.body : null;
  if (!body) return null;

  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = !afterId && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const idSet = new Set<string>();
  if (user.type !== "manga" && isRecord(body.illusts)) {
    for (const id of Object.keys(body.illusts)) if (/^\d+$/.test(id)) idSet.add(id);
  }
  if (user.type !== "illust" && isRecord(body.manga)) {
    for (const id of Object.keys(body.manga)) if (/^\d+$/.test(id)) idSet.add(id);
  }

  let ids = [...idSet]
    .filter((id) => afterId === null || BigInt(id) > afterId)
    .sort((a, b) => {
      const av = BigInt(a);
      const bv = BigInt(b);
      return bv > av ? 1 : bv < av ? -1 : 0;
    });

  if (pages?.cursor && /^\d+$/.test(pages.cursor)) {
    const startIdx = Number(pages.cursor);
    if (Number.isSafeInteger(startIdx) && startIdx > 0) ids = ids.slice(startIdx);
  }
  if (ids.length === 0) return [];
  if (source.probeOnly) ids = ids.slice(0, 1);

  const collected: Post[] = [];
  const startOffset = pages?.cursor && /^\d+$/.test(pages.cursor) ? Number(pages.cursor) : 0;
  let reachedCutoff = false;
  for (let offset = 0; offset < ids.length && !reachedCutoff; offset += 48) {
    signal.throwIfAborted();
    const chunk = ids.slice(offset, offset + 48);
    const metaUrl = new URL(`https://www.pixiv.net/ajax/user/${user.userId}/profile/illusts`);
    for (const id of chunk) metaUrl.searchParams.append("ids[]", id);
    metaUrl.searchParams.set("work_category", "illustManga");
    metaUrl.searchParams.set("is_first_page", "0");
    const metaRes = await fetchJsonWithLimiter(metaUrl, headers, { dataDir, settings, network, signal });
    if (metaRes.status === 401 || metaRes.status === 403) return null;
    if (metaRes.status < 200 || metaRes.status >= 300 || !isRecord(metaRes.data) || !isRecord(metaRes.data.body)) {
      return null;
    }
    const works = isRecord(metaRes.data.body.works) ? metaRes.data.body.works : {};
    const slotPosts: Array<Post[] | null> = new Array(chunk.length).fill(null);
    let cutoffIdx = chunk.length;
    const toFetch: Array<{ idx: number; id: string; pageCount: number; rating: string; tags: string[]; createdAt?: string }> = [];

    for (let i = 0; i < chunk.length; i++) {
      const id = chunk[i];
      const work = works[id];
      if (!isRecord(work)) continue;
      if (isRecord(work.userProfileImageUrl) || typeof work.profileImageUrl === "string") {
        rememberPixivAvatarUrl(user.userId, work.profileImageUrl);
      }
      const createdAt = typeof work.createDate === "string" ? work.createDate : undefined;
      if (cutoffMs !== null && Number.isFinite(cutoffMs) && createdAt) {
        const ts = Date.parse(createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          reachedCutoff = true;
          cutoffIdx = i;
          break;
        }
      }
      const pageCount = typeof work.pageCount === "number" && work.pageCount >= 1 ? Math.trunc(work.pageCount) : 1;
      const rating = String(work.xRestrict ?? 0);
      const tags = Array.isArray(work.tags) ? work.tags.filter((t): t is string => typeof t === "string" && t.length > 0) : [];
      const isUgoira = work.illustType === 2;
      if (isUgoira) {
        slotPosts[i] = [{
          provider: "pixiv",
          id,
          page: 0,
          pages: 1,
          md5: "",
          rating,
          tags,
          ...(createdAt ? { createdAt } : {}),
        }];
        continue;
      }
      if (knownPixivIds?.has(id)) {
        // Already known locally; skip /ajax/illust/{id}/pages to save Pixiv API quota.
        slotPosts[i] = [];
        continue;
      }
      toFetch.push({ idx: i, id, pageCount, rating, tags, createdAt });
    }

    let fetchCursor = 0;
    const pageWorkers = Math.min(3, toFetch.length);
    await Promise.all(
      Array.from({ length: pageWorkers }, async () => {
        while (fetchCursor < toFetch.length) {
          signal.throwIfAborted();
          const item = toFetch[fetchCursor++];
          const pagesUrl = new URL(`https://www.pixiv.net/ajax/illust/${item.id}/pages`);
          const pagesRes = await fetchJsonWithLimiter(pagesUrl, headers, { dataDir, settings, network, signal });
          if (pagesRes.status < 200 || pagesRes.status >= 300 || !isRecord(pagesRes.data) || !Array.isArray(pagesRes.data.body)) {
            const fallback: Post[] = [];
            for (let p = 0; p < item.pageCount; p++) {
              fallback.push({
                provider: "pixiv",
                id: item.id,
                page: p,
                pages: item.pageCount,
                md5: "",
                rating: item.rating,
                tags: item.tags,
                ...(item.createdAt ? { createdAt: item.createdAt } : {}),
              });
            }
            slotPosts[item.idx] = fallback;
            continue;
          }
          const total = pagesRes.data.body.length || item.pageCount;
          const entries: Post[] = [];
          for (let p = 0; p < pagesRes.data.body.length; p++) {
            const pageItem = pagesRes.data.body[p];
            const orig = isRecord(pageItem) && isRecord(pageItem.urls) ? pageItem.urls.original : undefined;
            const mediaUrl = safeMediaUrl("pixiv", orig);
            entries.push({
              provider: "pixiv",
              id: item.id,
              page: p,
              pages: total,
              md5: "",
              rating: item.rating,
              tags: item.tags,
              ...(mediaUrl ? { mediaUrl, referer: "https://www.pixiv.net/" } : {}),
              ...(item.createdAt ? { createdAt: item.createdAt } : {}),
            });
          }
          slotPosts[item.idx] = entries;
        }
      }),
    );

    const chunkPosts: Post[] = [];
    for (let i = 0; i < cutoffIdx; i++) {
      const items = slotPosts[i];
      if (items?.length) chunkPosts.push(...items);
    }
    if (pages) {
      const nextOffset = startOffset + offset + chunk.length;
      const more = !reachedCutoff && !source.probeOnly && offset + 48 < ids.length;
      await pages.append(chunkPosts, more ? String(nextOffset) : undefined);
    } else {
      collected.push(...chunkPosts);
      discovered?.(collected.length);
    }
  }
  return collected;
}

function parsePixivUserTag(tag: string): { userId: string; type?: "illust" | "manga" } | null {
  if (/^\d+$/.test(tag)) return { userId: tag };
  const match = tag.match(/^https:\/\/www\.pixiv\.net\/users\/(\d+)(?:\/(artworks|illustrations|manga))?\/?$/);
  if (!match) return null;
  const tab = match[2];
  return {
    userId: match[1],
    type: tab === "manga" ? "manga" : tab === "illustrations" ? "illust" : undefined,
  };
}

export async function enumeratePixivNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
  knownPixivIds?: ReadonlySet<string>,
): Promise<Post[] | null> {
  const user = parsePixivUserTag(source.tag);
  if (!user) return null;
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const refreshToken = creds.pixiv?.refreshToken;
  if (!refreshToken) {
    const store = await readSiteAccounts(dataDir).catch(() => null);
    const phpsessid = store?.pixiv?.phpsessid;
    if (!phpsessid) return null;
    return enumeratePixivWebAjax(user, source, phpsessid, dataDir, network, signal, settings, discovered, pages, knownPixivIds);
  }

  const accessToken = await getPixivAccessToken(refreshToken, dataDir, network, signal, settings);
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = !afterId && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const collected: Post[] = [];

  let nextUrl: URL | null = new URL("https://app-api.pixiv.net/v1/user/illusts");
  nextUrl.searchParams.set("user_id", user.userId);
  nextUrl.searchParams.set("filter", "for_ios");
  if (user.type) nextUrl.searchParams.set("type", user.type);
  if (pages?.cursor) nextUrl = new URL(pages.cursor);

  const headers = pixivAppHeaders(accessToken);

  const seenNextUrls = new Set<string>();
  let truncated = false;
  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES && nextUrl; page++) {
    signal.throwIfAborted();
    if (nextUrl.origin !== "https://app-api.pixiv.net") throw new Error("Pixiv 分页地址无效");
    if (seenNextUrls.has(nextUrl.href)) {
      truncated = true;
      break;
    }
    seenNextUrls.add(nextUrl.href);
    const res = await fetchJsonWithLimiter(nextUrl, headers, { dataDir, settings, network, signal });
    if (res.status === 401) {
      pixivTokenCache.delete(refreshToken);
      throw new Error("Pixiv 访问令牌失效");
    }
    if (res.status < 200 || res.status >= 300 || !isRecord(res.data) || !Array.isArray(res.data.illusts)) {
      throw new Error(`Pixiv API 请求失败（HTTP ${res.status}）`);
    }
    let reachedCutoff = false;
    for (const raw of res.data.illusts) {
      const expanded = expandPixivAppIllust(raw, afterId, cutoffMs);
      if (expanded.reachedCutoff) {
        reachedCutoff = true;
        continue;
      }
      collected.push(...expanded.posts);
    }
    discovered?.(collected.length);
    if (source.probeOnly || reachedCutoff) {
      if (pages) await pages.append(collected.splice(0));
      break;
    }
    const rawNext = typeof res.data.next_url === "string" && res.data.next_url ? res.data.next_url : "";
    try {
      nextUrl = rawNext ? new URL(rawNext) : null;
    } catch {
      throw new Error("Pixiv 分页地址无效");
    }
    if (nextUrl && (nextUrl.origin !== "https://app-api.pixiv.net" || seenNextUrls.has(nextUrl.href))) {
      truncated = true;
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1 && nextUrl) {
      truncated = true;
      break;
    }
    if (pages) await pages.append(collected.splice(0), nextUrl?.href);
  }
  if (truncated) {
    throw new Error("Pixiv 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

const GALLERY_DL_CACHE_TTL_MS = 60_000;
type GalleryDlCapability = {
  available: boolean;
  version: string | null;
  customExecutable: boolean;
  effectiveProxy: string | null;
  proxySource: string;
  advice?: string;
};
const galleryDlVersionCache = new Map<string, { expiresAt: number; version: string | null }>();
const galleryDlVersionInFlight = new Map<string, Promise<string | null>>();

export async function probeGalleryDlVersion(executable: string, refresh = false): Promise<string | null> {
  if (refresh) galleryDlVersionCache.delete(executable);
  const cached = galleryDlVersionCache.get(executable);
  if (cached && cached.expiresAt > Date.now()) return cached.version;
  const inflight = galleryDlVersionInFlight.get(executable);
  if (inflight) return inflight;

  const probe = exec(executable, ["--version"], { windowsHide: true, timeout: 8000, maxBuffer: 1024 })
    .then((result) => result.stdout.trim().match(/^\d+(?:\.\d+)+/)?.[0] ?? null)
    .catch(() => null)
    .then((version) => {
      galleryDlVersionCache.set(executable, { expiresAt: Date.now() + GALLERY_DL_CACHE_TTL_MS, version });
      return version;
    })
    .finally(() => {
      galleryDlVersionInFlight.delete(executable);
    });
  galleryDlVersionInFlight.set(executable, probe);
  return probe;
}

export async function verifyGalleryDlCapability(dataDir = resolve(process.env.DATA_DIR ?? "data")): Promise<GalleryDlCapability> {
  const executable = galleryExecutable();
  const [version, effective] = await Promise.all([
    probeGalleryDlVersion(executable),
    resolveEffectiveProxy(dataDir),
  ]);
  return {
    available: Boolean(version),
    version,
    customExecutable: Boolean(process.env.RAVEN_GALLERY_DL?.trim()),
    effectiveProxy: effective.proxyUrl,
    proxySource: effective.source,
    ...(version ? {} : { advice: "未检测到 gallery-dl，可安装后加入 PATH 或配置环境变量 RAVEN_GALLERY_DL；本地图库浏览与在线图库直连下载不受影响。" }),
  };
}

export async function galleryDiagnostics() {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const capability = await verifyGalleryDlCapability(dataDir);
  const creds = await getGalleryDlCredentials(dataDir);
  return {
    version: capability.version,
    customExecutable: capability.customExecutable,
    node: process.versions.node,
    platform: process.platform,
    proxyCount: (await galleryProxies(dataDir)).length,
    customHostCount: (process.env.RAVEN_GALLERY_HOSTS ?? "").split(",").filter(v => v.trim()).length,
    tagValidation: Boolean(creds.gelbooru),
  };
}

const GALLERY_DL_CONFIG_CACHE_TTL_MS = 60_000;
const galleryDlConfigCache = new Map<string, { dir: string; configPath: string; expiresAt: number }>();
let galleryDlConfigExitHookInstalled = false;

function installGalleryDlCleanupHook(): void {
  if (galleryDlConfigExitHookInstalled) return;
  galleryDlConfigExitHookInstalled = true;
  process.once("exit", () => {
    for (const entry of galleryDlConfigCache.values()) {
      void rm(entry.dir, { recursive: true, force: true }).catch(() => {});
    }
    galleryDlConfigCache.clear();
  });
}

async function getCachedGalleryDlTempConfig(
  creds: GalleryDlCredentials,
  disableDanbooruAuth: boolean,
): Promise<{ dir: string; configPath: string } | null> {
  installGalleryDlCleanupHook();
  const key = createHash("sha256").update(JSON.stringify({ creds, disableDanbooruAuth })).digest("hex");
  const now = Date.now();
  const existing = galleryDlConfigCache.get(key);
  if (existing && existing.expiresAt > now) {
    existing.expiresAt = now + GALLERY_DL_CONFIG_CACHE_TTL_MS;
    return existing;
  }
  if (existing) {
    galleryDlConfigCache.delete(key);
    void rm(existing.dir, { recursive: true, force: true }).catch(() => {});
  }
  const created = await writeGalleryDlTempConfig(creds, disableDanbooruAuth);
  if (!created) return null;
  if (galleryDlConfigCache.size >= 8) {
    const oldestKey = galleryDlConfigCache.keys().next().value;
    if (oldestKey !== undefined) {
      const old = galleryDlConfigCache.get(oldestKey);
      galleryDlConfigCache.delete(oldestKey);
      if (old) void rm(old.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const entry = { ...created, expiresAt: now + GALLERY_DL_CONFIG_CACHE_TTL_MS };
  galleryDlConfigCache.set(key, entry);
  return entry;
}

async function gallery(args: string[], signal: AbortSignal, publicDanbooru = false, settings?: SyncSettings, discovered?: (count: number) => void, disableDanbooruAuth = false): Promise<string> {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const network = await readNetworkSettings(dataDir);
  const sizeArgs = args.includes("-D") ? ["--filesize-max", String(network.maxFileSizeBytes)] : [];
  const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" } as NodeJS.ProcessEnv;
  if (network.proxyMode !== "system") {
    for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  const creds = await getGalleryDlCredentials(dataDir);
  const tempConfig = await getCachedGalleryDlTempConfig(creds, disableDanbooruAuth);
  {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const proxies = await galleryProxies(dataDir, network);
        const warp = settings?.warp && args.includes("-D") && args.at(-1)?.startsWith("https://gelbooru.com/");
        const proxy = warp ? "socks5h://127.0.0.1:" + settings.warpPort
          : proxies.length ? proxies[settings?.rotate === false ? 0 : attempt % proxies.length] : undefined;
        if (proxy && !/^(https?|socks5h?):\/\/[^@\s]+$/.test(proxy)) throw new CreatorInputError("设备代理配置无效");
        const configArgs = tempConfig ? ["--config", tempConfig.configPath] : [];
        const pending = exec(galleryExecutable(), [...configArgs, ...(proxy ? ["--proxy", proxy] : []), "--no-input", "--no-colors", "--http-timeout", "30",
          "--retries", "0", "-o", "archive=null", ...sizeArgs, ...args], {
          signal, windowsHide: true, timeout: 10 * 60_000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
          env,
        });
        if (discovered) {
          let count = 0;
          discovered(0);
          pending.child.stdout?.on("data", chunk => {
            count += String(chunk).split("\n").length - 1;
            discovered(count);
          });
        }
        const result = await pending;
        if (/\[error\]|incomplete api response|unable to fetch download url/i.test(result.stderr)) {
          throw new CreatorInputError(classifyDownloadError(null, result.stderr).message);
        }
        return result.stdout;
      } catch (error) {
        signal.throwIfAborted();
        if (isRecord(error) && error.code === "ENOENT") throw new Error("未找到 gallery-dl，请检查 PATH");
        const detail = isRecord(error) ? String(error.stderr ?? "") : "";
        // Invalid saved credentials can also reject public posts. Keep all other site settings intact.
        if (publicDanbooru && !disableDanbooruAuth && /\b401\b/.test(detail)) {
          return gallery(args, signal, false, settings, discovered, true);
        }
        if (attempt < (settings?.retries ?? 2) && /429|5\d\d|timed? ?out|reset by peer|10054/i.test(detail)) {
          await delay((detail.includes("429") ? 10000 : 1500) * (attempt + 1), undefined, { signal });
          continue;
        }
        if (error instanceof CreatorInputError) throw error;
        // Never expose command arguments, cookies or raw extractor diagnostics to a browser.
        throw new Error(classifyDownloadError(error, detail).message);
      }
    }
  }
}

/** Downloads one public URL into an isolated temporary directory for site capability checks. */
export async function verifyGalleryDlDownload(url: string, signal: AbortSignal = AbortSignal.timeout(90_000)) {
  const dir = await mkdtemp(join(tmpdir(), "raven-site-check-"));
  try {
    await gallery(["--no-postprocessors", "--range", "1", "-D", dir, "-f", "original", url], signal);
    const files: string[] = [];
    const visit = async (root: string): Promise<void> => {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) await visit(path);
        else files.push(path);
      }
    };
    await visit(dir);
    if (!files.length) throw new Error("站点未返回可下载文件");
    const file = files[0];
    const info = await stat(file);
    if (!info.size) throw new Error("下载文件为空");
    return { ok: true, file: file.split(/[\\/]/).pop() ?? "download", bytes: info.size };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Uses public og:image metadata when a social extractor is blocked by its API rate limit. */
export async function verifyOgImageDownload(pageUrl: string, dataDir = resolve(process.env.DATA_DIR ?? "data")) {
  const { response: page, release: releasePage } = await syncHttpFetch(
    pageUrl,
    { headers: { Accept: "text/html,application/xhtml+xml" } },
    { dataDir, kind: "api", timeoutMs: 30_000 },
  );
  let html: string;
  try {
    if (!page.ok) {
      await page.body?.cancel();
      throw new Error(`公开页面返回 HTTP ${page.status}`);
    }
    html = await page.text();
  } finally {
    releasePage();
  }
  const match = html.match(/<meta[^>]+(?:property=["']og:image["'][^>]+content=["']([^"']+)|content=["']([^"']+)["'][^>]+property=["']og:image["'])/i);
  const imageUrl = (match?.[1] ?? match?.[2] ?? "").replace(/&amp;/g, "&").replace(/\\u0026/g, "&");
  if (!imageUrl) throw new Error("公开页面没有 og:image");
  const { response: image, release: releaseImage } = await syncHttpFetch(
    imageUrl,
    { headers: { Referer: pageUrl, Accept: "image/*" } },
    { dataDir, kind: "cdn", timeoutMs: 30_000 },
  );
  try {
    if (!image.ok) {
      await image.body?.cancel();
      throw new Error(`图片返回 HTTP ${image.status}`);
    }
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (!bytes.length) throw new Error("图片为空");
    return { ok: true, file: new URL(imageUrl).pathname.split("/").pop() || "og-image", bytes: bytes.byteLength };
  } finally {
    releaseImage();
  }
}

/** Bilibili video pages are handled by yt-dlp because gallery-dl only covers Opus articles. */
export async function verifyYtDlpDownload(url: string, signal: AbortSignal = AbortSignal.timeout(120_000)) {
  const dir = await mkdtemp(join(tmpdir(), "raven-ytdlp-check-"));
  try {
    const output = join(dir, "%(id)s.%(ext)s");
    await exec("yt-dlp", ["--ignore-config", "--no-playlist", "--max-downloads", "1", "--format", "bestvideo[height<=480]+bestaudio/best[height<=480]/worst", "--output", output, url], { signal, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    const files: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isFile()) files.push(join(dir, entry.name));
    if (!files.length) throw new Error("yt-dlp 未返回文件");
    const info = await stat(files[0]);
    if (!info.size) throw new Error("下载文件为空");
    return { ok: true, file: files[0].split(/[\\/]/).pop() ?? "download", bytes: info.size, mode: "yt-dlp" };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const ALLOWED_MEDIA_EXTS = new Set(["jpg", "png", "gif", "webp", "avif", "mp4", "webm"]);
const MAGIC_SAMPLE_BYTES = 4100;

async function streamDirectDownload(
  post: Post,
  targetFilePath: string,
  signal: AbortSignal,
  settings?: SyncSettings,
  opts?: { maxInMemoryBytes?: number },
): Promise<DirectDownloadResult | null> {
  const initialUrl = safeMediaUrl(post.provider, post.mediaUrl, post.custom?.url);
  if (!initialUrl) return null;

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const network = await readNetworkSettings(dataDir);
  // Gelbooru can return an HTML page with HTTP 200 without the post referer.
  const referer = post.provider === "gelbooru" ? postUrl(post) : post.referer;
  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": "Raven/1.0",
    ...(referer ? { Referer: referer } : {}),
  };

  let currentUrl = initialUrl;
  let fetched: SyncHttpResult | null = null;
  try {
    const concurrencyCap = settings?.downloads === undefined
      ? 24
      : settings.downloads <= 2
        ? settings.downloads
        : Math.min(24, settings.downloads * 2);
    for (let hop = 0; hop <= 2; hop++) {
      fetched = await syncHttpFetch(
        currentUrl,
        { headers, redirect: "manual", signal },
        {
          dataDir,
          kind: "cdn",
          settings,
          network,
          concurrencyCap,
          timeoutMs: 60_000,
          isGelbooruMedia: post.provider === "gelbooru",
          allowStatuses: [301, 302, 303, 307, 308, 403, 404, 410],
        },
      );
      const status = fetched.response.status;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = fetched.response.headers.get("location");
        await fetched.response.body?.cancel();
        fetched.release();
        fetched = null;
        if (hop === 2 || !location) throw new Error("下载跳转次数过多");
        const nextUrl = safeMediaUrl(post.provider, new URL(location, currentUrl).href, post.custom?.url);
        if (!nextUrl) throw new Error("下载跳转地址不受信任");
        currentUrl = nextUrl;
        continue;
      }
      if (post.provider === "gallery" && (status === 403 || status === 404 || status === 410)) {
        await fetched.response.body?.cancel();
        fetched.release();
        fetched = null;
        return null;
      }
      if (!fetched.response.ok) {
        await fetched.response.body?.cancel();
        if (status >= 500 && status < 600) throw new Error(`HTTP ${status}`);
        throw new Error(classifyDownloadError(new Error(`HTTP ${status}`), "", { channel: "direct" }).message);
      }
      break;
    }

    if (!fetched?.response.body) throw new Error("下载响应为空");
    const contentLength = Number(fetched.response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > network.maxFileSizeBytes) {
      await fetched.response.body.cancel();
      throw new Error("下载内容超出单文件大小上限");
    }

    const md5Hash = createHash("md5");
    const sha256Hash = createHash("sha256");
    const headChunks: Buffer[] = [];
    const maxInMemoryBytes = opts?.maxInMemoryBytes && opts.maxInMemoryBytes > 0 ? opts.maxInMemoryBytes : 0;
    let memChunks: Buffer[] | null = maxInMemoryBytes > 0 ? [] : null;
    let headLen = 0;
    let size = 0;
    const reader = fetched.response.body.getReader();
    const out = createWriteStream(targetFilePath, { flags: "wx", mode: 0o600 });
    let outError: Error | null = null;
    out.on("error", (err) => {
      outError = err;
    });
    // Register close listener at creation so errors emitted before closeOut()/abortOut() never hang.
    const outClosedPromise = new Promise<void>((res) => {
      if (out.closed) res();
      else out.once("close", res);
    });
    const closeOut = async () => {
      if (outError) throw outError;
      if (!out.writableEnded && !out.destroyed) out.end();
      await outClosedPromise;
      if (outError) throw outError;
    };
    const abortOut = async () => {
      if (!out.destroyed && !out.closed) out.destroy();
      await outClosedPromise;
    };

    try {
      while (true) {
        if (outError) throw outError;
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        size += buf.length;
        if (size > network.maxFileSizeBytes) {
          throw new Error("下载内容超出单文件大小上限");
        }
        if (memChunks) {
          if (size <= maxInMemoryBytes) memChunks.push(buf);
          else memChunks = null;
        }
        md5Hash.update(buf);
        sha256Hash.update(buf);
        if (headLen < MAGIC_SAMPLE_BYTES) {
          const slice = buf.subarray(0, MAGIC_SAMPLE_BYTES - headLen);
          headChunks.push(slice);
          headLen += slice.length;
        }
        if (outError) throw outError;
        if (out.destroyed || out.closed) throw new Error("下载写入流已关闭");
        if (!out.write(buf)) {
          await new Promise<void>((res, rej) => {
            const cleanup = () => {
              out.removeListener("drain", onDrain);
              out.removeListener("error", onError);
              out.removeListener("close", onClose);
            };
            const onDrain = () => {
              cleanup();
              res();
            };
            const onError = (err: Error) => {
              cleanup();
              rej(err);
            };
            const onClose = () => {
              cleanup();
              rej(outError ?? new Error("下载写入流已关闭"));
            };
            out.once("drain", onDrain);
            out.once("error", onError);
            out.once("close", onClose);
          });
        }
      }
      await closeOut();
    } catch (error) {
      await reader.cancel().catch(() => {});
      await abortOut();
      await unlink(targetFilePath).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }

    const fileType = await fileTypeFromBuffer(Buffer.concat(headChunks, headLen));
    if (!fileType || !ALLOWED_MEDIA_EXTS.has(fileType.ext)) {
      await unlink(targetFilePath).catch(() => {});
      throw new Error("下载内容不是支持的图片或视频");
    }
    const md5 = md5Hash.digest("hex");
    if (post.md5 && md5 !== post.md5) {
      await unlink(targetFilePath).catch(() => {});
      throw new Error("下载内容与来源记录不一致");
    }
    return {
      ext: fileType.ext,
      size,
      md5,
      sha256: sha256Hash.digest("hex"),
      ...(memChunks ? { buffer: Buffer.concat(memChunks, size) } : {}),
    };
  } finally {
    fetched?.release();
  }
}

// Only the account endpoint can establish deletion. A list, artwork, or proxy 404 cannot.
export async function sourceFailureEvidence(transport:GalleryTransport, source:Source, error:unknown,
  signal:AbortSignal, settings:SyncSettings) {
  const text=collectErrorText(error);
  const status=text.match(/\b(?:HTTP\s*)?([45]\d\d)\b/i)?.[1];
  const reason = /timeout|timed? ?out|超时/i.test(text) ? "请求超时"
    : /429|限流|rate.?limit/i.test(text) ? "请求限流"
    : /401|403|登录|凭据|unauthorized/i.test(text) ? "访问被拒或凭据失效"
    : /proxy|socks|代理/i.test(text) ? "代理连接失败"
    : /ENOTFOUND|EAI_AGAIN/i.test(text) ? "域名解析失败"
    : /offline|ECONN|fetch failed|网络|socket/i.test(text) ? "网络连接失败"
    : /未找到 gallery-dl/i.test(text) ? "缺少 gallery-dl"
    : /JSON|无效数据/i.test(text) ? "接口数据异常"
    : status?.startsWith("5") ? "站点服务异常" : "来源检查失败";
  const user=source.provider==="pixiv" && parsePixivUserTag(source.tag);
  if(user && transport.probeUser && reason==="来源检查失败" && /404|410|not found|不存在|已删除|注销/i.test(text)) {
    try {
      const probe=transport.probeUser;
      const first=await probe(user.userId,signal,settings);
      if(first && first===await probe(user.userId,signal,settings))
        return {state:"confirmed" as const,reason:first};
    } catch { signal.throwIfAborted(); }
  }
  return {state:"temporary" as const,reason:reason+(status?" · HTTP "+status:"")};
}

export const galleryTransport: GalleryTransport = {
  async probeUser(id,signal,settings) {
    const {response,release}=await syncHttpFetch("https://www.pixiv.net/ajax/user/"+id+"?lang=en",
      {signal,redirect:"error",headers:{Accept:"application/json","Cache-Control":"no-cache"}},
      {kind:"api",dataDir:resolve(process.env.DATA_DIR ?? "data"),settings,allowStatuses:[404,410]});
    try {
      if (![200,404,410].includes(response.status) || !response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        return null;
      }
      const data:unknown=await response.json();
      if (!isRecord(data) || data.error!==true || typeof data.message!=="string") return null;
      const message=data.message.trim();
      if (/^(?:This user has left pixiv|This account has been closed|该用户已注销|退会済みのユーザーです)[.。]?$/i.test(message)) return "账号已注销";
      if (/^(?:This user has been deleted|该用户已删除)[.。]?$/i.test(message)) return "用户已删除";
      if (/^(?:(?:The specified |This )?user (?:does not exist|was not found)|User not found|该用户不存在|該当ユーザーが見つかりませんでした)[.。]?$/i.test(message)) return "用户不存在";
      return null;
    } finally {release();}
  },
  async enumerate(source, signal, settings, discovered, pages, opts) {
    const { provider, tag, after } = source;
    if (provider === "danbooru") {
      return enumerateDanbooruNative(source, signal, settings, discovered, pages);
    }
    if (provider === "gelbooru") {
      return enumerateGelbooruNative(source, signal, settings, discovered, pages);
    }
    if (provider === "pixiv") {
      let nativeError:unknown;
      try {
        const native = await enumeratePixivNative(source, signal, settings, discovered, pages, opts?.knownPixivIds);
        if (native !== null) return native;
      } catch (error) {
        signal.throwIfAborted();
        if (pages?.page || /HTTP (429|503)/.test(collectErrorText(error))) throw error;
        nativeError=error;
      }
      const target = /^\d+$/.test(tag) ? "https://www.pixiv.net/users/" + tag : tag;
      if (!/^https:\/\/www\.pixiv\.net\/(users|user|artworks|tags)\//.test(target)) {
        throw new CreatorInputError("Pixiv 地址无效");
      }
      const args = [
        "--sleep-request", "0.25",
        "-o", "metadata-url=_url",
        "--print", "{id}\tNone\t{x_restrict}\t{tags}\t{num}\t{page_count}\t{_url}",
        ...(source.probeOnly ? ["--range","1"] : []),
        ...dateArgs(after),
        target,
      ];
      try {
        return parsePosts("pixiv", await gallery(args, signal, false, settings, discovered));
      } catch(error) {
        signal.throwIfAborted();
        if(nativeError && /HTTP (404|410)/.test(collectErrorText(nativeError))) throw nativeError;
        throw error;
      }
    }
    const url = validateGalleryUrl(tag);
    const output = await gallery(
      ["--sleep-request", "0.25", "-o", "metadata-url=_url", "--print", galleryFields, ...(source.probeOnly ? ["--range","1"] : []), ...dateArgs(after), url],
      signal,
      false,
      settings,
      discovered,
    );
    return parseCustomPosts(output, url, after);
  },

  enumerateFeed(provider, sources, signal, settings) {
    if (provider === "danbooru") return enumerateDanbooruFeed(sources, signal, settings);
    if (provider === "gelbooru") return enumerateGelbooruFeed(sources, signal, settings);
    if (provider === "pixiv") return enumeratePixivFollowFeed(sources, signal, settings);
    return Promise.resolve(new Array<FeedEntry | null>(sources.length).fill(null));
  },

  enumerateBatch(sources, signal, settings, discovered) {
    return enumerateGelbooruBatch(sources, signal, settings, discovered);
  },

  downloadDirect(post, targetFilePath, signal, settings, opts) {
    return streamDirectDownload(post, targetFilePath, signal, settings, opts);
  },

  async downloadGalleryBatch(posts, directory, signal, settings) {
    const mapped = new Map<string, string>();
    const groups = new Map<string, { url: string; after?: string; posts: Post[] }>();
    for (const post of posts) {
      if (post.provider !== "gallery" || !post.custom) continue;
      const key = `${post.custom.url}\0${post.custom.after ?? ""}`;
      let group = groups.get(key);
      if (!group) {
        group = { url: post.custom.url, after: post.custom.after, posts: [] };
        groups.set(key, group);
      }
      group.posts.push(post);
    }

    const baseDir = resolve(directory);
    const basePrefix = baseDir.endsWith(sep) ? baseDir : baseDir + sep;
    const isWin = process.platform === "win32";

    for (const group of groups.values()) {
      signal.throwIfAborted();
      const url = validateGalleryUrl(group.url);
      const hostname = new URL(url).hostname;
      const rangeSpec = buildRangeSpec(group.posts.map((p) => p.custom!.position));
      if (!rangeSpec) continue;
      const output = await gallery(
        [
          "--quiet",
          "--Print", galleryBatchFields,
          ...dateArgs(group.after),
          "--range", rangeSpec,
          "-D", baseDir,
          "-f", "{category}_{id}_{num}_{filename}.{extension}",
          url,
        ],
        signal,
        false,
        settings,
      );
      for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        const fields = line.split("\t");
        if (fields.length < 8) continue;
        const [rawPath, category, id, filename, num] = fields;
        if (!rawPath || !category) continue;
        const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
        const inside = isWin
          ? resolvedPath.toLowerCase().startsWith(basePrefix.toLowerCase())
          : resolvedPath.startsWith(basePrefix);
        if (!inside) throw new Error("下载文件路径超出临时目录");
        const postId = createHash("sha256")
          .update(JSON.stringify([hostname, category, id, filename, num]))
          .digest("hex");
        mapped.set(postId, resolvedPath);
      }
      for (const post of group.posts) {
        if (!mapped.has(post.id)) {
          throw new CreatorInputError("来源列表顺序已改变，请放弃计划后重新检查");
        }
      }
    }
    return mapped;
  },

  async download(post, directory, signal, settings) {
    if (post.provider === "gallery" && post.custom) {
      const url = postUrl(post);
      const output = await gallery(
        [
          "--quiet",
          "--Print", "{category}\t{id}\t{filename}\t{num}\t{md5}\t{rating}\t{tags}",
          ...dateArgs(post.custom.after),
          "--range", String(post.custom.position),
          "-D", directory,
          "-f", "original",
          url,
        ],
        signal,
        false,
        settings,
      );
      const matches = parseCustomPosts(output, url);
      if (matches.length !== 1 || matches[0].id !== post.id) {
        throw new CreatorInputError("来源列表顺序已改变，请放弃计划后重新检查");
      }
      return;
    }
    await gallery(
      ["--no-postprocessors", "--range", String((post.page ?? 0) + 1), "-D", directory, "-f", "original", postUrl(post)],
      signal,
      post.provider === "danbooru",
      settings,
    );
  },
};

export async function inspectDownload(directory: string, post: Post, signal: AbortSignal, filePathOverride?: string) {
  const path = filePathOverride ?? join(directory, "original");
  const maxBytes = (await readNetworkSettings(resolve(process.env.DATA_DIR ?? "data"))).maxFileSizeBytes;
  const info = await stat(path);
  if (info.size > maxBytes) throw new Error("下载内容超出单文件大小上限");

  const md5Hash = createHash("md5");
  const sha256Hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headLen = 0;
  let size = 0;
  for await (const part of createReadStream(path, { signal, highWaterMark: 256 * 1024 })) {
    const buf = typeof part === "string" ? Buffer.from(part) : part;
    size += buf.length;
    if (size > maxBytes) throw new Error("下载内容超出单文件大小上限");
    md5Hash.update(buf);
    sha256Hash.update(buf);
    if (headLen < MAGIC_SAMPLE_BYTES) {
      const slice = buf.subarray(0, MAGIC_SAMPLE_BYTES - headLen);
      headChunks.push(slice);
      headLen += slice.length;
    }
  }
  const file = await fileTypeFromBuffer(Buffer.concat(headChunks, headLen));
  if (!file || !ALLOWED_MEDIA_EXTS.has(file.ext)) throw new Error("下载内容不是支持的图片或视频");
  const md5 = md5Hash.digest("hex");
  if (post.md5 && md5 !== post.md5) throw new Error("下载内容与来源记录不一致");
  return { path, ext: file.ext, md5, sha256: sha256Hash.digest("hex"), size };
}

const ratingNames: Record<string, string> = {
  "0": "general", "1": "explicit", "2": "explicit",
  g: "general", s: "safe", sensitive: "safe", q: "questionable", e: "explicit",
};
function rating(value: string) {
  const key = value.trim().toLowerCase();
  return ratingNames[key] ?? key;
}

export function matchesRules(rules: Record<string, unknown>) {
  const list = (field: string) => {
    const values = rules[field] ?? [];
    if (!Array.isArray(values) || !values.every(x => typeof x === "string")) throw new CreatorInputError("同步规则无效");
    return values.map(v => v.trim().toLowerCase()).filter(Boolean);
  };
  const allowed = list("ratings").map(rating);
  const required = list("includeTags");
  const excluded = list("excludeTags");
  return (post: Post) => {
    const tags = new Set(post.tags.map(tag => tag.toLowerCase()));
    return (!allowed.length || allowed.includes(rating(post.rating))) && required.every(tag => tags.has(tag)) && !excluded.some(tag => tags.has(tag));
  };
}
