import Database from "better-sqlite3";
import {
  evaluateColorMatchScalars,
  evaluateGrayscaleMatchScalars,
  normalizePalettes,
  packRgb,
  PRESENCE_HAS_MARKED,
  rgbToLab,
  type LabTuple,
  type RgbTuple,
} from "../color-core.js";
import type { DbConnectionRegistry } from "./db-registry.js";
import type { VaultWriterGateway } from "./writer-gateway.js";

export interface ColorScanRequest {
  requiredRevision: number;
  targetRgb?: RgbTuple;
  accuracy?: number;
  grayscaleOnly?: boolean;
}

export type ColorScanResponse =
  | { ok: true; appliedRev: number; liveBlobCount: number; matchedBlobIds: Int32Array }
  | { ok: false; appliedRev: number; liveBlobCount: number };

interface SoABuffers {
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

interface BlobColorRow {
  id: number;
  palette_presence: number;
  palette0_rgb: number | null;
  palette0_ratio: number | null;
  palette0_l: number | null;
  palette0_a: number | null;
  palette0_b: number | null;
  palette1_rgb: number | null;
  palette1_ratio: number | null;
  palette1_l: number | null;
  palette1_a: number | null;
  palette1_b: number | null;
  palettes_json: string;
}

function nextPow2(n: number): number {
  let p = 16;
  while (p < n) p <<= 1;
  return p;
}

function createSoA(initialCapacity: number): SoABuffers {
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

function extractMarkedLabs(row: BlobColorRow): LabTuple[] | undefined {
  if ((row.palette_presence & PRESENCE_HAS_MARKED) === 0) return undefined;
  try {
    const palettes = normalizePalettes(JSON.parse(row.palettes_json));
    const labs: LabTuple[] = [];
    for (const p of palettes) {
      if (p.marked) labs.push(rgbToLab(p.color));
    }
    return labs.length > 0 ? labs : undefined;
  } catch {
    return undefined;
  }
}

function upsertIntoSoA(buf: SoABuffers, row: BlobColorRow): void {
  const index = htIndex(buf, row.id);
  let slot = index < 0 ? -1 : buf.htVals[index];
  if (slot === -1) {
    growSoAIfNeeded(buf);
    slot = buf.count;
    buf.count += 1;
    buf.slotToBlobId[slot] = row.id;
    htPut(buf, row.id, slot);
  }
  buf.presence[slot] = row.palette_presence;
  buf.p0Rgb[slot] = row.palette0_rgb ?? 0;
  buf.p0Ratio[slot] = row.palette0_ratio ?? 0;
  buf.p0L[slot] = row.palette0_l ?? 0;
  buf.p0A[slot] = row.palette0_a ?? 0;
  buf.p0B[slot] = row.palette0_b ?? 0;
  buf.p1Rgb[slot] = row.palette1_rgb ?? 0;
  buf.p1Ratio[slot] = row.palette1_ratio ?? 0;
  buf.p1L[slot] = row.palette1_l ?? 0;
  buf.p1A[slot] = row.palette1_a ?? 0;
  buf.p1B[slot] = row.palette1_b ?? 0;
  const marked = extractMarkedLabs(row);
  if (marked) {
    buf.markedLabsBySlot.set(slot, marked);
  } else {
    buf.markedLabsBySlot.delete(slot);
  }
}

function removeFromSoA(buf: SoABuffers, blobId: number): void {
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

/**
 * S3 ColorScanEngine:
 * - Dense typed-array SoA (~24 MB steady state at 500k blobs, ~52 MB cold-swap peak).
 * - On-demand bootstrap with an atomic buffer swap.
 * - Single-snapshot O(Δ) incremental sync applying TOMBSTONE DELETIONS FIRST, THEN LIVE UPSERTS
 *   (so a blob deleted at rev 11 and resurrected at rev 12 stays LIVE — zero false drops!).
 * - Registers its readonly SQLite handle with DbConnectionRegistry for deterministic stopAllDbClientsAndJoin().
 */
export class ColorScanEngine {
  private db: Database.Database | null = null;
  private unregisterClient: (() => void) | null = null;
  private buffers: SoABuffers = createSoA(64);
  private appliedRev = -1;
  private warming = false;
  private revWaiters: Array<{ targetRev: number; resolve: () => void }> = [];

  constructor(
    readonly dbPath: string,
    private readonly registry: DbConnectionRegistry,
  ) {
    this.db = new Database(dbPath, { readonly: true });
    this.db.pragma("busy_timeout = 5000");
    this.unregisterClient = this.registry.register({
      id: `color-scan:${dbPath}`,
      kind: "color-worker",
      stopAndJoin: async () => {
        this.close();
      },
    });
  }

  getAppliedRev(): number {
    return this.appliedRev;
  }

  getLiveBlobCount(): number {
    return this.buffers.count;
  }

  countLiveBlobsInDb(): number {
    if (!this.db) return 0;
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM blobs WHERE gc_state = 'live'").get() as { c: number };
    return row.c;
  }

  /** Build on the first color query, yielding between keyset chunks. */
  async coldBootstrapAsync(chunkSize = 256): Promise<number> {
    if (!this.db) return -1;
    if (this.warming) return this.appliedRev;
    this.warming = true;
    try {
      const revRow = this.db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
      const baselineRev = Number(revRow.value);
      const initialCap = Math.max(64, this.countLiveBlobsInDb() + 16);
      const nextBuf = createSoA(initialCap);
      const stmt = this.db.prepare(
        `SELECT id, palette_presence,
                palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                palettes_json
         FROM blobs
         WHERE id > ? AND +gc_state = 'live'
         ORDER BY id ASC
         LIMIT ?`,
      );
      let cursorId = 0;
      while (this.db) {
        const rows = stmt.all(cursorId, chunkSize) as BlobColorRow[];
        if (rows.length === 0) break;
        for (const row of rows) {
          upsertIntoSoA(nextBuf, row);
          cursorId = row.id;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!this.db) return -1;
      this.buffers = nextBuf;
      this.appliedRev = baselineRev;
      this.warming = false;
      this.notifyWaiters();
      return this.appliedRev;
    } finally {
      this.warming = false;
    }
  }

  /**
   * Explicit single-snapshot rebuild for callers that require a synchronous refresh.
   */
  coldBootstrap(): number {
    if (!this.db) throw new Error("ColorScanEngine is closed");
    let targetRev = 0;
    let nextBuf: SoABuffers;

    const tx = this.db.transaction(() => {
      const revRow = this.db!.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as {
        value: string;
      };
      targetRev = Number(revRow.value);
      const countRow = this.db!.prepare("SELECT COUNT(*) AS c FROM blobs WHERE gc_state = 'live'").get() as {
        c: number;
      };
      nextBuf = createSoA(Math.max(64, countRow.c + 16));
      const stmt = this.db!.prepare(
        `SELECT id, palette_presence,
                palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                palettes_json
         FROM blobs
         WHERE gc_state = 'live'`,
      );
      for (const row of stmt.iterate() as IterableIterator<BlobColorRow>) {
        upsertIntoSoA(nextBuf, row);
      }
    });
    tx();

    // Atomic buffer swap
    this.buffers = nextBuf!;
    this.appliedRev = targetRev;
    this.notifyWaiters();

    // Re-check immediately in case Writer advanced color_revision during cold bootstrap
    this.syncIncremental();
    return this.appliedRev;
  }

  /**
   * Single-snapshot O(Δ) incremental sync:
   * 1. Opens ONE BEGIN read snapshot -> reads targetRev = meta.color_revision.
   * 2. Applies TOMBSTONE DELETIONS FIRST (rev > appliedRev AND rev <= targetRev).
   * 3. Applies LIVE UPSERTS SECOND (gc_state='live' AND color_updated_rev > appliedRev AND color_updated_rev <= targetRev).
   * 4. Closes snapshot -> publishes appliedRev = targetRev -> loops if newer revision committed concurrently.
   */
  syncIncremental(): number {
    if (!this.db || this.warming) return this.appliedRev;
    if (this.appliedRev < 0) return this.appliedRev;

    while (this.db) {
      let targetRev = this.appliedRev;
      let tombstones: Array<{ blob_id: number }> = [];
      let liveUpdates: BlobColorRow[] = [];

      const tx = this.db.transaction(() => {
        const revRow = this.db!.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as {
          value: string;
        };
        targetRev = Number(revRow.value);
        if (targetRev <= this.appliedRev) return;

        tombstones = this.db!
          .prepare("SELECT DISTINCT blob_id FROM blob_color_tombstones WHERE rev > ? AND rev <= ?")
          .all(this.appliedRev, targetRev) as Array<{ blob_id: number }>;

        liveUpdates = this.db!
          .prepare(
            `SELECT id, palette_presence,
                    palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                    palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                    palettes_json
             FROM blobs
             WHERE gc_state = 'live' AND color_updated_rev > ? AND color_updated_rev <= ?`,
          )
          .all(this.appliedRev, targetRev) as BlobColorRow[];
      });
      tx();

      if (targetRev <= this.appliedRev) break;

      // CRITICAL ORDER: Tombstone deletes FIRST, THEN live upserts (resurrected blobs stay LIVE!)
      for (const t of tombstones) {
        removeFromSoA(this.buffers, t.blob_id);
      }
      for (const row of liveUpdates) {
        upsertIntoSoA(this.buffers, row);
      }

      this.appliedRev = targetRev;
      this.notifyWaiters();
    }

    return this.appliedRev;
  }

  /**
   * P2 tombstone pruning watermark (prevents unbounded growth of blob_color_tombstones).
   */
  async pruneTombstones(writer: VaultWriterGateway): Promise<number> {
    if (this.warming || !this.db) return 0;
    // Before bootstrap there is no earlier snapshot to catch up from.
    const safeWatermark = this.appliedRev < 0
      ? Number(this.db.prepare("SELECT value FROM meta WHERE key='color_revision'").pluck().get())
      : this.syncIncremental();
    if (safeWatermark <= 0) return 0;
    return writer.execute(
      (db) => db.prepare("DELETE FROM blob_color_tombstones WHERE rev <= ?").run(safeWatermark).changes,
      { priority: "P2", label: "prune-color-tombstones" },
    );
  }

  async waitForRevision(targetRev: number, timeoutMs = 50): Promise<boolean> {
    if (this.appliedRev >= targetRev) return true;
    if (this.appliedRev < 0 && !this.warming) void this.coldBootstrapAsync().catch(() => undefined);
    if (this.appliedRev >= 0) this.syncIncremental();
    if (this.appliedRev >= targetRev) return true;

    return new Promise<boolean>((resolve) => {
      const entry = {
        targetRev,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.revWaiters.indexOf(entry);
        if (idx >= 0) this.revWaiters.splice(idx, 1);
        if (this.appliedRev >= 0) this.syncIncremental();
        resolve(this.appliedRev >= targetRev);
      }, timeoutMs);
      this.revWaiters.push(entry);
    });
  }

  private notifyWaiters(): void {
    const remaining: typeof this.revWaiters = [];
    for (const w of this.revWaiters) {
      if (this.appliedRev >= w.targetRev) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    this.revWaiters = remaining;
  }

  scan(req: ColorScanRequest): ColorScanResponse {
    if (this.appliedRev < req.requiredRevision) {
      this.syncIncremental();
    }
    if (this.appliedRev !== req.requiredRevision) {
      return { ok: false, appliedRev: this.appliedRev, liveBlobCount: this.buffers.count };
    }

    const buf = this.buffers;
    const hits: number[] = [];

    if (req.grayscaleOnly) {
      for (let i = 0; i < buf.count; i++) {
        if (evaluateGrayscaleMatchScalars(buf.presence[i])) {
          hits.push(buf.slotToBlobId[i]);
        }
      }
    } else if (req.targetRgb) {
      const packed = packRgb(req.targetRgb);
      const targetLab = rgbToLab(req.targetRgb);
      for (let i = 0; i < buf.count; i++) {
        if (evaluateColorMatchScalars(
          buf.presence[i], buf.p0Rgb[i], buf.p0Ratio[i], buf.p0L[i], buf.p0A[i], buf.p0B[i],
          buf.p1Rgb[i], buf.p1Ratio[i], buf.p1L[i], buf.p1A[i], buf.p1B[i],
          buf.markedLabsBySlot.get(i), packed, targetLab, req.accuracy,
        ) !== null) {
          hits.push(buf.slotToBlobId[i]);
        }
      }
    }

    return {
      ok: true,
      appliedRev: this.appliedRev,
      liveBlobCount: buf.count,
      matchedBlobIds: Int32Array.from(hits),
    };
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } finally {
        this.db = null;
      }
    }
    if (this.unregisterClient) {
      this.unregisterClient();
      this.unregisterClient = null;
    }
  }
}
