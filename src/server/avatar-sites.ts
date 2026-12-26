export const avatarSites = {
  pixiv: "Pixiv",
  x: "X (Twitter)",
  fanbox: "FANBOX",
  bluesky: "Bluesky",
  misskey: "Misskey",
  mastodon: "Pawoo / Mastodon",
  tumblr: "Tumblr",
} as const;

export type AvatarSite = keyof typeof avatarSites;

export const DEFAULT_AVATAR_ORDER: readonly AvatarSite[] = [
  "pixiv",
  "x",
  "fanbox",
  "bluesky",
  "misskey",
  "mastodon",
  "tumblr",
];

export type AvatarPolicy = {
  autoFetchOnImport: boolean;
  order: AvatarSite[];
};

export const defaultAvatarPolicy: AvatarPolicy = {
  autoFetchOnImport: true,
  order: [...DEFAULT_AVATAR_ORDER],
};

export type CreatorAvatarRef =
  | { kind: "social"; hash: string; site: AvatarSite; account: string; fetchedAt: number }
  | { kind: "asset"; id: string; name: string; ext: string; modificationTime: number };

export interface AvatarAccount {
  site: AvatarSite;
  account: string;
  label: string;
  profileUrl: string;
}

export const MASTODON_AVATAR_HOSTS = [
  "pawoo.net",
  "baraag.net",
  "mastodon.social",
  "mstdn.jp",
  "fedibird.com",
] as const;

const X_RESERVED = new Set([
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

const FANBOX_RESERVED_SUBDOMAINS = new Set(["www", "api", "downloads", "accounts"]);

const TUMBLR_RESERVED_SUBDOMAINS = new Set(["www", "api", "assets", "static", "media", "64.media"]);

const TUMBLR_RESERVED_PATHS = new Set([
  "blog",
  "explore",
  "tagged",
  "search",
  "dashboard",
  "login",
  "register",
  "about",
  "policy",
  "privacy",
  "settings",
  "communities",
  "theme",
]);

export function isAvatarSite(value: unknown): value is AvatarSite {
  return typeof value === "string" && Object.hasOwn(avatarSites, value);
}

export function isAvatarPolicy(value: unknown): value is AvatarPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.autoFetchOnImport !== "boolean") return false;
  if (!Array.isArray(record.order) || record.order.length === 0) return false;
  if (!record.order.every(isAvatarSite)) return false;
  return new Set(record.order).size === record.order.length;
}

export function normalizeAvatarPolicy(value: unknown): AvatarPolicy {
  if (isAvatarPolicy(value)) {
    return { autoFetchOnImport: value.autoFetchOnImport, order: [...value.order] };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { autoFetchOnImport: defaultAvatarPolicy.autoFetchOnImport, order: [...DEFAULT_AVATAR_ORDER] };
  }
  const record = value as Record<string, unknown>;
  const autoFetchOnImport =
    typeof record.autoFetchOnImport === "boolean"
      ? record.autoFetchOnImport
      : defaultAvatarPolicy.autoFetchOnImport;
  const rawOrder = Array.isArray(record.order)
    ? [...new Set(record.order.filter(isAvatarSite))]
    : [];
  return {
    autoFetchOnImport,
    order: rawOrder.length > 0 ? rawOrder : [...DEFAULT_AVATAR_ORDER],
  };
}

export function avatarSiteRank(order: readonly AvatarSite[], site: AvatarSite): number {
  const index = order.indexOf(site);
  if (index >= 0) return index;
  const fallbackIndex = DEFAULT_AVATAR_ORDER.indexOf(site);
  return order.length + (fallbackIndex >= 0 ? fallbackIndex : DEFAULT_AVATAR_ORDER.length);
}

