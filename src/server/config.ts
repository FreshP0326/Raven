import { existsSync, mkdirSync } from "node:fs";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { LibraryProfileStore } from "./library-profiles.js";

try {
  if (existsSync(resolve(".env"))) process.loadEnvFile(resolve(".env"));
} catch {
  // Environment variables can still be supplied by the shell.
}

// Preserve optional tool and network settings from older installations.
for (const key of ["GALLERY_DL", "GALLERY_HOSTS", "GALLERY_PROXIES", "FFMPEG_PATH", "7ZIP_PATH", "DISABLE_DPAPI", "CONFIG_PATH"]) {
  const legacy = process.env["EAGLE_" + key];
  if (legacy !== undefined) process.env["RAVEN_" + key] ??= legacy;
}

function numberEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} 必须是正数`);
  return parsed;
}

function booleanEnv(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`${name} 必须是 true、false、1 或 0`);
}

function defaultWarmConcurrency(): number {
  const cores = cpus().length;
  // 小于4核使用1，否则使用核心数的1/4（最少2，最多4）
  return cores < 4 ? 1 : Math.min(4, Math.max(2, Math.floor(cores / 4)));
}

const dataDir = resolve(process.env.DATA_DIR ?? "data");
mkdirSync(dataDir, { recursive: true });
const envLibraryPath = process.env.EAGLE_LIBRARY_PATH?.trim() || null;
export const libraryProfiles = new LibraryProfileStore(dataDir, envLibraryPath);
export const activeLibraryProfile = libraryProfiles.getActive();
const activeStorage = libraryProfiles.storagePaths(activeLibraryProfile);
mkdirSync(activeStorage.previewCacheDir, { recursive: true });
mkdirSync(activeStorage.backupDir, { recursive: true });

export const config = {
  host: process.env.HOST ?? "127.0.0.1",
  port: numberEnv("PORT", 4177),
  eagleApiUrl: (process.env.EAGLE_API_URL ?? "http://127.0.0.1:41595").replace(/\/$/, ""),
  configuredLibraryPath: activeLibraryProfile.path,
  activeLibraryProfileId: activeLibraryProfile.id,
  adminPassword: process.env.ADMIN_PASSWORD ?? process.env.VIEWER_PASSWORD ?? "eagle",
  guestPassword: process.env.GUEST_PASSWORD?.trim() ?? "",
  guestFolderName: process.env.GUEST_FOLDER_NAME?.trim() || "01_插画",
  sessionSecret: process.env.SESSION_SECRET ?? "local-raven-change-this-secret-now",
  sessionTtlSeconds: numberEnv("SESSION_TTL_SECONDS", 60 * 60 * 24 * 30),
  allowLanHttp: booleanEnv("ALLOW_LAN_HTTP", false),
  secureCookies: booleanEnv("SECURE_COOKIES", false),
  publicUrl: process.env.PUBLIC_URL?.trim().replace(/\/$/, "") || null,
  previewMaxSize: numberEnv("PREVIEW_MAX_SIZE", 2048),
  previewPassthroughMaxBytes: numberEnv("PREVIEW_PASSTHROUGH_MAX_BYTES", 256 * 1024),
  mediaCdnCache: booleanEnv("MEDIA_CDN_CACHE", false),
  mediaTokenWindowSeconds: numberEnv("MEDIA_TOKEN_WINDOW_SECONDS", 900),
  previewWarmQueueSize: numberEnv("PREVIEW_WARM_QUEUE_SIZE", 48),
  previewWarmConcurrency: numberEnv("PREVIEW_WARM_CONCURRENCY", defaultWarmConcurrency()),
  dataDir,
  databasePath: activeStorage.databasePath,
  previewCacheDir: activeStorage.previewCacheDir,
  librarySnapshotPath: activeLibraryProfile.storageMode === "legacy" && process.env.LIBRARY_SNAPSHOT_PATH
    ? resolve(process.env.LIBRARY_SNAPSHOT_PATH)
    : activeStorage.librarySnapshotPath,
  backupDir: activeStorage.backupDir,
  clientDist: resolve("dist-client"),
};

export function validateConfig(): string[] {
  const warnings: string[] = [];
  if (config.adminPassword === "eagle") warnings.push("正在使用默认管理员口令 eagle，请在 .env 中修改 VIEWER_PASSWORD");
  if (!config.guestPassword) warnings.push("未设置 GUEST_PASSWORD，游客登录已禁用");
  if (config.guestPassword && config.guestPassword === config.adminPassword) warnings.push("管理员与游客口令不能相同");
  if (config.sessionSecret.includes("change-this")) warnings.push("SESSION_SECRET 仍为默认值，请在 .env 中替换");
  if (config.publicUrl && config.secureCookies === false) warnings.push("已配置 PUBLIC_URL，但 SECURE_COOKIES=false；公网 HTTPS 部署将无法安全使用会话 Cookie");
  if (config.publicUrl && (config.adminPassword.length < 12 || config.adminPassword.toLowerCase().includes("change-this") || ["password", "12345678", "admin"].includes(config.adminPassword.toLowerCase()))) warnings.push("已配置 PUBLIC_URL，但管理员口令较弱；请设置至少 12 位且不可预测的 VIEWER_PASSWORD");
  return warnings;
}

export function enforceSecureConfig(): void {
  if (config.adminPassword === "eagle") {
    console.error("\n❌ 安全错误：不允许使用默认密码\n");
    console.error("请在 .env 文件中设置：");
    console.error("  VIEWER_PASSWORD=你的强密码\n");
    console.error("示例：");
    console.error("  VIEWER_PASSWORD=MySecurePassword123!\n");
    process.exit(1);
  }
  if (config.sessionSecret.includes("change-this")) {
    console.error("\n❌ 安全错误：SESSION_SECRET 仍为默认值\n");
    console.error("请在 .env 文件中设置一个随机密钥：");
    console.error("  SESSION_SECRET=<至少32位随机字符>\n");
    console.error("可使用以下命令生成：");
    console.error("  node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"\n");
    process.exit(1);
  }
}
