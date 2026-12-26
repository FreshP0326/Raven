import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { CreatorSync } from "../../src/server/creator-sync.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import type { GalleryTransport } from "../../src/server/creator-gallery.js";
import type { VaultApplicationService } from "../../src/server/vault/index.js";

async function withVault(
  transport: GalleryTransport,
  run: (vault: VaultApplicationService, sync: CreatorSync, ids: [string, string]) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "creator-activity-test-"));
  const profiles = new LibraryProfileStore(join(root, "data"), join(root, "unused.library"));
  const profile = await profiles.createVault(join(root, "Test.vault"), "Test");
  await profiles.activate(profile.id);
  const manager = new LibraryEngineManager(profiles, join(root, "data"), { readPoolSize: 1, bypassFreeSpaceCheck: true });
  const sync = new CreatorSync(() => manager.getVaultService(), transport);
  try {
    expect((await manager.tryMountActiveOnStartup()).ok).toBe(true);
    const vault = manager.getVaultService()!;
    const first = await vault.changeCreator({ action: "create", name: "Artist One" });
    const second = await vault.changeCreator({ action: "create", name: "Artist Two" });
    await vault.changeCreator({ action: "setSource", id: first, provider: "gelbooru", tag: "one", autoSubscribe: true });
    await vault.changeCreator({ action: "setSource", id: second, provider: "gelbooru", tag: "two", autoSubscribe: true });
    await run(vault, sync, [first, second]);
  } finally {
    sync.close();
    await manager.safeEjectIfVault();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("creatorActivity live progress", () => {
  it("reports batch sync live progress, paused/failed states, and queued/failed counts", async () => {
    let failDownload = true;
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#3b82f6" } }).png().toBuffer();

    let releaseScan!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let allowFinishScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      allowFinishScan = resolve;
    });

    await withVault(
      {
        async enumerate({ provider, tag }, _signal, _settings, onProgress) {
          if (tag === "one") {
            onProgress?.(7);
            releaseScan();
            await scanGate;
            return [{ provider, id: "901", md5: "", tags: [], rating: "g" }];
          }
          return [];
        },
        async download(_, dir) {
          if (failDownload) throw new Error("boom");
          writeFileSync(join(dir, "original"), image);
        },
      },
      async (vault, sync, [first, second]) => {
        const idle = await sync.activity(vault, 0);
        expect(idle).toMatchObject({
          active: false,
          pending: 0,
          queuedSync: 0,
          failedTotal: 0,
        });
        expect(idle.sync).toBeUndefined();
        expect(idle.conversion).toBeUndefined();

        const batch = "00000000000000000000000000000001";
        await vault.enqueueCreatorTasks({ kind: "sync", targets: [first, second], batch });

        const queued = await sync.activity(vault, 0);
        expect(queued).toMatchObject({
          active: false,
          pending: 2,
          queuedSync: 2,
        });

        const drainPromise = sync.drain();
        await scanStarted;

        const live = await sync.activity(vault, 0);
        expect(live.active).toBe(true);
        expect(live.queuedSync).toBe(1);
        expect(live.sync).toMatchObject({
          id: first,
          name: "Artist One",
          batch,
          position: 1,
          count: 2,
          next: "Artist Two",
          running: true,
          paused: false,
          failed: false,
          phase: "scan",
          discovered: 7,
        });

        const taskId = live.sync!.taskId!;
        await sync.queue(vault, { action: "pause", id: taskId, wholeBatch: true });
        allowFinishScan();
        await drainPromise;

        const pausedActivity = await sync.activity(vault, 0);
        expect(pausedActivity.sync).toMatchObject({
          id: first,
          name: "Artist One",
          batch,
          position: 1,
          count: 2,
          next: "Artist Two",
          paused: true,
          running: false,
          failed: false,
        });

        await sync.queue(vault, { action: "resume", id: taskId, wholeBatch: true });

        await vi.waitFor(async () => {
          const failedActivity = await sync.activity(vault, 0);
          expect(failedActivity).toMatchObject({
            active: false,
            failedTotal: 1,
          });
          expect(failedActivity.sync).toMatchObject({
            id: first,
            name: "Artist One",
            failed: true,
            failedCount: 1,
            processed: 0,
            total: 1,
          });
        }, { timeout: 5000 });

        failDownload = false;
        await sync.queue(vault, { action: "resume", id: taskId, wholeBatch: true });

        await vi.waitFor(async () => {
          const doneActivity = await sync.activity(vault, 0);
          expect(doneActivity).toMatchObject({
            active: false,
            pending: 0,
            queuedSync: 0,
            failedTotal: 0,
          });
          expect(doneActivity.sync).toBeUndefined();
        }, { timeout: 5000 });
      },
    );
  }, 20_000);

  it("reports standalone conversion progress without exposing a misleading total", async () => {
    const imagePath = join(mkdtempSync(join(tmpdir(), "conv-src-")), "sample.png");
    try {
      writeFileSync(
        imagePath,
        await sharp({ create: { width: 48, height: 48, channels: 3, background: "#10b981" } }).png().toBuffer(),
      );
      await withVault(
        {
          async enumerate() {
            return [];
          },
          async download() {
            throw new Error("unused");
          },
        },
        async (vault, sync) => {
          const imported = await vault.importFile({ sourcePath: imagePath, name: "sample", ext: "png" });
          await vault.enqueueCreatorTasks({
            kind: "convert",
            targets: [imported.assetUid],
            options: { format: "webp", quality: 75, effort: 2, minBytes: 0, minSaving: 0, replace: false },
          });
          const queued = await sync.activity(vault, 0);
          expect(queued.conversion).toMatchObject({
            running: 0,
            queued: 1,
            hasTotal: false,
            total: 1,
          });
          const taken = await vault.takeCreatorTask(true);
          expect(taken).not.toBeNull();
          const running = await sync.activity(vault, 0);
          expect(running.conversion).toMatchObject({
            running: 1,
            queued: 0,
            hasTotal: false,
            currentTitle: "sample",
          });
          await vault.finishCreatorTask(taken!.id, "completed", "已另存副本");
          const finished = await sync.activity(vault, 0);
          expect(finished.conversion).toBeUndefined();
        },
      );
    } finally {
      rmSync(join(imagePath, ".."), { recursive: true, force: true });
    }
  }, 20_000);
});
