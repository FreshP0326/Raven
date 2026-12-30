import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { loadSharp } from "./lib/lazy-sharp.js";
import {
  MASTODON_AVATAR_HOSTS,
  type CreatorAvatarRef,
  type AvatarAccount,
  type AvatarSite,
} from "./avatar-sites.js";
import { getCachedPixivAvatarUrl } from "./creator-gallery.js";
import { siteFetch } from "./network-settings.js";
import { getGalleryDlCredentials } from "./site-accounts.js";
import { isRecord, type VaultApplicationService } from "./vault/index.js";

const dataDir = () => resolve(process.env.DATA_DIR ?? "data");

const MAX_AVATAR_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12_000;
const FRESH_MS = 10 * 60 * 1000;
const SUPPORTED_FORMATS = new Set(["jpeg", "png", "webp", "gif", "avif"]);
const USER_AGENT = "Raven/1.0";

export type AvatarFetchOutcome =
  | { status: "ready"; sourceUrl: string; hash: string; mime: string; width: number; height: number; bytes: Buffer }
  | { status: "missing"; sourceUrl?: string }
  | { status: "error"; error: string };

export interface AvatarTransport {
  discoverBatch?(ids: string[], signal: AbortSignal): Promise<Map<string, string[]>>;
  prefetchBlueskyAvatars?(actors: string[], signal: AbortSignal): Promise<Map<string, string | null>>;
  discoverDanbooruUrls(artistId: string, signal: AbortSignal): Promise<string[]>;
  fetchAvatar(account: AvatarAccount, signal: AbortSignal): Promise<AvatarFetchOutcome>;
}

const BLUESKY_AVATAR_CACHE_TTL_MS = 10 * 60_000;
const BLUESKY_AVATAR_CACHE_MAX = 5_000;
const blueskyAvatarCache = new Map<string, { url: string | null; expiresAt: number }>();

export function clearBlueskyAvatarCache(): void {
  blueskyAvatarCache.clear();
}

function setBlueskyAvatarCache(actor: string, url: string | null): void {
  const key = actor.toLowerCase();
  if (blueskyAvatarCache.size >= BLUESKY_AVATAR_CACHE_MAX && !blueskyAvatarCache.has(key)) {
    const oldest = blueskyAvatarCache.keys().next().value;
    if (oldest !== undefined) blueskyAvatarCache.delete(oldest);
  }
  blueskyAvatarCache.set(key, { url, expiresAt: Date.now() + BLUESKY_AVATAR_CACHE_TTL_MS });
}

function getBlueskyAvatarCache(actor: string): { hit: true; url: string | null } | { hit: false } {
  const key = actor.toLowerCase();
  const entry = blueskyAvatarCache.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= Date.now()) {
    blueskyAvatarCache.delete(key);
    return { hit: false };
  }
  return { hit: true, url: entry.url };
}

type AvatarChange = { id: string; avatar: CreatorAvatarRef | null };
type FetchOptions = {
  discovered?: Map<string, string[]>;
  linksSaved?: boolean;
  mode?: "priority" | "all";
  force?: boolean;
  site?: AvatarSite;
  account?: string;
  signal?: AbortSignal;
  buffered?: boolean;
  onName?: (name: string) => void;
  onResult?: (status: AvatarFetchOutcome["status"], avatar?: CreatorAvatarRef | null) => void;
};

export interface AvatarQueueStatus {
  total: number;
  updated: number;
  missing: number;
  cancelled: boolean;
  cursor: number;
  changes: AvatarChange[];
  running: boolean;
  queued: number;
  completed: number;
  failed: number;
  currentName: string | null;
}

function validateHttpsImageUrl(raw: string, allowedHost: (hostname: string) => boolean): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!allowedHost(url.hostname.toLowerCase())) return null;
  return url;
}

