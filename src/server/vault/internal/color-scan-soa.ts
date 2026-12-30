import type Database from "better-sqlite3";
import type { LabTuple, RgbTuple, VaultPaletteEntry } from "../color-core.js";

export const DEFAULT_BOOTSTRAP_CHUNK_SIZE = 8192;

export interface ColorScanRequest {
  requiredRevision: number;
  targetRgb?: RgbTuple;
  accuracy?: number;
  grayscaleOnly?: boolean;
}

export type ColorScanResponse =
  | { ok: true; appliedRev: number; liveBlobCount: number; matchedBlobIds: Int32Array }
  | { ok: false; appliedRev: number; liveBlobCount: number };

export interface ColorCoreOps {
  PRESENCE_HAS_MARKED: number;
  evaluateColorMatchScalars: (
    presence: number,
    p0Rgb: number,
    p0Ratio: number,
    p0L: number,
    p0A: number,
    p0B: number,
    p1Rgb: number,
    p1Ratio: number,
    p1L: number,
    p1A: number,
    p1B: number,
    markedLabs: ReadonlyArray<LabTuple> | undefined,
    targetRgbPacked: number,
    targetLab: LabTuple,
    requestedAccuracy?: number,
  ) => number | null;
  evaluateGrayscaleMatchScalars: (presence: number) => boolean;
  normalizePalettes: (value: unknown) => VaultPaletteEntry[];
  packRgb: (rgb: RgbTuple) => number;
  rgbToLab: (rgb: RgbTuple) => LabTuple;
}

export interface SoABuffers {
  capacity: number;
  count: number;
  slotToBlobId: Int32Array;
  presence: Uint8Array;
  p0Rgb: Uint32Array;
  p0Ratio: Float32Array;
  p0L: Float32Array;
  p0A: Float32Array;
  p0B: Float32Array;
  p1Rgb: Uint32Array;
  p1Ratio: Float32Array;
  p1L: Float32Array;
  p1A: Float32Array;
  p1B: Float32Array;
  markedLabsBySlot: Map<number, LabTuple[]>;
  // Open-addressed hash table (blobId -> slot, load factor <= 0.65)
  htKeys: Int32Array;
  htVals: Int32Array;
}

// Tuple layout from `.raw()`:
// [0: id, 1: palette_presence, 2..6: p0(rgb,ratio,l,a,b), 7..11: p1(rgb,ratio,l,a,b), 12: palettes_json | null]
export type RawBlobColorRow = readonly [
  number,
  number,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  string | null,
];

function nextPow2(n: number): number {
  let p = 16;
  while (p < n) p <<= 1;
  return p;
}

export function createSoA(initialCapacity: number): SoABuffers {
  const cap = Math.max(16, initialCapacity);
  const htSize = nextPow2(Math.ceil(cap / 0.6) + 1);
  const htKeys = new Int32Array(htSize);
  htKeys.fill(-1);
  const htVals = new Int32Array(htSize);
  htVals.fill(-1);
  return {
    capacity: cap,
    count: 0,
    slotToBlobId: new Int32Array(cap),
    presence: new Uint8Array(cap),
    p0Rgb: new Uint32Array(cap),
    p0Ratio: new Float32Array(cap),
    p0L: new Float32Array(cap),
    p0A: new Float32Array(cap),
    p0B: new Float32Array(cap),
    p1Rgb: new Uint32Array(cap),
    p1Ratio: new Float32Array(cap),
    p1L: new Float32Array(cap),
    p1A: new Float32Array(cap),
    p1B: new Float32Array(cap),
    markedLabsBySlot: new Map(),
    htKeys,
    htVals,
  };
}

function htIndex(buf: SoABuffers, blobId: number): number {
  const mask = buf.htKeys.length - 1;
  let idx = (Math.imul(blobId, 2654435761) >>> 0) & mask;
  while (true) {
    const k = buf.htKeys[idx];
    if (k === -1) return -1;
    if (k === blobId) return idx;
    idx = (idx + 1) & mask;
  }
}

