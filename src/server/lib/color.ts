import type { EaglePalette } from "../types.js";

export type RgbColor = readonly [number, number, number];
type LabColor = readonly [number, number, number];

function clampChannel(value: unknown): number | null {
  const channel = Number(value);
  if (!Number.isFinite(channel) || channel < 0 || channel > 255) return null;
  return Math.round(channel);
}

export function normalizePalettes(value: unknown): EaglePalette[] {
  if (!Array.isArray(value)) return [];
  const palettes: EaglePalette[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rawColor = Reflect.get(entry, "color");
    const ratio = Number(Reflect.get(entry, "ratio"));
    if (!Array.isArray(rawColor) || rawColor.length < 3 || !Number.isFinite(ratio) || ratio < 0) continue;
    const r = clampChannel(rawColor[0]);
    const g = clampChannel(rawColor[1]);
    const b = clampChannel(rawColor[2]);
    if (r === null || g === null || b === null) continue;
    const palette: EaglePalette = { color: [r, g, b], ratio };
    if (Reflect.get(entry, "marked") === true) palette.marked = true;
    palettes.push(palette);
  }
  return palettes;
}

export function serializePalettes(value: unknown): string {
  return JSON.stringify(normalizePalettes(value));
}

export function parseStoredPalettes(json: unknown, legacyCssColor: unknown): EaglePalette[] {
  if (typeof json === "string" && json !== "" && json !== "[]") {
    try {
      const parsed = normalizePalettes(JSON.parse(json) as unknown);
      if (parsed.length > 0) return parsed;
    } catch {
      // Fall through to the dominant-color value used by older databases.
    }
  }
  if (typeof legacyCssColor !== "string") return [];
  const match = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(legacyCssColor);
  if (!match) return [];
  const color = match.slice(1, 4).map(Number);
  if (color.some((channel) => channel < 0 || channel > 255)) return [];
  return [{ color: [color[0], color[1], color[2]], ratio: 100 }];
}

