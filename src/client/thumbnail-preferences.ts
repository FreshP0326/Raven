import { parseThumbnailWidth, type ThumbnailWidth } from "../server/thumbnail-size";

const STORAGE_KEY = "raven-thumbnail-width";
const BACKGROUND_STORAGE_KEY = "raven-thumbnail-background";

export const THUMBNAIL_BACKGROUNDS = ["auto", "theme", "black", "gray", "white", "grid"] as const;
export type ThumbnailBackground = typeof THUMBNAIL_BACKGROUNDS[number];

export function parseThumbnailBackground(value: unknown): ThumbnailBackground {
  return typeof value === "string" && (THUMBNAIL_BACKGROUNDS as readonly string[]).includes(value)
    ? value as ThumbnailBackground
    : "auto";
}

export function readThumbnailBackground(): ThumbnailBackground {
  try {
    return parseThumbnailBackground(localStorage.getItem(BACKGROUND_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

export function writeThumbnailBackground(background: ThumbnailBackground): void {
  try {
    localStorage.setItem(BACKGROUND_STORAGE_KEY, background);
  } catch {
    // Keep the preference for this session when storage is restricted.
  }
}

export function readThumbnailWidth(): ThumbnailWidth | null {
  try {
    return parseThumbnailWidth(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeThumbnailWidth(width: ThumbnailWidth): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // Keep the preference for this session when storage is restricted.
  }
}

export type ThumbnailContent = "opaque" | "dark" | "light" | "color";

const OPAQUE_EXTENSIONS = new Set([
  "jpg", "jpeg", "jfif", "jpe", "bmp",
  "mp4", "m4v", "mov", "mkv", "avi", "wmv", "flv", "webm", "ts", "m2ts",
  "mp3", "wav", "flac", "aac", "ogg", "m4a", "opus", "wma",
  "pdf", "epub", "txt", "md", "url",
  "zip", "rar", "7z", "tar", "gz",
]);

export function mayHaveTransparency(ext: string | undefined): boolean {
  if (!ext) return true;
  return !OPAQUE_EXTENSIONS.has(ext.trim().toLowerCase().replace(/^\./, ""));
}

const THUMBNAIL_CACHE_LIMIT = 2_000;
const thumbnailContentCache = new Map<string, ThumbnailContent>();

export function getCachedThumbnailContent(key: string): ThumbnailContent | undefined {
  const value = thumbnailContentCache.get(key);
  if (value === undefined) return undefined;
  thumbnailContentCache.delete(key);
  thumbnailContentCache.set(key, value);
  return value;
}

export function setCachedThumbnailContent(key: string, content: ThumbnailContent): void {
  thumbnailContentCache.delete(key);
  thumbnailContentCache.set(key, content);
  while (thumbnailContentCache.size > THUMBNAIL_CACHE_LIMIT) {
    const oldest = thumbnailContentCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    thumbnailContentCache.delete(oldest);
  }
}

export function clearThumbnailContentCache(): void {
  thumbnailContentCache.clear();
}

export function classifyThumbnail(pixels: Uint8ClampedArray): ThumbnailContent {
  let weight = 0, luminance = 0, saturation = 0, transparent = false;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3];
    if (alpha < 250) transparent = true;
    if (!alpha) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    // Weight both the samples and the divisor so translucent white strokes stay white.
    weight += alpha;
    luminance += (r * 0.2126 + g * 0.7152 + b * 0.0722) * alpha;
    saturation += (Math.max(r, g, b) - Math.min(r, g, b)) * alpha;
  }
  if (!transparent) return "opaque";
  if (!weight || saturation / weight > 48) return "color";
  return luminance / weight < 128 ? "dark" : "light";
}

let sharedCanvas: HTMLCanvasElement | null = null;
let sharedContext: CanvasRenderingContext2D | null = null;

function getSharedInspectContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedCanvas || sharedCanvas.ownerDocument !== document) {
    sharedCanvas = document.createElement("canvas");
    sharedCanvas.width = 32;
    sharedCanvas.height = 32;
    sharedContext = sharedCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedContext;
}

export function inspectThumbnail(image: HTMLImageElement): ThumbnailContent {
  try {
    const context = getSharedInspectContext();
    if (!context) return "opaque";
    context.clearRect(0, 0, 32, 32);
    context.drawImage(image, 0, 0, 32, 32);
    return classifyThumbnail(context.getImageData(0, 0, 32, 32).data);
  } catch {
    return "opaque";
  }
}

interface PendingInspectTask {
  key: string;
  image: HTMLImageElement;
  onResult: (content: ThumbnailContent) => void;
  cancelled: boolean;
}

const INSPECT_FRAME_BUDGET_MS = 4;
const inspectQueue: PendingInspectTask[] = [];
let inspectScheduled = false;

function scheduleQueueDrain(): void {
  if (inspectScheduled || inspectQueue.length === 0) return;
  inspectScheduled = true;
  const run = (): void => {
    inspectScheduled = false;
    const start = typeof performance !== "undefined" ? performance.now() : Date.now();
    let processed = 0;
    while (inspectQueue.length > 0) {
      const task = inspectQueue.shift()!;
      if (task.cancelled || !task.image.isConnected || !task.image.complete || task.image.naturalWidth === 0) {
        continue;
      }
      const cached = getCachedThumbnailContent(task.key);
      if (cached !== undefined) {
        task.onResult(cached);
        continue;
      }
      const result = inspectThumbnail(task.image);
      setCachedThumbnailContent(task.key, result);
      task.onResult(result);
      processed += 1;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (processed >= 1 && now - start >= INSPECT_FRAME_BUDGET_MS) {
        break;
      }
    }
    if (inspectQueue.length > 0) {
      scheduleQueueDrain();
    }
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    setTimeout(run, 0);
  }
}

export function scheduleThumbnailInspection(
  key: string,
  image: HTMLImageElement,
  onResult: (content: ThumbnailContent) => void,
): () => void {
  const cached = getCachedThumbnailContent(key);
  if (cached !== undefined) {
    onResult(cached);
    return () => {};
  }
  const task: PendingInspectTask = { key, image, onResult, cancelled: false };
  inspectQueue.push(task);
  scheduleQueueDrain();
  return () => {
    task.cancelled = true;
  };
}

export function needsThumbnailInspection(mode: ThumbnailBackground): boolean {
  return mode !== "theme";
}

export function thumbnailBackgroundColor(mode: ThumbnailBackground, content: ThumbnailContent | undefined, palette: string | null): string {
  if (content !== undefined && content !== "opaque") {
    if (mode === "black") return "#000";
    if (mode === "gray") return "#777";
    if (mode === "white") return "#fff";
    if (mode === "grid") return "repeating-conic-gradient(#999 0% 25%, #eee 0% 50%) 0 / 16px 16px";
    if (mode === "auto") return content === "light" ? "#111" : content === "dark" ? "#fff" : "var(--surface-raised)";
    return "var(--surface-raised)";
  }
  return palette ?? "var(--surface-raised)";
}