function htRebuild(buf: SoABuffers, newHtSize: number): void {
  const htKeys = new Int32Array(newHtSize);
  htKeys.fill(-1);
  const htVals = new Int32Array(newHtSize);
  htVals.fill(-1);
  const mask = newHtSize - 1;
  for (let slot = 0; slot < buf.count; slot++) {
    const blobId = buf.slotToBlobId[slot];
    let idx = (Math.imul(blobId, 2654435761) >>> 0) & mask;
    while (htKeys[idx] !== -1) idx = (idx + 1) & mask;
    htKeys[idx] = blobId;
    htVals[idx] = slot;
  }
  buf.htKeys = htKeys;
  buf.htVals = htVals;
}

function htPut(buf: SoABuffers, blobId: number, slot: number): void {
  if ((buf.count + 1) / buf.htKeys.length > 0.65) {
    htRebuild(buf, buf.htKeys.length * 2);
  }
  const mask = buf.htKeys.length - 1;
  let idx = (Math.imul(blobId, 2654435761) >>> 0) & mask;
  while (buf.htKeys[idx] !== -1 && buf.htKeys[idx] !== blobId) {
    idx = (idx + 1) & mask;
  }
  buf.htKeys[idx] = blobId;
  buf.htVals[idx] = slot;
}

function growSoAIfNeeded(buf: SoABuffers): void {
  if (buf.count < buf.capacity) return;
  const nextCap = buf.capacity * 2;
  const growI32 = (a: Int32Array) => {
    const b = new Int32Array(nextCap);
    b.set(a);
    return b;
  };
  const growU32 = (a: Uint32Array) => {
    const b = new Uint32Array(nextCap);
    b.set(a);
    return b;
  };
  const growU8 = (a: Uint8Array) => {
    const b = new Uint8Array(nextCap);
    b.set(a);
    return b;
  };
  const growF32 = (a: Float32Array) => {
    const b = new Float32Array(nextCap);
    b.set(a);
    return b;
  };
  buf.slotToBlobId = growI32(buf.slotToBlobId);
  buf.presence = growU8(buf.presence);
  buf.p0Rgb = growU32(buf.p0Rgb);
  buf.p0Ratio = growF32(buf.p0Ratio);
  buf.p0L = growF32(buf.p0L);
  buf.p0A = growF32(buf.p0A);
  buf.p0B = growF32(buf.p0B);
  buf.p1Rgb = growU32(buf.p1Rgb);
  buf.p1Ratio = growF32(buf.p1Ratio);
  buf.p1L = growF32(buf.p1L);
  buf.p1A = growF32(buf.p1A);
  buf.p1B = growF32(buf.p1B);
  buf.capacity = nextCap;
}

function extractMarkedLabsRaw(
  presence: number,
  palettesJson: string | null,
  core: ColorCoreOps,
): LabTuple[] | undefined {
  if ((presence & core.PRESENCE_HAS_MARKED) === 0 || palettesJson === null) return undefined;
  try {
    const palettes = core.normalizePalettes(JSON.parse(palettesJson));
    const labs: LabTuple[] = [];
    for (const p of palettes) {
      if (p.marked) labs.push(core.rgbToLab(p.color));
    }
    return labs.length > 0 ? labs : undefined;
  } catch {
    return undefined;
  }
}

export function upsertRawRowIntoSoA(buf: SoABuffers, row: RawBlobColorRow, core: ColorCoreOps): void {
  const blobId = row[0];
  const presence = row[1] ?? 0;
  const index = htIndex(buf, blobId);
  let slot = index < 0 ? -1 : buf.htVals[index];
  if (slot === -1) {
    growSoAIfNeeded(buf);
    slot = buf.count;
    buf.count += 1;
    buf.slotToBlobId[slot] = blobId;
    htPut(buf, blobId, slot);
  }
  buf.presence[slot] = presence;
  buf.p0Rgb[slot] = row[2] ?? 0;
  buf.p0Ratio[slot] = row[3] ?? 0;
  buf.p0L[slot] = row[4] ?? 0;
  buf.p0A[slot] = row[5] ?? 0;
  buf.p0B[slot] = row[6] ?? 0;
  buf.p1Rgb[slot] = row[7] ?? 0;
  buf.p1Ratio[slot] = row[8] ?? 0;
  buf.p1L[slot] = row[9] ?? 0;
  buf.p1A[slot] = row[10] ?? 0;
  buf.p1B[slot] = row[11] ?? 0;
  const marked = extractMarkedLabsRaw(presence, row[12], core);
  if (marked) {
    buf.markedLabsBySlot.set(slot, marked);
  } else {
    buf.markedLabsBySlot.delete(slot);
  }
}