async function readResponseBytes(response: Response, limit: number): Promise<Buffer> {
  const lengthHeader = Number(response.headers.get("content-length"));
  if (Number.isFinite(lengthHeader) && lengthHeader > limit) {
    await response.body?.cancel();
    throw new Error("头像文件过大");
  }
  if (!response.body) throw new Error("头像响应为空");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("头像文件过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function downloadAndNormalizeAvatar(
  imageUrl: string,
  allowedHost: (hostname: string) => boolean,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<AvatarFetchOutcome> {
  let parsed = validateHttpsImageUrl(imageUrl, allowedHost);
  if (!parsed) return { status: "error", error: "头像地址不受信任" };

  const request = {
    headers: { Accept: "image/*", "User-Agent": USER_AGENT, ...headers },
    signal,
  };
  let response = await siteFetch(parsed, { ...request, redirect: "manual" }, dataDir(), REQUEST_TIMEOUT_MS, "cdn");
  // Misskey's image proxy can redirect once to the original media host.
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    parsed = validateHttpsImageUrl(response.headers.get("location") ?? "", allowedHost);
    if (!parsed) return { status: "error", error: "头像跳转地址不受信任" };
    response = await siteFetch(parsed, { ...request, redirect: "error" }, dataDir(), REQUEST_TIMEOUT_MS, "cdn");
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { status: "missing", sourceUrl: parsed.href };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { status: "error", error: `下载头像失败 (${response.status})` };
  }
  const rawBytes = await readResponseBytes(response, MAX_AVATAR_BYTES);
  const sharp = await loadSharp();
  const pipeline = sharp(rawBytes, { pages: 1 });
  const meta = await pipeline.metadata();
  if (!meta.format || !SUPPORTED_FORMATS.has(meta.format)) {
    return { status: "error", error: "头像格式不受支持" };
  }
  const { data, info } = await pipeline
    .rotate()
    .resize(256, 256, { fit: "cover", position: "centre", withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer({ resolveWithObject: true });

  const hash = createHash("sha256").update(data).digest("hex");
  return {
    status: "ready",
    sourceUrl: parsed.href,
    hash,
    mime: "image/webp",
    width: info.width,
    height: info.height,
    bytes: data,
  };
}

async function fetchJson(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ ok: true; status: number; data: unknown } | { ok: false; status: number }> {
  const response = await siteFetch(url, {
    ...init,
    redirect: "error",
    signal,
  }, dataDir(), REQUEST_TIMEOUT_MS);
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  const data: unknown = await response.json();
  return { ok: true, status: response.status, data };
}

type SiteAdapter = (account: AvatarAccount, signal: AbortSignal) => Promise<AvatarFetchOutcome>;

const isPximgHost = (host: string) => host === "i.pximg.net" || host === "s.pximg.net";
const isAnyPximgHost = (host: string) => host === "pximg.net" || host.endsWith(".pximg.net");
const isMisskeyHost = (host: string) => host === "misskey.io" || host.endsWith(".misskeyusercontent.jp");
const isTumblrMediaHost = (host: string) => host === "assets.tumblr.com" || host.endsWith(".media.tumblr.com");

const MASTODON_MEDIA_HOSTS: Record<string, (host: string) => boolean> = {
  "pawoo.net": (host) => host === "pawoo.net" || host.endsWith(".pawoo.net"),
  "baraag.net": (host) => host === "baraag.net" || host.endsWith(".baraag.net"),
  "mastodon.social": (host) => host === "mastodon.social" || host === "files.mastodon.social",
  "mstdn.jp": (host) => host === "mstdn.jp" || host === "media.mstdn.jp",
  "fedibird.com": (host) => host === "fedibird.com" || host === "media.fedibird.com",
};

const siteAdapters: Record<AvatarSite, SiteAdapter> = {
  async pixiv(account, signal) {
    if (!/^\d+$/.test(account.account)) return { status: "error", error: "Pixiv ID 无效" };
    const cachedUrl = getCachedPixivAvatarUrl(account.account);
    if (cachedUrl) {
      const cached = await downloadAndNormalizeAvatar(cachedUrl, isPximgHost, { Referer: "https://www.pixiv.net/" }, signal);
      if (cached.status === "ready") return cached;
    }
    const res = await fetchJson(
      `https://www.pixiv.net/ajax/user/${account.account}`,
      { headers: { Referer: "https://www.pixiv.net/", Accept: "application/json", "User-Agent": USER_AGENT } },
      signal,
    );
    if (!res.ok) {
      return res.status === 404
        ? { status: "missing" }
        : { status: "error", error: `Pixiv 请求失败 (${res.status})` };
    }
    const body = isRecord(res.data) && isRecord(res.data.body) ? res.data.body : null;
    const rawUrl = typeof body?.imageBig === "string" && body.imageBig
      ? body.imageBig
      : typeof body?.image === "string"
        ? body.image
        : "";
    if (!rawUrl || /no_profile/i.test(rawUrl)) return { status: "missing" };
    return downloadAndNormalizeAvatar(rawUrl, isPximgHost, { Referer: "https://www.pixiv.net/" }, signal);
  },

  async x(account, signal) {
    if (!/^[a-z0-9_]{1,15}$/.test(account.account)) return { status: "error", error: "X 用户名无效" };
    let imageUrl = "";
    let lastStatus = 0;

    try {
      const vx = await fetchJson(
        `https://api.vxtwitter.com/${encodeURIComponent(account.account)}`,
        { headers: { Accept: "application/json", "User-Agent": USER_AGENT } },
        signal,
      );
      if (vx.ok && isRecord(vx.data) && typeof vx.data.profile_image_url === "string") {
        imageUrl = vx.data.profile_image_url;
      } else if (!vx.ok) {
        lastStatus = vx.status;
      }
    } catch {
      signal.throwIfAborted();
    }

    if (!imageUrl) {
      try {
        const unavatar = await fetchJson(
          `https://unavatar.io/x/${encodeURIComponent(account.account)}?json`,
          { headers: { Accept: "application/json", "User-Agent": USER_AGENT } },
          signal,
        );
        if (unavatar.ok && isRecord(unavatar.data) && typeof unavatar.data.url === "string") {
          imageUrl = unavatar.data.url;
        } else if (!unavatar.ok) {
          lastStatus = unavatar.status;
        }
      } catch {
        signal.throwIfAborted();
      }
    }

    if (!imageUrl) {
      return lastStatus === 404
        ? { status: "missing" }
        : { status: "error", error: lastStatus ? `X 请求失败 (${lastStatus})` : "未能获取 X 头像信息" };
    }
    if (/default_profile_images/i.test(imageUrl)) return { status: "missing" };

    const upgraded = imageUrl.replace(/_normal(\.(?:jpg|jpeg|png|webp))$/i, "_400x400$1");
    if (upgraded !== imageUrl) {
      const first = await downloadAndNormalizeAvatar(upgraded, (host) => host === "pbs.twimg.com", {}, signal);
      if (first.status !== "missing") return first;
    }
    return downloadAndNormalizeAvatar(imageUrl, (host) => host === "pbs.twimg.com", {}, signal);
  },

  async fanbox(account, signal) {
    if (!/^[a-z0-9_-]{1,64}$/.test(account.account)) return { status: "error", error: "FANBOX ID 无效" };
    const res = await fetchJson(
      `https://api.fanbox.cc/creator.get?creatorId=${encodeURIComponent(account.account)}`,
      {
        headers: {
          Origin: "https://www.fanbox.cc",
          Referer: "https://www.fanbox.cc/",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
      },
      signal,
    );
    if (!res.ok) {
      return res.status === 404
        ? { status: "missing" }
        : { status: "error", error: `FANBOX 请求失败 (${res.status})` };
    }
    const body = isRecord(res.data) && isRecord(res.data.body) ? res.data.body : null;
    const user = body && isRecord(body.user) ? body.user : null;
    const iconUrl = typeof user?.iconUrl === "string" ? user.iconUrl : "";
    if (!iconUrl) return { status: "missing" };
    return downloadAndNormalizeAvatar(iconUrl, isAnyPximgHost, { Referer: "https://www.fanbox.cc/" }, signal);
  },

  async bluesky(account, signal) {
    const cached = getBlueskyAvatarCache(account.account);
    if (cached.hit) {
      if (!cached.url) return { status: "missing" };
      const downloaded = await downloadAndNormalizeAvatar(cached.url, (host) => host === "cdn.bsky.app", {}, signal);
      if (downloaded.status !== "error") return downloaded;
    }
    const res = await fetchJson(
      `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(account.account)}`,
      { headers: { Accept: "application/json", "User-Agent": USER_AGENT } },
      signal,
    );
    if (!res.ok) {
      return res.status === 400 || res.status === 404
        ? { status: "missing" }
        : { status: "error", error: `Bluesky 请求失败 (${res.status})` };
    }
    const avatarUrl = isRecord(res.data) && typeof res.data.avatar === "string" ? res.data.avatar : "";
    if (!avatarUrl) return { status: "missing" };
    return downloadAndNormalizeAvatar(avatarUrl, (host) => host === "cdn.bsky.app", {}, signal);
  },

  async misskey(account, signal) {
    const res = await fetchJson(
      "https://misskey.io/api/users/show",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ username: account.account }),
      },
      signal,
    );
    if (!res.ok) {
      return res.status === 404
        ? { status: "missing" }
        : { status: "error", error: `Misskey 请求失败 (${res.status})` };
    }
    const avatarUrl = isRecord(res.data) && typeof res.data.avatarUrl === "string" ? res.data.avatarUrl : "";
    if (!avatarUrl) return { status: "missing" };
    return downloadAndNormalizeAvatar(avatarUrl, isMisskeyHost, {}, signal);
  },

  async mastodon(account, signal) {
    const sep = account.account.indexOf("/@");
    if (sep <= 0) return { status: "error", error: "Mastodon 账号格式无效" };
    const host = account.account.slice(0, sep).toLowerCase();
    const user = account.account.slice(sep + 2);
    if (!(MASTODON_AVATAR_HOSTS as readonly string[]).includes(host) || !/^[a-z0-9_]{1,64}$/.test(user)) {
      return { status: "error", error: "不支持的 Mastodon 实例" };
    }
    const res = await fetchJson(
      `https://${host}/api/v1/accounts/lookup?acct=${encodeURIComponent(user)}`,
      { headers: { Accept: "application/json", "User-Agent": USER_AGENT } },
      signal,
    );
    if (!res.ok) {
      return res.status === 404
        ? { status: "missing" }
        : { status: "error", error: `Mastodon 请求失败 (${res.status})` };
    }
    const avatarUrl = isRecord(res.data)
      ? (typeof res.data.avatar_static === "string" && res.data.avatar_static
          ? res.data.avatar_static
          : typeof res.data.avatar === "string"
            ? res.data.avatar
            : "")
      : "";
    if (!avatarUrl || /\/avatars\/original\/missing\.png/i.test(avatarUrl)) return { status: "missing" };
    const hostCheck = MASTODON_MEDIA_HOSTS[host] ?? ((h: string) => h === host || h.endsWith("." + host));
    return downloadAndNormalizeAvatar(avatarUrl, hostCheck, {}, signal);
  },

  async tumblr(account, signal) {
    if (!/^[a-z0-9-]{1,64}$/.test(account.account)) return { status: "error", error: "Tumblr 博客名无效" };
    const response = await siteFetch(
      `https://api.tumblr.com/v2/blog/${encodeURIComponent(account.account)}.tumblr.com/avatar/512`,
      {
        headers: { "User-Agent": USER_AGENT },
        redirect: "manual",
        signal,
      },
      dataDir(),
      REQUEST_TIMEOUT_MS,
    );
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) {
      return response.status === 404
        ? { status: "missing" }
        : { status: "error", error: `Tumblr 请求失败 (${response.status})` };
    }
    if (/default_avatar/i.test(location)) return { status: "missing" };
    return downloadAndNormalizeAvatar(location, isTumblrMediaHost, {}, signal);
  },
};

