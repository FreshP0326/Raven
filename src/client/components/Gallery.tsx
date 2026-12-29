import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isImageVisualItem } from "../visual-item";
import { isRenderedPreview } from "../../server/media-types";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import { type ThumbnailBackground } from "../thumbnail-preferences";
import { cardFooterHeight, type GalleryDisplayPreferences } from "../gallery-display";
import { adjacentTile, buildIncrementalLayout, getVisibleTiles, type IncrementalLayoutState, type NavigationKey } from "../layouts";
import { navigationKey } from "../navigation-key";
import { api } from "../api";
import { detectClientMediaTier, mediaUrl } from "../media";
import { resolveItemDragIds } from "../drag-move";
import type { InternalDrag, StartInternalDrag } from "../drag-move";
import type { ControlPreferences, PreviewPreferences } from "../ui-preferences";
import type { GalleryEmptyStateAction, GalleryItem, MediaAccess, ThumbnailJobStatus, ViewMode } from "../types";
import { GalleryTile } from "./GalleryTile";

const MIN_ZOOM = 40;
const MAX_ZOOM = 250;
const ZOOM_STEP = 10;
const ZOOM_KEY = "raven-gallery-zoom";

interface ZoomAnchor {
  index: number;
  fraction: number;
  x: number;
  offset: number;
  scrollTop: number;
  time: number;
  pending: boolean;
}

interface GalleryProps {
  header?: React.ReactNode;
  originalsAllowed: boolean;
  thumbnailWidth: ThumbnailWidth | null;
  thumbnailBackground: ThumbnailBackground;
  supportsThumbnailVariants: boolean;
  items: GalleryItem[];
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  compareAnchorId?: string;
  onSelect: (index: number, options?: { quickPreview?: boolean; originRect?: DOMRect }) => void;
  onOpenExternal: (item: GalleryItem) => void;
  onOpenDefaultApp: (item: GalleryItem) => void;
  onMiddleClickPlugin: (item: GalleryItem) => void;
  controls: ControlPreferences;
  previewPreferences: PreviewPreferences;
  keyboardShortcutsBlocked: boolean;
  mediaAccess: MediaAccess | null;
  onRefreshMediaAccess: () => Promise<MediaAccess | null>;
  viewMode: ViewMode;
  display: GalleryDisplayPreferences;
  onFocusItem?: (itemId: string | null) => void;
  scrollResetKey: string;
  onAtTopChange: (atTop: boolean) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  selectionMode: boolean;
  selectedIds: ReadonlySet<string>;
  onToggleSelected: (id: string) => void;
  onMarqueeSelect: (ids: Set<string>) => void;
  onCanvasMenu?: (x: number, y: number, scroll: number) => void;
  canEditBookmarks?: boolean;
  contextId?: string;
  onContextItem: ((id: string, x: number, y: number) => void) | null;
  emptyStateAction: GalleryEmptyStateAction;
  emptyContent?: React.ReactNode;
  sourceFolderId: string | null;
  onItemDragStart: StartInternalDrag | null;
  onItemDragEnd: (() => void) | null;
}

interface ElementViewport {
  width: number;
  height: number;
}

function useElementViewport<T extends HTMLElement>(ref: React.RefObject<T | null>): ElementViewport {
  const [viewport, setViewport] = useState<ElementViewport>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let rafId = 0;
    let pending: ElementViewport | null = null;
    const commit = (next: ElementViewport): void => {
      setViewport((current) => (current.width === next.width && current.height === next.height ? current : next));
    };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.contentBoxSize?.[0];
      pending = {
        width: Math.round(box ? box.inlineSize : entry.contentRect.width),
        height: Math.round(box ? box.blockSize : entry.contentRect.height),
      };
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (pending) {
            const next = pending;
            pending = null;
            commit(next);
          }
        });
      }
    });
    observer.observe(element);
    commit({ width: element.clientWidth, height: element.clientHeight });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [ref]);
  return viewport;
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

