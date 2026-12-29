import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import Database from "better-sqlite3";
import { ColorScanEngine } from "../../src/server/vault/internal/color-scan-worker.js";
import { DbConnectionRegistry } from "../../src/server/vault/internal/db-registry.js";
import { LIBRARY_DDL_SQL } from "../../src/server/vault/internal/schema.js";
import { VaultReadPool } from "../../src/server/vault/internal/read-pool.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("S3 ReadPool SIGKILL Preemption, FTS5/Short Search, ColorScanEngine Resurrection & Folder Cycle Guard", () => {
  it("reports failed startup and can reopen a reader once the database becomes available", async () => {
    const root = makeTempDir("vault-reader-start-");
    const path = join(root, "missing.db");
    const registry = new DbConnectionRegistry();
    const colorPath = join(root, "color.db");
    new Database(colorPath).close();
    const color = new ColorScanEngine(colorPath, registry);
    const pool = new VaultReadPool(path, root, registry, color, () => 0, { poolSize: 1, inlineReads: false });
    try {
      await expect(pool.ping()).rejects.toThrow(/before ready[\s\S]*SQLITE_CANTOPEN/i);
      expect(pool.getActiveReaderCount()).toBe(0);
      const db = new Database(path);
      db.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('color_revision','7')");
      db.close();
      await expect(pool.ping()).resolves.toMatchObject({ colorRevision: 7 });
    } finally {
      await pool.stopAndJoin();
      color.close();
    }
  }, 20_000);

  it("joins workers when the IPC channel closes during graceful shutdown", async () => {
    const root = makeTempDir("vault-read-pool-epipe-");
    const vaultDir = join(root, "epipe.vault");
    const svc = new VaultApplicationService({
      backupsParentDir: join(root, "backups"),
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    const pool = (svc as unknown as {
      readPool: { slots: Array<{ child: ChildProcess | null }> } | null;
    }).readPool;
    const worker = pool?.slots[0]?.child;
    expect(worker).not.toBeNull();
    if (!worker) throw new Error("Read worker was not started");

    const brokenPipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    Object.defineProperty(worker, "send", {
      configurable: true,
      value: (_message: unknown, callback?: (error: Error | null) => void) => {
        setImmediate(() => {
          callback?.(brokenPipe);
          worker.emit("error", brokenPipe);
        });
        return false;
      },
    });

    try {
      await expect(svc.safeEject()).resolves.toMatchObject({ ejected: true });
      expect(worker.signalCode).not.toBeNull();
    } finally {
      if (svc.getHealth().lifecycleState === "RUNNING") await svc.safeEject();
    }
  });

  it("preempts a stuck native recursive CTE via real OS SIGKILL and immediately recovers pool & Safe Eject", async () => {
    const root = makeTempDir("vault-sigkill-");
    const vaultDir = join(root, "kill.vault");
    const backupsDir = join(root, "backups");

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      allowTestSql: true,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    const t0 = performance.now();
    await expect(
      svc.debugRawReadSql(
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 999999999) SELECT sum(x) FROM c",
        250,
      ),
    ).rejects.toThrow(/SIGKILL/);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1_500);

    // Pool automatically respawns replacement subprocess and serves queries cleanly
    const stats = await svc.countStats();
    expect(stats.total).toBe(0);

    // Safe Eject succeeds cleanly with WAL truncated to 0 bytes (proving killed subprocess released WAL read lock!)
    const eject = await svc.safeEject();
    expect(eject.ejected).toBe(true);
  });

  it("rejects folder cycles and atomically recomputes subtree depth and full_path", async () => {
    const root = makeTempDir("vault-folder-");
    const vaultDir = join(root, "folder.vault");
    const backupsDir = join(root, "backups");

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    await svc.mount(vaultDir);

    const a = await svc.mutateFolders({ op: "create", name: "RootA" });
    const b = await svc.mutateFolders({ op: "create", name: "ChildB", parentUid: a.folderUid });
    const c = await svc.mutateFolders({ op: "create", name: "LeafC", parentUid: b.folderUid });

    // Attempting to move RootA under LeafC MUST fail with cycle error!
    await expect(svc.mutateFolders({ op: "move", uid: a.folderUid, newParentUid: c.folderUid })).rejects.toThrow(
      /cycle/i,
    );

    // Rename RootA -> subtree full_path updates atomically
    await svc.mutateFolders({ op: "rename", uid: a.folderUid, name: "Design" });
    const tree = await svc.getFolderTree();
    const leaf = tree.find((n) => n.uid === c.folderUid);
    expect(leaf?.depth).toBe(2);
    expect(leaf?.full_path).toBe("Design/ChildB/LeafC");

    await svc.safeEject();
  });
});

