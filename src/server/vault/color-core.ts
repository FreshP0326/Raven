/**
 * Single shared, zero-dependency color truth module for Vault-V1.
 * Used identically by VaultWriterGateway (materialized columns), ColorScanWorker (SoA scan),
 * and VaultReadPool (bounded fallback). Any approximate formula drift (e.g. D76 squared / toFixed) is forbidden.
 */

export type RgbTuple = readonly [number, number, number];
export type LabTuple = readonly [number, number, number];

export interface VaultPaletteEntry {
  color: [number, number, number];
  ratio: number;
  marked?: boolean;
}

export interface MaterializedPalette {
  palettesJson: string;
  palettePrimaryCss: string | null;
  palettePresence: number;
  palette0Rgb: number | null;
  palette0Ratio: number | null;
  palette0L: number | null;
  palette0A: number | null;
  palette0B: number | null;
  palette1Rgb: number | null;
  palette1Ratio: number | null;
  palette1L: number | null;
  palette1A: number | null;
  palette1B: number | null;
  markedEntries: ReadonlyArray<{ rgb: number; l: number; a: number; b: number }>;
}

export const PRESENCE_HAS_P0 = 1 << 0;
export const PRESENCE_HAS_P1 = 1 << 1;
export const PRESENCE_P0_IS_WHITE = 1 << 2;
export const PRESENCE_IS_GRAYSCALE = 1 << 3;
export const PRESENCE_HAS_MARKED = 1 << 4;

const WHITE_LAB: LabTuple = rgbToLab([255, 255, 255]);

export function clampAccuracy(requested?: number): number {
  const raw = requested === undefined || !Number.isFinite(requested) ? 20 : Math.round(requested);
  return Math.max(5, Math.min(40, raw));
}

export function packRgb(rgb: RgbTuple): number {
  return ((rgb[0] & 0xff) << 16) | ((rgb[1] & 0xff) << 8) | (rgb[2] & 0xff);
}

export function unpackRgb(packed: number): [number, number, number] {
  return [(packed >>> 16) & 0xff, (packed >>> 8) & 0xff, packed & 0xff];
}

function clampChannel(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 255) return null;
  return Math.round(n);
}

export function normalizePalettes(value: unknown): VaultPaletteEntry[] {
  if (!Array.isArray(value)) return [];
  const out: VaultPaletteEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rawColor = Reflect.get(item, "color");
    const ratio = Number(Reflect.get(item, "ratio"));
    if (!Array.isArray(rawColor) || rawColor.length < 3 || !Number.isFinite(ratio) || ratio < 0) continue;
    const r = clampChannel(rawColor[0]);
    const g = clampChannel(rawColor[1]);
    const b = clampChannel(rawColor[2]);
    if (r === null || g === null || b === null) continue;
    const entry: VaultPaletteEntry = { color: [r, g, b], ratio };
    if (Reflect.get(item, "marked") === true) entry.marked = true;
    out.push(entry);
  }
  return out;
}