export const Gallery = memo(function Gallery({
  compareAnchorId,
  header,
  originalsAllowed,
  thumbnailWidth,
  thumbnailBackground,
  supportsThumbnailVariants,
  items,
  hasMore,
  loading,
  onLoadMore,
  onSelect,
  onOpenExternal,
  onOpenDefaultApp,
  onMiddleClickPlugin,
  controls,
  previewPreferences,
  keyboardShortcutsBlocked,
  mediaAccess,
  onRefreshMediaAccess,
  viewMode,
  display,
  onFocusItem,
  scrollResetKey,
  onAtTopChange,
  onScrollTopChange,
  selectionMode: selecting,
  selectedIds: committedIds,
  onToggleSelected,
  onMarqueeSelect,
  onContextItem,
  onCanvasMenu,
  canEditBookmarks,
  contextId,
  emptyStateAction,
  emptyContent,
  sourceFolderId,
  onItemDragStart,
  onItemDragEnd,
}: GalleryProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const cancelMarquee = useRef<(() => void) | null>(null);
  const marqueeBoxRef = useRef<HTMLDivElement>(null);
  const [marqueeIds, setMarqueeIds] = useState<Set<string> | null>(null);
  const selectionMode = selecting || marqueeIds !== null;
  const selectedIds = marqueeIds ?? committedIds;
  const stageRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(ZOOM_KEY));
      return Number.isInteger(saved) && saved >= MIN_ZOOM && saved <= MAX_ZOOM ? saved : 100;
    } catch {
      return 100;
    }
  });
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  const canZoom = viewMode !== "list" && items.length > 0;
  const viewport = useElementViewport(scrollRef);
  const headerRef = useRef<HTMLDivElement>(null);
  const { height: headerHeight } = useElementViewport(headerRef);
  const [scrollOffset, setScrollTop] = useState(0);
  // Tile coordinates start below the scrolling header.
  const scrollTop = scrollOffset - headerHeight;
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [pulsingId, setPulsingId] = useState<string | null>(null);
  const hoveredIndexRef = useRef<number | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const pulseTimerRef = useRef<number | null>(null);
  const [thumbnailStates, setThumbnailStates] = useState<Map<string, "pending" | "failed">>(() => new Map());
  const [thumbnailRetryVersions, setThumbnailRetryVersions] = useState<Map<string, number>>(() => new Map());
  const thumbnailPollTimers = useRef<Map<string, number>>(new Map());
  const firstItemId = items[0]?.id;
  useLayoutEffect(() => () => cancelMarquee.current?.(), [scrollResetKey, viewMode, zoom, firstItemId, viewport.width]);
  const mobile = viewport.width > 0 && viewport.width <= 520;
  const mediaTier = detectClientMediaTier(viewport.width || undefined);
  const compact = mediaTier === "compact";

  const footerHeight = viewMode === "list" ? 0 : cardFooterHeight(display);
  const hasFooter = footerHeight > 0;

  const layoutStateRef = useRef<IncrementalLayoutState | null>(null);
  const layout = useMemo(() => {
    const scale = zoom / 100;
    const options = {
      gap: hasFooter ? 10 : 5,
      padding: viewport.width <= 820 ? 6 : 10,
      targetSize: viewMode === "adaptive"
        ? 220 * scale
        : viewMode === "grid"
          ? (viewport.width <= 820 ? 150 : 200) * scale
          : (viewport.width <= 820 ? 160 : 185) * scale,
      minColumns: mobile && zoom <= 100 ? 2 : 1,
      maxItemsPerRow: viewMode === "adaptive" ? Math.max(6, Math.round(6 / scale)) : 6,
      footerHeight,
    };
    const nextState = buildIncrementalLayout(viewMode, items, viewport.width, options, layoutStateRef.current);
    layoutStateRef.current = nextState;
    return nextState.layout;
  }, [footerHeight, hasFooter, items, mobile, viewport.width, viewMode, zoom]);

  const tallest = layout.tallest;
  const [prefetchId, setPrefetchId] = useState<string>();
  useEffect(() => {
    if (!firstItemId) return;
    const timer = window.setTimeout(() => setPrefetchId(firstItemId), 2500);
    return () => window.clearTimeout(timer);
  }, [firstItemId]);
  const prefetch = scrollTop > 0 || prefetchId === firstItemId;
  const overscan = compact
    ? Math.min(320, Math.max(180, Math.round(viewport.height * 0.4)))
    : Math.min(600, Math.max(320, Math.round(viewport.height * 0.5)));

  const startMarquee = (event: React.PointerEvent<HTMLDivElement>) => {
    const scroll: HTMLDivElement = event.currentTarget;
    const canvas = canvasRef.current;
    if (!canvas || event.pointerType !== "mouse" || event.button !== 0 ||
        (event.target !== canvas && event.target !== scroll)) return;
    const bounds = scroll.getBoundingClientRect();
    const origin = canvas.getBoundingClientRect();
    if (event.clientX < origin.left || event.clientX >= origin.right) return;

    event.preventDefault();
    const { pointerId, clientX, clientY } = event;
    // Layout tiles use unscaled CSS pixels, while client coordinates include UI zoom.
    const scale = origin.width / canvas.clientWidth;
    const x = (clientX - origin.left) / scale;
    const y = (clientY - origin.top) / scale;
    const base = event.ctrlKey || event.metaKey ? committedIds : undefined;
    let pointer = event.nativeEvent;
    let result: Set<string> | undefined;
    let rafId = 0;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };

    const update = () => {
      if (!result && Math.hypot(pointer.clientX - clientX, pointer.clientY - clientY) < 4) return;
      // Use the live canvas position even between virtualized scroll updates.
      const current = canvas.getBoundingClientRect();
      const endX = Math.max(0, Math.min(current.width, pointer.clientX - current.left)) / scale;
      const endY = Math.max(0, Math.min(bounds.bottom, pointer.clientY) - current.top) / scale;
      const left = Math.min(x, endX);
      const top = Math.min(y, endY);
      const right = Math.max(x, endX);
      const bottom = Math.max(y, endY);
      const box = marqueeBoxRef.current;
      if (box) {
        box.style.display = "block";
        box.style.transform = `translate(${left}px, ${top}px)`;
        box.style.width = `${right - left}px`;
        box.style.height = `${bottom - top}px`;
      }
      const nextIds = new Set(base);
      for (const tile of getVisibleTiles(layout, tallest, top, bottom)) {
        if (tile.x <= right && tile.x + tile.width >= left) nextIds.add(items[tile.index].id);
      }
      result = nextIds;
      setMarqueeIds((prev) => (prev && sameIdSet(prev, nextIds) ? prev : nextIds));
    };
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };
    const cancel = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      cancelMarquee.current = null;
      listeners.abort();
      if (scroll.hasPointerCapture(pointerId)) scroll.releasePointerCapture(pointerId);
      if (marqueeBoxRef.current) marqueeBoxRef.current.style.display = "none";
      setMarqueeIds(null);
    };
    scroll.setPointerCapture(pointerId);
    cancelMarquee.current = cancel;
    scroll.addEventListener("pointermove", (move) => {
      if (move.pointerId !== pointerId) return;
      pointer = move;
      scheduleUpdate();
    }, options);
    scroll.addEventListener("scroll", scheduleUpdate, options);
    scroll.addEventListener("pointerup", (up) => {
      if (up.pointerId !== pointerId) return;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      pointer = up;
      update();
      cancel();
      if (result) onMarqueeSelect(result);
    }, options);
    scroll.addEventListener("lostpointercapture", (lost) => {
      if (lost.pointerId === pointerId) cancel();
    }, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener("keydown", (key) => {
      if (key.key === "Escape") cancel();
    }, options);
  };
  const visibleTiles = useMemo(
    () => getVisibleTiles(layout, tallest, scrollTop - overscan, scrollTop + viewport.height + (prefetch ? overscan : 0)),
    [layout, overscan, prefetch, scrollTop, tallest, viewport.height],
  );

  const zoomSaveTimerRef = useRef<number | null>(null);
  const wheelZoomRafRef = useRef<number>(0);
  const pendingWheelZoomRef = useRef<{ value: number; pointer?: WheelEvent } | null>(null);
  useEffect(() => () => {
    if (zoomSaveTimerRef.current !== null) window.clearTimeout(zoomSaveTimerRef.current);
    if (wheelZoomRafRef.current) cancelAnimationFrame(wheelZoomRafRef.current);
  }, []);

  const changeZoom = useCallback((next: number, pointer?: WheelEvent, broadcast = true) => {
    const element = scrollRef.current;
    const value = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    if (!element || value === zoom) return;

    setZoom(value);
    if (zoomSaveTimerRef.current !== null) window.clearTimeout(zoomSaveTimerRef.current);
    zoomSaveTimerRef.current = window.setTimeout(() => {
      zoomSaveTimerRef.current = null;
      try { localStorage.setItem(ZOOM_KEY, String(value)); } catch { /* ignore */ }
    }, 150);
    if (broadcast) window.dispatchEvent(new CustomEvent("gallery-zoom-change", { detail: value }));
    if (!pointer && element.scrollTop === 0) {
      zoomAnchor.current = null;
      return;
    }

    // 连续缩放沿用最初的图片，避免换列后跟到相邻图片。
    const rect = element.getBoundingClientRect();
    const x = pointer ? pointer.clientX - rect.left : element.clientWidth / 2;
    const offset = pointer ? pointer.clientY - rect.top : element.clientHeight / 2;
    const previous = zoomAnchor.current;
    const time = performance.now();
    if (previous && time - previous.time < 450 && previous.scrollTop === element.scrollTop &&
        previous.x === x && previous.offset === offset) {
      previous.time = time;
      previous.pending = true;
      return;
    }
    const y = element.scrollTop + offset - headerHeight;
    if (y < 0) return;
    let distance = Infinity;
    zoomAnchor.current = null;
    for (const tile of visibleTiles) {
      const dx = Math.max(tile.x - x, x - tile.x - tile.width, 0);
      const dy = Math.max(tile.y - y, y - tile.y - tile.height, 0);
      if (dx + dy >= distance) continue;
      distance = dx + dy;
      const fraction = Math.max(0, Math.min(1, (y - tile.y) / tile.height));
      zoomAnchor.current = { index: tile.index, fraction, x, offset, time, scrollTop: element.scrollTop, pending: true };
      if (distance === 0) break;
    }
  }, [headerHeight, visibleTiles, zoom]);

  const onSyncZoomEvent = useEffectEvent((event: Event) => {
    const value = (event as CustomEvent<number>).detail;
    if (typeof value === "number") changeZoom(value, undefined, false);
  });
  useEffect(() => {
    const syncZoom = (event: Event): void => onSyncZoomEvent(event);
    window.addEventListener("gallery-zoom-change", syncZoom);
    return () => window.removeEventListener("gallery-zoom-change", syncZoom);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    if (!anchor?.pending) return;
    anchor.pending = false;
    const element = scrollRef.current;
    const tile = layout.tiles[anchor.index];
    if (!element || !tile) return;
    const targetTop = Math.max(0, headerHeight + tile.y + tile.height * anchor.fraction - anchor.offset);
    element.scrollTop = targetTop;
    anchor.scrollTop = targetTop;
    setScrollTop((current) => (Math.abs(targetTop - current) >= overscan / 3 ? targetTop : current));
  }, [headerHeight, layout, overscan]);

  const onStageWheel = useEffectEvent((event: WheelEvent) => {
    if (!canZoom || !(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    event.preventDefault();
    const step = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
      ? Math.min(ZOOM_STEP, Math.max(1, Math.round(Math.abs(event.deltaY) / 10)))
      : ZOOM_STEP;
    const baseZoom = pendingWheelZoomRef.current?.value ?? zoom;
    const overGallery = event.target instanceof Node && scrollRef.current?.contains(event.target);
    pendingWheelZoomRef.current = {
      value: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, baseZoom - Math.sign(event.deltaY) * step)),
      pointer: overGallery ? event : undefined,
    };
    if (!wheelZoomRafRef.current) {
      wheelZoomRafRef.current = requestAnimationFrame(() => {
        wheelZoomRafRef.current = 0;
        const pending = pendingWheelZoomRef.current;
        pendingWheelZoomRef.current = null;
        if (pending) changeZoom(pending.value, pending.pointer);
      });
    }
  });
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => onStageWheel(event);
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let frame = 0;
    const sync = (): void => {
      frame = 0;
      const top = element.scrollTop;
      onAtTopChange(top <= 1);
      onScrollTopChange?.(top);
      // Keep exact gestures, but reuse the rendered window within its overscan.
      setScrollTop((anchor) => anchor === 0 || Math.abs(top - anchor) >= overscan / 3 ? top : anchor);
    };
    const update = (): void => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    element.addEventListener("scroll", update, { passive: true });
    sync();
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", update);
    };
  }, [onAtTopChange, onScrollTopChange, overscan]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = 0;
    zoomAnchor.current = null;
    setScrollTop(0);
    setFocusedIndex(null);
    hoveredIndexRef.current = null;
    onFocusItem?.(null);
  }, [onFocusItem, scrollResetKey]);

  useEffect(() => () => {
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
  }, []);

  const triggerTilePulse = useCallback((id: string) => {
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    setPulsingId(id);
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setPulsingId((current) => (current === id ? null : current));
    }, 320);
  }, []);

  const activateFile = useCallback((index: number, item: GalleryItem, originRect?: DOMRect) => {
    triggerTilePulse(item.id);
    if (!item.work && controls.doubleClickFile === "default-app") {
      onOpenDefaultApp(item);
    } else {
      onSelect(index, originRect ? { originRect } : undefined);
    }
  }, [controls.doubleClickFile, onOpenDefaultApp, onSelect, triggerTilePulse]);

  const onGalleryKeyDown = useEffectEvent((event: KeyboardEvent): void => {
    if (keyboardShortcutsBlocked || document.querySelector(".ctx-menu")) return;
    if (event.code !== "Space" || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable ||
        Boolean(target.closest('button:not(.image-tile), a, [role="button"], [role="switch"], [role="radio"], [role="menuitem"], summary')))
    ) {
      return;
    }
    if (controls.spacebarAction === "quick-preview") {
      if (items.length === 0) return;
      event.preventDefault();
      const candidate = focusedIndex ?? hoveredIndexRef.current ?? visibleTiles[0]?.index ?? 0;
      const clamped = Math.max(0, Math.min(items.length - 1, candidate));
      setFocusedIndex(clamped);
      const targetItem = items[clamped];
      const tileEl = targetItem ? scrollRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(targetItem.id)}"]`) : null;
      const originRect = (tileEl?.querySelector<HTMLElement>(".tile-media") ?? tileEl)?.getBoundingClientRect();
      onSelect(clamped, { quickPreview: true, originRect });
    } else {
      const element = scrollRef.current;
      if (!element) return;
      event.preventDefault();
      const delta = Math.max(240, element.clientHeight * 0.85) * (event.shiftKey ? -1 : 1);
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      element.scrollBy({ top: delta, behavior: reducedMotion ? "auto" : "smooth" });
    }
  });
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => onGalleryKeyDown(event);
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const thumbnailStatusUrl = useCallback((id: string): string => {
    const base = `/api/items/${encodeURIComponent(id)}/thumbnail/status`;
    return compact ? `${base}?tier=compact` : base;
  }, [compact]);

  const beginThumbnailPolling = useCallback((id: string): void => {
    const previous = thumbnailPollTimers.current.get(id);
    if (previous !== undefined) window.clearTimeout(previous);
    const poll = (delay: number): void => {
      const timer = window.setTimeout(() => {
        void api<ThumbnailJobStatus>(thumbnailStatusUrl(id))
          .then((status) => {
            if (status.state === "ready") {
              thumbnailPollTimers.current.delete(id);
              setThumbnailStates((current) => {
                const next = new Map(current);
                next.delete(id);
                return next;
              });
              setThumbnailRetryVersions((current) => {
                const next = new Map(current);
                next.set(id, (current.get(id) ?? 0) + 1);
                return next;
              });
              return;
            }
            if (status.state === "pending") {
              poll(Math.min(3_000, Math.max(400, status.pollAfterMs ?? 750)));
              return;
            }
            thumbnailPollTimers.current.delete(id);
            setThumbnailStates((current) => new Map(current).set(id, "failed"));
          })
          .catch(() => {
            thumbnailPollTimers.current.delete(id);
            setThumbnailStates((current) => new Map(current).set(id, "failed"));
          });
      }, delay);
      thumbnailPollTimers.current.set(id, timer);
    };
    poll(150);
  }, [thumbnailStatusUrl]);

  useEffect(() => {
    for (const timer of thumbnailPollTimers.current.values()) window.clearTimeout(timer);
    thumbnailPollTimers.current.clear();
    setThumbnailStates(new Map());
    setThumbnailRetryVersions(new Map());
  }, [firstItemId, mediaAccess?.token, thumbnailWidth, display.thumbnailQuality]);

  useEffect(() => () => {
    for (const timer of thumbnailPollTimers.current.values()) window.clearTimeout(timer);
    thumbnailPollTimers.current.clear();
  }, []);

  useEffect(() => {
    const loadAhead = compact
      ? Math.max(360, Math.round(viewport.height * 0.5))
      : Math.max(600, viewport.height * 0.75);
    if (viewport.height > 0 && (layout.height + headerHeight <= viewport.height || (prefetch && scrollTop + viewport.height + overscan / 3 >= layout.height - loadAhead)) && hasMore && !loading) {
      onLoadMore();
    }
  }, [compact, hasMore, headerHeight, layout.height, loading, onLoadMore, overscan, prefetch, scrollTop, viewport.height]);

  const wantsQuality = display.thumbnailQuality === "quality";
  const effectiveMediaTier = supportsThumbnailVariants
    ? (wantsQuality ? "standard" : (thumbnailWidth ? mediaTier : "compact"))
    : mediaTier;
  const effectiveThumbnailWidth = supportsThumbnailVariants && wantsQuality
    ? (thumbnailWidth && thumbnailWidth >= 640 ? thumbnailWidth : 640)
    : thumbnailWidth;

  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    canvasRef.current?.querySelector<HTMLButtonElement>(`[data-item-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, [focusedIndex, visibleTiles]);

  function moveFocus(index: number, key: NavigationKey) {
    const next = adjacentTile(layout, viewMode, index, key);
    const element = scrollRef.current;
    if (!next || !element) return;
    const top = headerHeight + next.y;
    const bottom = top + next.height;
    if (top < element.scrollTop || bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = top < element.scrollTop ? top : Math.min(top, bottom - element.clientHeight);
    }
    // Render the destination even when it lies outside the virtual window.
    setScrollTop(element.scrollTop);
    pendingFocus.current = items[next.index].id;
    setFocusedIndex(next.index);
    onFocusItem?.(items[next.index].id);
  }

  // Refs keep tile event handlers stable across parent renders so GalleryTile memoization holds.
  const latestRef = useRef({
    moveFocus,
    controls,
    selectionMode,
    selectedIds,
    compareAnchorId,
    keyboardShortcutsBlocked,
    sourceFolderId,
    onSelect,
    onOpenExternal,
    onOpenDefaultApp,
    onMiddleClickPlugin,
    onToggleSelected,
    onFocusItem,
    onContextItem,
    onItemDragStart,
    onItemDragEnd,
    onRefreshMediaAccess,
    mediaAccess,
    supportsThumbnailVariants,
    effectiveMediaTier,
    effectiveThumbnailWidth,
    activateFile,
    triggerTilePulse,
    thumbnailStatusUrl,
    beginThumbnailPolling,
  });
  latestRef.current = {
    moveFocus,
    controls,
    selectionMode,
    selectedIds,
    compareAnchorId,
    keyboardShortcutsBlocked,
    sourceFolderId,
    onSelect,
    onOpenExternal,
    onOpenDefaultApp,
    onMiddleClickPlugin,
    onToggleSelected,
    onFocusItem,
    onContextItem,
    onItemDragStart,
    onItemDragEnd,
    onRefreshMediaAccess,
    mediaAccess,
    supportsThumbnailVariants,
    effectiveMediaTier,
    effectiveThumbnailWidth,
    activateFile,
    triggerTilePulse,
    thumbnailStatusUrl,
    beginThumbnailPolling,
  };

  const handleTileImageError = useCallback((item: GalleryItem, image: HTMLImageElement, useVaultPreview: boolean) => {
    const latest = latestRef.current;
    const buildUrl = (access: MediaAccess | null, forceThumb = false) => {
      const kind = useVaultPreview && !forceThumb ? "preview" : "thumbnail";
      const url = mediaUrl(
        item.id,
        item.modificationTime,
        kind,
        access,
        undefined,
        latest.effectiveMediaTier,
        latest.effectiveThumbnailWidth,
        latest.supportsThumbnailVariants,
      );
      return isRenderedPreview(item.previewCapability) ? `${url}&design=1` : url;
    };
    if (useVaultPreview && image.dataset.previewFallback !== "true") {
      image.dataset.previewFallback = "true";
      image.src = buildUrl(latest.mediaAccess, true);
      return;
    }
    const retryAccess = (): void => {
      const current = latestRef.current;
      if (current.mediaAccess && image.dataset.accessRetry !== "true") {
        image.dataset.accessRetry = "true";
        void current.onRefreshMediaAccess().then((refreshed) => {
          if (!image.isConnected) return;
          image.src = buildUrl(refreshed, image.dataset.previewFallback === "true");
        });
        return;
      }
      if (image.dataset.unsignedFallback !== "true" && image.src.includes("access=")) {
        image.dataset.unsignedFallback = "true";
        image.src = buildUrl(null, image.dataset.previewFallback === "true");
        return;
      }
      setThumbnailStates((prev) => new Map(prev).set(item.id, "failed"));
    };
    void api<ThumbnailJobStatus>(latest.thumbnailStatusUrl(item.id))
      .then((status) => {
        if (!image.isConnected) return;
        if (status.state === "pending") {
          setThumbnailStates((prev) => new Map(prev).set(item.id, "pending"));
          latestRef.current.beginThumbnailPolling(item.id);
          return;
        }
        if (status.state === "failed") {
          setThumbnailStates((prev) => new Map(prev).set(item.id, "failed"));
          return;
        }
        if (status.state === "ready" && !image.dataset.readyRetry) {
          image.dataset.readyRetry = "true";
          image.src = `${buildUrl(latestRef.current.mediaAccess, image.dataset.previewFallback === "true")}&thumbReady=${Date.now()}`;
          return;
        }
        retryAccess();
      })
      .catch(retryAccess);
  }, []);

  const handleTilePointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    lastPointerTypeRef.current = event.pointerType;
  }, []);

  const handleTileMouseEnter = useCallback((index: number) => {
    hoveredIndexRef.current = index;
  }, []);

  const handleTileMouseLeave = useCallback((index: number) => {
    if (hoveredIndexRef.current === index) hoveredIndexRef.current = null;
  }, []);

  const handleTileMouseDown = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button === 1 && latestRef.current.controls.middleClickAction !== "system-default") {
      event.preventDefault();
    }
  }, []);

  const handleTileAuxClick = useCallback((item: GalleryItem, event: React.MouseEvent<HTMLButtonElement>) => {
    const latest = latestRef.current;
    if (event.button !== 1 || latest.controls.middleClickAction === "system-default") return;
    event.preventDefault();
    latest.triggerTilePulse(item.id);
    if (latest.controls.middleClickAction === "new-window") {
      latest.onOpenExternal(item);
    } else if (latest.controls.middleClickAction === "plugin") {
      latest.onMiddleClickPlugin(item);
    }
  }, []);

  const handleTileClick = useCallback((item: GalleryItem, index: number, event: React.MouseEvent<HTMLButtonElement>) => {
    const latest = latestRef.current;
    if (latest.selectionMode) {
      latest.onToggleSelected(item.id);
      return;
    }
    setFocusedIndex(index);
    latest.onFocusItem?.(item.id);
    if (latest.compareAnchorId || lastPointerTypeRef.current === "touch") {
      latest.onSelect(index, { originRect: event.currentTarget.getBoundingClientRect() });
    }
  }, []);

  const handleTileDoubleClick = useCallback((item: GalleryItem, index: number, event: React.MouseEvent<HTMLButtonElement>) => {
    const latest = latestRef.current;
    if (latest.selectionMode || latest.compareAnchorId) return;
    setFocusedIndex(index);
    latest.onFocusItem?.(item.id);
    const originRect = (event.currentTarget.querySelector<HTMLElement>(".tile-media") ?? event.currentTarget).getBoundingClientRect();
    latest.activateFile(index, item, originRect);
  }, []);

  const handleTileKeyDown = useCallback((item: GalleryItem, index: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
    const latest = latestRef.current;
    if (latest.selectionMode || latest.keyboardShortcutsBlocked) return;
    const key = navigationKey(event);
    if (key) {
      event.preventDefault();
      latest.moveFocus(index, key);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      latest.onFocusItem?.(item.id);
      const originRect = (event.currentTarget.querySelector<HTMLElement>(".tile-media") ?? event.currentTarget).getBoundingClientRect();
      latest.activateFile(index, item, originRect);
    }
  }, []);

  const handleTileContextMenu = useCallback((item: GalleryItem, event: React.MouseEvent<HTMLButtonElement>) => {
    const handler = latestRef.current.onContextItem;
    if (handler && !(event.target instanceof Element && event.target.closest("input,textarea,[contenteditable]"))) {
      event.stopPropagation();
      event.preventDefault();
      handler(item.id, event.clientX, event.clientY);
    }
  }, []);

  const handleTileDragStart = useCallback((item: GalleryItem, event: React.DragEvent<HTMLButtonElement>) => {
    const latest = latestRef.current;
    if (!latest.onItemDragStart) return;
    const itemIds = resolveItemDragIds(item.id, latest.selectionMode, latest.selectedIds);
    const drag: InternalDrag = { kind: "item", itemIds, sourceFolderId: latest.sourceFolderId };
    if (!latest.onItemDragStart(drag, event.dataTransfer)) event.preventDefault();
  }, []);

  const handleTileDragEnd = useCallback(() => {
    latestRef.current.onItemDragEnd?.();
  }, []);

  const isListView = viewMode === "list";
  const isGridView = viewMode === "grid";
  const hasContextMenu = Boolean(onContextItem);
  const canDragItems = Boolean(onItemDragStart);

  const gallery = (
    <div
      className={`gallery-scroll${header ? " has-header" : ""}${controls.hoverZoom ? " has-hover-zoom" : ""}`}
      ref={scrollRef}
      onContextMenu={(e) => {
        if (!onCanvasMenu || (e.target instanceof Element && e.target.closest("button,a,input,textarea,select,[contenteditable],.image-tile"))) return;
        e.preventDefault();
        onCanvasMenu(e.clientX, e.clientY, e.currentTarget.scrollTop);
      }}
      onPointerDown={compareAnchorId ? undefined : startMarquee}
    >
      <div ref={headerRef}>{header}</div>
      {items.length === 0 && !loading ? (
        emptyContent ?? <div className="empty-state">
          <p>{emptyStateAction?.kind === "library" ? emptyStateAction.title : "没有找到素材"}</p>
          <span>{emptyStateAction?.kind === "library" ? emptyStateAction.message : emptyStateAction?.kind === "clear-filters" ? "试试移除筛选条件，看看更多素材。" : emptyStateAction?.kind === "parent-folder" ? "这个文件夹里暂时没有可显示的素材。" : "当前范围没有可显示的素材。"}</span>
          {emptyStateAction?.onActivate && <button type="button" onClick={emptyStateAction.onActivate}>{emptyStateAction.label}</button>}
        </div>
      ) : (
        <div className="virtual-canvas" ref={canvasRef} style={{ height: layout.height }}>
          <div ref={marqueeBoxRef} className="gallery-marquee" style={{ display: "none", left: 0, top: 0 }} aria-hidden="true" />
          {visibleTiles.map((tile) => {
            const item = items[tile.index];
            if (!item) return null;
            const compareRole = compareAnchorId ? (item.id === compareAnchorId ? "first" : "candidate") : undefined;
            return (
              <GalleryTile
                key={item.id}
                item={item}
                index={tile.index}
                x={tile.x}
                y={tile.y}
                width={tile.width}
                height={tile.height}
                isAboveFold={tile.index < 16}
                isListView={isListView}
                isGridView={isGridView}
                hasFooter={hasFooter}
                footerHeight={footerHeight}
                selectionMode={selectionMode}
                isSelected={selectedIds.has(item.id)}
                isFocused={focusedIndex === tile.index}
                isPulsing={pulsingId === item.id}
                isContextTarget={contextId === item.id}
                compareRole={compareRole}
                isCompareDisabled={Boolean(compareAnchorId) && (item.id === compareAnchorId || !isImageVisualItem(item))}
                canEditBookmarks={Boolean(canEditBookmarks)}
                hasContextMenu={hasContextMenu}
                draggable={canDragItems}
                originalsAllowed={originalsAllowed}
                display={display}
                thumbnailBackground={thumbnailBackground}
                thumbnailState={thumbnailStates.get(item.id)}
                thumbnailRetryVersion={thumbnailRetryVersions.get(item.id) ?? 0}
                mediaAccess={mediaAccess}
                effectiveMediaTier={effectiveMediaTier}
                effectiveThumbnailWidth={effectiveThumbnailWidth}
                supportsThumbnailVariants={supportsThumbnailVariants}
                fontSampleText={previewPreferences.fontSampleText}
                onImageError={handleTileImageError}
                onPointerDown={handleTilePointerDown}
                onMouseEnter={handleTileMouseEnter}
                onMouseLeave={handleTileMouseLeave}
                onMouseDown={handleTileMouseDown}
                onAuxClick={handleTileAuxClick}
                onClick={handleTileClick}
                onDoubleClick={handleTileDoubleClick}
                onKeyDown={handleTileKeyDown}
                onContextMenu={handleTileContextMenu}
                onDragStart={handleTileDragStart}
                onDragEnd={handleTileDragEnd}
              />
            );
          })}
        </div>
      )}
      {loading && <div className="loading-line"><span /></div>}
    </div>
  );

  return (
    <div className="gallery-stage" ref={stageRef}>
      {gallery}
    </div>
  );
});
