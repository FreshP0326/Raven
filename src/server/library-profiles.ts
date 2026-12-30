import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, opendir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { LibraryMetadata } from "./types.js";
import type { EpochStorePort } from "./vault/index.js";

function indexPath(root: string) {
  const current = resolve(root, "raven.sqlite");
  const legacy = resolve(root, "eagle-viewer.sqlite");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export type LibraryPathSource = "env-seed" | "viewer" | "eagle-settings" | "eagle-api";
export type LibraryStorageMode = "legacy" | "isolated";
export type LibraryEngineKind = "eagle" | "vault-v1";

export interface LibraryIdentity {
  itemSentinels: string[];
  folderSentinels: string[];
}

export interface LibraryProfile {
  id: string;
  name: string;
  engine: LibraryEngineKind;
  path: string | null;
  pathSource: LibraryPathSource;
  storageMode: LibraryStorageMode;
  identity: LibraryIdentity;
  vaultId?: string | null;
  maxKnownEpoch?: number;
  createdAt: number;
  updatedAt: number;
}

export interface LibraryProfileRegistry {
  version: 1;
  activeProfileId: string;
  profiles: LibraryProfile[];
}

export interface LibraryStoragePaths {
  databasePath: string;
  previewCacheDir: string;
  librarySnapshotPath: string;
  backupDir: string;
}

export interface LibraryPathValidation {
  valid: boolean;
  engine: LibraryEngineKind | null;
  path: string | null;
  name: string | null;
  identity: LibraryIdentity | null;
  vaultId?: string | null;
  vaultEpoch?: number;
  error: string | null;
}

export interface LibraryDiscoveryCandidate {
  path: string;
  source: Extract<LibraryPathSource, "eagle-settings" | "eagle-api">;
  exists: boolean;
  identityMatch: "same" | "different" | "unknown";
}

interface EagleSettings {
  rootDir?: unknown;
  libraryHistory?: unknown;
}

function emptyIdentity(): LibraryIdentity {
  return { itemSentinels: [], folderSentinels: [] };
}

function isProfile(value: unknown): value is LibraryProfile {
  if (!value || typeof value !== "object") return false;
  const identity = Reflect.get(value, "identity");
  const engine = Reflect.get(value, "engine");
  const validEngine = engine === undefined || engine === "eagle" || engine === "vault-v1";
  return typeof Reflect.get(value, "id") === "string"
    && typeof Reflect.get(value, "name") === "string"
    && validEngine
    && (typeof Reflect.get(value, "path") === "string" || Reflect.get(value, "path") === null)
    && (Reflect.get(value, "storageMode") === "legacy" || Reflect.get(value, "storageMode") === "isolated")
    && Boolean(identity && typeof identity === "object")
    && Array.isArray(Reflect.get(identity as object, "itemSentinels"))
    && Array.isArray(Reflect.get(identity as object, "folderSentinels"));
}

function parseRegistry(value: unknown): LibraryProfileRegistry | null {
  if (!value || typeof value !== "object" || Reflect.get(value, "version") !== 1) return null;
  const profiles = Reflect.get(value, "profiles");
  const activeProfileId = Reflect.get(value, "activeProfileId");
  if (!Array.isArray(profiles) || !profiles.every(isProfile) || typeof activeProfileId !== "string") return null;
  const normalizedProfiles: LibraryProfile[] = profiles.map((p) => ({
    ...p,
    engine: p.engine === "vault-v1" ? "vault-v1" : "eagle",
  }));
  if (!normalizedProfiles.some((profile) => profile.id === activeProfileId)) return null;
  return { version: 1, activeProfileId, profiles: normalizedProfiles };
}

export function resolveEagleSettingsPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): string | null {
  if (platform === "win32") {
    return env.APPDATA ? join(env.APPDATA, "Eagle", "Settings") : null;
  }
  if (platform === "darwin") {
    return homeDir ? join(homeDir, "Library", "Application Support", "Eagle", "Settings") : null;
  }
  return null;
}

