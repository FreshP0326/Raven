import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { ObjectLeaseManager } from "./lease-manager.js";
import { objectAbsolutePath, sha256File, type ProtectionCheckPort } from "./object-store.js";
import { durableUnlink } from "./portability-fs.js";
import type { VaultWriterGateway } from "./writer-gateway.js";

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        await worker(items[idx]);
      }
    }),
  );
}

export interface AuditReport {
  ok: boolean;
  checkedBlobs: number;
  missingObjects: string[];
  corruptObjects: string[];
  refCountMismatches: Array<{ blobId: number; stored: number; actual: number }>;
  folderCountMismatches: Array<{ folderId: number; stored: number; actual: number }>;
  folderCycles: number[];
  orphanObjects: string[];
  cleanedOrphans: number;
  repairedCounts: boolean;
}

/**
 * S2 VaultAuditService:
 * - Verifies ref_count, folders.direct_count, folder tree cycle-freedom, CAS object existence & optional SHA-256.
 * - Detects & optionally cleans orphan physical files in `objects/` not referenced by `blobs` or protected `snapshot_objects`.
 */
export class VaultAuditService {
  constructor(
    readonly canonicalVaultRoot: string,
    private readonly writer: VaultWriterGateway,
    private readonly leases: ObjectLeaseManager,
    private readonly protection: ProtectionCheckPort,
  ) {}

