import type { GalleryItem, ItemDetails } from "./types";

const providers = ["Gelbooru", "Danbooru", "Pixiv", "Yande.re", "Konachan"];

export function artworkTitle(item: GalleryItem, details: ItemDetails | null) {
  const filename = item.name.toLowerCase().endsWith("." + item.ext.toLowerCase()) || !item.ext
    ? item.name : item.name + "." + item.ext;
  let url: URL | undefined;
  try {
    if (details?.sourceUrl && /^https?:\/\//i.test(details.sourceUrl)) url = new URL(details.sourceUrl);
  } catch { /* Imported links may be incomplete. */ }
  const key = details?.sourceKeys?.find(value => /^(gelbooru|danbooru|pixiv):\d+/i.test(value));
  const source = key ?? url?.hostname ?? item.name;
  const provider = providers.find(name => source.toLowerCase().includes(name.toLowerCase()))
    ?? providers.find(name => item.name.toLowerCase().includes(name.toLowerCase()));
  const stem = filename.slice(0, filename.length - (item.ext ? item.ext.length + 1 : 0));
  const id = key?.split(":")[1] ?? url?.pathname.match(/\/(?:posts|artworks)\/(\d+)/)?.[1]
    ?? url?.searchParams.get("id") ?? stem.match(/(?:^|[^a-z0-9])(\d{4,12})(?![a-z0-9])/i)?.[1];
  const clean = stem.replace(/[a-f\d]{24,}/gi, "").replace(/^[\s._-]+|[\s._-]+$/g, "");
  const title = provider && id && /^\d+$/.test(id) ? "#" + id : clean || "#" + item.id.slice(0, 8);
  return { filename, title, source: provider ?? url?.hostname.replace(/^www\./, ""), url };
}