export function rgbToLab(rgb: RgbTuple): LabTuple {
  const lin = (c: number): number => {
    const v = c / 255;
    return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92;
  };
  const r = lin(rgb[0]);
  const g = lin(rgb[1]);
  const b = lin(rgb[2]);
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 1.0;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (v: number): number => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE76(first: LabTuple, second: LabTuple): number {
  return Math.hypot(first[0] - second[0], first[1] - second[1], first[2] - second[2]);
}

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const POW25_7 = 25 ** 7;

export function deltaE2000(first: LabTuple, second: LabTuple): number {
  const [l1, a1, b1] = first;
  return deltaE2000Scalars(l1, a1, b1, second[0], second[1], second[2]);
}

function deltaE2000Scalars(l1: number, a1: number, b1: number, l2: number, a2: number, b2: number) {
  const c1 = Math.hypot(a1, b1);
  const c2 = Math.hypot(a2, b2);
  const avgC = (c1 + c2) / 2;
  const avgC7 = avgC ** 7;
  const g = 0.5 * (1 - Math.sqrt(avgC7 / (avgC7 + POW25_7)));
  const a1p = (1 + g) * a1;
  const a2p = (1 + g) * a2;
  const c1p = Math.hypot(a1p, b1);
  const c2p = Math.hypot(a2p, b2);
  const hue = (a: number, b: number): number => {
    if (a === 0 && b === 0) return 0;
    const deg = Math.atan2(b, a) * RAD_TO_DEG;
    return deg >= 0 ? deg : deg + 360;
  };
  const h1p = hue(a1p, b1);
  const h2p = hue(a2p, b2);
  const dLp = l2 - l1;
  const dCp = c2p - c1p;
  const rawDh = h2p - h1p;
  const dhp =
    c1p * c2p === 0
      ? 0
      : Math.abs(rawDh) <= 180
        ? rawDh
        : rawDh > 180
          ? rawDh - 360
          : rawDh + 360;
  const dHp = 2 * Math.sqrt(c1p * c2p) * Math.sin((dhp / 2) * DEG_TO_RAD);
  const avgLp = (l1 + l2) / 2;
  const avgCp = (c1p + c2p) / 2;
  const avgHp =
    c1p * c2p === 0
      ? h1p + h2p
      : Math.abs(h1p - h2p) <= 180
        ? (h1p + h2p) / 2
        : h1p + h2p < 360
          ? (h1p + h2p + 360) / 2
          : (h1p + h2p - 360) / 2;
  const t =
    1 -
    0.17 * Math.cos((avgHp - 30) * DEG_TO_RAD) +
    0.24 * Math.cos(2 * avgHp * DEG_TO_RAD) +
    0.32 * Math.cos((3 * avgHp + 6) * DEG_TO_RAD) -
    0.2 * Math.cos((4 * avgHp - 63) * DEG_TO_RAD);
  const dTheta = 30 * Math.exp(-(((avgHp - 275) / 25) ** 2));
  const avgCp7 = avgCp ** 7;
  const rc = 2 * Math.sqrt(avgCp7 / (avgCp7 + POW25_7));
  const avgLpMinus50Sq = (avgLp - 50) ** 2;
  const sl = 1 + (0.015 * avgLpMinus50Sq) / Math.sqrt(20 + avgLpMinus50Sq);
  const sc = 1 + 0.045 * avgCp;
  const sh = 1 + 0.015 * avgCp * t;
  const rt = -Math.sin(2 * dTheta * DEG_TO_RAD) * rc;
  const lTerm = dLp / sl;
  const cTerm = dCp / sc;
  const hTerm = dHp / sh;
  return Math.sqrt(lTerm * lTerm + cTerm * cTerm + hTerm * hTerm + rt * cTerm * hTerm);
}

export function isGrayscalePalette(palettes: readonly VaultPaletteEntry[]): boolean {
  if (palettes.length === 0) return false;
  for (const p of palettes) {
    if (p.ratio < 0.02) continue;
    const [r, g, b] = p.color;
    if (Math.abs(r - g) >= 8 || Math.abs(r - b) >= 8 || Math.abs(g - b) >= 8) {
      return false;
    }
  }
  return true;
}

export function materializePalette(rawPalettes: unknown): MaterializedPalette {
  const palettes = normalizePalettes(rawPalettes);
  const palettesJson = JSON.stringify(palettes);
  let presence = 0;

  const p0 = palettes[0] ?? null;
  const p1 = palettes[1] ?? null;
  let p0Rgb: number | null = null;
  let p0Ratio: number | null = null;
  let p0Lab: LabTuple | null = null;
  let p1Rgb: number | null = null;
  let p1Ratio: number | null = null;
  let p1Lab: LabTuple | null = null;

  if (p0) {
    presence |= PRESENCE_HAS_P0;
    p0Rgb = packRgb(p0.color);
    p0Ratio = p0.ratio;
    p0Lab = rgbToLab(p0.color);
    if (p0.ratio > 50 && deltaE2000(WHITE_LAB, p0Lab) < 5) {
      presence |= PRESENCE_P0_IS_WHITE;
    }
  }
  if (p1) {
    presence |= PRESENCE_HAS_P1;
    p1Rgb = packRgb(p1.color);
    p1Ratio = p1.ratio;
    p1Lab = rgbToLab(p1.color);
  }
  if (isGrayscalePalette(palettes)) {
    presence |= PRESENCE_IS_GRAYSCALE;
  }

  const markedEntries: Array<{ rgb: number; l: number; a: number; b: number }> = [];
  for (const entry of palettes) {
    if (entry.marked) {
      const lab = rgbToLab(entry.color);
      markedEntries.push({ rgb: packRgb(entry.color), l: lab[0], a: lab[1], b: lab[2] });
    }
  }
  if (markedEntries.length > 0) {
    presence |= PRESENCE_HAS_MARKED;
  }

  return {
    palettesJson,
    palettePrimaryCss: p0 ? `rgb(${p0.color[0]}, ${p0.color[1]}, ${p0.color[2]})` : null,
    palettePresence: presence,
    palette0Rgb: p0Rgb,
    palette0Ratio: p0Ratio,
    palette0L: p0Lab ? p0Lab[0] : null,
    palette0A: p0Lab ? p0Lab[1] : null,
    palette0B: p0Lab ? p0Lab[2] : null,
    palette1Rgb: p1Rgb,
    palette1Ratio: p1Ratio,
    palette1L: p1Lab ? p1Lab[0] : null,
    palette1A: p1Lab ? p1Lab[1] : null,
    palette1B: p1Lab ? p1Lab[2] : null,
    markedEntries,
  };
}

export interface CompactColorRecord {
  presence: number;
  p0Rgb: number;
  p0Ratio: number;
  p0L: number;
  p0A: number;
  p0B: number;
  p1Rgb: number;
  p1Ratio: number;
  p1L: number;
  p1A: number;
  p1B: number;
  markedLabs?: ReadonlyArray<LabTuple>;
}

/**
 * Frozen 11-rule color distance evaluator operating directly on materialized records.
 * Returns numeric distance on match, or null on non-match.
 */
export function evaluateColorMatch(
  rec: CompactColorRecord,
  targetRgbPacked: number,
  targetLab: LabTuple,
  requestedAccuracy?: number,
): number | null {
  return evaluateColorMatchScalars(rec.presence, rec.p0Rgb, rec.p0Ratio, rec.p0L, rec.p0A, rec.p0B,
    rec.p1Rgb, rec.p1Ratio, rec.p1L, rec.p1A, rec.p1B, rec.markedLabs, targetRgbPacked, targetLab, requestedAccuracy);
}

export function evaluateColorMatchScalars(
  presence: number, p0Rgb: number, p0Ratio: number, p0L: number, p0A: number, p0B: number,
  p1Rgb: number, p1Ratio: number, p1L: number, p1A: number, p1B: number,
  markedLabs: CompactColorRecord["markedLabs"], targetRgbPacked: number, targetLab: LabTuple, requestedAccuracy?: number,
): number | null {
  const l = targetLab[0], a = targetLab[1], b = targetLab[2];
  const accuracy = clampAccuracy(requestedAccuracy);
  const maxD76 = accuracy + 50;

  if ((presence & PRESENCE_HAS_P0) === 0 || p0Ratio < 25) {
    return null;
  }
  if (p0Rgb === targetRgbPacked || ((presence & PRESENCE_HAS_P1) !== 0 && p1Rgb === targetRgbPacked)) {
    return 0.01;
  }

  const hasP1 = (presence & PRESENCE_HAS_P1) !== 0;

  if (p0Ratio > 33) {
    const d76 = Math.hypot(l - p0L, a - p0A, b - p0B);
    if (d76 < maxD76 && deltaE2000Scalars(l, a, b, p0L, p0A, p0B) < accuracy) {
      return d76;
    }
    if (p0Ratio > 50 && (presence & PRESENCE_P0_IS_WHITE) !== 0 && hasP1 && p1Ratio > 8) {
      const d76p1 = Math.hypot(l - p1L, a - p1A, b - p1B);
      if (d76p1 < maxD76 && deltaE2000Scalars(l, a, b, p1L, p1A, p1B) < accuracy) {
        return d76p1 + 5;
      }
    }
  }

  if (hasP1 && p1Ratio > 33) {
    const d76p1 = Math.hypot(l - p1L, a - p1A, b - p1B);
    if (d76p1 < maxD76 && deltaE2000Scalars(l, a, b, p1L, p1A, p1B) < accuracy) {
      return d76p1;
    }
  }

  if ((presence & PRESENCE_HAS_MARKED) !== 0 && markedLabs) {
    for (const mLab of markedLabs) {
      if (deltaE2000(targetLab, mLab) < 30) {
        return deltaE76(targetLab, mLab);
      }
    }
  }

  return null;
}

export function evaluateGrayscaleMatchScalars(presence: number): boolean {
  return (presence & PRESENCE_IS_GRAYSCALE) !== 0;
}

export const evaluateGrayscaleMatch = evaluateGrayscaleMatchScalars;
