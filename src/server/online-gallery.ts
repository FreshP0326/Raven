let fileTypeModulePromise: Promise<typeof import("file-type")> | null = null;
function loadFileType(): Promise<typeof import("file-type")> {
  fileTypeModulePromise ??= import("file-type");
  return fileTypeModulePromise;
}
import { stat } from "node:fs/promises";
import { createTagDictionary, getTagDictionaryStatus, type TagMatch } from "./gallery-tag-dictionary.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { findArtistCandidates } from "./creator-lookup.js";
import { isRecord } from "./vault/index.js";
import { loadSharp } from "./lib/lazy-sharp.js";
import { siteFetch, readNetworkSettings, readSystemProxy, clearWindowsProxyCache, resolveEffectiveProxy, stageImage, FileLimitError, saveNetworkSettings } from "./network-settings.js";
import {
  clearSiteAccount,
  getSiteAccountStorageProtection,
  isSiteAccountKey,
  readSiteAccounts,
  recordSiteVerification,
  saveSiteAccount,
  summarizeSiteAccounts,
  SITE_ACCOUNT_LABELS,
  validateDanbooruAccount,
  validateGelbooruAccount,
  validatePixivRefreshToken,
  validatePixivSession,
  validateXAccount,
  type SiteAccountKey,
  type StoredSiteAccounts,
} from "./site-accounts.js";
import { classifyDownloadError, verifyCreatorHomepageSync, verifyGalleryDlCapability, verifyGalleryDlDownload, verifyOgImageDownload, verifyYtDlpDownload } from "./creator-gallery.js";
import { isUnsupportedSiteId, normalizeProviderSource, type PrimarySyncProvider } from "./subscription.js";
import { inspectFormatTools } from "./format-tools.js";
export type OnlineGallerySource = "pixiv" | "danbooru" | "gelbooru";
export interface OnlineGalleryPost {
  source: OnlineGallerySource;
  id: string;
  title: string;
  author: string;
  authorId: string;
  tags: string[];
  thumbnailUrl: string;
  imageUrl: string;
  originalUrl: string;
  width: number;
  height: number;
}

type RequireAdmin = (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>;
const sourceHosts: Record<OnlineGallerySource, string[]> = {
  pixiv: ["i.pximg.net"],
  danbooru: ["danbooru.donmai.us", "cdn.donmai.us", "assets.donmai.us"],
  gelbooru: ["gelbooru.com", "img1.gelbooru.com", "img2.gelbooru.com", "img3.gelbooru.com", "img4.gelbooru.com"],
};
const safeUrl = (value: unknown, source: OnlineGallerySource): string => {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    const hostAllowed =
      sourceHosts[source].includes(url.hostname) ||
      (source === "gelbooru" && url.hostname.endsWith(".gelbooru.com")) ||
      (source === "danbooru" && url.hostname.endsWith(".donmai.us"));
    return url.protocol === "https:" && !url.port && !url.username && !url.password && hostAllowed ? url.href : "";
  } catch {
    return "";
  }
};
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const tagKey = (value: string): string => value.toLowerCase().replaceAll(" ", "_").trim();
async function json(dataDir: string, url: URL, headers: Headers, timeout = 20000): Promise<unknown> {
  const r = await siteFetch(url, { headers, redirect: "error" }, dataDir, timeout);
  if (r.status === 401 && url.hostname === "gelbooru.com")
    throw new Error("请点击右上角头像登录 Gelbooru（HTTP 401）");
  if (!r.ok) throw new Error(url.hostname + " 请求失败（HTTP " + r.status + "）");
  const data: unknown = await r.json().catch(() => {
    throw new Error("来源未返回有效数据");
  });
  if (isRecord(data) && (data.error || data.success === false)) throw new Error("请检查登录状态或搜索条件");
  return data;
}
function pixivHeaders(session?: string) {
  const headers = new Headers({
    "User-Agent": "PotetoGallery/1.0",
    Accept: "application/json",
    Referer: "https://www.pixiv.net/",
  });
  if (session) headers.set("Cookie", "PHPSESSID=" + session);
  return headers;
}
export type GalleryMode = "search" | "popular" | "favorites";
export type GallerySettings = { configured: Record<OnlineGallerySource, boolean> };
type BooruAccount = { login: string; apiKey: string };
type Accounts = { danbooru?: BooruAccount; gelbooru?: BooruAccount; pixiv?: string };
type SearchOptions = {
  source: OnlineGallerySource; mode: GalleryMode; q: string; page: number;
  userId?: string; from?: string; to?: string; random: boolean;
};

function booruAuth(source: "danbooru" | "gelbooru", url: URL, account?: BooruAccount) {
  const headers = new Headers({ "User-Agent": "PotetoGallery/1.0", Accept: "application/json" });
  if (source === "danbooru" && account) {
    headers.set("Authorization", "Basic " + Buffer.from(account.login + ":" + account.apiKey).toString("base64"));
  } else if (source === "gelbooru") {
    const login = account?.login ?? process.env.GELBOORU_USER_ID;
    const key = account?.apiKey ?? process.env.GELBOORU_API_KEY;
    if (login && key) {
      url.searchParams.set("user_id", login);
      url.searchParams.set("api_key", key);
    }
  }
  return headers;
}

function bookmarks(session: string, page: number, tag: string, hidden = false) {
  const id = session.split("_")[0];
  const url = new URL(`https://www.pixiv.net/ajax/user/${id}/illusts/bookmarks`);
  url.search = new URLSearchParams({ tag, offset: String((page - 1) * 40), limit: "40", rest: hidden ? "hide" : "show" }).toString();
  return url;
}