async function fetchDanbooruJsonWithAuth(url: string, signal: AbortSignal) {
  const creds = await getGalleryDlCredentials(dataDir());
  const hasAuth = Boolean(creds.danbooru?.username && creds.danbooru?.apiKey);
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (hasAuth && creds.danbooru) {
    headers.Authorization = "Basic " + Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64");
  }
  const res = await fetchJson(url, { headers }, signal);
  if (!res.ok && res.status === 401 && hasAuth) {
    return fetchJson(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } }, signal);
  }
  return res;
}

export const defaultAvatarTransport: AvatarTransport = {
  async discoverBatch(ids, signal) {
    const url = new URL("https://danbooru.donmai.us/artist_urls.json");
    url.search = new URLSearchParams({ "search[artist_id]": ids.join(","), limit: "1000",
      only: "artist_id,url,is_active" }).toString();
    const res = await fetchDanbooruJsonWithAuth(url.href, signal);
    if (!res.ok || !Array.isArray(res.data)) throw new Error("Incomplete artist URLs");
    const result = new Map(ids.map(id => [id, [] as string[]]));
    if (res.data.length >= 1000) {
      const allValid = res.data.every((row) => isRecord(row) && result.has(String(row.artist_id)));
      if (allValid && ids.length >= 4) {
        const mid = Math.floor(ids.length / 2);
        const [left, right] = await Promise.all([
          this.discoverBatch!(ids.slice(0, mid), signal),
          this.discoverBatch!(ids.slice(mid), signal),
        ]);
        for (const [k, v] of left) result.set(k, v);
        for (const [k, v] of right) result.set(k, v);
        return result;
      }
      throw new Error("Incomplete artist URLs");
    }
    for (const row of res.data) {
      if (!isRecord(row) || !result.has(String(row.artist_id))) throw new Error("Invalid artist URLs");
      if (row.is_active !== false && typeof row.url === "string" && /^https?:\/\//i.test(row.url)) {
        result.get(String(row.artist_id))!.push(row.url);
      }
    }
    return result;
  },
  async prefetchBlueskyAvatars(actors, signal) {
    const result = new Map<string, string | null>();
    const unique = [...new Set(actors.map((a) => a.trim()).filter(Boolean))];
    for (let i = 0; i < unique.length; i += 25) {
      signal.throwIfAborted();
      const chunk = unique.slice(i, i + 25);
      const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles");
      for (const actor of chunk) url.searchParams.append("actors", actor);
      const res = await fetchJson(url.href, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } }, signal);
      if (!res.ok || !isRecord(res.data) || !Array.isArray(res.data.profiles)) continue;
      const found = new Set<string>();
      for (const profile of res.data.profiles) {
        if (!isRecord(profile)) continue;
        const avatar = typeof profile.avatar === "string" && profile.avatar ? profile.avatar : null;
        if (typeof profile.handle === "string" && profile.handle) {
          const h = profile.handle.toLowerCase();
          found.add(h);
          setBlueskyAvatarCache(h, avatar);
          result.set(h, avatar);
        }
        if (typeof profile.did === "string" && profile.did) {
          const d = profile.did.toLowerCase();
          found.add(d);
          setBlueskyAvatarCache(d, avatar);
          result.set(d, avatar);
        }
      }
      for (const actor of chunk) {
        const key = actor.toLowerCase();
        if (!found.has(key)) {
          setBlueskyAvatarCache(key, null);
          result.set(key, null);
        }
      }
    }
    return result;
  },
  async discoverDanbooruUrls(artistId, signal) {
    if (!/^\d+$/.test(artistId)) return [];
    const url = new URL("https://danbooru.donmai.us/artist_urls.json");
    url.search = new URLSearchParams({ "search[artist_id]": artistId, limit: "100" }).toString();
    const res = await fetchDanbooruJsonWithAuth(url.href, signal);
    if (!res.ok || !Array.isArray(res.data)) {
      throw new Error(res.ok ? "Danbooru 返回无效数据" : `Danbooru 查询失败 (${res.status})`);
    }
    return [
      ...new Set(
        res.data.flatMap((row) =>
          isRecord(row) &&
          row.is_active !== false &&
          typeof row.url === "string" &&
          /^https?:\/\//i.test(row.url)
            ? [row.url]
            : [],
        ),
      ),
    ];
  },

  async fetchAvatar(account, signal) {
    const adapter = siteAdapters[account.site];
    if (!adapter) return { status: "error", error: "不支持的头像网站" };
    try {
      return await adapter(account, signal);
    } catch (error) {
      signal.throwIfAborted();
      return { status: "error", error: error instanceof Error ? error.message.slice(0, 120) : "获取头像失败" };
    }
  },
};

