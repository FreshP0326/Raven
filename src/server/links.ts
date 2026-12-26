/** Shared URL classification. Player URLs are constructed only for supported hosts. */
export type LinkKind = "bookmark" | "video" | "image" | "audio" | "movie" | "file";
export const linkLabels: Record<LinkKind, string> = {
  bookmark: "网页书签", video: "视频书签", image: "下载原图", audio: "下载音频", movie: "下载视频", file: "下载文件",
};
export interface LinkInput { url: string; kind: LinkKind; title?: string }
export interface BookmarkInfo { url: string; title: string; site: string; author?: string; cover?: boolean; player?: string }
export interface LinkTask extends LinkInput {
  state: "queued" | "downloading" | "saving" | "done" | "failed" | "canceled";
  filename?: string;
  received: number;
  total?: number;
  itemId?: string;
  error?: string;
  uncertain?: boolean;
}
export interface LinkBatch {
  id: string;
  profileId: string;
  folderId: string | null;
  label: string;
  tasks: LinkTask[];
  finished: boolean;
  warning?: string;
}

export function videoSource(url: URL) {
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "youtube.com" || host === "youtu.be" || host === "youtube-nocookie.com") {
    const id = host === "youtu.be" ? parts[0] : /^(shorts|live|embed)$/.test(parts[0] ?? "") ? parts[1] : url.searchParams.get("v");
    if (id && /^[\w-]{11}$/.test(id)) {
      const start = url.searchParams.get("t") || url.searchParams.get("start");
      return { site: "YouTube", player: "https://www.youtube-nocookie.com/embed/" + id + (start && /^\d+s?$/.test(start) ? "?start=" + parseInt(start, 10) : ""),
        cover: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg" };
    }
  }
  if (host === "b23.tv" && parts[0]) return { site: "Bilibili" };
  if (host === "bilibili.com" || host === "player.bilibili.com") {
    const id = parts[0] === "video" ? parts[1] : url.searchParams.get("bvid");
    if (id && /^(BV[a-zA-Z0-9]{10}|av\d+)$/.test(id)) {
      const key = id.startsWith("BV") ? "bvid=" + id : "aid=" + id.slice(2);
      const page = url.searchParams.get("p");
      return { site: "Bilibili", player: "https://player.bilibili.com/player.html?autoplay=0&" + key + (page && /^\d+$/.test(page) ? "&page=" + page : "") };
    }
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const id = parts.find(part => /^\d+$/.test(part));
    if (id) return { site: "Vimeo", player: "https://player.vimeo.com/video/" + id };
  }
  return null;
}

export function classifyLink(url: URL): LinkKind {
  if (videoSource(url)) return "video";
  if (/\.(png|jpe?g|webp|gif|tiff?|avif|bmp)$/i.test(url.pathname)) return "image";
  if (/\.(mp3|wav|flac|ogg|aac|m4a|opus|aiff?)$/i.test(url.pathname)) return "audio";
  if (/\.(mp4|webm|mov|mkv|avi|m4v|mpeg|mpg|ogv|wmv)$/i.test(url.pathname)) return "movie";
  if (/\.(pdf|psd|psb|zip|7z|rar|ttf|otf|woff2?)$/i.test(url.pathname)) return "file";
  return "bookmark";
}

export function linkName(url: URL, title?: string) {
  let leaf = url.pathname.split("/").filter(Boolean).at(-1) || url.hostname;
  try { leaf = decodeURIComponent(leaf); } catch { /* Keep the escaped path. */ }
  const name = Array.from((title?.trim() || leaf).replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")).slice(0, 96).join("").replace(/[. ]+$/, "");
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? "_" + name : name || "未命名";
}
