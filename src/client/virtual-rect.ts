import { observeElementRect, type Rect, type Virtualizer } from "@tanstack/react-virtual";

/**
 * Keeps the fallback rect when a scroll container measures 0px (pre-layout dialogs
 * or jsdom environments) while adopting real ResizeObserver dimensions whenever > 0.
 */
export function observeNonZeroRect<T extends Element, U extends Element>(
  fallback: Rect,
): (instance: Virtualizer<T, U>, cb: (rect: Rect) => void) => void | (() => void) {
  return (instance, cb) =>
    observeElementRect(instance, (rect) => {
      cb({
        width: rect.width > 0 ? rect.width : fallback.width,
        height: rect.height > 0 ? rect.height : fallback.height,
      });
    });
}