type QueueJob = {
  preparing?: boolean;
  prepared?: boolean;
  linksSaved?: boolean;
  discovered?: Map<string, string[]>;
  vault: VaultApplicationService;
  vaultId: string;
  creatorId: string;
  mode: "priority" | "all";
  force: boolean;
};

export class CreatorAvatarService {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly queue: QueueJob[] = [];
  private readonly queuedKeys = new Set<string>();
  private activeWorkers = 0;
  private preparing = false;
  private pendingSaves: Array<{
    vault: VaultApplicationService;
    vaultId: string;
    entry: Parameters<VaultApplicationService["saveCreatorAvatar"]>[0];
    resolve: (changed: CreatorAvatarRef | null | undefined) => void;
  }> = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private completed = 0;
  private missing = 0;
  private updated = 0;
  private cancelled = false;
  private changes: AvatarChange[] = [];
  private batchVaultId: string | null = null;
  private failed = 0;
  private currentName: string | null = null;
  private controller = new AbortController();
  private closed = false;

  constructor(
    private readonly current: () => VaultApplicationService | null,
    private readonly transport: AvatarTransport = defaultAvatarTransport,
  ) {}

  status(vault?: VaultApplicationService, cursor?: number): AvatarQueueStatus {
    const includeChanges = cursor !== undefined && vault?.getHealth().vaultId === this.batchVaultId;
    return {
      total: this.completed + this.activeWorkers + this.queue.length,
      updated: this.updated,
      missing: this.missing,
      cancelled: this.cancelled,
      cursor: this.changes.length,
      changes: includeChanges ? this.changes.slice(Math.max(0, cursor)) : [],
      running: this.preparing || this.activeWorkers > 0,
      queued: this.queue.length,
      completed: this.completed,
      failed: this.failed,
      currentName: this.currentName,
    };
  }

