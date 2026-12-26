import { parse, type DefaultTreeAdapterMap } from "parse5";
import sharp from "sharp";
import { download, remoteResponse, webUrl } from "./collect-routes.js";
import { videoSource, type BookmarkInfo, type LinkTask } from "./links.js";

export function parsePage(html: string) {
  const fields = new Map<string, string>();
  function visit(node: DefaultTreeAdapterMap["node"]) {
    if ("tagName" in node && node.tagName === "meta") {
      const attrs = Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
      const key = (attrs.property || attrs.name || "").toLowerCase();
      if (attrs.content && !fields.has(key)) fields.set(key, attrs.content.trim().slice(0, 2048));
    }
    if ("tagName" in node && node.tagName === "title") {
      const first = node.childNodes[0];
      if (first && "value" in first) fields.set("title", first.value.trim().slice(0, 256));
    }
  }
  const nodes: DefaultTreeAdapterMap["node"][] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop()!;
    visit(node);
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!);
    }
  }
  return {
    title: fields.get("og:title") || fields.get("twitter:title") || fields.get("title"),
    site: fields.get("og:site_name"),
    author: fields.get("author") || fields.get("article:author"),
    image: fields.get("og:image:secure_url") || fields.get("og:image") || fields.get("twitter:image"),
  };
}

async function pageInfo(source: URL, signal: AbortSignal) {
  const { url, response } = await remoteResponse(source, signal);
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk).subarray(0, 512 * 1024 - length);
      chunks.push(bytes);
      length += bytes.length;
      if (length >= 512 * 1024 || bytes.toString().toLowerCase().includes("</head>")) break;
    }
    return { ...parsePage(Buffer.concat(chunks).toString("utf8")), url };
  } finally { response.destroy(); }
}

export async function bookmark(task: LinkTask, cancel: AbortSignal) {
  const url = webUrl(task.url);
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(12_000)]);
  const page = await pageInfo(url, signal).catch(() => null);
  cancel.throwIfAborted();
  const video = task.kind === "video" ? videoSource(page?.url ?? url) ?? videoSource(url) : null;
  const info: BookmarkInfo = {
    url: url.href, title: (task.title?.trim() || page?.title || url.hostname).slice(0, 256),
    site: (video?.site || page?.site || url.hostname).slice(0, 100),
    author: page?.author?.slice(0, 120), player: video?.player,
  };
  let image = page?.image || video?.cover;
  if (video && (video.site === "Vimeo" || video.site === "YouTube") && (!page?.title || !image)) {
    try {
      const base = video.site === "Vimeo" ? "https://vimeo.com/api/oembed.json" : "https://www.youtube.com/oembed";
      const endpoint = new URL(base);
      endpoint.searchParams.set("url", url.href);
      endpoint.searchParams.set("format", "json");
      const data = JSON.parse((await download(endpoint, signal, 65536)).toString());
      if (!task.title && typeof data.title === "string") info.title = data.title.slice(0, 256);
      if (typeof data.author_name === "string") info.author = data.author_name.slice(0, 120);
      if (typeof data.thumbnail_url === "string") image = data.thumbnail_url;
    } catch { /* The original URL remains usable when oEmbed is unavailable. */ }
  }
  let cover: Buffer | undefined;
  if (image) {
    try {
      const bytes = await download(webUrl(new URL(image, page?.url ?? url).href), signal, 8 * 1024 * 1024);
      const input = sharp(bytes, { limitInputPixels: 32_000_000 });
      const { format } = await input.metadata();
      if (format && ["jpeg", "png", "webp", "gif", "avif", "heif"].includes(format)) {
        cover = await input.rotate().resize(640, 400, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
        info.cover = true;
      }
    } catch { /* Covers are optional. */ }
  }
  cancel.throwIfAborted();
  return { info, cover };
}
