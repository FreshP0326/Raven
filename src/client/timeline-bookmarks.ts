import type { TimelineBookmark } from "./types";

export const TIMELINE_BOOKMARK_COLORS = [
  { hex: "#6ee7b7", label: "薄荷绿" },
  { hex: "#f0c15d", label: "琥珀黄" },
  { hex: "#ff8f84", label: "珊瑚红" },
  { hex: "#7dd3fc", label: "晴空蓝" },
  { hex: "#c4b5fd", label: "丁香紫" },
  { hex: "#f5f5f5", label: "纯白" },
] as const;

export const VIDEO_FPS_PRESETS = [24, 25, 30, 60] as const;

export function clampTime(timeSec: number, durationSec: number): number {
  if (!Number.isFinite(timeSec) || timeSec < 0) return 0;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return timeSec;
  return Math.min(durationSec, timeSec);
}

/**
 * Formats seconds as MM:SS or HH:MM:SS, with optional centiseconds (.cs).
 */
export function formatTimecode(timeSec: number, includeCentiseconds = false): string {
  const safe = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const base = hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return includeCentiseconds ? `${base}.${String(cs).padStart(2, "0")}` : base;
}

/**
 * Steps a video timestamp forward or backward by `deltaFrames` at the given FPS.
 * Snaps to the target frame boundary + tiny epsilon (0.0001s) to avoid decoder keyframe rounding back.
 */
export function stepVideoTime(
  currentTimeSec: number,
  durationSec: number,
  fps: number,
  deltaFrames: number,
): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const safeCurrent = clampTime(currentTimeSec, durationSec);
  const currentFrame = Math.round(safeCurrent * safeFps);
  const targetFrame = Math.max(0, currentFrame + deltaFrames);
  const targetTime = targetFrame / safeFps + (targetFrame > 0 ? 0.0001 : 0);
  return clampTime(targetTime, durationSec);
}

/**
 * Computes the 0-based frame index for a given time and FPS.
 */
export function timeToFrameIndex(timeSec: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const safeTime = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  return Math.max(0, Math.round(safeTime * safeFps));
}

/**
 * Steps a GIF frame index with optional wrap-around.
 */
export function stepFrameIndex(
  currentFrame: number,
  totalFrames: number,
  delta: number,
  wrap = true,
): number {
  if (totalFrames <= 0) return 0;
  const next = currentFrame + delta;
  if (wrap) {
    return ((next % totalFrames) + totalFrames) % totalFrames;
  }
  return Math.max(0, Math.min(totalFrames - 1, next));
}

export function sortTimelineBookmarks(bookmarks: TimelineBookmark[]): TimelineBookmark[] {
  return [...bookmarks].sort((a, b) => (
    a.timeSec - b.timeSec || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  ));
}

export function findAdjacentBookmark(
  bookmarks: TimelineBookmark[],
  currentTimeSec: number,
  direction: "prev" | "next",
  toleranceSec = 0.05,
): TimelineBookmark | null {
  const sorted = sortTimelineBookmarks(bookmarks);
  if (sorted.length === 0) return null;
  if (direction === "next") {
    return sorted.find((b) => b.timeSec > currentTimeSec + toleranceSec) ?? null;
  }
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i].timeSec < currentTimeSec - toleranceSec) {
      return sorted[i];
    }
  }
  return null;
}
