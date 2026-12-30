import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import type { ColorCoreOps, ColorScanRequest, RawBlobColorRow, SoABuffers } from "./color-scan-soa.js";

// Workers run directly from TypeScript in Vitest/Node 24 strip mode and compiled JavaScript in production.
const suffix = import.meta.url.endsWith(".ts") ? "ts" : "js";
const colorCore: typeof import("../color-core.js") = await import(`../color-core.${suffix}`);
const soa: typeof import("./color-scan-soa.js") = await import(`./color-scan-soa.${suffix}`);

type WorkerCommand =
  | { id: number; op: "bootstrap"; chunkSize?: number }
  | { id: number; op: "sync" }
  | { id: number; op: "scan"; req: ColorScanRequest }
  | { id: number; op: "close" };

const port = parentPort;
if (!port) {
  throw new Error("color-scan-thread must run inside worker_threads");
}

const { dbPath, abortBuffer } = workerData as { dbPath: string; abortBuffer?: SharedArrayBuffer };
const abortView = abortBuffer ? new Int32Array(abortBuffer) : null;

const coreOps: ColorCoreOps = {
  PRESENCE_HAS_MARKED: colorCore.PRESENCE_HAS_MARKED,
  evaluateColorMatchScalars: colorCore.evaluateColorMatchScalars,
  evaluateGrayscaleMatchScalars: colorCore.evaluateGrayscaleMatchScalars,
  normalizePalettes: colorCore.normalizePalettes,
  packRgb: colorCore.packRgb,
  rgbToLab: colorCore.rgbToLab,
};

let db: Database.Database | null = null;

let buffers: SoABuffers = soa.createSoA(64);
let appliedRev = -1;
let closing = false;
let queue: Promise<void> = Promise.resolve();

function isAborted(): boolean {
  return closing || (abortView !== null && Atomics.load(abortView, 0) !== 0);
}

if (!isAborted()) {
  db = new Database(dbPath, { readonly: true });
  db.pragma("busy_timeout = 5000");
  db.pragma("cache_size = -32000");
  db.pragma("temp_store = MEMORY");
}

function closeDb(): void {
  if (db) {
    try {
      db.close();
    } catch {
      // ignore if already closed
    } finally {
      db = null;
    }
  }
}

async function handleBootstrap(id: number, chunkSize: number): Promise<void> {
  if (!db || isAborted()) {
    port!.postMessage({ id, ok: true, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }

  const revRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as {
    value: string | number;
  };
  const baselineRev = Number(revRow.value);
  const initialCap = Math.max(64, soa.estimateLiveBlobCapacity(db) + 16);
  const nextBuf = soa.createSoA(initialCap);
  const stmt = db.prepare(soa.buildBootstrapChunkSql(coreOps.PRESENCE_HAS_MARKED)).raw();
  const effectiveChunk = Math.max(64, Math.trunc(chunkSize || soa.DEFAULT_BOOTSTRAP_CHUNK_SIZE));

  let cursorId = 0;
  while (db && !isAborted()) {
    const rows = stmt.all(cursorId, effectiveChunk) as RawBlobColorRow[];
    if (rows.length === 0) break;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      soa.upsertRawRowIntoSoA(nextBuf, row, coreOps);
      cursorId = row[0];
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  if (!db || isAborted()) {
    port!.postMessage({ id, ok: true, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }

  // Atomic buffer swap, then immediate incremental catch-up for commits during chunked bootstrap.
  buffers = nextBuf;
  appliedRev = baselineRev;
  appliedRev = soa.syncIncrementalOnDb(db, buffers, appliedRev, coreOps, isAborted);

  if (isAborted()) {
    port!.postMessage({ id, ok: true, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }

  port!.postMessage({ id, ok: true, appliedRev, liveBlobCount: buffers.count });
}

function handleSync(id: number): void {
  if (!db || isAborted()) {
    port!.postMessage({ id, ok: true, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }
  if (appliedRev >= 0) {
    appliedRev = soa.syncIncrementalOnDb(db, buffers, appliedRev, coreOps, isAborted);
  }
  port!.postMessage({ id, ok: true, appliedRev, liveBlobCount: buffers.count });
}

function handleScan(id: number, req: ColorScanRequest): void {
  if (!db || isAborted()) {
    port!.postMessage({ id, ok: true, scanOk: false, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }
  if (appliedRev >= 0 && appliedRev < req.requiredRevision) {
    appliedRev = soa.syncIncrementalOnDb(db, buffers, appliedRev, coreOps, isAborted);
  }
  if (isAborted() || appliedRev !== req.requiredRevision) {
    port!.postMessage({ id, ok: true, scanOk: false, appliedRev, liveBlobCount: buffers.count });
    return;
  }

  const matchedBlobIds = soa.scanSoABuffers(buffers, req, coreOps, isAborted);
  if (!matchedBlobIds) {
    port!.postMessage({ id, ok: true, scanOk: false, aborted: true, appliedRev, liveBlobCount: buffers.count });
    return;
  }

  const transferList = matchedBlobIds.buffer instanceof ArrayBuffer ? [matchedBlobIds.buffer] : undefined;
  port!.postMessage(
    {
      id,
      ok: true,
      scanOk: true,
      appliedRev,
      liveBlobCount: buffers.count,
      matchedBlobIds,
    },
    transferList,
  );
}

port.on("message", (msg: WorkerCommand) => {
  if (msg.op === "close") {
    // Flip abort flag out-of-band so an active chunked bootstrap stops on the next tick.
    closing = true;
    queue = queue.then(() => {
      closeDb();
      port.postMessage({ id: msg.id, ok: true, appliedRev, liveBlobCount: buffers.count });
      port.close();
    });
    return;
  }

  queue = queue.then(async () => {
    try {
      if (msg.op === "bootstrap") {
        await handleBootstrap(msg.id, msg.chunkSize ?? soa.DEFAULT_BOOTSTRAP_CHUNK_SIZE);
      } else if (msg.op === "sync") {
        handleSync(msg.id);
      } else if (msg.op === "scan") {
        handleScan(msg.id, msg.req);
      }
    } catch (error) {
      port.postMessage({
        id: msg.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
});

port.postMessage({ type: "ready" });
