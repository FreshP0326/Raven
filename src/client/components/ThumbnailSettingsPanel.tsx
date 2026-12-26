import { Range } from "./SettingControls";
import { useEffect, useState } from "react";
import { detectClientMediaTier, mediaUrl } from "../media";
import { THUMBNAIL_WIDTHS, thumbnailHeight, type ThumbnailWidth } from "../../server/thumbnail-size";
import type { GalleryItem, MediaAccess } from "../types";
import { inspectThumbnail, thumbnailBackgroundColor, THUMBNAIL_BACKGROUNDS, type ThumbnailBackground, type ThumbnailContent } from "../thumbnail-preferences";

type PreviewImage = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; content: ThumbnailContent; url: string; width: number; height: number; bytes: number };

function useThumbnailPreview(url: string | null): PreviewImage {
  const [result, setResult] = useState<PreviewImage>({ state: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setResult({ state: "loading" });
    if (!url) return () => controller.abort();
    const requestUrl = url;
    async function load(): Promise<void> {
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await fetch(requestUrl, { signal: controller.signal, credentials: "same-origin" });
        if (response.status === 202) {
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(resolve, 750);
            controller.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
          });
          continue;
        }
        if (!response.ok) throw new Error("无法生成预览，请重试或更换素材");
        const blob = await response.blob();
        if (!blob.type.startsWith("image/")) throw new Error("未能读取图片预览");
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.src = objectUrl;
        await image.decode();
        if (!controller.signal.aborted) setResult({ state: "ready", content: inspectThumbnail(image), url: objectUrl, width: image.naturalWidth, height: image.naturalHeight, bytes: blob.size });
        return;
      }
      throw new Error("预览生成超时，请重试");
    }
    void load().catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ state: "error", message: error instanceof Error ? error.message : "预览失败" });
    });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url]);
  return result;
}

function PreviewFigure({ image, label, background }: { image: PreviewImage; label: string; background: ThumbnailBackground }) {
  const stageStyle = image.state === "ready" ? { background: thumbnailBackgroundColor(background, image.content, null) } : undefined;
  return <figure className="thumbnail-preview-figure">
    <div className="thumbnail-preview-stage" style={stageStyle}>
      {image.state === "ready" ? <img src={image.url} alt={label} /> : <p role="status">{image.state === "loading" ? "生成预览中…" : image.message}</p>}
    </div>
    <figcaption>{label}<br />{image.state === "ready" && <span>{image.width} × {image.height} · {(image.bytes / 1024).toFixed(1)} KB</span>}</figcaption>
  </figure>;
}

export function ThumbnailSettingsPanel({ width, background, onApply, onBackgroundChange, samples, mediaAccess }: {
  width: ThumbnailWidth | null; background: ThumbnailBackground; onApply: (width: ThumbnailWidth) => void; onBackgroundChange: (background: ThumbnailBackground) => void; samples: GalleryItem[]; mediaAccess: MediaAccess | null;
}) {
  const tier = detectClientMediaTier();
  const [draft, setDraft] = useState<ThumbnailWidth>(width ?? 360);
  const [previewWidth, setPreviewWidth] = useState(draft);
  const [sampleIndex, setSampleIndex] = useState(0);
  const [retry, setRetry] = useState(0);
  const candidates = samples.filter((item) => item.mediaType === "image");
  const sample = candidates[sampleIndex % Math.max(1, candidates.length)];
  useEffect(() => { const timer = setTimeout(() => setPreviewWidth(draft), 350); return () => clearTimeout(timer); }, [draft]);
  const url = (size: ThumbnailWidth | null) => sample ? `${mediaUrl(sample.id, sample.modificationTime, "thumbnail", mediaAccess, undefined, tier, size)}${retry ? `&retry=${retry}` : ""}` : null;
  const current = useThumbnailPreview(url(width));
  const next = useThumbnailPreview(url(previewWidth));
  const ready = next.state === "ready" && current.state === "ready" && previewWidth === draft;
  return <section className="settings-section-block thumbnail-settings">
    <div className="settings-card thumb-group">
      <div className="thumbnail-settings-row"><h2 className="settings-section-heading">效果预览</h2>
      {sample && (<div className="thumbnail-settings-row"><button type="button" className="thumbnail-text-button" disabled={candidates.length < 2} onClick={() => setSampleIndex((index) => index + 1)}>换一张素材</button><button type="button" className="thumbnail-text-button" onClick={() => setRetry((value) => value + 1)}>重新预览</button></div>)}</div>
    {sample ? <>
      <p className="thumbnail-sample-name" title={sample.name}>{sample.name}</p>
      <div className="thumbnail-preview-pair"><PreviewFigure image={current} label="当前效果" background={background} /><PreviewFigure image={next} label="调整后" background={background} /></div>

      {next.state === "ready" && next.width < draft && next.height < thumbnailHeight(draft) && <p className="thumbnail-settings-note">源缩略图尺寸较小，已显示其实际尺寸，不进行放大。</p>}
    </> : <p role="status">当前列表没有可预览的图片。请先打开一个包含图片的文件夹。</p>}
    </div>
    <div className="settings-card thumb-group">
    <h2 className="settings-section-heading">透明缩略图背景</h2>
    <div className="thumbnail-background-options" role="radiogroup" aria-label="透明缩略图背景">
      {THUMBNAIL_BACKGROUNDS.map((value) => <button key={value} type="button" role="radio" aria-checked={background === value} className={`thumbnail-background-option${background === value ? " is-selected" : ""}`} onClick={() => onBackgroundChange(value)}><span className={"thumb-swatch swatch-" + value}/>{({ auto: "自动", theme: "主题", black: "黑色", gray: "灰色", white: "白色", grid: "网格" })[value]}</button>)}
    </div>
    <p className="thumbnail-settings-note">仅影响含透明像素的缩略图。自动会根据图像明暗选择黑底或白底，彩色图像使用主题背景。</p>
    </div>
    <div className="settings-card thumb-group">
    <div className="thumbnail-settings-row"><h2 className="settings-section-heading">最大宽度</h2><strong className="pref-pill">{draft} px</strong></div>
    <Range className="thumbnail-size-slider" min={0} max={3} step={1} value={THUMBNAIL_WIDTHS.indexOf(draft)} aria-label="缩略图最大宽度" aria-valuetext={`${draft} 像素`} onChange={(event) => { const value = THUMBNAIL_WIDTHS[Number(event.target.value)]; if (value) setDraft(value); }} />
    <div className="thumbnail-size-ticks">{THUMBNAIL_WIDTHS.map((value) => <span key={value}>{value}</span>)}</div>
    <p className="thumbnail-settings-note">调整后上限 {draft} × {thumbnailHeight(draft)} px，保持原比例。尺寸越大，传输量通常越大。</p>
    <div className="thumbnail-settings-actions"><span>仅应用到此浏览器</span><button type="button" className="thumbnail-apply-button" disabled={!ready || width === draft} onClick={() => onApply(draft)}>{width === draft ? "已应用" : "应用尺寸"}</button></div>
    <p className="thumbnail-settings-note">改变图片像素尺寸，图库格子的显示大小保持原样。</p>
    </div>
  </section>;
}
