export type SiteCategory = "二次元图库" | "社交与联邦" | "设计作品集" | "国内平台";
export const SITE_REGISTRY = [
  { id: "pixiv", name: "Pixiv", aliases: ["p站", "插画"], category: "二次元图库", tagline: "插画社区" },
  { id: "danbooru", name: "Danbooru", aliases: ["dan", "标签图库"], category: "二次元图库", tagline: "标签图库" },
  { id: "gelbooru", name: "Gelbooru", aliases: ["gel", "图库"], category: "二次元图库", tagline: "开放图库" },
  { id: "x", name: "X / Twitter", aliases: ["twitter", "推特"], category: "社交与联邦", tagline: "社交网络" },
  { id: "misskey", name: "Misskey", aliases: ["联邦", "实例"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "mastodon", name: "Mastodon", aliases: ["长毛象", "联邦"], category: "社交与联邦", tagline: "联邦实例", multiInstance: true },
  { id: "bluesky", name: "Bluesky", aliases: ["bsky", "社交"], category: "社交与联邦", tagline: "社交网络" },
  { id: "bilibili", name: "Bilibili", aliases: ["b站", "哔哩哔哩"], category: "国内平台", tagline: "国内平台" },
  { id: "behance", name: "Behance", aliases: ["设计", "adobe"], category: "设计作品集", tagline: "设计作品集" },
  { id: "artstation", name: "ArtStation", aliases: ["art", "作品集"], category: "设计作品集", tagline: "设计作品集" },
  { id: "instagram", name: "Instagram", aliases: ["ig", "照片"], category: "社交与联邦", tagline: "社交网络" },
  { id: "pinterest", name: "Pinterest", aliases: ["pin", "灵感"], category: "设计作品集", tagline: "灵感图库" },
] as const;
export type SiteId = typeof SITE_REGISTRY[number]["id"];
export const SITE_CATEGORIES: Array<"全部" | SiteCategory> = ["全部", "二次元图库", "社交与联邦", "设计作品集", "国内平台"];

export const downloads = {
  bilibili: ["https://www.bilibili.com/", "打开视频详情，点「分享 → 复制链接」。如果是 b23.tv 短链，先在浏览器中打开，再复制跳转后的 www.bilibili.com/video/ 地址。"],
  behance: ["https://www.behance.net/", "点进单个项目，再点 Share → Copy Link，或复制地址栏中包含 /gallery/ 的链接。"],
  artstation: ["https://www.artstation.com/", "打开作品大图，复制地址栏里的 www.artstation.com/artwork/… 链接。不要复制图片 CDN 或画师主页地址。"],
  instagram: ["https://www.instagram.com/", "打开公开帖子，点右上角「⋯ → 复制链接」。帖子地址通常包含 /p/ 或 /reel/。"],
  pinterest: ["https://www.pinterest.com/", "打开单个 Pin，点分享图标并复制链接。若得到 pin.it 短链，先打开，再复制含 /pin/ 的完整网址。"],
} as const;
export function isPublicSite(id: SiteId): id is keyof typeof downloads {
  return id in downloads;
}