function normalizeLibraryPath(value: string): string {
  return resolve(value.trim().replace(/^['"]|['"]$/g, ""));
}

function libraryName(path: string): string {
  return basename(path).replace(/\.(library|vault)$/i, "") || "Library";
}

function collectFolderIds(folders: LibraryMetadata["folders"], target: string[]): void {
  for (const folder of folders) {
    if (typeof folder.id === "string" && folder.id) target.push(folder.id);
    if (Array.isArray(folder.children)) collectFolderIds(folder.children, target);
  }
}

function overlapRatio(expected: string[], received: Set<string>): number | null {
  if (expected.length === 0) return null;
  let matches = 0;
  for (const id of expected) if (received.has(id)) matches += 1;
  return matches / expected.length;
}

export function compareLibraryIdentity(expected: LibraryIdentity, candidate: LibraryIdentity): "same" | "different" | "unknown" {
  const itemRatio = overlapRatio(expected.itemSentinels, new Set(candidate.itemSentinels));
  const folderRatio = overlapRatio(expected.folderSentinels, new Set(candidate.folderSentinels));
  if (expected.itemSentinels.length >= 8 && itemRatio !== null) return itemRatio >= 0.8 ? "same" : "different";
  if (expected.itemSentinels.length > 0 && itemRatio === 1 && (folderRatio === null || folderRatio >= 0.8)) return "same";
  if (itemRatio !== null && itemRatio === 0 && folderRatio !== null && folderRatio === 0) return "different";
  return "unknown";
}

export class LibraryProfileStore implements EpochStorePort {
  readonly registryPath: string;
  readonly restartIntentPath: string;
  private registry: LibraryProfileRegistry;

  constructor(private readonly dataDir: string, envSeedPath: string | null) {
    this.registryPath = join(dataDir, "libraries.json");
    this.restartIntentPath = join(dataDir, "restart-intent.json");
    this.registry = this.loadRegistry() ?? this.createInitialRegistry(envSeedPath);
  }

  getMaxKnownEpoch(vaultId: string): number {
    const profile = this.registry.profiles.find((p) => p.engine === "vault-v1" && p.vaultId === vaultId);
    return profile?.maxKnownEpoch ?? 0;
  }

  async setMaxKnownEpoch(vaultId: string, epoch: number): Promise<void> {
    const profile = this.registry.profiles.find((p) => p.engine === "vault-v1" && p.vaultId === vaultId);
    if (!profile) return;
    if ((profile.maxKnownEpoch ?? 0) >= epoch) return;
    profile.maxKnownEpoch = epoch;
    profile.updatedAt = Date.now();
    await this.persist();
  }

  getActive(): LibraryProfile {
    return this.registry.profiles.find((profile) => profile.id === this.registry.activeProfileId) as LibraryProfile;
  }

  list(): LibraryProfile[] {
    return this.registry.profiles.filter(profile => !this.isDetached(profile)).map((profile) => ({ ...profile, identity: { ...profile.identity, itemSentinels: [...profile.identity.itemSentinels], folderSentinels: [...profile.identity.folderSentinels] } }));
  }

  get(id: string): LibraryProfile | null {
    return this.registry.profiles.find((profile) => profile.id === id) ?? null;
  }

  storagePaths(profile: LibraryProfile): LibraryStoragePaths {
    if (profile.storageMode === "legacy") {
      return {
        databasePath: indexPath(this.dataDir),
        previewCacheDir: resolve(this.dataDir, "preview-cache"),
        librarySnapshotPath: resolve(this.dataDir, "library-snapshot.json"),
        backupDir: resolve(this.dataDir, "backups"),
      };
    }
    const root = resolve(this.dataDir, "libraries", profile.id);
    return {
      databasePath: indexPath(root),
      previewCacheDir: join(root, "preview-cache"),
      librarySnapshotPath: join(root, "library-snapshot.json"),
      backupDir: join(root, "backups"),
    };
  }

  async validatePath(value: string, collectIdentity = true): Promise<LibraryPathValidation> {
    const path = normalizeLibraryPath(value);
    try {
      const canonical = await realpath(path);
      const hasVaultProbe = existsSync(join(canonical, "vault.json"));
      const hasEagleMeta = existsSync(join(canonical, "metadata.json"));

      if (hasVaultProbe && hasEagleMeta) {
        return {
          valid: false,
          engine: null,
          path: canonical,
          name: null,
          identity: null,
          error: "目录同时包含 vault.json 与 Eagle metadata.json，禁止混用挂载",
        };
      }

      // Vault-V1 native library detection (strictly read-only probe reading vaultId & vaultEpoch)
      if (hasVaultProbe || /\.vault$/i.test(canonical)) {
        const { probeVaultMetadata } = await import("./vault/index.js");
        const probe = await probeVaultMetadata(canonical);
        if (!probe.valid || !probe.canonicalPath) {
          return {
            valid: false,
            engine: "vault-v1",
            path: canonical,
            name: null,
            identity: null,
            error: probe.error ?? "Vault-V1 目录校验失败",
          };
        }
        return {
          valid: true,
          engine: "vault-v1",
          path: probe.canonicalPath,
          name: libraryName(probe.canonicalPath),
          identity: emptyIdentity(),
          vaultId: probe.vaultId,
          vaultEpoch: probe.vaultEpoch,
          error: null,
        };
      }

      // Reject Eagle directory containing stray Vault objects/ layout
      if (existsSync(join(canonical, "objects")) && existsSync(join(canonical, "library.db"))) {
        return {
          valid: false,
          engine: null,
          path: canonical,
          name: null,
          identity: null,
          error: "目录包含 Vault 内部文件结构，禁止按 Eagle 兼容模式挂载",
        };
      }

      // Legacy Eagle .library detection
      if (!/\.library$/i.test(path)) {
        return {
          valid: false,
          engine: null,
          path,
          name: null,
          identity: null,
          error: "素材库目录必须为 Eagle (.library) 或 Vault-V1 (.vault) 目录",
        };
      }
      const metadataPath = join(canonical, "metadata.json");
      const imagesPath = join(canonical, "images");
      if (!existsSync(metadataPath) || !existsSync(join(canonical, "mtime.json")) || !existsSync(imagesPath)) {
        return { valid: false, engine: "eagle", path: canonical, name: null, identity: null, error: "目录缺少 Eagle 素材库文件" };
      }
      const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Partial<LibraryMetadata>;
      if (!Array.isArray(metadata.folders)) {
        return { valid: false, engine: "eagle", path: canonical, name: null, identity: null, error: "metadata.json 不包含有效文件夹结构" };
      }
      if (!collectIdentity) {
        return { valid: true, engine: "eagle", path: canonical, name: libraryName(canonical), identity: emptyIdentity(), error: null };
      }
      const folderIds: string[] = [];
      collectFolderIds(metadata.folders, folderIds);
      const itemIds: string[] = [];
      const directory = await opendir(imagesPath);
      for await (const entry of directory) {
        if (entry.isDirectory() && entry.name.endsWith(".info")) itemIds.push(entry.name.slice(0, -5));
        if (itemIds.length >= 64) break;
      }
      itemIds.sort();
      folderIds.sort();
      return {
        valid: true,
        engine: "eagle",
        path: canonical,
        name: libraryName(canonical),
        identity: { itemSentinels: itemIds, folderSentinels: folderIds.slice(0, 32) },
        error: null,
      };
    } catch (error) {
      return { valid: false, engine: null, path, name: null, identity: null, error: error instanceof Error ? error.message : "无法读取素材库" };
    }
  }

  async create(path: string, name?: string): Promise<LibraryProfile> {
    const validation = await this.validatePath(path);
    if (!validation.valid || !validation.path || !validation.identity || !validation.engine) {
      throw new Error(validation.error ?? "素材库路径无效");
    }
    if (validation.engine === "vault-v1") {
      const existingByPath = this.registry.profiles.find(
        (p) => p.path === validation.path || (validation.vaultId && p.vaultId === validation.vaultId),
      );
      if (existingByPath) throw new Error(`该 Vault-V1 图库已保存为「${existingByPath.name}」`);
    } else {
      const existing = this.registry.profiles.find(
        (profile) => profile.engine === "eagle" && (profile.path === validation.path || compareLibraryIdentity(profile.identity, validation.identity as LibraryIdentity) === "same"),
      );
      if (existing) throw new Error(`该素材库已保存为「${existing.name}」`);
    }
    const now = Date.now();
    const profile: LibraryProfile = {
      id: randomUUID(),
      name: name?.trim() || validation.name || (validation.engine === "vault-v1" ? "Vault" : "Eagle"),
      engine: validation.engine,
      path: validation.path,
      pathSource: "viewer",
      storageMode: "isolated",
      identity: validation.identity,
      vaultId: validation.vaultId ?? null,
      maxKnownEpoch: validation.engine === "vault-v1" ? Math.max(1, validation.vaultEpoch ?? 1) : undefined,
      createdAt: now,
      updatedAt: now,
    };
    this.registry.profiles.push(profile);
    await this.persist();
    return profile;
  }

  async createVault(path: string, name?: string): Promise<LibraryProfile> {
    const normalized = normalizeLibraryPath(path);
    // Pre-check registry duplicate BEFORE touching filesystem (never bypass VaultOwnerLock!)
    const existingByPath = this.registry.profiles.find(
      (p) => p.path && p.path.toLowerCase() === normalized.toLowerCase(),
    );
    if (existingByPath) {
      throw new Error(`该 Vault-V1 图库已存在：「${existingByPath.name}」`);
    }
    const { createVaultDirectory } = await import("./vault/index.js");
    const { canonicalVaultRoot, vaultId } = await createVaultDirectory(normalized);
    const existing = this.registry.profiles.find((p) => p.path === canonicalVaultRoot || (p.vaultId && p.vaultId === vaultId));
    if (existing) {
      throw new Error(`该 Vault-V1 图库已存在：「${existing.name}」`);
    }
    const now = Date.now();
    const profile: LibraryProfile = {
      id: randomUUID(),
      name: name?.trim() || libraryName(canonicalVaultRoot),
      engine: "vault-v1",
      path: canonicalVaultRoot,
      pathSource: "viewer",
      storageMode: "isolated",
      identity: emptyIdentity(),
      vaultId,
      maxKnownEpoch: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.registry.profiles.push(profile);
    await this.persist();
    return profile;
  }

  async updateVaultIdentity(profileId: string, vaultId: string, epoch: number): Promise<void> {
    const profile = this.get(profileId);
    if (!profile || profile.engine !== "vault-v1") return;
    if (profile.vaultId === vaultId && (profile.maxKnownEpoch ?? 0) >= epoch) return;
    profile.vaultId = vaultId;
    profile.maxKnownEpoch = Math.max(profile.maxKnownEpoch ?? 0, epoch);
    profile.updatedAt = Date.now();
    await this.persist();
  }

  async repairPath(id: string, path: string, allowUnknown = false): Promise<LibraryProfile> {
    const profile = this.get(id);
    if (!profile) throw new Error("素材库配置不存在");
    const validation = await this.validatePath(path);
    if (!validation.valid || !validation.path || !validation.identity) throw new Error(validation.error ?? "素材库路径无效");
    if (profile.engine !== validation.engine) throw new Error("请选择与原素材库相同类型的目录");
    if (profile.engine === "vault-v1") {
      if (!profile.vaultId || validation.vaultId !== profile.vaultId) throw new Error("所选目录不是原 Vault 素材库");
      if ((validation.vaultEpoch ?? 0) < (profile.maxKnownEpoch ?? 0)) throw new Error("所选 Vault 版本早于已知版本");
    }
    const match = compareLibraryIdentity(profile.identity, validation.identity);
    if (profile.identity.itemSentinels.length > 0 && match !== "same" && !(allowUnknown && match === "unknown")) {
      throw new Error(match === "different" ? "所选路径属于另一个素材库" : "无法确认所选路径是否属于原素材库");
    }
    profile.path = validation.path;
    profile.pathSource = "viewer";
    profile.identity = validation.identity;
    profile.updatedAt = Date.now();
    await this.persist();
    return profile;
  }

  async updateDiscoveredPath(id: string, path: string, source: Extract<LibraryPathSource, "eagle-settings" | "eagle-api">): Promise<void> {
    const profile = this.get(id);
    if (!profile) return;
    profile.path = path;
    profile.pathSource = source;
    profile.updatedAt = Date.now();
    await this.persist();
  }

  async ensureIdentity(id: string, path: string): Promise<void> {
    const profile = this.get(id);
    if (!profile || profile.identity.itemSentinels.length > 0) return;
    const validation = await this.validatePath(path);
    if (!validation.valid || !validation.identity) return;
    profile.identity = validation.identity;
    profile.name = validation.name ?? profile.name;
    profile.updatedAt = Date.now();
    await this.persist();
  }

  private isDetached(profile: LibraryProfile): boolean {
    return profile.path === null && profile.pathSource === "viewer" && profile.storageMode === "isolated";
  }

  // An empty workspace has its own index and must never auto-bind to Eagle on restart.
  async remove(id: string, keepForDeletion = false): Promise<string | null> {
    const target = this.get(id);
    if (!target || this.isDetached(target)) throw new Error("素材库不存在");
    const active = id === this.registry.activeProfileId;
    if (keepForDeletion && !active) throw new Error("素材库已停用，请刷新列表");
    const previous = this.registry;
    const profiles = previous.profiles.filter(p => keepForDeletion || p.id !== id);
    const now = Date.now();
    const nextId = active ? randomUUID() : previous.activeProfileId;
    if (active) profiles.push({
      id: nextId, name: "未选择素材库", engine: "eagle", path: null, pathSource: "viewer",
      storageMode: "isolated", identity: emptyIdentity(), createdAt: now, updatedAt: now,
    });
    this.registry = { ...previous, activeProfileId: nextId, profiles };
    try {
      await this.persist();
    } catch (error) {
      this.registry = previous;
      throw error;
    }
    if (active) await this.writeRestartIntent(nextId);
    return active ? nextId : null;
  }

  async activate(id: string): Promise<void> {
    const target = this.get(id);
    if (!target || this.isDetached(target)) throw new Error("素材库配置不存在");
    this.registry.profiles = this.registry.profiles.filter(p => !this.isDetached(p));
    this.registry.activeProfileId = id;
    await this.persist();
    await this.writeRestartIntent(id);
  }

  private async writeRestartIntent(id: string): Promise<void> {
    await writeFile(this.restartIntentPath, JSON.stringify({ kind: "library-switch", profileId: id, createdAt: Date.now() }));
  }

  async discoverCandidates(apiUrl?: string): Promise<LibraryDiscoveryCandidate[]> {
    const paths = new Map<string, LibraryDiscoveryCandidate["source"]>();
    for (const path of this.eagleSettingsPaths()) paths.set(path, "eagle-settings");
    if (apiUrl) {
      const apiPath = await this.eagleApiPath(apiUrl);
      if (apiPath) paths.set(apiPath, "eagle-api");
    }
    const active = this.getActive();
    const candidates: LibraryDiscoveryCandidate[] = [];
    for (const [path, source] of paths) {
      const needsFullIdentity = active.identity.itemSentinels.length === 0;
      const validation = await this.validatePath(path, needsFullIdentity);
      const identityMatch = validation.valid && validation.path
        ? needsFullIdentity
          ? validation.identity ? compareLibraryIdentity(active.identity, validation.identity) : "unknown"
          : await this.matchExpectedIdentity(validation.path, active.identity)
        : "unknown";
      candidates.push({
        path: validation.path ?? path,
        source,
        exists: validation.valid,
        identityMatch,
      });
    }
    return candidates;
  }

  async resolveActivePath(apiUrl: string): Promise<{ path: string; source: LibraryPathSource } | null> {
    const active = this.getActive();
    if (active.engine !== "eagle" || this.isDetached(active)) return null;
    if (active.path) {
      const validation = await this.validatePath(active.path, false);
      if (validation.valid && validation.path) return { path: validation.path, source: active.pathSource };
    }
    if (active.identity.itemSentinels.length === 0) {
      const directCandidates: Array<{ path: string; source: Extract<LibraryPathSource, "eagle-settings" | "eagle-api"> }> = this.eagleSettingsPaths()
        .map((path) => ({ path, source: "eagle-settings" as const }));
      const apiPath = await this.eagleApiPath(apiUrl);
      if (apiPath) directCandidates.push({ path: apiPath, source: "eagle-api" });
      for (const candidate of directCandidates) {
        const validation = await this.validatePath(candidate.path, false);
        if (!validation.valid || !validation.path) continue;
        await this.updateDiscoveredPath(active.id, validation.path, candidate.source);
        await this.ensureIdentity(active.id, validation.path);
        return { path: validation.path, source: candidate.source };
      }
      return null;
    }
    const candidates = await this.discoverCandidates(apiUrl);
    for (const candidate of candidates) {
      const canBindEmptyProfile = active.identity.itemSentinels.length === 0 && candidate.exists;
      if (candidate.exists && (candidate.identityMatch === "same" || canBindEmptyProfile)) {
        await this.updateDiscoveredPath(active.id, candidate.path, candidate.source);
        await this.ensureIdentity(active.id, candidate.path);
        return { path: candidate.path, source: candidate.source };
      }
    }
    return null;
  }

  private loadRegistry(): LibraryProfileRegistry | null {
    for (const path of [this.registryPath, `${this.registryPath}.bak`]) {
      try {
        const parsed = parseRegistry(JSON.parse(readFileSync(path, "utf8")));
        if (parsed) return parsed;
      } catch {
        // Missing or invalid registries are recovered from the backup or legacy layout.
      }
    }
    return null;
  }

  private createInitialRegistry(envSeedPath: string | null): LibraryProfileRegistry {
    const now = Date.now();
    const path = envSeedPath ? normalizeLibraryPath(envSeedPath) : null;
    const registry: LibraryProfileRegistry = {
      version: 1,
      activeProfileId: "legacy-default",
      profiles: [{
        id: "legacy-default",
        name: path ? libraryName(path) : "Eagle",
        engine: "eagle",
        path,
        pathSource: "env-seed",
        storageMode: "legacy",
        identity: emptyIdentity(),
        createdAt: now,
        updatedAt: now,
      }],
    };
    mkdirSync(dirname(this.registryPath), { recursive: true });
    writeFileSync(this.registryPath, JSON.stringify(registry, null, 2));
    return registry;
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.registryPath), { recursive: true });
    const temporary = `${this.registryPath}.${process.pid}.tmp`;
    if (existsSync(this.registryPath)) {
      const backupTemporary = `${this.registryPath}.${process.pid}.bak.tmp`;
      await writeFile(backupTemporary, await readFile(this.registryPath));
      await rename(backupTemporary, `${this.registryPath}.bak`).catch(async () => {
        await writeFile(`${this.registryPath}.bak`, await readFile(this.registryPath));
      });
    }
    await writeFile(temporary, JSON.stringify(this.registry, null, 2));
    await rename(temporary, this.registryPath);
  }

  private eagleSettingsPaths(): string[] {
    const settingsPath = resolveEagleSettingsPath();
    if (!settingsPath) return [];
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as EagleSettings;
      const candidates = [parsed.rootDir, ...(Array.isArray(parsed.libraryHistory) ? parsed.libraryHistory : [])]
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map(normalizeLibraryPath);
      return [...new Set(candidates)];
    } catch {
      return [];
    }
  }

  private async eagleApiPath(apiUrl: string): Promise<string | null> {
    try {
      const response = await fetch(`${apiUrl}/api/library/info`, { signal: AbortSignal.timeout(3_000) });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      const data = body && typeof body === "object" ? Reflect.get(body, "data") : null;
      const library = data && typeof data === "object" ? Reflect.get(data, "library") : null;
      const path = library && typeof library === "object" ? Reflect.get(library, "path") : null;
      return typeof path === "string" ? normalizeLibraryPath(path) : null;
    } catch {
      return null;
    }
  }

  async matchExpectedIdentity(path: string, expected: LibraryIdentity): Promise<"same" | "different" | "unknown"> {
    try {
      const metadata = JSON.parse(await readFile(join(path, "metadata.json"), "utf8")) as Partial<LibraryMetadata>;
      const folderIds: string[] = [];
      if (Array.isArray(metadata.folders)) collectFolderIds(metadata.folders, folderIds);
      const itemSentinels = expected.itemSentinels.filter((id) => existsSync(join(path, "images", `${id}.info`, "metadata.json")));
      const folderSet = new Set(folderIds);
      const folderSentinels = expected.folderSentinels.filter((id) => folderSet.has(id));
      return compareLibraryIdentity(expected, { itemSentinels, folderSentinels });
    } catch {
      return "unknown";
    }
  }
}
