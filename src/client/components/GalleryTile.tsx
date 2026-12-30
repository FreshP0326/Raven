import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Archive, Box, File, FileImage, FileText, Film, MessageSquareText, Music, Star, Type as FontIcon } from "lucide-react";
import { isRenderedPreview } from "../../server/media-types";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import { formatCardSubtitle, formatCardTitle, type GalleryDisplayPreferences } from "../gallery-display";
import { mediaUrl, type MediaTier } from "../media";
import { markStartup } from "../startup";
import {
  getCachedThumbnailContent,
  mayHaveTransparency,
  needsThumbnailInspection,
  scheduleThumbnailInspection,
  thumbnailBackgroundColor,
  type ThumbnailBackground,
  type ThumbnailContent,
} from "../thumbnail-preferences";
import type { GalleryItem, MediaAccess } from "../types";
import { Bookmark } from "./Bookmark";

const MAX_FONT_LOAD_CONCURRENCY = 3;
let activeFontLoads = 0;
const fontLoadQueue: Array<() => void> = [];

function scheduleFontLoad(task: () => Promise<void>): void {
  const run = () => {
    activeFontLoads += 1;
    void task().finally(() => {
      activeFontLoads -= 1;
      const next = fontLoadQueue.shift();
      if (next) next();
    });
  };
  if (activeFontLoads < MAX_FONT_LOAD_CONCURRENCY) run();
  else fontLoadQueue.push(run);
}

function FontTileSample({ item, sampleText }: { item: GalleryItem; sampleText: string }) {
  const [fontFamily, setFontFamily] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const family = `gallery-font-${item.id}`;
    let loaded: FontFace | null = null;
    scheduleFontLoad(async () => {
      if (!active) return;
      const face = new FontFace(family, `url(${JSON.stringify(mediaUrl(item.id, item.modificationTime, "original", null))})`);
      try {
        const result = await face.load();
        if (!active) return;
        loaded = result;
        document.fonts.add(result);
        setFontFamily(family);
      } catch {
        if (active) setFontFamily(null);
      }
    });
    return () => {
      active = false;
      if (loaded) document.fonts.delete(loaded);
    };
  }, [item.id, item.modificationTime]);

  return (
    <div className="font-tile-sample" style={fontFamily ? { fontFamily } : undefined} aria-hidden="true">
      {sampleText.split(/\r?\n/).map((line, index) => <span key={index}>{line || " "}</span>)}
    </div>
  );
}

