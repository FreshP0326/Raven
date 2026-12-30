import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { postUrl as galleryPostUrl } from "../../src/server/creator-gallery.js";
import { isPrivateOrLocalHost, postKey, resolvePostUrl } from "../../src/server/creator-keys.js";
import { durableUnlink } from "../../src/server/vault/internal/portability-fs.js";
import { initLibrarySchema, VAULT_DB_USER_VERSION, VAULT_PHASH_ALGO_VERSION } from "../../src/server/vault/internal/schema.js";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import { isViewerProcess } from "../../scripts/raven-service.mjs";

const HEAVY_RE = /(?:^|[\\/])node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(sharp|undici|file-type|socks|ipaddr\.js|parse5|ag-psd|fontkit)(?:[\\/]|$)/;

async function writeModuleHook(dir: string): Promise<string> {
  const hookPath = join(dir, "module-hook.mjs");
  await writeFile(
    hookPath,
    `import { registerHooks } from "node:module";
const seen = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved?.url && !seen.has(resolved.url)) {
      seen.add(resolved.url);
      process.stderr.write("MOD:" + resolved.url + "\\n");
    }
    return resolved;
  },
});
`,
    "utf8",
  );
  return hookPath;
}

function extractHeavyModules(stderr: string): string[] {
  const found = new Set<string>();
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith("MOD:")) continue;
    const normalized = line.slice(4).replace(/^file:\/\//, "").replaceAll("/", "\\");
    const match = HEAVY_RE.exec(normalized);
    if (match) found.add(match[1]);
  }
  return [...found];
}

async function createTempVault(root: string, name = "test.vault") {
  const vaultPath = join(root, name);
  const backupsParentDir = join(root, "backups-" + name);
  const service = new VaultApplicationService({ backupsParentDir, bypassFreeSpaceCheck: true, readPoolSize: 1 });
  await service.mount(vaultPath);
  await service.safeEject();
  return { vaultPath, backupsParentDir, dbPath: join(vaultPath, "library.db") };
}

