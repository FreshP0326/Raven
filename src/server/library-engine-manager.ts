import { join } from "node:path";
import type { LibraryEngineKind, LibraryProfile, LibraryProfileStore } from "./library-profiles.js";
import type {
  VaultApplicationService,
  VaultHealthSnapshot,
  VaultMountInfo,
} from "./vault/index.js";

/**
 * Runtime dual-engine coordinator managing restart-based switching between Legacy Eagle `.library`
 * and Native Vault-V1 `.vault` profiles.
 * Enforces:
 * - Only ONE active engine boots per server process (Vault mode never opens RavenDatabase!).
 * - Switching away from an active Vault ALWAYS completes Safe Eject BEFORE persisting the new active profile.
 *   If Safe Eject fails (e.g. RESTORING in progress), the switch aborts without touching `libraries.json`!
 * - Startup mount errors are captured into `lastMountError` so admin UI remains reachable to diagnose or switch back.
 */
export class LibraryEngineManager {
  private libraryBusy = false;

  async withLibraryOperation<T>(task: () => Promise<T>): Promise<T> {
    if (this.libraryBusy) throw Object.assign(new Error("素材库正在传输或切换，请稍后再试"), { statusCode: 409 });
    this.libraryBusy = true;
    try { return await task(); } finally { this.libraryBusy = false; }
  }

  private activeVault: VaultApplicationService | null = null;
  private activeMountInfo: VaultMountInfo | null = null;
  private activeProfile: LibraryProfile;
  private lastMountError: string | null = null;

  constructor(
    private readonly profiles: LibraryProfileStore,
    readonly dataDir: string,
    private readonly opts?: { onMountStage?: (stage: string) => void; readPoolSize?: number; bypassFreeSpaceCheck?: boolean; allowTestSql?: boolean },
  ) {
    this.activeProfile = profiles.getActive();
  }

  getActiveProfile(): LibraryProfile {
    return this.activeProfile;
  }

  getActiveEngine(): LibraryEngineKind {
    return this.activeProfile.engine;
  }

  isVaultMode(): boolean {
    return this.activeProfile.engine === "vault-v1";
  }

  getVaultService(): VaultApplicationService | null {
    return this.activeVault;
  }

  getVaultMountInfo(): VaultMountInfo | null {
    return this.activeMountInfo;
  }

  getLastMountError(): string | null {
    return this.lastMountError;
  }

  getVaultHealth(): VaultHealthSnapshot | null {
    return this.activeVault?.getHealth() ?? null;
  }

  getBackupsParentDir(): string {
    return join(this.dataDir, "vault-backups");
  }

  shouldBypassFreeSpaceCheck(): boolean {
    return Boolean(this.opts?.bypassFreeSpaceCheck);
  }

