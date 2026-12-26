const SCROLLING_CLASS = "is-scrolling";
const FADE_CLASS = "scrollbar-fade";
const DEFAULT_HIDE_DELAY_MS = 900;

/**
 * Tracks scroll activity on any scrollable element via capture-phase scroll
 * events, toggling `.is-scrolling` so scrollbars stay hidden at rest and
 * appear only while scrolling (or when directly hovered/dragged via CSS).
 */
export function installAutoHideScrollbars(
  root: Document = document,
  hideDelayMs: number = DEFAULT_HIDE_DELAY_MS,
): () => void {
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();

  const onScroll = (event: Event) => {
    const rawTarget = event.target;
    const element = rawTarget === root ? root.documentElement : rawTarget;
    if (!element || typeof (element as Element).classList === "undefined") return;
    const target = element as Element;

    if (!target.classList.contains(FADE_CLASS)) {
      target.classList.add(FADE_CLASS);
    }
    if (!target.classList.contains(SCROLLING_CLASS)) {
      target.classList.add(SCROLLING_CLASS);
    }

    const existing = timers.get(target);
    if (existing !== undefined) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      target.classList.remove(SCROLLING_CLASS);
      timers.delete(target);
    }, hideDelayMs);

    timers.set(target, timer);
  };

  root.addEventListener("scroll", onScroll, { capture: true, passive: true });

  return () => {
    root.removeEventListener("scroll", onScroll, { capture: true });
    for (const [element, timer] of timers) {
      clearTimeout(timer);
      element.classList.remove(SCROLLING_CLASS);
    }
    timers.clear();
  };
}
