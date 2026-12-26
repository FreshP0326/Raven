import { Range } from "./SettingControls";
import { useEffect, useRef, useState } from "react";
import { Check, RotateCcw } from "lucide-react";
import { api } from "../api";
import { mediaUrl } from "../media";
import { creatorAvatarUrl } from "../media";
import type { ItemPage, MediaAccess } from "../types";
import type { CreatorDetail } from "../../server/vault/index";

type Artwork = NonNullable<CreatorDetail["banner"]>;
export type ImageSlot = "banner" | "avatar";

type Props = {
  creatorId: string;
  slot: ImageSlot;
  detail: CreatorDetail;
  access: MediaAccess | null;
  busy: boolean;
  onSave: (assetUid: string | null, position: number) => void;
};

export function CreatorArtworkPicker({ creatorId, slot, detail, access, busy, onSave }: Props) {
  const isCover = slot === "banner";
  const [choice, setChoice] = useState<Artwork | null>(() => {
    const current = detail[slot];
    return current && "id" in current ? current : null;
  });
  const [position, setPosition] = useState(detail.bannerPosition);
  const [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState<ItemPage>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const drag = useRef<{ y: number; position: number } | null>(null);

  // Page independently of grouping and filters on the underlying gallery.
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ creators: creatorId, limit: "36", sort: "newest" });
    if (cursor) params.set("cursor", cursor);
    setError("");
    setPage(undefined);
    void api<ItemPage>("/api/items?" + params, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setPage(data); })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [creatorId, cursor, retry]);

  const images = page?.items.filter(item => item.mediaType === "image" || item.mediaType === "animation");
  const mediaAccess = page?.mediaAccess ?? access;
  return <div className="creator-picker">
    {choice && <>
      <div className={isCover ? "cover-preview-wrap" : "avatar-preview-wrap"}
        onPointerDown={isCover ? event => { drag.current = { y: event.clientY, position }; event.currentTarget.setPointerCapture(event.pointerId); } : undefined}
        onPointerMove={isCover ? event => { if (drag.current) setPosition(Math.max(0, Math.min(100, Math.round(drag.current.position + (event.clientY - drag.current.y) / Math.max(1, event.currentTarget.clientHeight) * 100)))); } : undefined}
        onPointerUp={isCover ? () => { drag.current = null; } : undefined}>
      <img className={isCover ? "cover-sample" : "avatar-sample"} alt=""
        src={mediaUrl(choice.id, choice.modificationTime, "preview", mediaAccess)}
        style={{ objectPosition: "center " + (isCover ? position : 50) + "%" }}/>
      {isCover && detail.avatar && <img className="cover-avatar-overlay" alt="" src={creatorAvatarUrl(detail.avatar, mediaAccess)}/>}
      {isCover && <span className="cover-drag-hint">↕ 上下拖拽取景 · {position}%</span>}
      </div>
      {isCover && <label>上下取景
        <Range min={0} max={100} value={position} onChange={e => setPosition(e.target.valueAsNumber)}/>
        <output>{position}%</output>
      </label>}
    </>}
    <div className="creator-drawer-row">
      <button className="profile-primary" disabled={busy || !choice} onClick={() => choice && onSave(choice.id, position)}>
        <Check size={15}/>应用到主页
      </button>
      <button disabled={busy || !(isCover ? detail.customBanner : detail.customAvatar)} onClick={() => onSave(null, 35)}>
        <RotateCcw size={14}/>恢复自动选择
      </button>
    </div>
    {error ? <p role="alert">{error} <button onClick={() => setRetry(n => n + 1)}>重试</button></p>
      : !page ? <p>正在读取作品…</p> : !images?.length ? <p>本页没有可用的图片</p>
      : <div className="creator-image-grid">{images.map(item =>
        <button key={item.id} aria-label="选择这张作品" aria-pressed={choice?.id === item.id} onClick={() => setChoice(item)}>
          <img alt={item.name} loading="lazy" src={mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess)}/>
        </button>)}</div>}
    <div className="creator-drawer-row">
      {cursor && <button onClick={() => setCursor(null)}>回到第一页</button>}
      {page?.nextCursor && <button onClick={() => setCursor(page.nextCursor)}>下一页</button>}
    </div>
  </div>;
}
