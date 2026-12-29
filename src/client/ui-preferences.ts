export const UI_SCALE_OPTIONS = [50, 75, 80, 90, 100, 110, 125, 150, 175, 200] as const;

export type UiScale = (typeof UI_SCALE_OPTIONS)[number];

export const UI_SCALE_STORAGE_KEY = "raven-ui-scale";
export const SIDEBAR_COUNTS_STORAGE_KEY = "raven-sidebar-counts";
export const SIDEBAR_DOUBLE_CLICK_STORAGE_KEY = "raven-sidebar-double-click";
export const CONTROL_PREFERENCES_STORAGE_KEY = "raven-controls-prefs";
export const PREVIEW_PREFERENCES_STORAGE_KEY = "raven-preview-prefs";
export const ITEM_ROTATIONS_STORAGE_KEY = "raven-item-rotations";

export type SidebarDoubleClickAction = "rename" | "toggle";
export type WheelAction = "pan" | "navigate" | "zoom";
export type DoubleClickFileAction = "viewer" | "default-app";
export type MiddleClickAction = "new-window" | "system-default" | "plugin";
export type SpacebarAction = "quick-preview" | "scroll";
export type ZoomDetailMode = "pixelated" | "smooth";
export type DefaultViewRatio = "smart" | "actual";
export type RotateImageMode = "preview" | "write";
export const DEFAULT_FONT_SAMPLE_TEXT = "ABCDEFG\nabcdefg\n0123456";

export interface PreviewPreferences {
  zoomDetail: ZoomDetailMode;
  rememberLastPosition: boolean;
  defaultRatio: DefaultViewRatio;
  rotateMode: RotateImageMode;
  transparentGrid: boolean;
  fontSampleText: string;
}

export const DEFAULT_PREVIEW_PREFERENCES: PreviewPreferences = {
  zoomDetail: "pixelated",
  rememberLastPosition: true,
  defaultRatio: "smart",
  rotateMode: "write",
  transparentGrid: false,
  fontSampleText: DEFAULT_FONT_SAMPLE_TEXT,
};

export function normalizePreviewPreferences(raw: unknown): PreviewPreferences {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PREVIEW_PREFERENCES };
  const record = raw as Record<string, unknown>;
  const zoomDetail: ZoomDetailMode =
    record.zoomDetail === "pixelated" || record.zoomDetail === "smooth"
      ? record.zoomDetail
      : DEFAULT_PREVIEW_PREFERENCES.zoomDetail;
  const rememberLastPosition = typeof record.rememberLastPosition === "boolean"
    ? record.rememberLastPosition
    : DEFAULT_PREVIEW_PREFERENCES.rememberLastPosition;
  const defaultRatio: DefaultViewRatio =
    record.defaultRatio === "smart" || record.defaultRatio === "actual"
      ? record.defaultRatio
      : DEFAULT_PREVIEW_PREFERENCES.defaultRatio;
  const rotateMode: RotateImageMode =
    record.rotateMode === "preview" || record.rotateMode === "write"
      ? record.rotateMode
      : DEFAULT_PREVIEW_PREFERENCES.rotateMode;
  const transparentGrid = typeof record.transparentGrid === "boolean"
    ? record.transparentGrid
    : DEFAULT_PREVIEW_PREFERENCES.transparentGrid;
  const fontSampleText = typeof record.fontSampleText === "string" && record.fontSampleText.trim()
    ? Array.from(record.fontSampleText).slice(0, 120).join("")
    : DEFAULT_FONT_SAMPLE_TEXT;
  return { zoomDetail, rememberLastPosition, defaultRatio, rotateMode, transparentGrid, fontSampleText };
}

export function readPreviewPreferences(): PreviewPreferences {
  try {
    const raw = localStorage.getItem(PREVIEW_PREFERENCES_STORAGE_KEY);
    return raw ? normalizePreviewPreferences(JSON.parse(raw)) : { ...DEFAULT_PREVIEW_PREFERENCES };
  } catch {
    return { ...DEFAULT_PREVIEW_PREFERENCES };
  }
}

