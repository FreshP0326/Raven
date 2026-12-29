import { useEffect, useState } from "react";
import { Copy, Download, ExternalLink, File, Image, Link, Folder } from "lucide-react";
import { Row } from "./ContextMenu";
import { canCopyImage, copyImage } from "../copy-image";
import { readControlPreferences } from "../ui-preferences";
import { api } from "../api";
import { itemDetailsCache } from "../item-details-cache";
import type { GalleryItem, ItemDetails } from "../types";

export function useMenuDetails(id?: string) {
  const [details, set] = useState<ItemDetails>();
  useEffect(() => {
    if (!id) {
      set(undefined);
      return;
    }
    const cached = itemDetailsCache.get(id);
    if (cached) {
      set(cached);
      return;
    }
    const controller = new AbortController();
    api<ItemDetails>("/api/items/" + encodeURIComponent(id), { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          itemDetailsCache.set(id, data);
          set(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) set(undefined);
      });
    return () => controller.abort();
  }, [id]);
  return id && details?.id === id ? details : undefined;
}
export function download(id: string) {
  const a = document.createElement("a");
  a.href = "/media/" + encodeURIComponent(id) + "/download";
  a.download = "";
  a.click();
}
export function MediaRows({
  item,
  details,
  allowed,
  preview = false,
}: {
  item: GalleryItem;
  details?: ItemDetails;
  allowed: boolean;
  preview?: boolean;
}) {
  const url = details?.sourceUrl?.trim() ?? "";
  const valid = /^https?:\/\//i.test(url) && URL.canParse(url);
  const path = details?.folders[0];
  const copy = async (kind: "pixels" | "original" | "link" | "path") => {
    try {
      if (kind === "pixels") {
        if (window.ravenDesktop?.copyOriginals) {
          const result = await window.ravenDesktop.copyOriginals([item.id], true, readControlPreferences().copyAsJpg);
          if ("error" in result) throw new Error(result.error);
        } else await copyImage("/media/" + encodeURIComponent(item.id) + "/download");
      }
      if (kind === "original") {
        const result = await window.ravenDesktop?.copyOriginals?.([item.id], false);
        if (result && "error" in result) throw new Error(result.error);
      }
      if (kind === "link") await navigator.clipboard.writeText(url);
      if (kind === "path")
        await navigator.clipboard.writeText([path, item.name + "." + item.ext].filter(Boolean).join("/"));
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "复制失败");
    }
  };
  return (
    <>
      <Row
        icon={Copy}
        sub={
          <>
            <Row icon={Image} hint="Ctrl+C" disabled={!allowed || !canCopyImage(item)} run={() => copy("pixels")}>
              复制图片
            </Row>
            <Row icon={File} disabled={!allowed || !window.ravenDesktop?.copyOriginals} run={() => copy("original")}>
              复制原文件
            </Row>
            <Row icon={Link} disabled={!valid} run={() => copy("link")}>
              复制来源链接
            </Row>
            {!preview && (
              <Row icon={Folder} disabled={!allowed || !details} run={() => copy("path")}>
                复制文件路径
              </Row>
            )}
          </>
        }
      >
        复制
      </Row>
      <Row icon={ExternalLink} disabled={!valid} run={() => window.open(url, "_blank", "noopener,noreferrer")}>
        打开来源网页
      </Row>
      <Row icon={Download} disabled={!allowed} run={() => download(item.id)}>
        下载原图
      </Row>
    </>
  );
}
