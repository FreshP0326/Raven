export const galleryChannels = {
  pixiv: { recommended: "推荐", discovery: "发现", following: "关注新作", latest: "全站新作", popular: "排行榜", favorites: "收藏" },
  danbooru: { latest: "最新", hot: "Hot", popular: "Popular", favorites: "收藏" },
  gelbooru: { latest: "最新", popular: "高分", favorites: "收藏" },
} as const;

export type OnlineGallerySource = keyof typeof galleryChannels;
type Channels = typeof galleryChannels;
export type GalleryMode = "search" | { [S in OnlineGallerySource]: keyof Channels[S] }[OnlineGallerySource];

export function isChannel(source: OnlineGallerySource, mode: string): mode is GalleryMode {
  return mode === "search" || Object.hasOwn(galleryChannels[source], mode);
}

export function isPixivFeed(source: OnlineGallerySource, mode: GalleryMode) {
  return source === "pixiv" && (mode === "recommended" || mode === "discovery" || mode === "following" || mode === "latest");
}

export function requiresAccount(source: OnlineGallerySource, mode: GalleryMode) {
  return mode === "favorites" || isPixivFeed(source, mode);
}
