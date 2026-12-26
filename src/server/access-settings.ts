import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hashSharePassword, passwordsMatch, verifySharePassword } from "./lib/auth.js";

export interface PasswordHashRecord {
  hash: string;
  salt: string;
  updatedAt: number;
}

export interface StoredAccessSettings {
  version: 1;
  adminPasswordHash: PasswordHashRecord | null;
  adminPasswordLength?: number | null;
  guest: {
    enabled: boolean;
    passwordHash: PasswordHashRecord | null;
    folderByProfile: Record<string, string | null>;
    allowOriginalDownload: boolean;
    expiresAt: number | null;
  };
}

export interface ResolvedGuestPolicy {
  enabled: boolean;
  expired: boolean;
  hasCustomFile: boolean;
  hasPassword: boolean;
  configuredFolderId: string | null;
  allowOriginalDownload: boolean;
  expiresAt: number | null;
}

export interface AccessFallbackEnv {
  adminPassword: string;
  guestPassword: string;
  guestFolderName?: string;
}

const settingsPath = (dataDir: string) => join(dataDir, "access-settings.json");

function defaultSettings(): StoredAccessSettings {
  return {
    version: 1,
    adminPasswordHash: null,
    adminPasswordLength: null,
    guest: {
      enabled: false,
      passwordHash: null,
      folderByProfile: {},
      allowOriginalDownload: false,
      expiresAt: null,
    },
  };
}

