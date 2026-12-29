export const sites = {
  gelbooru: "Gelbooru",
  danbooru: "Danbooru",
  pixiv: "Pixiv",
  x: "X",
  misskey: "Misskey",
  mastodon: "Mastodon",
  bluesky: "Bluesky",
  bilibili: "Bilibili",
  gallery: "gallery-dl 站点与自定义网址",
} as const;

export type Provider = keyof typeof sites;
export type PrimarySyncProvider = Exclude<Provider, "gallery">;
export type AccountPreference = { provider: Provider; tag: string; enabled: boolean };
export type Subscription = { accounts?: AccountPreference[]; mode: "priority" | "all"; order: Provider[]; review: boolean };

export const PRIMARY_SYNC_PROVIDERS: readonly PrimarySyncProvider[] = [
  "gelbooru",
  "danbooru",
  "pixiv",
  "x",
  "misskey",
  "mastodon",
  "bluesky",
  "bilibili",
];

export const VIDEO_GATED_PROVIDERS: ReadonlySet<Provider> = new Set<Provider>([
  "x",
  "misskey",
  "mastodon",
  "bluesky",
  "bilibili",
]);

export function isVideoGatedProvider(provider: Provider): boolean {
  return VIDEO_GATED_PROVIDERS.has(provider);
}

export const defaultSubscription: Subscription = {
  mode: "priority", order: ["gelbooru"], review: false,
};

export function isSubscription(value: unknown, personal = false): value is Subscription {
  return !!value && typeof value === "object" && "mode" in value && (value.mode === "priority" || value.mode === "all")
    && "review" in value && typeof value.review === "boolean"
    && "order" in value && Array.isArray(value.order) && (personal || value.order.length > 0)
    && (!("accounts" in value) || (personal && Array.isArray(value.accounts) && value.accounts.every(account =>
      account && typeof account.provider === "string" && Object.hasOwn(sites, account.provider)
      && typeof account.tag === "string" && typeof account.enabled === "boolean")))
    && value.order.every(key => typeof key === "string" && Object.hasOwn(sites, key))
    && new Set(value.order).size === value.order.length;
}

export const galleryDomains = {
  pinterest: "pinterest.com", instagram: "instagram.com", artstation: "artstation.com", behance: "behance.net",
} as const;
export type GallerySite = keyof typeof galleryDomains;
export function isGallerySite(site: string): site is GallerySite {
  return Object.hasOwn(galleryDomains, site);
}

export function gallerySiteForUrl(url: URL): GallerySite | undefined {
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      [...url.searchParams.keys()].some(key => /token|auth|secret|pass|key|signature|cookie/i.test(key))) return;
  const host = url.hostname.replace(/^www\./, "");
  return (Object.keys(galleryDomains) as GallerySite[]).find(site => galleryDomains[site] === host);
}

export const UNSUPPORTED_SYNC_MESSAGE = "请使用完整的 Pinterest 地址，不支持 pin.it 短链接";
function isUnsupportedSyncHost(host: string) {
  return /(^|\.)pin\.it\.?$/i.test(host);
}

export function isUnsupportedSyncUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && isUnsupportedSyncHost(parsed.hostname);
  } catch {
    return false;
  }
}

export const KNOWN_MISSKEY_HOSTS: ReadonlySet<string> = new Set([
  "misskey.io",
  "misskey.design",
  "misskey.art",
  "sushi.ski",
  "nijimiss.moe",
]);

export const KNOWN_MASTODON_HOSTS: ReadonlySet<string> = new Set([
  "pawoo.net",
  "baraag.net",
  "mastodon.social",
  "mastodon.art",
  "mstdn.jp",
  "fedibird.com",
  "aethy.com",
]);

export const X_RESERVED_PATHS: ReadonlySet<string> = new Set([
  "i",
  "intent",
  "home",
  "explore",
  "search",
  "hashtag",
  "share",
  "settings",
  "messages",
  "notifications",
  "compose",
  "login",
  "signup",
  "tos",
  "privacy",
  "about",
  "help",
  "status",
  "statuses",
  "web",
]);