export function rgbToLab(color: RgbColor): LabColor {
  const linear = color.map((channel) => {
    const value = channel / 255;
    return value > 0.04045 ? ((value + 0.055) / 1.055) ** 2.4 : value / 12.92;
  });
  const x = (linear[0] * 0.4124 + linear[1] * 0.3576 + linear[2] * 0.1805) / 0.95047;
  const y = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  const z = (linear[0] * 0.0193 + linear[1] * 0.1192 + linear[2] * 0.9505) / 1.08883;
  const convert = (value: number): number => value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
  const fx = convert(x);
  const fy = convert(y);
  const fz = convert(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE76(first: LabColor, second: LabColor): number {
  return Math.hypot(first[0] - second[0], first[1] - second[1], first[2] - second[2]);
}

const toRadians = (degrees: number): number => degrees * Math.PI / 180;
const toDegrees = (radians: number): number => radians * 180 / Math.PI;

export function deltaE2000(first: LabColor, second: LabColor): number {
  const [l1, a1, b1] = first;
  const [l2, a2, b2] = second;
  const c1 = Math.hypot(a1, b1);
  const c2 = Math.hypot(a2, b2);
  const averageC = (c1 + c2) / 2;
  const averageC7 = averageC ** 7;
  const g = 0.5 * (1 - Math.sqrt(averageC7 / (averageC7 + 25 ** 7)));
  const a1Prime = (1 + g) * a1;
  const a2Prime = (1 + g) * a2;
  const c1Prime = Math.hypot(a1Prime, b1);
  const c2Prime = Math.hypot(a2Prime, b2);
  const hue = (a: number, b: number): number => {
    if (a === 0 && b === 0) return 0;
    const degrees = toDegrees(Math.atan2(b, a));
    return degrees >= 0 ? degrees : degrees + 360;
  };
  const h1Prime = hue(a1Prime, b1);
  const h2Prime = hue(a2Prime, b2);
  const deltaLPrime = l2 - l1;
  const deltaCPrime = c2Prime - c1Prime;
  const rawHueDelta = h2Prime - h1Prime;
  const deltaHuePrime = c1Prime * c2Prime === 0
    ? 0
    : Math.abs(rawHueDelta) <= 180
      ? rawHueDelta
      : rawHueDelta > 180 ? rawHueDelta - 360 : rawHueDelta + 360;
  const deltaHPrime = 2 * Math.sqrt(c1Prime * c2Prime) * Math.sin(toRadians(deltaHuePrime / 2));
  const averageLPrime = (l1 + l2) / 2;
  const averageCPrime = (c1Prime + c2Prime) / 2;
  const averageHuePrime = c1Prime * c2Prime === 0
    ? h1Prime + h2Prime
    : Math.abs(h1Prime - h2Prime) <= 180
      ? (h1Prime + h2Prime) / 2
      : h1Prime + h2Prime < 360 ? (h1Prime + h2Prime + 360) / 2 : (h1Prime + h2Prime - 360) / 2;
  const t = 1
    - 0.17 * Math.cos(toRadians(averageHuePrime - 30))
    + 0.24 * Math.cos(toRadians(2 * averageHuePrime))
    + 0.32 * Math.cos(toRadians(3 * averageHuePrime + 6))
    - 0.20 * Math.cos(toRadians(4 * averageHuePrime - 63));
  const deltaTheta = 30 * Math.exp(-(((averageHuePrime - 275) / 25) ** 2));
  const averageCPrime7 = averageCPrime ** 7;
  const rc = 2 * Math.sqrt(averageCPrime7 / (averageCPrime7 + 25 ** 7));
  const sl = 1 + 0.015 * ((averageLPrime - 50) ** 2) / Math.sqrt(20 + ((averageLPrime - 50) ** 2));
  const sc = 1 + 0.045 * averageCPrime;
  const sh = 1 + 0.015 * averageCPrime * t;
  const rt = -Math.sin(toRadians(2 * deltaTheta)) * rc;
  const lTerm = deltaLPrime / sl;
  const cTerm = deltaCPrime / sc;
  const hTerm = deltaHPrime / sh;
  return Math.sqrt(lTerm ** 2 + cTerm ** 2 + hTerm ** 2 + rt * cTerm * hTerm);
}

function colorsEqual(first: RgbColor, second: RgbColor): boolean {
  return first[0] === second[0] && first[1] === second[1] && first[2] === second[2];
}

function acceptableDistance(targetLab: LabColor, palette: EaglePalette, accuracy: number): number | null {
  const paletteLab = rgbToLab(palette.color);
  const d2000 = deltaE2000(targetLab, paletteLab);
  const d76 = deltaE76(targetLab, paletteLab);
  return d2000 < accuracy && d76 < accuracy + 50 ? d76 : null;
}

export function eagleColorDistance(palettes: EaglePalette[], target: RgbColor, accuracy = 20): number | null {
  const primary = palettes[0];
  if (!primary || primary.ratio < 25) return null;
  const secondary = palettes[1];
  if (colorsEqual(primary.color, target) || secondary && colorsEqual(secondary.color, target)) return 0.01;
  const targetLab = rgbToLab(target);

  if (primary.ratio > 33) {
    const primaryDistance = acceptableDistance(targetLab, primary, accuracy);
    if (primaryDistance !== null) return primaryDistance;
    if (primary.ratio > 50 && secondary && secondary.ratio > 8) {
      const whiteDistance = deltaE2000(rgbToLab([255, 255, 255]), rgbToLab(primary.color));
      if (whiteDistance < 5) {
        const secondaryDistance = acceptableDistance(targetLab, secondary, accuracy);
        if (secondaryDistance !== null) return secondaryDistance + 5;
      }
    }
  }
  if (secondary && secondary.ratio > 33) {
    const secondaryDistance = acceptableDistance(targetLab, secondary, accuracy);
    if (secondaryDistance !== null) return secondaryDistance;
  }
  for (const palette of palettes) {
    if (palette.marked && deltaE2000(targetLab, rgbToLab(palette.color)) < 30) {
      return deltaE76(targetLab, rgbToLab(palette.color));
    }
  }
  return null;
}

export function matchesEagleColor(palettes: EaglePalette[], target: RgbColor, accuracy = 20): boolean {
  return eagleColorDistance(palettes, target, accuracy) !== null;
}

export function matchesEagleGrayscale(palettes: EaglePalette[]): boolean {
  if (palettes.length === 0) return false;
  for (const palette of palettes) {
    if (palette.ratio < 0.02) continue;
    const [red, green, blue] = palette.color;
    if (Math.abs(red - green) >= 8 || Math.abs(red - blue) >= 8 || Math.abs(green - blue) >= 8) return false;
  }
  return true;
}