  private isVaultLive(vault: VaultApplicationService, vaultId: string | null): boolean {
    return (
      !this.closed &&
      Boolean(vaultId) &&
      this.current() === vault &&
      vault.getHealth().vaultId === vaultId &&
      vault.getHealth().lifecycleState === "RUNNING"
    );
  }

  enqueue(
    vault: VaultApplicationService,
    creatorIds: readonly string[],
    opts?: { mode?: "priority" | "all"; force?: boolean },
  ): number {
    if (this.closed) return 0;
    const vaultId = vault.getHealth().vaultId;
    if (!this.isVaultLive(vault, vaultId) || !vaultId) return 0;
    const mode = opts?.mode ?? "priority";
    const force = opts?.force === true;
    let added = 0;
    if (this.activeWorkers === 0 && this.queue.length === 0) {
      this.completed = 0;
      this.missing = 0;
      this.updated = 0;
      this.cancelled = false;
      this.changes = [];
      this.batchVaultId = vaultId;
      this.failed = 0;
      this.currentName = null;
    }
    for (const creatorId of new Set(creatorIds)) {
      if (!creatorId) continue;
      const key = `${vaultId}:${creatorId}`;
      if (this.queuedKeys.has(key) || this.inFlight.has(key)) continue;
      this.queuedKeys.add(key);
      this.queue.push({ vault, vaultId, creatorId, mode, force });
      added++;
    }
    this.pump();
    return added;
  }