export function writePreviewPreferences(prefs: PreviewPreferences): void {
  try {
    localStorage.setItem(PREVIEW_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function readStoredItemRotation(itemId: string): number {
  try {
    const raw = localStorage.getItem(ITEM_ROTATIONS_STORAGE_KEY);
    if (!raw) return 0;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
    const value = (parsed as Record<string, unknown>)[itemId];
    return typeof value === "number" && Number.isFinite(value) ? ((value % 360) + 360) % 360 : 0;
  } catch {
    return 0;
  }
}

export function writeStoredItemRotation(itemId: string, degrees: number): void {
  try {
    const normalized = ((degrees % 360) + 360) % 360;
    const raw = localStorage.getItem(ITEM_ROTATIONS_STORAGE_KEY);
    const parsedRaw: unknown = raw ? JSON.parse(raw) : {};
    const parsed: Record<string, number> =
      parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
        ? { ...(parsedRaw as Record<string, number>) }
        : {};
    if (normalized === 0) {
      delete parsed[itemId];
    } else {
      delete parsed[itemId];
      parsed[itemId] = normalized;
      const keys = Object.keys(parsed);
      while (keys.length > 500) {
        const oldest = keys.shift();
        if (oldest) delete parsed[oldest];
      }
    }
    localStorage.setItem(ITEM_ROTATIONS_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export interface ControlPreferences {
  wheelAction: WheelAction;
  hoverZoom: boolean;
  doubleClickFile: DoubleClickFileAction;
  copyAsJpg: boolean;
  middleClickAction: MiddleClickAction;
  spacebarAction: SpacebarAction;
}

export const DEFAULT_CONTROL_PREFERENCES: ControlPreferences = {
  wheelAction: "navigate",
  hoverZoom: true,
  doubleClickFile: "viewer",
  copyAsJpg: false,
  middleClickAction: "new-window",
  spacebarAction: "quick-preview",
};

export function normalizeControlPreferences(raw: unknown): ControlPreferences {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CONTROL_PREFERENCES };
  const record = raw as Record<string, unknown>;
  const wheelAction: WheelAction =
    record.wheelAction === "pan" || record.wheelAction === "navigate" || record.wheelAction === "zoom"
      ? record.wheelAction
      : DEFAULT_CONTROL_PREFERENCES.wheelAction;
  const hoverZoom = typeof record.hoverZoom === "boolean"
    ? record.hoverZoom
    : DEFAULT_CONTROL_PREFERENCES.hoverZoom;
  const doubleClickFile: DoubleClickFileAction =
    record.doubleClickFile === "viewer" || record.doubleClickFile === "default-app"
      ? record.doubleClickFile
      : DEFAULT_CONTROL_PREFERENCES.doubleClickFile;
  const middleClickAction: MiddleClickAction =
    record.middleClickAction === "new-window" || record.middleClickAction === "system-default" || record.middleClickAction === "plugin"
      ? record.middleClickAction
      : DEFAULT_CONTROL_PREFERENCES.middleClickAction;
  const spacebarAction: SpacebarAction =
    record.spacebarAction === "quick-preview" || record.spacebarAction === "scroll"
      ? record.spacebarAction
      : DEFAULT_CONTROL_PREFERENCES.spacebarAction;
  return { wheelAction, hoverZoom, doubleClickFile, middleClickAction, spacebarAction, copyAsJpg: record.copyAsJpg === true };
}

export function readControlPreferences(): ControlPreferences {
  try {
    const raw = localStorage.getItem(CONTROL_PREFERENCES_STORAGE_KEY);
    return raw ? normalizeControlPreferences(JSON.parse(raw)) : { ...DEFAULT_CONTROL_PREFERENCES };
  } catch {
    return { ...DEFAULT_CONTROL_PREFERENCES };
  }
}

export function writeControlPreferences(prefs: ControlPreferences): void {
  try {
    localStorage.setItem(CONTROL_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function normalizeSidebarDoubleClickAction(raw: unknown): SidebarDoubleClickAction {
  return raw === "rename" ? "rename" : "toggle";
}

export function readSidebarDoubleClickAction(): SidebarDoubleClickAction {
  try {
    return normalizeSidebarDoubleClickAction(localStorage.getItem(SIDEBAR_DOUBLE_CLICK_STORAGE_KEY));
  } catch {
    return "toggle";
  }
}

export function writeSidebarDoubleClickAction(action: SidebarDoubleClickAction): void {
  try {
    localStorage.setItem(SIDEBAR_DOUBLE_CLICK_STORAGE_KEY, action);
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function normalizeUiScale(raw: unknown): UiScale {
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (UI_SCALE_OPTIONS.includes(numeric as UiScale)) {
    return numeric as UiScale;
  }
  return 100;
}

export function readUiScale(): UiScale {
  try {
    return normalizeUiScale(localStorage.getItem(UI_SCALE_STORAGE_KEY));
  } catch {
    return 100;
  }
}

export function writeUiScale(scale: UiScale): void {
  try {
    if (scale === 100) {
      localStorage.removeItem(UI_SCALE_STORAGE_KEY);
    } else {
      localStorage.setItem(UI_SCALE_STORAGE_KEY, String(scale));
    }
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function applyUiScale(scale: UiScale): void {
  const factor = scale / 100;
  document.documentElement.style.zoom = scale === 100 ? "" : `${scale}%`;
  document.documentElement.style.setProperty("--ui-zoom", String(factor));
}

export function getUiZoomFactor(): number {
  if (typeof document === "undefined") return 1;
  const raw = document.documentElement.style.getPropertyValue("--ui-zoom");
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export function readShowSidebarCounts(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COUNTS_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeShowSidebarCounts(show: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_COUNTS_STORAGE_KEY, show ? "true" : "false");
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}
