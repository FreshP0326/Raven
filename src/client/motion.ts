import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { getUiZoomFactor } from "./ui-preferences";

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function canAnimate(el: Element | null | undefined): el is HTMLElement {
  return Boolean(el && typeof (el as HTMLElement).animate === "function" && !prefersReducedMotion());
}

export interface PresenceState<T> {
  mounted: boolean;
  value: T | null;
  state: "open" | "exiting";
  exiting: boolean;
}

/**
 * Keeps the last non-null value mounted for `exitMs` after `value` becomes null/undefined,
 * enabling interruptible exit animations without changing child close callbacks.
 */
export function usePresence<T>(value: T | null | undefined, exitMs = 150): PresenceState<T> {
  const isOpen = value !== null && value !== undefined;
  const [retained, setRetained] = useState<T | null>(isOpen ? value : null);
  const [mounted, setMounted] = useState<boolean>(isOpen);
  const timerRef = useRef<number | null>(null);

  if (isOpen && value !== retained) {
    setRetained(value);
  }
  if (isOpen && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (isOpen) {
      return;
    }
    if (!mounted) return;
    if (exitMs <= 0 || prefersReducedMotion() || typeof document === "undefined") {
      setMounted(false);
      setRetained(null);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
      setRetained(null);
    }, exitMs);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [exitMs, isOpen, mounted]);

  if (isOpen) {
    return { mounted: true, value, state: "open", exiting: false };
  }
  return {
    mounted,
    value: mounted ? retained : null,
    state: "exiting",
    exiting: mounted,
  };
}

export function useOpenPresence(open: boolean, exitMs = 150): {
  mounted: boolean;
  state: "open" | "exiting";
  exiting: boolean;
} {
  const presence = usePresence(open ? true : null, exitMs);
  return {
    mounted: presence.mounted,
    state: presence.state,
    exiting: presence.exiting,
  };
}

/**
 * Measures the active element inside a segmented control / tab bar and exposes
 * `--ind-x`, `--ind-y`, `--ind-w`, `--ind-h` CSS custom properties for a sliding pill/underline.
 */
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeSelector: string,
  depKey: string | number | boolean | null | undefined,
): void {
  const readyRef = useRef(false);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = () => {
      const active = container.querySelector<HTMLElement>(activeSelector);
      if (!active || active.offsetWidth === 0 || active.offsetHeight === 0) {
        container.removeAttribute("data-ind-has");
        return;
      }
      container.style.setProperty("--ind-x", `${active.offsetLeft}px`);
      container.style.setProperty("--ind-y", `${active.offsetTop}px`);
      container.style.setProperty("--ind-w", `${active.offsetWidth}px`);
      container.style.setProperty("--ind-h", `${active.offsetHeight}px`);
      container.setAttribute("data-ind-has", "true");
    };

    measure();

    let raf = 0;
    if (!readyRef.current) {
      raf = window.requestAnimationFrame(() => {
        readyRef.current = true;
        if (containerRef.current) {
          containerRef.current.setAttribute("data-ind-ready", "true");
        }
      });
    } else {
      container.setAttribute("data-ind-ready", "true");
    }

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(container);
    const active = container.querySelector<HTMLElement>(activeSelector);
    if (active) observer?.observe(active);

    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      observer?.disconnect();
    };
  }, [activeSelector, containerRef, depKey]);
}

export interface FlipOptions {
  duration?: number;
  easing?: string;
}

function isRectVisibleInContainer(rect: DOMRect, container: Element | null): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (!container) {
    return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
  }
  const bounds = container.getBoundingClientRect();
  return (
    rect.bottom > bounds.top + 8 &&
    rect.top < bounds.bottom - 8 &&
    rect.right > bounds.left + 8 &&
    rect.left < bounds.right - 8
  );
}

/**
 * Animates `el` from `fromRect` (viewport CSS pixels) to its natural laid-out position.
 * Respects `--ui-zoom` and `prefers-reduced-motion`.
 */
