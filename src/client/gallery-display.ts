import { formatBytes } from "./format";
import type { GalleryItem, GallerySort, GallerySortOrder } from "./types";

export type ThumbnailQuality = "performance" | "quality";

export type CardSubtitleField = "dimensions" | "size" | "rating" | "added" | "created" | "ext";

export interface GalleryDisplayPreferences {
  thumbnailQuality: ThumbnailQuality;
  showName: boolean;
  showExt: boolean;
  showFormatBadge: boolean;
  showAnnotationCount: boolean;
  showSubtitle: boolean;
  subtitleField: CardSubtitleField;
}

export const GALLERY_DISPLAY_STORAGE_KEY = "raven-gallery-display";
export const INSPECTOR_OPEN_STORAGE_KEY = "raven-inspector-open";

export const DEFAULT_GALLERY_DISPLAY_PREFERENCES: GalleryDisplayPreferences = {
  thumbnailQuality: "performance",
  showName: false,
  showExt: false,
  showFormatBadge: false,
  showAnnotationCount: true,
  showSubtitle: false,
  subtitleField: "dimensions",
};

export type SortFieldOptionValue = Exclude<GallerySort, "oldest">;

export const SORT_FIELD_OPTIONS: ReadonlyArray<{ value: SortFieldOptionValue; label: string }> = [
  { value: "newest", label: "添加日期" },
  { value: "published", label: "发布时间" },
  { value: "btime", label: "创建日期" },
  { value: "name", label: "名称" },
  { value: "size", label: "文件大小" },
  { value: "rating", label: "评分" },
  { value: "ext", label: "扩展名" },
  { value: "random", label: "随机排列" },
];

export const EAGLE_SORT_FIELD_OPTIONS = SORT_FIELD_OPTIONS.filter(option => option.value !== "published");

export const SUBTITLE_FIELD_OPTIONS: ReadonlyArray<{ value: CardSubtitleField; label: string }> = [
  { value: "dimensions", label: "尺寸" },
  { value: "size", label: "文件大小" },
  { value: "rating", label: "评分" },
  { value: "added", label: "添加日期" },
  { value: "created", label: "创建日期" },
  { value: "ext", label: "格式" },
];

const VALID_SORTS = new Set<string>(SORT_FIELD_OPTIONS.map((option) => option.value));
const VALID_SUBTITLE_FIELDS = new Set<string>(SUBTITLE_FIELD_OPTIONS.map((option) => option.value));

export function defaultSortOrderFor(sort: GallerySort): GallerySortOrder {
  return sort === "oldest" || sort === "name" || sort === "ext" ? "asc" : "desc";
}

export function normalizeSortAndOrder(
  rawSort: unknown,
  rawOrder: unknown,
): { sort: SortFieldOptionValue; sortOrder: GallerySortOrder } {
  if (rawSort === "oldest") {
    return { sort: "newest", sortOrder: "asc" };
  }
  const sort: SortFieldOptionValue =
    typeof rawSort === "string" && VALID_SORTS.has(rawSort)
      ? (rawSort as SortFieldOptionValue)
      : "newest";
  const sortOrder: GallerySortOrder =
    rawOrder === "asc" || rawOrder === "desc" ? rawOrder : defaultSortOrderFor(sort);
  return { sort, sortOrder };
}

export function normalizeGalleryDisplayPreferences(raw: unknown): GalleryDisplayPreferences {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_GALLERY_DISPLAY_PREFERENCES };
  }
  const record = raw as Record<string, unknown>;
  const thumbnailQuality: ThumbnailQuality =
    record.thumbnailQuality === "quality" || record.thumbnailQuality === "performance"
      ? record.thumbnailQuality
      : DEFAULT_GALLERY_DISPLAY_PREFERENCES.thumbnailQuality;
  const subtitleField: CardSubtitleField =
    typeof record.subtitleField === "string" && VALID_SUBTITLE_FIELDS.has(record.subtitleField)
      ? (record.subtitleField as CardSubtitleField)
      : DEFAULT_GALLERY_DISPLAY_PREFERENCES.subtitleField;
  return {
    thumbnailQuality,
    showName: typeof record.showName === "boolean" ? record.showName : DEFAULT_GALLERY_DISPLAY_PREFERENCES.showName,
    showExt: typeof record.showExt === "boolean" ? record.showExt : DEFAULT_GALLERY_DISPLAY_PREFERENCES.showExt,
    showFormatBadge: typeof record.showFormatBadge === "boolean"
      ? record.showFormatBadge
      : DEFAULT_GALLERY_DISPLAY_PREFERENCES.showFormatBadge,
    showAnnotationCount: typeof record.showAnnotationCount === "boolean"
      ? record.showAnnotationCount
      : DEFAULT_GALLERY_DISPLAY_PREFERENCES.showAnnotationCount,
    showSubtitle: typeof record.showSubtitle === "boolean"
      ? record.showSubtitle
      : DEFAULT_GALLERY_DISPLAY_PREFERENCES.showSubtitle,
    subtitleField,
  };
}

export function readGalleryDisplayPreferences(): GalleryDisplayPreferences {
  try {
    const raw = localStorage.getItem(GALLERY_DISPLAY_STORAGE_KEY);
    return raw ? normalizeGalleryDisplayPreferences(JSON.parse(raw)) : { ...DEFAULT_GALLERY_DISPLAY_PREFERENCES };
  } catch {
    return { ...DEFAULT_GALLERY_DISPLAY_PREFERENCES };
  }
}

export function writeGalleryDisplayPreferences(prefs: GalleryDisplayPreferences): void {
  try {
    localStorage.setItem(GALLERY_DISPLAY_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Keep in-memory state usable when browser storage is unavailable.
  }
}

export function cardFooterHeight(display: Pick<GalleryDisplayPreferences, "showName" | "showSubtitle">): number {
  if (display.showName && display.showSubtitle) return 44;
  if (display.showName) return 26;
  if (display.showSubtitle) return 24;
  return 0;
}

export function formatCardTitle(item: Pick<GalleryItem, "name" | "ext">, showExt: boolean): string {
  if (!showExt || !item.ext) return item.name;
  const suffix = `.${item.ext}`;
  return item.name.toLowerCase().endsWith(suffix.toLowerCase()) ? item.name : `${item.name}${suffix}`;
}

function formatCompactDate(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "—";
  const date = new Date(timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp);
  if (Number.isNaN(date.getTime())) return "—";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}/${m}/${d}`;
}

export function formatCardSubtitle(
  item: Pick<GalleryItem, "width" | "height" | "size" | "rating" | "modificationTime" | "btime" | "ext">,
  field: CardSubtitleField,
): string {
  switch (field) {
    case "dimensions":
      return item.width > 0 && item.height > 0 ? `${item.width} × ${item.height}` : "—";
    case "size":
      return formatBytes(item.size) || "—";
    case "rating":
      return item.rating > 0 ? `${"★".repeat(Math.min(5, item.rating))} ${item.rating}` : "未评分";
    case "added":
      return formatCompactDate(item.modificationTime);
    case "created":
      return formatCompactDate(item.btime || item.modificationTime);
    case "ext":
      return item.ext ? item.ext.toUpperCase() : "—";
  }
}
