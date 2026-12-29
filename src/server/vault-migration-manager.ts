import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { LibraryEngineManager } from "./library-engine-manager.js";
import type { LibraryProfileStore } from "./library-profiles.js";
import { normalizePathForCompareSync } from "./lib/paths.js";
import {
  migrateEagleToVault,
  type MigrationProgress,
  type MigrationReport,
  type MigrationTransferMode,
} from "./vault/index.js";

export type MigrationJobState = "idle" | "running" | "completed" | "cancelled" | "failed";

export interface MigrationStartInput {
  sourceEagleDir: string;
  destVaultDir: string;
  name?: string;
  transferMode?: MigrationTransferMode;
  concurrency?: number;
  batchSize?: number;
  deepVerifyHashes?: boolean;
  strictPerFileFsync?: boolean;
  autoRegisterProfile?: boolean;
}

export interface MigrationPreviewResult {
  sourceEagleDir: string;
  suggestedName: string;
  discoveredFolders: number;
  discoveredTagGroups: number;
  discoveredItems: number;
}

export interface MigrationJobSnapshot {
  jobId: string | null;
  state: MigrationJobState;
  sourceEagleDir: string | null;
  destVaultDir: string | null;
  name: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  progress: MigrationProgress | null;
  report: MigrationReport | null;
  failedSample: Array<{ id: string; error: string }>;
  registeredProfileId: string | null;
  error: string | null;
}

function normalizeForCompare(p: string): string {
  let candidate = resolve(p);
  const missingSegments: string[] = [];
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) return normalizePathForCompareSync(resolve(p));
    missingSegments.unshift(candidate.slice(parent.length).replace(/^[\\/]+/, ""));
    candidate = parent;
  }
  const abs = resolve(realpathSync.native(candidate), ...missingSegments);
  return normalizePathForCompareSync(abs);
}

/**
 * Coordinates background high-throughput Eagle -> Vault-V1 migration jobs for both Eagle & Vault-V1 server modes.
 * Supports dry-run preview, live telemetry polling, cooperative cancellation (100% resumable),
 * and automatic profile registration so admins can switch to the newly migrated Vault with one click.
 */
export class VaultMigrationManager {
  private current: MigrationJobSnapshot = {
    jobId: null,
    state: "idle",
    sourceEagleDir: null,
    destVaultDir: null,
    name: null,
    startedAt: null,
    finishedAt: null,
    progress: null,
    report: null,
    failedSample: [],
    registeredProfileId: null,
    error: null,
  };
  private abortController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;

  constructor(
    private readonly profiles: LibraryProfileStore,
    private readonly engineManager: LibraryEngineManager,
  ) {}

  getStatus(): MigrationJobSnapshot {
    return {
      ...this.current,
      progress: this.current.progress ? { ...this.current.progress } : null,
      report: this.current.report ? { ...this.current.report, failedItems: this.current.failedSample } : null,
      failedSample: [...this.current.failedSample],
    };
  }

  isRunning(): boolean {
    return this.current.state === "running";
  }

  async preview(sourceEagleDir: string): Promise<MigrationPreviewResult> {
    const cleanSource = sourceEagleDir.trim();
    if (!cleanSource) throw new Error("请输入源 Eagle 素材库路径");
    const absSource = resolve(cleanSource);
    const dry = await migrateEagleToVault({
      sourceEagleDir: absSource,
      destVaultDir: absSource,
      backupsParentDir: this.engineManager.getBackupsParentDir(),
      dryRun: true,
    });
    const base = basename(absSource).replace(/\.library$/i, "") || "Migrated Vault";
    return {
      sourceEagleDir: absSource,
      suggestedName: `${base} (Vault-V1)`,
      discoveredFolders: dry.discoveredFolders,
      discoveredTagGroups: dry.discoveredTagGroups,
      discoveredItems: dry.discoveredItems,
    };
  }

