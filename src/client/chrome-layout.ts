import { useEffect, useState } from "react";

export type ChromeHideMode = "button" | "auto";

export const WIDESCREEN_MEDIA_QUERY = "(min-width: 821px)";
export const CHROME_HIDE_MODE_STORAGE_KEY = "raven-chrome-hide-mode";
export const SIDEBAR_COLLAPSED_STORAGE_KEY = "raven-sidebar-collapsed";
export const TOPBAR_HIDDEN_STORAGE_KEY = "raven-topbar-hidden";
export const AUTO_HIDE_DELAY_MS = 240;
export const MOBILE_AUTO_HIDE_SCROLL_OFFSET = 48;
export const MOBILE_AUTO_HIDE_DOWN_THRESHOLD = 18;
export const MOBILE_AUTO_SHOW_UP_THRESHOLD = 24;

export function readChromeHideMode(storage: Pick<Storage, "getItem"> | null | undefined = safeLocalStorage()): ChromeHideMode {
  try {
    const raw = storage?.getItem(CHROME_HIDE_MODE_STORAGE_KEY);
    return raw === "auto" ? "auto" : "button";
  } catch {
    return "button";
  }
}

export function writeChromeHideMode(mode: ChromeHideMode, storage: Pick<Storage, "setItem"> | null | undefined = safeLocalStorage()): void {
  try {
    storage?.setItem(CHROME_HIDE_MODE_STORAGE_KEY, mode);
  } catch {
    // Keep in-memory setting usable when browser storage is unavailable.
  }
}

export function readBooleanFlag(key: string, storage: Pick<Storage, "getItem"> | null | undefined = safeLocalStorage()): boolean {
  try {
    return storage?.getItem(key) === "true";
  } catch {
    return false;
  }
}

export function writeBooleanFlag(key: string, value: boolean, storage: Pick<Storage, "setItem"> | null | undefined = safeLocalStorage()): void {
  try {
    storage?.setItem(key, String(value));
  } catch {
    // Keep in-memory state usable when browser storage is unavailable.
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export interface AutoHideHoldState {
  pointerInside: boolean;
  focusInside: boolean;
  popoverOpen: boolean;
  forcePinned: boolean;
}

/** Returns true when an auto-revealed bar should stay visible instead of hiding. */
export function shouldHoldAutoRevealedBar(state: AutoHideHoldState): boolean {
  return state.pointerInside || state.focusInside || state.popoverOpen || state.forcePinned;
}

export interface MobileScrollHideState {
  lastScrollTop: number;
  accumulatedDelta: number;
}

export function createMobileScrollHideState(initialScrollTop = 0): MobileScrollHideState {
  return { lastScrollTop: Math.max(0, initialScrollTop), accumulatedDelta: 0 };
}

/** Resolves whether a mobile scroll update should auto-hide or auto-show the top bar. */
export function stepMobileScrollAutoHide(
  state: MobileScrollHideState,
  nextScrollTop: number,
): { nextState: MobileScrollHideState; action: "show" | "hide" | null } {
  const clamped = Math.max(0, nextScrollTop);
  const delta = clamped - state.lastScrollTop;
  if (delta === 0) {
    return { nextState: state, action: null };
  }
  if (clamped <= 8 && state.lastScrollTop > 8) {
    return {
      nextState: { lastScrollTop: clamped, accumulatedDelta: 0 },
      action: "show",
    };
  }
  const sameDirection =
    (delta > 0 && state.accumulatedDelta >= 0) ||
    (delta < 0 && state.accumulatedDelta <= 0);
  const accumulated = sameDirection ? state.accumulatedDelta + delta : delta;

  if (accumulated >= MOBILE_AUTO_HIDE_DOWN_THRESHOLD && clamped > MOBILE_AUTO_HIDE_SCROLL_OFFSET) {
    return {
      nextState: { lastScrollTop: clamped, accumulatedDelta: 0 },
      action: "hide",
    };
  }
  if (accumulated <= -MOBILE_AUTO_SHOW_UP_THRESHOLD) {
    return {
      nextState: { lastScrollTop: clamped, accumulatedDelta: 0 },
      action: "show",
    };
  }
  return {
    nextState: { lastScrollTop: clamped, accumulatedDelta: accumulated },
    action: null,
  };
}

export interface WidescreenChromeVisibility {
  isAutoMode: boolean;
  sidebarHidden: boolean;
  topBarHidden: boolean;
  showTopBarFloatingButton: boolean;
  showLeftEdgeTrigger: boolean;
  showTopEdgeTrigger: boolean;
}

export function resolveWidescreenChrome(params: {
  isWidescreen: boolean;
  mode: ChromeHideMode;
  sidebarCollapsed: boolean;
  topBarHidden: boolean;
  sidebarAutoOpen: boolean;
  topBarAutoOpen: boolean;
  lightboxOpen: boolean;
  drawerOpen?: boolean;
}): WidescreenChromeVisibility {
  const overlayBlocked = params.lightboxOpen || Boolean(params.drawerOpen);

  if (!params.isWidescreen) {
    if (params.mode === "auto") {
      return {
        isAutoMode: true,
        sidebarHidden: false,
        topBarHidden: !params.topBarAutoOpen,
        showTopBarFloatingButton: false,
        showLeftEdgeTrigger: false,
        showTopEdgeTrigger: !params.topBarAutoOpen && !overlayBlocked,
      };
    }

    return {
      isAutoMode: false,
      sidebarHidden: false,
      topBarHidden: params.topBarHidden,
      showTopBarFloatingButton: params.topBarHidden && !overlayBlocked,
      showLeftEdgeTrigger: false,
      showTopEdgeTrigger: false,
    };
  }

  if (params.mode === "auto") {
    return {
      isAutoMode: true,
      sidebarHidden: !params.sidebarAutoOpen,
      topBarHidden: !params.topBarAutoOpen,
      showTopBarFloatingButton: false,
      showLeftEdgeTrigger: !params.sidebarAutoOpen && !params.lightboxOpen,
      showTopEdgeTrigger: !params.topBarAutoOpen && !params.lightboxOpen,
    };
  }

  return {
    isAutoMode: false,
    sidebarHidden: params.sidebarCollapsed,
    topBarHidden: params.topBarHidden,
    showTopBarFloatingButton: params.topBarHidden && !params.lightboxOpen,
    showLeftEdgeTrigger: false,
    showTopEdgeTrigger: false,
  };
}

export function useIsWidescreen(): boolean {
  const [isWidescreen, setIsWidescreen] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia(WIDESCREEN_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(WIDESCREEN_MEDIA_QUERY);
    const sync = () => setIsWidescreen(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  return isWidescreen;
}