export function validateNewPassword(value: unknown, label = "口令"): string {
  if (typeof value !== "string") throw new Error(`${label}无效`);
  if (value.trim().length < 8 || value.length > 128) {
    throw new Error(`${label}长度需在 8 到 128 个字符之间`);
  }
  if (/[\r\n']/.test(value)) {
    throw new Error(`${label}不能包含单引号或换行符`);
  }
  return value;
}

export class AccessSettingsStore {
  private readonly path: string;
  private cached: { exists: boolean; data: StoredAccessSettings } | null = null;

  constructor(private readonly dataDir: string) {
    this.path = settingsPath(dataDir);
  }

  private read(): { exists: boolean; data: StoredAccessSettings } {
    if (!existsSync(this.path)) {
      const value = { exists: false, data: defaultSettings() };
      this.cached = value;
      return value;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<StoredAccessSettings>;
      if (!parsed || parsed.version !== 1 || !parsed.guest || typeof parsed.guest !== "object") {
        throw new Error("Invalid access-settings.json");
      }
      const normalized: StoredAccessSettings = {
        version: 1,
        adminPasswordHash: parsed.adminPasswordHash ?? null,
        adminPasswordLength: typeof parsed.adminPasswordLength === "number" ? parsed.adminPasswordLength : null,
        guest: {
          enabled: Boolean(parsed.guest.enabled),
          passwordHash: parsed.guest.passwordHash ?? null,
          folderByProfile: parsed.guest.folderByProfile && typeof parsed.guest.folderByProfile === "object"
            ? { ...parsed.guest.folderByProfile }
            : {},
          allowOriginalDownload: Boolean(parsed.guest.allowOriginalDownload),
          expiresAt: typeof parsed.guest.expiresAt === "number" && Number.isFinite(parsed.guest.expiresAt)
            ? parsed.guest.expiresAt
            : null,
        },
      };
      const value = { exists: true, data: normalized };
      this.cached = value;
      return value;
    } catch {
      return this.cached ?? { exists: false, data: defaultSettings() };
    }
  }

  reload(): { exists: boolean; data: StoredAccessSettings } {
    this.cached = null;
    return this.read();
  }

  private async write(data: StoredAccessSettings): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, this.path);
    this.cached = { exists: true, data };
  }

  getAdminMeta(fallback: AccessFallbackEnv): {
    usingCustomPassword: boolean;
    passwordLength: number;
    isDefaultPassword: boolean;
  } {
    const { data } = this.read();
    if (data.adminPasswordHash) {
      return {
        usingCustomPassword: true,
        passwordLength: data.adminPasswordLength ?? 12,
        isDefaultPassword: false,
      };
    }
    return {
      usingCustomPassword: false,
      passwordLength: fallback.adminPassword.length,
      isDefaultPassword: fallback.adminPassword === "eagle",
    };
  }

  verifyAdminPassword(candidate: string, fallback: AccessFallbackEnv): boolean {
    const { data } = this.read();
    if (data.adminPasswordHash) {
      return verifySharePassword(candidate, data.adminPasswordHash.salt, data.adminPasswordHash.hash);
    }
    return passwordsMatch(candidate, fallback.adminPassword);
  }

  async setAdminPassword(newPassword: string, fallback: AccessFallbackEnv): Promise<void> {
    const clean = validateNewPassword(newPassword, "管理员口令");
    if (this.verifyGuestPassword(clean, fallback)) {
      throw new Error("管理员口令不能与访客口令相同");
    }
    const { data } = this.read();
    const { hash, salt } = hashSharePassword(clean);
    data.adminPasswordHash = { hash, salt, updatedAt: Date.now() };
    data.adminPasswordLength = clean.length;
    await this.write(data);
  }

  getGuestPolicy(profileId: string, fallback: AccessFallbackEnv, now = Date.now()): ResolvedGuestPolicy {
    const { exists, data } = this.read();
    if (!exists) {
      const hasEnvGuest = Boolean(fallback.guestPassword);
      return {
        enabled: hasEnvGuest,
        expired: false,
        hasCustomFile: false,
        hasPassword: hasEnvGuest,
        configuredFolderId: null,
        allowOriginalDownload: true,
        expiresAt: null,
      };
    }
    const expiresAt = data.guest.expiresAt;
    const expired = expiresAt !== null && expiresAt <= now;
    const hasPassword = Boolean(data.guest.passwordHash || fallback.guestPassword);
    const configuredFolderId = Object.hasOwn(data.guest.folderByProfile, profileId)
      ? (data.guest.folderByProfile[profileId] ?? null)
      : null;
    return {
      enabled: data.guest.enabled && hasPassword && !expired,
      expired,
      hasCustomFile: true,
      hasPassword,
      configuredFolderId,
      allowOriginalDownload: data.guest.allowOriginalDownload,
      expiresAt,
    };
  }

  verifyGuestPassword(candidate: string, fallback: AccessFallbackEnv, now = Date.now()): boolean {
    if (!candidate) return false;
    const { exists, data } = this.read();
    if (!exists) {
      return Boolean(fallback.guestPassword) && passwordsMatch(candidate, fallback.guestPassword);
    }
    if (!data.guest.enabled) return false;
    if (data.guest.expiresAt !== null && data.guest.expiresAt <= now) return false;
    if (data.guest.passwordHash) {
      return verifySharePassword(candidate, data.guest.passwordHash.salt, data.guest.passwordHash.hash);
    }
    return Boolean(fallback.guestPassword) && passwordsMatch(candidate, fallback.guestPassword);
  }

  hasRawGuestEnabledFlag(): boolean {
    const { exists, data } = this.read();
    return exists ? data.guest.enabled : false;
  }

  async updateGuestSettings(
    profileId: string,
    input: {
      enabled: boolean;
      folderId: string | null;
      allowOriginalDownload: boolean;
      expiresAt: number | null;
      password?: { mode: "keep" | "replace" | "clear"; value?: string };
    },
    fallback: AccessFallbackEnv,
  ): Promise<{ revokeGuestSessions: boolean; policy: ResolvedGuestPolicy }> {
    const { data } = this.read();
    const prevEnabled = data.guest.enabled;
    const prevFolder = data.guest.folderByProfile[profileId] ?? null;
    const prevOriginal = data.guest.allowOriginalDownload;
    const prevExpires = data.guest.expiresAt;
    let passwordChanged = false;

    if (input.expiresAt !== null && (!Number.isFinite(input.expiresAt) || input.expiresAt <= Date.now())) {
      throw new Error("访客有效期必须晚于当前时间");
    }

    let nextPasswordHash = data.guest.passwordHash;
    const pwdMode = input.password?.mode ?? "keep";
    if (pwdMode === "clear") {
      nextPasswordHash = null;
      passwordChanged = true;
    } else if (pwdMode === "replace") {
      const clean = validateNewPassword(input.password?.value, "访客口令");
      if (this.verifyAdminPassword(clean, fallback)) {
        throw new Error("访客口令不能与管理员口令相同");
      }
      const hashed = hashSharePassword(clean);
      nextPasswordHash = { hash: hashed.hash, salt: hashed.salt, updatedAt: Date.now() };
      passwordChanged = true;
    }

    if (input.enabled && !nextPasswordHash && !fallback.guestPassword) {
      throw new Error("启用访客登录前，请先设置访客口令");
    }

    data.guest = {
      enabled: input.enabled,
      passwordHash: nextPasswordHash,
      folderByProfile: {
        ...data.guest.folderByProfile,
        [profileId]: input.folderId ? input.folderId : null,
      },
      allowOriginalDownload: input.allowOriginalDownload,
      expiresAt: input.expiresAt,
    };
    await this.write(data);

    const revokeGuestSessions =
      !input.enabled ||
      passwordChanged ||
      prevEnabled !== input.enabled ||
      prevFolder !== (input.folderId || null) ||
      prevOriginal !== input.allowOriginalDownload ||
      prevExpires !== input.expiresAt;

    return {
      revokeGuestSessions,
      policy: this.getGuestPolicy(profileId, fallback),
    };
  }
}