export function removeFromSoA(buf: SoABuffers, blobId: number): void {
  let hole = htIndex(buf, blobId);
  if (hole === -1) return;
  const slot = buf.htVals[hole];
  const mask = buf.htKeys.length - 1;
  // Move a key back only if its probe sequence crosses the hole (including wraparound).
  for (let i = (hole + 1) & mask; buf.htKeys[i] !== -1; i = (i + 1) & mask) {
    const home = Math.imul(buf.htKeys[i], 2654435761) & mask;
    if (((hole - home) & mask) >= ((i - home) & mask)) continue;
    buf.htKeys[hole] = buf.htKeys[i];
    buf.htVals[hole] = buf.htVals[i];
    hole = i;
  }
  buf.htKeys[hole] = -1;
  buf.htVals[hole] = -1;
  const lastSlot = buf.count - 1;
  if (slot !== lastSlot) {
    const movedBlobId = buf.slotToBlobId[lastSlot];
    buf.htVals[htIndex(buf, movedBlobId)] = slot;
    buf.slotToBlobId[slot] = movedBlobId;
    buf.presence[slot] = buf.presence[lastSlot];
    buf.p0Rgb[slot] = buf.p0Rgb[lastSlot];
    buf.p0Ratio[slot] = buf.p0Ratio[lastSlot];
    buf.p0L[slot] = buf.p0L[lastSlot];
    buf.p0A[slot] = buf.p0A[lastSlot];
    buf.p0B[slot] = buf.p0B[lastSlot];
    buf.p1Rgb[slot] = buf.p1Rgb[lastSlot];
    buf.p1Ratio[slot] = buf.p1Ratio[lastSlot];
    buf.p1L[slot] = buf.p1L[lastSlot];
    buf.p1A[slot] = buf.p1A[lastSlot];
    buf.p1B[slot] = buf.p1B[lastSlot];
    const lastMarked = buf.markedLabsBySlot.get(lastSlot);
    if (lastMarked) {
      buf.markedLabsBySlot.set(slot, lastMarked);
      buf.markedLabsBySlot.delete(lastSlot);
    } else {
      buf.markedLabsBySlot.delete(slot);
    }
  } else {
    buf.markedLabsBySlot.delete(slot);
  }
  buf.count -= 1;
}

export function estimateLiveBlobCapacity(db: Database.Database): number {
  try {
    const statsRow = db.prepare("SELECT blobs AS c FROM library_stats WHERE id = 1 AND ready = 1").get() as
      | { c: number }
      | undefined;
    if (statsRow && Number.isFinite(statsRow.c) && statsRow.c >= 0) {
      return statsRow.c;
    }
  } catch {
    // Minimal test schemas may omit library_stats.
  }
  // Separate single-aggregate queries so SQLite uses O(log N) B-tree boundary seeks instead of a full scan.
  const maxRow = db.prepare("SELECT MAX(id) AS c FROM blobs").get() as { c: number | null };
  if (maxRow.c === null || !Number.isFinite(maxRow.c)) return 0;
  const minRow = db.prepare("SELECT MIN(id) AS c FROM blobs").get() as { c: number | null };
  const minId = minRow.c !== null && Number.isFinite(minRow.c) ? minRow.c : 1;
  return Math.min(65_536, Math.max(0, maxRow.c - minId + 1));
}

export function buildBootstrapChunkSql(presenceHasMarked: number): string {
  return `SELECT id, palette_presence,
                 palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                 palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                 CASE WHEN (palette_presence & ${presenceHasMarked}) != 0 THEN palettes_json ELSE NULL END
          FROM blobs
          WHERE id > ? AND +gc_state = 'live'
          ORDER BY id ASC
          LIMIT ?`;
}