  /**
   * Mount (or recover from EJECTING_FAILED) the active Vault-V1 library.
   * Never leaks a prior EJECTING_FAILED instance or its VaultOwnerLock!
   */
  async mountActiveIfVault(): Promise<VaultMountInfo | null> {
    if (this.activeProfile.engine !== "vault-v1" || !this.activeProfile.path) {
      return null;
    }

    if (this.activeVault) {
      const state = this.activeVault.getHealth().lifecycleState;
      if (state === "RUNNING") {
        this.lastMountError = null;
        return this.activeMountInfo;
      }
      if (state === "EJECTING_FAILED" || state === "UNMOUNTED") {
        try {
          const info = await this.activeVault.forceCloseAndRemount(this.activeProfile.path);
          await this.profiles.updateVaultIdentity(this.activeProfile.id, info.vaultId, info.vaultEpoch);
          this.activeMountInfo = info;
          this.lastMountError = null;
          return info;
        } catch (error) {
          this.lastMountError = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }
      throw new Error(`Cannot mount Vault while lifecycleState=${state}`);
    }

    const { VaultApplicationService } = await import("./vault/index.js");
    const backupsParentDir = join(this.dataDir, "vault-backups");
    const service = new VaultApplicationService({
      backupsParentDir,
      queryIndexDir: join(this.dataDir, "vault-query-index"),
      epochStore: this.profiles,
      onMountStage: this.opts?.onMountStage,
      readPoolSize: this.opts?.readPoolSize,
      bypassFreeSpaceCheck: this.opts?.bypassFreeSpaceCheck,
      allowTestSql: this.opts?.allowTestSql,
    });
    try {
      const info = await service.mount(this.activeProfile.path);
      await this.profiles.updateVaultIdentity(this.activeProfile.id, info.vaultId, info.vaultEpoch);
      this.activeVault = service;
      this.activeMountInfo = info;
      this.lastMountError = null;
      return info;
    } catch (error) {
      this.lastMountError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /**
   * Safe mount used during server startup: catches mount failures into `lastMountError`
   * so admin routes remain reachable for diagnosis or switching back to Eagle.
   */
  async tryMountActiveOnStartup(): Promise<{ ok: boolean; info: VaultMountInfo | null; error: string | null }> {
    if (!this.isVaultMode()) {
      return { ok: true, info: null, error: null };
    }
    try {
      const info = await this.mountActiveIfVault();
      return { ok: true, info, error: null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.lastMountError = msg;
      return { ok: false, info: null, error: msg };
    }
  }

  /**
   * Online remount after manual Safe Eject or EJECTING_FAILED.
   */
  async remountActiveVault(): Promise<VaultMountInfo> {
    if (!this.isVaultMode()) {
      throw new Error("当前活动库不是 Vault-V1 模式");
    }
    const info = await this.mountActiveIfVault();
    if (!info) {
      throw new Error("Vault-V1 路径未配置");
    }
    return info;
  }

  /**
   * Safely eject the active Vault-V1 instance if mounted.
   * Propagates errors — callers MUST NOT swallow eject failure before switching profile!
   */
  async safeEjectIfVault(timeoutMs = 15_000): Promise<boolean> {
    if (!this.activeVault) return false;
    const state = this.activeVault.getHealth().lifecycleState;
    if (state === "UNMOUNTED") {
      this.activeVault = null;
      this.activeMountInfo = null;
      return true;
    }
    await this.activeVault.safeEject(timeoutMs);
    this.activeVault = null;
    this.activeMountInfo = null;
    return true;
  }

  /**
   * Canonical switch protocol used identically by BOTH production HTTP route & tests:
   * 1. Validate target profile exists & path is valid;
   * 2. If currently mounted on Vault-V1, execute Safe Eject FIRST (aborts on failure WITHOUT touching libraries.json!);
   * 3. Persist new active profile + restart-intent.json;
   * 4. Production caller then closes HTTP & exits with code 75 for clean process-restart engine boot!
   */
  async prepareSwitchForRestart(targetProfileId: string): Promise<LibraryProfile> {
    return this.withLibraryOperation(() => this.switchLibrary(targetProfileId));
  }

  private async switchLibrary(targetProfileId: string): Promise<LibraryProfile> {
    if (this.profiles.getActive().id !== this.activeProfile.id) throw new Error("正在重启素材库服务");
    const target = this.profiles.get(targetProfileId);
    if (!target) {
      const err = new Error("目标素材库配置不存在");
      Object.assign(err, { statusCode: 404 });
      throw err;
    }
    if (target.id === this.activeProfile.id) {
      return target;
    }
    if (!target.path) {
      const err = new Error("目标素材库路径未配置");
      Object.assign(err, { statusCode: 400 });
      throw err;
    }
    const validation = await this.profiles.validatePath(target.path, false);
    if (!validation.valid) {
      const err = new Error(validation.error ?? "目标素材库路径当前不可用");
      Object.assign(err, { statusCode: 400 });
      throw err;
    }

    // CRITICAL ORDER: Safe Eject FIRST before modifying libraries.json!
    if (this.activeVault) {
      await this.safeEjectIfVault();
    }

    await this.profiles.activate(target.id);
    this.activeProfile = this.profiles.getActive();
    return this.activeProfile;
  }
}
