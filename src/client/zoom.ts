export interface ImageTransform {
  scale: number;
  x: number;
  y: number;
}

export interface Bounds {
  imageWidth: number;
  imageHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}

export function clampScale(scale: number, min = 1, max = 5): number {
  return Math.min(max, Math.max(min, scale));
}

/**
 * Computes the extra scale needed so a 90°/270° rotated image fits inside the
 * stage without clipping at base zoom (scale = 1).
 */
export function rotatedFitScale(bounds: Bounds, rotation: number): number {
  const quarterTurn = Math.abs(rotation) % 180 === 90;
  if (!quarterTurn || bounds.imageWidth <= 0 || bounds.imageHeight <= 0 || bounds.viewportWidth <= 0 || bounds.viewportHeight <= 0) {
    return 1;
  }
  return Math.min(1, bounds.viewportWidth / bounds.imageHeight, bounds.viewportHeight / bounds.imageWidth);
}

/**
 * Returns the effective visual bounds after applying rotation and rotated fit scale.
 */
export function rotatedBounds(bounds: Bounds, rotation: number): Bounds {
  const quarterTurn = Math.abs(rotation) % 180 === 90;
  if (!quarterTurn) return bounds;
  const fit = rotatedFitScale(bounds, rotation);
  return {
    imageWidth: bounds.imageHeight * fit,
    imageHeight: bounds.imageWidth * fit,
    viewportWidth: bounds.viewportWidth,
    viewportHeight: bounds.viewportHeight,
  };
}

/**
 * Computes the zoom factor required to display an image at 1:1 actual device pixels,
 * accounting for DPR and root CSS zoom, clamped to [1, maxScale].
 */
export function computeActualSizeScale(
  intrinsicWidth: number,
  displayedWidth: number,
  devicePixelRatio = 1,
  uiZoom = 1,
  maxScale = 5,
): number {
  if (intrinsicWidth <= 0 || displayedWidth <= 0) return 1;
  const effectiveDisplayPixels = displayedWidth * Math.max(0.5, devicePixelRatio) * Math.max(0.25, uiZoom);
  const raw = intrinsicWidth / effectiveDisplayPixels;
  return clampScale(raw, 1, maxScale);
}

/** Normalizes WheelEvent delta across pixel (0), line (1), and page (2) modes. */
export function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * Math.max(200, pageSize);
  return delta;
}

export function constrainTransform(transform: ImageTransform, bounds: Bounds): ImageTransform {
  const scale = clampScale(transform.scale);
  const maxX = Math.max(0, (bounds.imageWidth * scale - bounds.viewportWidth) / 2);
  const maxY = Math.max(0, (bounds.imageHeight * scale - bounds.viewportHeight) / 2);
  return {
    scale,
    x: maxX === 0 ? 0 : Math.min(maxX, Math.max(-maxX, transform.x)),
    y: maxY === 0 ? 0 : Math.min(maxY, Math.max(-maxY, transform.y)),
  };
}

export function zoomAroundPoint(
  current: ImageTransform,
  targetScale: number,
  pointX: number,
  pointY: number,
  bounds: Bounds,
): ImageTransform {
  const scale = clampScale(targetScale);
  if (scale === 1) return { scale: 1, x: 0, y: 0 };
  const ratio = scale / current.scale;
  return constrainTransform({
    scale,
    x: pointX - (pointX - current.x) * ratio,
    y: pointY - (pointY - current.y) * ratio,
  }, bounds);
}