async function search(dataDir: string, options: SearchOptions, accounts: Accounts, timeoutMs = 20000): Promise<{ items: OnlineGalleryPost[] }> {
  const { source, mode, q, page, userId, from, to } = options;
  let rows: unknown;
  if (source !== "pixiv") {
    const dan = source === "danbooru";
    const url = new URL(dan ? "https://danbooru.donmai.us/posts.json" : "https://gelbooru.com/index.php?page=dapi&s=post&q=index&json=1");
    const tags = [q];
    if (options.random && mode === "search") {
      if (dan) tags.push("random:40");
      else tags.push("sort:random");
    }
    if (mode === "popular") tags.push(dan ? "order:score" : "sort:score:desc");
    if (mode === "favorites") tags.push("fav:" + accounts[source]!.login);
    if (from || to) tags.push("date:" + (from || "") + ".." + (to || ""));
    url.searchParams.set("tags", tags.filter(Boolean).join(" "));
    url.searchParams.set("limit", "40");
    if (dan) {
      url.searchParams.set("only", "id,file_url,large_file_url,preview_file_url,tag_string_artist,tag_string,image_width,image_height");
    }
    url.searchParams.set(dan ? "page" : "pid", String((options.random && mode === "search" ? 1 : page) - (dan ? 0 : 1)));
    const body = await json(dataDir, url, booruAuth(source, url, accounts[source]), timeoutMs);
    rows = !dan && isRecord(body) ? body.post ?? [] : body;
  } else {
    const headers = pixivHeaders(accounts.pixiv);
    if (mode === "favorites") {
      const response = await json(dataDir, bookmarks(accounts.pixiv!, page, q), headers, timeoutMs);
      rows = isRecord(response) && isRecord(response.body) ? response.body.works : null;
    } else if (!q) {
      const url = new URL("https://www.pixiv.net/ranking.php?content=illust&format=json");
      url.searchParams.set("mode", mode === "popular" ? "daily" : "weekly");
      url.searchParams.set("p", String(mode === "search" ? Math.floor(Math.random() * 5) + 1 : page));
      const response = await json(dataDir, url, headers, timeoutMs);
      rows = isRecord(response) ? response.contents : null;
    } else {
      const url = new URL("https://www.pixiv.net/ajax/search/illustrations/" + encodeURIComponent(q));
      url.search = new URLSearchParams({ order: mode === "popular" ? "popular_d" : "date_d",
        mode: "all", p: String(page), word: q, s_mode: "s_tag", type: "illust" }).toString();
      if (userId) url.searchParams.set("user_id", userId);
      if (from) url.searchParams.set("scd", from);
      if (to) url.searchParams.set("ecd", to);
      const body = await json(dataDir, url, headers, timeoutMs);
      const data = isRecord(body) && isRecord(body.body) ? body.body.illust : null;
      rows = isRecord(data) ? data.data : null;
    }
  }
  if (!Array.isArray(rows)) throw new Error("来源未返回有效的搜索结果");
  const items = rows.flatMap((raw: unknown): OnlineGalleryPost[] => {
    if (!isRecord(raw)) return [];
    const id = String(raw.id ?? raw.illust_id ?? "");
    if (!/^\d+$/.test(id)) return [];
    if (source === "pixiv") {
      const thumb = safeUrl(raw.url, source);
      if (!thumb || raw.isMasked || raw.illustType === 2) return [];
      const base = "/api/admin/online-gallery/pixiv-image?";
      return [
        {
          source,
          id,
          title: text(raw.title),
          author: text(raw.userName ?? raw.user_name),
          authorId: String(raw.userId ?? raw.user_id ?? ""),
          tags: Array.isArray(raw.tags) ? raw.tags.map(text).filter(Boolean) : [],
          thumbnailUrl: base + "thumbnail=" + encodeURIComponent(thumb),
          imageUrl: base + "id=" + id,
          originalUrl: "https://www.pixiv.net/artworks/" + id,
          width: number(raw.width),
          height: number(raw.height),
        },
      ];
    }
    const imageUrl = safeUrl(raw.file_url, source) || safeUrl(raw.large_file_url, source);
    if (!imageUrl || /\.(mp4|webm|zip|swf)(\?|$)/i.test(imageUrl)) return [];
    const thumbnail = safeUrl(raw.preview_file_url, source) || safeUrl(raw.preview_url, source) || imageUrl;
    // The gallery's CSP only allows same-origin images. Keep upstream URLs behind the admin route.
    const localImage = (url: string) => "/api/admin/online-gallery/download?" +
      new URLSearchParams({ source, url, filename: source + "-" + id, inline: "1" });
    const author = text(raw.tag_string_artist);
    const tags = text(raw.tag_string ?? raw.tags)
      .split(/\s+/)
      .filter(Boolean);
    return [
      {
        source,
        id,
        title: author || "#" + id,
        author,
        authorId: "",
        tags,
        thumbnailUrl: localImage(thumbnail),
        imageUrl: localImage(imageUrl),
        originalUrl:
          source === "danbooru"
            ? "https://danbooru.donmai.us/posts/" + id
            : "https://gelbooru.com/index.php?page=post&s=view&id=" + id,
        width: number(raw.image_width ?? raw.width),
        height: number(raw.image_height ?? raw.height),
      },
    ];
  });
  if (options.random) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
  return { items };
}
async function onlineTags(dataDir: string, source: OnlineGallerySource, term: string, session?: string): Promise<TagMatch[]> {
  const headers = new Headers({ "User-Agent": "PotetoGallery/1.0", Accept: "application/json" });
  let rows: unknown;
  if (source === "pixiv") {
    const url = new URL("https://www.pixiv.net/rpc/cps.php");
    url.searchParams.set("keyword", term);
    url.searchParams.set("lang", "zh");
    const result = await json(dataDir, url, pixivHeaders(session), 6000);
    rows = isRecord(result) ? result.candidates : null;
  } else if (source === "gelbooru") {
    const url = new URL("https://gelbooru.com/index.php?page=autocomplete2");
    url.searchParams.set("term", term);
    rows = await json(dataDir, url, headers, 6000);
  } else {
    const url = new URL("https://danbooru.donmai.us/tags.json");
    url.searchParams.set("search[name_matches]", term + "*");
    url.searchParams.set("search[order]", "count");
    url.searchParams.set("limit", "20");
    rows = await json(dataDir, url, headers, 6000);
  }
  if (!Array.isArray(rows)) throw new Error("标签格式无效");
  const matches: TagMatch[] = [];
  for (const row of rows) {
    if (!isRecord(row) || row.is_deprecated) continue;
    const tag = text(source === "pixiv" ? row.tag_name : source === "gelbooru" ? row.value : row.name).trim();
    if (!tag || tag.length > 200) continue;
    const count = Number(source === "pixiv" ? row.access_count : row.post_count);
    const translation = text(row.tag_translation);
    matches.push({
      tag,
      translation: /\p{Script=Han}/u.test(translation) ? translation : null,
      count: Number.isSafeInteger(count) && count >= 0 ? count : null,
    });
  }
  return matches.slice(0, 10);
}

