export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const REGION_ANNOTATION_COLORS = [
  { hex: "#34ad8c", legacy: "#6ee7b7", label: "薄荷绿" },
  { hex: "#f4a821", legacy: "#f0c15d", label: "琥珀黄" },
  { hex: "#ed4752", legacy: "#ff8f84", label: "珊瑚红" },
  { hex: "#4285ed", legacy: "#7dd3fc", label: "晴空蓝" },
  { hex: "#ac92fa", legacy: "#c4b5fd", label: "丁香紫" },
  { hex: "#ffffff", legacy: "#f5f5f5", label: "纯白" },
] as const;

export const PIN_THRESHOLD = 0.016;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Converts a drag start/end in normalized [0..1] image coordinates into a valid
 * NormalizedRect. Tiny drags collapse into a point pin (width=0, height=0).
 */
export function normalizeDraftRect(start: NormalizedPoint, end: NormalizedPoint): NormalizedRect {
  const x1 = clamp01(start.x);
  const y1 = clamp01(start.y);
  const x2 = clamp01(end.x);
  const y2 = clamp01(end.y);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);

  if (width < PIN_THRESHOLD && height < PIN_THRESHOLD) {
    return { x: x1, y: y1, width: 0, height: 0 };
  }
  return {
    x: left,
    y: top,
    width: Math.min(width, 1 - left),
    height: Math.min(height, 1 - top),
  };
}

export function isPointAnnotation(rect: Pick<NormalizedRect, "width" | "height">): boolean {
  return rect.width < PIN_THRESHOLD && rect.height < PIN_THRESHOLD;
}

export function clampMovedRegion(rect: NormalizedRect, dx: number, dy: number): NormalizedRect {
  const maxX = Math.max(0, 1 - rect.width);
  const maxY = Math.max(0, 1 - rect.height);
  return {
    x: Math.max(0, Math.min(maxX, rect.x + dx)),
    y: Math.max(0, Math.min(maxY, rect.y + dy)),
    width: rect.width,
    height: rect.height,
  };
}

export function clampResizedRegion(rect: NormalizedRect, nextWidth: number, nextHeight: number): NormalizedRect {
  const minSize = 0.025;
  const maxWidth = Math.max(minSize, 1 - rect.x);
  const maxHeight = Math.max(minSize, 1 - rect.y);
  return {
    x: rect.x,
    y: rect.y,
    width: Math.max(minSize, Math.min(maxWidth, nextWidth)),
    height: Math.max(minSize, Math.min(maxHeight, nextHeight)),
  };
}

export interface TooltipPlacement {
  vertical: "top" | "bottom";
  horizontal: "left" | "center" | "right";
}

/**
 * Picks a hover tooltip placement that stays inside the image frame.
 */
export function computeTooltipPlacement(rect: NormalizedRect): TooltipPlacement {
  const centerX = rect.x + rect.width / 2;
  const vertical: "top" | "bottom" = rect.y > 0.28 ? "top" : "bottom";
  const horizontal: "left" | "center" | "right" =
    centerX < 0.25 ? "left" : centerX > 0.75 ? "right" : "center";
  return { vertical, horizontal };
}