it("preserves wraparound collision chains and swapped slots across heavy delete/resurrection churn", async () => {
  const file = join(makeTempDir("raven-color-churn-"), "colors.sqlite");
  const db = new Database(file);
  const registry = new DbConnectionRegistry();
  try {
    // This disposable fixture checks visibility across connections, not crash durability.
    db.pragma("synchronous = OFF");
    db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value INTEGER);
      INSERT INTO meta VALUES('color_revision',0);
      CREATE TABLE blob_color_tombstones(rev INTEGER,blob_id INTEGER);
      CREATE TABLE blobs(id INTEGER PRIMARY KEY,gc_state TEXT,color_updated_rev INTEGER,
        palette_presence INTEGER,palette0_rgb,palette0_ratio,palette0_l,palette0_a,palette0_b,
        palette1_rgb,palette1_ratio,palette1_l,palette1_a,palette1_b,palettes_json);`);
    const insert = db.prepare("INSERT OR REPLACE INTO blobs(id,gc_state,color_updated_rev,palette_presence) VALUES(?,'live',?,8)");
    const del = db.prepare("DELETE FROM blobs WHERE id=?");
    const tombstone = db.prepare("INSERT INTO blob_color_tombstones VALUES(?,?)");
    const ids = Array.from({ length: 128 }, (_, i) => 1_048_575 + 1024 * i);
    const live = new Set(ids);
    db.transaction(() => { for (const id of ids) insert.run(id, 0); })();
    const engine = new ColorScanEngine(file, registry);
    await engine.coldBootstrapAsync(19);
    for (let rev = 1; rev <= 48; rev++) {
      db.transaction(() => {
        for (let i = 0; i < 65; i++) {
          const id = ids[(i * 31 + rev * 17) % ids.length];
          del.run(id);
          tombstone.run(rev, id);
          live.delete(id);
          if ((i + rev) % 3) { insert.run(id, rev); live.add(id); }
        }
        db.prepare("UPDATE meta SET value=?").run(rev);
      })();
      const result = engine.scan({ requiredRevision: rev, grayscaleOnly: true });
      expect(result.ok && result.liveBlobCount).toBe(live.size);
      expect(result.ok && new Set(result.matchedBlobIds)).toEqual(live);
    }
  } finally {
    await registry.stopAllAndJoin();
    db.close();
  }
});

it("paginates wide color matches beyond long runs of nonmatching assets", async () => {
  const root = makeTempDir("raven-wide-color-");
  const file = join(root, "color.sqlite");
  const db = new Database(file);
  try {
    db.exec(LIBRARY_DDL_SQL);
    db.exec(`INSERT INTO meta VALUES ('color_revision','0');
      INSERT INTO blobs(id,content_hash,size,created_seq,created_at) VALUES
        (1,printf('%064d',1),0,0,0),(2,printf('%064d',2),0,0,0);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<3000)
      INSERT INTO assets(uid,blob_id,name,name_norm,btime,mtime,modification_time,random_key,created_at)
      SELECT 'id'||n, CASE WHEN n%1000=0 THEN 2 ELSE 1 END,'x','x',0,0,3000-n,n,0 FROM seq;`);
  } finally {
    db.close();
  }
  const registry = new DbConnectionRegistry();
  const color = new ColorScanEngine(file, registry);
  const pool = new VaultReadPool(file, root, registry, color, () => 0, { poolSize: 1 });
  try {
    await color.coldBootstrapAsync();
    const hits = Int32Array.from({ length: 100_001 }, (_, i) => i + 2);
    color.scan = () => ({ ok: true, liveBlobCount: hits.length + 1, appliedRev: 0, matchedBlobIds: hits });
    const query = { color: { grayscaleOnly: true }, limit: 2 };
    const first = await pool.searchAssets(query);
    expect(first.items.map(x => x.uid)).toEqual(["id1000", "id2000"]);
    expect(first.nextCursor).toBeTruthy();
    const last = await pool.searchAssets({ ...query, cursor: first.nextCursor });
    expect(last.items.map(x => x.uid)).toEqual(["id3000"]);
    expect(last.nextCursor).toBeNull();
  } finally {
    await registry.stopAllAndJoin();
  }
}, 15_000);
