export type MobileDrawerSwipeAction =
  | "open-left"
  | "open-right"
  | "close-left"
  | "close-right"
  | null;

interface MobileDrawerSwipeInput {
  viewportWidth: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  leftOpen: boolean;
  rightOpen: boolean;
  openFromAnywhere?: boolean;
  edgeSize?: number;
  threshold?: number;
}

export function resolveMobileDrawerSwipe({
  viewportWidth,
  startX,
  startY,
  endX,
  endY,
  leftOpen,
  rightOpen,
  openFromAnywhere = false,
  edgeSize = 28,
  threshold = 64,
}: MobileDrawerSwipeInput): MobileDrawerSwipeAction {
  const deltaX = endX - startX;
  const deltaY = endY - startY;
  if (Math.abs(deltaX) < threshold || Math.abs(deltaX) <= Math.abs(deltaY) * 1.2) return null;

  if (leftOpen) return deltaX < 0 ? "close-left" : null;
  if (rightOpen) return deltaX > 0 ? "close-right" : null;
  if (openFromAnywhere) return deltaX > 0 ? "open-left" : "open-right";
  if (startX <= edgeSize && deltaX > 0) return "open-left";
  if (startX >= viewportWidth - edgeSize && deltaX < 0) return "open-right";
  return null;
}
