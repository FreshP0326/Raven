import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";

export type Theme = "dark" | "light";
export type ColorMode = "system" | "light" | "dark";
export type ThemePresetId = "default" | "midnight" | "rose" | "grove" | "ocean" | "ember";

export interface ThemeTransitionOrigin {
  x: number;
  y: number;
}

interface ViewTransitionLike {
  ready: Promise<void>;
}

type StartViewTransition = (update: () => void) => ViewTransitionLike;

export interface ThemePresetMeta {
  id: ThemePresetId;
  name: string;
  lightOrb: string;
  darkOrb: string;
  lightBg: string;
  darkBg: string;
}

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  {
    id: "default",
    name: "默认",
    lightOrb: "radial-gradient(circle at 35% 30%, #ffffff 0%, #e7f6ef 56%, #6ee7b7 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #2b3230 0%, #101514 58%, #041d15 100%)",
    lightBg: "#fcfcfc",
    darkBg: "#000000",
  },
  {
    id: "midnight",
    name: "星夜",
    lightOrb: "radial-gradient(circle at 35% 30%, #ffffff 0%, #e8ecff 54%, #6366f1 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #373c5e 0%, #14172a 58%, #090b14 100%)",
    lightBg: "#f8f9fd",
    darkBg: "#0a0d16",
  },
  {
    id: "rose",
    name: "绯樱",
    lightOrb: "radial-gradient(circle at 35% 30%, #fff7fb 0%, #f9b8d4 52%, #e11d74 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #7d194a 0%, #310a1f 58%, #13070e 100%)",
    lightBg: "#fdf7fa",
    darkBg: "#12090f",
  },
  {
    id: "grove",
    name: "森野",
    lightOrb: "radial-gradient(circle at 35% 30%, #f5f2e6 0%, #b7d7c2 52%, #2f855a 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #4e7d63 0%, #1c3226 58%, #08120c 100%)",
    lightBg: "#f6faf7",
    darkBg: "#08110c",
  },
  {
    id: "ocean",
    name: "深海",
    lightOrb: "radial-gradient(circle at 35% 30%, #eef9ff 0%, #93c5e8 52%, #0284c7 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #2a6a8a 0%, #102a3a 58%, #071018 100%)",
    lightBg: "#f5faff",
    darkBg: "#071018",
  },
  {
    id: "ember",
    name: "余烬",
    lightOrb: "radial-gradient(circle at 35% 30%, #fff6ee 0%, #e6aa82 52%, #c2410c 100%)",
    darkOrb: "radial-gradient(circle at 35% 30%, #8f5634 0%, #3a2114 58%, #140c08 100%)",
    lightBg: "#fdf8f4",
    darkBg: "#130c08",
  },
] as const;

export const COLOR_MODE_STORAGE_KEY = "raven-theme";
export const THEME_PRESET_STORAGE_KEY = "raven-theme-preset";

export function isThemePresetId(value: string | null | undefined): value is ThemePresetId {
  return THEME_PRESETS.some((preset) => preset.id === value);
}

export function normalizeColorMode(value: string | null | undefined): ColorMode {
  if (value === "light" || value === "dark") return value;
  return "system";
}

export function normalizeThemePreset(value: string | null | undefined): ThemePresetId {
  return isThemePresetId(value) ? value : "default";
}

function systemTheme(): Theme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function readColorMode(): ColorMode {
  try {
    return normalizeColorMode(localStorage.getItem(COLOR_MODE_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function readThemePreset(): ThemePresetId {
  try {
    return normalizeThemePreset(localStorage.getItem(THEME_PRESET_STORAGE_KEY));
  } catch {
    return "default";
  }
}

export function resolveTheme(mode: ColorMode, prefersLight: boolean): Theme {
  if (mode === "light" || mode === "dark") return mode;
  return prefersLight ? "light" : "dark";
}

/** Applies resolved theme and preset to <html>; CSS keys off those attributes. */
export function applyTheme(theme: Theme, preset: ThemePresetId = "default") {
  document.documentElement.dataset.theme = theme;
  if (preset === "default") {
    delete document.documentElement.dataset.themePreset;
  } else {
    document.documentElement.dataset.themePreset = preset;
  }
  const meta = THEME_PRESETS.find((item) => item.id === preset) ?? THEME_PRESETS[0];
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute(
    "content",
    theme === "dark" ? meta.darkBg : meta.lightBg,
  );
}

/**
 * Theme state shared by the page. Supports system/light/dark color modes and
 * built-in color palette presets, persisted to localStorage.
 */
export function useTheme() {
  const [colorMode, setColorModeState] = useState<ColorMode>(() => readColorMode());
  const [themePreset, setThemePresetState] = useState<ThemePresetId>(() => readThemePreset());
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() => systemTheme() === "light");

  const theme: Theme = resolveTheme(colorMode, systemPrefersLight);

  useEffect(() => {
    applyTheme(theme, themePreset);
  }, [theme, themePreset]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => setSystemPrefersLight(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const runViewTransition = useCallback((nextTheme: Theme, nextPreset: ThemePresetId, applyState: () => void, origin?: ThemeTransitionOrigin) => {
    const startViewTransition = (document as Document & { startViewTransition?: StartViewTransition }).startViewTransition;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!startViewTransition || reducedMotion || !origin) {
      applyState();
      return;
    }
    const maxRadius = Math.hypot(
      Math.max(origin.x, window.innerWidth - origin.x),
      Math.max(origin.y, window.innerHeight - origin.y),
    );
    const transition = startViewTransition.call(document, () => {
      flushSync(applyState);
      applyTheme(nextTheme, nextPreset);
    });
    void transition.ready.then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${origin.x}px ${origin.y}px)`,
            `circle(${maxRadius}px at ${origin.x}px ${origin.y}px)`,
          ],
        },
        {
          duration: 360,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    }).catch(() => {});
  }, []);

  const setColorMode = useCallback((next: ColorMode, origin?: ThemeTransitionOrigin) => {
    const persist = () => {
      try {
        if (next === "system") {
          localStorage.removeItem(COLOR_MODE_STORAGE_KEY);
        } else {
          localStorage.setItem(COLOR_MODE_STORAGE_KEY, next);
        }
      } catch {
        // Keep the in-memory state usable when browser storage is unavailable.
      }
      setColorModeState(next);
    };
    const nextTheme = resolveTheme(next, systemPrefersLight);
    if (nextTheme === theme) {
      persist();
      return;
    }
    runViewTransition(nextTheme, themePreset, persist, origin);
  }, [runViewTransition, systemPrefersLight, theme, themePreset]);

  const setThemePreset = useCallback((next: ThemePresetId, origin?: ThemeTransitionOrigin) => {
    const persist = () => {
      try {
        if (next === "default") {
          localStorage.removeItem(THEME_PRESET_STORAGE_KEY);
        } else {
          localStorage.setItem(THEME_PRESET_STORAGE_KEY, next);
        }
      } catch {
        // Keep the in-memory state usable when browser storage is unavailable.
      }
      setThemePresetState(next);
    };
    if (next === themePreset) {
      persist();
      return;
    }
    runViewTransition(theme, next, persist, origin);
  }, [runViewTransition, theme, themePreset]);

  const toggleTheme = useCallback((origin?: ThemeTransitionOrigin) => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setColorMode(next, origin);
  }, [setColorMode, theme]);

  return {
    theme,
    colorMode,
    setColorMode,
    toggleTheme,
    themePreset,
    setThemePreset,
  };
}
