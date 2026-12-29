import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";
import { migrateEagleToVault, VaultApplicationService } from "../../src/server/vault/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function buildSyntheticEagleLibrary(
  eagleDir: string,
  opts: { totalItems: number; uniqueRatio?: number; trashedCount?: number },
): void {
  const imagesDir = join(eagleDir, "images");
  mkdirSync(imagesDir, { recursive: true });

  const folders = [
    {
      id: "F_ROOT_A",
      name: "Character",
      children: [
        { id: "F_A_1", name: "Portraits", children: [{ id: "F_A_1_1", name: "Lighting" }] },
        { id: "F_A_2", name: "Costumes" },
      ],
    },
    {
      id: "F_ROOT_B",
      name: "Environment",
      children: [
        { id: "F_B_1", name: "SciFi" },
        { id: "F_B_2", name: "Fantasy" },
      ],
    },
  ];
  const folderIds = ["F_ROOT_A", "F_A_1", "F_A_1_1", "F_A_2", "F_ROOT_B", "F_B_1", "F_B_2"];
  const tagsGroups = [
    { id: "TG_1", name: "Style", color: "blue", tags: ["cyberpunk", "anime", "concept"] },
    { id: "TG_2", name: "Quality", color: "green", tags: ["masterpiece", "wip"] },
  ];

  writeFileSync(join(eagleDir, "metadata.json"), JSON.stringify({ folders, tagsGroups }));
  writeFileSync(join(eagleDir, "mtime.json"), JSON.stringify({ all: opts.totalItems }));

  const uniqueCount = Math.max(1, Math.floor(opts.totalItems * (opts.uniqueRatio ?? 0.8)));
  const trashedCount = opts.trashedCount ?? Math.floor(opts.totalItems * 0.05);
  const baseChunk = Buffer.alloc(512, 0x42);

  for (let i = 0; i < opts.totalItems; i++) {
    const id = `EAGLE_${String(i).padStart(6, "0")}`;
    const infoDir = join(imagesDir, `${id}.info`);
    mkdirSync(infoDir, { recursive: true });

    // Generate deterministic content with controlled dedup ratio (items >= uniqueCount reuse earlier payloads)
    const contentIdx = i % uniqueCount;
    const payload = Buffer.concat([Buffer.from(`PAYLOAD-${contentIdx}-`), baseChunk]);
    const fileName = `Artwork_${i}.png`;
    writeFileSync(join(infoDir, fileName), payload);
    // Include an Eagle thumbnail sidecar to ensure the migration engine NEVER picks it as the original payload!
    writeFileSync(join(infoDir, `Artwork_${i}_thumbnail.png`), Buffer.from("TINY_THUMB_SHOULD_SKIP"));

    const isDeleted = i < trashedCount;
    const meta = {
      id,
      name: `Artwork_${i}`,
      ext: "png",
      width: i % 2 === 0 ? 1920 : 1080,
      height: i % 2 === 0 ? 1080 : 1080,
      star: i % 6,
      tags: i % 3 === 0 ? ["cyberpunk", "masterpiece"] : ["anime", "concept"],
      folders: [folderIds[i % folderIds.length]],
      annotation: i % 10 === 0 ? `光影参考笔记 batch-${i}` : "",
      url: i % 5 === 0 ? `https://artstation.com/artwork/${i}` : "",
      btime: 1_700_000_000_000 + i * 1000,
      mtime: 1_700_000_000_000 + i * 1000,
      modificationTime: 1_700_000_000_000 + i * 2000,
      palettes: [{ color: [(i * 37) % 256, (i * 73) % 256, (i * 19) % 256], ratio: 0.72 }],
      isDeleted,
    };
    writeFileSync(join(infoDir, "metadata.json"), JSON.stringify(meta));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Eagle to Vault migration", () => {
  it("previews without writes and preserves folders, tags, search, deduplication and trash across replays", async () => {
    const root = makeTempDir("vault-migrate-bench-");
    const eagleDir = join(root, "Source.library");
    const vaultDir = join(root, "Source.vault");
    const backupsDir = join(root, "backups");

    buildSyntheticEagleLibrary(eagleDir, { totalItems: 25, uniqueRatio: 0.8, trashedCount: 2 });

    const paths = { sourceEagleDir: eagleDir, destVaultDir: vaultDir, backupsParentDir: backupsDir };
    const preview = await migrateEagleToVault({ ...paths, dryRun: true });
    expect(preview).toMatchObject({ discoveredFolders: 7, discoveredItems: 25 });
    expect(existsSync(vaultDir)).toBe(false);

    const report = await migrateEagleToVault({
      ...paths, concurrency: 8, batchSize: 8, bypassFreeSpaceCheck: true,
    });
    expect(report.dryRun).toBe(false);
    expect(report.cancelled).toBe(false);
    expect(report.auditOk).toBe(true);
    expect(report.discoveredFolders).toBe(7);
    expect(report.discoveredTagGroups).toBe(2);
    expect(report.discoveredItems).toBe(25);
    expect(report.importedItems).toBe(25);
    expect(report.deduplicatedItems).toBe(5);
    expect(report.failedItems).toEqual([]);
    const replay = await migrateEagleToVault({ ...paths, bypassFreeSpaceCheck: true });
    expect(replay).toMatchObject({ importedItems: 0, skippedAlreadyMigrated: 25, failedItems: [], auditOk: true });
    // Safe-ejected cleanly at end of migration
    expect(existsSync(join(vaultDir, "library.db-shm"))).toBe(false);

    const svc = new VaultApplicationService({
      backupsParentDir: backupsDir,
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    try {
      await svc.mount(vaultDir);
      const stats = await svc.countStats();
      expect(stats.total).toBe(23);
      expect(stats.trash).toBe(2);
      expect(stats.blobs).toBe(20);

      const folders = await svc.getFolderTree();
      expect(folders).toHaveLength(7);
      const deepFolder = folders.find((f) => f.uid === "F_A_1_1");
      expect(deepFolder?.full_path).toBe("Character/Portraits/Lighting");

      const tagGroups = await svc.listTagGroups();
      expect(tagGroups).toHaveLength(2);
      expect(tagGroups.find((g) => g.name === "Style")?.tags).toContain("cyberpunk");

      const searchRes = await svc.searchAssets({ terms: ["光影参考笔记", "batch-10"] });
      expect(searchRes.items.map((i) => i.uid)).toEqual(["EAGLE_000010"]);
    } finally {
      await svc.safeEject().catch(() => {});
    }
  }, 30_000);

  it("supports cooperative AbortSignal cancellation and O(1) resumability with zero duplicates", async () => {
    const root = makeTempDir("vault-migrate-resume-");
    const eagleDir = join(root, "Resume.library");
    const vaultDir = join(root, "Resume.vault");
    const backupsDir = join(root, "backups");

    buildSyntheticEagleLibrary(eagleDir, { totalItems: 60, uniqueRatio: 1.0, trashedCount: 0 });

    const controller = new AbortController();
    const firstPass = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: vaultDir,
      backupsParentDir: backupsDir,
      concurrency: 1,
      batchSize: 10,
      bypassFreeSpaceCheck: true,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.phase === "migrating" && p.importedItems >= 10) {
          controller.abort();
        }
      },
    });

    expect(firstPass.cancelled).toBe(true);
    expect(firstPass.importedItems).toBeGreaterThan(0);
    expect(firstPass.importedItems).toBeLessThan(60);
    expect(existsSync(join(vaultDir, "library.db-shm"))).toBe(false);

    // Resume on exact same destination Vault -> skips already-committed items in O(1) and finishes cleanly!
    const secondPass = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: vaultDir,
      backupsParentDir: backupsDir,
      concurrency: 8,
      batchSize: 20,
      bypassFreeSpaceCheck: true,
    });

    expect(secondPass.cancelled).toBe(false);
    expect(secondPass.auditOk).toBe(true);
    expect(secondPass.skippedAlreadyMigrated).toBe(firstPass.importedItems);
    expect(secondPass.importedItems + secondPass.skippedAlreadyMigrated).toBe(60);
    expect(secondPass.failedItems).toEqual([]);
  }, 20_000);

  it("handles Eagle libraries with > 500 folders (exceeding MAX_ITEMS_PER_TX) via automatic topological slicing", async () => {
    const root = makeTempDir("vault-migrate-many-folders-");
    const eagleDir = join(root, "ManyFolders.library");
    const vaultDir = join(root, "ManyFolders.vault");
    const backupsDir = join(root, "backups");
    mkdirSync(join(eagleDir, "images"), { recursive: true });

    // Create 650 nested folders (> MAX_ITEMS_PER_TX = 500)
    const folders = Array.from({ length: 130 }, (_, i) => ({
      id: `ROOT_${i}`,
      name: `Category_${i}`,
      children: Array.from({ length: 4 }, (__, j) => ({
        id: `CHILD_${i}_${j}`,
        name: `Sub_${j}`,
      })),
    }));
    writeFileSync(join(eagleDir, "metadata.json"), JSON.stringify({ folders, tagsGroups: [] }));
    writeFileSync(join(eagleDir, "mtime.json"), JSON.stringify({ all: 0 }));

    const report = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: vaultDir,
      backupsParentDir: backupsDir,
      bypassFreeSpaceCheck: true,
    });
    expect(report.auditOk).toBe(true);
    expect(report.discoveredFolders).toBe(650);

    const svc = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
    try {
      await svc.mount(vaultDir);
      const tree = await svc.getFolderTree();
      expect(tree).toHaveLength(650);
      expect(tree.find((f) => f.uid === "CHILD_129_3")?.full_path).toBe("Category_129/Sub_3");
    } finally {
      await svc.safeEject().catch(() => {});
    }
  });

  it("supports zero-copy hardlink transferMode (surviving source Eagle deletion cleanly) with full CAS audit", async () => {
    const root = makeTempDir("vault-migrate-hardlink-");
    const eagleDir = join(root, "Hardlink.library");
    const vaultDir = join(root, "Hardlink.vault");
    const backupsDir = join(root, "backups");

    buildSyntheticEagleLibrary(eagleDir, { totalItems: 8, uniqueRatio: 0.75, trashedCount: 1 });

    const report = await migrateEagleToVault({
      sourceEagleDir: eagleDir,
      destVaultDir: vaultDir,
      backupsParentDir: backupsDir,
      transferMode: "hardlink",
      concurrency: 4,
      batchSize: 100,
      bypassFreeSpaceCheck: true,
    });
    expect(report.transferMode).toBe("hardlink");
    expect(report.auditOk).toBe(true);
    expect(report.importedItems).toBe(8);
    expect(report.deduplicatedItems).toBe(2);

    // Deleting the entire source Eagle library MUST NOT affect the hardlinked Vault CAS objects!
    rmSync(eagleDir, { recursive: true, force: true });
    const svc = new VaultApplicationService({ backupsParentDir: backupsDir, readPoolSize: 1, bypassFreeSpaceCheck: true });
    try {
      await svc.mount(vaultDir);
      const deepAudit = await svc.runAudit({ verifyObjectHashes: true });
      expect(deepAudit.ok).toBe(true);
      expect(deepAudit.checkedBlobs).toBe(6);
    } finally {
      await svc.safeEject().catch(() => {});
    }
  }, 20_000);

  it("exposes preview, async start, live status polling & auto-profile registration over HTTP control plane", async () => {
    const root = makeTempDir("vault-migrate-http-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "HttpSource.library");
    const existingVaultDir = join(root, "Active.vault");
    const migratedVaultDir = join(root, "Migrated.vault");

    buildSyntheticEagleLibrary(eagleDir, { totalItems: 12, uniqueRatio: 0.75, trashedCount: 1 });

    const profiles = new LibraryProfileStore(dataDir, eagleDir);
    const activeVaultProfile = await profiles.createVault(existingVaultDir, "Active Vault");
    await profiles.activate(activeVaultProfile.id);

    const engineManager = new LibraryEngineManager(profiles, dataDir, {
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    expect((await engineManager.tryMountActiveOnStartup()).ok).toBe(true);

    const app = Fastify();
    await app.register(cookie);
    const authStore = new SessionStore(createSessionStorePath(dataDir), 3600);
    const authService = new AuthService(authStore, "unit-test-secret-key-32-chars-minimum!", false);
    const authRoutes = registerAuthSessionRoutes(app, authService);
    app.addHook("onClose", () => authStore.close());
    registerVaultHttpServer(app, profiles, engineManager, {
      adminPassword: "strong-test-password-123",
      guestPassword: "",
      sessionSecret: "unit-test-secret-key-32-chars-minimum!",
      sessionTtlSeconds: 3600,
      secureCookies: false,
      eagleApiUrl: "http://127.0.0.1:41595",
      authService,
      getAuthSession: authRoutes.getSession,
      setAuthCookie: authRoutes.setCookie,
    });
    await app.ready();

    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "strong-test-password-123" },
      });
      const adminHeaders = { cookie: login.headers["set-cookie"] as string, "x-raven-admin": "1" };

      // 1. Preview scan
      const prevRes = await app.inject({
        method: "POST",
        url: "/api/admin/vault/migrate/preview",
        headers: adminHeaders,
        payload: { sourceEagleDir: eagleDir },
      });
      expect(prevRes.statusCode).toBe(200);
      const prevBody = prevRes.json() as { preview: { discoveredItems: number; discoveredFolders: number; discoveredTagGroups: number } };
      expect(prevBody.preview.discoveredItems).toBe(12);
      expect(prevBody.preview.discoveredFolders).toBe(7);
      expect(prevBody.preview.discoveredTagGroups).toBe(2);

      // 2. Rejects migrating directly into currently mounted active Vault (409)
      const conflictRes = await app.inject({
        method: "POST",
        url: "/api/admin/vault/migrate/start",
        headers: adminHeaders,
        payload: { sourceEagleDir: eagleDir, destVaultDir: existingVaultDir },
      });
      expect(conflictRes.statusCode).toBe(409);

      // 3. Start async migration into brand-new destination Vault
      const startRes = await app.inject({
        method: "POST",
        url: "/api/admin/vault/migrate/start",
        headers: adminHeaders,
        payload: {
          sourceEagleDir: eagleDir,
          destVaultDir: migratedVaultDir,
          name: "Migrated Production Vault",
          concurrency: 4,
          batchSize: 40,
        },
      });
      expect(startRes.statusCode).toBe(202);

      // 4. Poll /api/admin/vault/migrate/status until completed
      let finalJob: {
        state: string;
        registeredProfileId: string | null;
        report: { importedItems: number; deduplicatedItems: number; auditOk: boolean } | null;
      } | null = null;
      for (let i = 0; i < 60; i++) {
        const stRes = await app.inject({
          method: "GET",
          url: "/api/admin/vault/migrate/status",
          headers: adminHeaders,
        });
        expect(stRes.statusCode).toBe(200);
        const job = (stRes.json() as { job: typeof finalJob }).job!;
        if (job.state !== "running") {
          finalJob = job;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(finalJob?.state).toBe("completed");
      expect(finalJob?.report?.importedItems).toBe(12);
      expect(finalJob?.report?.deduplicatedItems).toBe(3);
      expect(finalJob?.report?.auditOk).toBe(true);
      expect(finalJob?.registeredProfileId).toBeTruthy();

      // Newly migrated Vault is auto-registered in LibraryProfileStore and ready for one-click switch!
      const registered = profiles.get(finalJob!.registeredProfileId!);
      expect(registered?.engine).toBe("vault-v1");
      expect(registered?.name).toBe("Migrated Production Vault");
    } finally {
      await engineManager.safeEjectIfVault().catch(() => {});
      await app.close();
    }
  }, 20_000);
});