const NON_FEDERATED_HOSTS: ReadonlySet<string> = new Set([
  "x.com",
  "twitter.com",
  "bsky.app",
  "bilibili.com",
  "space.bilibili.com",
  "t.bilibili.com",
  "pixiv.net",
  "danbooru.donmai.us",
  "gelbooru.com",
]);

function isSafePublicHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || !host.includes(".")) return false;
  if (
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return false;
  }
  // Reject IPv4 and IPv6 literals without Node dependencies.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(host);
}

function isNonFederatedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  if (Object.values(galleryDomains).some(domain => host === domain || host.endsWith("." + domain)) || isUnsupportedSyncHost(host) || NON_FEDERATED_HOSTS.has(host)) return true;
  return [...NON_FEDERATED_HOSTS].some((d) => host.endsWith("." + d));
}

function parsePublicHttpUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) {
    return null;
  }
  if (!isSafePublicHostname(url.hostname)) return null;
  if (isUnsupportedSyncHost(url.hostname)) return null;
  return url;
}

export interface ParsedCreatorHomepage {
  provider: Provider;
  gallerySite?: GallerySite;
  tag: string;
  label: string;
}

export function parseCreatorHomepageUrl(raw: string): ParsedCreatorHomepage | null {
  const url = parsePublicHttpUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  const gallerySite = gallerySiteForUrl(url);
  if (gallerySite) {
    const match = path.match(/^\/([a-z0-9_.-]{1,100})\/?$/i);
    if (!match || /^(?:login|accounts|explore|search|pin|p|gallery|artwork|reels?|settings|saved|feed)$/i.test(match[1])) return null;
    return { provider: "gallery", gallerySite, tag: url.origin + path, label: match[1] };
  }

  // Pixiv
  if (host === "pixiv.net" || host === "www.pixiv.net") {
    const userMatch = path.match(/^\/(?:en\/)?users\/(\d+)(?:\/(artworks|illustrations|manga))?\/?$/i);
    if (userMatch) {
      const id = userMatch[1];
      const tab = userMatch[2]?.toLowerCase();
      if (tab === "illustrations" || tab === "manga") {
        return { provider: "pixiv", tag: `https://www.pixiv.net/users/${id}/${tab}`, label: `Pixiv ${id}` };
      }
      return { provider: "pixiv", tag: id, label: `Pixiv ${id}` };
    }
    if (/^\/member(?:_illust)?\.php$/i.test(path)) {
      const id = url.searchParams.get("id") ?? "";
      if (/^\d+$/.test(id)) return { provider: "pixiv", tag: id, label: `Pixiv ${id}` };
    }
    return null;
  }

  // Danbooru
  if (host === "danbooru.donmai.us" && path === "/posts") {
    const tags = url.searchParams.get("tags")?.trim();
    if (tags && !/[\r\n\0]/.test(tags)) return { provider: "danbooru", tag: tags, label: tags };
    return null;
  }

  // Gelbooru
  if (host === "gelbooru.com" && path === "/index.php" && url.searchParams.get("page") === "post" && url.searchParams.get("s") === "list") {
    const tags = url.searchParams.get("tags")?.trim();
    if (tags && !/[\r\n\0]/.test(tags)) return { provider: "gelbooru", tag: tags, label: tags };
    return null;
  }

  // X / Twitter
  if (
    host === "x.com" ||
    host === "www.x.com" ||
    host === "mobile.x.com" ||
    host === "twitter.com" ||
    host === "www.twitter.com" ||
    host === "mobile.twitter.com"
  ) {
    const userIdMatch = path.match(/^\/i\/user\/(\d+)\/?$/i);
    if (userIdMatch) {
      return { provider: "x", tag: `https://x.com/i/user/${userIdMatch[1]}`, label: `X ${userIdMatch[1]}` };
    }
    const handleMatch = path.match(/^\/([A-Za-z0-9_]{1,15})(?:\/(?:media|tweets|posts))?\/?$/i);
    if (handleMatch && !X_RESERVED_PATHS.has(handleMatch[1].toLowerCase())) {
      const handle = handleMatch[1].toLowerCase();
      return { provider: "x", tag: `https://x.com/${handle}`, label: `@${handle}` };
    }
    return null;
  }

  // Bluesky
  if (host === "bsky.app" || host === "www.bsky.app") {
    const match = path.match(/^\/profile\/([A-Za-z0-9._:-]{1,253})(?:\/(?:media|posts|video))?\/?$/i);
    if (match) {
      const actor = match[1].toLowerCase();
      if (actor.startsWith("did:") || actor.includes(".")) {
        return { provider: "bluesky", tag: `https://bsky.app/profile/${actor}`, label: `@${actor}` };
      }
    }
    return null;
  }

  // Bilibili
  if (host === "space.bilibili.com") {
    const match = path.match(/^\/(\d+)(?:\/(?:dynamic|article|upload\/opus|video|upload\/video))?\/?$/i);
    if (match) {
      const mid = match[1];
      return { provider: "bilibili", tag: `https://space.bilibili.com/${mid}`, label: `Bilibili ${mid}` };
    }
    return null;
  }

  // Misskey (known hosts only for auto-detection)
  if (KNOWN_MISSKEY_HOSTS.has(host)) {
    const userMatch = path.match(/^\/@([A-Za-z0-9_.-]{1,64})(?:\/(?:notes|media))?\/?$/i);
    if (userMatch) {
      return {
        provider: "misskey",
        tag: `https://${host}/@${userMatch[1]}`,
        label: `@${userMatch[1]}@${host}`,
      };
    }
    const idMatch = path.match(/^\/users\/([A-Za-z0-9_-]{1,64})(?:\/(?:notes|media))?\/?$/i);
    if (idMatch) {
      return {
        provider: "misskey",
        tag: `https://${host}/users/${idMatch[1]}`,
        label: `${idMatch[1]}@${host}`,
      };
    }
    return null;
  }

  // Mastodon (known hosts only for auto-detection)
  if (KNOWN_MASTODON_HOSTS.has(host)) {
    const match = path.match(/^(?:\/web)?\/(?:@|users\/)([A-Za-z0-9_.-]{1,64})(?:\/(?:media|with_replies))?\/?$/i);
    if (match) {
      return {
        provider: "mastodon",
        tag: `https://${host}/@${match[1]}`,
        label: `@${match[1]}@${host}`,
      };
    }
    return null;
  }

  return null;
}

