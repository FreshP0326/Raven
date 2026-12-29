export const SITE_REGISTRY = [
  { id: "pixiv", name: "Pixiv", aliases: ["p站", "插画"], category: "二次元图库", tagline: "插画社区" },
  { id: "danbooru", name: "Danbooru", aliases: ["dan", "标签图库"], category: "二次元图库", tagline: "标签图库" },
  { id: "gelbooru", name: "Gelbooru", aliases: ["gel", "图库"], category: "二次元图库", tagline: "开放图库" },
  { id: "x", name: "X / Twitter", aliases: ["twitter", "推特"], category: "社交与联邦", tagline: "创作者主页" },
  { id: "misskey", name: "Misskey", aliases: ["联邦", "实例"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "mastodon", name: "Mastodon", aliases: ["长毛象", "联邦"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "bluesky", name: "Bluesky", aliases: ["bsky", "社交"], category: "社交与联邦", tagline: "创作者主页" },
  { id: "bilibili", name: "Bilibili", aliases: ["b站", "哔哩哔哩"], category: "国内平台", tagline: "创作者主页" },
  { id: "behance", name: "Behance", aliases: ["设计", "adobe"], category: "设计作品集", tagline: "gallery-dl" },
  { id: "artstation", name: "ArtStation", aliases: ["art", "作品集"], category: "设计作品集", tagline: "gallery-dl" },
  { id: "instagram", name: "Instagram", aliases: ["ig", "照片"], category: "社交与联邦", tagline: "gallery-dl" },
  { id: "pinterest", name: "Pinterest", aliases: ["pin", "灵感"], category: "设计作品集", tagline: "gallery-dl" },
] as const;
export type SiteId = typeof SITE_REGISTRY[number]["id"];
export const siteDomains: Record<SiteId, string> = {
  pixiv: "pixiv.net", danbooru: "danbooru.donmai.us", gelbooru: "gelbooru.com",
  x: "x.com twitter.com", misskey: "misskey.io nijimiss.moe", mastodon: "mastodon.social pawoo.net mstdn.jp",
  bluesky: "bsky.app", bilibili: "bilibili.com", behance: "behance.net",
  artstation: "artstation.com", instagram: "instagram.com", pinterest: "pinterest.com",
};
