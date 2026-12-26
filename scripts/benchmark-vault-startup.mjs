import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

// Pass one or more compiled server directories. Each receives its own disposable Vault.
const builds = process.argv.slice(2);
if (!builds.length) builds.push("dist-server");
const blobs = Number(process.env.BENCH_BLOBS ?? 18000);
assert.ok(Number.isSafeInteger(blobs) && blobs >= 12 && blobs <= 1_000_000);
const assets = blobs * 5;
const root = await mkdtemp(join(tmpdir(), "vault-startup-"));
try {
  const fixtures = [];
  for (const [i, build] of builds.entries()) {
    const { VaultApplicationService } = await import(pathToFileURL(resolve(build, "vault/vault-application-service.js")).href);
    const onMountStage = process.env.TRACE_MOUNT ? stage => console.error(stage, performance.now()) : undefined;
    const service = new VaultApplicationService({ onMountStage, backupsParentDir: join(root, String(i), "backups"), bypassFreeSpaceCheck: true });
    const path = join(root, String(i), "test.vault");
    await service.mount(path);
    await service.safeEject();
    const db = new Database(join(path, "library.db"));
    try {
      db.exec(`BEGIN;
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${blobs})
        INSERT INTO blobs(content_hash,size,created_seq,created_at,ref_count) SELECT printf('%064x',i),1,i,i,5 FROM n;
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${assets})
        INSERT INTO assets(uid,blob_id,name,name_norm,btime,mtime,modification_time,random_key,created_at)
          SELECT 'a'||i,1+(i-1)%${blobs},'photo','photo',i,i,i,i,i FROM n;
        COMMIT;`);
      if (onMountStage) console.error("database bytes", db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true }));
    } finally { db.close(); }
    fixtures.push({ service, path, build });
  }
  for (let trial = 0; trial <= 5; trial++) {
    for (const { service, path, build } of fixtures) {
      const start = performance.now();
      if (process.env.TRACE_MOUNT) console.error("mount-start", start);
      await service.mount(path);
      try {
        const mounted = performance.now();
        const page = await service.searchAssets({ limit: 60 });
        const firstPage = performance.now();
        assert.equal(page.items.length, 60);
        assert.equal(page.items[0].uid, `a${assets}`);
        const stats = await service.countStats();
        assert.deepEqual([stats.total, stats.trash, stats.blobs], [assets, 0, blobs]);
        console.log(JSON.stringify({ build, assets, blobs, trial, mountMs: mounted-start, firstPageMs: firstPage-start, withStatsMs: performance.now()-start }));
      } finally { await service.safeEject(); }
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
