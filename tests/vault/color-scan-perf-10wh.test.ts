import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  evaluateColorMatchScalars,
  evaluateGrayscaleMatchScalars,
  materializePalette,
  normalizePalettes,
  packRgb,
  PRESENCE_HAS_MARKED,
  rgbToLab,
  type LabTuple,
  type RgbTuple,
} from "../../src/server/vault/color-core.js";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import { buildBootstrapChunkSql } from "../../src/server/vault/internal/color-scan-soa.js";
import { ColorScanEngine } from "../../src/server/vault/internal/color-scan-worker.js";
import { DbConnectionRegistry } from "../../src/server/vault/internal/db-registry.js";
import { VaultReadPool, type VaultSearchQuery } from "../../src/server/vault/internal/read-pool.js";
import { initLibrarySchema, LIBRARY_DDL_SQL } from "../../src/server/vault/internal/schema.js";

const EAGLE_DB_PATH = "G:\\05_Libraries\\Eagle.vault\\library.db";
const BLOB_COUNT_200K = 200_000;
const EXPECTED_MARKED = 1_000;
const EXPECTED_NARROW = 6_000;
const EXPECTED_WIDE = 110_000;
const NARROW_RGB: RgbTuple = [220, 25, 35];
const MARKED_RGB: RgbTuple = [15, 210, 90];
const PAGE_LIMIT = 50;
const TOTAL_PAGES = 10;

const perTestTempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  perTestTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (perTestTempDirs.length > 0) {
    rmSync(perTestTempDirs.pop()!, { recursive: true, force: true });
  }
});

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function roundMs(value: number): number {
  return Number(value.toFixed(2));
}

function httpGetHealth(port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        agent: false,
      },
      (res) => {
        res.resume();
        res.once("end", () => {
          resolve(performance.now() - t0);
        });
      },
    );
    req.once("error", reject);
    req.end();
  });
}