function pixivTagTranslations(data: unknown): Map<string, string> {
  if (!isRecord(data) || !isRecord(data.body) || !isRecord(data.body.tags) || !Array.isArray(data.body.tags.tags)) {
    return new Map();
  }
  return new Map(
    data.body.tags.tags.flatMap((entry: unknown) => {
      if (!isRecord(entry)) return [];
      const tag = text(entry.tag).trim();
      const translation = isRecord(entry.translation)
        ? text(entry.translation.en ?? entry.translation.zh ?? entry.translation.zh_cn).trim()
        : "";
      return tag && /\p{Script=Han}/u.test(translation) ? [[tagKey(tag), translation] as const] : [];
    }),
  );
}

export function resolvePixivTagTranslations(
  tags: string[],
  pixiv: ReadonlyMap<string, string>,
  local: ReadonlyMap<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    tags.flatMap((tag) => {
      const translation = pixiv.get(tagKey(tag)) ?? local.get(tag);
      return translation ? [[tag, translation] as const] : [];
    }),
  );
}

export function registerOnlineGalleryRoutes(app: FastifyInstance, requireAdmin: RequireAdmin, dataDir: string): void {
  const thumbnails = new Map<string, { data: Buffer; mime: string; expires: number }>();
  const pixivIllustCache = new Map<string, { promise: Promise<unknown>; expiresAt: number }>();
  let bytes = 0;
  const remove = (key: string) => {
    bytes -= thumbnails.get(key)?.data.length ?? 0;
    thumbnails.delete(key);
  };
  function fetchPixivIllust(id: string, session?: string): Promise<unknown> {
    const key = `${id}\0${session ?? ""}`;
    const now = Date.now();
    const cached = pixivIllustCache.get(key);
    if (cached && cached.expiresAt > now) {
      pixivIllustCache.delete(key);
      pixivIllustCache.set(key, cached);
      return cached.promise;
    }
    const url = new URL(`https://www.pixiv.net/ajax/illust/${id}`);
    url.searchParams.set("lang", "zh");
    const promise = json(dataDir, url, pixivHeaders(session)).catch((error) => {
      if (pixivIllustCache.get(key)?.promise === promise) pixivIllustCache.delete(key);
      throw error;
    });
    if (pixivIllustCache.size >= 200) {
      const oldest = pixivIllustCache.keys().next().value;
      if (oldest !== undefined) pixivIllustCache.delete(oldest);
    }
    pixivIllustCache.set(key, { promise, expiresAt: now + 5 * 60_000 });
    return promise;
  }
  async function proxyImage(url: string, headers: HeadersInit, inline: boolean, reply: FastifyReply,
    maxBytes: number, pixiv = false) {
    const cached = inline && thumbnails.get(url);
    if (cached && cached.expires > Date.now() && cached.data.length <= maxBytes) {
      thumbnails.delete(url);
      thumbnails.set(url, cached);
      reply.header("Cache-Control", "private, max-age=300").header("Content-Disposition", "inline")
        .type(cached.mime).send(cached.data);
      return;
    }
    const response = await siteFetch(url, { headers, redirect: "error" }, dataDir, 25000, "cdn");
    if (!response.ok || !response.body) throw new Error("无法下载图片");
    const cap = Math.min(maxBytes, 8 * 1024 * 1024);
    if (!inline || Number(response.headers.get("content-length")) > cap) return response;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > cap) {
        // Unknown length original. Replay the prefix to the normal disk staging pipeline.
        chunks.push(value);
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (chunks.length) return controller.enqueue(chunks.shift()!);
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: reason => reader.cancel(reason),
        }));
      }
      chunks.push(value);
    }
    let data: Buffer = Buffer.concat(chunks, length);
    const { fileTypeFromBuffer } = await loadFileType();
    const type = await fileTypeFromBuffer(data).catch(() => undefined);
    if (!type || !["image/jpeg", "image/png", "image/gif", "image/webp", ...(pixiv ? [] : ["image/tiff"])].includes(type.mime)) {
      reply.code(415).send({ error: "不支持的图片格式" });
      return;
    }
    let mime: string = type.mime;
    if (mime === "image/tiff") {
      const sharp = await loadSharp();
      data = await sharp(data).png().toBuffer();
      mime = "image/png";
    }
    if (data.length <= 2 * 1024 * 1024) {
      remove(url);
      thumbnails.set(url, { data, mime, expires: Date.now() + 300_000 });
      bytes += data.length;
      while (thumbnails.size > 300 || bytes > 48 * 1024 * 1024) remove(thumbnails.keys().next().value!);
    }
    reply.header("Cache-Control", "private, max-age=300").header("Content-Disposition", "inline").type(mime).send(data);
  }

  function accountsFromStore(store: StoredSiteAccounts): Accounts {
    const accounts: Accounts = {};
    if (store.pixiv?.phpsessid) accounts.pixiv = store.pixiv.phpsessid;
    if (store.danbooru?.login && store.danbooru?.apiKey) {
      accounts.danbooru = { login: store.danbooru.login, apiKey: store.danbooru.apiKey };
    }
    if (store.gelbooru?.login && store.gelbooru?.apiKey) {
      accounts.gelbooru = { login: store.gelbooru.login, apiKey: store.gelbooru.apiKey };
    }
    return accounts;
  }
  async function accountsFor(): Promise<Accounts> {
    const store = await readSiteAccounts(dataDir).catch(() => ({ version: 1 as const }));
    return accountsFromStore(store);
  }
  function settings(accounts: Accounts): GallerySettings {
    return { configured: { danbooru: !!accounts.danbooru, gelbooru: !!accounts.gelbooru, pixiv: !!accounts.pixiv } };
  }
  async function verifySiteCredential(site: SiteAccountKey, store: StoredSiteAccounts): Promise<void> {
    if (site === "pixiv") {
      if (store.pixiv?.phpsessid) {
        const result = await json(dataDir, bookmarks(store.pixiv.phpsessid, 1, "", true), pixivHeaders(store.pixiv.phpsessid));
        if (!isRecord(result) || !isRecord(result.body) || !Array.isArray(result.body.works)) {
          throw new Error("Pixiv 会话校验未通过");
        }
        return;
      }
      if (store.pixiv?.refreshToken) {
        return;
      }
      throw new Error("尚未配置 Pixiv 凭据");
    }
    if (site === "danbooru") {
      if (!store.danbooru) throw new Error("尚未配置 Danbooru 凭据");
      const url = new URL("https://danbooru.donmai.us/profile.json");
      const result = await json(dataDir, url, booruAuth("danbooru", url, store.danbooru));
      if (!isRecord(result) || !result.id || !result.name) throw new Error("Danbooru 账号校验未通过");
      return;
    }
    if (site === "gelbooru") {
      const creds = store.gelbooru ?? (process.env.GELBOORU_USER_ID && process.env.GELBOORU_API_KEY
        ? { login: process.env.GELBOORU_USER_ID, apiKey: process.env.GELBOORU_API_KEY }
        : undefined);
      if (!creds) throw new Error("尚未配置 Gelbooru 凭据");
      const url = new URL("https://gelbooru.com/index.php?page=dapi&s=post&q=index&json=1&limit=1");
      const result = await json(dataDir, url, booruAuth("gelbooru", url, creds));
      if (!isRecord(result) || !Array.isArray(result.post)) throw new Error("Gelbooru 账号校验未通过");
      return;
    }
    if (site === "x") {
      if (!store.x) throw new Error("尚未配置 X / Twitter 凭据");
      return;
    }
    if (!store.generic?.[site]?.credential) throw new Error(`尚未配置 ${SITE_ACCOUNT_LABELS[site]} 凭据`);
  }
  async function formatSiteAccountError(error: unknown, passthroughPattern: RegExp): Promise<string> {
    if (error instanceof Error && passthroughPattern.test(error.message)) {
      return error.message;
    }
    const effectiveProxy = await resolveEffectiveProxy(dataDir).catch(() => ({
      mode: "direct" as const,
      proxyUrl: null,
      source: "direct" as const,
    }));
    const classified = classifyDownloadError(error, "", {
      channel: "direct",
      proxyActive: Boolean(effectiveProxy.proxyUrl),
    });
    if (classified.code === "network-timeout" && effectiveProxy.mode === "direct") {
      const systemProxy = await readSystemProxy().catch(() => null);
      return systemProxy
        ? `${classified.message}（当前为直连模式，检测到系统代理 ${systemProxy}，请在「网络与下载」切换为「系统代理」后重试）`
        : `${classified.message}（当前为直连模式，请在「网络与下载」切换为「系统代理」或配置手动代理后重试）`;
    }
    return classified.message;
  }
  async function buildSiteAccountsPayload() {
    const [store, storageProtection, effectiveProxy, galleryDl, formatTools, tagDictionary] = await Promise.all([
      readSiteAccounts(dataDir).catch(() => ({ version: 1 as const })),
      getSiteAccountStorageProtection(dataDir),
      resolveEffectiveProxy(dataDir),
      verifyGalleryDlCapability(dataDir),
      inspectFormatTools(),
      getTagDictionaryStatus(dataDir),
    ]);
    return {
      storageProtection,
      effectiveProxy,
      sites: summarizeSiteAccounts(store, galleryDl.available),
      tools: {
        galleryDl,
        formatTools,
        tagDictionary,
      },
    };
  }
  const dictionary = createTagDictionary(dataDir);
  app.addHook("onClose", async () => dictionary.close());
  app.get<{ Querystring: { source?: string; q?: string } }>(
    "/api/admin/online-gallery/suggestions",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const { source, q } = request.query;
      if (typeof q !== "string" || !q || q.length > 100 || /[\s*]/u.test(q))
        return reply.code(400).send({ error: "标签无效" });
      if (source !== "dictionary" && source !== "pixiv" && source !== "danbooru" && source !== "gelbooru")
        return reply.code(400).send({ error: "来源无效" });
      try {
        if (source === "dictionary") return await dictionary.search(q);
        const accounts = await accountsFor();
        const matches = await onlineTags(dataDir, source, q, accounts.pixiv);
        return matches.map(item => ({ ...item, translation: item.translation ?? dictionary.translate(item.tag) }));
      } catch {
        return reply.code(502).send({ error: "标签建议暂不可用" });
      }
    },
  );
  app.post<{ Body: { id?: unknown; tags?: unknown } }>(
    "/api/admin/online-gallery/pixiv-details",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const id = text(request.body?.id);
      const tags = Array.isArray(request.body?.tags)
        ? request.body.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0).slice(0, 200)
        : [];
      if (!/^\d{1,20}$/.test(id)) return reply.code(400).send({ error: "作品编号无效" });

      let pixiv = new Map<string, string>();
      try {
        const accounts = await accountsFor();
        pixiv = pixivTagTranslations(await fetchPixivIllust(id, accounts.pixiv));
      } catch {
        // Local translations remain available if Pixiv's detail endpoint is unavailable.
      }
      const missing = tags.filter((tag) => !pixiv.has(tagKey(tag)));
      let local = new Map<string, string>();
      if (missing.length) {
        try {
          local = await dictionary.translateMany(missing);
        } catch {
          // Keep any translations returned by Pixiv when the local dictionary cannot load.
        }
      }
      return { translations: resolvePixivTagTranslations(tags, pixiv, local) };
    },
  );
  app.get<{ Querystring: { id?: string; thumbnail?: string; download?: string } }>(
    "/api/admin/online-gallery/pixiv-image",
    async (request, reply) => {
      if (!(await requireAdmin(request, reply))) return;
      const { id, thumbnail } = request.query;
      try {
        let image = safeUrl(thumbnail, "pixiv");
        if (typeof id === "string" && /^\d+$/.test(id)) {
          const accounts = await accountsFor();
          const data = await fetchPixivIllust(id, accounts.pixiv);
          image =
            isRecord(data) && isRecord(data.body) && isRecord(data.body.urls)
              ? safeUrl(data.body.urls.original, "pixiv")
              : "";
        }
        if (!image) return reply.code(400).send({ error: "无效的 Pixiv 图片" });
        const { maxFileSizeBytes } = await readNetworkSettings(dataDir);
        const isInline = request.query.download !== "1";
        const response = await proxyImage(image, { Referer: "https://www.pixiv.net/", Accept: "image/*" },
          isInline, reply, maxFileSizeBytes, true);
        if (!response) return reply;
        const file = await stageImage(response, maxFileSizeBytes);
        try {
          const { fileTypeFromFile } = await loadFileType();
        const detected = await fileTypeFromFile(file.path).catch(() => undefined);
          if (!detected || !["image/jpeg", "image/png", "image/gif", "image/webp"].includes(detected.mime)) throw new Error();
          const ext = detected.ext === "jpg" ? "jpg" : detected.ext;
          reply.header("Cache-Control", isInline ? "private, max-age=300" : "private, no-store").type(detected.mime);
          if (request.query.download === "1")
            reply.header("Content-Disposition", `attachment; filename="pixiv-${id ?? "image"}.${ext}"`);
          return reply.send(file.open());
        } catch (error) {
          await file.cleanup();
          throw error;
        }
      } catch (error) {
        if (error instanceof FileLimitError) return reply.code(413).send({ error: error.message });
        return reply.code(502).send({ error: "无法读取 Pixiv 图片，请检查作品权限与登录状态" });
      }
    },
  );
  app.get("/api/admin/online-gallery/settings", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return settings(await accountsFor());
  });
  app.get("/api/admin/site-accounts", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    clearWindowsProxyCache();
    return buildSiteAccountsPayload();
  });
  app.put<{ Params: { site: string }; Body: Record<string, unknown> }>("/api/admin/site-accounts/:site", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    clearWindowsProxyCache();
    const site = request.params.site;
    if (!isSiteAccountKey(site)) return reply.code(400).send({ error: "不支持的站点" });
    if (isUnsupportedSiteId(site)) return reply.code(400).send({ error: "该站点暂不支持" });
    const body = request.body ?? {};
    try {
      const nowIso = new Date().toISOString();
      if (site === "pixiv") {
        const hasSession = body.phpsessid !== undefined && String(body.phpsessid).trim() !== "";
        const hasRefresh = body.refreshToken !== undefined && String(body.refreshToken).trim() !== "";
        if (!hasSession && !hasRefresh) return reply.code(400).send({ error: "请至少填写 PHPSESSID 或 refresh-token" });
        const patch: { phpsessid?: string; refreshToken?: string; lastVerifiedAt?: string | null; lastError?: string | null } = {};
        if (hasSession) {
          const session = validatePixivSession(body.phpsessid);
          const result = await json(dataDir, bookmarks(session, 1, "", true), pixivHeaders(session));
          if (!isRecord(result) || !isRecord(result.body) || !Array.isArray(result.body.works)) {
            throw new Error("无法验证 Pixiv PHPSESSID");
          }
          patch.phpsessid = session;
          patch.lastVerifiedAt = nowIso;
          patch.lastError = null;
        }
        if (hasRefresh) {
          patch.refreshToken = validatePixivRefreshToken(body.refreshToken);
        }
        await saveSiteAccount(dataDir, "pixiv", patch);
      } else if (site === "danbooru" || site === "gelbooru") {
        const validated = site === "danbooru"
          ? validateDanbooruAccount(body.login, body.apiKey)
          : validateGelbooruAccount(body.login, body.apiKey);
        const url = new URL(site === "danbooru" ? "https://danbooru.donmai.us/profile.json" :
          "https://gelbooru.com/index.php?page=dapi&s=post&q=index&json=1&limit=1");
        const result = await json(dataDir, url, booruAuth(site, url, validated));
        if (!isRecord(result) || (site === "danbooru" ? !result.id || !result.name : !Array.isArray(result.post))) {
          throw new Error("无法验证账号和 API Key");
        }
        await saveSiteAccount(dataDir, site, { ...validated, lastVerifiedAt: nowIso, lastError: null });
      } else if (site === "x") {
        const validated = validateXAccount(body.authToken, body.ct0);
        await saveSiteAccount(dataDir, "x", { ...validated, lastVerifiedAt: null, lastError: null });
      } else {
        const credential = typeof body.credential === "string" ? body.credential.trim() : "";
        if (!credential) return reply.code(400).send({ error: "请填写站点凭据" });
        await saveSiteAccount(dataDir, site, { credential, lastVerifiedAt: null, lastError: null });
      }
      return buildSiteAccountsPayload();
    } catch (error) {
      const message = await formatSiteAccountError(error, /格式|至少填写|无效|验证/);
      const status = error instanceof Error && /格式|至少填写/.test(error.message) ? 400 : 502;
      return reply.code(status).send({ error: message });
    }
  });
  app.delete<{ Params: { site: string }; Querystring: { field?: string } }>("/api/admin/site-accounts/:site", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const site = request.params.site;
    if (!isSiteAccountKey(site)) return reply.code(400).send({ error: "不支持的站点" });
    const field = request.query.field === "phpsessid" || request.query.field === "refreshToken" ? request.query.field : undefined;
    await clearSiteAccount(dataDir, site, field);
    return buildSiteAccountsPayload();
  });
  app.post<{ Params: { site: string } }>("/api/admin/site-accounts/:site/verify", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    clearWindowsProxyCache();
    const site = request.params.site;
    if (!isSiteAccountKey(site)) return reply.code(400).send({ error: "不支持的站点" });
    if (isUnsupportedSiteId(site)) return reply.code(400).send({ error: "该站点暂不支持" });
    const store = await readSiteAccounts(dataDir).catch(() => ({ version: 1 as const }));
    try {
      await verifySiteCredential(site, store);
      await recordSiteVerification(dataDir, site, true, null);
      return { ok: true, ...(await buildSiteAccountsPayload()) };
    } catch (error) {
      const message = await formatSiteAccountError(error, /尚未配置|校验/);
      await recordSiteVerification(dataDir, site, false, message);
      return reply.code(502).send({ ok: false, error: message, ...(await buildSiteAccountsPayload()) });
    }
  });
  app.post<{ Body: { source?: string } }>("/api/admin/site-accounts/verify-download", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    clearWindowsProxyCache();
    const requested = request.body?.source;
    if (requested && requested !== "pixiv" && requested !== "danbooru" && requested !== "gelbooru") {
      return reply.code(400).send({ error: "不支持的检测站点" });
    }
    const candidates: OnlineGallerySource[] = requested
      ? [requested as OnlineGallerySource]
      : ["danbooru", "pixiv", "gelbooru"];
    const [effectiveProxy, network, galleryDl, store] = await Promise.all([
      resolveEffectiveProxy(dataDir),
      readNetworkSettings(dataDir),
      verifyGalleryDlCapability(dataDir),
      readSiteAccounts(dataDir).catch(() => ({ version: 1 as const })),
    ]);
    const accounts = accountsFromStore(store);
    let directDownload: {
      ok: boolean;
      source: OnlineGallerySource;
      status: number | null;
      bytes: number;
      format: string | null;
      width?: number;
      height?: number;
      elapsedMs: number;
      errorCode?: string;
      error?: string;
      advice?: string;
      detectedSystemProxy?: string;
    } = {
      ok: false,
      source: candidates[0],
      status: null,
      bytes: 0,
      format: null,
      elapsedMs: 0,
      errorCode: "unknown",
      error: "没有可用的检测站点",
      advice: "请检查网络设置后重试",
    };

    for (const source of candidates) {
      const startedAt = Date.now();
      try {
        const result = await search(dataDir, {
          source, mode: source === "pixiv" ? "popular" : "search", q: "", page: 1, random: false,
        }, accounts, 8000);
        const sample = result.items.find((item) => item.thumbnailUrl);
        if (!sample) throw new Error("未返回可测试的图片条目");
        let targetUrl = "";
        let headers: Record<string, string> = { "User-Agent": "PotetoGallery/1.0", Accept: "image/*" };
        if (sample.source === "pixiv") {
          const parsed = new URL(sample.thumbnailUrl, "http://127.0.0.1");
          targetUrl = safeUrl(parsed.searchParams.get("thumbnail"), "pixiv");
          headers = { Referer: "https://www.pixiv.net/", Accept: "image/*" };
        } else {
          const parsed = new URL(sample.thumbnailUrl, "http://127.0.0.1");
          targetUrl = safeUrl(parsed.searchParams.get("url"), sample.source);
        }
        if (!targetUrl) throw new Error("未取得可信的图片测试地址");
        const response = await siteFetch(targetUrl, { headers, redirect: "error" }, dataDir, 10000, "cdn");
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const staged = await stageImage(response, Math.min(network.maxFileSizeBytes, 20 * 1024 * 1024));
        try {
          const sharp = await loadSharp();
          const meta = await sharp(staged.path).metadata();
          const { size } = await stat(staged.path);
          if (!meta.format) throw new Error("不支持的图片格式");
          directDownload = {
            ok: true,
            source,
            status: response.status,
            bytes: size,
            format: meta.format,
            width: meta.width,
            height: meta.height,
            elapsedMs: Date.now() - startedAt,
          };
          break;
        } finally {
          await staged.cleanup();
        }
      } catch (error) {
        const classified = classifyDownloadError(error, "", {
          channel: "direct",
          proxyActive: Boolean(effectiveProxy.proxyUrl),
        });
        let advice = classified.action;
        let detectedSystemProxy: string | undefined;
        if (classified.code === "network-timeout" && effectiveProxy.mode === "direct") {
          const systemProxy = await readSystemProxy().catch(() => null);
          if (systemProxy) {
            detectedSystemProxy = systemProxy.url;
            const osLabel = systemProxy.source === "windows-system"
              ? "Windows"
              : systemProxy.source === "macos-system"
                ? "macOS"
                : "Linux";
            advice = `检测到 ${osLabel} 系统代理（${systemProxy.url}），建议在「网络与下载」中切换为「系统代理」后重试`;
          }
        }
        directDownload = {
          ok: false,
          source,
          status: null,
          bytes: 0,
          format: null,
          elapsedMs: Date.now() - startedAt,
          errorCode: classified.code,
          error: error instanceof Error && /HTTP \d+/.test(error.message) ? `${source} 返回 ${error.message}` : classified.message,
          advice,
          ...(detectedSystemProxy ? { detectedSystemProxy } : {}),
        };
      }
    }

    return {
      ok: directDownload.ok,
      proxyMode: effectiveProxy.mode,
      effectiveProxy: effectiveProxy.proxyUrl,
      proxySource: effectiveProxy.source,
      directDownload,
      galleryDl,
      checkedAt: new Date().toISOString(),
    };
  });
  app.post<{ Body: { site?: unknown; url?: unknown } }>("/api/admin/site-accounts/verify-site-download", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const site = typeof request.body?.site === "string" ? request.body.site.toLowerCase() : "";
    const rawUrl = typeof request.body?.url === "string" ? request.body.url.trim() : "";
    if (!site || !rawUrl) return reply.code(400).send({ error: "请提供站点和创作者主页或公开作品 URL" });
    if (isUnsupportedSiteId(site)) return reply.code(400).send({ error: "该站点暂不支持" });
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { return reply.code(400).send({ error: "URL 格式无效" }); }
    if (parsed.protocol !== "https:") return reply.code(400).send({ error: "仅支持 HTTPS URL" });
    const host = parsed.hostname.toLowerCase();
    const hostGroups: Record<string, string[]> = {
      x: ["x.com", "twitter.com"],
      bluesky: ["bsky.app"], bilibili: ["bilibili.com", "www.bilibili.com", "space.bilibili.com"],
      tumblr: ["tumblr.com"], misskey: [], mastodon: [],
    };
    const allowed = hostGroups[site];
    const privateHost = host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host);
    if (!allowed || privateHost || !host.includes(".") || (allowed.length && !allowed.some((item) => host === item || host.endsWith(`.${item}`)))) return reply.code(400).send({ error: "URL 与站点不匹配" });
    if (site === "x" || site === "misskey" || site === "mastodon" || site === "bluesky" || site === "bilibili") {
      let normalized: string | null = null;
      try {
        normalized = normalizeProviderSource(site as PrimarySyncProvider, parsed.href);
      } catch {
        normalized = null;
      }
      if (normalized) {
        try {
          const result = await verifyCreatorHomepageSync(site, normalized);
          return { site, url: normalized, ...result, checkedAt: new Date().toISOString() };
        } catch (error) {
          const classified = classifyDownloadError(error, error instanceof Error ? error.message : "", { channel: "direct" });
          return reply.code(502).send({ site, url: normalized, ok: false, code: classified.code, error: error instanceof Error ? error.message : classified.message, advice: classified.action, checkedAt: new Date().toISOString() });
        }
      }
    }
    try {
      const result = await verifyGalleryDlDownload(parsed.href);
      return { site, url: parsed.href, ...result, checkedAt: new Date().toISOString() };
    } catch (error) {
      if (site === "bilibili" && /\/video\/BV|b23\.tv|bilibili\.com\/video\//i.test(parsed.href)) {
        try {
          const result = await verifyYtDlpDownload(parsed.href);
          return { site, url: parsed.href, ...result, checkedAt: new Date().toISOString() };
        } catch { /* report the original gallery-dl failure */ }
      }
      if (site === "tumblr") {
        try {
          const result = await verifyOgImageDownload(parsed.href, dataDir);
          return { site, url: parsed.href, ...result, mode: "og:image-fallback", checkedAt: new Date().toISOString() };
        } catch { /* report the original extractor failure */ }
      }
      const classified = classifyDownloadError(error, error instanceof Error ? error.message : "", { channel: "gallery-dl" });
      return reply.code(502).send({ site, url: parsed.href, ok: false, code: classified.code, error: classified.message, advice: classified.action, checkedAt: new Date().toISOString() });
    }
  });
  app.get("/api/admin/network-settings", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    return readNetworkSettings(dataDir);
  });
  app.put<{ Body: unknown }>("/api/admin/network-settings", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    try { return await saveNetworkSettings(dataDir, request.body); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "网络设置无效" }); }
  });
  app.post<{ Body: { source?: string } }>("/api/admin/network-settings/check", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    clearWindowsProxyCache();
    const targets = {
      pixiv: { api: "https://www.pixiv.net/", media: "https://i.pximg.net/" },
      danbooru: { api: "https://danbooru.donmai.us/", media: "https://cdn.donmai.us/" },
      gelbooru: { api: "https://gelbooru.com/", media: "https://img4.gelbooru.com/" },
    } as const;
    const source = request.body?.source;
    if (source && !Object.hasOwn(targets, source)) return reply.code(400).send({ error: "未知站点" });
    const selected = source ? [source as keyof typeof targets] : Object.keys(targets) as Array<keyof typeof targets>;
    const sites = await Promise.all(selected.map(async key => {
      const probe = async (url: string) => {
        try {
          const response = await siteFetch(url, { method: "HEAD", redirect: "manual" }, dataDir, 5000);
          await response.body?.cancel();
          return response.status < 500 ? "ok" as const : "failed" as const;
        } catch { return "failed" as const; }
      };
      const [api, media] = await Promise.all([probe(targets[key].api), probe(targets[key].media)]);
      return { source: key, api, media, checkedAt: new Date().toISOString() };
    }));
    return { sites, checkedAt: new Date().toISOString() };
  });
  app.put<{ Body: Record<string, unknown> }>("/api/admin/online-gallery/settings", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const { source, login, apiKey, pixivSessionId, clear } = request.body ?? {};
    if (source !== "pixiv" && source !== "danbooru" && source !== "gelbooru")
      return reply.code(400).send({ error: "来源无效" });
    if (clear === true) {
      const store = await clearSiteAccount(dataDir, source, source === "pixiv" ? "phpsessid" : undefined);
      return settings(accountsFromStore(store));
    }
    try {
      const nowIso = new Date().toISOString();
      if (source === "pixiv") {
        const session = validatePixivSession(pixivSessionId);
        const result = await json(dataDir, bookmarks(session, 1, "", true), pixivHeaders(session));
        if (!isRecord(result) || !isRecord(result.body) || !Array.isArray(result.body.works)) throw new Error();
        const { store } = await saveSiteAccount(dataDir, "pixiv", { phpsessid: session, lastVerifiedAt: nowIso, lastError: null });
        return settings(accountsFromStore(store));
      } else {
        const validated = source === "danbooru"
          ? validateDanbooruAccount(login, apiKey)
          : validateGelbooruAccount(login, apiKey);
        const url = new URL(source === "danbooru" ? "https://danbooru.donmai.us/profile.json" :
          "https://gelbooru.com/index.php?page=dapi&s=post&q=index&json=1&limit=1");
        const result = await json(dataDir, url, booruAuth(source, url, validated));
        if (!isRecord(result) || (source === "danbooru" ? !result.id || !result.name : !Array.isArray(result.post))) throw new Error();
        const { store } = await saveSiteAccount(dataDir, source, { ...validated, lastVerifiedAt: nowIso, lastError: null });
        return settings(accountsFromStore(store));
      }
    } catch (error) {
      if (error instanceof Error && /格式/.test(error.message)) {
        return reply.code(400).send({ error: error.message });
      }
      return reply.code(502).send({ error: "无法验证登录，请检查凭据和站点连接" });
    }
  });
  app.get<{ Querystring: Record<string, string> }>("/api/admin/online-gallery/search", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const { source, q = "", mode = "search", userId, from, to, random } = request.query;
    const page = Number(request.query.page ?? 1);
    if ((source !== "pixiv" && source !== "danbooru" && source !== "gelbooru") ||
        (mode !== "search" && mode !== "popular" && mode !== "favorites") ||
        typeof q !== "string" || q.length > 500 || !Number.isInteger(page) || page < 1 || page > 100 ||
        (userId && !/^\d+$/.test(userId)) || [from, to].some(d => d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) ||
        (from && to && from > to))
      return reply.code(400).send({ error: "搜索参数无效" });
    if (source === "pixiv" && mode === "search" && !q.trim() && random !== "1")
      return reply.code(400).send({ error: "请输入 Pixiv 关键词或标签" });
    const accounts = await accountsFor();
    if (mode === "favorites" && !accounts[source]) return reply.code(403).send({ error: "请先登录当前站点" });
    try {
      return await search(dataDir, { source, mode, q: q.trim(), page, userId, from, to, random: random === "1" }, accounts);
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : "来源搜索失败" });
    }
  });
  app.get<{ Querystring: { source?: string; url?: string; filename?: string; inline?: string; download?: string } }>("/api/admin/online-gallery/download", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const source = request.query.source;
    if (source !== "danbooru" && source !== "gelbooru") return reply.code(400).send({ error: "来源无效" });
    const url = safeUrl(request.query.url, source);
    if (!url) return reply.code(400).send({ error: "图片地址无效" });
    try {
      const { maxFileSizeBytes } = await readNetworkSettings(dataDir);
      const response = await proxyImage(url, { "User-Agent": "PotetoGallery/1.0", Accept: "image/*" },
        request.query.inline === "1" && request.query.download !== "1", reply, maxFileSizeBytes);
      if (!response) return reply;
      const file = await stageImage(response, maxFileSizeBytes);
      try {
        const { fileTypeFromFile } = await loadFileType();
        const detected = await fileTypeFromFile(file.path).catch(() => undefined);
        if (!detected || !["image/jpeg", "image/png", "image/gif", "image/webp", "image/tiff"].includes(detected.mime)) {
          await file.cleanup();
          return reply.code(415).send({ error: "不支持的图片格式" });
        }
        if (request.query.inline === "1" && request.query.download !== "1") {
          reply.header("Cache-Control", "private, max-age=300").header("Content-Disposition", "inline");
          if (detected.mime === "image/tiff") {
            const sharp = await loadSharp();
            const png = await sharp(file.path).png().toBuffer();
            await file.cleanup();
            return reply.type("image/png").send(png);
          }
          return reply.type(detected.mime).send(file.open());
        }
        const ext = detected.ext === "jpeg" ? "jpg" : detected.ext;
        const filename = (request.query.filename ?? "online-image").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "online-image";
        return reply.header("Content-Disposition", `attachment; filename="${filename}.${ext}"`).type(detected.mime).send(file.open());
      } catch (error) {
        await file.cleanup();
        throw error;
      }
    } catch (error) {
      if (error instanceof FileLimitError) return reply.code(413).send({ error: error.message });
      return reply.code(502).send({ error: "无法下载原图" });
    }
  });
  app.get<{ Querystring: { q?: string } }>("/api/admin/online-gallery/artist-candidates", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const q = typeof request.query.q === "string" ? request.query.q.trim() : "";
    if (!q || q.length > 200) return reply.code(400).send({ error: "画师名称无效" });
    try {
      return { candidates: await findArtistCandidates(new Set([q])) };
    } catch {
      return reply.code(502).send({ error: "Danbooru 查询失败，可手动指定文件夹名" });
    }
  });
}