export function buildFullBootstrapSql(presenceHasMarked: number): string {
  return `SELECT id, palette_presence,
                 palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                 palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                 CASE WHEN (palette_presence & ${presenceHasMarked}) != 0 THEN palettes_json ELSE NULL END
          FROM blobs
          WHERE gc_state = 'live'`;
}

export function buildIncrementalLiveSql(presenceHasMarked: number): string {
  return `SELECT id, palette_presence,
                 palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                 palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                 CASE WHEN (palette_presence & ${presenceHasMarked}) != 0 THEN palettes_json ELSE NULL END
          FROM blobs
          WHERE gc_state = 'live' AND color_updated_rev > ? AND color_updated_rev <= ?`;
}

export function syncIncrementalOnDb(
  db: Database.Database,
  buf: SoABuffers,
  appliedRev: number,
  core: ColorCoreOps,
  shouldAbort?: () => boolean,
): number {
  let currentRev = appliedRev;
  if (currentRev < 0) return currentRev;

  const revStmt = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'");
  const tombStmt = db
    .prepare("SELECT DISTINCT blob_id FROM blob_color_tombstones WHERE rev > ? AND rev <= ?")
    .pluck();
  const liveStmt = db.prepare(buildIncrementalLiveSql(core.PRESENCE_HAS_MARKED)).raw();

  while (!shouldAbort?.()) {
    let targetRev = currentRev;
    let tombstones: number[] = [];
    let liveUpdates: RawBlobColorRow[] = [];

    const tx = db.transaction(() => {
      const revRow = revStmt.get() as { value: string | number };
      targetRev = Number(revRow.value);
      if (targetRev <= currentRev) return;
      tombstones = tombStmt.all(currentRev, targetRev) as number[];
      liveUpdates = liveStmt.all(currentRev, targetRev) as RawBlobColorRow[];
    });
    tx();

    if (targetRev <= currentRev || shouldAbort?.()) break;

    // CRITICAL ORDER: Tombstone deletes FIRST, THEN live upserts (resurrected blobs stay LIVE!)
    for (let i = 0; i < tombstones.length; i++) {
      removeFromSoA(buf, tombstones[i]);
    }
    for (let i = 0; i < liveUpdates.length; i++) {
      upsertRawRowIntoSoA(buf, liveUpdates[i], core);
    }

    currentRev = targetRev;
  }

  return currentRev;
}

export function scanSoABuffers(
  buf: SoABuffers,
  req: ColorScanRequest,
  core: ColorCoreOps,
  shouldAbort?: () => boolean,
): Int32Array | null {
  const initialCap = Math.min(Math.max(256, buf.count >> 3), 65_536);
  let out = new Int32Array(initialCap);
  let hitCount = 0;

  const pushHit = (blobId: number) => {
    if (hitCount >= out.length) {
      const grown = new Int32Array(out.length * 2);
      grown.set(out);
      out = grown;
    }
    out[hitCount++] = blobId;
  };

  if (req.grayscaleOnly) {
    for (let i = 0; i < buf.count; i++) {
      if ((i & 4095) === 0 && shouldAbort?.()) return null;
      if (core.evaluateGrayscaleMatchScalars(buf.presence[i])) {
        pushHit(buf.slotToBlobId[i]);
      }
    }
  } else if (req.targetRgb) {
    const packed = core.packRgb(req.targetRgb);
    const targetLab = core.rgbToLab(req.targetRgb);
    for (let i = 0; i < buf.count; i++) {
      if ((i & 4095) === 0 && shouldAbort?.()) return null;
      if (
        core.evaluateColorMatchScalars(
          buf.presence[i],
          buf.p0Rgb[i],
          buf.p0Ratio[i],
          buf.p0L[i],
          buf.p0A[i],
          buf.p0B[i],
          buf.p1Rgb[i],
          buf.p1Ratio[i],
          buf.p1L[i],
          buf.p1A[i],
          buf.p1B[i],
          buf.markedLabsBySlot.get(i),
          packed,
          targetLab,
          req.accuracy,
        ) !== null
      ) {
        pushHit(buf.slotToBlobId[i]);
      }
    }
  }

  return out.slice(0, hitCount);
}