async function withHealthProbe<T>(fn: () => Promise<T>): Promise<{
  result: T;
  eldMaxMs: number;
  eldP99Ms: number;
  healthCount: number;
  healthP99Ms: number;
  healthMaxMs: number;
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Expected ephemeral TCP address");
  }

  const latencies: number[] = [];
  const inFlight = new Set<Promise<void>>();
  let stopped = false;
  const eld = monitorEventLoopDelay({ resolution: 1 });
  eld.enable();

  const timer = setInterval(() => {
    if (stopped || inFlight.size >= 4) return;
    const p = httpGetHealth(addr.port)
      .then((ms) => {
        latencies.push(ms);
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  }, 5);

  try {
    const result = await fn();
    stopped = true;
    clearInterval(timer);
    await Promise.allSettled([...inFlight]);
    eld.disable();
    const sortedLat = [...latencies].sort((a, b) => a - b);
    return {
      result,
      eldMaxMs: roundMs(eld.max / 1e6),
      eldP99Ms: roundMs(eld.percentile(99) / 1e6),
      healthCount: sortedLat.length,
      healthP99Ms: roundMs(percentile(sortedLat, 99)),
      healthMaxMs: roundMs(sortedLat.length > 0 ? sortedLat[sortedLat.length - 1] : 0),
    };
  } finally {
    stopped = true;
    clearInterval(timer);
    eld.disable();
    await Promise.allSettled([...inFlight]);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface LegacyBlobColorRow {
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

interface LegacySoA {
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
}

/** Reproduces origin/main main-thread COUNT(*) + 256-row full-JSON bootstrap + synchronous scan. */
async function legacyBootstrapAndScan(dbPath: string): Promise<{
  countMs: number;
  bootstrapMs: number;
  narrowScanMs: number;
  wideScanMs: number;
  narrowIds: Int32Array;
  wideIds: Int32Array;
  liveBlobCount: number;
}> {
  const db = new Database(dbPath, { readonly: true });
  db.pragma("busy_timeout = 5000");
  try {
    const tBoot0 = performance.now();
    const tCount0 = performance.now();
    const liveRow = db.prepare("SELECT COUNT(*) AS c FROM blobs WHERE gc_state = 'live'").get() as { c: number };
    const countMs = performance.now() - tCount0;

    const cap = Math.max(64, liveRow.c + 16);
    const buf: LegacySoA = {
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
    };

    const stmt = db.prepare(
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
    while (true) {
      const rows = stmt.all(cursorId, 256) as LegacyBlobColorRow[];
      if (rows.length === 0) break;
      for (const row of rows) {
        const slot = buf.count++;
        buf.slotToBlobId[slot] = row.id;
        buf.presence[slot] = row.palette_presence ?? 0;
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
        if ((row.palette_presence & PRESENCE_HAS_MARKED) !== 0 && row.palettes_json) {
          const parsed = normalizePalettes(JSON.parse(row.palettes_json));
          const labs: LabTuple[] = [];
          for (const p of parsed) {
            if (p.marked) labs.push(rgbToLab(p.color));
          }
          if (labs.length > 0) buf.markedLabsBySlot.set(slot, labs);
        }
        cursorId = row.id;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const bootstrapMs = performance.now() - tBoot0;

    const tNarrow0 = performance.now();
    const packed = packRgb(NARROW_RGB);
    const targetLab = rgbToLab(NARROW_RGB);
    const narrowHits: number[] = [];
    for (let i = 0; i < buf.count; i++) {
      if (
        evaluateColorMatchScalars(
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
          20,
        ) !== null
      ) {
        narrowHits.push(buf.slotToBlobId[i]);
      }
    }
    const narrowIds = Int32Array.from(narrowHits);
    const narrowScanMs = performance.now() - tNarrow0;

    const tWide0 = performance.now();
    const wideHits: number[] = [];
    for (let i = 0; i < buf.count; i++) {
      if (evaluateGrayscaleMatchScalars(buf.presence[i])) {
        wideHits.push(buf.slotToBlobId[i]);
      }
    }
    const wideIds = Int32Array.from(wideHits);
    const wideScanMs = performance.now() - tWide0;

    return {
      countMs: roundMs(countMs),
      bootstrapMs: roundMs(bootstrapMs),
      narrowScanMs: roundMs(narrowScanMs),
      wideScanMs: roundMs(wideScanMs),
      narrowIds,
      wideIds,
      liveBlobCount: buf.count,
    };
  } finally {
    db.close();
  }
}

/** Reproduces origin/main uncached per-page pagination (DELETE + 1-by-1 INSERT or new Set every page). */
function legacyUncachedPaginate(
  dbPath: string,
  matchedBlobIds: Int32Array,
  wideHit: boolean,
): { uids: string[]; pageTimesMs: number[] } {
  const db = new Database(dbPath, { readonly: true });
  db.pragma("busy_timeout = 5000");
  db.exec("CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY)");
  let wideSet: Set<number> | undefined;
  db.function("color_hit", (id: unknown) => Number(wideSet?.has(Number(id))));

  try {
    const uids: string[] = [];
    const pageTimesMs: number[] = [];
    let cursor: { mod: number; rowid: number } | null = null;
    const ins = db.prepare("INSERT OR IGNORE INTO _color_hits (blob_id) VALUES (?)");

    for (let page = 0; page < TOTAL_PAGES; page++) {
      const t0 = performance.now();
      const tx = db.transaction(() => {
        const where = ["a.is_deleted = 0"];
        const params: unknown[] = [];
        if (!wideHit) {
          db.exec("DELETE FROM _color_hits");
          for (let i = 0; i < matchedBlobIds.length; i++) {
            ins.run(matchedBlobIds[i]);
          }
          where.push("a.blob_id IN (SELECT blob_id FROM _color_hits)");
        } else {
          wideSet = new Set(matchedBlobIds);
          where.push("color_hit(a.blob_id)");
        }
        if (cursor) {
          where.push("(a.modification_time < ? OR (a.modification_time = ? AND a.rowid_pk < ?))");
          params.push(cursor.mod, cursor.mod, cursor.rowid);
        }
        params.push(PAGE_LIMIT + 1);
        const rows = db
          .prepare(
            `SELECT a.rowid_pk, a.uid, a.modification_time
             FROM assets a
             JOIN blobs b ON b.id = a.blob_id
             WHERE ${where.join(" AND ")}
             ORDER BY a.modification_time DESC, a.rowid_pk DESC
             LIMIT ?`,
          )
          .all(...params) as Array<{ rowid_pk: number; uid: string; modification_time: number }>;
        return rows;
      });

      const fetched = tx();
      wideSet = undefined;
      if (!wideHit) db.exec("DELETE FROM _color_hits");
      pageTimesMs.push(roundMs(performance.now() - t0));

      const slice = fetched.slice(0, PAGE_LIMIT);
      for (const row of slice) uids.push(row.uid);
      if (fetched.length <= PAGE_LIMIT || slice.length === 0) break;
      const last = slice[slice.length - 1];
      cursor = { mod: last.modification_time, rowid: last.rowid_pk };
    }
    return { uids, pageTimesMs };
  } finally {
    wideSet = undefined;
    db.close();
  }
}

async function paginateWithPool(
  pool: VaultReadPool,
  query: VaultSearchQuery,
  pages = TOTAL_PAGES,
): Promise<{ uids: string[]; pageTimesMs: number[]; mods: number[]; rowids: number[] }> {
  const uids: string[] = [];
  const pageTimesMs: number[] = [];
  const mods: number[] = [];
  const rowids: number[] = [];
  let cursor: string | null | undefined = null;

  for (let i = 0; i < pages; i++) {
    const t0 = performance.now();
    const res = await pool.searchAssets({ ...query, cursor, limit: PAGE_LIMIT });
    pageTimesMs.push(roundMs(performance.now() - t0));
    for (const item of res.items) {
      uids.push(item.uid);
      mods.push(item.modification_time);
      rowids.push(item.rowid_pk);
    }
    cursor = res.nextCursor;
    if (!cursor) break;
  }

  return { uids, pageTimesMs, mods, rowids };
}

function seedSyntheticVaultDb(dbPath: string, totalBlobs: number): void {
  const db = new Database(dbPath);
  try {
    initLibrarySchema(db);
    db.pragma("synchronous = OFF");

    const markedTemplate = materializePalette([
      { color: [30, 40, 160], ratio: 60 },
      { color: [MARKED_RGB[0], MARKED_RGB[1], MARKED_RGB[2]], ratio: 12, marked: true },
      { color: [40, 50, 90], ratio: 10 },
      { color: [50, 60, 100], ratio: 8 },
      { color: [60, 70, 110], ratio: 5 },
      { color: [70, 80, 120], ratio: 5 },
    ]);
    const narrowTemplate = materializePalette([
      { color: [NARROW_RGB[0], NARROW_RGB[1], NARROW_RGB[2]], ratio: 65 },
      { color: [40, 40, 80], ratio: 15 },
      { color: [10, 20, 30], ratio: 10 },
      { color: [15, 25, 35], ratio: 5 },
      { color: [20, 30, 40], ratio: 3 },
      { color: [25, 35, 45], ratio: 2 },
    ]);
    const wideTemplate = materializePalette([
      { color: [120, 120, 120], ratio: 60 },
      { color: [180, 180, 180], ratio: 20 },
      { color: [60, 60, 60], ratio: 10 },
      { color: [210, 210, 210], ratio: 5 },
      { color: [90, 90, 90], ratio: 3 },
      { color: [150, 150, 150], ratio: 2 },
    ]);
    const neutralTemplate = materializePalette([
      { color: [35, 70, 185], ratio: 62 },
      { color: [50, 90, 150], ratio: 14 },
      { color: [20, 40, 90], ratio: 10 },
      { color: [30, 50, 100], ratio: 6 },
      { color: [40, 60, 110], ratio: 4 },
      { color: [45, 65, 120], ratio: 4 },
    ]);

    const insBlob = db.prepare(`
      INSERT INTO blobs (
        id, content_hash, size, palette_version, color_updated_rev,
        palettes_json, palette_primary_css, palette_presence,
        palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
        palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
        created_seq, gc_state, created_at
      ) VALUES (?, ?, 1024, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'live', 0)
    `);
    const insAsset = db.prepare(`
      INSERT INTO assets (
        rowid_pk, uid, blob_id, name, name_norm, ext, media_type,
        size, width, height, btime, mtime, modification_time, random_key, is_deleted, created_at
      ) VALUES (?, ?, ?, ?, ?, 'png', 'image', 1024, 800, 600, 0, ?, ?, ?, 0, 0)
    `);

    const seedTx = db.transaction(() => {
      for (let i = 0; i < totalBlobs; i++) {
        const id = i + 1;
        const bucket = i % 200;
        const tpl =
          bucket === 0
            ? markedTemplate
            : bucket <= 6
              ? narrowTemplate
              : bucket <= 116
                ? wideTemplate
                : neutralTemplate;
        const hash = id.toString(16).padStart(64, "0");
        insBlob.run(
          id,
          hash,
          tpl.palettesJson,
          tpl.palettePrimaryCss,
          tpl.palettePresence,
          tpl.palette0Rgb,
          tpl.palette0Ratio,
          tpl.palette0L,
          tpl.palette0A,
          tpl.palette0B,
          tpl.palette1Rgb,
          tpl.palette1Ratio,
          tpl.palette1L,
          tpl.palette1A,
          tpl.palette1B,
        );
        const modTime = 1_700_000_000 + (totalBlobs - i);
        insAsset.run(id, `u${id}`, id, `img_${id}`, `img_${id}`, modTime, modTime, id);
      }
    });
    seedTx();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("synchronous = NORMAL");
  } finally {
    db.close();
  }
}

describe("10WH PR3 ColorScanEngine worker offload, event loop & pagination cache", () => {
  let root200k = "";
  let dbPath200k = "";

  beforeAll(() => {
    root200k = mkdtempSync(join(tmpdir(), "vault-10wh-200k-"));
    dbPath200k = join(root200k, "library.db");
    seedSyntheticVaultDb(dbPath200k, BLOB_COUNT_200K);
  }, 120_000);

  afterAll(() => {
    if (root200k) rmSync(root200k, { recursive: true, force: true });
  });

  it("benchmarks 200K synthetic Vault before vs after with exact parity and fast cached pagination", async () => {
    // --- BEFORE (origin/main baseline) ---
    const beforeBoot = await withHealthProbe(() => legacyBootstrapAndScan(dbPath200k));
    expect(beforeBoot.result.liveBlobCount).toBe(BLOB_COUNT_200K);
    expect(beforeBoot.result.narrowIds.length).toBe(EXPECTED_NARROW);
    expect(beforeBoot.result.wideIds.length).toBe(EXPECTED_WIDE);

    const beforeNarrowPages = legacyUncachedPaginate(dbPath200k, beforeBoot.result.narrowIds, false);
    const beforeWidePages = legacyUncachedPaginate(dbPath200k, beforeBoot.result.wideIds, true);

    // --- AFTER (off-thread ColorScanEngine + subprocess VaultReadPool) ---
    const registry = new DbConnectionRegistry();
    const engine = new ColorScanEngine(dbPath200k, registry);
    const pool = new VaultReadPool(dbPath200k, root200k, registry, engine, () => 0, {
      poolSize: 2,
      inlineReads: false,
    });

    try {
      const tCount0 = performance.now();
      const fastCount = engine.countLiveBlobsInDb();
      const afterCountMs = roundMs(performance.now() - tCount0);
      expect(fastCount).toBe(BLOB_COUNT_200K);
      expect(afterCountMs).toBeLessThan(20);

      const afterBoot = await withHealthProbe(async () => {
        const t0 = performance.now();
        const rev = await engine.coldBootstrapAsync();
        const bootstrapMs = roundMs(performance.now() - t0);
        const tNarrow0 = performance.now();
        const narrowScan = await engine.scanAsync({
          requiredRevision: rev,
          targetRgb: NARROW_RGB,
          accuracy: 20,
        });
        const narrowScanMs = roundMs(performance.now() - tNarrow0);
        const tWide0 = performance.now();
        const wideScan = await engine.scanAsync({
          requiredRevision: rev,
          grayscaleOnly: true,
        });
        const wideScanMs = roundMs(performance.now() - tWide0);
        const markedScan = await engine.scanAsync({
          requiredRevision: rev,
          targetRgb: MARKED_RGB,
          accuracy: 10,
        });
        return { rev, bootstrapMs, narrowScan, narrowScanMs, wideScan, wideScanMs, markedScan };
      });

      expect(afterBoot.result.rev).toBe(0);
      expect(afterBoot.result.narrowScan.ok && afterBoot.result.narrowScan.matchedBlobIds.length).toBe(EXPECTED_NARROW);
      expect(afterBoot.result.wideScan.ok && afterBoot.result.wideScan.matchedBlobIds.length).toBe(EXPECTED_WIDE);
      expect(afterBoot.result.markedScan.ok && afterBoot.result.markedScan.matchedBlobIds.length).toBe(EXPECTED_MARKED);

      // Warm up read worker subprocess so Page 1 measures _color_hits populate rather than lazy process spawn.
      await pool.ping();

      // Measure real cold-cache Page 1 vs cached Pages 2-10 through VaultReadPool
      const afterNarrowPages = await paginateWithPool(pool, {
        color: { targetRgb: NARROW_RGB, accuracy: 20 },
      });
      const afterWidePages = await paginateWithPool(pool, {
        color: { grayscaleOnly: true },
      });

      // Exact UID parity, no duplicates, strict descending sort order
      expect(afterNarrowPages.uids).toEqual(beforeNarrowPages.uids);
      expect(new Set(afterNarrowPages.uids).size).toBe(TOTAL_PAGES * PAGE_LIMIT);
      for (let i = 1; i < afterNarrowPages.mods.length; i++) {
        const prev = afterNarrowPages.mods[i - 1];
        const curr = afterNarrowPages.mods[i];
        expect(prev > curr || (prev === curr && afterNarrowPages.rowids[i - 1] > afterNarrowPages.rowids[i])).toBe(
          true,
        );
      }

      expect(afterWidePages.uids).toEqual(beforeWidePages.uids);
      expect(new Set(afterWidePages.uids).size).toBe(TOTAL_PAGES * PAGE_LIMIT);
      for (let i = 1; i < afterWidePages.mods.length; i++) {
        const prev = afterWidePages.mods[i - 1];
        const curr = afterWidePages.mods[i];
        expect(prev > curr || (prev === curr && afterWidePages.rowids[i - 1] > afterWidePages.rowids[i])).toBe(true);
      }

      const avgTail = (times: readonly number[]) =>
        roundMs(times.slice(1).reduce((sum, x) => sum + x, 0) / Math.max(1, times.length - 1));
      const sumTail = (times: readonly number[]) => roundMs(times.slice(1).reduce((sum, x) => sum + x, 0));

      console.info(
        `[10WH-BENCH-200K] ${JSON.stringify({
          before: {
            countMs: beforeBoot.result.countMs,
            bootstrapMs: beforeBoot.result.bootstrapMs,
            narrowScanMs: beforeBoot.result.narrowScanMs,
            wideScanMs: beforeBoot.result.wideScanMs,
            eldMaxMs: beforeBoot.eldMaxMs,
            eldP99Ms: beforeBoot.eldP99Ms,
            healthCount: beforeBoot.healthCount,
            healthP99Ms: beforeBoot.healthP99Ms,
            healthMaxMs: beforeBoot.healthMaxMs,
            narrowPage1Ms: beforeNarrowPages.pageTimesMs[0],
            narrowPages2to10AvgMs: avgTail(beforeNarrowPages.pageTimesMs),
            narrowPages2to10TotalMs: sumTail(beforeNarrowPages.pageTimesMs),
            widePage1Ms: beforeWidePages.pageTimesMs[0],
            widePages2to10AvgMs: avgTail(beforeWidePages.pageTimesMs),
            widePages2to10TotalMs: sumTail(beforeWidePages.pageTimesMs),
          },
          after: {
            countMs: afterCountMs,
            bootstrapMs: afterBoot.result.bootstrapMs,
            narrowScanMs: afterBoot.result.narrowScanMs,
            wideScanMs: afterBoot.result.wideScanMs,
            eldMaxMs: afterBoot.eldMaxMs,
            eldP99Ms: afterBoot.eldP99Ms,
            healthCount: afterBoot.healthCount,
            healthP99Ms: afterBoot.healthP99Ms,
            healthMaxMs: afterBoot.healthMaxMs,
            narrowPage1Ms: afterNarrowPages.pageTimesMs[0],
            narrowPages2to10AvgMs: avgTail(afterNarrowPages.pageTimesMs),
            narrowPages2to10TotalMs: sumTail(afterNarrowPages.pageTimesMs),
            widePage1Ms: afterWidePages.pageTimesMs[0],
            widePages2to10AvgMs: avgTail(afterWidePages.pageTimesMs),
            widePages2to10TotalMs: sumTail(afterWidePages.pageTimesMs),
          },
        })}`,
      );

      // On Windows an idle event loop sleeps at the ~15.6 ms OS timer quantum, so assert bounded ELD
      // alongside decisive concurrent HTTP /api/health latency and bootstrap/pagination wins.
      expect(afterBoot.eldMaxMs).toBeLessThan(100);
      expect(afterBoot.healthP99Ms).toBeLessThan(50);
      expect(afterBoot.healthP99Ms).toBeLessThan(beforeBoot.healthP99Ms);
      expect(afterBoot.result.bootstrapMs).toBeLessThan(beforeBoot.result.bootstrapMs);
      expect(avgTail(afterNarrowPages.pageTimesMs)).toBeLessThan(afterNarrowPages.pageTimesMs[0]);
      expect(avgTail(afterNarrowPages.pageTimesMs)).toBeLessThan(avgTail(beforeNarrowPages.pageTimesMs));
      expect(avgTail(afterWidePages.pageTimesMs)).toBeLessThan(afterWidePages.pageTimesMs[0]);
      expect(avgTail(afterWidePages.pageTimesMs)).toBeLessThan(avgTail(beforeWidePages.pageTimesMs));
    } finally {
      await registry.stopAllAndJoin();
      expect(engine.hasOpenHandle()).toBe(false);
    }
  }, 120_000);

  it("verifies read-only Eagle.vault library_stats fast path and 8192-row conditional JSON .raw() speedup", async () => {
    if (!existsSync(EAGLE_DB_PATH)) {
      console.info("[10WH-BENCH-EAGLE] skipped (Eagle.vault not present)");
      return;
    }

    const db = new Database(EAGLE_DB_PATH, { readonly: true });
    const registry = new DbConnectionRegistry();
    const engine = new ColorScanEngine(EAGLE_DB_PATH, registry);
    try {
      const tStats0 = performance.now();
      const statsRow = db.prepare("SELECT blobs AS c FROM library_stats WHERE id = 1 AND ready = 1").get() as
        | { c: number }
        | undefined;
      const statsMs = roundMs(performance.now() - tStats0);

      const tEngineCount0 = performance.now();
      const engineCount = engine.countLiveBlobsInDb();
      const engineCountMs = roundMs(performance.now() - tEngineCount0);

      const tCount0 = performance.now();
      const fullCountRow = db.prepare("SELECT COUNT(*) AS c FROM blobs WHERE gc_state = 'live'").get() as { c: number };
      const fullCountMs = roundMs(performance.now() - tCount0);

      expect(statsRow).toBeDefined();
      expect(statsRow!.c).toBe(fullCountRow.c);
      expect(engineCount).toBe(fullCountRow.c);

      // 20x256 full palettes_json object reads (5,120 rows)
      const oldStmt = db.prepare(
        `SELECT id, palette_presence,
                palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
                palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
                palettes_json
         FROM blobs
         WHERE id > ? AND +gc_state = 'live'
         ORDER BY id ASC
         LIMIT ?`,
      );
      const tOld0 = performance.now();
      let oldCursor = 0;
      const oldIds: number[] = [];
      for (let i = 0; i < 20; i++) {
        const rows = oldStmt.all(oldCursor, 256) as Array<{ id: number }>;
        if (rows.length === 0) break;
        for (const r of rows) {
          oldIds.push(r.id);
          oldCursor = r.id;
        }
      }
      const old20x256Ms = roundMs(performance.now() - tOld0);

      // 1x5120 conditional JSON .raw()
      const rawStmt = db.prepare(buildBootstrapChunkSql(PRESENCE_HAS_MARKED)).raw();
      const tRaw5120 = performance.now();
      const raw5120Rows = rawStmt.all(0, 5120) as Array<readonly [number, ...unknown[]]>;
      const raw5120Ms = roundMs(performance.now() - tRaw5120);

      // 1x8192 conditional JSON .raw()
      const tRaw8192 = performance.now();
      const raw8192Rows = rawStmt.all(0, 8192) as Array<readonly [number, ...unknown[]]>;
      const raw8192Ms = roundMs(performance.now() - tRaw8192);

      expect(raw5120Rows.length).toBe(oldIds.length);
      expect(raw5120Rows.map((r) => r[0])).toEqual(oldIds);
      expect(raw8192Rows.length).toBe(8192);

      console.info(
        `[10WH-BENCH-EAGLE] ${JSON.stringify({
          liveBlobs: fullCountRow.c,
          statsMs,
          engineCountMs,
          fullCountMs,
          countSpeedup: Number((fullCountMs / Math.max(0.01, statsMs)).toFixed(1)),
          old20x256Ms,
          raw5120Ms,
          raw5120Speedup: Number((old20x256Ms / Math.max(0.01, raw5120Ms)).toFixed(2)),
          raw8192Ms,
        })}`,
      );
    } finally {
      await registry.stopAllAndJoin();
      db.close();
      expect(engine.hasOpenHandle()).toBe(false);
    }
  }, 60_000);

  it("stays responsive on constrained readPoolSize: 1 with zero 503 warming errors", async () => {
    const registry = new DbConnectionRegistry();
    const engine = new ColorScanEngine(dbPath200k, registry);
    const pool = new VaultReadPool(dbPath200k, root200k, registry, engine, () => 0, {
      poolSize: 1,
      inlineReads: false,
    });
    const eld = monitorEventLoopDelay({ resolution: 1 });
    eld.enable();

    try {
      const colorPromise = pool.searchAssets({ color: { targetRgb: NARROW_RGB, accuracy: 20 }, limit: PAGE_LIMIT });
      const concurrentReads = await Promise.all([
        pool.ping(),
        pool.searchAssets({ limit: 20 }),
        pool.ping(),
      ]);
      const page1 = await colorPromise;
      eld.disable();

      expect(concurrentReads[0].colorRevision).toBe(0);
      expect(concurrentReads[1].items.length).toBe(20);
      expect(concurrentReads[2].colorRevision).toBe(0);
      expect(page1.items.length).toBe(PAGE_LIMIT);

      const narrowRest = await paginateWithPool(pool, { color: { targetRgb: NARROW_RGB, accuracy: 20 } }, 5);
      const widePages = await paginateWithPool(pool, { color: { grayscaleOnly: true } }, 5);
      expect(narrowRest.uids.length).toBe(5 * PAGE_LIMIT);
      expect(widePages.uids.length).toBe(5 * PAGE_LIMIT);

      console.info(
        `[10WH-CONSTRAINED-POOL1] ${JSON.stringify({
          eldMaxMs: roundMs(eld.max / 1e6),
          eldP99Ms: roundMs(eld.percentile(99) / 1e6),
          narrowPageTimesMs: narrowRest.pageTimesMs,
          widePageTimesMs: widePages.pageTimesMs,
        })}`,
      );
    } finally {
      eld.disable();
      await registry.stopAllAndJoin();
      expect(engine.hasOpenHandle()).toBe(false);
    }
  }, 60_000);

  it("aborts cleanly on mid-bootstrap stopAndJoin() and safeEject() with zero leaked handles", async () => {
    // 1. Direct ColorScanEngine stopAndJoin() mid-bootstrap on 200K DB
    const registry = new DbConnectionRegistry();
    const engine = new ColorScanEngine(dbPath200k, registry);
    const boot = engine.coldBootstrapAsync(512).catch(() => -1);
    const tStop0 = performance.now();
    await engine.stopAndJoin(2_000, 5_000);
    const stopMs = roundMs(performance.now() - tStop0);
    const bootResult = await boot;
    expect(bootResult).toBe(-1);
    expect(engine.hasOpenHandle()).toBe(false);
    expect(registry.size).toBe(0);
    expect(stopMs).toBeLessThan(3_000);

    // 2. Full VaultApplicationService safeEject() mid-bootstrap
    const root = makeTempDir("vault-10wh-eject-");
    const vaultDir = join(root, "eject.vault");
    const backupsDir = join(root, "backups");
    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });

    await svc.mount(vaultDir);
    await svc.safeEject();
    seedSyntheticVaultDb(join(vaultDir, "library.db"), 40_000);

    await svc.mount(vaultDir);
    const pendingQuery = svc.searchAssets({ color: { grayscaleOnly: true }, limit: 20 }).catch(() => undefined);
    const eject = await svc.safeEject();
    expect(eject.ejected).toBe(true);
    await pendingQuery;

    const walPath = join(vaultDir, "library.db-wal");
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    expect(walBytes).toBe(0);
    console.info(`[10WH-ABORT-EJECT] ${JSON.stringify({ stopMs, walBytes })}`);
  }, 60_000);

  it("recovers cleanly when worker crashes mid-bootstrap and after bootstrap", async () => {
    const registry = new DbConnectionRegistry();
    const engine = new ColorScanEngine(dbPath200k, registry);
    const pool = new VaultReadPool(dbPath200k, root200k, registry, engine, () => 0, {
      poolSize: 1,
      inlineReads: false,
    });

    try {
      // Crash mid-bootstrap
      const boot1 = engine.coldBootstrapAsync(512);
      const w1 = (engine as unknown as { worker: Worker | null }).worker;
      expect(w1).not.toBeNull();
      await w1!.terminate();
      await expect(boot1).rejects.toThrow();

      // Re-bootstrap and scan succeed without permanent wedging
      const rev = await engine.coldBootstrapAsync();
      expect(rev).toBe(0);
      const scan1 = await engine.scanAsync({ requiredRevision: rev, targetRgb: NARROW_RGB, accuracy: 20 });
      expect(scan1.ok && scan1.matchedBlobIds.length).toBe(EXPECTED_NARROW);

      const pageBefore = await pool.searchAssets({ color: { targetRgb: NARROW_RGB, accuracy: 20 }, limit: 10 });
      expect(pageBefore.items.length).toBe(10);

      // Crash after bootstrap while VaultReadPool is active
      const w2 = (engine as unknown as { worker: Worker | null }).worker;
      expect(w2).not.toBeNull();
      await w2!.terminate();

      // Wait one tick so exit handler clears state before querying again
      await new Promise<void>((resolve) => setImmediate(resolve));

      const pageAfter = await pool.searchAssets({ color: { targetRgb: NARROW_RGB, accuracy: 20 }, limit: 10 });
      expect(pageAfter.items.map((x) => x.uid)).toEqual(pageBefore.items.map((x) => x.uid));
    } finally {
      await registry.stopAllAndJoin();
      expect(engine.hasOpenHandle()).toBe(false);
    }
  }, 60_000);

  it("maintains tombstone, resurrection, and mid-bootstrap consistency on the worker thread path", async () => {
    const root = makeTempDir("vault-10wh-tomb-");
    const file = join(root, "library.db");
    const db = new Database(file);
    const registry = new DbConnectionRegistry();
    let committedRev = 0;

    try {
      db.exec(LIBRARY_DDL_SQL);
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = OFF");
      db.exec("INSERT INTO meta VALUES ('color_revision', '0')");

      const gray = materializePalette([{ color: [128, 128, 128], ratio: 70 }]);
      const insBlob = db.prepare(`
        INSERT OR REPLACE INTO blobs (
          id, content_hash, size, palette_version, color_updated_rev,
          palettes_json, palette_primary_css, palette_presence,
          palette0_rgb, palette0_ratio, palette0_l, palette0_a, palette0_b,
          palette1_rgb, palette1_ratio, palette1_l, palette1_a, palette1_b,
          created_seq, gc_state, created_at
        ) VALUES (?, ?, 10, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'live', 0)
      `);
      const insAsset = db.prepare(`
        INSERT OR REPLACE INTO assets (
          rowid_pk, uid, blob_id, name, name_norm, btime, mtime, modification_time, random_key, is_deleted, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 0)
      `);
      const delBlob = db.prepare("UPDATE blobs SET gc_state = 'pending_gc', ref_count = 0, unreferenced_seq = 0, gc_marked_at = 1 WHERE id = ?");
      const resurrectBlob = db.prepare(
        "UPDATE blobs SET gc_state = 'live', ref_count = 1, unreferenced_seq = NULL, gc_marked_at = NULL, color_updated_rev = ? WHERE id = ?",
      );
      const insTomb = db.prepare("INSERT OR IGNORE INTO blob_color_tombstones (rev, blob_id) VALUES (?, ?)");
      const setRev = db.prepare("UPDATE meta SET value = ? WHERE key = 'color_revision'");

      const live = new Set<number>();
      db.transaction(() => {
        for (let id = 1; id <= 300; id++) {
          insBlob.run(
            id,
            id.toString(16).padStart(64, "0"),
            0,
            gray.palettesJson,
            gray.palettePrimaryCss,
            gray.palettePresence,
            gray.palette0Rgb,
            gray.palette0Ratio,
            gray.palette0L,
            gray.palette0A,
            gray.palette0B,
            gray.palette1Rgb,
            gray.palette1Ratio,
            gray.palette1L,
            gray.palette1A,
            gray.palette1B,
          );
          insAsset.run(id, `u${id}`, id, `n${id}`, `n${id}`, 1000 + id, id);
          live.add(id);
        }
      })();

      const engine = new ColorScanEngine(file, registry);
      const pool = new VaultReadPool(file, root, registry, engine, () => committedRev, {
        poolSize: 1,
        inlineReads: false,
      });

      // Kick off chunked bootstrap and mutate/tombstone/resurrect mid-bootstrap
      const boot = engine.coldBootstrapAsync(64);
      boot.catch(() => undefined);
      db.transaction(() => {
        // Same-rev tombstone + resurrect for id=10, permanent tombstone for id=20
        delBlob.run(10);
        insTomb.run(1, 10);
        resurrectBlob.run(1, 10);
        delBlob.run(20);
        insTomb.run(1, 20);
        live.delete(20);
        setRev.run("1");
      })();
      committedRev = 1;
      const bootRev = await boot;
      expect(bootRev).toBe(1);

      const scan1 = await engine.scanAsync({ requiredRevision: 1, grayscaleOnly: true });
      expect(scan1.ok).toBe(true);
      if (scan1.ok) {
        expect(new Set(scan1.matchedBlobIds)).toEqual(live);
        expect(scan1.matchedBlobIds.includes(10)).toBe(true);
        expect(scan1.matchedBlobIds.includes(20)).toBe(false);
      }

      // Warm pool cache at rev 1, then resurrect id=20 & tombstone id=30 at rev 2
      const firstPage = await pool.searchAssets({ color: { grayscaleOnly: true }, limit: 10 });
      expect(firstPage.items.length).toBe(10);

      db.transaction(() => {
        resurrectBlob.run(2, 20);
        live.add(20);
        delBlob.run(30);
        insTomb.run(2, 30);
        live.delete(30);
        setRev.run("2");
      })();
      committedRev = 2;
      engine.syncIncremental();

      const caughtUp = await engine.waitForRevision(2, 5_000);
      expect(caughtUp).toBe(true);
      const scan2 = await engine.scanAsync({ requiredRevision: 2, grayscaleOnly: true });
      expect(scan2.ok).toBe(true);
      if (scan2.ok) {
        expect(new Set(scan2.matchedBlobIds)).toEqual(live);
        expect(scan2.matchedBlobIds.includes(20)).toBe(true);
        expect(scan2.matchedBlobIds.includes(30)).toBe(false);
      }

      // Pool cache must have invalidated on rev advance and returned updated set
      const allPages = await paginateWithPool(pool, { color: { grayscaleOnly: true } }, 10);
      expect(allPages.uids.length).toBe(live.size);
      expect(allPages.uids).toContain("u20");
      expect(allPages.uids).not.toContain("u30");
    } finally {
      await registry.stopAllAndJoin();
      db.close();
    }
  }, 30_000);

  it("isolates wideHitCache across distinct Vault instances in inline mode", async () => {
    const makeSmallVault = (prefix: string, matchingBlobId: number) => {
      const dir = makeTempDir(prefix);
      const dbFile = join(dir, "library.db");
      const db = new Database(dbFile);
      try {
        db.exec(LIBRARY_DDL_SQL);
        db.exec(`INSERT INTO meta VALUES ('color_revision', '0');
          INSERT INTO blobs(id, content_hash, size, created_seq, created_at) VALUES
            (2, printf('%064d', 2), 0, 0, 0),
            (3, printf('%064d', 3), 0, 0, 0);
          INSERT INTO assets(uid, blob_id, name, name_norm, btime, mtime, modification_time, random_key, created_at) VALUES
            ('asset_b2', 2, 'b2', 'b2', 0, 0, 200, 1, 0),
            ('asset_b3', 3, 'b3', 'b3', 0, 0, 100, 2, 0);`);
      } finally {
        db.close();
      }
      const registry = new DbConnectionRegistry();
      const color = new ColorScanEngine(dbFile, registry);
      const pool = new VaultReadPool(dbFile, dir, registry, color, () => 0, { inlineReads: true });
      const hits = new Int32Array(100_001);
      hits[0] = matchingBlobId;
      for (let i = 1; i < hits.length; i++) hits[i] = 10_000 + i;
      color.scan = () => ({ ok: true, appliedRev: 0, liveBlobCount: hits.length + 1, matchedBlobIds: hits });
      return { registry, color, pool };
    };

    const v1 = makeSmallVault("vault-10wh-iso-a-", 2);
    const v2 = makeSmallVault("vault-10wh-iso-b-", 3);
    try {
      await v1.color.coldBootstrapAsync();
      await v2.color.coldBootstrapAsync();
      const q: VaultSearchQuery = { color: { grayscaleOnly: true }, limit: 10 };
      const r1 = await v1.pool.searchAssets(q);
      const r2 = await v2.pool.searchAssets(q);
      expect(r1.items.map((x) => x.uid)).toEqual(["asset_b2"]);
      expect(r2.items.map((x) => x.uid)).toEqual(["asset_b3"]);
    } finally {
      await v1.registry.stopAllAndJoin();
      await v2.registry.stopAllAndJoin();
    }
  }, 30_000);
});