export interface GalleryTileProps {
  item: GalleryItem;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isAboveFold: boolean;
  isListView: boolean;
  isGridView: boolean;
  hasFooter: boolean;
  footerHeight: number;
  selectionMode: boolean;
  isSelected: boolean;
  isFocused: boolean;
  isPulsing: boolean;
  isContextTarget: boolean;
  compareRole: "first" | "candidate" | undefined;
  isCompareDisabled: boolean;
  canEditBookmarks: boolean;
  hasContextMenu: boolean;
  draggable: boolean;
  originalsAllowed: boolean;
  display: GalleryDisplayPreferences;
  thumbnailBackground: ThumbnailBackground;
  thumbnailState: "pending" | "failed" | undefined;
  thumbnailRetryVersion: number;
  mediaAccess: MediaAccess | null;
  effectiveMediaTier: MediaTier;
  effectiveThumbnailWidth: ThumbnailWidth | null;
  supportsThumbnailVariants: boolean;
  fontSampleText: string;
  onImageError: (item: GalleryItem, image: HTMLImageElement, useVaultPreview: boolean) => void;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onMouseEnter: (index: number) => void;
  onMouseLeave: (index: number) => void;
  onMouseDown: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onAuxClick: (item: GalleryItem, event: React.MouseEvent<HTMLButtonElement>) => void;
  onClick: (item: GalleryItem, index: number, event: React.MouseEvent<HTMLButtonElement>) => void;
  onDoubleClick: (item: GalleryItem, index: number, event: React.MouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (item: GalleryItem, index: number, event: React.KeyboardEvent<HTMLButtonElement>) => void;
  onContextMenu: (item: GalleryItem, event: React.MouseEvent<HTMLButtonElement>) => void;
  onDragStart: (item: GalleryItem, event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd: () => void;
}

export const GalleryTile = memo(function GalleryTile({
  item,
  index,
  x,
  y,
  width,
  height,
  isAboveFold,
  isListView,
  isGridView,
  hasFooter,
  footerHeight,
  selectionMode,
  isSelected,
  isFocused,
  isPulsing,
  isContextTarget,
  compareRole,
  isCompareDisabled,
  canEditBookmarks,
  hasContextMenu,
  draggable,
  originalsAllowed,
  display,
  thumbnailBackground,
  thumbnailState,
  thumbnailRetryVersion,
  mediaAccess,
  effectiveMediaTier,
  effectiveThumbnailWidth,
  supportsThumbnailVariants,
  fontSampleText,
  onImageError,
  onPointerDown,
  onMouseEnter,
  onMouseLeave,
  onMouseDown,
  onAuxClick,
  onClick,
  onDoubleClick,
  onKeyDown,
  onContextMenu,
  onDragStart,
  onDragEnd,
}: GalleryTileProps) {
  const isCompareMode = compareRole !== undefined;
  const thumbnailFailed = thumbnailState === "failed";
  const thumbnailPending = thumbnailState === "pending";
  const wantsQuality = display.thumbnailQuality === "quality";
  const useVaultPreview = !supportsThumbnailVariants
    && wantsQuality
    && (item.previewCapability === "native-image" || isRenderedPreview(item.previewCapability));
  const renderedPreview = isRenderedPreview(item.previewCapability);
  const kind = useVaultPreview ? "preview" : "thumbnail";
  const baseUrl = mediaUrl(item.id, item.modificationTime, kind, mediaAccess, undefined, effectiveMediaTier, effectiveThumbnailWidth, supportsThumbnailVariants);
  const src = `${renderedPreview ? `${baseUrl}&design=1` : baseUrl}${thumbnailRetryVersion > 0 ? `&thumbRetry=${thumbnailRetryVersion}` : ""}`;

  const canBeTransparent = !isListView && mayHaveTransparency(item.ext);
  const shouldInspect = canBeTransparent && needsThumbnailInspection(thumbnailBackground);
  const cacheKey = `${item.id}:${item.modificationTime}:${display.thumbnailQuality}:${thumbnailRetryVersion}`;
  const [thumbState, setThumbState] = useState<{ key: string; content: ThumbnailContent | undefined }>(() => ({
    key: cacheKey,
    content: shouldInspect ? getCachedThumbnailContent(cacheKey) : undefined,
  }));
  const thumbContent = shouldInspect
    ? (thumbState.key === cacheKey && thumbState.content !== undefined
        ? thumbState.content
        : getCachedThumbnailContent(cacheKey))
    : undefined;

  const imgRef = useRef<HTMLImageElement | null>(null);
  const cancelInspectRef = useRef<(() => void) | null>(null);

  const handleImageReady = useCallback((el: HTMLImageElement): void => {
    el.classList.add("is-loaded");
    if (!shouldInspect) return;
    const cached = getCachedThumbnailContent(cacheKey);
    if (cached !== undefined) {
      if (cached !== "opaque") {
        setThumbState((current) => (
          current.key === cacheKey && current.content === cached ? current : { key: cacheKey, content: cached }
        ));
      }
      return;
    }
    cancelInspectRef.current?.();
    cancelInspectRef.current = scheduleThumbnailInspection(cacheKey, el, (result) => {
      cancelInspectRef.current = null;
      if (result !== "opaque") {
        setThumbState((current) => (
          current.key === cacheKey && current.content === result ? current : { key: cacheKey, content: result }
        ));
      }
    });
  }, [cacheKey, shouldInspect]);

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (!thumbnailFailed && !thumbnailPending && el?.complete && el.naturalWidth > 0) {
      handleImageReady(el);
    }
    return () => {
      cancelInspectRef.current?.();
      cancelInspectRef.current = null;
    };
  }, [handleImageReady, thumbnailFailed, thumbnailPending]);

  useEffect(() => {
    const el = imgRef.current;
    return () => {
      if (el && !el.complete && el.getAttribute("src") === src) {
        el.removeAttribute("src");
      }
    };
  }, [src]);

  const cardTitle = formatCardTitle(item, display.showExt);
  const cardSubtitle = formatCardSubtitle(item, display.subtitleField);
  const annotationCount = item.annotationCount ?? 0;
  const showBookmark = item.ext === "url" && canEditBookmarks && hasContextMenu;
  const showFormatBadge = display.showFormatBadge && Boolean(item.ext) && !showBookmark;
  const showAnnotationBadge = display.showAnnotationCount && annotationCount > 0;
  const TypeIcon = item.mediaType === "video" ? Film
    : item.mediaType === "audio" ? Music
      : item.mediaType === "model3d" ? Box
        : item.mediaType === "font" ? FontIcon
          : item.mediaType === "archive" ? Archive
            : item.mediaType === "document" ? FileText
              : item.mediaType === "design" ? FileImage
                : File;

  const mediaBackground = isListView
    ? "transparent"
    : thumbnailBackgroundColor(
        thumbnailBackground,
        thumbContent,
        canBeTransparent && thumbnailBackground === "theme" ? null : item.palette,
      );
  const mediaContent = showBookmark
    ? <Bookmark key={item.id} id={item.id} name={item.name} />
    : originalsAllowed && item.previewCapability === "font-sample"
      ? <FontTileSample item={item} sampleText={fontSampleText} />
      : !thumbnailFailed && !thumbnailPending
        ? (
          <img
            key={`${item.id}:${display.thumbnailQuality}:${thumbnailRetryVersion}`}
            ref={imgRef}
            src={src}
            alt=""
            draggable={false}
            loading="eager"
            fetchPriority={isAboveFold ? "high" : "auto"}
            decoding="async"
            onLoad={(event) => {
              handleImageReady(event.currentTarget);
              markStartup("thumbnail");
            }}
            onError={(event) => {
              onImageError(item, event.currentTarget, useVaultPreview);
            }}
          />
        )
        : (
          <div className={`file-placeholder${thumbnailPending ? " pending" : ""}`}>
            <TypeIcon size={34} />
            <strong>{thumbnailPending ? "正在准备" : item.ext.toUpperCase() || "FILE"}</strong>
          </div>
        );

  return (
    <button
      className={`image-tile ${isListView ? "list-view" : ""} ${isGridView ? "grid-view" : ""} ${hasFooter ? "has-footer" : ""} ${selectionMode ? "is-selecting" : ""} ${!isCompareMode && isSelected ? "is-selected" : ""} ${!selectionMode && isFocused ? "is-focused" : ""} ${isPulsing ? "is-action-pulse" : ""}`}
      data-context={isContextTarget || undefined}
      data-item-id={item.id}
      data-compare={compareRole}
      disabled={isCompareDisabled}
      style={{
        width,
        height,
        background: isListView || hasFooter ? "transparent" : mediaBackground,
        transform: `translate(${x}px, ${y}px)`,
      }}
      onPointerDown={onPointerDown}
      onMouseEnter={() => onMouseEnter(index)}
      onMouseLeave={() => onMouseLeave(index)}
      onMouseDown={onMouseDown}
      onAuxClick={(event) => onAuxClick(item, event)}
      onClick={(event) => onClick(item, index, event)}
      onDoubleClick={(event) => onDoubleClick(item, index, event)}
      onKeyDown={(event) => onKeyDown(item, index, event)}
      onContextMenu={hasContextMenu ? (event) => onContextMenu(item, event) : undefined}
      draggable={draggable || undefined}
      onDragStart={draggable ? (event) => onDragStart(item, event) : undefined}
      onDragEnd={draggable ? onDragEnd : undefined}
      aria-label={isCompareMode ? (compareRole === "first" ? `图 1 ${item.name}` : `选为图 2 ${item.name}`) : selectionMode ? `${isSelected ? "取消选择" : "选择"} ${item.name}` : `查看 ${item.name}`}
      aria-pressed={selectionMode ? isSelected : undefined}
    >
      {isListView ? (
        <>
          {mediaContent}
          {compareRole === "first" && <span className="selection-marker is-selected" aria-hidden="true">1</span>}
          {selectionMode && <span className={`selection-marker${isSelected ? " is-selected" : ""}`} aria-hidden="true">{isSelected ? "✓" : ""}</span>}
          <div className="item-info">
            {(display.showName || showFormatBadge || showAnnotationBadge || item.work) && (
              <div className="item-name">
                {display.showName && (
                  <>
                    {item.name}
                    {display.showExt && item.ext ? <span className="tile-ext">.{item.ext}</span> : null}
                  </>
                )}
                {item.work && <span className="list-badge">{item.work.pages} 页</span>}
                {showFormatBadge && <span className="list-badge">{item.ext.toUpperCase()}</span>}
                {showAnnotationBadge && (
                  <span className="list-badge" title={`${annotationCount} 条区域标注`}>
                    <MessageSquareText size={10} aria-hidden="true" />
                    {annotationCount}
                  </span>
                )}
              </div>
            )}
            {display.showSubtitle && <div className="item-meta">{cardSubtitle}</div>}
          </div>
          {item.star && (
            <span
              className={`star-badge${item.rating > 1 ? " has-rating" : ""}`}
              title={item.rating > 0 ? `${item.rating} 星` : "已星标"}
            >
              <Star size={13} fill="currentColor" />
              {item.rating > 1 && <em>{item.rating}</em>}
            </span>
          )}
        </>
      ) : (
        <>
          <div className="tile-media" style={{ background: mediaBackground }}>
            {mediaContent}
            {compareRole === "first" && <span className="selection-marker is-selected" aria-hidden="true">1</span>}
            {selectionMode && <span className={`selection-marker${isSelected ? " is-selected" : ""}`} aria-hidden="true">{isSelected ? "✓" : ""}</span>}
            {(item.work || showFormatBadge) && (
              <div className="tile-badges-left">
                {item.work && <span className="media-type-badge">{item.work.pages} 页</span>}
                {showFormatBadge && <span className="format-badge">{item.ext.toUpperCase()}</span>}
              </div>
            )}
            {(showAnnotationBadge || item.star) && (
              <div className="tile-badges-right">
                {showAnnotationBadge && (
                  <span className="annotation-count-badge" title={`${annotationCount} 条区域标注`}>
                    <MessageSquareText size={10} aria-hidden="true" />
                    <span>{annotationCount}</span>
                  </span>
                )}
                {item.star && (
                  <span
                    className={`star-badge${item.rating > 1 ? " has-rating" : ""}`}
                    title={item.rating > 0 ? `${item.rating} 星` : "已星标"}
                  >
                    <Star size={13} fill="currentColor" />
                    {item.rating > 1 && <em>{item.rating}</em>}
                  </span>
                )}
              </div>
            )}
            {!display.showName && <span className="image-label">{cardTitle}</span>}
          </div>
          {hasFooter && (
            <div className="tile-footer" style={{ height: footerHeight }}>
              {display.showName && (
                <span className="tile-title" title={cardTitle}>
                  {item.name}
                  {display.showExt && item.ext ? <span className="tile-ext">.{item.ext}</span> : null}
                </span>
              )}
              {display.showSubtitle && <span className="tile-subtitle">{cardSubtitle}</span>}
            </div>
          )}
        </>
      )}
    </button>
  );
});