  private startPrepareBatch(group: QueueJob[]): void {
    const first = group[0];
    for (const job of group) job.preparing = true;
    const signal = this.controller.signal;
    this.preparing = true;
    void (async () => {
      const targets = await Promise.all(group.map((job) => job.vault.creatorAvatarTarget(job.creatorId)));
      signal.throwIfAborted();
      if (!this.isVaultLive(first.vault, first.vaultId)) return;

      if (this.transport.discoverBatch) {
        const ids = [
          ...new Set(
            targets.flatMap((target, idx) => {
              const job = group[idx];
              if (target && target.danbooruArtistId && (!target.hasDiscoveredLinks || job.force) && /^\d+$/.test(target.danbooruArtistId)) {
                return [target.danbooruArtistId];
              }
              return [];
            }),
          ),
        ];
        if (ids.length >= 2) {
          try {
            const urls = await this.transport.discoverBatch(ids, signal);
            signal.throwIfAborted();
            if (!this.isVaultLive(first.vault, first.vaultId)) return;
            const toSave: Array<{ creatorId: string; urls: string[] }> = [];
            const savedJobs: QueueJob[] = [];
            for (let i = 0; i < group.length; i++) {
              const job = group[i];
              const target = targets[i];
              job.discovered = urls;
              if (target?.danbooruArtistId && (!target.hasDiscoveredLinks || job.force)) {
                const found = urls.get(target.danbooruArtistId);
                if (found) {
                  toSave.push({ creatorId: job.creatorId, urls: found });
                  savedJobs.push(job);
                }
              }
            }
            if (toSave.length > 0) {
              await first.vault.saveCreatorAvatarLinksBatch(toSave);
              for (const job of savedJobs) job.linksSaved = true;
              if (this.transport.prefetchBlueskyAvatars) {
                await Promise.all(
                  savedJobs.map(async (job) => {
                    const idx = group.indexOf(job);
                    if (idx >= 0) targets[idx] = await first.vault.creatorAvatarTarget(job.creatorId);
                  }),
                );
              }
            }
          } catch {
            signal.throwIfAborted();
            // An incomplete batch falls back to rate-limited single-artist discovery.
          }
        }
      }

      if (this.transport.prefetchBlueskyAvatars) {
        const actors: string[] = [];
        for (let i = 0; i < group.length; i++) {
          const target = targets[i];
          if (!target) continue;
          const job = group[i];
          for (const acc of target.accounts) {
            if (acc.site !== "bluesky") continue;
            const prev = target.existing.find((row) => row.site === "bluesky" && row.account === acc.account);
            if (job.force || !prev || prev.status !== "ready") actors.push(acc.account);
          }
        }
        if (actors.length >= 2) {
          await this.transport.prefetchBlueskyAvatars(actors, signal).catch(() => {});
        }
      }
    })().catch(() => {
      // Preparation failures fall back cleanly to per-creator fetching.
    }).finally(() => {
      for (const job of group) {
        job.preparing = false;
        job.prepared = true;
      }
      this.preparing = false;
      this.pump();
    });
  }