export function animateFlipOpen(
  el: HTMLElement | null,
  fromRect: DOMRect | null | undefined,
  opts: FlipOptions = {},
): Animation | null {
  if (!canAnimate(el) || !fromRect || fromRect.width <= 0 || fromRect.height <= 0) {
    if (canAnimate(el)) {
      return el.animate(
        [{ opacity: 0, scale: "0.965" }, { opacity: 1, scale: "1" }],
        { duration: opts.duration ?? 200, easing: opts.easing ?? "cubic-bezier(0.16, 1, 0.3, 1)" },
      );
    }
    return null;
  }
  const dest = el.getBoundingClientRect();
  if (dest.width <= 0 || dest.height <= 0) return null;
  const zoom = getUiZoomFactor();
  const dx = (fromRect.left + fromRect.width / 2 - (dest.left + dest.width / 2)) / zoom;
  const dy = (fromRect.top + fromRect.height / 2 - (dest.top + dest.height / 2)) / zoom;
  const scaleX = fromRect.width / dest.width;
  const scaleY = fromRect.height / dest.height;
  const scale = Math.max(0.08, Math.min(1, Math.max(scaleX, scaleY)));
  return el.animate(
    [
      { opacity: 0.72, transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})` },
      { opacity: 1, transform: "translate3d(0px, 0px, 0px) scale(1)" },
    ],
    {
      duration: opts.duration ?? 200,
      easing: opts.easing ?? "cubic-bezier(0.16, 1, 0.3, 1)",
    },
  );
}

/**
 * Animates `el` back to `toRect` if visible inside `scrollContainer`; otherwise fades out smoothly.
 */
export function animateFlipClose(
  el: HTMLElement | null,
  toRect: DOMRect | null | undefined,
  scrollContainer: Element | null,
  opts: FlipOptions = {},
): Animation | null {
  if (!canAnimate(el)) return null;
  const duration = opts.duration ?? 150;
  const easing = opts.easing ?? "cubic-bezier(0.4, 0, 0.7, 0.2)";
  if (toRect && isRectVisibleInContainer(toRect, scrollContainer)) {
    const start = el.getBoundingClientRect();
    if (start.width > 0 && start.height > 0) {
      const zoom = getUiZoomFactor();
      const dx = (toRect.left + toRect.width / 2 - (start.left + start.width / 2)) / zoom;
      const dy = (toRect.top + toRect.height / 2 - (start.top + start.height / 2)) / zoom;
      const scale = Math.max(0.08, Math.min(1, Math.max(toRect.width / start.width, toRect.height / start.height)));
      return el.animate(
        [
          { opacity: 1, transform: "translate3d(0px, 0px, 0px) scale(1)" },
          { opacity: 0.2, transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})` },
        ],
        { duration, easing, fill: "forwards" },
      );
    }
  }
  return el.animate(
    [
      { opacity: 1, transform: "scale(1)" },
      { opacity: 0, transform: "scale(0.96)" },
    ],
    { duration, easing, fill: "forwards" },
  );
}

/**
 * Returns a boolean that briefly flips true whenever `trigger` transitions to a new non-empty value.
 */
export function useShakeOnChange(trigger: string | number | null | undefined, durationMs = 340): boolean {
  const [shaking, setShaking] = useState(false);
  const prevRef = useRef<string | number | null | undefined>(trigger);

  useEffect(() => {
    const changed = trigger !== prevRef.current;
    prevRef.current = trigger;
    if (!changed || !trigger || prefersReducedMotion()) {
      setShaking(false);
      return;
    }
    setShaking(false);
    const raf = window.requestAnimationFrame(() => setShaking(true));
    const timer = window.setTimeout(() => setShaking(false), durationMs);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [durationMs, trigger]);

  return shaking;
}

/**
 * Returns a short-lived boolean state for tactile confirmation (e.g. copy checkmark, pop animation).
 */
export function useTransientFlag(durationMs = 1500): [boolean, () => void] {
  const [active, setActive] = useState(false);
  const timerRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);

  const cancel = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    timerRef.current = frameRef.current = null;
  };
  useEffect(() => cancel, []);

  const trigger = () => {
    cancel();
    setActive(false);
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      setActive(true);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setActive(false);
      }, durationMs);
    });
  };

  return [active, trigger];
}

/**
 * Adds a loaded class to non-cached images once decoded so they fade in softly without flashing cached ones.
 */
export function markImageLoaded(img: HTMLImageElement | null): void {
  if (img) img.dataset.imgLoaded = "true";
}

export function onFadeImageLoad(event: React.SyntheticEvent<HTMLImageElement>): void {
  event.currentTarget.dataset.imgLoaded = "true";
}