  start(input: MigrationStartInput): MigrationJobSnapshot {
    if (this.current.state === "running") {
      const err = new Error("已有 Eagle -> Vault-V1 迁移任务正在执行，请等待完成或先取消");
      Object.assign(err, { statusCode: 409 });
      throw err;
    }

    const src = input.sourceEagleDir.trim();
    const dst = input.destVaultDir.trim();
    if (!src) throw new Error("请提供源 Eagle (.library) 路径");
    if (!dst) throw new Error("请提供目标 Vault-V1 (.vault) 路径");

    const absSrc = resolve(src);
    const absDst = resolve(dst);
    if (normalizeForCompare(absSrc) === normalizeForCompare(absDst)) {
      throw new Error("目标 Vault-V1 目录不能与源 Eagle 目录相同");
    }

    // Prevent colliding with an actively mounted Vault-V1 library
    const mountedInfo = this.engineManager.getVaultMountInfo();
    if (
      mountedInfo &&
      this.engineManager.getVaultHealth()?.lifecycleState === "RUNNING" &&
      normalizeForCompare(mountedInfo.canonicalVaultRoot) === normalizeForCompare(absDst)
    ) {
      const err = new Error("目标 Vault-V1 目录当前正在挂载运行中，请先安全弹出或选择新的目标目录");
      Object.assign(err, { statusCode: 409 });
      throw err;
    }

    const jobId = randomUUID();
    const displayName = input.name?.trim() || `${basename(absSrc).replace(/\.library$/i, "") || "Vault"} (Vault-V1)`;
    const controller = new AbortController();
    this.abortController = controller;

    this.current = {
      jobId,
      state: "running",
      sourceEagleDir: absSrc,
      destVaultDir: absDst,
      name: displayName,
      startedAt: Date.now(),
      finishedAt: null,
      progress: null,
      report: null,
      failedSample: [],
      registeredProfileId: null,
      error: null,
    };

    // Automatically locate matching Raven SQLite index on SSD to skip >1M HDD metadata.json/readdir seeks!
    const matchingEagleProfile = this.profiles
      .list()
      .find((p) => p.engine === "eagle" && p.path && normalizeForCompare(p.path) === normalizeForCompare(absSrc));
    const candidateIndexDb = matchingEagleProfile ? this.profiles.storagePaths(matchingEagleProfile).databasePath : null;
    const sourceIndexDbPath = candidateIndexDb && existsSync(candidateIndexDb) ? candidateIndexDb : null;

    const autoRegister = input.autoRegisterProfile !== false;
    this.activePromise = (async () => {
      try {
        const report = await migrateEagleToVault({
          sourceEagleDir: absSrc,
          destVaultDir: absDst,
          backupsParentDir: this.engineManager.getBackupsParentDir(),
          sourceIndexDbPath,
          transferMode: input.transferMode === "hardlink" ? "hardlink" : "copy",
          bypassFreeSpaceCheck: this.engineManager.shouldBypassFreeSpaceCheck(),
          concurrency: input.concurrency,
          batchSize: input.batchSize,
          deepVerifyHashes: input.deepVerifyHashes === true,
          strictPerFileFsync: input.strictPerFileFsync === true,
          signal: controller.signal,
          onProgress: (progress) => {
            if (this.current.jobId === jobId) {
              this.current.progress = progress;
            }
          },
        });

        let registeredProfileId: string | null = null;
        if (!report.cancelled && autoRegister) {
          const existing = this.profiles
            .list()
            .find((p) => p.path && normalizeForCompare(p.path) === normalizeForCompare(absDst));
          if (existing) {
            registeredProfileId = existing.id;
          } else {
            const created = await this.profiles.create(absDst, displayName).catch(() => null);
            registeredProfileId = created?.id ?? null;
          }
        }

        this.current = {
          ...this.current,
          state: report.cancelled ? "cancelled" : "completed",
          finishedAt: Date.now(),
          report,
          failedSample: report.failedItems.slice(0, 50),
          registeredProfileId,
          error: null,
        };
      } catch (err) {
        this.current = {
          ...this.current,
          state: "failed",
          finishedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (this.abortController === controller) {
          this.abortController = null;
        }
        this.activePromise = null;
      }
    })();

    return this.getStatus();
  }

  cancel(): { cancelling: boolean; status: MigrationJobSnapshot } {
    if (this.current.state !== "running" || !this.abortController) {
      return { cancelling: false, status: this.getStatus() };
    }
    this.abortController.abort();
    return { cancelling: true, status: this.getStatus() };
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }
}