export function parseSocialAvatarUrl(raw: string, hintProvider?: string): AvatarAccount | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;

  if (hintProvider === "pixiv" && /^\d+$/.test(trimmed)) {
    return {
      site: "pixiv",
      account: trimmed,
      label: `ID ${trimmed}`,
      profileUrl: `https://www.pixiv.net/users/${trimmed}`,
    };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    return null;
  }

  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  // Pixiv
  if (host === "pixiv.net" || host === "www.pixiv.net") {
    const usersMatch = path.match(/^\/(?:en\/)?users\/(\d+)(?:\/|$)/i);
    if (usersMatch) {
      const id = usersMatch[1];
      return {
        site: "pixiv",
        account: id,
        label: `ID ${id}`,
        profileUrl: `https://www.pixiv.net/users/${id}`,
      };
    }
    if (/^\/member(?:_illust)?\.php$/i.test(path)) {
      const id = url.searchParams.get("id") ?? "";
      if (/^\d+$/.test(id)) {
        return {
          site: "pixiv",
          account: id,
          label: `ID ${id}`,
          profileUrl: `https://www.pixiv.net/users/${id}`,
        };
      }
    }
    return null;
  }

  // X (Twitter)
  if (host === "x.com" || host === "www.x.com" || host === "mobile.x.com" || host === "twitter.com" || host === "www.twitter.com" || host === "mobile.twitter.com") {
    const handleMatch = path.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    if (!handleMatch) return null;
    const handle = handleMatch[1];
    if (X_RESERVED.has(handle.toLowerCase())) return null;
    return {
      site: "x",
      account: handle.toLowerCase(),
      label: `@${handle}`,
      profileUrl: `https://x.com/${handle}`,
    };
  }

  // FANBOX
  if (host === "fanbox.cc" || host === "www.fanbox.cc") {
    const match = path.match(/^\/@([A-Za-z0-9_-]{1,64})(?:\/|$)/);
    if (!match) return null;
    const id = match[1];
    return {
      site: "fanbox",
      account: id.toLowerCase(),
      label: `${id}.fanbox.cc`,
      profileUrl: `https://${id}.fanbox.cc/`,
    };
  }
  if (host.endsWith(".fanbox.cc")) {
    const sub = host.slice(0, -".fanbox.cc".length);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sub) || FANBOX_RESERVED_SUBDOMAINS.has(sub)) return null;
    return {
      site: "fanbox",
      account: sub.toLowerCase(),
      label: `${sub}.fanbox.cc`,
      profileUrl: `https://${sub}.fanbox.cc/`,
    };
  }

  // Bluesky
  if (host === "bsky.app") {
    const match = path.match(/^\/profile\/([A-Za-z0-9._:-]{1,253})(?:\/|$)/);
    if (!match) return null;
    const actor = match[1];
    if (!actor.startsWith("did:") && !actor.includes(".")) return null;
    return {
      site: "bluesky",
      account: actor.toLowerCase(),
      label: `@${actor}`,
      profileUrl: `https://bsky.app/profile/${actor}`,
    };
  }

  // Misskey
  if (host === "misskey.io") {
    const match = path.match(/^\/@([A-Za-z0-9_]{1,64})(?:\/|$)/);
    if (!match) return null;
    const user = match[1];
    return {
      site: "misskey",
      account: user.toLowerCase(),
      label: `@${user}@misskey.io`,
      profileUrl: `https://misskey.io/@${user}`,
    };
  }

  // Mastodon (allowlisted hosts only)
  if ((MASTODON_AVATAR_HOSTS as readonly string[]).includes(host)) {
    const match = path.match(/^\/@([A-Za-z0-9_]{1,64})(?:\/|$)/);
    if (!match) return null;
    const user = match[1];
    return {
      site: "mastodon",
      account: `${host}/@${user.toLowerCase()}`,
      label: `@${user}@${host}`,
      profileUrl: `https://${host}/@${user}`,
    };
  }

  // Tumblr
  if (host === "tumblr.com" || host === "www.tumblr.com") {
    const blogPath = path.match(/^\/blog\/(?:view\/)?([A-Za-z0-9-]{1,64})(?:\/|$)/i);
    if (blogPath) {
      const blog = blogPath[1];
      return {
        site: "tumblr",
        account: blog.toLowerCase(),
        label: `${blog}.tumblr.com`,
        profileUrl: `https://${blog}.tumblr.com/`,
      };
    }
    const directPath = path.match(/^\/([A-Za-z0-9-]{1,64})(?:\/|$)/);
    if (!directPath) return null;
    const blog = directPath[1];
    if (TUMBLR_RESERVED_PATHS.has(blog.toLowerCase())) return null;
    return {
      site: "tumblr",
      account: blog.toLowerCase(),
      label: `${blog}.tumblr.com`,
      profileUrl: `https://${blog}.tumblr.com/`,
    };
  }
  if (host.endsWith(".tumblr.com")) {
    const blog = host.slice(0, -".tumblr.com".length);
    if (!/^[A-Za-z0-9-]{1,64}$/.test(blog) || TUMBLR_RESERVED_SUBDOMAINS.has(blog)) return null;
    return {
      site: "tumblr",
      account: blog.toLowerCase(),
      label: `${blog}.tumblr.com`,
      profileUrl: `https://${blog}.tumblr.com/`,
    };
  }

  return null;
}
