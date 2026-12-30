import {ContextMenu,Divider,QuickBar,Row,nativeMenu,type PointMenu} from "./ContextMenu";
import {MediaRows} from "./MediaMenu";
import { useTimelineBookmarks } from "../use-timeline-bookmarks";
import { formatBytes, formatDate } from "../format";
import { Range } from "./SettingControls";
import { ArtworkSources } from "./ArtworkSources";
import { editSingle, type Decision, type RecordChanges } from "../organize";
import { isRenderedPreview } from "../../server/media-types";
import { artworkTitle } from "../artwork-title";
import { BookOpen, Ellipsis, FlipHorizontal, Globe, Heart, Image as ImageIcon, Maximize, Star, Tag, UserRound, Check, ChevronLeft, ChevronRight, Columns2, Download, Eye, EyeOff, ExternalLink, Film, FolderPlus, Info, LoaderCircle, MessageSquarePlus, Minus, Plus, RotateCcw, RotateCw, Trash2, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { api, createRegionAnnotation, deleteRegionAnnotation, fetchRegionAnnotations, updateRegionAnnotation } from "../api";
import { itemDetailsCache as detailsCache } from "../item-details-cache";
import { creatorAvatarHashUrl, detectClientMediaTier, mediaUrl } from "../media";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import type { ThumbnailQuality } from "../gallery-display";
import type { FontPreviewMetadata } from "../font-preview";
import { formatTimecode, sortTimelineBookmarks } from "../timeline-bookmarks";
import type { GalleryItem, ItemDetails, MediaAccess, PreviewJobStatus, RegionAnnotation, TagSummary } from "../types";
import { RegionAnnotationOverlay } from "./RegionAnnotationOverlay";
import { StarRatingInput } from "./StarRatingInput";
import { TagChipsEditor } from "./TagChipsEditor";

const AudioWaveformPlayer = lazy(() => import("./AudioWaveformPlayer").then((m) => ({ default: m.AudioWaveformPlayer })));
const GifFramePlayer = lazy(() => import("./GifFrameControls").then((m) => ({ default: m.GifFramePlayer })));
const Model3DViewer = lazy(() => import("./Model3DViewer").then((m) => ({ default: m.Model3DViewer })));
const VideoTimelinePlayer = lazy(() => import("./VideoTimelinePlayer").then((m) => ({ default: m.VideoTimelinePlayer })));
import { createDefaultShortcutBindings, isEditableElement, matchesShortcut, matchesWhen } from "../shortcuts";
import type { ShortcutBinding } from "../shortcuts";
import { DEFAULT_PREVIEW_PREFERENCES, getUiZoomFactor, readStoredItemRotation, writeStoredItemRotation } from "../ui-preferences";
import type { PreviewPreferences, SpacebarAction, WheelAction } from "../ui-preferences";
import { animateFlipClose, animateFlipOpen, canAnimate, useOpenPresence } from "../motion";
import { computeActualSizeScale, constrainTransform, normalizeWheelDelta, rotatedBounds, rotatedFitScale, type ImageTransform, zoomAroundPoint } from "../zoom";

interface LightboxProps {
  originRect?: DOMRect;
  item: GalleryItem;
  currentIndex: number;
  itemCount: number;
  hasMoreItems: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  onSelectFolder: (folderId: string) => void;
  onSelectTag: (tag: string) => void;
  onSelectColor: (hex: string) => void;
  mediaAccess: MediaAccess | null;
  onRefreshMediaAccess: () => Promise<MediaAccess | null>;
  wheelAction?: WheelAction;
  spacebarAction?: SpacebarAction;
  quickPreview?: boolean;
  shortcutBindings?: ShortcutBinding[];
  previewPreferences?: PreviewPreferences;
  originalsAllowed?: boolean;
  thumbnailWidth?: ThumbnailWidth | null;
  thumbnailQuality?: ThumbnailQuality;
  supportsThumbnailVariants?: boolean;
  isAdmin?: boolean;
  profileId?: string;
  allTags?: TagSummary[];
  onNeedTags?: () => void;
  onItemUpdated?: (updated: ItemDetails, meta?: { tagsChanged?: boolean }) => void;
  onAnnotationCountChange?: (itemId: string, count: number) => void;
  onOpenCompare?: (item: GalleryItem) => void;
  record: RecordChanges;
  onEditing: (busy: boolean) => void;
  review: {
    active: boolean;
    decision?: Decision;
    rejected: number;
    start: () => void;
    finish: () => void;
    decide: (value?: Decision) => void;
    busy: boolean;
    canUndo: boolean;
    undo: () => void;
    repeat: () => void;
    names: string[];
  };
  onClassify?: (ids: string[]) => void;
  folderRevision?: number;
  onTrash?:()=>void;
  onProfileImage?:(id:string,slot:"avatar"|"banner")=>void;
  onRestore?: (id: string) => void;
}

interface Point {
  x: number;
  y: number;
}

type Gesture =
  | { type: "drag"; start: Point; origin: ImageTransform }
  | { type: "pinch"; distance: number; center: Point; origin: ImageTransform };

const lastViewPositions = new Map<string, ImageTransform>();
const FONT_SAMPLE_COLORS = [
  { label: "主文字", value: "var(--text-primary)" },
  { label: "次要文字", value: "var(--text-secondary)" },
  { label: "弱化文字", value: "var(--text-tertiary)" },
  { label: "强调色", value: "var(--accent)" },
  { label: "警示色", value: "var(--warn)" },
] as const;
const FONT_PREVIEW_MAX_BYTES = 64 * 1024 * 1024;
const MAX_FONT_METADATA_CACHE = 20;
const fontMetadataCache = new Map<string, FontPreviewMetadata>();

function getCachedFontMetadata(key: string): FontPreviewMetadata | undefined {
  const entry = fontMetadataCache.get(key);
  if (!entry) return undefined;
  fontMetadataCache.delete(key);
  fontMetadataCache.set(key, entry);
  return entry;
}

function setCachedFontMetadata(key: string, value: FontPreviewMetadata): void {
  fontMetadataCache.delete(key);
  fontMetadataCache.set(key, value);
  while (fontMetadataCache.size > MAX_FONT_METADATA_CACHE) {
    const oldest = fontMetadataCache.keys().next().value as string | undefined;
    if (!oldest) break;
    fontMetadataCache.delete(oldest);
  }
}

function saveLastViewPosition(itemId: string, transform: ImageTransform): void {
  lastViewPositions.delete(itemId);
  lastViewPositions.set(itemId, transform);
  while (lastViewPositions.size > 200) {
    const oldest = lastViewPositions.keys().next().value as string | undefined;
    if (!oldest) break;
    lastViewPositions.delete(oldest);
  }
}

function distance(left: Point, right: Point): number {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

function midpoint(left: Point, right: Point): Point {
  return { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
}

export function Lightbox({ originRect, item, currentIndex, itemCount, hasMoreItems, hasPrevious, hasNext, onPrevious, onNext, onClose: finishClose, onSelectFolder, onSelectTag, onSelectColor, mediaAccess: initialMediaAccess, onRefreshMediaAccess, wheelAction = "navigate", spacebarAction = "quick-preview", quickPreview = false, shortcutBindings, previewPreferences = DEFAULT_PREVIEW_PREFERENCES, originalsAllowed = true, thumbnailWidth = null, thumbnailQuality = "performance", supportsThumbnailVariants = true, isAdmin = false, profileId, allTags = [], onNeedTags, onItemUpdated, onAnnotationCountChange, onOpenCompare, onTrash,onProfileImage,onRestore, onClassify, folderRevision, review, record, onEditing }: LightboxProps) {
  const [original, setOriginal] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [originalLoaded, setOriginalLoaded] = useState(false);
  const [nativePreviewMessage, setNativePreviewMessage] = useState("");
  const [transform, setTransformState] = useState<ImageTransform>({ scale: 1, x: 0, y: 0 });
  const [menu,setMenu]=useState<PointMenu>();
  const [mirror,setMirror]=useState(false);
  const [rotation, setRotation] = useState<number>(() => (
    previewPreferences.rotateMode === "write" ? readStoredItemRotation(item.id) : 0
  ));
  const [displayRotation, setDisplayRotation] = useState<number>(() => (
    previewPreferences.rotateMode === "write" ? readStoredItemRotation(item.id) : 0
  ));
  const [manipulating, setManipulating] = useState(false);
  const [zoomAnimating, setZoomAnimating] = useState(false);
  const zoomAnimTimerRef = useRef<number | null>(null);
  const [swipeDragX, setSwipeDragX] = useState(0);
  const [panBounceY, setPanBounceY] = useState(0);
  const [reading, setReading] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  const [ratingOpen, setRatingOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsPresence = useOpenPresence(detailsOpen, 150);
  const [details, setDetails] = useState<ItemDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState("");
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [advance, setAdvance] = useState(() => localStorage.getItem("raven-advance-rating") === "true");
  const [savingMeta, setSavingMeta] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const commitInFlightRef = useRef(false);
  const activeItemIdRef = useRef(item.id);
  activeItemIdRef.current = item.id;
  const [mediaAccess, setMediaAccess] = useState(initialMediaAccess);
  const [mediaRetry, setMediaRetry] = useState(0);
  const mediaTier = detectClientMediaTier();
  const compactMedia = mediaTier === "compact";
  const autoOriginalScale = compactMedia ? 2.5 : 1.35;
  const [previewStatus, setPreviewStatus] = useState<PreviewJobStatus | null>(null);
  const [nativePrepareRequested, setNativePrepareRequested] = useState(false);
  const [fontFamily, setFontFamily] = useState<string | null>(null);
  const [fontMetadata, setFontMetadata] = useState<FontPreviewMetadata | null>(null);
  const [fontLoadMessage, setFontLoadMessage] = useState("");
  const [fontTab, setFontTab] = useState<"preview" | "sizes" | "glyphs" | "metadata">("preview");
  const [fontSampleSize, setFontSampleSize] = useState(32);
  const [fontSampleColor, setFontSampleColor] = useState<(typeof FONT_SAMPLE_COLORS)[number]["value"]>(FONT_SAMPLE_COLORS[0].value);
  const [regionAnnotations, setRegionAnnotations] = useState<RegionAnnotation[]>([]);
  const regionAnnotationsRef = useRef<RegionAnnotation[]>([]);
  regionAnnotationsRef.current = regionAnnotations;
  const [annotationsVisible, setAnnotationsVisible] = useState(true);
  const [annotating, setAnnotating] = useState(false);
  const [highlightedAnnotationId, setHighlightedAnnotationId] = useState<string | null>(null);
  const [timelineSeekRequest, setTimelineSeekRequest] = useState<{ timeSec: number; frameIndex: number | null; nonce: number } | null>(null);
  const [gifFramesRequested, setGifFrameMode] = useState<boolean>(false);
  const gifFrameMode = originalsAllowed && gifFramesRequested;
  const [imageBoxSize, setImageBoxSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const stageSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const stageRectRef = useRef<DOMRect | null>(null);
  const activeImgSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const panRafRef = useRef(0);
  const pendingTransformRef = useRef<ImageTransform | null>(null);
  const effectiveThumbTier = supportsThumbnailVariants
    ? (thumbnailQuality === "quality" ? "standard" : (thumbnailWidth ? mediaTier : "compact"))
    : mediaTier;
  const effectiveThumbWidth = supportsThumbnailVariants && thumbnailQuality === "quality"
    ? (thumbnailWidth && thumbnailWidth >= 640 ? thumbnailWidth : 640)
    : thumbnailWidth;
  const thumbBaseUrl = mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess, undefined, effectiveThumbTier, effectiveThumbWidth, supportsThumbnailVariants);
  const matchedThumbUrl = isRenderedPreview(item.previewCapability) ? `${thumbBaseUrl}&design=1` : thumbBaseUrl;
  const reviewPresence = useOpenPresence(Boolean(onClassify && review.active), 150);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const closeTo = useCallback((done: () => void) => {
    const root = lightboxRef.current;
    if (!root || !canAnimate(root)) {
      done();
      return;
    }
    if (root.classList.contains("is-closing")) return;
    root.classList.add("is-closing");
    const duration = quickPreview ? 120 : 150;
    const stageEl = stageRef.current;
    const targetTile = document.querySelector<HTMLElement>(`.gallery-scroll [data-item-id="${CSS.escape(activeItemIdRef.current)}"]`);
    const targetMedia = targetTile?.querySelector<HTMLElement>(".tile-media") ?? targetTile;
    const scrollEl = document.querySelector(".gallery-scroll");
    const activeMedia = stageEl?.querySelector<HTMLElement>(".lightbox-image.is-loaded, .lightbox-placeholder:not(.is-hidden), .lightbox-video");
    const bgExit = root.animate(
      [{ opacity: getComputedStyle(root).opacity }, { opacity: 0 }],
      { duration, easing: "cubic-bezier(0.4, 0, 0.7, 0.2)", fill: "forwards" },
    );
    if (activeMedia && !quickPreview) {
      animateFlipClose(activeMedia, targetMedia?.getBoundingClientRect(), scrollEl, { duration });
    }
    bgExit.onfinish = () => {
      if (root.isConnected) done();
    };
  }, [quickPreview]);
  const onClose = useCallback(() => closeTo(finishClose), [closeTo, finishClose]);
  const stageRef = useRef<HTMLDivElement>(null);
  const previewImageRef = useRef<HTMLImageElement>(null);
  const originalImageRef = useRef<HTMLImageElement>(null);
  const placeholderRef = useRef<HTMLImageElement>(null);
  const gifCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const transformRef = useRef(transform);
  const rotationRef = useRef(rotation);
  rotationRef.current = rotation;
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const swipeStart = useRef<Point | null>(null);
  const lastTap = useRef<{ time: number; point: Point } | null>(null);
  const lastPointerType = useRef("");
  const detailsRequest = useRef(0);
  const detailsController = useRef<AbortController | null>(null);
  useEffect(() => () => {
    detailsRequest.current++;
    detailsController.current?.abort();
  }, [item.id, profileId]);
  const prevIndexRef = useRef(currentIndex);
  const wheelNavDirectionRef = useRef(0);
  const wheelQuietTimerRef = useRef<number | null>(null);
  const panBounceTimerRef = useRef<number | null>(null);
  const restoredPositionRef = useRef(false);
  const actualRatioAppliedRef = useRef(false);

  const positionKey = JSON.stringify([profileId, item.id]);
  const setTransform = useCallback((next: ImageTransform, persist = true) => {
    transformRef.current = next;
    setTransformState(next);
    if (persist && !reading && previewPreferences.rememberLastPosition) {
      saveLastViewPosition(positionKey, next);
    }
  }, [positionKey, reading, previewPreferences.rememberLastPosition]);

  const rawBounds = useCallback(() => {
    return {
      imageWidth: activeImgSizeRef.current.width,
      imageHeight: activeImgSizeRef.current.height,
      viewportWidth: stageSizeRef.current.width,
      viewportHeight: stageSizeRef.current.height,
    };
  }, []);

  const scheduleTransform = useCallback((next: ImageTransform) => {
    transformRef.current = next;
    pendingTransformRef.current = next;
    if (!panRafRef.current) {
      panRafRef.current = requestAnimationFrame(() => {
        panRafRef.current = 0;
        const pending = pendingTransformRef.current;
        if (pending) {
          pendingTransformRef.current = null;
          setTransform(pending);
        }
      });
    }
  }, [setTransform]);

  useEffect(() => () => {
    if (panRafRef.current) cancelAnimationFrame(panRafRef.current);
  }, []);

  const bounds = useCallback(() => rotatedBounds(rawBounds(), rotationRef.current), [rawBounds]);

  const slideAnimRef = useRef<Animation | null>(null);
  const triggerZoomAnim = useCallback(() => {
    setZoomAnimating(true);
    if (zoomAnimTimerRef.current !== null) window.clearTimeout(zoomAnimTimerRef.current);
    zoomAnimTimerRef.current = window.setTimeout(() => {
      zoomAnimTimerRef.current = null;
      setZoomAnimating(false);
    }, 220);
  }, []);
  const cancelZoomAnim = useCallback(() => {
    if (zoomAnimTimerRef.current !== null) {
      window.clearTimeout(zoomAnimTimerRef.current);
      zoomAnimTimerRef.current = null;
    }
    setZoomAnimating(false);
  }, []);

  const resetZoom = useCallback(() => {
    triggerZoomAnim();
    setReading(false);
    setTransform({ scale: 1, x: 0, y: 0 });
  }, [setTransform, triggerZoomAnim]);

  const rotate = useCallback((delta:number) => {
    triggerZoomAnim();
    const next = (rotationRef.current + 360+delta) % 360;
    rotationRef.current = next;
    setRotation(next);
    setDisplayRotation((prev) => prev + delta);
    if (previewPreferences.rotateMode === "write") {
      writeStoredItemRotation(item.id, next);
    }
    setTransform(constrainTransform(transformRef.current, rotatedBounds(rawBounds(), next)));
  }, [item.id, previewPreferences.rotateMode, rawBounds, setTransform, triggerZoomAnim]);

  const applyZoom = useCallback((scale: number, point: Point = { x: 0, y: 0 }, animate = false) => {
    if (animate) triggerZoomAnim();
    else cancelZoomAnim();
    const next = zoomAroundPoint(transformRef.current, scale, point.x, point.y, bounds());
    setTransform(next);
    if (originalsAllowed && next.scale > autoOriginalScale && item.previewCapability === "native-image" && !original) {
      setOriginalLoaded(false);
      setOriginal(true);
      setNativePreviewMessage("正在加载原图");
    }
  }, [originalsAllowed, autoOriginalScale, bounds, cancelZoomAnim, item.previewCapability, original, setTransform, triggerZoomAnim]);

  useEffect(() => {
    setMediaAccess(initialMediaAccess);
  }, [initialMediaAccess]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    lightboxRef.current?.focus();
    return () => {
      if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
      previousFocusRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const root = lightboxRef.current;
    const stageEl = stageRef.current;
    if (!root || quickPreview || !canAnimate(root)) return;
    const bgAnim = root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    const flipAnim = stageEl ? animateFlipOpen(stageEl, originRect, { duration: 210 }) : null;
    return () => {
      bgAnim.cancel();
      flipAnim?.cancel();
    };
  }, [originRect, quickPreview]);

  useEffect(() => {
    const previous = prevIndexRef.current;
    prevIndexRef.current = currentIndex;
    if (previous === currentIndex) return;
    const stageEl = stageRef.current;
    const direction = currentIndex > previous ? 1 : -1;
    const target = stageEl?.querySelector<HTMLElement>(".lightbox-image.is-loaded, .lightbox-placeholder:not(.is-hidden), .lightbox-video");
    if (canAnimate(target)) {
      slideAnimRef.current?.cancel();
      slideAnimRef.current = target.animate(
        [
          { opacity: 0.38, translate: `${direction * 26}px 0px` },
          { opacity: 1, translate: "0px 0px" },
        ],
        { duration: 190, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      );
    }
  }, [currentIndex]);

  useEffect(() => () => {
    slideAnimRef.current?.cancel();
    if (zoomAnimTimerRef.current !== null) window.clearTimeout(zoomAnimTimerRef.current);
    if (panBounceTimerRef.current !== null) window.clearTimeout(panBounceTimerRef.current);
    if (wheelQuietTimerRef.current !== null) window.clearTimeout(wheelQuietTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    setOriginal(false);
    setLoaded(false);
    setOriginalLoaded(false);
    setNativePreviewMessage("");
    setRatingOpen(false);
    setEditingTags(false);
    setDetails(detailsCache.get(item.id) ?? null);
    setDetailsLoading(false);
    setDetailsError("");
    setMediaRetry(0);
    setPreviewStatus(null);
    setNativePrepareRequested(false);
    setFontFamily(null);
    setGifFrameMode(false);
    setTimelineSeekRequest(null);
    activeImgSizeRef.current = { width: 0, height: 0 };
    gifCanvasRef.current = null;
    detailsRequest.current += 1;
    setMenu(undefined);setMirror(false);
    actualRatioAppliedRef.current = false;
    const initRot = previewPreferences.rotateMode === "write" ? readStoredItemRotation(item.id) : 0;
    setRotation(initRot);
    setDisplayRotation(initRot);
    setSwipeDragX(0);
    const savedPosition = previewPreferences.rememberLastPosition ? lastViewPositions.get(positionKey) : undefined;
    if (savedPosition) {
      restoredPositionRef.current = true;
      transformRef.current = savedPosition;
      setTransformState(savedPosition);
    } else {
      restoredPositionRef.current = false;
      transformRef.current = { scale: 1, x: 0, y: 0 };
      setTransformState({ scale: 1, x: 0, y: 0 });
    }
  }, [item.ext, item.id, positionKey, previewPreferences.rememberLastPosition, previewPreferences.rotateMode]);

  const applyActualRatioIfNeeded = useCallback((image: HTMLImageElement | null) => {
    if (
      previewPreferences.defaultRatio !== "actual" ||
      restoredPositionRef.current ||
      actualRatioAppliedRef.current ||
      !image ||
      !item.width
    ) {
      return;
    }
    const displayedWidth = image.clientWidth;
    if (displayedWidth <= 0) return;
    actualRatioAppliedRef.current = true;
    const targetScale = computeActualSizeScale(
      item.width,
      displayedWidth,
      window.devicePixelRatio || 1,
      getUiZoomFactor(),
    );
    if (targetScale > 1.02) {
      setTransform({ scale: targetScale, x: 0, y: 0 }, false);
      if (originalsAllowed && targetScale > autoOriginalScale && item.previewCapability === "native-image" && !original) {
        setOriginalLoaded(false);
        setOriginal(true);
        setNativePreviewMessage("正在加载原图");
      }
    }
  }, [originalsAllowed, autoOriginalScale, item.previewCapability, item.width, original, previewPreferences.defaultRatio, setTransform]);

  const isVideo = item.previewCapability === "native-video";
  const isAudio = item.previewCapability === "native-audio";
  const isModel3D = item.previewCapability === "model-3d";
  const isGif = item.ext.toLowerCase() === "gif" && item.previewCapability === "native-image";
  const supportsTimelineBookmarks = originalsAllowed && (isVideo || isAudio || isGif);
  const restrictedPreview = !originalsAllowed && (isVideo || isAudio || isModel3D || item.previewCapability === "font-sample");
  const preparedPreview = isRenderedPreview(item.previewCapability);
  const managedPreview = item.previewCapability === "native-image" || preparedPreview;
  const imagePreview = managedPreview || item.previewCapability === "thumbnail-only";
  const previewUrl = item.previewCapability === "native-image" && !nativePrepareRequested
    ? mediaUrl(item.id, item.modificationTime, "preview", mediaAccess, undefined, mediaTier)
    : previewStatus?.state === "ready" ? previewStatus.previewUrl : null;

  useEffect(() => {
    if (!managedPreview || (isGif && gifFrameMode)) return;
    // For native images, load the preview URL directly in 1 RTT without an upfront POST /prepare.
    // Only fall back to prepare/poll if direct loading fails (e.g. 202 rendering for huge uncached originals).
    if (item.previewCapability === "native-image" && !nativePrepareRequested) {
      setPreviewStatus({
        state: "ready",
        renderer: "native",
        previewUrl: mediaUrl(item.id, item.modificationTime, "preview", mediaAccess, undefined, mediaTier),
        fallbackUrl: mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess, undefined, mediaTier),
        message: null,
        pollAfterMs: null,
      });
      return;
    }
    const controller = new AbortController();
    let timer = 0;
    const tierQuery = compactMedia ? "?tier=compact" : "";
    const update = async (prepare: boolean): Promise<void> => {
      try {
        const next = await api<PreviewJobStatus>(
          `/api/items/${item.id}/preview/${prepare ? "prepare" : "status"}${tierQuery}`,
          prepare ? { method: "POST", body: "{}", signal: controller.signal } : { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPreviewStatus(next);
        if (next.state === "busy") {
          timer = window.setTimeout(() => void update(true), next.pollAfterMs ?? 1_500);
        } else if (["queued", "rendering"].includes(next.state)) {
          timer = window.setTimeout(() => void update(false), next.pollAfterMs ?? 500);
        }
      } catch (error) {
        if (!controller.signal.aborted) setPreviewStatus({
          state: "fallback",
          renderer: "thumbnail-fallback",
          previewUrl: null,
          fallbackUrl: mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess, undefined, mediaTier),
          message: error instanceof Error ? error.message : "预览处理失败，已使用缩略图",
          pollAfterMs: null,
        });
      }
    };
    void update(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [compactMedia, gifFrameMode, isGif, item.id, item.modificationTime, item.previewCapability, managedPreview, mediaAccess, mediaRetry, mediaTier, nativePrepareRequested]);

  useEffect(() => {
    if (!originalsAllowed || item.previewCapability !== "font-sample") return;
    let active = true;
    let loadedFont: FontFace | null = null;
    const family = `viewer-font-${item.id}`;
    const controller = new AbortController();
    setFontMetadata(null);
    setFontLoadMessage("");
    setFontFamily(null);

    if (item.size > FONT_PREVIEW_MAX_BYTES) {
      setFontLoadMessage("字体文件超过 64 MB，已跳过解析");
      return;
    }

    void fetch(mediaUrl(item.id, item.modificationTime, "original", null), { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("读取字体文件失败");
        const contentLength = Number(response.headers.get("Content-Length"));
        if (contentLength > FONT_PREVIEW_MAX_BYTES) throw new Error("字体文件超过 64 MB，已跳过解析");
        return response.arrayBuffer();
      })
      .then(async (buffer) => {
        if (!active) return;
        const bytes = new Uint8Array(buffer);
        const cacheKey = `${item.id}:${item.modificationTime}`;
        let metadata = getCachedFontMetadata(cacheKey);
        if (!metadata) {
          const parser = await import("../font-preview");
          if (!active) return;
          metadata = parser.parseFontPreviewMetadata(bytes);
          setCachedFontMetadata(cacheKey, metadata);
        }
        const face = new FontFace(family, bytes);
        loadedFont = await face.load();
        if (!active || !loadedFont) return;
        document.fonts.add(loadedFont);
        setFontMetadata(metadata);
        setFontFamily(family);
      })
      .catch((error: unknown) => {
        if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
        setFontLoadMessage(error instanceof Error ? error.message : "字体解析失败");
      });

    return () => {
      active = false;
      controller.abort();
      if (loadedFont) document.fonts.delete(loadedFont);
    };
  }, [originalsAllowed, item.id, item.modificationTime, item.previewCapability, item.size]);

  const retryPreviewMedia = useCallback(async (): Promise<void> => {
    if (mediaRetry < 1 && mediaAccess) {
      const refreshed = await onRefreshMediaAccess();
      if (refreshed) {
        setMediaAccess(refreshed);
        setMediaRetry((value) => value + 1);
        return;
      }
    }
    if (originalsAllowed && item.previewCapability === "native-image") {
      setOriginalLoaded(false);
      setOriginal(true);
      setNativePreviewMessage("高清预览不可用，正在加载原图");
    }
  }, [originalsAllowed, item.previewCapability, mediaAccess, mediaRetry, onRefreshMediaAccess]);

  const toggleOriginal = useCallback(() => {
    setOriginalLoaded(false);
    setNativePreviewMessage("");
    setOriginal((value) => !value);
  }, []);

  const loadDetails = useCallback(async () => {
    const cached = detailsCache.get(item.id);
    if (cached) {
      setDetails(cached);
      return;
    }
    const request = ++detailsRequest.current;
    detailsController.current?.abort();
    const controller = new AbortController();
    detailsController.current = controller;
    setDetailsLoading(true);
    setDetailsError("");
    try {
      const response = await api<ItemDetails>(`/api/items/${encodeURIComponent(item.id)}`, { signal: controller.signal });
      if (detailsRequest.current === request) {
        detailsCache.set(item.id, response);
        setDetails(response);
      }
    } catch (error) {
      if (detailsRequest.current === request) {
        setDetailsError(error instanceof Error ? error.message : "无法读取图片信息");
      }
    } finally {
      if (detailsRequest.current === request) setDetailsLoading(false);
    }
  }, [item.id]);

  useEffect(() => {
    setAnnotationDraft(details?.annotation ?? "");
    setUrlDraft(details?.sourceUrl ?? "");
    setSaveError("");
  }, [details?.id, details?.annotation, details?.sourceUrl]);

  useEffect(() => {
    setSavedAt(null);
    setSaveError("");
  }, [item.id]);

  const lastAnnotationItemIdRef = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const itemChanged = lastAnnotationItemIdRef.current !== item.id;
    lastAnnotationItemIdRef.current = item.id;
    if (itemChanged || !imagePreview) {
      setRegionAnnotations([]);
      setAnnotating(false);
      setHighlightedAnnotationId(null);
    }
    if (!imagePreview || item.annotationCount === 0) return () => controller.abort();
    if (!itemChanged && regionAnnotationsRef.current.length > 0) return () => controller.abort();
    void fetchRegionAnnotations(item.id, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setRegionAnnotations((current) => [
          ...list,
          ...current.filter((entry) => !list.some((saved) => saved.id === entry.id)),
        ]);
      })
      .catch(() => {
        if (!controller.signal.aborted) setNativePreviewMessage("区域批注加载失败，请重新打开预览");
      });
    return () => controller.abort();
  }, [imagePreview, item.annotationCount, item.id]);

  const { timelineBookmarks, handleCreateTimelineBookmark, handleUpdateTimelineBookmark, handleDeleteTimelineBookmark } = useTimelineBookmarks(item.id, supportsTimelineBookmarks, setNativePreviewMessage);

  const handleGifFallbackToNative = useCallback((reason: string) => {
    setGifFrameMode(false);
    setNativePreviewMessage(reason);
  }, []);

  const syncImageBoxSize = useCallback(() => {
    const isGifCanvas = isGif && gifFrameMode && gifCanvasRef.current;
    const activeImg = isGifCanvas
      ? gifCanvasRef.current
      : original && originalLoaded
        ? originalImageRef.current
        : loaded ? previewImageRef.current : placeholderRef.current;
    if (!activeImg) return;
    const w = activeImg.clientWidth;
    const h = activeImg.clientHeight;
    activeImgSizeRef.current = { width: w, height: h };
    const stage = stageRef.current;
    if (stage) {
      stageSizeRef.current = { width: stage.clientWidth, height: stage.clientHeight };
    }
    setImageBoxSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
  }, [gifFrameMode, isGif, loaded, original, originalLoaded]);

  const handleGifCanvasReady = useCallback((canvas: HTMLCanvasElement | null) => {
    gifCanvasRef.current = canvas;
    if (canvas) {
      setLoaded(true);
      syncImageBoxSize();
    }
  }, [syncImageBoxSize]);

  useEffect(() => {
    syncImageBoxSize();
    const isGifCanvas = isGif && gifFrameMode && gifCanvasRef.current;
    const activeImg = isGifCanvas
      ? gifCanvasRef.current
      : original && originalLoaded
        ? originalImageRef.current
        : loaded ? previewImageRef.current : placeholderRef.current;
    if (!activeImg || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => syncImageBoxSize());
    observer.observe(activeImg);
    window.addEventListener("resize", syncImageBoxSize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncImageBoxSize);
    };
  }, [syncImageBoxSize, gifFrameMode, isGif, loaded, original, originalLoaded, item.id]);

  const handleCreateRegionAnnotation = useCallback(async (input: { x: number; y: number; width: number; height: number; note: string; color: string }) => {
    const targetId = item.id;
    const created = await createRegionAnnotation(targetId, input);
    if (activeItemIdRef.current !== targetId) return;
    const prev = regionAnnotationsRef.current;
    const next = prev.some((entry) => entry.id === created.id) ? prev : [...prev, created];
    regionAnnotationsRef.current = next;
    setRegionAnnotations(next);
    setAnnotationsVisible(true);
    onAnnotationCountChange?.(targetId, next.length);
  }, [item.id, onAnnotationCountChange]);

  const handleUpdateRegionAnnotation = useCallback(async (annotationId: string, patch: Partial<{ x: number; y: number; width: number; height: number; note: string; color: string }>) => {
    const targetId = item.id;
    const updated = await updateRegionAnnotation(targetId, annotationId, patch);
    if (activeItemIdRef.current !== targetId) return;
    setRegionAnnotations((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
  }, [item.id]);

  const handleDeleteRegionAnnotation = useCallback(async (annotationId: string) => {
    const targetId = item.id;
    await deleteRegionAnnotation(targetId, annotationId);
    if (activeItemIdRef.current !== targetId) return;
    const next = regionAnnotationsRef.current.filter((entry) => entry.id !== annotationId);
    regionAnnotationsRef.current = next;
    setRegionAnnotations(next);
    setHighlightedAnnotationId((prev) => (prev === annotationId ? null : prev));
    onAnnotationCountChange?.(targetId, next.length);
  }, [item.id, onAnnotationCountChange]);

  const commitMetadataPatch = useCallback(async (patch: {
    tags?: string[];
    rating?: number;
    annotation?: string;
    sourceUrl?: string;
  }): Promise<void> => {
    if (!isAdmin || !profileId || review.busy || commitInFlightRef.current || (patch.rating === undefined && details?.id !== item.id)) return;
    const targetId = item.id;
    commitInFlightRef.current = true;
    onEditing(true);
    setSavingMeta(true);
    setSaveError("");
    try {
      const updated = await editSingle(targetId, patch, profileId, record, details);
      detailsCache.set(updated.id, updated);
      if (activeItemIdRef.current === targetId) {
        detailsRequest.current++;
        setDetailsLoading(false);
        setDetailsError("");
        setDetails(updated);
        setSavedAt(Date.now());
        if (patch.rating && (advance || review.active) && (hasNext || hasMoreItems) && lightboxRef.current && !document.querySelector("dialog[open]")) onNext();
      }
      onItemUpdated?.(updated, { tagsChanged: patch.tags !== undefined });
    } catch (error) {
      if (activeItemIdRef.current === targetId) {
        setSaveError(error instanceof Error ? error.message : "保存失败");
      }
    } finally {
      commitInFlightRef.current = false;
      onEditing(false);
      setSavingMeta(false);
    }
  }, [advance, review.active, review.busy, record, onEditing, details, hasMoreItems, hasNext, isAdmin, item.id, onItemUpdated, onNext, profileId]);

  const lastFolderRevision = useRef(folderRevision);
  useEffect(() => {
    if (lastFolderRevision.current === folderRevision) return;
    lastFolderRevision.current = folderRevision;
    detailsRequest.current++;
    setDetails(null);
    setDetailsLoading(false);
  }, [folderRevision]);

  // The heart is an ordinary, undoable tag. A nonzero rating already sets item.star.
  const editable = isAdmin && Boolean(profileId) && Boolean(onClassify);
  useEffect(() => {
    if (details || (!detailsOpen && (!editable || !imagePreview || quickPreview))) return;
    const timer = window.setTimeout(() => void loadDetails(), detailsOpen ? 0 : 180);
    return () => window.clearTimeout(timer);
  }, [details, detailsOpen, editable, imagePreview, quickPreview, loadDetails, folderRevision]);

  const toggleDetails = (): void => {
    setRatingOpen(false);
    if (detailsOpen) {
      setDetailsOpen(false);
      return;
    }
    setEditingTags(false);
    setDetailsOpen(true);
  };
  const decide = useCallback((value?: Decision) => {
    if (!review.active || savingMeta || review.busy || commitInFlightRef.current) return;
    review.decide(value);
    if (hasNext || hasMoreItems) onNext();
  }, [review, savingMeta, hasNext, hasMoreItems, onNext]);
  const canViewOriginal = originalsAllowed && item.previewCapability === "native-image" && !(isGif && gifFrameMode);
  const qualityAction = original ? "切换到预览" : "查看原图";

  useEffect(() => {
    document.body.classList.add("modal-open");
    return () => {
      document.body.classList.remove("modal-open");
    };
  }, []);

  const onLightboxKey = useEffectEvent((event: KeyboardEvent) => {
      if (document.querySelector(".app-dialog-backdrop") || lightboxRef.current?.classList.contains("is-closing") || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      if (event.key === "Tab") {
        const focusable = Array.from(document.querySelectorAll<HTMLElement>(".lightbox button:not([disabled]), .lightbox a[href], .lightbox video[controls], .lightbox input:not([disabled]), .lightbox textarea:not([disabled]), .lightbox select:not([disabled]), .lightbox [role='slider'], .lightbox summary")).filter(node => node.getClientRects().length && !node.closest("[inert]"));
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!document.querySelector(".lightbox")?.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        if (isEditableElement(event.target)) {
          (event.target as HTMLElement).blur();
          return;
        }
        if (ratingOpen) {
          setRatingOpen(false);
        } else if (annotating) {
          setAnnotating(false);
        } else if (detailsOpen) {
          setDetailsOpen(false);
        } else {
          onClose();
        }
        return;
      }
      const activeBindings = shortcutBindings ?? createDefaultShortcutBindings();
      const ctx = { inputFocused: isEditableElement(event.target), lightboxOpen: true };
      if (onClassify && !ctx.inputFocused && !annotating && !event.repeat && !commitInFlightRef.current && !review.busy &&
          !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        const key = event.key.toLowerCase();
        if (review.active && ["a", "s", "d"].includes(key)) {
          event.preventDefault();
          decide(key === "a" ? "keep" : key === "d" ? "reject" : undefined);
          return;
        }
        if (key === "r" && !activeBindings.some(binding => matchesShortcut(event, binding.keys))) {
          event.preventDefault();
          review.repeat();
          return;
        }
      }
      const canPageNavigate = reading || (transformRef.current.x === 0 && transformRef.current.y === 0);
      for (const binding of activeBindings) {
        if (!matchesWhen(binding.when, { ...ctx, keys: binding.keys }) || !matchesShortcut(event, binding.keys)) continue;
        if (binding.command === "classify" || binding.command.startsWith("rate-")) {
          if (!onClassify || review.busy || ctx.inputFocused || annotating || event.repeat || commitInFlightRef.current) return;
          event.preventDefault();
          if (binding.command === "classify") onClassify([item.id]);
          else void commitMetadataPatch({ rating: Number(binding.command.slice(5)) });
          return;
        }
        switch (binding.command) {
          case "viewer-zoom-in":
            event.preventDefault();
            applyZoom(transformRef.current.scale + 0.5);
            return;
          case "viewer-zoom-out":
            event.preventDefault();
            applyZoom(transformRef.current.scale - 0.5);
            return;
          case "viewer-zoom-reset":
            event.preventDefault();
            resetZoom();
            return;
          case "viewer-prev":
            if (canPageNavigate && hasPrevious) {
              event.preventDefault();
              onPrevious();
            }
            return;
          case "viewer-next":
            if (canPageNavigate && hasNext) {
              event.preventDefault();
              onNext();
            }
            return;
        }
      }
      if (event.code === "Space" && quickPreview && spacebarAction === "quick-preview" && !isVideo && !isAudio && !(isGif && gifFrameMode)) {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (!target || (!target.closest("button, a, video, audio, input, textarea, select") && !target.isContentEditable)) {
          event.preventDefault();
          onClose();
        }
      }
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => onLightboxKey(event);
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handleResize = () => setTransform(constrainTransform(transformRef.current, bounds()));
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [bounds, setTransform]);

  const stagePoint = useCallback((clientX: number, clientY: number): Point => {
    const rect = stageRef.current?.getBoundingClientRect();
    const zoom = getUiZoomFactor();
    return rect
      ? { x: (clientX - rect.left - rect.width / 2) / zoom, y: (clientY - rect.top - rect.height / 2) / zoom }
      : { x: 0, y: 0 };
  }, []);

  // Start each page at its top edge. Keep subsequent manual zoom and pan intact.
  useLayoutEffect(() => {
    if (!reading || !imagePreview || (!loaded && item.previewCapability !== "thumbnail-only")) return;
    const box = bounds();
    if (!box.imageWidth) return;
    setTransform(constrainTransform({ scale: 1, x: 0, y: box.imageHeight / 2 }, box), false);
  }, [reading, imagePreview, loaded, item.id, item.previewCapability, rotation, bounds, setTransform]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || isModel3D || (!imagePreview && wheelAction !== "navigate")) return;
    const handleNativeWheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest(".lightbox-info, .region-editor-popover, .region-hover-tooltip")) return;
      event.preventDefault();
      const stageHeight = stage.clientHeight || window.innerHeight;
      const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, stageHeight);
      const deltaX = normalizeWheelDelta(event.deltaX, event.deltaMode, stage.clientWidth || window.innerWidth);
      const readPage = reading && imagePreview;
      if (event.ctrlKey || event.metaKey || (!readPage && wheelAction === "zoom")) {
        const factor = Math.exp(-deltaY * 0.0015);
        applyZoom(transformRef.current.scale * factor, stagePoint(event.clientX, event.clientY));
        return;
      }
      if (readPage && deltaY) {
        const current = transformRef.current;
        const next = constrainTransform({ ...current, y: current.y - deltaY }, bounds());
        if (next.y !== current.y) {
          setTransform(next, false);
          return;
        }
      }
      if (readPage || wheelAction === "navigate") {
        const primaryDelta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
        if (Math.abs(primaryDelta) < 4) return;
        if (wheelQuietTimerRef.current !== null) window.clearTimeout(wheelQuietTimerRef.current);
        wheelQuietTimerRef.current = window.setTimeout(() => {
          wheelQuietTimerRef.current = null;
          wheelNavDirectionRef.current = 0;
        }, 120);
        const direction = Math.sign(primaryDelta);
        if (wheelNavDirectionRef.current === direction) return;
        if (primaryDelta > 0 && hasNext) {
          wheelNavDirectionRef.current = direction;
          onNext();
        } else if (primaryDelta < 0 && hasPrevious) {
          wheelNavDirectionRef.current = direction;
          onPrevious();
        }
        return;
      }
      // wheelAction === "pan": move image vertically
      if (transformRef.current.scale > 1) {
        setTransform(constrainTransform({
          ...transformRef.current,
          y: transformRef.current.y - deltaY * 0.9,
        }, bounds()));
      } else {
        const impulse = Math.max(-22, Math.min(22, -deltaY * 0.18));
        setPanBounceY(impulse);
        if (panBounceTimerRef.current !== null) window.clearTimeout(panBounceTimerRef.current);
        panBounceTimerRef.current = window.setTimeout(() => {
          panBounceTimerRef.current = null;
          setPanBounceY(0);
        }, 150);
      }
    };
    stage.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleNativeWheel);
  }, [reading, applyZoom, bounds, hasNext, hasPrevious, imagePreview, isModel3D, onNext, onPrevious, setTransform, stagePoint, wheelAction]);

  const handleDoubleClick = (event: React.MouseEvent) => {
    if (lastPointerType.current === "touch" || (event.target instanceof Element && event.target.closest("button, a"))) return;
    const nextScale = transformRef.current.scale > 1 ? 1 : 2.5;
    applyZoom(nextScale, stagePoint(event.clientX, event.clientY), true);
  };

  const handlePointerDown = (event: React.PointerEvent) => {
    if (event.target instanceof Element && event.target.closest("button, a, input, textarea, select, .zoom-controls, .region-editor-popover, .lightbox-info")) return;
    cancelZoomAnim();
    lastPointerType.current = event.pointerType;
    stageRectRef.current = stageRef.current?.getBoundingClientRect() ?? null;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    setManipulating(true);

    if (pointers.current.size === 1) {
      gesture.current = { type: "drag", start: point, origin: transformRef.current };
      swipeStart.current = point;
    } else if (pointers.current.size === 2) {
      const [left, right] = [...pointers.current.values()];
      gesture.current = {
        type: "pinch",
        distance: Math.max(1, distance(left, right)),
        center: midpoint(left, right),
        origin: transformRef.current,
      };
      swipeStart.current = null;
    }
  };

  const handlePointerMove = (event: React.PointerEvent) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const activeGesture = gesture.current;
    if (!activeGesture) return;

    if (pointers.current.size >= 2 && activeGesture.type === "pinch") {
      const [left, right] = [...pointers.current.values()];
      const center = midpoint(left, right);
      const targetScale = activeGesture.origin.scale * distance(left, right) / activeGesture.distance;
      const rect = stageRectRef.current ?? stageRef.current?.getBoundingClientRect();
      const centerRelative = rect
        ? { x: activeGesture.center.x - rect.left - rect.width / 2, y: activeGesture.center.y - rect.top - rect.height / 2 }
        : { x: 0, y: 0 };
      const zoomed = zoomAroundPoint(activeGesture.origin, targetScale, centerRelative.x, centerRelative.y, bounds());
      scheduleTransform(constrainTransform({
        ...zoomed,
        x: zoomed.x + center.x - activeGesture.center.x,
        y: zoomed.y + center.y - activeGesture.center.y,
      }, bounds()));
      return;
    }

    if (pointers.current.size === 1 && activeGesture.type === "drag" && (reading || activeGesture.origin.scale > 1)) {
      const zoom = getUiZoomFactor();
      scheduleTransform(constrainTransform({
        ...activeGesture.origin,
        x: activeGesture.origin.x + (event.clientX - activeGesture.start.x) / zoom,
        y: activeGesture.origin.y + (event.clientY - activeGesture.start.y) / zoom,
      }, bounds()));
    } else if (pointers.current.size === 1 && activeGesture.type === "drag" && event.pointerType !== "mouse" && !reading && activeGesture.origin.scale === 1) {
      const rawDx = (event.clientX - activeGesture.start.x) / getUiZoomFactor();
      const rawDy = (event.clientY - activeGesture.start.y) / getUiZoomFactor();
      if (Math.abs(rawDx) > Math.abs(rawDy) * 1.15 && Math.abs(rawDx) > 4) {
        const atEdge = (rawDx > 0 && !hasPrevious) || (rawDx < 0 && !hasNext);
        setSwipeDragX(atEdge ? rawDx * 0.25 : rawDx);
      }
    }
  };

  const handlePointerEnd = (event: React.PointerEvent) => {
    if (!pointers.current.has(event.pointerId)) return;
    const endPoint = { x: event.clientX, y: event.clientY };
    const startPoint = swipeStart.current;
    pointers.current.delete(event.pointerId);

    if (pointers.current.size === 1) {
      const remaining = [...pointers.current.values()][0];
      gesture.current = { type: "drag", start: remaining, origin: transformRef.current };
      return;
    }
    if (pointers.current.size > 0) return;

    setManipulating(false);
    gesture.current = null;
    swipeStart.current = null;

    const moved = startPoint ? Math.hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y) : Infinity;
    if (event.pointerType === "touch" && moved < 12) {
      const now = Date.now();
      const previousTap = lastTap.current;
      if (previousTap && now - previousTap.time < 300 && Math.hypot(endPoint.x - previousTap.point.x, endPoint.y - previousTap.point.y) < 30) {
        applyZoom(transformRef.current.scale > 1 ? 1 : 2.5, stagePoint(endPoint.x, endPoint.y), true);
        lastTap.current = null;
        return;
      }
      lastTap.current = { time: now, point: endPoint };
    }

    if ((reading || transformRef.current.scale === 1) && startPoint && event.pointerType !== "mouse") {
      const deltaX = endPoint.x - startPoint.x;
      const deltaY = endPoint.y - startPoint.y;
      if (Math.abs(deltaX) > 60 && Math.abs(deltaX) > Math.abs(deltaY) * 1.4) {
        setSwipeDragX(0);
        if (deltaX > 0 && hasPrevious) onPrevious();
        if (deltaX < 0 && hasNext) onNext();
        return;
      }
    }
    if (swipeDragX !== 0) {
      triggerZoomAnim();
      setSwipeDragX(0);
    }
  };

  const fitScale = rotatedFitScale(rawBounds(), rotation);
  const imageTransform = `translate3d(${transform.x + swipeDragX}px, ${transform.y + panBounceY}px, 0) scaleX(${mirror?-1:1}) scale(${transform.scale * fitScale})${displayRotation ? ` rotate(${displayRotation}deg)` : ""}`;
  const meta = details?.id === item.id ? details : null;
  const { filename, source, title, url } = artworkTitle(item, meta);
  const favorite = meta?.tags.includes("收藏") ?? false;
  const rating = meta?.rating ?? item.rating;
  const heart = editable && <button type="button" disabled={!meta || savingMeta || review.busy}
    aria-pressed={favorite} aria-label={favorite ? "取消收藏" : "收藏"}
    title={detailsError || (favorite ? "移除收藏标签" : "添加收藏标签")}
    onClick={() => meta && void commitMetadataPatch({ tags: favorite
      ? meta.tags.filter(tag => tag !== "收藏") : [...meta.tags, "收藏"] })}>
    <Heart size={17} fill={favorite ? "currentColor" : "none"} /><span>{favorite ? "已收藏" : "收藏"}</span>
  </button>;
  useLayoutEffect(() => {
    const root = lightboxRef.current;
    const top = root?.querySelector<HTMLElement>(".lightbox-top");
    if (!root || !top || !imagePreview) return;
    const update = () => {
      const available = root.clientWidth - 2 * (Math.max(...Array.from(top.children, child => child.clientWidth)) + 40);
      const ratio = rotation % 180 ? item.height / item.width : item.width / item.height;
      root.classList.toggle("art-portrait", (root.clientHeight - 110) * ratio < available);
    };
    const observer = new ResizeObserver(update);
    observer.observe(root);
    for (const child of top.children) observer.observe(child);
    update();
    return () => observer.disconnect();
  }, [imagePreview, item.height, item.width, rotation]);

  const actualSize = useCallback(() => {
    const width = previewImageRef.current?.clientWidth || originalImageRef.current?.clientWidth;
    if (width)
      applyZoom(
        computeActualSizeScale(item.width, width, window.devicePixelRatio || 1, getUiZoomFactor()) /
          rotatedFitScale(rawBounds(), rotationRef.current),
        undefined,
        true,
      );
  }, [item.width, applyZoom, rawBounds]);
  const handlePreviewShortcut = useEffectEvent((e: KeyboardEvent) => {
    if (
      e.defaultPrevented ||
      e.repeat ||
      e.isComposing ||
      isEditableElement(e.target) ||
      e.metaKey ||
      e.altKey ||
      e.ctrlKey ||
      !imagePreview ||
      document.querySelector("dialog[open],.app-dialog-backdrop")
    )
      return;
    if (e.key === "0") resetZoom();
    else if (e.key === "1") actualSize();
    else if (e.key.toLowerCase() === "r" && !(onClassify && !annotating && !e.shiftKey && (review.active || review.names.length))) rotate(90);
    else if (e.key.toLowerCase() === "i") toggleDetails();
    else if (e.key === "Delete" && onTrash) onTrash();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
    setMenu(undefined);
  });
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => handlePreviewShortcut(e);
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function profileRow(slot: "avatar" | "banner") {
    const artists = meta?.artists?.filter((a) => a.id);
    if (!editable || !artists?.length || !onProfileImage) return null;
    return (
      <Row
        icon={slot === "avatar" ? UserRound : ImageIcon}
        run={() => onProfileImage(artists[0].id!, slot)}
        sub={
          artists.length > 1 ? (
            <>
              {artists.map((a) => (
                <Row key={a.id} run={() => onProfileImage(a.id!, slot)}>
                  {a.name}
                </Row>
              ))}
            </>
          ) : undefined
        }
      >
        {slot === "avatar" ? "设为创作者头像" : "设为创作者封面"}
      </Row>
    );
  }
  const pixelated = previewPreferences.zoomDetail === "pixelated" && transform.scale > 1;
  const gridClass = previewPreferences.transparentGrid ? " has-transparent-grid" : "";
  const navDisabledByPan = !reading && (transform.x !== 0 || transform.y !== 0);

  return (
    <div ref={lightboxRef} className={`lightbox${imagePreview ? " art-viewer" : ""}${quickPreview ? " is-quick-preview" : ""}`} role="dialog" aria-modal="true" aria-label={item.name} tabIndex={-1}>
      {menu && (
        <ContextMenu {...menu} glass onClose={() => setMenu(undefined)}>
          <QuickBar
            rating={rating}
            disabled={!editable || savingMeta || review.busy}
            onRate={(rating) => void commitMetadataPatch({ rating })}
            heart={heart}
          />
          <Divider />
          <Row
            icon={Maximize}
            hint={transform.scale === 1 ? "1" : "0"}
            run={transform.scale === 1 ? actualSize : resetZoom}
          >
            {transform.scale === 1 ? "实际大小 (100%)" : "适应窗口"}
          </Row>
          <Row
            icon={RotateCw}
            sub={
              <>
                <Row icon={RotateCw} hint="R" run={() => rotate(90)}>
                  顺时针旋转 90°
                </Row>
                <Row icon={RotateCcw} run={() => rotate(-90)}>
                  逆时针旋转 90°
                </Row>
                <Row icon={FlipHorizontal} active={mirror} run={() => setMirror((v) => !v)}>
                  水平翻转
                </Row>
              </>
            }
          >
            旋转与翻转
          </Row>
          {isAdmin && (
            <Row
              icon={MessageSquarePlus}
              run={() => {
                setAnnotating(true);
                setAnnotationsVisible(true);
              }}
            >
              新建区域批注
            </Row>
          )}
          {onOpenCompare && (
            <Row icon={Columns2} run={() => closeTo(() => onOpenCompare(item))}>
              进入并排对比…
            </Row>
          )}
          <Divider />
          <Row icon={Info} hint="I" run={toggleDetails}>
            {detailsOpen ? "隐藏作品详情" : "显示作品详情"}
          </Row>
          {onClassify && (
            <Row icon={Tag} run={() => onClassify([item.id])}>
              快速分类 / 标签…
            </Row>
          )}
          {profileRow("banner")}
          {profileRow("avatar")}
          <Divider />
          <MediaRows preview item={item} details={meta ?? undefined} allowed={originalsAllowed} />
          {onTrash && (
            <>
              <Divider />
              <Row icon={Trash2} danger hint="Del" run={onTrash}>
                移入回收站…
              </Row>
            </>
          )}
        </ContextMenu>
      )}
      <div className="lightbox-top">
        <div className="lightbox-title">
          {imagePreview && source && <small className="art-source" title={source}>{source}</small>}
          <strong title={filename}>{imagePreview ? title : item.name}</strong>
          {(savingMeta || saveError) && <span role="status" title={saveError}>{saveError || "保存中…"}</span>}
          {!imagePreview && <span className="lightbox-specs">{formatBytes(item.size)}</span>}
          <span className="lightbox-position"><b>{currentIndex}</b> / {itemCount}{hasMoreItems ? "+" : ""}</span>
        </div>
        <div className="lightbox-actions" inert={detailsOpen && imagePreview}>
          {imagePreview && <button className="read-mode" aria-pressed={reading} aria-label="连续阅读"
            title="连续阅读 · 放大长图，滚动至末尾翻页" onClick={() => {
              if (reading) resetZoom();
              else setReading(true);
            }}><BookOpen size={16} /><span>连续阅读</span></button>}
          {imagePreview && <i />}
          {onClassify && !quickPreview && (!imagePreview || review.active) && (
            <button type="button" className={review.active ? "is-active" : ""} disabled={review.busy || savingMeta}
              onClick={review.active ? review.finish : review.start}>{review.active ? "结束筛图" : "连续筛图"}</button>
          )}
          {onClassify && (
            <button type="button" title="快速分类" aria-label="快速分类" disabled={savingMeta || review.busy}
              onClick={() => onClassify([item.id])}><FolderPlus size={17} /></button>
          )}
          {originalsAllowed && isGif && (
            <button
              type="button"
              onClick={() => setGifFrameMode((v) => !v)}
              className={gifFrameMode ? "is-active" : ""}
              title={gifFrameMode ? "退出逐帧步进模式" : "开启 GIF 逐帧步进与书签"}
              aria-label="GIF 逐帧模式"
              aria-pressed={gifFrameMode}
            >
              <Film size={17} />
            </button>
          )}
          {imagePreview && regionAnnotations.length > 0 && (
            <button
              type="button"
              onClick={() => setAnnotationsVisible((v) => !v)}
              className={annotationsVisible ? "is-active" : ""}
              title={annotationsVisible ? `隐藏区域批注 (${regionAnnotations.length})` : `显示区域批注 (${regionAnnotations.length})`}
              aria-label={annotationsVisible ? "隐藏区域批注" : "显示区域批注"}
              aria-pressed={annotationsVisible}
            >
              {annotationsVisible ? <Eye size={17} /> : <EyeOff size={17} />}
              <span className="lightbox-action-badge">{regionAnnotations.length}</span>
            </button>
          )}
          {imagePreview && isAdmin && (
            <button
              type="button"
              onClick={() => {
                setAnnotating((v) => {
                  const next = !v;
                  if (next) setAnnotationsVisible(true);
                  return next;
                });
              }}
              className={annotating ? "is-active" : ""}
              title={annotating ? "退出区域批注模式" : "框选/点击图片添加区域批注"}
              aria-label="区域批注"
              aria-pressed={annotating}
            >
              <MessageSquarePlus size={17} />
            </button>
          )}
          {imagePreview && onOpenCompare && (
            <button
              type="button"
              onClick={() => closeTo(() => onOpenCompare(item))}
              title="并排对比"
              aria-label="并排对比"
            >
              <Columns2 size={17} />
            </button>
          )}
          <button onClick={toggleDetails} className={detailsOpen ? "is-active" : ""} title="素材信息" aria-label="素材信息" aria-expanded={detailsOpen}>
            <Info size={18} />
          </button>
          {onRestore && (
            <button type="button" onClick={() => onRestore(item.id)} title="还原素材" aria-label="还原素材">
              <RotateCcw size={18} />
            </button>
          )}
          {originalsAllowed && <a href={`/media/${encodeURIComponent(item.id)}/download`} target="_blank" rel="noreferrer" title="下载原文件" aria-label="下载原文件">
            <Download size={18} />
          </a>}
          {imagePreview && <i />}
          <button ref={closeButtonRef} onClick={onClose} title="关闭" aria-label="关闭"><X size={20} /></button>
        </div>
      </div>
      <div
        ref={stageRef}
        onContextMenu={e=>{if(!imagePreview||nativeMenu(e.target))return;e.preventDefault();e.stopPropagation();setMenu({x:e.clientX,y:e.clientY});if(!meta)void loadDetails();}}
        className={`lightbox-stage ${reading && imagePreview && rotation % 180 === 0 ? "is-reading" : ""} ${manipulating ? "is-manipulating" : ""} ${zoomAnimating && !manipulating ? "is-zoom-animating" : ""} ${transform.scale > 1 ? "is-zoomed" : ""} ${pixelated ? "is-pixelated" : ""} ${isVideo ? "is-video" : ""} ${isAudio ? "is-audio" : ""} ${isModel3D ? "is-model3d" : ""} ${isGif && gifFrameMode ? "is-gif-frame" : ""}`}
        onDoubleClick={imagePreview ? handleDoubleClick : undefined}
        onPointerDown={imagePreview ? handlePointerDown : undefined}
        onPointerMove={imagePreview ? handlePointerMove : undefined}
        onPointerUp={imagePreview ? handlePointerEnd : undefined}
        onPointerCancel={imagePreview ? handlePointerEnd : undefined}
        onClick={(event) => {
          if (event.target === event.currentTarget && transform.scale === 1 && !event.defaultPrevented
            && !reading && !document.elementFromPoint(event.clientX, event.clientY)?.closest(".lightbox-image,.lightbox-placeholder")) onClose();
        }}
      >
        {!(!restrictedPreview && (isVideo || isAudio || isModel3D || (isGif && gifFrameMode) || item.previewCapability === "font-sample")) && (
          <img
            ref={placeholderRef}
            className={`lightbox-placeholder${gridClass} ${!restrictedPreview && loaded ? "is-hidden" : ""}`}
            src={matchedThumbUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            style={{ transform: imageTransform }}
          />
        )}
        {originalsAllowed && isVideo && (
          <Suspense fallback={null}>
            <VideoTimelinePlayer
              key={item.id}
              itemId={item.id}
              src={mediaUrl(item.id, item.modificationTime, "original", null)}
              poster={matchedThumbUrl}
              bookmarks={timelineBookmarks}
              isAdmin={isAdmin}
              externalSeek={timelineSeekRequest}
              onCreateBookmark={handleCreateTimelineBookmark}
              onUpdateBookmark={handleUpdateTimelineBookmark}
              onDeleteBookmark={handleDeleteTimelineBookmark}
            />
          </Suspense>
        )}
        {originalsAllowed && isAudio && (
          <Suspense fallback={null}>
            <AudioWaveformPlayer
              itemId={item.id}
              title={item.name}
              ext={item.ext}
              sizeBytes={item.size}
              src={mediaUrl(item.id, item.modificationTime, "original", null)}
              bookmarks={timelineBookmarks}
              isAdmin={isAdmin}
              externalSeek={timelineSeekRequest}
              onCreateBookmark={handleCreateTimelineBookmark}
              onUpdateBookmark={handleUpdateTimelineBookmark}
              onDeleteBookmark={handleDeleteTimelineBookmark}
            />
          </Suspense>
        )}
        {originalsAllowed && isModel3D && (
          <Suspense fallback={null}>
            <Model3DViewer
              itemId={item.id}
              ext={item.ext}
              sizeBytes={item.size}
              src={mediaUrl(item.id, item.modificationTime, "original", null)}
            />
          </Suspense>
        )}
        {isGif && gifFrameMode && (
          <Suspense fallback={null}>
            <GifFramePlayer
              itemId={item.id}
              sizeBytes={item.size}
              src={mediaUrl(item.id, item.modificationTime, "original", null)}
              imageTransform={imageTransform}
              gridClass={gridClass}
              bookmarks={timelineBookmarks}
              isAdmin={isAdmin}
              externalSeek={timelineSeekRequest}
              onCreateBookmark={handleCreateTimelineBookmark}
              onUpdateBookmark={handleUpdateTimelineBookmark}
              onDeleteBookmark={handleDeleteTimelineBookmark}
              onCanvasReady={handleGifCanvasReady}
              onFallbackToNative={handleGifFallbackToNative}
            />
          </Suspense>
        )}
        {originalsAllowed && item.previewCapability === "font-sample" && (
          <div className="font-preview">
            <header className="font-preview-heading">
              <div>
                <strong>{fontMetadata?.fullName ?? item.name}</strong>
                <small>{fontMetadata?.familyName ?? item.ext.toUpperCase()}</small>
              </div>
              {fontMetadata && <small>{fontMetadata.glyphCount.toLocaleString()} 个字形</small>}
            </header>
            <nav className="font-preview-tabs" aria-label="字体预览视图">
              {([
                ["preview", "预览"],
                ["sizes", "大小"],
                ["glyphs", "字形"],
                ["metadata", "其它"],
              ] as const).map(([tab, label]) => (
                <button key={tab} type="button" className={fontTab === tab ? "is-active" : ""} aria-pressed={fontTab === tab} onClick={() => setFontTab(tab)}>{label}</button>
              ))}
              <div className="font-preview-colors" role="group" aria-label="字体颜色">
                {FONT_SAMPLE_COLORS.map((color) => (
                  <button
                    key={color.label}
                    type="button"
                    className={fontSampleColor === color.value ? "is-active" : ""}
                    style={{ color: color.value }}
                    aria-label={color.label}
                    aria-pressed={fontSampleColor === color.value}
                    onClick={() => setFontSampleColor(color.value)}
                  >A</button>
                ))}
              </div>
            </nav>
            {fontTab === "preview" && (
              <div className="font-preview-content">
                <div className="font-preview-size-control">
                  <label htmlFor="font-preview-size">字号</label>
                  <Range id="font-preview-size" min="16" max="72" value={fontSampleSize} onChange={(event) => setFontSampleSize(Number(event.currentTarget.value))} />
                  <output htmlFor="font-preview-size">{fontSampleSize} px</output>
                </div>
                <div className="font-preview-custom-sample" style={{ ...(fontFamily ? { fontFamily } : {}), color: fontSampleColor, fontSize: `${fontSampleSize}px` }}>
                  {previewPreferences.fontSampleText.split(/\r?\n/).map((line, index) => <div key={index}>{line || " "}</div>)}
                </div>
                <div className="font-preview-reading" style={fontFamily ? { fontFamily } : undefined}>
                  <h2>Moonlight over the Lotus Pond</h2>
                  <p>It has been rather disquieting these days. Tonight, as I walked along the pond, the moonlight rested softly over the water and turned each ripple into a thin line of silver.</p>
                  <blockquote>I am on my own, strolling with my hands behind my back. For a little while the garden seems to belong to me.</blockquote>
                  <p>The willows stood between the path and the water. Their branches barely moved in the cool night air.</p>
                </div>
              </div>
            )}
            {fontTab === "sizes" && (
              <div className="font-preview-size-list">
                {[72, 60, 48, 36, 30, 24, 20, 16, 14, 12].map((size) => (
                  <div key={size}><small>{size} px</small><span style={{ ...(fontFamily ? { fontFamily } : {}), fontSize: `${size}px`, color: fontSampleColor }}>{previewPreferences.fontSampleText.replace(/\s+/g, " ").trim()}</span></div>
                ))}
              </div>
            )}
            {fontTab === "glyphs" && (
              fontMetadata ? <div className="font-preview-glyphs" style={fontFamily ? { fontFamily } : undefined}>
                {fontMetadata.glyphGroups.map((group) => (
                  <section key={group.name}>
                    <h2>{group.name}</h2>
                    <div>{group.characters.map((character, index) => <span key={`${character}-${index}`} title={`U+${character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`}>{character}</span>)}</div>
                  </section>
                ))}
              </div> : <p className="font-preview-status">{fontLoadMessage || "正在解析字体字形"}</p>
            )}
            {fontTab === "metadata" && (
              <dl className="font-preview-metadata">
                {[
                  ["名称", fontMetadata?.postscriptName],
                  ["全名", fontMetadata?.fullName],
                  ["系列", fontMetadata?.familyName],
                  ["样式", fontMetadata?.styleName],
                  ["版本", fontMetadata?.version],
                  ["设计师", fontMetadata?.designer],
                  ["制造商", fontMetadata?.manufacturer],
                  ["版权", fontMetadata?.copyright],
                  ["商标", fontMetadata?.trademark],
                  ["字数", fontMetadata?.glyphCount.toLocaleString()],
                ].map(([label, value]) => value ? <div key={label}><dt>{label}</dt><dd>{value}</dd></div> : null)}
              </dl>
            )}
            {fontLoadMessage && <small className="font-preview-status">{fontLoadMessage}</small>}
          </div>
        )}
        {!(isGif && gifFrameMode) && previewUrl && <img
          ref={previewImageRef}
          key={`${item.id}-preview-${nativePrepareRequested ? "prepared" : "direct"}-${mediaRetry}-${previewUrl}`}
          className={`lightbox-image${gridClass} ${loaded ? "is-loaded" : ""}`}
          src={previewUrl}
          decoding="async"
          fetchPriority="high"
          alt={item.name}
          onLoad={(event) => {
            setLoaded(true);
            if (!original) setNativePreviewMessage("");
            applyActualRatioIfNeeded(event.currentTarget);
            syncImageBoxSize();
          }}
          onError={() => {
            setLoaded(false);
            if (item.previewCapability === "native-image") {
              if (!nativePrepareRequested) {
                setPreviewStatus(null);
                setNativePrepareRequested(true);
              } else {
                void retryPreviewMedia();
              }
            }
          }}
          draggable={false}
          style={{ transform: imageTransform, visibility: originalLoaded ? "hidden" : undefined }}
        />}
        {originalsAllowed && !(isGif && gifFrameMode) && item.previewCapability === "native-image" && original && <img
          ref={originalImageRef}
          className={`lightbox-image lightbox-original${gridClass} ${originalLoaded ? "is-loaded" : ""}`}
          src={mediaUrl(item.id, item.modificationTime, "original", null)}
          decoding="async"
          alt={item.name}
          onLoad={() => {
            setOriginalLoaded(true);
            setNativePreviewMessage("");
            syncImageBoxSize();
          }}
          onError={() => {
            setOriginal(false);
            setOriginalLoaded(false);
            setNativePreviewMessage("原图加载失败，已保留高清预览");
          }}
          draggable={false}
          style={{ transform: imageTransform }}
        />}
        {imagePreview && (
          <RegionAnnotationOverlay mirror={mirror}
            key={item.id}
            width={imageBoxSize.width}
            height={imageBoxSize.height}
            imageTransform={imageTransform}
            scale={transform.scale * fitScale}
            rotation={rotation}
            annotations={regionAnnotations}
            visible={annotationsVisible}
            annotating={annotating}
            isAdmin={isAdmin}
            highlightedId={highlightedAnnotationId}
            onHighlightChange={setHighlightedAnnotationId}
            onCreate={handleCreateRegionAnnotation}
            onUpdate={handleUpdateRegionAnnotation}
            onDelete={handleDeleteRegionAnnotation}
          />
        )}
        {annotating && (
          <div className="region-mode-banner" onPointerDown={(event) => event.stopPropagation()}>
            <span>批注模式：在图片上拖拽框选区域或点击标记点 · 拖拽已有区域可移动或缩放</span>
            <button type="button" onClick={() => setAnnotating(false)}>完成</button>
          </div>
        )}
        {restrictedPreview || (!originalsAllowed && isGif) ? (
          <div className="native-preview-status" role="status">
            {isGif ? "此分享仅支持静态预览" : "此分享未开放原文件，无法加载完整预览"}
          </div>
        ) : nativePreviewMessage && <div className="native-preview-status">{nativePreviewMessage}</div>}
        {previewStatus && previewStatus.state !== "ready" && previewStatus.message && (
          <div className={`preview-status is-${previewStatus.state}`}>
            {previewStatus.state === "queued" || previewStatus.state === "rendering" ? <LoaderCircle size={16} className="spin" /> : null}
            <span>{previewStatus.message}</span>
          </div>
        )}
        <button className="lightbox-nav previous" disabled={!hasPrevious || navDisabledByPan} onClick={onPrevious} aria-label="上一张"><ChevronLeft size={25} /></button>
        <button className="lightbox-nav next" disabled={!hasNext || navDisabledByPan} onClick={onNext} aria-label="下一张"><ChevronRight size={25} /></button>
      </div>
      {detailsPresence.mounted && (
          <aside
            className="lightbox-info"
            data-presence={detailsPresence.state}
            inert={detailsPresence.exiting || undefined}
            aria-label="素材信息"
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
          >
            <div className="lightbox-info-head">
              <strong>作品详情</strong>
              <div className="lightbox-info-head-actions">
                {savingMeta && <span className="inspector-save-badge"><LoaderCircle size={12} className="spin" />保存中</span>}
                {!savingMeta && savedAt && <span className="inspector-save-badge is-saved"><Check size={12} />已保存</span>}
                {(canViewOriginal || (imagePreview && onClassify && !quickPreview)) && <details className="art-more">
                  <summary aria-label="更多操作"><Ellipsis size={17} /></summary>
                  <div>
                    {canViewOriginal && <button aria-pressed={original} onClick={() => {
                      toggleOriginal();
                      setDetailsOpen(false);
                    }}>{qualityAction}</button>}
                    {onClassify && !quickPreview && <button disabled={review.busy || savingMeta} onClick={() => {
                      setDetailsOpen(false);
                      if (review.active) review.finish();
                      else review.start();
                    }}>{review.active ? "结束筛图" : "连续筛图"}</button>}
                  </div>
                </details>}
                <button onClick={() => setDetailsOpen(false)} aria-label="关闭素材信息"><X size={17} /></button>
              </div>
            </div>
            {detailsLoading && <div className="lightbox-info-loading"><LoaderCircle size={18} className="spin" /><span>正在读取元信息</span></div>}
            {detailsError && (
              <div className="lightbox-info-error">
                <span>{detailsError}</span>
                <button onClick={() => void loadDetails()}>重试</button>
              </div>
            )}
            {saveError && (
              <div className="inspector-inline-error" role="alert">{saveError}</div>
            )}
            {details && details.id === item.id && (
              <div className="lightbox-info-body">
                <div className="art-byline">
                  {details.artists?.[0]?.avatarHash
                    ? <img alt="" src={creatorAvatarHashUrl(details.artists[0].avatarHash, mediaAccess)} />
                    : details.artists?.[0]?.avatar
                      ? <img alt="" src={mediaUrl(details.artists[0].avatar, details.artists[0].modified ?? 0, "thumbnail", mediaAccess)} />
                      : <span>{(details.artists?.[0]?.name || title).slice(0, 1)}</span>}
                  <strong title={filename}>{details.artists?.map(artist => artist.name).join("、") || title}</strong>
                  {source && <small className="art-source">{source}</small>}
                </div>
                <section className="inspector-edit-section inspector-rating-section">
                  <div className="inspector-section-head">
                    {onClassify && <label className="rating-advance">
                      <input type="checkbox" checked={advance} onChange={event => {
                        setAdvance(event.target.checked);
                        localStorage.setItem("raven-advance-rating", String(event.target.checked));
                      }} />评分后下一张
                    </label>}
                  </div>
                  <StarRatingInput
                    showClear={false}
                    value={details.rating}
                    editable={isAdmin && Boolean(profileId)}
                    disabled={savingMeta}
                    onChange={(nextRating) => void commitMetadataPatch({ rating: nextRating })}
                  />
                </section>
                {!!details.colors?.length && <section>
                  <h3>色彩提取</h3>
                  <div className="art-palette">
                    {details.colors.map((color, index) => (
                      <button key={index} type="button" title={`回到图库，按 ${color} 筛选`}
                        aria-label={`按颜色 ${color} 筛选图库`} onClick={() => onSelectColor(color)}>
                        <i style={{ backgroundColor: color }} />{color}
                      </button>
                    ))}
                  </div>
                </section>}
                <section className="inspector-edit-section">
                  <div className="art-tag-head">
                    <h3>标签</h3>
                    {isAdmin && profileId && <button onClick={() => setEditingTags(!editingTags)}
                      aria-expanded={editingTags}>{editingTags ? "完成" : "＋ 添加"}</button>}
                  </div>
                  <TagChipsEditor
                    key={details.id}
                    tags={details.tags}
                    allTags={allTags}
                    onNeedTags={onNeedTags}
                    allowRemoval={editable}
                    editable={editingTags && isAdmin && Boolean(profileId)}
                    disabled={savingMeta}
                    onSelectTag={onSelectTag}
                    onChange={(nextTags) => void commitMetadataPatch({ tags: nextTags })}
                  />
                </section>
                <section>
                  <h3>信息规格</h3>
                  <dl className="lightbox-info-grid">
                    <div><dt>尺寸</dt><dd>{details.width}×{details.height}</dd></div>
                    <div><dt>大小</dt><dd>{formatBytes(details.size) || "—"}</dd></div>
                    <div><dt>格式</dt><dd>{details.ext.toUpperCase()}</dd></div>
                    <div><dt>比例</dt><dd>{details.aspectRatio ? details.aspectRatio.toFixed(3) : "—"}</dd></div>
                    {[["创建", formatDate(details.btime, "media")], ["修改", formatDate(details.modificationTime || details.mtime, "media")]].map(([label, date]) =>
                      <div key={label}><dt>{label}</dt><dd title={date}>{date.slice(5, 10) || date}</dd></div>)}
                  </dl>
                </section>
                <details className="art-notes">
                  <summary>备注与来源信息</summary>
                  <p>{filename} · {details.mediaType}</p>
                {(isAdmin || details.annotation) && (
                  <section className="inspector-edit-section">
                    <div className="inspector-section-head">
                      <h3>备注</h3>
                      {isAdmin && annotationDraft !== details.annotation && (
                        <button
                          type="button"
                          className="inspector-mini-save"
                          disabled={savingMeta}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void commitMetadataPatch({ annotation: annotationDraft })}
                        >
                          保存
                        </button>
                      )}
                    </div>
                    {isAdmin && profileId ? (
                      <textarea
                        className="inspector-textarea"
                        rows={3}
                        value={annotationDraft}
                        disabled={savingMeta}
                        placeholder="添加备注…"
                        aria-label="素材备注"
                        onChange={(event) => setAnnotationDraft(event.target.value)}
                        onBlur={() => {
                          if (annotationDraft !== details.annotation) {
                            void commitMetadataPatch({ annotation: annotationDraft });
                          }
                        }}
                        onKeyDown={(event) => {
                          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                            event.preventDefault();
                            if (annotationDraft !== details.annotation) {
                              void commitMetadataPatch({ annotation: annotationDraft });
                            }
                          }
                        }}
                      />
                    ) : (
                      <p>{details.annotation}</p>
                    )}
                  </section>
                )}
                {(isAdmin || details.sourceUrl) && (
                  <section className="inspector-edit-section">
                    <div className="inspector-section-head">
                      <h3>来源链接</h3>
                      {isAdmin && urlDraft.trim() !== details.sourceUrl && (
                        <button
                          type="button"
                          className="inspector-mini-save"
                          disabled={savingMeta}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void commitMetadataPatch({ sourceUrl: urlDraft.trim() })}
                        >
                          保存
                        </button>
                      )}
                    </div>
                    {isAdmin && profileId ? (
                      <div className="inspector-url-row">
                        <input
                          type="url"
                          className="inspector-url-input"
                          value={urlDraft}
                          disabled={savingMeta}
                          placeholder="https://example.com/..."
                          aria-label="来源链接"
                          onChange={(event) => setUrlDraft(event.target.value)}
                          onBlur={() => {
                            if (urlDraft.trim() !== details.sourceUrl) {
                              void commitMetadataPatch({ sourceUrl: urlDraft.trim() });
                            }
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              if (urlDraft.trim() !== details.sourceUrl) {
                                void commitMetadataPatch({ sourceUrl: urlDraft.trim() });
                              }
                            }
                          }}
                        />
                        {/^https?:\/\//i.test(urlDraft.trim()) && (
                          <a
                            className="inspector-url-open"
                            href={urlDraft.trim()}
                            target="_blank"
                            rel="noreferrer"
                            title="在新标签页打开来源链接"
                            aria-label="在新标签页打开来源链接"
                          >
                            <ExternalLink size={14} />
                          </a>
                        )}
                      </div>
                    ) : (
                      <a href={details.sourceUrl} target="_blank" rel="noreferrer">{details.sourceUrl}</a>
                    )}
                    {isAdmin && <ArtworkSources keys={details.sourceKeys}/>}
                  </section>
                )}
                </details>
                {url && <a className="art-link" href={url.href} target="_blank" rel="noreferrer">
                  <Globe size={14} />{url.hostname}<ExternalLink size={12} /></a>}
                {timelineBookmarks.length > 0 && (
                  <section className="inspector-edit-section">
                    <h3>时间轴书签 ({timelineBookmarks.length})</h3>
                    <ul className="lightbox-region-list">
                      {sortTimelineBookmarks(timelineBookmarks).map((entry) => (
                        <li key={entry.id}>
                          <button
                            type="button"
                            className="lightbox-timeline-jump"
                            onClick={() => setTimelineSeekRequest({ timeSec: entry.timeSec, frameIndex: entry.frameIndex, nonce: Date.now() })}
                            title={`跳转到 ${formatTimecode(entry.timeSec, true)}`}
                          >
                            <span className="lightbox-region-num" style={{ background: entry.color || "var(--accent)" }}>
                              {entry.frameIndex !== null ? `F${entry.frameIndex + 1}` : "⏱"}
                            </span>
                            <span className="lightbox-region-note">
                              <strong>{formatTimecode(entry.timeSec, true)}</strong>
                              {entry.note ? ` · ${entry.note}` : "（无批注）"}
                            </span>
                          </button>
                          {isAdmin && (
                            <button
                              type="button"
                              className="lightbox-region-del"
                              onClick={() => void handleDeleteTimelineBookmark(entry.id)}
                              title="删除书签"
                              aria-label="删除书签"
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {regionAnnotations.length > 0 && (
                  <section className="inspector-edit-section">
                    <h3>区域批注 ({regionAnnotations.length})</h3>
                    <ul className="lightbox-region-list">
                      {regionAnnotations.map((entry, idx) => (
                        <li
                          key={entry.id}
                          className={highlightedAnnotationId === entry.id ? "is-highlighted" : ""}
                          onMouseEnter={() => {
                            setAnnotationsVisible(true);
                            setHighlightedAnnotationId(entry.id);
                          }}
                          onMouseLeave={() => setHighlightedAnnotationId(null)}
                        >
                          <span className="lightbox-region-num" style={{ background: entry.color || "var(--accent)" }}>{idx + 1}</span>
                          <span className="lightbox-region-note">{entry.note || "（无内容）"}</span>
                          {isAdmin && (
                            <button
                              type="button"
                              className="lightbox-region-del"
                              onClick={() => void handleDeleteRegionAnnotation(entry.id)}
                              title="删除批注"
                              aria-label="删除批注"
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {details.folders.length > 0 && (
                  <section>
                    <h3>所在文件夹</h3>
                    <div className="lightbox-info-folders">
                      {details.folders.map((folder, index) => {
                        const folderId = details.folderIds[index];
                        return folderId
                          ? <button type="button" key={`${folderId}-${folder}`} onClick={() => onSelectFolder(folderId)} title={`跳转到 ${folder}`}>{folder}</button>
                          : <p key={folder}>{folder}</p>;
                      })}
                    </div>
                  </section>
                )}
              </div>
            )}
            {editable && onClassify && <div className="art-commands">
              <button disabled={savingMeta || review.busy} onClick={() => onClassify([item.id])}><FolderPlus size={15} />归入文件夹</button>
              {heart}
            </div>}
          </aside>
        )}
      {imagePreview && <div className="zoom-controls" aria-label="图片缩放">
          <span className="art-size">{item.width}×{item.height}{item.size ? " · " + formatBytes(item.size) : ""}</span>
          <i />
          <button onClick={() => applyZoom(transform.scale - 0.5, undefined, true)} disabled={transform.scale <= 1} aria-label="缩小"><Minus size={17} /></button>
          <button className="zoom-value" onClick={resetZoom} disabled={transform.scale === 1} aria-label="重置缩放">{Math.round(transform.scale * 100)}%</button>
          <button onClick={() => applyZoom(transform.scale + 0.5, undefined, true)} disabled={transform.scale >= 5} aria-label="放大"><Plus size={17} /></button>
          <button className="art-fit" onClick={resetZoom} aria-label="适应窗口">适应</button>
          <i />
          <button onClick={()=>rotate(90)} title={previewPreferences.rotateMode === "write" ? "顺时针旋转 90°（写入）" : "顺时针旋转 90°（仅预览）"} aria-label="顺时针旋转 90°"><RotateCw size={15} /></button>
          {editable && <><i />{heart}
            <button aria-label="快捷评分" title="快捷评分" aria-expanded={ratingOpen} data-rated={rating > 0}
              onClick={() => setRatingOpen(!ratingOpen)}><Star size={17} fill={rating ? "currentColor" : "none"} /></button>
            {ratingOpen && <div className="art-stars">
              <StarRatingInput value={rating} editable disabled={savingMeta || review.busy}
                onChange={value => { setRatingOpen(false); void commitMetadataPatch({ rating: value }); }} />
            </div>}
          </>}
      </div>}
      {reviewPresence.mounted && (
        <footer className="review-bar" data-presence={reviewPresence.state} inert={reviewPresence.exiting || undefined} aria-label="连续筛图操作">
          <div className="lightbox-actions">
            <button disabled={review.busy || savingMeta} aria-pressed={review.decision === "keep"} onClick={() => decide("keep")}><kbd>A</kbd>保留</button>
            <button disabled={review.busy || savingMeta} onClick={() => decide()}><kbd>S</kbd>跳过</button>
            <button disabled={review.busy || savingMeta} aria-pressed={review.decision === "reject"} onClick={() => decide("reject")}><kbd>D</kbd>待淘汰 {review.rejected}</button>
            {!hasNext && !hasMoreItems && <small>最后一张</small>}
          </div>
          <div className="lightbox-actions">
            <button disabled={!review.names.length || review.busy || savingMeta} onClick={review.repeat} title={review.names.join("、")}>
              <kbd>R</kbd><span>{review.names.length ? "再次归入 " + review.names.join(" + ") : "先按 F 分类"}</span>
            </button>
            <button disabled={!review.canUndo || review.busy || savingMeta} onClick={review.undo}><kbd>Ctrl Z</kbd>撤销</button>
          </div>
        </footer>
      )}
    </div>
  );
}