describe("10WH PR4: startup imports, mount recovery, schema fast-path, and desktop helpers", () => {
  it("keeps creator-keys zero-dep helpers exact and re-exported by creator-gallery", () => {
    expect(postKey({ provider: "pixiv", id: "123", page: 2 })).toBe("pixiv:123:p2");
    expect(postKey({ provider: "danbooru", id: "456" })).toBe("danbooru:456");

    const blocked = [
      "",
      "localhost",
      "foo.localhost",
      "printer.local",
      "svc.internal",
      "nas.lan",
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.2",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.10",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
      "[::]",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.1.1",
      "2001:db8::1",
      "2001::1",
      "2002:c000:0204::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "not::valid::ipv6",
    ];
    for (const host of blocked) {
      expect(isPrivateOrLocalHost(host), `expected blocked: ${host}`).toBe(true);
    }

    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "172.32.0.1",
      "100.128.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
      "www.pixiv.net",
      "danbooru.donmai.us",
    ];
    for (const host of allowed) {
      expect(isPrivateOrLocalHost(host), `expected allowed: ${host}`).toBe(false);
    }

    const samplePost = { provider: "pixiv" as const, id: "9876", md5: "", rating: "s", tags: [] };
    const opts = {
      validateGalleryUrl: (u: string) => u,
      createInputError: (m: string) => new Error(m),
    };
    expect(resolvePostUrl(samplePost, opts)).toBe(galleryPostUrl(samplePost));
    expect(
      resolvePostUrl({ ...samplePost, postUrl: "https://example.com/art/1" }, opts),
    ).toBe("https://example.com/art/1");
    expect(() =>
      resolvePostUrl({ ...samplePost, postUrl: "https://127.0.0.1/secret" }, opts),
    ).toThrow("无效的作品地址");
    expect(() =>
      resolvePostUrl({ ...samplePost, postUrl: "https://[::1]/secret" }, opts),
    ).toThrow("无效的作品地址");
  });

  it("loads zero heavy native/network packages in read workers and creator/profile modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "raven-10wh-imports-"));
    try {
      const hookPath = await writeModuleHook(root);
      const { dbPath } = await createTempVault(root);

      const workerCandidates = [
        resolve("src/server/vault/internal/read-worker-process.ts"),
        resolve("dist-server/vault/internal/read-worker-process.js"),
      ].filter((p) => existsSync(p));
      expect(workerCandidates.length).toBeGreaterThan(0);

      for (const workerPath of workerCandidates) {
        const child = spawn(
          process.execPath,
          ["--import", pathToFileURL(hookPath).href, workerPath, dbPath],
          { stdio: ["ignore", "pipe", "pipe", "ipc"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        try {
          const msg = await new Promise<{ ready?: boolean }>((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`worker ready timeout (${workerPath}): ${stderr}`)), 15_000);
            child.once("message", (m) => {
              clearTimeout(timer);
              res(m as { ready?: boolean });
            });
            child.once("exit", (code) => {
              clearTimeout(timer);
              rej(new Error(`worker exited ${code} (${workerPath}): ${stderr}`));
            });
          });
          expect(msg.ready).toBe(true);
          await new Promise<void>((res) => {
            child.once("message", () => res());
            child.send({ id: 1, op: "shutdown" });
          });
          await new Promise<void>((res) => child.once("exit", () => res()));
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        expect(extractHeavyModules(stderr), `heavy modules in ${workerPath}`).toEqual([]);
      }

      const tsxLoader = pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href;
      // Direct bare Node 24 type-stripping check for zero-dep creator-keys.ts.
      const keysChild = spawn(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, "-e", "import(process.argv[1]).then(() => process.exit(0))", pathToFileURL(resolve("src/server/creator-keys.ts")).href],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let keysStderr = "";
      keysChild.stderr.on("data", (chunk) => {
        keysStderr += chunk.toString("utf8");
      });
      const keysCode = await new Promise<number | null>((res) => keysChild.once("exit", res));
      expect(keysCode, `bare Node 24 import failed for creator-keys.ts: ${keysStderr}`).toBe(0);
      expect(extractHeavyModules(keysStderr), "heavy modules in src/server/creator-keys.ts").toEqual([]);

      const targets = [
        "vault/internal/creator-sync",
        "vault/internal/creator-scan",
        "vault/internal/creator-review",
        "library-profiles",
        "library-engine-manager",
        "vault/index",
      ];
      for (const rel of targets) {
        const compiledPath = resolve("dist-server", `${rel}.js`);
        const useCompiled = existsSync(compiledPath);
        const targetPath = useCompiled ? compiledPath : resolve("src/server", `${rel}.ts`);
        const args = useCompiled
          ? ["--import", pathToFileURL(hookPath).href, "-e", "import(process.argv[1]).then(() => process.exit(0))", pathToFileURL(targetPath).href]
          : ["--import", tsxLoader, "--import", pathToFileURL(hookPath).href, "-e", "import(process.argv[1]).then(() => process.exit(0))", pathToFileURL(targetPath).href];
        const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        const code = await new Promise<number | null>((res) => child.once("exit", res));
        expect(code, `import failed for ${targetPath}: ${stderr}`).toBe(0);
        expect(extractHeavyModules(stderr), `heavy modules in ${targetPath}`).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }, 30_000);

  it("handles 100K+ derived_jobs and deleting blobs cleanly during mount", async () => {
    const root = await mkdtemp(join(tmpdir(), "raven-10wh-huge-"));
    try {
      const { vaultPath, backupsParentDir, dbPath } = await createTempVault(root, "huge.vault");
      const protectedOnDiskHash = createHash("sha256").update("protected-on-disk").digest("hex");
      const unprotectedOnDiskHash = createHash("sha256").update("unprotected-on-disk").digest("hex");
      const protectedMissingHash = createHash("sha256").update("protected-missing").digest("hex");

      const writeObj = async (hash: string, content: string) => {
        const dir = join(vaultPath, "objects", hash.slice(0, 2), hash.slice(2, 3));
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, hash), content, "utf8");
      };
      await writeObj(protectedOnDiskHash, "protected-on-disk");
      await writeObj(unprotectedOnDiskHash, "unprotected-on-disk");

      const db = new Database(dbPath);
      try {
        db.exec(`BEGIN;
          WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=10000)
          INSERT INTO blobs(content_hash,size,created_seq,created_at,ref_count) SELECT printf('%064x',i),1,i,i,1 FROM n;
          WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=100000)
          INSERT INTO derived_jobs(blob_id,kind,variant_key,status,updated_at)
          SELECT 1+((i-1)%10000),
            CASE (i%4) WHEN 0 THEN 'thumb' WHEN 1 THEN 'palette' WHEN 2 THEN 'phash' ELSE 'design_preview' END,
            'v'||((i-1)/10000),
            CASE WHEN i<=5 THEN 'running' WHEN i%3=0 THEN 'done' ELSE 'pending' END,
            i
          FROM n;
          COMMIT;`);
        const insertDeleting = db.prepare(
          `INSERT INTO blobs(content_hash,size,ref_count,created_seq,unreferenced_seq,gc_state,gc_generation,gc_marked_at,created_at)
           VALUES (?,1,0,20000,20001,'deleting',1,20001,20000)`,
        );
        insertDeleting.run(protectedOnDiskHash);
        insertDeleting.run(unprotectedOnDiskHash);
        insertDeleting.run(protectedMissingHash);
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }

      // Mark protected hashes in protection.db.
      const vaultIdDb = new Database(dbPath, { readonly: true });
      const vaultId = String(vaultIdDb.prepare("SELECT value FROM meta WHERE key='vault_id'").pluck().get());
      vaultIdDb.close();
      const protDb = new Database(join(backupsParentDir, vaultId, "protection.db"));
      try {
        const now = Date.now();
        protDb
          .prepare(
            `INSERT INTO snapshots(id,kind,vault_id,incarnation_id,vault_epoch,schema_version,state,mutation_seq,relative_file,db_sha256,object_count,objects_indexed,created_at,expires_at)
             VALUES ('snap-prot','manual',?,'inc-1',1,1,'PUBLISHED',0,'snap-prot.db','${"0".repeat(64)}',2,1,?,?)`,
          )
          .run(vaultId, now, now + 86_400_000);
        const insObj = protDb.prepare("INSERT INTO snapshot_objects(snapshot_id,content_hash,size) VALUES ('snap-prot',?,1)");
        insObj.run(protectedOnDiskHash);
        insObj.run(protectedMissingHash);
      } finally {
        protDb.close();
      }

      const service = new VaultApplicationService({ backupsParentDir, bypassFreeSpaceCheck: true, readPoolSize: 1 });
      await service.mount(vaultPath);
      await service.safeEject();

      const verifyDb = new Database(dbPath, { readonly: true });
      try {
        expect(verifyDb.prepare("SELECT COUNT(*) FROM derived_jobs WHERE status='running'").pluck().get()).toBe(0);
        expect(verifyDb.prepare("SELECT gc_state FROM blobs WHERE content_hash=?").pluck().get(protectedOnDiskHash)).toBe("pending_gc");
        expect(verifyDb.prepare("SELECT 1 FROM blobs WHERE content_hash=?").get(unprotectedOnDiskHash)).toBeUndefined();
        expect(verifyDb.prepare("SELECT gc_state FROM blobs WHERE content_hash=?").pluck().get(protectedMissingHash)).toBe("deleting");
        expect(Number(verifyDb.prepare("SELECT value FROM meta WHERE key='color_revision'").pluck().get())).toBeGreaterThanOrEqual(1);
        expect(verifyDb.prepare("SELECT COUNT(*) FROM blob_color_tombstones").pluck().get()).toBe(1);
      } finally {
        verifyDb.close();
      }
      expect(existsSync(join(vaultPath, "objects", unprotectedOnDiskHash.slice(0, 2), unprotectedOnDiskHash.slice(2, 3), unprotectedOnDiskHash))).toBe(false);
      expect(existsSync(join(vaultPath, "objects", protectedOnDiskHash.slice(0, 2), protectedOnDiskHash.slice(2, 3), protectedOnDiskHash))).toBe(true);

      // Clean remount on the same 100K derived_jobs vault must succeed quickly.
      const t0 = performance.now();
      await service.mount(vaultPath);
      const remountMs = performance.now() - t0;
      await service.safeEject();
      expect(remountMs).toBeLessThan(15_000);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }, 30_000);

  it("works on constrained devices with readPoolSize: 1 and inlineReads: false", async () => {
    const root = await mkdtemp(join(tmpdir(), "raven-10wh-small-"));
    const sample = join(root, "sample.txt");
    await writeFile(sample, "hello-10wh", "utf8");
    const service = new VaultApplicationService({
      backupsParentDir: join(root, "backups"),
      bypassFreeSpaceCheck: true,
      readPoolSize: 1,
      inlineReads: false,
    });
    try {
      await service.mount(join(root, "small.vault"));
      await service.importFile({ sourcePath: sample, name: "hello", tags: ["test"] });
      const search = await service.searchAssets({ limit: 10 });
      expect(search.items.length).toBe(1);
      const stats = await service.countStats();
      expect(stats).toMatchObject({ total: 1, trash: 0, blobs: 1 });
      const creators = await service.listCreators();
      expect(Array.isArray(creators.creators)).toBe(true);
      await service.safeEject();
    } finally {
      if (service.getHealth().lifecycleState === "RUNNING") await service.safeEject();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }, 30_000);

  it("replays all 4 staging/publish-* recovery cases cleanly on mount", async () => {
    const root = await mkdtemp(join(tmpdir(), "raven-10wh-staging-"));
    try {
      const { vaultPath, backupsParentDir, dbPath } = await createTempVault(root, "staging.vault");
      const stagingDir = join(vaultPath, "staging");
      await mkdir(stagingDir, { recursive: true });

      const replayPayload = Buffer.from("replay-missing-object");
      const replayHash = createHash("sha256").update(replayPayload).digest("hex");

      const redundantPayload = Buffer.from("redundant-existing-object");
      const redundantHash = createHash("sha256").update(redundantPayload).digest("hex");

      const uncommittedPayload = Buffer.from("uncommitted-object");
      const uncommittedHash = createHash("sha256").update(uncommittedPayload).digest("hex");

      const corruptExpectedHash = "b".repeat(64);

      const db = new Database(dbPath);
      try {
        const ins = db.prepare(
          "INSERT INTO blobs(content_hash,size,ref_count,created_seq,created_at) VALUES (?,?,1,?,?)",
        );
        ins.run(replayHash, replayPayload.length, 1, 1);
        ins.run(redundantHash, redundantPayload.length, 2, 2);
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }

      const redundantObjPath = join(vaultPath, "objects", redundantHash.slice(0, 2), redundantHash.slice(2, 3), redundantHash);
      await mkdir(join(vaultPath, "objects", redundantHash.slice(0, 2), redundantHash.slice(2, 3)), { recursive: true });
      await writeFile(redundantObjPath, redundantPayload);

      await writeFile(join(stagingDir, `publish-${replayHash}-1.tmp`), replayPayload);
      await writeFile(join(stagingDir, `publish-${redundantHash}-2.tmp`), redundantPayload);
      await writeFile(join(stagingDir, `publish-${uncommittedHash}-3.tmp`), uncommittedPayload);
      await writeFile(join(stagingDir, `publish-${corruptExpectedHash}-4.tmp`), "corrupt-bytes");

      const service = new VaultApplicationService({ backupsParentDir, bypassFreeSpaceCheck: true, readPoolSize: 1 });
      await service.mount(vaultPath);
      await service.safeEject();

      const replayObjPath = join(vaultPath, "objects", replayHash.slice(0, 2), replayHash.slice(2, 3), replayHash);
      expect(existsSync(replayObjPath)).toBe(true);
      expect(await readFile(replayObjPath)).toEqual(replayPayload);
      expect(existsSync(join(stagingDir, `publish-${replayHash}-1.tmp`))).toBe(false);
      expect(existsSync(join(stagingDir, `publish-${redundantHash}-2.tmp`))).toBe(false);
      expect(existsSync(join(stagingDir, `publish-${uncommittedHash}-3.tmp`))).toBe(false);
      expect(existsSync(join(stagingDir, `publish-${corruptExpectedHash}-4.tmp`))).toBe(false);
      const { readdir } = await import("node:fs/promises");
      const quarantined = await readdir(join(stagingDir, "quarantine"));
      expect(quarantined.some((f) => f.includes(`bad_staging_publish-${corruptExpectedHash}-4.tmp`))).toBe(true);

      // Clean mount with zero publish-* files.
      await service.mount(vaultPath);
      await service.safeEject();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }, 30_000);

  it("never skips initLibrarySchema migrations when user_version, indexes, triggers, or meta are stale", () => {
    const db = new Database(":memory:");
    try {
      const initial = initLibrarySchema(db);
      expect(db.pragma("user_version", { simple: true })).toBe(VAULT_DB_USER_VERSION);
      expect(initLibrarySchema(db)).toEqual(initial);

      // Stale user_version = 0
      db.pragma("user_version = 0");
      expect(initLibrarySchema(db)).toEqual(initial);
      expect(db.pragma("user_version", { simple: true })).toBe(VAULT_DB_USER_VERSION);

      // Missing indexes with current user_version
      db.exec("DROP INDEX idx_derived_jobs_lease; DROP INDEX idx_blobs_gc;");
      initLibrarySchema(db);
      const indexes = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").pluck().all() as string[]),
      );
      expect(indexes.has("idx_derived_jobs_lease")).toBe(true);
      expect(indexes.has("idx_blobs_gc")).toBe(true);

      // Missing trigger with current user_version
      db.exec("DROP TRIGGER stats_asset_insert;");
      initLibrarySchema(db);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='stats_asset_insert'").get()).toBeTruthy();

      // Missing extended_formats_v1 meta flag
      db.prepare("DELETE FROM meta WHERE key='extended_formats_v1'").run();
      initLibrarySchema(db);
      expect(db.prepare("SELECT value FROM meta WHERE key='extended_formats_v1'").pluck().get()).toBe("1");

      // Stale phash_algo_version
      db.prepare("UPDATE meta SET value='0' WHERE key='phash_algo_version'").run();
      initLibrarySchema(db);
      expect(db.prepare("SELECT value FROM meta WHERE key='phash_algo_version'").pluck().get()).toBe(String(VAULT_PHASH_ALGO_VERSION));

      // Legacy 2-column PK on creator_extra_sources
      db.exec(`DROP TABLE creator_extra_sources;
        CREATE TABLE creator_extra_sources(creator_id TEXT, provider TEXT, tag TEXT, last_sync TEXT, PRIMARY KEY(creator_id, provider));`);
      initLibrarySchema(db);
      const extraSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='creator_extra_sources'").pluck().get());
      expect(/PRIMARY\s+KEY\s*\(\s*creator_id\s*,\s*provider\s*,\s*tag\s*\)/i.test(extraSql)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("supports unlink-first durableUnlink including missing and read-only files", async () => {
    const root = await mkdtemp(join(tmpdir(), "raven-10wh-unlink-"));
    try {
      const normal = join(root, "normal.bin");
      await writeFile(normal, "abc");
      expect(await durableUnlink(normal)).toBe(true);
      expect(existsSync(normal)).toBe(false);

      expect(await durableUnlink(normal, { ignoreMissing: true })).toBe(false);
      await expect(durableUnlink(normal)).rejects.toMatchObject({ code: "ENOENT" });

      const readonlyFile = join(root, "readonly.bin");
      await writeFile(readonlyFile, "ro");
      await chmod(readonlyFile, 0o444);
      expect(await durableUnlink(readonlyFile)).toBe(true);
      expect(existsSync(readonlyFile)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  });

  it("verifies viewer processes accurately under parallel and repeated calls", async () => {
    const marker = `/tmp/raven-10wh-viewer-${Date.now()}/dist-server/index.js`;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", marker], { stdio: "ignore" });
    try {
      await new Promise((res) => child.once("spawn", res));
      expect(child.pid).toBeTruthy();
      const baseCfg = {
        localUrl: "http://127.0.0.1:0",
        root: "C:/raven",
        dataDir: "C:/raven/data",
        port: 0,
        host: "127.0.0.1",
        publicUrl: null,
        serverPath: marker,
        ownerPath: "C:/raven/data/entry-service.json",
        lockPath: "C:/raven/data/entry-service.lock",
        stopPath: "C:/raven/data/entry-service-stop.json",
      };
      const [mismatch, match] = await Promise.all([
        isViewerProcess(child.pid!, { ...baseCfg, serverPath: "wrong/dist-server/index.js" }),
        isViewerProcess(child.pid!, baseCfg),
      ]);
      expect(mismatch).toBe(false);
      expect(match).toBe(true);
      // Cached second call should agree immediately.
      expect(await isViewerProcess(child.pid!, baseCfg)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((res) => child.once("exit", res));
        child.kill("SIGKILL");
        await exited;
      }
    }
  }, 10_000);
});
