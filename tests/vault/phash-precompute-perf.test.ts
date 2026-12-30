import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import Database from "better-sqlite3";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { IMAGE_EXTENSIONS } from "../../src/server/media-types.js";
import { PhashPrecomputeService } from "../../src/server/phash-precompute.js";
import { vaultPhashPrecomputeSource } from "../../src/server/vault-similarity.js";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import { objectAbsolutePath } from "../../src/server/vault/internal/object-store.js";
import { VAULT_PHASH_ALGO_VERSION } from "../../src/server/vault/internal/schema.js";

function sha256Hex(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, prefix));
  try {
    return await fn(dir);
  } finally {
    expect(dirname(await realpath(dir))).toBe(tempRoot);
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Vault pHash precompute performance & correctness", () => {
  it("uses covering index keyset seeks and handles versions, duplicates, limits, and deleted cursor blobs", async () => {
    await withTempDir("vault-phash-eqp-", async (root) => {
      const vaultDir = join(root, "eqp.vault");
      const backupsDir = join(root, "backups");
      const dbPath = join(vaultDir, "library.db");
      const vault = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
      await vault.mount(vaultDir);
      await vault.safeEject();

      const db = new Database(dbPath);
      const now = Date.now();
      const ids: Record<string, number> = {};
      try {
        const insBlob = db.prepare(`
          INSERT INTO blobs (content_hash, size, canonical_ext, width, height, aspect_ratio, phash_version, phash_hi, phash_lo, ref_count, created_seq, gc_state, created_at)
          VALUES (?, 100, ?, 32, 32, 1.0, ?, ?, ?, 1, ?, 'live', ?)
        `);
        const insAsset = db.prepare(`
          INSERT INTO assets (uid, blob_id, name, name_norm, ext, media_type, size, width, height, btime, mtime, modification_time, star, random_key, is_deleted, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 100, 32, 32, ?, ?, ?, 0, ?, ?, ?)
        `);

        // Verify EXPLAIN QUERY PLAN for lower seek, upper seek, and assets-first lookup.
        const exts = [...IMAGE_EXTENSIONS];
        const extPh = exts.map(() => "?").join(",");
        const lowerPlan = db.prepare(`
          EXPLAIN QUERY PLAN
          SELECT b.id, b.phash_version
          FROM blobs b INDEXED BY idx_blobs_phash_ver
          WHERE b.phash_version < ?
            AND (b.phash_version, b.id) > (?, ?)
          ORDER BY b.phash_version ASC, b.id ASC
          LIMIT ?
        `).all(VAULT_PHASH_ALGO_VERSION, -1, 0, 1024) as Array<{ detail: string }>;
        const upperPlan = db.prepare(`
          EXPLAIN QUERY PLAN
          SELECT b.id, b.phash_version
          FROM blobs b INDEXED BY idx_blobs_phash_ver
          WHERE b.phash_version > ?
            AND (b.phash_version, b.id) > (?, ?)
          ORDER BY b.phash_version ASC, b.id ASC
          LIMIT ?
        `).all(VAULT_PHASH_ALGO_VERSION, VAULT_PHASH_ALGO_VERSION, 0, 1024) as Array<{ detail: string }>;
        const assetPlan = db.prepare(`
          EXPLAIN QUERY PLAN
          SELECT a.blob_id AS blobId, a.uid AS id, a.name, a.ext, a.size, a.width, a.height,
            a.modification_time AS modificationTime, a.star AS rating, a.is_deleted AS isDeleted,
            NULL AS thumbnailPath, b.content_hash AS contentHash
          FROM assets a INDEXED BY idx_assets_blob
          CROSS JOIN blobs b ON b.id = a.blob_id
          WHERE a.blob_id IN (?, ?, ?)
            AND a.is_deleted = 0 AND a.media_type = 'image'
            AND lower(ltrim(trim(a.ext), '.')) IN (${extPh})
        `).all(1, 2, 3, ...exts) as Array<{ detail: string }>;

        for (const plan of [lowerPlan, upperPlan]) {
          const text = plan.map((row) => row.detail).join(" | ");
          expect(text).toContain("COVERING INDEX idx_blobs_phash_ver");
          expect(text).not.toContain("MULTI-INDEX OR");
          expect(text).not.toContain("TEMP B-TREE");
          expect(text).not.toContain("SCAN ");
        }
        const assetText = assetPlan.map((row) => row.detail).join(" | ");
        expect(assetText).toContain("SEARCH a USING INDEX idx_assets_blob");
        expect(assetText).toContain("SEARCH b USING INTEGER PRIMARY KEY");
        expect(assetText).not.toContain("SCAN ");

        db.transaction(() => {
          // ver=0 duplicate live image assets sharing 1 blob (canonical smallest uid = "dup_a")
          ids.dup = Number(insBlob.run(sha256Hex("dup"), "png", 0, null, null, 1, now).lastInsertRowid);
          insAsset.run("dup_z", ids.dup, "dup_z", "dup_z", "png", "image", now, now, now, 1, 0, now);
          insAsset.run("dup_a", ids.dup, "dup_a", "dup_a", "png", "image", now, now, now, 2, 0, now);

          // ver=0 trashed image (must be excluded)
          ids.trashed = Number(insBlob.run(sha256Hex("trashed"), "png", 0, null, null, 2, now).lastInsertRowid);
          insAsset.run("trashed_1", ids.trashed, "trashed_1", "trashed_1", "png", "image", now, now, now, 3, 1, now);

          // ver=0 misclassified archive with media_type='image' (must be excluded)
          ids.zip = Number(insBlob.run(sha256Hex("zip"), "zip", 0, null, null, 3, now).lastInsertRowid);
          insAsset.run("zip_1", ids.zip, "zip_1", "zip_1", "zip", "image", now, now, now, 4, 0, now);

          // ver=2 stale image (must be returned)
          ids.ver2 = Number(insBlob.run(sha256Hex("ver2"), "jpg", 2, 1, 2, 4, now).lastInsertRowid);
          insAsset.run("ver2_1", ids.ver2, "ver2_1", "ver2_1", "jpg", "image", now, now, now, 5, 0, now);

          // ver=3 hashed image (must be excluded)
          ids.ver3 = Number(insBlob.run(sha256Hex("ver3"), "png", VAULT_PHASH_ALGO_VERSION, 11, 22, 5, now).lastInsertRowid);
          insAsset.run("ver3_1", ids.ver3, "ver3_1", "ver3_1", "png", "image", now, now, now, 6, 0, now);

          // ver=4 future-version image (must be returned after lower versions)
          ids.ver4 = Number(insBlob.run(sha256Hex("ver4"), "webp", VAULT_PHASH_ALGO_VERSION + 1, 33, 44, 6, now).lastInsertRowid);
          insAsset.run("ver4_1", ids.ver4, "ver4_1", "ver4_1", "webp", "image", now, now, now, 7, 0, now);
        })();
      } finally {
        db.close();
      }

      const reader = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
      await reader.mount(vaultDir);
      try {
        // limit=1 must return exact blob cursor and not skip later pending blobs inside the same chunk.
        const page1 = await reader.getPendingPhashItems(null, 1);
        expect(page1.items.map((item) => item.id)).toEqual(["dup_a"]);
        expect(page1.nextCursor).toBe(`blob:0:${ids.dup}`);

        // Delete the cursor blob's asset + blob before requesting page 2 to verify monotonic recovery.
        const deleter = new Database(dbPath);
        try {
          deleter.pragma("foreign_keys = ON");
          deleter.prepare("DELETE FROM assets WHERE blob_id = ?").run(ids.dup);
          deleter.prepare("DELETE FROM blobs WHERE id = ?").run(ids.dup);
        } finally {
          deleter.close();
        }

        const page2 = await reader.getPendingPhashItems(page1.nextCursor, 1);
        expect(page2.items.map((item) => item.id)).toEqual(["ver2_1"]);
        expect(page2.nextCursor).toBe(`blob:2:${ids.ver2}`);

        const page3 = await reader.getPendingPhashItems(page2.nextCursor, 1);
        expect(page3.items.map((item) => item.id)).toEqual(["ver4_1"]);
        expect(page3.nextCursor).toBeNull();
      } finally {
        await reader.safeEject();
      }
    });
  });

  it("updates blobs directly by content_hash without clobbering valid hashes and skips IPC when openImageForHash receives a hint", async () => {
    await withTempDir("vault-phash-direct-", async (root) => {
      const vaultDir = join(root, "direct.vault");
      const backupsDir = join(root, "backups");
      const vault = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
      await vault.mount(vaultDir);
      try {
        const bytesA = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 120, b: 220 } } }).png().toBuffer();
        const pathA = join(root, "a.png");
        await writeFile(pathA, bytesA);
        const importedA = await vault.importFile({ sourcePath: pathA, name: "imgA", ext: "png" });
        const detailA = await vault.getAssetDetail(importedA.assetUid);
        const hashA = String(detailA!.content_hash);

        const bytesB = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 40, b: 80 } } }).png().toBuffer();
        const pathB = join(root, "b.png");
        await writeFile(pathB, bytesB);
        const importedB = await vault.importFile({ sourcePath: pathB, name: "imgB", ext: "png" });
        const detailB = await vault.getAssetDetail(importedB.assetUid);
        const hashB = String(detailB!.content_hash);

        // Save valid hash with a stale modificationTime: UNIQUE(content_hash) update still succeeds.
        await vault.saveCachedPhashes([{
          itemId: importedA.assetUid,
          modificationTime: 999_999,
          thumbnailPath: "",
          hashHi: 1234,
          hashLo: 5678,
          contentHash: hashA,
        }]);

        // Attempt to clobber valid hash with failed: true -> must NOT overwrite.
        await vault.saveCachedPhashes([{
          itemId: importedA.assetUid,
          modificationTime: 999_999,
          thumbnailPath: "",
          hashHi: 0,
          hashLo: 0,
          failed: true,
          contentHash: hashA,
        }]);

        // Mark B failed, then heal B with a valid hash.
        await vault.saveCachedPhashes([{
          itemId: importedB.assetUid,
          modificationTime: 1,
          thumbnailPath: "",
          hashHi: 0,
          hashLo: 0,
          failed: true,
          contentHash: hashB,
        }]);

        const db1 = new Database(join(vaultDir, "library.db"), { readonly: true });
        try {
          expect(db1.prepare("SELECT phash_version, phash_hi, phash_lo FROM blobs WHERE content_hash = ?").get(hashA))
            .toEqual({ phash_version: VAULT_PHASH_ALGO_VERSION, phash_hi: 1234, phash_lo: 5678 });
          expect(db1.prepare("SELECT phash_version, phash_hi, phash_lo FROM blobs WHERE content_hash = ?").get(hashB))
            .toEqual({ phash_version: VAULT_PHASH_ALGO_VERSION, phash_hi: null, phash_lo: null });
        } finally {
          db1.close();
        }

        await vault.saveCachedPhashes([{
          itemId: importedB.assetUid,
          modificationTime: 1,
          thumbnailPath: "",
          hashHi: 42,
          hashLo: 99,
          contentHash: hashB,
        }]);

        const db2 = new Database(join(vaultDir, "library.db"), { readonly: true });
        try {
          expect(db2.prepare("SELECT phash_version, phash_hi, phash_lo FROM blobs WHERE content_hash = ?").get(hashB))
            .toEqual({ phash_version: VAULT_PHASH_ALGO_VERSION, phash_hi: 42, phash_lo: 99 });
        } finally {
          db2.close();
        }

        // Verify openImageForHash skips checkMediaAccess when given a valid hint, and falls back when invalid/omitted.
        const spy = vi.spyOn(vault, "checkMediaAccess");
        const hinted = await vault.openImageForHash(importedA.assetUid, { contentHash: hashA, ext: "png", name: "imgA" });
        try {
          expect(spy).toHaveBeenCalledTimes(0);
          expect((await buffer(hinted.stream)).length).toBeGreaterThan(0);
          expect(hinted.contentHash).toBe(hashA);
        } finally {
          hinted.stream.destroy();
          hinted.release();
        }

        const badHint = await vault.openImageForHash(importedA.assetUid, { contentHash: "../not-a-hash", ext: "png", name: "imgA" });
        try {
          expect(spy).toHaveBeenCalledTimes(1);
          expect(badHint.contentHash).toBe(hashA);
        } finally {
          badHint.stream.destroy();
          badHint.release();
        }

        const noHint = await vault.openImageForHash(importedA.assetUid);
        try {
          expect(spy).toHaveBeenCalledTimes(2);
          expect(noHint.contentHash).toBe(hashA);
        } finally {
          noHint.stream.destroy();
          noHint.release();
        }
      } finally {
        await vault.safeEject();
      }
    });
  });

  it("sweeps a 150K synthetic Vault under readPoolSize=1 without starvation or retry loops", async () => {
    await withTempDir("vault-phash-150k-", async (root) => {
      const vaultDir = join(root, "scale150k.vault");
      const backupsDir = join(root, "backups");
      const dbPath = join(vaultDir, "library.db");

      const initSvc = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, inlineReads: true, bypassFreeSpaceCheck: true });
      await initSvc.mount(vaultDir);
      await initSvc.safeEject();

      const db = new Database(dbPath);
      try {
        db.pragma("journal_mode = WAL");
        db.pragma("synchronous = OFF");
        db.pragma("cache_size = -128000");
        db.pragma("temp_store = MEMORY");
        const now = Date.now();
        const insBlob = db.prepare(`
          INSERT INTO blobs (content_hash, size, canonical_ext, width, height, aspect_ratio, phash_version, phash_hi, phash_lo, ref_count, created_seq, gc_state, created_at)
          VALUES (?, 100, ?, 32, 32, 1.0, ?, ?, ?, 1, ?, 'live', ?)
        `);
        const insAsset = db.prepare(`
          INSERT INTO assets (uid, blob_id, name, name_norm, ext, media_type, size, width, height, btime, mtime, modification_time, star, random_key, is_deleted, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 100, 32, 32, ?, ?, ?, 0, ?, 0, ?)
        `);
        db.transaction(() => {
          for (let i = 1; i <= 140_000; i++) {
            const blobId = Number(insBlob.run(sha256Hex(`img-${i}`), "png", VAULT_PHASH_ALGO_VERSION, i, i * 2, i, now).lastInsertRowid);
            insAsset.run(`a_${String(i).padStart(7, "0")}`, blobId, `img_${i}`, `img_${i}`, "png", "image", now, now, now + i, i, now);
          }
          for (let i = 140_001; i <= 150_000; i++) {
            const blobId = Number(insBlob.run(sha256Hex(`vid-${i}`), "mp4", 0, null, null, i, now).lastInsertRowid);
            insAsset.run(`v_${String(i).padStart(7, "0")}`, blobId, `vid_${i}`, `vid_${i}`, "mp4", "video", now, now, now + i, i, now);
          }
          db.prepare("UPDATE library_stats SET total=150000, trash=0, blobs=150000, ready=1 WHERE id=1").run();
          db.prepare("UPDATE meta SET value='150000' WHERE key='mutation_seq'").run();
        })();
      } finally {
        db.close();
      }

      const vault = new VaultApplicationService({
        backupsParentDir: backupsDir,
        readPoolSize: 1,
        inlineReads: false,
        bypassFreeSpaceCheck: true,
        readTimeoutMs: 10_000,
      });
      await vault.mount(vaultDir);
      try {
        const realUids: string[] = [];
        const realHashes = new Set<string>();
        for (let k = 0; k < 8; k++) {
          const val = k < 2 ? 42 : 50 + k * 17;
          const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: val, g: (val * 3) % 255, b: (val * 7) % 255 } } }).png().toBuffer();
          const fp = join(root, `real_${k}.png`);
          await writeFile(fp, png);
          const imported = await vault.importFile({ sourcePath: fp, name: `real_${k}`, ext: "png" });
          realUids.push(imported.assetUid);
          realHashes.add(String((await vault.getAssetDetail(imported.assetUid))!.content_hash));
        }
        const failedHashes: string[] = [];
        for (let k = 0; k < 3; k++) {
          const fp = join(root, `corrupt_${k}.png`);
          await writeFile(fp, Buffer.from(`corrupt-png-${k}`));
          const imported = await vault.importFile({ sourcePath: fp, name: `corrupt_${k}`, ext: "png" });
          failedHashes.push(String((await vault.getAssetDetail(imported.assetUid))!.content_hash));
        }
        for (let k = 0; k < 2; k++) {
          const fp = join(root, `missing_${k}.png`);
          await writeFile(fp, Buffer.from(`missing-png-${k}`));
          const imported = await vault.importFile({ sourcePath: fp, name: `missing_${k}`, ext: "png" });
          const hash = String((await vault.getAssetDetail(imported.assetUid))!.content_hash);
          failedHashes.push(hash);
          await unlink(objectAbsolutePath(vaultDir, hash));
        }

        const pageTimes: number[] = [];
        const readCalls: string[] = [];
        let sweepDone = false;
        const service = new PhashPrecomputeService(() => {
          const base = vaultPhashPrecomputeSource(vault);
          return {
            async getPendingPhashItems(afterId, limit) {
              const tp = performance.now();
              const page = await base.getPendingPhashItems(afterId, limit);
              pageTimes.push(performance.now() - tp);
              if (!Array.isArray(page) && page.nextCursor === null) sweepDone = true;
              return page;
            },
            async readThumbnail(item) {
              readCalls.push(item.id);
              return base.readThumbnail(item);
            },
            saveCachedPhashes: base.saveCachedPhashes,
          };
        }, () => true, () => undefined, 10, 0);

        const searchTimes: number[] = [];
        let searchErrors = 0;
        const sweepPromise = (async () => {
          for (let step = 0; step < 30 && !sweepDone; step += 1) {
            await service.runOnce();
          }
        })();
        const searchPromise = (async () => {
          for (let i = 0; i < 12; i += 1) {
            const ts = performance.now();
            try {
              await vault.searchAssets({ limit: 20 });
              searchTimes.push(performance.now() - ts);
            } catch {
              searchErrors += 1;
            }
          }
        })();
        await Promise.all([sweepPromise, searchPromise]);

        expect(sweepDone).toBe(true);
        expect(Math.max(...pageTimes)).toBeLessThan(1_000);
        expect(searchErrors).toBe(0);
        expect(percentile(searchTimes, 0.99)).toBeLessThan(1_000);
        // 7 unique real blobs + 3 corrupt + 2 missing = 12 reads (duplicate real image only read once).
        expect(readCalls).toHaveLength(12);

        const cached = await vault.getCachedPhashes(realUids);
        expect(cached.size).toBe(8);
        expect(realHashes.size).toBe(7);

        const checkDb = new Database(dbPath, { readonly: true });
        try {
          const rows = checkDb.prepare(
            `SELECT phash_version, phash_hi, phash_lo FROM blobs WHERE content_hash IN (${failedHashes.map(() => "?").join(",")})`,
          ).all(...failedHashes);
          expect(rows).toHaveLength(5);
          for (const row of rows) {
            expect(row).toEqual({ phash_version: VAULT_PHASH_ALGO_VERSION, phash_hi: null, phash_lo: null });
          }
        } finally {
          checkDb.close();
        }

        // Second sweep must perform 0 thumbnail reads and finish cleanly.
        const readsBeforeSecond = readCalls.length;
        sweepDone = false;
        for (let step = 0; step < 30 && !sweepDone; step += 1) {
          await service.runOnce();
        }
        expect(sweepDone).toBe(true);
        expect(readCalls.length).toBe(readsBeforeSecond);
      } finally {
        await vault.safeEject();
      }
    });
  }, 120_000);

  it("stops cleanly mid-batch without leaked leases and backs off on transient errors", async () => {
    await withTempDir("vault-phash-abort-", async (root) => {
      const vaultDir = join(root, "abort.vault");
      const backupsDir = join(root, "backups");
      const vault = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
      await vault.mount(vaultDir);
      try {
        const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
        const fp = join(root, "abort.png");
        await writeFile(fp, png);
        await vault.importFile({ sourcePath: fp, name: "abort_1", ext: "png" });

        let releaseRead!: () => void;
        const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
        let enteredRead!: () => void;
        const readStarted = new Promise<void>((resolve) => { enteredRead = resolve; });

        const abortSvc = new PhashPrecomputeService(() => {
          const base = vaultPhashPrecomputeSource(vault);
          return {
            getPendingPhashItems: base.getPendingPhashItems,
            async readThumbnail(item) {
              enteredRead();
              await gate;
              return base.readThumbnail(item);
            },
            saveCachedPhashes: base.saveCachedPhashes,
          };
        }, () => true, () => undefined);

        const run = abortSvc.runOnce();
        await readStarted;
        const stop = abortSvc.stop();
        releaseRead();
        await Promise.all([run, stop]);

        // Verify transient error backoff stops tight-loop hammering.
        let calls = 0;
        const backoffSvc = new PhashPrecomputeService(() => ({
          async getPendingPhashItems() {
            calls += 1;
            throw new Error("transient read failure");
          },
          readThumbnail: async () => null,
          saveCachedPhashes() {},
        }), () => true, () => undefined, 100, 60_000, 5_000, 60_000);
        await expect(backoffSvc.runOnce()).rejects.toThrow("transient read failure");
        await backoffSvc.runOnce();
        await backoffSvc.runOnce();
        expect(calls).toBe(1);
      } finally {
        await vault.safeEject();
      }
    });
  });
});
