import { isPrivateOrLocalHost, postKey, resolvePostUrl, type Post, type Source } from "./creator-keys.js";
export { postKey, type Post, type Source } from "./creator-keys.js";
import { type SyncSettings, CreatorInputError, isRecord, validateGalleryUrl } from "./vault/index.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { configuredGallerySites, disconnected, galleryPython, localArgs } from "./local-gallery.js";
import type { SiteAccountKey } from "./site-accounts.js";
import { existsSync } from "node:fs";
import { mkdtemp, open, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileTypeFromBuffer, fileTypeFromFile } from "file-type";
import { bitmapDimensions } from "./format-metadata.js";
import ipaddr from "ipaddr.js";
import { stageImage, rawProxiedFetch, readNetworkSettings, resolveEffectiveProxy, type NetworkSettings } from "./network-settings.js";
import { getGalleryDlCredentials, getGalleryDlCredentialsFromStore, readSiteAccounts, type GalleryDlCredentials } from "./site-accounts.js";
import { bucketForUrl, syncRateLimiter } from "./sync-rate-limiter.js";
import { gallerySiteForUrl, isVideoGatedProvider, normalizeProviderSource, type Provider } from "./subscription.js";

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
  if (/与来源记录不一致|(?:md5|integrity).{0,32}(?:mismatch|fail|invalid|不匹配|失败)|(?:invalid|failed).{0,16}(?:md5|integrity)/i.test(combined)) {
    return { code: "integrity-mismatch", message: "下载内容校验失败，与来源记录不一致", action: "请稍后重试下载" };
  }
  if (/不是支持的图片或视频|不支持的图片格式/i.test(combined)) {
    return { code: "format-unsupported", message: "下载内容不是支持的图片或视频格式", action: "当前支持 jpg、png、apng、gif、webp、avif、未压缩的 24/32 位 bmp、mp4、webm" };
  }
  if (/unexpected error occurred|JSONDecodeError|invalid JSON|未返回有效数据/i.test(combined)) {
    return { code: "unknown", message: "来源未返回有效数据，请稍后重试或更新 gallery-dl", action: "请检查站点可用性" };
  }
  if (/\b429\b|too many requests|rate.?limit/i.test(combined)) {
    return { code: "rate-limited", message: "站点触发限流（HTTP 429），已暂停重试", action: "请降低请求速率或等待几分钟后重试" };
  }
  if (/站点拒绝访问|\b401\b|\b403\b|api.?key|AuthRequired|authentication|refresh.?token|unauthori/i.test(combined)) {
    return { code: "auth-failed", message: "站点拒绝访问或登录凭据已失效", action: "请在「站点与账号」中检查并更新凭据" };
  }
  if (/\b404\b|\b410\b|not ?found|作品不存在/i.test(combined)) {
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
    // Instance credentials are only used by the host-bound native clients.
    if (site === "mastodon" || site === "misskey") continue;
    if (site === "bluesky") {
      // Never pass username without password, otherwise gallery-dl leaves public api.bsky.app and fails auth.
      const sepIdx = record.credential.indexOf(":");
      if (sepIdx > 0 && sepIdx < record.credential.length - 1) {
        extractor.bluesky = {
          username: record.credential.slice(0, sepIdx).trim(),
          password: record.credential.slice(sepIdx + 1),
        };
      }
    } else if (["bilibili", "behance", "artstation", "instagram", "pinterest", "tumblr"].includes(site)) {
      const cookie = buildNetscapeCookies(record.credential, site === "behance" ? "behance.net" : site + ".com");
      if (cookie) cookieSources[site] = cookie;
    }
  }
  const hasTwitter = Boolean(creds.x?.authToken && creds.x?.ct0);
  if (!Object.keys(extractor).length && !Object.keys(cookieSources).length && !hasTwitter) return null;

  const dir = await mkdtemp(join(tmpdir(), "raven-gdl-"));
  try {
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
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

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
  if (provider === "x") {
    return host === "pbs.twimg.com" || host === "video.twimg.com" || host === "ton.twimg.com" || host === "abs.twimg.com" || host.endsWith(".twimg.com")
      ? parsed.href
      : undefined;
  }
  if (provider === "bilibili") {
    return host.endsWith(".hdslb.com") || host.endsWith(".bilivideo.com") || host.endsWith(".akamaized.net")
      ? parsed.href
      : undefined;
  }
  if (provider === "bluesky") {
    if (
      host === "cdn.bsky.app" ||
      host === "video.bsky.app" ||
      host === "cdn.bsky.social" ||
      host.endsWith(".bsky.app") ||
      host.endsWith(".bsky.social") ||
      host.endsWith(".bsky.network")
    ) {
      return parsed.href;
    }
    if (parsed.pathname === "/xrpc/com.atproto.sync.getBlob" && host.includes(".") && !ipaddr.isValid(host)) {
      return parsed.href;
    }
    if (sourceUrl) {
      try {
        const sourceHost = new URL(sourceUrl).hostname.toLowerCase();
        if (sourceHost && !isPrivateOrLocalHost(sourceHost) && !ipaddr.isValid(sourceHost) && (host === sourceHost || host.endsWith("." + sourceHost))) {
          return parsed.href;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (provider === "misskey" || provider === "mastodon") {
    return host.includes(".") && !ipaddr.isValid(host) ? parsed.href : undefined;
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
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#039;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

export function postUrl(post: Post) {
  return resolvePostUrl(post, {
    validateGalleryUrl,
    createInputError: (message) => new CreatorInputError(message),
  });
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

async function usesLocalX(dataDir:string) {
  const localX = !disconnected(dataDir, "x") &&
    await configuredGallerySites(dataDir).then(sites => sites.includes("x")).catch(() => false);
  if (!localX) {
    const { x } = await getGalleryDlCredentials(dataDir);
    if (!x?.authToken || !x.ct0) throw new CreatorInputError("请在「站点与账号」中检测 X 的本机 gallery-dl 授权");
  }
  return localX;
}

export async function xFollowing(input:unknown, signal:AbortSignal) {
  if(typeof input!=="string") throw new CreatorInputError("请填写 X 用户名或主页");
  let home:string;
  try {
    const raw=input.trim();
    home=normalizeProviderSource("x",/^[\w]{1,15}$/.test(raw)?"@"+raw:raw);
  } catch { throw new CreatorInputError("请填写 X 用户名或主页"); }
  const handle=new URL(home).pathname.slice(1).replace(/^i\/user\//,"id:");
  const dataDir=resolve(process.env.DATA_DIR ?? "data");
  const local=await usesLocalX(dataDir);
  const output=await gallery(["--dump-json","--no-download","-o","output.jsonl=true","https://x.com/"+handle+"/following"],
    signal,false,undefined,undefined,false,dataDir,local?"x":undefined);
  if(!output.trim())throw new CreatorInputError("未读取到公开关注，请检查 X 用户名、账号权限或请求限制");
  return output;
}

export async function candidateImages(provider:"pixiv"|"x"|"danbooru",id:string,name:string,signal:AbortSignal) {
  if(!/^\d+$/.test(id)) throw new CreatorInputError("无效的画师 ID");
  const dataDir=resolve(process.env.DATA_DIR ?? "data");
  const url=provider==="pixiv"?"https://www.pixiv.net/users/"+id:provider==="x"?"https://x.com/i/user/"+id:"https://danbooru.donmai.us/artists/"+id;
  const target=provider==="x"?"https://x.com/id:"+id+"/media?filter=photo":provider==="danbooru"?
    "https://danbooru.donmai.us/posts?tags="+encodeURIComponent(name):url+"/artworks";
  const local=provider==="x" && await usesLocalX(dataDir);
  const output=await gallery(["-g","--range","1-4","-o","extractor.twitter.retweets=false",target],
    signal,provider==="danbooru",undefined,undefined,false,dataDir,local?"x":undefined);
  const images:string[]=[];
  const {default:sharp}=await import("sharp");
  for(const line of output.trim().split(/\r?\n/).slice(0,4)){
    const image=safeMediaUrl(provider,line);
    if(!image)continue;
    try {
      const {response,release}=await syncHttpFetch(image,{signal,redirect:"error",headers:provider==="pixiv"?{Referer:"https://www.pixiv.net/"}:{}},
        {dataDir,kind:"cdn",timeoutMs:10000,retriesLeft:0});
      try {
        if(!response.ok || !response.body)continue;
        const parts:Uint8Array[]=[];
        let size=0;
        const reader=response.body.getReader();
        for(;;){
          const {done,value:chunk}=await reader.read();
          if(done)break;
          size+=chunk.length;
          if(size>12*1024*1024){await reader.cancel();break;}
          parts.push(chunk);
        }
        if(!size || size>12*1024*1024)continue;
        const thumb=await sharp(Buffer.concat(parts),{limitInputPixels:50_000_000}).resize(360,240,{fit:"inside"}).webp().toBuffer();
        images.push("data:image/webp;base64,"+thumb.toString("base64"));
      } finally {release();}
    } catch {signal.throwIfAborted();}
  }
  return {images,url};
}

export async function pixivFollowing(id: unknown, signal: AbortSignal) {
  if (typeof id !== "string" || !/^\d+$/.test(id)) throw new CreatorInputError("请填写 Pixiv 用户 ID");
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const token = (await getGalleryDlCredentials(dataDir)).pixiv?.refreshToken;
  if (token) {
    try {
      const network = await readNetworkSettings(dataDir);
      const access = (await getPixivAuthSession(token, dataDir, network, signal)).token;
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
            if (!Array.isArray(entry.illusts) || entry.illusts.length) lines.push(JSON.stringify([6, null, { user: entry.user }]));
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
  progress?: () => void;
  retriesLeft?: number;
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
    idleTimeoutMs?: number;
    retriesLeft?: number;
    allowStatuses?: readonly number[];
  },
): Promise<SyncHttpResult> {
  const url = typeof input === "string" ? new URL(input) : input;
  const bucketId = bucketForUrl(url, opts.kind);
  const maxRetries = opts.retriesLeft ?? opts.settings?.retries ?? 2;
  const allowSet = new Set(opts.allowStatuses ?? []);
  const network = opts.network ?? await readNetworkSettings(opts.dataDir);
  let proxies: string[] | undefined;

  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    const releaseSlot = await syncRateLimiter.acquire(bucketId, init.signal ?? undefined, opts.concurrencyCap);
    const idle = opts.idleTimeoutMs ? new AbortController() : undefined;
    const timer = idle && setTimeout(() => idle.abort(new DOMException("Download timed out", "TimeoutError")), opts.idleTimeoutMs);
    const release = () => {
      clearTimeout(timer);
      releaseSlot();
    };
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
      const request = idle ? { ...init, signal: init.signal ? AbortSignal.any([init.signal, idle.signal]) : idle.signal } : init;
      const response = await rawProxiedFetch(url, request, opts.dataDir, {
        timeoutMs: idle ? undefined : opts.timeoutMs ?? 30_000,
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
      timer?.refresh();
      return { response, release, retriesLeft: maxRetries - attempt, progress: timer && (() => { timer.refresh(); }) };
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

function pickDanbooruMedia(row: Record<string, unknown>): { mediaUrl: string; md5: string } | undefined {
  const fileUrl = safeMediaUrl("danbooru", row.file_url);
  const largeUrl = safeMediaUrl("danbooru", row.large_file_url);
  const unsupportedExt = (u: string) => {
    try { return /\.(?:zip|swf|ugoira)$/i.test(new URL(u).pathname); } catch { return true; }
  };
  const supportedExt = (u: string) => {
    try { return /\.(?:jpe?g|png|gif|webp|avif|mp4|webm)$/i.test(new URL(u).pathname); } catch { return false; }
  };
  const rawMd5 = typeof row.md5 === "string" && /^[a-f0-9]{32}$/i.test(row.md5) ? row.md5.toLowerCase() : "";
  if (fileUrl && !unsupportedExt(fileUrl)) {
    return { mediaUrl: fileUrl, md5: rawMd5 };
  }
  if (largeUrl && supportedExt(largeUrl)) {
    // large_file_url for ugoira is a transcoded webm whose hash differs from the original zip md5.
    return { mediaUrl: largeUrl, md5: fileUrl && unsupportedExt(fileUrl) ? "" : rawMd5 };
  }
  return undefined;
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
    const picked = pickDanbooruMedia(row);
    if (!picked) continue;
    const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
    posts.push({
      provider: "danbooru",
      id: rawId,
      md5: picked.md5,
      rating: normalizeDanbooruRating(row.rating),
      tags: tagString.split(/\s+/).filter(Boolean),
      mediaUrl: picked.mediaUrl,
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
        const picked = pickDanbooruMedia(row);
        if (!picked) continue;
        const artistRaw = typeof row.tag_string === "string" && row.tag_string.trim() ? row.tag_string : row.tag_string_artist;
        if (typeof artistRaw !== "string" || !artistRaw) continue;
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
        const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
        const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
        const post: Post = {
          provider: "danbooru",
          id: rawId,
          md5: picked.md5,
          rating: normalizeDanbooruRating(row.rating),
          tags: tagString.split(/\s+/).filter(Boolean),
          mediaUrl: picked.mediaUrl,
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
            const picked = pickDanbooruMedia(row);
            if (!picked) continue;
            const artistRaw = typeof row.tag_string === "string" && row.tag_string.trim() ? row.tag_string : row.tag_string_artist;
            if (typeof artistRaw !== "string" || !artistRaw) continue;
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
            const tagString = typeof row.tag_string === "string" ? row.tag_string : "";
            const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
            const post: Post = {
              provider: "danbooru",
              id: rawId,
              md5: picked.md5,
              rating: normalizeDanbooruRating(row.rating),
              tags: tagString.split(/\s+/).filter(Boolean),
              mediaUrl: picked.mediaUrl,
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
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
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
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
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
        const cMs = aId === null && s.after ? Date.parse(s.after) - 86_400_000 : null;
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
        if (allPastCutoff || rows.length < 100) break;
        if (parsed.minId === null || page === 9) {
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
  if (isUgoira) {
    // Pixiv ugoira downloads are zip archives, not supported image/video assets.
    return { posts: [], reachedCutoff: false, idBig, userId };
  }
  const posts: Post[] = [];
  if (pageCount === 1) {
    const single = isRecord(raw.meta_single_page) ? raw.meta_single_page.original_image_url : undefined;
    const mediaUrl = safeMediaUrl("pixiv", single);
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
      const mediaUrl = safeMediaUrl("pixiv", urls?.original);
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
  let complete = true;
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
        complete = false;
        url = null;
      }
    }
    if (url) complete = false;
  }
  if (complete) pixivFollowedCache.set(refreshToken, { ids, expiresAt: Date.now() + 30 * 60_000 });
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

export type PublicationSite = "pixiv" | "danbooru" | "gelbooru";

/** Metadata only. Build endpoints from validated IDs, never fetch a stored source URL. */
export async function publicationLookup(settings: SyncSettings, signal: AbortSignal) {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, accounts] = await Promise.all([readNetworkSettings(dataDir), readSiteAccounts(dataDir)]);
  const creds = getGalleryDlCredentialsFromStore(accounts);
  const opts = { dataDir, settings, network, signal };
  const session = accounts.pixiv?.phpsessid;
  const token = creds.pixiv?.refreshToken;
  const appApi = !session && token && process.env.PIXIV_CLIENT_ID && process.env.PIXIV_CLIENT_SECRET && process.env.PIXIV_HASH_SECRET;
  return async (site: PublicationSite, ids: string[], artist?: string) => {
    const dates = new Map<string, number>();
    const failed = new Set<string>();
    const add = (id: unknown, date: unknown) => {
      if (typeof date !== "string" || !ids.includes(String(id))) return;
      const time = Date.parse(date);
      if (Number.isFinite(time)) dates.set(String(id), time);
    };
    const get = async (url: URL, headers: Headers) => {
      const { status, data } = await fetchJsonWithLimiter(url, headers, opts);
      if (status === 404) return null;
      if (status !== 200) throw new Error("Metadata HTTP " + status);
      return data;
    };
    const headers = new Headers({ Accept: "application/json", "User-Agent": "Raven/1.0" });
    if (site === "pixiv") {
      headers.set("Referer", "https://www.pixiv.net/");
      headers.set("User-Agent", "Mozilla/5.0");
      if (session) headers.set("Cookie", "PHPSESSID=" + session);
      if (artist && !appApi) {
        const url = new URL(`https://www.pixiv.net/ajax/user/${artist}/profile/illusts`);
        for (const id of ids) url.searchParams.append("ids[]", id);
        url.searchParams.set("work_category", "illustManga");
        url.searchParams.set("is_first_page", "0");
        const data = await get(url, headers);
        if (isRecord(data) && isRecord(data.body) && isRecord(data.body.works)) {
          for (const [id, work] of Object.entries(data.body.works)) {
            if (isRecord(work)) add(id, work.createDate);
          }
        }
      }
      const detail = async (id: string) => {
        if (appApi && token) {
          const auth = pixivAppHeaders((await getPixivAuthSession(token, dataDir, network, signal, settings)).token);
          const data = await get(new URL("https://app-api.pixiv.net/v1/illust/detail?illust_id=" + id), auth);
          if (isRecord(data) && isRecord(data.illust)) add(data.illust.id, data.illust.create_date);
        } else {
          const data = await get(new URL("https://www.pixiv.net/ajax/illust/" + id), headers);
          if (isRecord(data) && isRecord(data.body)) add(data.body.id, data.body.createDate);
        }
      };
      for (const id of ids) {
        if (dates.has(id)) continue;
        try {
          await detail(id);
        } catch {
          signal.throwIfAborted();
          failed.add(id);
        }
      }
    } else {
      const url = site === "danbooru" ? new URL("https://danbooru.donmai.us/posts.json") : buildGelbooruUrl("", creds);
      if (site === "danbooru") {
        url.searchParams.set("tags", "id:" + ids.join(","));
        url.searchParams.set("only", "id,created_at");
        url.searchParams.set("limit", String(ids.length));
        if (creds.danbooru) headers.set("Authorization", "Basic " +
          Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64"));
      } else {
        url.searchParams.set("id", ids[0]);
      }
      const data = await get(url, headers);
      const rows = isRecord(data) ? data.post : data;
      if (Array.isArray(rows)) for (const row of rows) {
        if (isRecord(row)) add(row.id, row.created_at);
      }
    }
    return { dates, failed };
  };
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
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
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

  const resume = pages?.cursor?.match(/^before:(\d+)$/);
  if (resume) {
    const before = BigInt(resume[1]);
    ids = ids.filter(id => BigInt(id) < before);
  } else if (pages?.cursor && /^\d+$/.test(pages.cursor)) {
    // Older persisted jobs used an array offset.
    ids = ids.slice(Number(pages.cursor));
  }
  if (ids.length === 0) return [];
  if (source.probeOnly) ids = ids.slice(0, 1);

  const collected: Post[] = [];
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
      if (typeof work.userProfileImageUrl === "string" || typeof work.profileImageUrl === "string") {
        rememberPixivAvatarUrl(user.userId, typeof work.userProfileImageUrl === "string" ? work.userProfileImageUrl : work.profileImageUrl);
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
        slotPosts[i] = [];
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
      const more = !reachedCutoff && !source.probeOnly && offset + 48 < ids.length;
      await pages.append(chunkPosts, more ? `before:${chunk.at(-1)}` : undefined);
    } else {
      collected.push(...chunkPosts);
      discovered?.(collected.length);
    }
  }
  return collected;
}

export function parsePixivUserTag(tag: string): { userId: string; type?: "illust" | "manga" } | null {
  if (/^\d+$/.test(tag)) return { userId: tag };
  const match = tag.match(/^https:\/\/(?:www\.)?pixiv\.net\/(?:en\/)?users\/(\d+)(?:\/(artworks|illustrations|manga))?\/?$/i);
  if (match) {
    const tab = match[2]?.toLowerCase();
    return {
      userId: match[1],
      type: tab === "manga" ? "manga" : tab === "illustrations" ? "illust" : undefined,
    };
  }
  const legacy = tag.match(/^https:\/\/(?:www\.)?pixiv\.net\/member(?:_illust)?\.php\?.*\bid=(\d+)/i);
  if (legacy) return { userId: legacy[1] };
  return null;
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
  const hasAppApiSecrets = Boolean(process.env.PIXIV_CLIENT_ID && process.env.PIXIV_CLIENT_SECRET && process.env.PIXIV_HASH_SECRET);
  if (!refreshToken || !hasAppApiSecrets) {
    const store = await readSiteAccounts(dataDir).catch(() => null);
    const phpsessid = store?.pixiv?.phpsessid;
    if (phpsessid) {
      return enumeratePixivWebAjax(user, source, phpsessid, dataDir, network, signal, settings, discovered, pages, knownPixivIds);
    }
    return null;
  }

  const accessToken = (await getPixivAuthSession(refreshToken, dataDir, network, signal, settings)).token;
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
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

async function gallery(args: string[], signal: AbortSignal, publicDanbooru = false, settings?: SyncSettings, discovered?: (count: number) => void, disableDanbooruAuth = false, dataDir = resolve(process.env.DATA_DIR ?? "data"), localSite?: SiteAccountKey | "public"): Promise<string> {
  const network = await readNetworkSettings(dataDir);
  const sizeArgs = args.includes("-D") ? ["--filesize-max", String(network.maxFileSizeBytes)] : [];
  const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" } as NodeJS.ProcessEnv;
  if (network.proxyMode !== "system") {
    for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  const target = args.at(-1);
  const parsed = target && URL.canParse(target) ? new URL(target) : undefined;
  const builtIn = parsed && gallerySiteForUrl(parsed);
  const isolated = args.includes("--config-ignore");
  const twitter = parsed?.hostname === "x.com" || parsed?.hostname === "twitter.com";
  const localPixiv = parsed?.hostname === "www.pixiv.net" && !isolated && existsSync(join(dataDir, "pixiv-gallery-dl.enabled"));
  let local = localSite ?? (localPixiv ? "pixiv" : undefined);
  if (!local && !isolated && builtIn && !disconnected(dataDir, builtIn)) {
    const sites = await configuredGallerySites(dataDir).catch(() => []);
    if (sites.some(site => site === builtIn)) local = builtIn;
  }
  const creds: GalleryDlCredentials = local ? {} : await getGalleryDlCredentials(dataDir);
  const selected = builtIn ? { generic: { [builtIn]: creds.generic?.[builtIn] } }
    : twitter ? { x: creds.x } : isolated && parsed?.hostname === "www.pixiv.net" ? { pixiv: creds.pixiv } : creds;
  const tempConfig = local ? null : await writeGalleryDlTempConfig(selected, disableDanbooruAuth);
  const configArgs = [
    ...(local ? [...localArgs, "run", local] : []),
    ...(local === "public" ? ["--cache-file", ":memory:"] : []),
    ...(builtIn || local || isolated || (twitter && creds.x) ? ["--config-ignore"] : []),
    ...(tempConfig ? ["--config", tempConfig.configPath] : []),
  ];
  try {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const proxies = await galleryProxies(dataDir, network);
        const warp = settings?.warp && args.includes("-D") && args.at(-1)?.startsWith("https://gelbooru.com/");
        const proxy = warp ? "socks5h://127.0.0.1:" + settings.warpPort
          : proxies.length ? proxies[settings?.rotate === false ? 0 : attempt % proxies.length] : undefined;
        if (proxy && !/^(https?|socks5h?):\/\/[^@\s]+$/.test(proxy)) throw new CreatorInputError("设备代理配置无效");
        const pending = exec(local ? galleryPython : galleryExecutable(), [...configArgs, ...(proxy ? ["--proxy", proxy] : []), "--no-input", "--no-colors", "--http-timeout", "30",
          "--retries", "0", "-o", "archive=null", ...sizeArgs, ...args.filter(arg => arg !== "--config-ignore")], {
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
          throw Object.assign(new CreatorInputError(classifyDownloadError(null, result.stderr).message), { stderr: result.stderr });
        }
        return result.stdout;
      } catch (error) {
        signal.throwIfAborted();
        if (isRecord(error) && error.code === "ENOENT") throw new Error("未找到 gallery-dl，请检查 PATH");
        const detail = isRecord(error) ? String(error.stderr ?? "") : "";
        // Invalid saved credentials can also reject public posts. Keep all other site settings intact.
        if (publicDanbooru && !disableDanbooruAuth && /\b401\b/.test(detail)) {
          return gallery(args, signal, false, settings, discovered, true, dataDir, local);
        }
        if (attempt < (settings?.retries ?? 2) && /\b(?:429|5\d\d)\b|timed? ?out|reset by peer|10054/i.test(detail)) {
          await delay((detail.includes("429") ? 10000 : 1500) * (attempt + 1), undefined, { signal });
          continue;
        }
        if (error instanceof CreatorInputError) throw error;
        // Never expose command arguments, cookies or raw extractor diagnostics to a browser.
        throw new Error(classifyDownloadError(null, detail || (isRecord(error) ? String(error.code ?? "") : "")).message);
      }
    }
  } finally {
    if (tempConfig) await rm(tempConfig.dir, { recursive: true, force: true });
  }
}

/** Only private feeds can establish login. Empty feeds are inconclusive. */
export async function verifyGalleryAccount(site: "pixiv" | "x" | "instagram" | "bluesky", dataDir: string) {
  const targets = {
    pixiv: "https://www.pixiv.net/bookmark_new_illust.php",
    x: "https://x.com/home/following",
    instagram: "https://www.instagram.com/your_instagram_activity/saved/",
    bluesky: "https://bsky.app/saved",
  };
  const result = await gallery(["--config-ignore", "--cache-file", ":memory:", "--range", "1",
    "--child-range", "1", "--print", "verified {category}", targets[site]],
    AbortSignal.timeout(35_000), false, undefined, undefined, false, dataDir);
  if (!result.split(/\r?\n/).some(line => line.trim() === "verified " + (site === "x" ? "twitter" : site))) throw new Error("校验未完成，私人频道没有返回可核对的媒体");
}

/** Downloads one public URL into an isolated temporary directory for site capability checks. */
export async function verifyGalleryDlDownload(url: string, signal: AbortSignal = AbortSignal.timeout(90_000),
  local?: { site: SiteAccountKey; dataDir: string; connected: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "raven-site-check-"));
  try {
    const site = local && local.connected && !disconnected(local.dataDir, local.site) ? local.site : "public";
    await gallery(["--no-postprocessors", "--range", "1", "--child-range", "1", "-D", dir, "-f", "original", url],
      signal, false, undefined, undefined, false, local?.dataDir, local ? site : undefined);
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
    const type = await fileTypeFromFile(file);
    if (!type || !/^(image|video)\//.test(type.mime)) throw new Error("下载内容不是支持的图片或视频");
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
  const rawImage = decodeHtmlEntities(match?.[1] ?? match?.[2] ?? "").replace(/\\u0026/g, "&");
  const imageUrl = rawImage && safeHttpsPostUrl(new URL(rawImage, page.url || pageUrl).href);
  if (!imageUrl) throw new Error("公开页面没有有效的 og:image");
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
    const staged = await stageImage(image, 20 * 1024 * 1024);
    try {
      const type = await fileTypeFromFile(staged.path);
      if (!type?.mime.startsWith("image/")) throw new Error("公开页面的 og:image 不是有效图片");
      return { ok: true, file: new URL(imageUrl).pathname.split("/").pop() || "og-image", bytes: (await stat(staged.path)).size };
    } finally {
      await staged.cleanup();
    }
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

const IMAGE_MEDIA_EXTS = new Set(["jpg", "png", "apng", "gif", "webp", "avif", "bmp"]);
async function detectDownloadedMedia(head: Buffer, size: number) {
  const type = await fileTypeFromBuffer(head);
  return type?.ext === "bmp" && !bitmapDimensions(head, size) ? undefined : type;
}
const ALLOWED_MEDIA_EXTS = new Set([...IMAGE_MEDIA_EXTS, "mp4", "webm"]);
const MAGIC_SAMPLE_BYTES = 4100;

function allowedExtsForPost(post: Post, settings?: SyncSettings): Set<string> {
  if (isVideoGatedProvider(post.provider) && !settings?.includeVideos) return IMAGE_MEDIA_EXTS;
  return ALLOWED_MEDIA_EXTS;
}

function normalizeHttpsCdnUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("//")) return "https:" + trimmed;
  if (trimmed.startsWith("http://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase().endsWith(".hdslb.com")) {
        parsed.protocol = "https:";
        return parsed.href;
      }
    } catch { /* keep as-is */ }
  }
  return trimmed;
}

function safeHttpsPostUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || isPrivateOrLocalHost(parsed.hostname)) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseListField(raw: string | undefined): string[] {
  if (!raw || raw === "None" || raw === "()") return [];
  return raw
    .replace(/^[[(]|[\])]$/g, "")
    .split(/['"]?\s*,\s*['"]?/)
    .map((t) => t.replace(/^['"\s]+|['"\s]+$/g, ""))
    .filter(Boolean);
}

export function parseXPosts(
  output: string,
  handle: string,
  allowVideos: boolean,
  afterId: bigint | null = null,
): Post[] {
  const isNumericUser = handle.startsWith("i/user/");
  const posts: Post[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 11) continue;
    const [tweetId, rawNum, rawCount, rawType, rawExt, rawDate, rawTags, rawFlags, rawRetweetId, rawQuoteId, rawUrl] = parts;
    if (!/^\d+$/.test(tweetId)) continue;
    if (rawRetweetId && rawRetweetId !== "None" && rawRetweetId !== "0") continue;
    // Skip quoted-tweet media rows leaked from quote expansion (quote_id is quoted_by_id_str).
    if (rawQuoteId && rawQuoteId !== "None" && rawQuoteId !== "0") continue;
    const type = (rawType ?? "").trim().toLowerCase();
    const ext = (rawExt ?? "").trim().toLowerCase();
    const isVideo = type === "video" || type === "animated_gif" || ext === "mp4" || ext === "webm";
    if (type !== "photo" && !isVideo) continue;
    if (isVideo && !allowVideos) continue;
    if (afterId !== null && BigInt(tweetId) <= afterId) continue;
    const num = /^\d+$/.test(rawNum) && Number(rawNum) >= 1 ? Number(rawNum) : 1;
    const count = /^\d+$/.test(rawCount) && Number(rawCount) >= 1 ? Number(rawCount) : 1;
    const page = num - 1;
    const key = `x:${tweetId}:p${page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const mediaUrl = safeMediaUrl("x", rawUrl);
    const createdAt = rawDate && rawDate !== "None" && Number.isFinite(Date.parse(rawDate))
      ? new Date(Date.parse(rawDate)).toISOString()
      : undefined;
    const flags = parseListField(rawFlags).map((f) => f.toLowerCase());
    const rating = flags.some((f) => f.includes("adult") || f.includes("nudity") || f.includes("sensitive")) ? "explicit" : "general";
    posts.push({
      provider: "x",
      id: tweetId,
      page,
      pages: count,
      md5: "",
      rating,
      tags: parseListField(rawTags),
      ...(mediaUrl ? { mediaUrl } : {}),
      mediaKind: isVideo ? "video" : "image",
      postUrl: `https://x.com/${isNumericUser ? "i/web" : handle}/status/${tweetId}`,
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return posts;
}

export async function enumerateX(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
): Promise<Post[]> {
  const normalized = normalizeProviderSource("x", source.tag);
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const localX = await usesLocalX(dataDir);
  const url = new URL(normalized);
  const handle = url.pathname.replace(/^\//, "").replace(/\/$/, "");
  const galleryHandle = handle.startsWith("i/user/") ? "id:" + handle.slice("i/user/".length) : handle;
  const allowVideos = Boolean(settings?.includeVideos);
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const printFmt = "{tweet_id}\t{num}\t{count}\t{type}\t{extension}\t{date}\t{hashtags}\t{sensitive_flags}\t{retweet_id}\t{quote_id}\t{_url}";

  const runStream = async (filter: "photo" | "video"): Promise<Post[]> => {
    const args = [
      "--sleep-request", "0.5",
      "-o", "extractor.twitter.retweets=false",
      "-o", "extractor.twitter.quoted=false",
      "-o", "extractor.twitter.cards=false",
      "-o", "extractor.twitter.previews=false",
      "-o", "extractor.twitter.articles=false",
      "-o", "extractor.twitter.pinned=false",
      "-o", `extractor.twitter.videos=${filter === "video" ? "true" : "false"}`,
      "-o", "metadata-url=_url",
      "--print", printFmt,
      ...(source.probeOnly ? ["--range", "1"] : []),
      ...dateArgs(source.after),
      `https://x.com/${galleryHandle}/media?filter=${filter}`,
    ];
    const output = await gallery(args, signal, false, settings, discovered, false, dataDir, localX ? "x" : undefined);
    return parseXPosts(output, handle, filter === "video" ? allowVideos : false, afterId);
  };

  const photos = await runStream("photo");
  if (!allowVideos || source.probeOnly) return photos;
  const videos = await runStream("video");
  const merged = new Map<string, Post>();
  for (const post of [...photos, ...videos]) merged.set(postKey(post), post);
  return [...merged.values()];
}

export async function enumerateMisskeyNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const normalized = normalizeProviderSource("misskey", source.tag);
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase();
  const origin = `https://${host}`;
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const auth = creds.generic?.misskey;
  const token = auth?.domain === host ? auth.credential.trim() : undefined;
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Raven/1.0",
  });
  const callApi = async (endpoint: string, body: Record<string, unknown>) => {
    const payload = token ? { ...body, i: token } : body;
    const { response, release } = await syncHttpFetch(
      new URL(`${origin}/api${endpoint}`),
      { method: "POST", headers, body: JSON.stringify(payload), redirect: "error", signal },
      { dataDir, kind: "api", settings, network, timeoutMs: 20_000, allowStatuses: [400, 401, 403, 404] },
    );
    try {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Misskey 请求失败（HTTP ${response.status}）`);
      }
      return await response.json();
    } finally {
      release();
    }
  };

  let userId = "";
  const idMatch = parsed.pathname.match(/^\/users\/([^/?#]+)$/);
  const userMatch = parsed.pathname.match(/^\/@([^/?#]+)$/);
  if (idMatch) {
    userId = decodeURIComponent(idMatch[1]);
  } else if (userMatch) {
    const profile = await callApi("/users/show", { username: decodeURIComponent(userMatch[1]), host: null });
    if (!isRecord(profile) || typeof profile.id !== "string" || !profile.id) {
      throw new Error("未找到 Misskey 创作者");
    }
    userId = profile.id;
  } else {
    throw new CreatorInputError("无效的 Misskey 创作者主页地址");
  }

  const allowVideos = Boolean(settings?.includeVideos);
  const cutoffMs = source.after ? Date.parse(source.after) - 86_400_000 : null;
  const collected: Post[] = [];
  let untilId: string | undefined = pages?.cursor;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const body: Record<string, unknown> = {
      userId,
      withRenotes: false,
      withChannelNotes: false,
      withFiles: true,
      limit: 100,
      ...(untilId ? { untilId } : {}),
      ...(cutoffMs !== null && Number.isFinite(cutoffMs) ? { sinceDate: cutoffMs } : {}),
    };
    const data = await callApi("/users/notes", body);
    if (!Array.isArray(data)) throw new Error("Misskey 返回了无效数据");
    if (data.length === 0) break;

    const pagePosts: Post[] = [];
    let reachedCutoff = false;
    let lastId: string | undefined;

    for (const rawNote of data) {
      if (!isRecord(rawNote)) continue;
      const noteId = typeof rawNote.id === "string" ? rawNote.id : "";
      if (!noteId) continue;
      lastId = noteId;
      // Only creator's own notes; never include renotes or reply parent files.
      if (rawNote.userId !== userId) continue;
      const files = Array.isArray(rawNote.files) ? rawNote.files : [];
      if (rawNote.renoteId && files.length === 0) continue;
      const createdAt = typeof rawNote.createdAt === "string" ? rawNote.createdAt : undefined;
      if (cutoffMs !== null && Number.isFinite(cutoffMs) && createdAt) {
        const ts = Date.parse(createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          reachedCutoff = true;
          continue;
        }
      }
      const tags = Array.isArray(rawNote.tags)
        ? rawNote.tags.filter((t): t is string => typeof t === "string" && t.length > 0)
        : [];
      let fileIdx = 0;
      for (const file of files) {
        if (!isRecord(file)) continue;
        const mime = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
        const isImage = /^image\/(jpeg|jpg|png|gif|webp|avif)$/.test(mime);
        const isVideo = /^video\/(mp4|webm)$/.test(mime);
        if (!isImage && (!isVideo || !allowVideos)) continue;
        const mediaUrl = safeMediaUrl("misskey", file.url, normalized);
        if (!mediaUrl) continue;
        const idx = fileIdx++;
        pagePosts.push({
          provider: "misskey",
          id: `${host}:${noteId}`,
          page: idx,
          md5: "",
          rating: file.isSensitive === true || Boolean(rawNote.cw) ? "explicit" : "general",
          tags,
          mediaUrl,
          mediaKind: isVideo ? "video" : "image",
          postUrl: `${origin}/notes/${encodeURIComponent(noteId)}`,
          ...(createdAt ? { createdAt } : {}),
        });
      }
    }

    if (!pages) {
      collected.push(...pagePosts);
      discovered?.(collected.length);
    }
    if (source.probeOnly || reachedCutoff || data.length < 100 || !lastId || lastId === untilId) {
      await pages?.append(pagePosts);
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    untilId = lastId;
    await pages?.append(pagePosts, untilId);
  }
  if (truncated) {
    throw new Error("Misskey 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

export async function enumerateMastodonNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const normalized = normalizeProviderSource("mastodon", source.tag);
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase();
  const origin = `https://${host}`;
  const userMatch = parsed.pathname.match(/^\/@([^/?#]+)$/);
  if (!userMatch) throw new CreatorInputError("无效的 Mastodon 创作者主页地址");
  const username = decodeURIComponent(userMatch[1]);

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const auth = creds.generic?.mastodon;
  const token = auth?.domain === host ? auth.credential.trim() : undefined;
  const headers = new Headers({
    Accept: "application/json",
    "User-Agent": "Raven/1.0",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });

  let accountId = "";
  const lookupUrl = new URL(`${origin}/api/v1/accounts/lookup`);
  lookupUrl.searchParams.set("acct", username);
  const lookupRes = await fetchJsonWithLimiter(lookupUrl, headers, { dataDir, settings, network, signal });
  if (lookupRes.status >= 200 && lookupRes.status < 300 && isRecord(lookupRes.data) && lookupRes.data.id !== undefined) {
    accountId = String(lookupRes.data.id);
  } else if (lookupRes.status === 404 || lookupRes.status === 401 || lookupRes.status === 410) {
    const searchUrl = new URL(`${origin}/api/v2/search`);
    searchUrl.searchParams.set("q", `@${username}@${host}`);
    searchUrl.searchParams.set("type", "accounts");
    searchUrl.searchParams.set("limit", "5");
    const searchRes = await fetchJsonWithLimiter(searchUrl, headers, { dataDir, settings, network, signal });
    if (searchRes.status >= 200 && searchRes.status < 300 && isRecord(searchRes.data) && Array.isArray(searchRes.data.accounts)) {
      const hit = searchRes.data.accounts.find((acc) => {
        if (!isRecord(acc)) return false;
        const acct = typeof acc.acct === "string" ? acc.acct.toLowerCase() : "";
        const un = typeof acc.username === "string" ? acc.username.toLowerCase() : "";
        return un === username.toLowerCase() || acct === username.toLowerCase() || acct === `${username.toLowerCase()}@${host}`;
      });
      if (hit && isRecord(hit) && hit.id !== undefined) accountId = String(hit.id);
    }
    if (!accountId) {
      if (lookupRes.status === 401) throw new Error("Mastodon 实例需要访问令牌（HTTP 401）");
      throw new Error(`未找到 Mastodon 创作者（HTTP ${lookupRes.status}）`);
    }
  } else {
    throw new Error(`Mastodon 请求失败（HTTP ${lookupRes.status}）`);
  }

  const allowVideos = Boolean(settings?.includeVideos);
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const collected: Post[] = [];
  let maxId: string | undefined = pages?.cursor;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const statusesUrl = new URL(`${origin}/api/v1/accounts/${encodeURIComponent(accountId)}/statuses`);
    statusesUrl.searchParams.set("only_media", "true");
    statusesUrl.searchParams.set("exclude_reblogs", "true");
    statusesUrl.searchParams.set("limit", "40");
    if (maxId) statusesUrl.searchParams.set("max_id", maxId);
    const res = await fetchJsonWithLimiter(statusesUrl, headers, { dataDir, settings, network, signal });
    if (res.status === 401 || res.status === 403) throw new Error(`Mastodon 访问被拒（HTTP ${res.status}）`);
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new Error(`Mastodon 请求失败（HTTP ${res.status}）`);
    }
    if (res.data.length === 0) break;

    const pagePosts: Post[] = [];
    let reachedCutoff = false;
    let lastId: string | undefined;

    for (const rawStatus of res.data) {
      if (!isRecord(rawStatus)) continue;
      const statusId = rawStatus.id !== undefined ? String(rawStatus.id) : "";
      if (!statusId) continue;
      lastId = statusId;
      if (rawStatus.reblog) continue;
      if (isRecord(rawStatus.account) && rawStatus.account.id !== undefined && String(rawStatus.account.id) !== accountId) {
        continue;
      }
      const isPinned = rawStatus.pinned === true;
      if (!isPinned && afterId !== null && /^\d+$/.test(statusId) && BigInt(statusId) <= afterId) {
        reachedCutoff = true;
        continue;
      }
      const createdAt = typeof rawStatus.created_at === "string" ? rawStatus.created_at : undefined;
      if (!isPinned && cutoffMs !== null && Number.isFinite(cutoffMs) && createdAt) {
        const ts = Date.parse(createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          reachedCutoff = true;
          continue;
        }
      }
      const attachments = Array.isArray(rawStatus.media_attachments) ? rawStatus.media_attachments : [];
      const tags = Array.isArray(rawStatus.tags)
        ? rawStatus.tags.flatMap((t) => (isRecord(t) && typeof t.name === "string" && t.name ? [t.name] : []))
        : [];
      const statusPostUrl = safeHttpsPostUrl(rawStatus.url) ?? `${origin}/@${encodeURIComponent(username)}/${encodeURIComponent(statusId)}`;
      let idx = 0;
      for (const att of attachments) {
        if (!isRecord(att)) continue;
        const type = typeof att.type === "string" ? att.type.toLowerCase() : "";
        const isImage = type === "image";
        const isVideo = type === "video" || type === "gifv";
        if (!isImage && (!isVideo || !allowVideos)) continue;
        const mediaUrl = safeMediaUrl("mastodon", att.url, normalized);
        if (!mediaUrl) continue;
        pagePosts.push({
          provider: "mastodon",
          id: `${host}:${statusId}`,
          page: idx++,
          md5: "",
          rating: rawStatus.sensitive === true ? "explicit" : "general",
          tags,
          mediaUrl,
          mediaKind: isVideo ? "video" : "image",
          postUrl: statusPostUrl,
          ...(createdAt ? { createdAt } : {}),
        });
      }
    }

    if (!pages) {
      collected.push(...pagePosts);
      discovered?.(collected.length);
    }
    if (source.probeOnly || reachedCutoff || res.data.length < 40 || !lastId || lastId === maxId) {
      await pages?.append(pagePosts);
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    maxId = lastId;
    await pages?.append(pagePosts, maxId);
  }
  if (truncated) {
    throw new Error("Mastodon 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

export async function enumerateBlueskyNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const normalized = normalizeProviderSource("bluesky", source.tag);
  const parsed = new URL(normalized);
  const actorMatch = parsed.pathname.match(/^\/profile\/([^/?#]+)$/);
  if (!actorMatch) throw new CreatorInputError("无效的 Bluesky 创作者主页地址");
  const actor = decodeURIComponent(actorMatch[1]);

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const network = await readNetworkSettings(dataDir);
  const headers = new Headers({ Accept: "application/json", "User-Agent": "Raven/1.0" });

  const profileUrl = new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile");
  profileUrl.searchParams.set("actor", actor);
  const profileRes = await fetchJsonWithLimiter(profileUrl, headers, { dataDir, settings, network, signal });
  if (profileRes.status === 400 || profileRes.status === 404) {
    throw new Error("Bluesky 创作者不存在");
  }
  if (profileRes.status < 200 || profileRes.status >= 300 || !isRecord(profileRes.data) || typeof profileRes.data.did !== "string") {
    throw new Error(`Bluesky 请求失败（HTTP ${profileRes.status}）`);
  }
  const did = profileRes.data.did;
  const handle = typeof profileRes.data.handle === "string" && profileRes.data.handle ? profileRes.data.handle : actor;

  let cachedPds: string | null = null;
  const resolvePds = async (): Promise<string> => {
    if (cachedPds) return cachedPds;
    try {
      const docUrl = did.startsWith("did:web:")
        ? new URL(`https://${did.slice("did:web:".length)}/.well-known/did.json`)
        : new URL(`https://plc.directory/${encodeURIComponent(did)}`);
      if (!safeHttpsPostUrl(docUrl.href) || ipaddr.isValid(docUrl.hostname)) throw new Error("无效的 DID 文档地址");
      const docRes = await fetchJsonWithLimiter(docUrl, headers, { dataDir, settings, network, signal });
      if (docRes.status >= 200 && docRes.status < 300 && isRecord(docRes.data) && Array.isArray(docRes.data.service)) {
        const svc = docRes.data.service.find(
          (entry) => isRecord(entry) && entry.type === "AtprotoPersonalDataServer" && typeof entry.serviceEndpoint === "string",
        );
        if (svc && isRecord(svc) && typeof svc.serviceEndpoint === "string") {
          const ep = new URL(svc.serviceEndpoint);
          if (ep.protocol === "https:" && !ep.port && !ep.username && !ep.password && !isPrivateOrLocalHost(ep.hostname) && !ipaddr.isValid(ep.hostname)) {
            cachedPds = ep.origin;
            return cachedPds;
          }
        }
      }
    } catch {
      signal.throwIfAborted();
    }
    cachedPds = "https://bsky.social";
    return cachedPds;
  };

  const allowVideos = Boolean(settings?.includeVideos);
  const cutoffMs = source.after ? Date.parse(source.after) - 86_400_000 : null;
  const collected: Post[] = [];
  let cursor: string | undefined = pages?.cursor;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const feedUrl = new URL("https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed");
    feedUrl.searchParams.set("actor", did);
    feedUrl.searchParams.set("filter", "posts_with_media");
    feedUrl.searchParams.set("limit", "100");
    if (cursor) feedUrl.searchParams.set("cursor", cursor);
    const res = await fetchJsonWithLimiter(feedUrl, headers, { dataDir, settings, network, signal });
    if (res.status < 200 || res.status >= 300 || !isRecord(res.data) || !Array.isArray(res.data.feed)) {
      throw new Error(`Bluesky 请求失败（HTTP ${res.status}）`);
    }
    const feed = res.data.feed;
    if (feed.length === 0) break;

    const pagePosts: Post[] = [];
    let reachedCutoff = false;
    for (const item of feed) {
      if (!isRecord(item) || !isRecord(item.post)) continue;
      // Skip reposts; only allow pinned posts from the creator.
      const reasonType = isRecord(item.reason) && typeof item.reason.$type === "string" ? item.reason.$type : "";
      if (reasonType && reasonType !== "app.bsky.feed.defs#reasonPin") continue;
      const isPinned = reasonType === "app.bsky.feed.defs#reasonPin";
      const post = item.post;
      if (!isRecord(post.author) || post.author.did !== did) continue;
      const record = isRecord(post.record) ? post.record : null;
      const createdAt = typeof record?.createdAt === "string"
        ? record.createdAt
        : typeof post.indexedAt === "string"
          ? post.indexedAt
          : undefined;
      if (!isPinned && cutoffMs !== null && Number.isFinite(cutoffMs) && createdAt) {
        const ts = Date.parse(createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          reachedCutoff = true;
          continue;
        }
      }
      const uri = typeof post.uri === "string" ? post.uri : "";
      const rkey = uri.split("/").pop() ?? "";
      if (!rkey) continue;

      const labels = Array.isArray(post.labels)
        ? post.labels.flatMap((l) => (isRecord(l) && typeof l.val === "string" ? [l.val.toLowerCase()] : []))
        : [];
      const rating = labels.some((l) => l === "porn" || l === "sexual" || l === "nudity" || l === "graphic-media") ? "explicit" : "general";
      const tags: string[] = [];
      if (record && Array.isArray(record.facets)) {
        for (const facet of record.facets) {
          if (!isRecord(facet) || !Array.isArray(facet.features)) continue;
          for (const feature of facet.features) {
            if (isRecord(feature) && typeof feature.tag === "string" && feature.tag) tags.push(feature.tag);
          }
        }
      }

      // Inspect only the creator's own media embed; never quoted record or external link card.
      const rawViewEmbed = isRecord(post.embed) ? post.embed : null;
      const viewEmbed = rawViewEmbed && isRecord(rawViewEmbed.media) ? rawViewEmbed.media : rawViewEmbed;
      const rawRecordEmbed = record && isRecord(record.embed) ? record.embed : null;
      const recordEmbed = rawRecordEmbed && isRecord(rawRecordEmbed.media) ? rawRecordEmbed.media : rawRecordEmbed;
      const postPageUrl = `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`;

      const viewImages = viewEmbed && Array.isArray(viewEmbed.images) ? viewEmbed.images : [];
      const recImages = recordEmbed && Array.isArray(recordEmbed.images) ? recordEmbed.images : [];
      let idx = 0;
      for (let i = 0; i < viewImages.length; i++) {
        const img = viewImages[i];
        if (!isRecord(img)) continue;
        const fullsize = safeMediaUrl("bluesky", img.fullsize);
        const recImg = isRecord(recImages[i]) ? recImages[i] : null;
        const blob = recImg && isRecord(recImg.image) ? recImg.image : null;
        const mimeType = typeof blob?.mimeType === "string" ? blob.mimeType.toLowerCase() : "";
        const ref = blob && isRecord(blob.ref) ? blob.ref : null;
        const cid = typeof ref?.$link === "string" ? ref.$link : "";
        let mediaUrl = fullsize;
        let fallbackMediaUrl: string | undefined;
        if (cid && mimeType === "image/gif") {
          const pds = await resolvePds();
          const blobUrl = safeMediaUrl("bluesky", `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`, pds);
          if (blobUrl) {
            mediaUrl = blobUrl;
            fallbackMediaUrl = fullsize;
          }
        } else if (cid) {
          const pds = await resolvePds();
          fallbackMediaUrl = safeMediaUrl("bluesky", `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`, pds);
        }
        if (!mediaUrl) continue;
        pagePosts.push({
          provider: "bluesky",
          id: `${did}:${rkey}`,
          page: idx++,
          md5: "",
          rating,
          tags,
          mediaUrl,
          ...(fallbackMediaUrl ? { fallbackMediaUrl } : {}),
          mediaKind: "image",
          postUrl: postPageUrl,
          ...(createdAt ? { createdAt } : {}),
        });
      }

      const viewType = viewEmbed && typeof viewEmbed.$type === "string" ? viewEmbed.$type : "";
      const hasVideo = viewType.includes("app.bsky.embed.video") || Boolean(recordEmbed && isRecord(recordEmbed.video));
      if (hasVideo && allowVideos) {
        const recVideo = recordEmbed && isRecord(recordEmbed.video) ? recordEmbed.video : null;
        const ref = recVideo && isRecord(recVideo.ref) ? recVideo.ref : null;
        const cid = typeof ref?.$link === "string"
          ? ref.$link
          : typeof viewEmbed?.cid === "string"
            ? viewEmbed.cid
            : "";
        if (cid) {
          const pds = await resolvePds();
          const videoUrl = safeMediaUrl("bluesky", `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`, pds);
          if (videoUrl) {
            pagePosts.push({
              provider: "bluesky",
              id: `${did}:${rkey}`,
              page: idx++,
              md5: "",
              rating,
              tags,
              mediaUrl: videoUrl,
              mediaKind: "video",
              postUrl: postPageUrl,
              ...(createdAt ? { createdAt } : {}),
            });
          }
        }
      }
    }

    if (!pages) {
      collected.push(...pagePosts);
      discovered?.(collected.length);
    }
    const nextCursor = typeof res.data.cursor === "string" && res.data.cursor ? res.data.cursor : undefined;
    if (source.probeOnly || reachedCutoff || !nextCursor || nextCursor === cursor) {
      await pages?.append(pagePosts);
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    cursor = nextCursor;
    await pages?.append(pagePosts, cursor);
  }
  if (truncated) {
    throw new Error("Bluesky 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

const BILIBILI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

let bilibiliWbiCache: { mixinKey: string; expiresAt: number } | null = null;
let bilibiliSpiCache: { buvid3: string; buvid4: string; expiresAt: number } | null = null;

export function clearBilibiliWbiCache(): void {
  bilibiliWbiCache = null;
  bilibiliSpiCache = null;
}

function isNetscapeCookies(value: string) {
  return value.split(/\r?\n/).some(line => line.split("\t").length >= 7);
}

export function parseBilibiliCookieHeader(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isNetscapeCookies(trimmed)) {
    const pairs: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
      const fields = line.replace(/^#HttpOnly_/, "").split("\t");
      if (fields.length !== 7) continue;
      const domain = fields[0].toLowerCase().replace(/^\./, "");
      if (domain !== "bilibili.com" && !domain.endsWith(".bilibili.com")) continue;
      const name = fields[5].trim();
      const val = fields[6].trim();
      if (name && val) pairs.push(`${name}=${val}`);
    }
    return pairs.join("; ");
  }
  return trimmed.replace(/[\r\n]+/g, "; ");
}

function signBilibiliWbi(params: Record<string, string>, mixinKey: string): Record<string, string> {
  const wts = String(Math.round(Date.now() / 1000));
  const merged: Record<string, string> = { ...params, wts };
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const val = merged[key].replace(/[!'()*]/g, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(val)}`;
    })
    .join("&");
  const w_rid = createHash("md5").update(query + mixinKey).digest("hex");
  return { ...merged, w_rid };
}

function buildNetscapeCookies(raw: string, domain: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isNetscapeCookies(trimmed)) {
    return trimmed.startsWith("# Netscape") ? trimmed : `# Netscape HTTP Cookie File\n${trimmed}\n`;
  }
  const expiry = Math.floor(Date.now() / 1000) + 86_400 * 30;
  const lines = ["# Netscape HTTP Cookie File"];
  for (const part of trimmed.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name && val && !/[\r\n\t]/.test(name + val)) lines.push(`.${domain}\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${val}`);
  }
  return lines.length > 1 ? lines.join("\n") + "\n" : null;
}

export async function enumerateBilibiliNative(
  source: Source,
  signal: AbortSignal,
  settings?: SyncSettings,
  discovered?: (count: number) => void,
  pages?: ScanPages,
): Promise<Post[]> {
  const normalized = normalizeProviderSource("bilibili", source.tag);
  const midMatch = new URL(normalized).pathname.match(/^\/(\d+)$/);
  if (!midMatch) throw new CreatorInputError("无效的 Bilibili 创作者主页地址");
  const mid = midMatch[1];

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
  ]);
  const rawCred = creds.generic?.bilibili?.credential ?? "";
  let cookieHeader = parseBilibiliCookieHeader(rawCred);
  const baseHeaders = new Headers({
    Accept: "application/json",
    Referer: `https://space.bilibili.com/${mid}/dynamic`,
    Origin: "https://space.bilibili.com",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  if (cookieHeader) baseHeaders.set("Cookie", cookieHeader);

  if (!/buvid3=/i.test(cookieHeader)) {
    if (!bilibiliSpiCache || bilibiliSpiCache.expiresAt <= Date.now()) {
      try {
        const spiRes = await fetchJsonWithLimiter(
          new URL("https://api.bilibili.com/x/frontend/finger/spi"),
          baseHeaders,
          { dataDir, settings, network, signal },
        );
        if (spiRes.status >= 200 && spiRes.status < 300 && isRecord(spiRes.data) && isRecord(spiRes.data.data)) {
          const b3 = typeof spiRes.data.data.b_3 === "string" ? spiRes.data.data.b_3 : "";
          const b4 = typeof spiRes.data.data.b_4 === "string" ? spiRes.data.data.b_4 : "";
          if (b3) bilibiliSpiCache = { buvid3: b3, buvid4: b4, expiresAt: Date.now() + 60 * 60_000 };
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    if (bilibiliSpiCache) {
      const spi = `buvid3=${bilibiliSpiCache.buvid3}${bilibiliSpiCache.buvid4 ? `; buvid4=${bilibiliSpiCache.buvid4}` : ""}`;
      cookieHeader = cookieHeader ? `${cookieHeader}; ${spi}` : spi;
      baseHeaders.set("Cookie", cookieHeader);
    }
  }

  let mixinKey = "";
  if (bilibiliWbiCache && bilibiliWbiCache.expiresAt > Date.now()) {
    mixinKey = bilibiliWbiCache.mixinKey;
  } else {
    try {
      const navRes = await fetchJsonWithLimiter(
        new URL("https://api.bilibili.com/x/web-interface/nav"),
        baseHeaders,
        { dataDir, settings, network, signal },
      );
      if (navRes.status >= 200 && navRes.status < 300 && isRecord(navRes.data) && isRecord(navRes.data.data) && isRecord(navRes.data.data.wbi_img)) {
        const imgUrl = String(navRes.data.data.wbi_img.img_url ?? "");
        const subUrl = String(navRes.data.data.wbi_img.sub_url ?? "");
        const imgKey = imgUrl.split("/").pop()?.split(".")[0] ?? "";
        const subKey = subUrl.split("/").pop()?.split(".")[0] ?? "";
        if (imgKey && subKey) {
          const raw = imgKey + subKey;
          mixinKey = BILIBILI_MIXIN_KEY_ENC_TAB.map((i) => raw[i] ?? "").join("").slice(0, 32);
          bilibiliWbiCache = { mixinKey, expiresAt: Date.now() + 60 * 60_000 };
        }
      }
    } catch {
      signal.throwIfAborted();
    }
  }

  const allowVideos = Boolean(settings?.includeVideos);
  const afterId = source.afterId && /^\d+$/.test(source.afterId) ? BigInt(source.afterId) : null;
  const cutoffMs = afterId === null && source.after ? Date.parse(source.after) - 86_400_000 : null;
  const collected: Post[] = [];
  let opus = pages?.cursor?.startsWith("opus:") ?? false;
  let offset = opus ? pages?.cursor?.slice(5) : pages?.cursor;
  let truncated = false;

  for (let page = pages?.page ?? 0; page < MAX_ENUMERATE_PAGES; page++) {
    signal.throwIfAborted();
    const rawParams: Record<string, string> = {
      host_mid: mid,
      features: "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote",
      ...(offset ? { offset } : {}),
    };
    const signedParams = mixinKey ? signBilibiliWbi(rawParams, mixinKey) : rawParams;
    const feedUrl = new URL("https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space");
    for (const [k, v] of Object.entries(signedParams)) feedUrl.searchParams.set(k, v);
    const res = opus ? null : await fetchJsonWithLimiter(feedUrl, baseHeaders, { dataDir, settings, network, signal });
    if (res && (res.status < 200 || res.status >= 300 || !isRecord(res.data))) {
      throw new Error(`Bilibili 请求失败（HTTP ${res.status}）`);
    }
    const code = res && isRecord(res.data) && typeof res.data.code === "number" ? res.data.code : -1;
    if (!res || code === -352 || code === -401 || code === -101) {
      if (!allowVideos && (page === 0 || opus)) {
        const opusUrl = new URL("https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/feed/space");
        opusUrl.searchParams.set("host_mid", mid);
        if (offset) opusUrl.searchParams.set("offset", offset);
        const opusRes = await fetchJsonWithLimiter(opusUrl, baseHeaders, { dataDir, settings, network, signal });
        if (opusRes.status >= 200 && opusRes.status < 300 && isRecord(opusRes.data) && opusRes.data.code === 0 && isRecord(opusRes.data.data) && Array.isArray(opusRes.data.data.items)) {
          const opusPosts: Post[] = [];
          for (const item of opusRes.data.data.items) {
            if (!isRecord(item)) continue;
            const opusId = String(item.opus_id ?? "");
            if (!/^\d+$/.test(opusId)) continue;
            if (afterId !== null && BigInt(opusId) <= afterId) continue;
            const published = Number(item.pub_ts ?? item.pubdate ?? item.ctime) * 1000;
            const createdAt = published > 0 && published <= 8.64e15 ? new Date(published).toISOString() : undefined;
            if (cutoffMs !== null && createdAt && published < cutoffMs) continue;
            const cover = isRecord(item.cover) ? normalizeHttpsCdnUrl(item.cover.url) : "";
            const mediaUrl = safeMediaUrl("bilibili", cover);
            if (!mediaUrl) continue;
            opusPosts.push({
              provider: "bilibili",
              id: opusId,
              ...(createdAt ? { createdAt } : {}),
              page: 0,
              md5: "",
              rating: "general",
              tags: [],
              mediaUrl,
              referer: "https://www.bilibili.com/",
              mediaKind: "image",
              postUrl: `https://www.bilibili.com/opus/${opusId}`,
            });
            if (source.probeOnly) break;
          }
          const next = opusRes.data.data.offset;
          const more = !source.probeOnly && opusRes.data.data.has_more === true && typeof next === "string" && next && next !== offset;
          if (!pages) {
            collected.push(...opusPosts);
            discovered?.(collected.length);
          }
          if (more && page === MAX_ENUMERATE_PAGES - 1) {
            truncated = true;
            break;
          }
          await pages?.append(opusPosts, more ? `opus:${next}` : undefined);
          if (!more) break;
          opus = true;
          offset = next;
          continue;
        }
      }
      throw new CreatorInputError("Bilibili 触发风控或需要登录凭据，请在「站点与账号」中配置 Bilibili Cookie 后重试");
    }
    if (!isRecord(res.data) || code !== 0 || !isRecord(res.data.data) || !Array.isArray(res.data.data.items)) {
      throw new Error(`Bilibili 动态接口返回错误（code ${code}）`);
    }

    const items = res.data.data.items;
    if (items.length === 0) break;

    const pagePosts: Post[] = [];
    let reachedCutoff = false;
    for (const item of items) {
      if (!isRecord(item)) continue;
      // Skip reposted / forwarded dynamics.
      if (item.type === "DYNAMIC_TYPE_FORWARD") continue;
      const modules = isRecord(item.modules) ? item.modules : null;
      const author = modules && isRecord(modules.module_author) ? modules.module_author : null;
      if (author?.mid !== undefined && String(author.mid) !== mid) continue;
      const dynamicId = typeof item.id_str === "string" ? item.id_str : "";
      if (!dynamicId) continue;
      const tagModule = modules && isRecord(modules.module_tag) ? modules.module_tag : null;
      const isPinned = tagModule?.text === "置顶";
      if (!isPinned && afterId !== null && /^\d+$/.test(dynamicId) && BigInt(dynamicId) <= afterId) {
        reachedCutoff = true;
        continue;
      }
      const pubTs = typeof author?.pub_ts === "number" && Number.isFinite(author.pub_ts) ? author.pub_ts : null;
      const createdAt = pubTs ? new Date(pubTs * 1000).toISOString() : undefined;
      if (!isPinned && cutoffMs !== null && Number.isFinite(cutoffMs) && pubTs !== null && pubTs * 1000 < cutoffMs) {
        reachedCutoff = true;
        continue;
      }

      const dyn = modules && isRecord(modules.module_dynamic) ? modules.module_dynamic : null;
      const major = dyn && isRecord(dyn.major) ? dyn.major : null;
      if (!major) continue;
      const majorType = typeof major.type === "string" ? major.type : "";
      let idx = 0;

      if (majorType === "MAJOR_TYPE_OPUS" && isRecord(major.opus) && Array.isArray(major.opus.pics)) {
        for (const pic of major.opus.pics) {
          if (!isRecord(pic)) continue;
          const imgUrl = safeMediaUrl("bilibili", normalizeHttpsCdnUrl(pic.url));
          if (imgUrl) {
            pagePosts.push({
              provider: "bilibili",
              id: dynamicId,
              page: idx++,
              md5: "",
              rating: "general",
              tags: [],
              mediaUrl: imgUrl,
              referer: "https://www.bilibili.com/",
              mediaKind: "image",
              postUrl: `https://www.bilibili.com/opus/${dynamicId}`,
              ...(createdAt ? { createdAt } : {}),
            });
          }
          if (allowVideos && typeof pic.live_url === "string" && pic.live_url) {
            const liveUrl = safeMediaUrl("bilibili", normalizeHttpsCdnUrl(pic.live_url));
            if (liveUrl) {
              pagePosts.push({
                provider: "bilibili",
                id: dynamicId,
                page: idx++,
                md5: "",
                rating: "general",
                tags: [],
                mediaUrl: liveUrl,
                referer: "https://www.bilibili.com/",
                mediaKind: "video",
                postUrl: `https://www.bilibili.com/opus/${dynamicId}`,
                ...(createdAt ? { createdAt } : {}),
              });
            }
          }
        }
      } else if (majorType === "MAJOR_TYPE_DRAW" && isRecord(major.draw) && Array.isArray(major.draw.items)) {
        for (const pic of major.draw.items) {
          if (!isRecord(pic)) continue;
          const imgUrl = safeMediaUrl("bilibili", normalizeHttpsCdnUrl(pic.src));
          if (imgUrl) {
            pagePosts.push({
              provider: "bilibili",
              id: dynamicId,
              page: idx++,
              md5: "",
              rating: "general",
              tags: [],
              mediaUrl: imgUrl,
              referer: "https://www.bilibili.com/",
              mediaKind: "image",
              postUrl: `https://www.bilibili.com/opus/${dynamicId}`,
              ...(createdAt ? { createdAt } : {}),
            });
          }
        }
      } else if (item.type === "DYNAMIC_TYPE_AV" || majorType === "MAJOR_TYPE_ARCHIVE") {
        if (!allowVideos) continue;
        const archive = isRecord(major.archive) ? major.archive : null;
        const bvid = typeof archive?.bvid === "string" ? archive.bvid : "";
        if (!/^BV[A-Za-z0-9]+$/i.test(bvid)) continue;
        pagePosts.push({
          provider: "bilibili",
          id: dynamicId || bvid,
          md5: "",
          rating: "general",
          tags: [],
          mediaKind: "video",
          postUrl: `https://www.bilibili.com/video/${bvid}`,
          ...(createdAt ? { createdAt } : {}),
        });
      }
    }

    if (!pages) {
      collected.push(...pagePosts);
      discovered?.(collected.length);
    }
    const hasMore = res.data.data.has_more === true;
    const nextOffset = typeof res.data.data.offset === "string" && res.data.data.offset ? res.data.data.offset : undefined;
    if (source.probeOnly || reachedCutoff || !hasMore || !nextOffset || nextOffset === offset) {
      await pages?.append(pagePosts);
      break;
    }
    if (page === MAX_ENUMERATE_PAGES - 1) {
      truncated = true;
      break;
    }
    offset = nextOffset;
    await pages?.append(pagePosts, offset);
  }
  if (truncated) {
    throw new Error("Bilibili 分页超出单次安全上限，请设置起始日期缩小范围");
  }
  return collected;
}

async function downloadBilibiliVideo(post: Post, directory: string, signal: AbortSignal, settings?: SyncSettings): Promise<void> {
  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const [network, creds, proxies] = await Promise.all([
    readNetworkSettings(dataDir),
    getGalleryDlCredentials(dataDir),
    galleryProxies(dataDir),
  ]);
  const url = postUrl(post);
  const proxy = proxies[0];
  let cookieDir: string | null = null;
  let cookiePath: string | null = null;
  const rawCred = creds.generic?.bilibili?.credential ?? "";
  const cookieContent = buildNetscapeCookies(rawCred, "bilibili.com");
  try {
    if (cookieContent) {
      cookieDir = await mkdtemp(join(tmpdir(), "raven-bili-"));
      cookiePath = join(cookieDir, "cookies.txt");
      await writeFile(cookiePath, cookieContent, { encoding: "utf8", mode: 0o600 });
    }
    const args = [
      "--ignore-config",
      "--no-playlist",
      "--max-downloads", "1",
      "--max-filesize", String(network.maxFileSizeBytes),
      "--format", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]/best",
      "--merge-output-format", "mp4",
      "--output", join(directory, "original.%(ext)s"),
      ...(cookiePath ? ["--cookies", cookiePath] : []),
      ...(proxy ? ["--proxy", proxy] : []),
      url,
    ];
    for (let attempt = 0; ; attempt++) {
      try {
        await exec("yt-dlp", args, {
          signal, windowsHide: true, timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8",
        });
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (isRecord(error) && error.code === "ENOENT") {
          throw new CreatorInputError("下载 Bilibili 视频需要安装 yt-dlp 并加入 PATH");
        }
        const stderr = isRecord(error) ? String(error.stderr ?? "") : "";
        if (attempt >= (settings?.retries ?? 0) || !/\b(?:429|5\d\d)\b|timed? ?out/i.test(stderr)) {
          throw new Error(classifyDownloadError(error, stderr).message);
        }
        await delay(1500 * (attempt + 1), undefined, { signal });
      }
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const file = entries.find((e) => e.isFile() && e.name.startsWith("original."));
    if (!file) throw new Error("yt-dlp 未返回可保存的视频文件");
    await rename(join(directory, file.name), join(directory, "original"));
  } finally {
    if (cookieDir) await rm(cookieDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function verifyCreatorHomepageSync(
  provider: Provider,
  homepageUrl: string,
  signal: AbortSignal = AbortSignal.timeout(90_000),
) {
  const normalized = normalizeProviderSource(provider, homepageUrl);
  const settings: SyncSettings = {
    subscription: { mode: "priority", order: [provider], review: false },
    avatar: { autoFetchOnImport: false, order: ["pixiv", "x", "fanbox", "bluesky", "misskey", "mastodon", "tumblr"] },
    enabled: true,
    hours: 24,
    catchUp: true,
    scans: 1,
    downloads: 1,
    retries: 1,
    rotate: false,
    warp: false,
    warpPort: 40000,
    autoConvert: false,
    replaceAfterConvert: true,
    includeVideos: false,
    maxItems: 0,
    start: 0,
    end: 0,
    parallelism: 1,
    conversion: { format: "avif", quality: 60, effort: 3, minBytes: 1048576, minSaving: 25, replace: false },
  };
  const posts = await galleryTransport.enumerate({ provider, tag: normalized, probeOnly: true }, signal, settings);
  if (!posts.length) throw new Error("未能从该创作者主页找到可同步的图片作品");
  const sample = posts[0];
  const dir = await mkdtemp(join(tmpdir(), "raven-home-check-"));
  try {
    if (sample.mediaUrl && galleryTransport.downloadDirect) {
      const target = join(dir, "original");
      const res = await galleryTransport.downloadDirect(sample, target, signal, settings);
      if (res) {
        return { ok: true, file: `${sample.id}.${res.ext}`, bytes: res.size, mode: "creator-sync" as const };
      }
    }
    await galleryTransport.download(sample, dir, signal, settings);
    const info = await inspectDownload(dir, sample, signal, undefined, settings);
    return { ok: true, file: `${sample.id}.${info.ext}`, bytes: info.size, mode: "creator-sync" as const };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Gelbooru's API can return an MP4 while its post page links to WebM under the same hash.
async function gelbooruVideoVariant(post: Post, url: string, head: Buffer, size: number, ext: string, path: string) {
  if (ext !== "webm" && ext !== "mp4") return false;
  if (post.provider !== "gelbooru" || !/^[a-f0-9]{32}$/.test(post.md5)) return false;
  const { protocol, hostname, pathname } = new URL(url);
  const hash = post.md5;
  if (protocol !== "https:" || !/^img\d+\.gelbooru\.com$/.test(hostname) ||
      pathname.replace(/^\/+/, "/") !== `/images/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}.${ext}`) return false;
  if (ext === "mp4") {
    // Older transcodes put moov after mdat. Seek over the payload in either layout.
    const file = await open(path, "r");
    try {
      const header = Buffer.alloc(8);
      const boxes = head.toString("latin1", head.readUInt32BE(0) + 4, head.readUInt32BE(0) + 8) === "free"
        ? ["ftyp", "free", "mdat", "moov"]
        : ["ftyp", "moov", "free", "mdat"];
      let offset = 0;
      for (const box of boxes) {
        if ((await file.read(header, 0, 8, offset)).bytesRead !== 8 || header.toString("latin1", 4) !== box) return false;
        const length = header.readUInt32BE(0);
        if (length < 8 || offset + length > size) return false;
        if (box === "moov") {
          if (length > 1024 * 1024) return false;
          const metadata = Buffer.alloc(length - 8);
          const { bytesRead } = await file.read(metadata, 0, metadata.length, offset + 8);
          if (bytesRead !== metadata.length || !metadata.includes("Lavf")) return false;
        }
        if (box === "mdat" && length === 8) return false;
        offset += length;
      }
      return offset === size;
    } finally {
      await file.close();
    }
  }
  const segment = head.indexOf(Buffer.from("1853806701", "hex"));
  return segment >= 0 && head.length >= segment + 12 && head.includes("Lavf") &&
    head.readBigUInt64BE(segment + 4) === 0x0100000000000000n + BigInt(size - segment - 12);
}

// A missing Gelbooru CDN object can still have a byte-identical original.
// Never follow arbitrary source URLs or accept a preview in its place.
async function gelbooruImageMirror(post: Post, url: string, dataDir: string, signal: AbortSignal, settings?: SyncSettings) {
  const hash = post.md5;
  if (!/^[a-f0-9]{32}$/.test(hash) || !/^\d+$/.test(post.id)) return;
  const { hostname, pathname } = new URL(url);
  const ext = /\.(jpg|jpeg|png|gif)$/.exec(pathname)?.[1];
  const key = `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
  if (!ext || !/^img\d+\.gelbooru\.com$/.test(hostname) ||
      pathname.replace(/^\/+/, "/") !== `/images/${key}.${ext}`) return;
  if (ext === "jpeg") {
    // Older saved scans only contain the CDN URL. Resolve the original attribution on demand.
    const api = buildGelbooruUrl("", await getGalleryDlCredentials(dataDir));
    api.searchParams.set("id", post.id);
    const { data } = await fetchJsonWithLimiter(api, new Headers({ Accept: "application/json" }), { dataDir, signal, settings });
    const row = isRecord(data) && Array.isArray(data.post) ? data.post[0] : undefined;
    if (isRecord(row) && String(row.id) === post.id && row.md5 === hash && typeof row.source === "string") {
      const file = /^https?:\/\/e-shuushuu\.net\/images\/(\d{4}-\d{2}-\d{2}-\d+\.jpeg)$/.exec(row.source)?.[1];
      if (file) return "https://cdn.e-shuushuu.net/fullsize/" + file;
    }
  }
  return `https://cdn.donmai.us/original/${key}.${ext === "jpeg" ? "jpg" : ext}`;
}

async function streamDirectDownload(
  post: Post,
  targetFilePath: string,
  signal: AbortSignal,
  settings?: SyncSettings,
  opts?: { maxInMemoryBytes?: number },
  retry?: { verifySha256?: string; retriesLeft: number },
): Promise<DirectDownloadResult | null> {
  const verifySha256 = retry?.verifySha256;
  const initialUrl = safeMediaUrl(post.provider, post.mediaUrl, post.custom?.url);
  if (!initialUrl) return null;

  const fallbackCandidate = post.fallbackMediaUrl
    ? safeMediaUrl(post.provider, post.fallbackMediaUrl, post.custom?.url)
    : undefined;
  const candidateUrls = fallbackCandidate && fallbackCandidate !== initialUrl
    ? [initialUrl, fallbackCandidate]
    : [initialUrl];
  const allowedExts = allowedExtsForPost(post, settings);

  const dataDir = resolve(process.env.DATA_DIR ?? "data");
  const network = await readNetworkSettings(dataDir);
  // Gelbooru can return an HTML page with HTTP 200 without the post referer.
  const referer = post.provider === "gelbooru" ? postUrl(post) : post.referer;
  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": "Raven/1.0",
    ...(retry ? { "Cache-Control": "no-cache" } : {}),
    ...(referer ? { Referer: referer } : {}),
  };

  let fetched: SyncHttpResult | null = null;
  try {
    const concurrencyCap = settings?.downloads === undefined
      ? 24
      : settings.downloads <= 2
        ? settings.downloads
        : Math.min(24, settings.downloads * 2);
    let mirror: string | undefined;
    for (let cIdx = 0; cIdx < candidateUrls.length; cIdx++) {
      let currentUrl = candidateUrls[cIdx];
      const usingMirror = currentUrl === mirror;
      const requestHeaders = usingMirror ? { ...headers } : headers;
      if (usingMirror) delete requestHeaders.Referer;
      let retryNext = false;
      for (let hop = 0; hop <= 2; hop++) {
        fetched = await syncHttpFetch(
          currentUrl,
          { headers: requestHeaders, redirect: "manual", signal },
          {
            dataDir,
            kind: "cdn",
            settings,
            network,
            concurrencyCap,
            idleTimeoutMs: 60_000,
            retriesLeft: retry?.retriesLeft,
            isGelbooruMedia: post.provider === "gelbooru" && !usingMirror,
            allowStatuses: [301, 302, 303, 307, 308, 403, 404, 410],
          },
        );
        const status = fetched.response.status;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = fetched.response.headers.get("location");
          await fetched.response.body?.cancel();
          fetched.release();
          fetched = null;
          if (usingMirror || hop === 2 || !location) throw new Error("下载跳转次数过多");
          const nextUrl = safeMediaUrl(post.provider, new URL(location, currentUrl).href, post.custom?.url);
          if (!nextUrl) throw new Error("下载跳转地址不受信任");
          currentUrl = nextUrl;
          continue;
        }
        if ((status === 404 || status === 410) && post.provider === "gelbooru" && !usingMirror && cIdx === 0) {
          await fetched.response.body?.cancel();
          fetched.release();
          fetched = null;
          mirror = await gelbooruImageMirror(post, initialUrl, dataDir, signal, settings);
          if (!mirror) throw new Error(`HTTP ${status}`);
          candidateUrls.push(mirror);
          retryNext = true;
          break;
        }
        if ((status === 403 || status === 404 || status === 410) && cIdx + 1 < candidateUrls.length) {
          await fetched.response.body?.cancel();
          fetched.release();
          fetched = null;
          retryNext = true;
          break;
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
      if (!retryNext) break;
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
    let opened = false;
    out.once("open", () => { opened = true; });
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
        fetched.progress?.();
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
      if (opened) await unlink(targetFilePath).catch(() => {});
      signal.throwIfAborted();
      const remaining = fetched.retriesLeft ?? 0;
      if (remaining > 0 && isTransientNetworkError(error)) {
        fetched.release();
        fetched = null;
        await delay(1500, undefined, { signal });
        return streamDirectDownload(post, targetFilePath, signal, settings, opts, { verifySha256, retriesLeft: remaining - 1 });
      }
      throw error;
    } finally {
      reader.releaseLock();
    }

    const head = Buffer.concat(headChunks, headLen);
    const fileType = await detectDownloadedMedia(head, size);
    if (!fileType || !allowedExts.has(fileType.ext)) {
      await unlink(targetFilePath).catch(() => {});
      throw new Error("下载内容不是支持的图片或视频");
    }
    const md5 = md5Hash.digest("hex");
    const sha256 = sha256Hash.digest("hex");
    if (verifySha256 ? sha256 !== verifySha256 : post.md5 && md5 !== post.md5) {
      const recheck = !verifySha256 && contentLength === size && fetched.response.status === 200 &&
        await gelbooruVideoVariant(post, initialUrl, head, size, fileType.ext, targetFilePath).catch(() => false);
      await unlink(targetFilePath);
      if (recheck) {
        // Release the CDN slot before verifying, even when concurrency is one.
        const retriesLeft = fetched.retriesLeft ?? 0;
        fetched.release();
        fetched = null;
        return streamDirectDownload(post, targetFilePath, signal, settings, opts, { verifySha256: sha256, retriesLeft });
      }
      throw new Error("下载内容与来源记录不一致");
    }
    return {
      ext: fileType.ext,
      size,
      md5,
      sha256,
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
  const status=text.match(/(?:^|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[:= ]+)([45]\d\d)\b/i)?.[1];
  const reason = /timeout|timed? ?out|超时/i.test(text) ? "请求超时"
    : /\b429\b|限流|rate.?limit/i.test(text) ? "请求限流"
    : /\b(?:401|403)\b|登录|凭据|unauthorized/i.test(text) ? "访问被拒或凭据失效"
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
    if (provider === "x") {
      return enumerateX(source, signal, settings, discovered);
    }
    if (provider === "misskey") {
      return enumerateMisskeyNative(source, signal, settings, discovered, pages);
    }
    if (provider === "mastodon") {
      return enumerateMastodonNative(source, signal, settings, discovered, pages);
    }
    if (provider === "bluesky") {
      return enumerateBlueskyNative(source, signal, settings, discovered, pages);
    }
    if (provider === "bilibili") {
      return enumerateBilibiliNative(source, signal, settings, discovered, pages);
    }
    if (provider === "pixiv") {
      let nativeError:unknown;
      if (!existsSync(join(resolve(process.env.DATA_DIR ?? "data"), "pixiv-gallery-dl.enabled"))) {
        try {
          const native = await enumeratePixivNative(source, signal, settings, discovered, pages, opts?.knownPixivIds);
          if (native !== null) return native;
        } catch (error) {
          signal.throwIfAborted();
          if (pages?.page || /HTTP (429|503)/.test(collectErrorText(error))) throw error;
          nativeError = error;
        }
      }
      const target = (/^\d+$/.test(tag) ? "https://www.pixiv.net/users/" + tag : tag.replace(/^https:\/\/(?:www\.)?pixiv\.net\/en\//i, "https://www.pixiv.net/"));
      if (!/^https:\/\/www\.pixiv\.net\/(users|user|artworks|tags)\//.test(target)) {
        throw new CreatorInputError("Pixiv 地址无效");
      }
      const args = [
        "--sleep-request", "0.25",
        "-o", "extractor.pixiv.ugoira=false",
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
      ["--sleep-request", "0.25", "-o", "metadata-url=_url", "--print", galleryFields, ...(source.probeOnly ? ["--range","1","--child-range","1"] : []), ...dateArgs(after), url],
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
    if (post.provider === "bilibili" && post.mediaKind === "video" && !post.mediaUrl) {
      await downloadBilibiliVideo(post, directory, signal, settings);
      return;
    }
    if (post.provider === "x") {
      await gallery(
        [
          "--no-postprocessors",
          "-o", "extractor.twitter.retweets=false",
          "-o", "extractor.twitter.quoted=false",
          "-o", `extractor.twitter.videos=${settings?.includeVideos ? "true" : "false"}`,
          "--range", String((post.page ?? 0) + 1),
          "-D", directory,
          "-f", "original",
          postUrl(post),
        ],
        signal,
        false,
        settings,
      );
      return;
    }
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

export async function inspectDownload(directory: string, post: Post, signal: AbortSignal, filePathOverride?: string, settings?: SyncSettings) {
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
  const file = await detectDownloadedMedia(Buffer.concat(headChunks, headLen), size);
  if (!file || !allowedExtsForPost(post, settings).has(file.ext)) throw new Error("下载内容不是支持的图片或视频");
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
