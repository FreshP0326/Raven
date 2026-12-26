/* global document, localStorage, window */

// Apply the saved or system theme, preset, and UI scale before the page's first paint.
let savedTheme = null;
let savedPreset = null;
let savedScale = null;
try {
  if (!localStorage.getItem("raven-preferences-migrated")) {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("eagle-")) continue;
      const next = "raven-" + key.slice(6);
      const value = localStorage.getItem(key);
      if (value !== null && localStorage.getItem(next) === null) localStorage.setItem(next, value);
    }
    localStorage.setItem("raven-preferences-migrated", "1");
  }
  savedTheme = localStorage.getItem("raven-theme");
  savedPreset = localStorage.getItem("raven-theme-preset");
  savedScale = localStorage.getItem("raven-ui-scale");
} catch {
  savedTheme = null;
  savedPreset = null;
  savedScale = null;
}

const presetColors = {
  default: { dark: "#000000", light: "#fcfcfc" },
  midnight: { dark: "#0a0d16", light: "#f8f9fd" },
  rose: { dark: "#12090f", light: "#fdf7fa" },
  grove: { dark: "#08110c", light: "#f6faf7" },
  ocean: { dark: "#071018", light: "#f5faff" },
  ember: { dark: "#130c08", light: "#fdf8f4" },
};

const validScales = [50, 75, 80, 90, 100, 110, 125, 150, 175, 200];

try {
  const theme = savedTheme === "light" || savedTheme === "dark"
    ? savedTheme
    : (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  document.documentElement.dataset.theme = theme;

  const preset = savedPreset && Object.prototype.hasOwnProperty.call(presetColors, savedPreset)
    ? savedPreset
    : "default";
  if (preset !== "default") {
    document.documentElement.dataset.themePreset = preset;
  }

  const palette = presetColors[preset];
  document.querySelector('meta[name="theme-color"]')?.setAttribute(
    "content",
    theme === "dark" ? palette.dark : palette.light,
  );

  const scale = Number(savedScale);
  if (validScales.includes(scale) && scale !== 100) {
    document.documentElement.style.zoom = `${scale}%`;
    document.documentElement.style.setProperty("--ui-zoom", String(scale / 100));
  } else {
    document.documentElement.style.setProperty("--ui-zoom", "1");
  }
} catch {
  document.documentElement.dataset.theme = "dark";
}
