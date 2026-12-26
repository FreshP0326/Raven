export type SiteCategory = "二次元图库" | "社交与联邦" | "设计作品集" | "国内平台";
export const SITE_REGISTRY = [
  { id: "pixiv", name: "Pixiv", aliases: ["p站", "插画"], category: "二次元图库", tagline: "插画社区" },
  { id: "danbooru", name: "Danbooru", aliases: ["dan", "标签图库"], category: "二次元图库", tagline: "标签图库" },
  { id: "gelbooru", name: "Gelbooru", aliases: ["gel", "图库"], category: "二次元图库", tagline: "开放图库" },
  { id: "x", name: "X / Twitter", aliases: ["twitter", "推特"], category: "社交与联邦", tagline: "创作者主页" },
  { id: "misskey", name: "Misskey", aliases: ["联邦", "实例"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "mastodon", name: "Mastodon", aliases: ["长毛象", "联邦"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "bluesky", name: "Bluesky", aliases: ["bsky", "社交"], category: "社交与联邦", tagline: "创作者主页" },
  { id: "bilibili", name: "Bilibili", aliases: ["b站", "哔哩哔哩"], category: "国内平台", tagline: "创作者主页" },
  { id: "behance", name: "Behance", aliases: ["设计", "adobe"], category: "设计作品集", tagline: "暂不支持", unsupported: true },
  { id: "artstation", name: "ArtStation", aliases: ["art", "作品集"], category: "设计作品集", tagline: "暂不支持", unsupported: true },
  { id: "instagram", name: "Instagram", aliases: ["ig", "照片"], category: "社交与联邦", tagline: "暂不支持", unsupported: true },
  { id: "pinterest", name: "Pinterest", aliases: ["pin", "灵感"], category: "设计作品集", tagline: "暂不支持", unsupported: true },
] as const;
export type SiteId = typeof SITE_REGISTRY[number]["id"];
export const SITE_CATEGORIES: Array<"全部" | SiteCategory> = ["全部", "二次元图库", "社交与联邦", "设计作品集", "国内平台"];

export const downloads = {
  bilibili: ["https://www.bilibili.com/", "打开创作者主页（space.bilibili.com/UID）或动态/视频页面，复制地址栏链接。"],
} as const;
export function isPublicSite(id: SiteId): id is keyof typeof downloads {
  return id in downloads;
}
export function isUnsupportedSite(id: SiteId): boolean {
  const entry = SITE_REGISTRY.find((item) => item.id === id);
  return Boolean(entry && "unsupported" in entry && entry.unsupported);
}