  async runAudit(opts?: {
    verifyObjectHashes?: boolean;
    verifySizes?: boolean;
    repairCounts?: boolean;
    cleanOrphans?: boolean;
    concurrency?: number;
  }): Promise<AuditReport> {
    const concurrency = Math.max(1, Math.min(64, Math.trunc(opts?.concurrency ?? 16)));
    const snapshot = await this.writer.execute(
      (db) => {
        const blobs = db
          .prepare(
            `SELECT b.id, b.content_hash, b.size, b.ref_count,
                    COALESCE(ac.actual_ref, 0) AS actual_ref
             FROM blobs b
             LEFT JOIN (
               SELECT blob_id, COUNT(*) AS actual_ref FROM assets GROUP BY blob_id
             ) ac ON ac.blob_id = b.id`,
          )
          .all() as Array<{ id: number; content_hash: string; size: number; ref_count: number; actual_ref: number }>;

        const folders = db
          .prepare(
            `SELECT f.id, f.parent_id, f.direct_count,
                    COALESCE(fc.actual_direct, 0) AS actual_direct
             FROM folders f
             LEFT JOIN (
               SELECT folder_id, COUNT(*) AS actual_direct FROM asset_folders GROUP BY folder_id
             ) fc ON fc.folder_id = f.id`,
          )
          .all() as Array<{ id: number; parent_id: number | null; direct_count: number; actual_direct: number }>;

        return { blobs, folders };
      },
      { priority: "P2", label: "audit-snapshot" },
    );

    const missingObjects: string[] = [];
    const corruptObjects: string[] = [];
    const refCountMismatches: AuditReport["refCountMismatches"] = [];
    const knownHashes = new Set<string>();

    for (let i = 0; i < snapshot.blobs.length; i++) {
      const b = snapshot.blobs[i];
      knownHashes.add(b.content_hash);
      if (b.ref_count !== b.actual_ref) {
        refCountMismatches.push({ blobId: b.id, stored: b.ref_count, actual: b.actual_ref });
      }
      if (i > 0 && i % 50000 === 0) {
        await yieldToEventLoop();
      }
    }

    const folderCountMismatches: AuditReport["folderCountMismatches"] = [];
    const parentById = new Map<number, number | null>();
    for (const f of snapshot.folders) {
      parentById.set(f.id, f.parent_id);
      if (f.direct_count !== f.actual_direct) {
        folderCountMismatches.push({ folderId: f.id, stored: f.direct_count, actual: f.actual_direct });
      }
    }

    // Cycle detection across folders
    const folderCycles: number[] = [];
    for (const f of snapshot.folders) {
      const visited = new Set<number>();
      let cur: number | null = f.id;
      while (cur !== null) {
        if (visited.has(cur)) {
          folderCycles.push(f.id);
          break;
        }
        visited.add(cur);
        cur = parentById.get(cur) ?? null;
      }
    }

    // Optional count repair
    let repairedCounts = false;
    if (opts?.repairCounts && (refCountMismatches.length > 0 || folderCountMismatches.length > 0)) {
      await this.writer.execute(
        (db: Database.Database) => {
          for (const m of refCountMismatches) {
            if (m.actual > 0) {
              db.prepare(
                "UPDATE blobs SET ref_count = ?, gc_state = 'live', unreferenced_seq = NULL, gc_marked_at = NULL WHERE id = ?",
              ).run(m.actual, m.blobId);
            } else {
              const seq = Number(
                (db.prepare("SELECT value FROM meta WHERE key = 'mutation_seq'").get() as { value: string }).value,
              );
              db.prepare(
                "UPDATE blobs SET ref_count = 0, gc_state = 'pending_gc', unreferenced_seq = MAX(created_seq, ?), gc_marked_at = ? WHERE id = ?",
              ).run(seq, Date.now(), m.blobId);
            }
          }
          for (const fm of folderCountMismatches) {
            db.prepare("UPDATE folders SET direct_count = ? WHERE id = ?").run(fm.actual, fm.folderId);
          }
          if (folderCountMismatches.length > 0) {
            db.prepare("INSERT INTO meta(key,value) VALUES('folder_revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)").run();
          }
          db.exec("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_revision'");
        },
        { priority: "P2", label: "audit-repair-counts" },
      );
      repairedCounts = true;
    }

    // Single async bounded-concurrency walk over objects/ab/c/<hash> to collect both diskHashes and orphanObjects
    // without blocking the Node.js event loop (critical for 500k+ blob vaults on 5400 RPM HDDs).
    const diskHashes = new Set<string>();
    const orphanEntries: Array<{ hash: string; fullPath: string }> = [];
    const orphanObjects: string[] = [];
    let cleanedOrphans = 0;
    const objectsRoot = join(this.canonicalVaultRoot, "objects");
    if (existsSync(objectsRoot)) {
      const b1Dirs = await readdir(objectsRoot);
      const b2Paths: string[] = [];
      await runBounded(b1Dirs, concurrency, async (b1) => {
        const b1Path = join(objectsRoot, b1);
        let b2Dirs: string[];
        try {
          b2Dirs = await readdir(b1Path);
        } catch {
          return;
        }
        for (const b2 of b2Dirs) {
          b2Paths.push(join(b1Path, b2));
        }
      });

      await runBounded(b2Paths, concurrency, async (b2Path) => {
        let files: string[];
        try {
          files = await readdir(b2Path);
        } catch {
          return;
        }
        for (const hash of files) {
          if (!/^[0-9a-f]{64}$/.test(hash)) continue;
          diskHashes.add(hash);
          if (!knownHashes.has(hash) && !this.protection.isHashProtected(hash)) {
            orphanObjects.push(hash);
            orphanEntries.push({ hash, fullPath: join(b2Path, hash) });
          }
        }
      });
    }

    // O(1) RAM existence check against diskHashes
    const presentBlobs: typeof snapshot.blobs = [];
    for (let i = 0; i < snapshot.blobs.length; i++) {
      const b = snapshot.blobs[i];
      if (!diskHashes.has(b.content_hash)) {
        missingObjects.push(b.content_hash);
      } else {
        presentBlobs.push(b);
      }
      if (i > 0 && i % 50000 === 0) {
        await yieldToEventLoop();
      }
    }

    // Async bounded-concurrency size / SHA-256 verification (default: enabled for small vaults <= 5000 or when explicitly requested)
    const shouldVerifySizes =
      opts?.verifySizes ?? (opts?.verifyObjectHashes === true || snapshot.blobs.length <= 5000);
    if (shouldVerifySizes || opts?.verifyObjectHashes) {
      await runBounded(presentBlobs, concurrency, async (b) => {
        const p = objectAbsolutePath(this.canonicalVaultRoot, b.content_hash);
        try {
          const st = await stat(p);
          if (st.size !== b.size) {
            corruptObjects.push(b.content_hash);
            return;
          }
          if (opts?.verifyObjectHashes) {
            const actual = await sha256File(p);
            if (actual.sha256 !== b.content_hash) {
              corruptObjects.push(b.content_hash);
            }
          }
        } catch {
          missingObjects.push(b.content_hash);
        }
      });
    }

    // Optional orphan cleanup (preserves fail-closed + delete-lease guarantees)
    if (
      opts?.cleanOrphans &&
      orphanEntries.length > 0 &&
      !this.protection.isFailClosed() &&
      !this.protection.hasUnindexedProtectedSnapshots()
    ) {
      for (const entry of orphanEntries) {
        const lease = this.leases.tryAcquireDelete(`audit-orphan:${entry.hash}`, entry.hash);
        if (!lease) continue;
        try {
          const stillAbsent = await this.writer.execute(
            (db) => !db.prepare("SELECT 1 FROM blobs WHERE content_hash = ? LIMIT 1").get(entry.hash),
            { priority: "P2", label: "audit-verify-orphan" },
          );
          if (stillAbsent && !this.protection.isHashProtected(entry.hash)) {
            await durableUnlink(entry.fullPath, { ignoreMissing: true });
            cleanedOrphans += 1;
          }
        } finally {
          lease.release();
        }
      }
    }

    const ok =
      missingObjects.length === 0 &&
      corruptObjects.length === 0 &&
      (repairedCounts || (refCountMismatches.length === 0 && folderCountMismatches.length === 0)) &&
      folderCycles.length === 0;

    return {
      ok,
      checkedBlobs: snapshot.blobs.length,
      missingObjects,
      corruptObjects,
      refCountMismatches,
      folderCountMismatches,
      folderCycles,
      orphanObjects,
      cleanedOrphans,
      repairedCounts,
    };
  }
}