export function normalizeProviderSource(provider: Provider, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error("来源标签或链接无效");
  }
  if (isUnsupportedSyncUrl(trimmed)) {
    throw new Error(UNSUPPORTED_SYNC_MESSAGE);
  }

  if (provider === "gelbooru" || provider === "danbooru") {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = parseCreatorHomepageUrl(trimmed);
      if (parsed && parsed.provider === provider) return parsed.tag;
    }
    return trimmed;
  }

  if (provider === "pixiv") {
    if (/^\d+$/.test(trimmed)) return trimmed;
    const url = parsePublicHttpUrl(trimmed);
    if (url && (url.hostname.toLowerCase() === "pixiv.net" || url.hostname.toLowerCase() === "www.pixiv.net")) {
      const home = parseCreatorHomepageUrl(trimmed);
      if (home?.provider === "pixiv") return home.tag;
      const normalizedPath = url.pathname.replace(/^\/en\//i, "/");
      if (/^\/(?:user\/\d+\/series\/\d+|users\/\d+\/bookmarks\/artworks|tags\/[^?#]+\/artworks|artworks\/\d+)\/?$/i.test(normalizedPath)) {
        return `https://www.pixiv.net${normalizedPath}`;
      }
    }
    throw new Error("请填写 Pixiv 用户 ID、主页、作品、标签或收藏夹网址");
  }

  if (provider === "x") {
    if (/^@[A-Za-z0-9_]{1,15}$/.test(trimmed)) {
      const handle = trimmed.slice(1).toLowerCase();
      if (X_RESERVED_PATHS.has(handle)) throw new Error("请输入有效的 X 创作者主页链接或 @用户名");
      return `https://x.com/${handle}`;
    }
    const parsed = parseCreatorHomepageUrl(trimmed);
    if (parsed?.provider === "x") return parsed.tag;
    throw new Error("请填写 X 创作者主页链接（如 https://x.com/用户名）或 @用户名");
  }

  if (provider === "misskey") {
    const url = parsePublicHttpUrl(trimmed);
    if (url && url.protocol === "https:" && !isNonFederatedHost(url.hostname)) {
      const host = url.hostname.toLowerCase();
      if ([...url.searchParams.keys()].some((k) => /token|auth|secret|pass|key|signature|cookie/i.test(k))) {
        throw new Error("请使用无认证参数的公开 Misskey 主页地址");
      }
      const userMatch = url.pathname.match(/^\/@([A-Za-z0-9_.-]{1,64})(?:\/(?:notes|media))?\/?$/i);
      if (userMatch) return `https://${host}/@${userMatch[1]}`;
      const idMatch = url.pathname.match(/^\/users\/([A-Za-z0-9_-]{1,64})(?:\/(?:notes|media))?\/?$/i);
      if (idMatch) return `https://${host}/users/${idMatch[1]}`;
    }
    throw new Error("请填写公开 HTTPS Misskey 创作者主页（如 https://misskey.io/@用户名）");
  }

  if (provider === "mastodon") {
    const url = parsePublicHttpUrl(trimmed);
    if (url && url.protocol === "https:" && !isNonFederatedHost(url.hostname)) {
      const host = url.hostname.toLowerCase();
      if ([...url.searchParams.keys()].some((k) => /token|auth|secret|pass|key|signature|cookie/i.test(k))) {
        throw new Error("请使用无认证参数的公开 Mastodon 主页地址");
      }
      const match = url.pathname.match(/^(?:\/web)?\/(?:@|users\/)([A-Za-z0-9_.-]{1,64})(?:\/(?:media|with_replies))?\/?$/i);
      if (match) return `https://${host}/@${match[1]}`;
    }
    throw new Error("请填写公开 HTTPS Mastodon 创作者主页（如 https://mastodon.social/@用户名）");
  }

  if (provider === "bluesky") {
    if (/^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/i.test(trimmed)) {
      return `https://bsky.app/profile/${trimmed.toLowerCase()}`;
    }
    const bare = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
    if (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(bare)) {
      return `https://bsky.app/profile/${bare.toLowerCase()}`;
    }
    const parsed = parseCreatorHomepageUrl(trimmed);
    if (parsed?.provider === "bluesky") return parsed.tag;
    throw new Error("请填写 Bluesky 创作者主页（如 https://bsky.app/profile/handle）或 @handle");
  }

  if (provider === "bilibili") {
    if (/^\d+$/.test(trimmed)) return `https://space.bilibili.com/${trimmed}`;
    const parsed = parseCreatorHomepageUrl(trimmed);
    if (parsed?.provider === "bilibili") return parsed.tag;
    throw new Error("请填写 Bilibili 创作者主页（如 https://space.bilibili.com/UID）或数字 UID");
  }

  return trimmed;
}

export function extractScrapedAccounts(urls: readonly string[]): Map<PrimarySyncProvider, Set<string>> {
  const result = new Map<PrimarySyncProvider, Set<string>>();
  for (const raw of urls) {
    const parsed = parseCreatorHomepageUrl(raw);
    if (!parsed) continue;
    if (parsed.provider === "gallery" || parsed.provider === "gelbooru" || parsed.provider === "danbooru") continue;
    const set = result.get(parsed.provider) ?? new Set<string>();
    set.add(parsed.tag);
    result.set(parsed.provider, set);
  }
  return result;
}

export type ArtistMatch = { provider: "gelbooru" | "danbooru"; tag: string };
export type HomepageMatches = {
  candidates: ArtistMatch[];
  preferred: ArtistMatch | null;
  warning?: string;
};