  private enqueueBufferedSave(
    vault: VaultApplicationService,
    vaultId: string,
    entry: Parameters<VaultApplicationService["saveCreatorAvatar"]>[0],
  ): Promise<CreatorAvatarRef | null | undefined> {
    return new Promise((resolve) => {
      this.pendingSaves.push({ vault, vaultId, entry, resolve });
      if (this.pendingSaves.length >= Math.min(16, Math.max(1, this.activeWorkers))) {
        void this.flushPendingSaves();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          void this.flushPendingSaves();
        }, 250);
        this.flushTimer.unref?.();
      }
    });
  }

  private async flushPendingSaves(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushing || !this.pendingSaves.length) return;
    this.flushing = true;
    try {
      while (this.pendingSaves.length > 0) {
        const batch = this.pendingSaves.splice(0, this.pendingSaves.length);
        const byVault = new Map<string, typeof batch>();
        for (const item of batch) {
          const group = byVault.get(item.vaultId) ?? [];
          group.push(item);
          byVault.set(item.vaultId, group);
        }
        for (const group of byVault.values()) {
          const first = group[0];
          if (!this.isVaultLive(first.vault, first.vaultId)) {
            for (const item of group) item.resolve(undefined);
            continue;
          }
          try {
            const results = await first.vault.saveCreatorAvatarBatch(group.map((item) => item.entry));
            for (let i = 0; i < group.length; i++) group[i].resolve(results[i]);
          } catch {
            for (const item of group) item.resolve(undefined);
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private pump(): void {
    const canSkipPrep = !this.transport.discoverBatch && !this.transport.prefetchBlueskyAvatars;
    while (!this.closed && this.activeWorkers < 8) {
      const readyIdx = this.queue.findIndex(
        (job) => job.prepared || canSkipPrep || (!job.preparing && !this.preparing && this.queue.length === 1),
      );
      if (readyIdx < 0) break;
      const job = this.queue.splice(readyIdx, 1)[0];
      const key = `${job.vaultId}:${job.creatorId}`;
      this.queuedKeys.delete(key);
      if (!this.isVaultLive(job.vault, job.vaultId)) continue;
      this.activeWorkers++;
      const signal = this.controller.signal;
      let ready = false;
      let failed = false;
      let change: AvatarChange | undefined;
      void this.fetchForCreator(job.vault, job.creatorId, {
        discovered: job.discovered,
        linksSaved: job.linksSaved,
        mode: job.mode,
        force: job.force,
        signal,
        buffered: true,
        onResult: (status, avatar) => {
          ready ||= status === "ready";
          failed ||= status === "error";
          if (avatar !== undefined) change = { id: job.creatorId, avatar };
        },
        onName: (name) => {
          this.currentName = name;
        },
      })
        .catch(() => { failed = true; })
        .finally(() => {
          if (!signal.aborted && this.isVaultLive(job.vault, job.vaultId)) {
            this.completed++;
            if (!ready && failed) this.failed++;
            else if (!ready && job.force) this.missing++;
            if (change) {
              this.changes.push(change);
              if (change.avatar) this.updated++;
            }
          }
          this.activeWorkers--;
          if (this.activeWorkers === 0 && this.queue.length === 0) {
            this.currentName = null;
          }
          if (this.pendingSaves.length > 0 && (this.activeWorkers === 0 || this.pendingSaves.length >= this.activeWorkers)) {
            void this.flushPendingSaves();
          }
          this.pump();
        });
    }

    if (!this.closed && !this.preparing && !canSkipPrep) {
      const firstUnprepared = this.queue.find((job) => !job.prepared && !job.preparing);
      if (firstUnprepared) {
        const preparedAhead = this.queue.filter((job) => job.prepared).length;
        if (preparedAhead < 16) {
          const group = this.queue
            .filter((job) => !job.prepared && !job.preparing && job.vault === firstUnprepared.vault && job.vaultId === firstUnprepared.vaultId)
            .slice(0, 50);
          if (group.length > 0 && (group.length > 1 || this.transport.prefetchBlueskyAvatars)) {
            this.startPrepareBatch(group);
          } else if (group.length === 1) {
            group[0].prepared = true;
            this.pump();
          }
        }
      }
    }
  }

  async fetchForCreator(
    vault: VaultApplicationService,
    creatorId: string,
    opts: FetchOptions = {},
  ): Promise<void> {
    const vaultId = vault.getHealth().vaultId;
    if (!this.isVaultLive(vault, vaultId) || !vaultId) return;
    const key = `${vaultId}:${creatorId}`;
    const existingPromise = this.inFlight.get(key);
    if (existingPromise && !opts.site) {
      return existingPromise;
    }

    const work = this.runFetch(vault, vaultId, creatorId, opts);
    if (!opts.site) {
      this.inFlight.set(key, work);
      try {
        await work;
      } finally {
        if (this.inFlight.get(key) === work) this.inFlight.delete(key);
      }
      return;
    }
    await work;
  }

  private async runFetch(
    vault: VaultApplicationService,
    vaultId: string,
    creatorId: string,
    opts: FetchOptions,
  ): Promise<void> {
    const signal = opts.signal ? AbortSignal.any([this.controller.signal, opts.signal]) : this.controller.signal;
    const mode = opts.mode ?? "priority";
    const force = opts.force === true;

    let target = await vault.creatorAvatarTarget(creatorId);
    if (!target || !this.isVaultLive(vault, vaultId)) return;
    opts.onName?.(target.name);

    if (target.danbooruArtistId && (!target.hasDiscoveredLinks || (force && !opts.site)) && !opts.linksSaved) {
      const batch = opts.discovered?.get(target.danbooruArtistId);
      try {
        const urls = batch ?? await this.transport.discoverDanbooruUrls(target.danbooruArtistId, signal);
        signal.throwIfAborted();
        if (!this.isVaultLive(vault, vaultId)) return;
        await vault.saveCreatorAvatarLinks(creatorId, urls);
        target = await vault.creatorAvatarTarget(creatorId);
        if (!target || !this.isVaultLive(vault, vaultId)) return;
      } catch {
        signal.throwIfAborted();
        opts.onResult?.("error");
      }
    }

    const currentTarget = target;
    if (!currentTarget) return;
    const byKey = new Map(currentTarget.existing.map((row) => [`${row.site}:${row.account}`, row]));
    const now = Date.now();

    const fetchOne = async (account: AvatarAccount): Promise<boolean> => {
      signal.throwIfAborted();
      const outcome = await this.transport.fetchAvatar(account, signal);
      signal.throwIfAborted();
      if (!this.isVaultLive(vault, vaultId)) return false;
      const saveEntry = {
        creatorId,
        site: account.site,
        account: account.account,
        profileUrl: account.profileUrl,
        sourceUrl: outcome.status === "error" ? undefined : outcome.sourceUrl,
        status: outcome.status,
        error: outcome.status === "error" ? outcome.error : undefined,
        image:
          outcome.status === "ready"
            ? {
                hash: outcome.hash,
                mime: outcome.mime,
                width: outcome.width,
                height: outcome.height,
                bytes: outcome.bytes,
              }
            : undefined,
      };
      const changed = opts.buffered
        ? await this.enqueueBufferedSave(vault, vaultId, saveEntry)
        : await vault.saveCreatorAvatar(saveEntry);
      opts.onResult?.(outcome.status, changed);
      return outcome.status === "ready";
    };

    if (opts.site && opts.account) {
      const match = currentTarget.accounts.find((acc) => acc.site === opts.site && acc.account === opts.account);
      if (match) await fetchOne(match);
      return;
    }

    if (mode === "priority") {
      const ordered = currentTarget.accounts.filter((acc) => currentTarget.policy.order.includes(acc.site));
      if (!ordered.length) return;
      if (!force) {
        const firstReady = ordered.find((acc) => byKey.get(`${acc.site}:${acc.account}`)?.status === "ready");
        if (firstReady && ordered[0] === firstReady) return;
        const anyReady = ordered.find((acc) => byKey.get(`${acc.site}:${acc.account}`)?.status === "ready");
        const firstFreshMissingOrError = ordered.every((acc) => {
          const prev = byKey.get(`${acc.site}:${acc.account}`);
          return acc === anyReady || (prev && now - prev.fetchedAt < FRESH_MS);
        });
        if (anyReady && firstFreshMissingOrError) return;
      }
      for (const account of ordered) {
        const prev = byKey.get(`${account.site}:${account.account}`);
        if (!force && prev && prev.status === "ready") return;
        if (!force && prev && now - prev.fetchedAt < FRESH_MS) continue;
        const ready = await fetchOne(account);
        if (ready) return;
      }
      return;
    }

    // "all" mode: fetch every discovered account (up to 3 concurrent)
    const pending = currentTarget.accounts.filter((account) => {
      if (force) return true;
      const prev = byKey.get(`${account.site}:${account.account}`);
      if (!prev) return true;
      return prev.status === "error" && now - prev.fetchedAt >= 30_000;
    });
    if (!pending.length) return;

    let cursor = 0;
    const workers = Math.min(3, pending.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < pending.length) {
          signal.throwIfAborted();
          const account = pending[cursor++];
          await fetchOne(account);
        }
      }),
    );
  }

  cancel(): void {
    this.cancelled = true;
    this.queue.length = 0;
    this.queuedKeys.clear();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const dropped = this.pendingSaves.splice(0, this.pendingSaves.length);
    for (const item of dropped) item.resolve(undefined);
    this.controller.abort();
    this.controller = new AbortController();
    this.currentName = null;
  }

  close(): void {
    this.closed = true;
    this.cancel();
  }
}
