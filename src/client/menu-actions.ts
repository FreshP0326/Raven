import { api } from "./api";
import type { GalleryItem, ItemPage } from "./types";
export async function scopeItems(scope: Record<string, string>) {
  const params = new URLSearchParams({ ...scope, limit: "100", sort: "name" });
  const items: GalleryItem[] = [];
  for (;;) {
    const page = await api<ItemPage>("/api/items?" + params);
    items.push(...page.items);
    if (!page.nextCursor) return items;
    params.set("cursor", page.nextCursor);
  }
}
export async function exportZip(input: GalleryItem[] | Record<string, string>) {
  const items = Array.isArray(input) ? input : await scopeItems(input);
  if (!items.length) throw new Error("没有可导出的素材");
  const { Zip, ZipPassThrough } = await import("fflate");
  const chunks: BlobPart[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(new Uint8Array(chunk));
  });
  for (const [i, item] of items.entries()) {
    const response = await fetch("/media/" + encodeURIComponent(item.id) + "/download");
    if (!response.ok || !response.body) throw new Error("下载失败：" + item.name);
    const file = new ZipPassThrough(i + 1 + "-" + (item.name + "." + item.ext).replace(/[\\/:*?"<>|]/g, "_"));
    zip.add(file);
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      file.push(value);
    }
    file.push(new Uint8Array(), true);
  }
  zip.end();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(chunks, { type: "application/zip" }));
  link.download = "素材导出.zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
export function creatorAction(profileId: string, action: string, params: Record<string, unknown>) {
  return api<{ id: string }>("/api/admin/creators", {
    method: "POST",
    headers: { "x-raven-admin": "1" },
    body: JSON.stringify({ profileId, action, ...params }),
  });
}
