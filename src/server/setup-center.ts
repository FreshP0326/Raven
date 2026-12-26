import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { parseEnvKeys } from "./env-config.js";
import { verifyGalleryDlCapability } from "./creator-gallery.js";
import { inspectFormatTools } from "./format-tools.js";
import { readNetworkSettings } from "./network-settings.js";
import { parseValidPort } from "./port-config.js";
import { readSiteAccounts, summarizeSiteAccounts } from "./site-accounts.js";

export type SetupGoal = "local" | "online-gallery" | "creator-sync" | "remote" | "sharing";
export type SetupStatus = "ready" | "needs-setup" | "attention" | "disabled";
export type SetupItemId =
  | "library"
  | "admin-account"
  | "network"
  | "download-tools"
  | "site-accounts"
  | "online-gallery"
  | "creator-sync"
  | "remote-access"
  | "guest-sharing"
  | "backup"
  | "auto-conversion";

export interface SetupState {
  version: 1;
  completedAt: string | null;
  dismissedAt: string | null;
  wizardDeferredAt: string | null;
  goals: SetupGoal[];
  disabledItems: SetupItemId[];
  wizardStep: number;
}

export interface SetupItem {
  id: SetupItemId;
  title: string;
  summary: string;
  detail: string;
  status: SetupStatus;
  statusLabel: string;
  section: string;
  goals: SetupGoal[];
  optional: boolean;
  actionLabel: string;
}

export interface SetupCandidate {
  path: string;
  name: string;
  source: string;
}

export interface SetupCenterEnvironment {
  appVersion: string;
  engine: "eagle" | "vault-v1";
  profileId: string;
  profileName: string;
  libraryAvailable: boolean;
  indexedCount: number;
  candidates: SetupCandidate[];
  defaultVaultDir: string;
}

export interface SetupCenterPayload {
  state: SetupState;
  shouldShowWizard: boolean;
  showUpgradeBanner: boolean;
  isFirstRun: boolean;
  isUpgrading: boolean;
  counts: {
    ready: number;
    needsSetup: number;
    attention: number;
    disabled: number;
  };
  environment: SetupCenterEnvironment;
  items: SetupItem[];
}

export interface SetupCenterContext {
  engine: "eagle" | "vault-v1";
  profileId: string;
  profileName: string;
  profileCount: number;
  libraryAvailable: boolean;
  indexedCount: number;
  candidates: SetupCandidate[];
  isDefaultAdminPassword: boolean;
  adminPasswordLength: number;
  guestEnabled: boolean;
  guestScoped: boolean;
  shareCount: number;
  backupCount: number;
  syncConfigured: boolean;
  autoConvertEnabled: boolean;
  activeHost: string;
  activePort: number;
  activeSecureCookies: boolean;
  activePublicUrl: string;
}

export interface SetupCenterRoutesOptions {
  dataDir: string;
  envPath?: string;
  requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  getContext(): Promise<SetupCenterContext>;
}

const VALID_GOALS = new Set<SetupGoal>(["local", "online-gallery", "creator-sync", "remote", "sharing"]);
const VALID_ITEMS = new Set<SetupItemId>([
  "library",
  "admin-account",
  "network",
  "download-tools",
  "site-accounts",
  "online-gallery",
  "creator-sync",
  "remote-access",
  "guest-sharing",
  "backup",
  "auto-conversion",
]);
const REQUIRED_ITEMS = new Set<SetupItemId>(["library", "admin-account"]);

const STATUS_LABELS: Record<SetupStatus, string> = {
  ready: "已就绪",
  "needs-setup": "待配置",
  attention: "需注意",
  disabled: "未启用",
};

let cachedVersion: string | null = null;
function detectAppVersion(): string {
  if (cachedVersion) return cachedVersion;
  const candidates = [
    resolve("package.json"),
    resolve(import.meta.dirname ?? ".", "..", "..", "package.json"),
  ];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        cachedVersion = parsed.version.trim();
        return cachedVersion;
      }
    } catch {
      // Try next location.
    }
  }
  cachedVersion = "1.0.0";
  return cachedVersion;
}

function defaultState(): SetupState {
  return {
    version: 1,
    completedAt: null,
    dismissedAt: null,
    wizardDeferredAt: null,
    goals: ["local"],
    disabledItems: [],
    wizardStep: 0,
  };
}

function normalizeGoals(raw: unknown, fallback: SetupGoal[]): SetupGoal[] {
  if (!Array.isArray(raw)) return fallback;
  const next = [...new Set(raw.filter((item): item is SetupGoal => typeof item === "string" && VALID_GOALS.has(item as SetupGoal)))];
  return next.length > 0 ? next : ["local"];
}

function normalizeDisabledItems(raw: unknown, fallback: SetupItemId[]): SetupItemId[] {
  if (!Array.isArray(raw)) return fallback;
  return [...new Set(raw.filter((item): item is SetupItemId =>
    typeof item === "string" && VALID_ITEMS.has(item as SetupItemId) && !REQUIRED_ITEMS.has(item as SetupItemId),
  ))];
}

function setupStatePath(dataDir: string): string {
  return join(dataDir, "setup-state.json");
}

export function readSetupState(dataDir: string): { exists: boolean; state: SetupState } {
  const path = setupStatePath(dataDir);
  if (!existsSync(path)) {
    return { exists: false, state: defaultState() };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SetupState>;
    const step = typeof parsed.wizardStep === "number" && Number.isInteger(parsed.wizardStep)
      ? Math.max(0, Math.min(4, parsed.wizardStep))
      : 0;
    return {
      exists: true,
      state: {
        version: 1,
        completedAt: typeof parsed.completedAt === "string" ? parsed.completedAt : null,
        dismissedAt: typeof parsed.dismissedAt === "string" ? parsed.dismissedAt : null,
        wizardDeferredAt: typeof parsed.wizardDeferredAt === "string" ? parsed.wizardDeferredAt : null,
        goals: normalizeGoals(parsed.goals, ["local"]),
        disabledItems: normalizeDisabledItems(parsed.disabledItems, []),
        wizardStep: step,
      },
    };
  } catch {
    return { exists: false, state: defaultState() };
  }
}

export async function writeSetupState(dataDir: string, state: SetupState): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const target = setupStatePath(dataDir);
  const tmp = `${target}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(tmp, target);
}

function makeItem(
  id: SetupItemId,
  title: string,
  summary: string,
  detail: string,
  status: SetupStatus,
  section: string,
  goals: SetupGoal[],
  optional: boolean,
  actionLabel: string,
  disabledItems: Set<SetupItemId>,
): SetupItem {
  const effectiveStatus: SetupStatus = optional && disabledItems.has(id) ? "disabled" : status;
  return {
    id,
    title,
    summary,
    detail: effectiveStatus === "disabled" && disabledItems.has(id) ? "已按需跳过，可随时重新启用。" : detail,
    status: effectiveStatus,
    statusLabel: STATUS_LABELS[effectiveStatus],
    section,
    goals,
    optional,
    actionLabel,
  };
}

export async function computeSetupCenter(
  dataDir: string,
  ctx: SetupCenterContext,
  envPath = process.env.RAVEN_CONFIG_PATH ?? resolve(".env"),
): Promise<SetupCenterPayload> {
  const { exists, state } = readSetupState(dataDir);
  const goalSet = new Set<SetupGoal>(state.goals);
  const disabledSet = new Set<SetupItemId>(state.disabledItems);

  const hasNetworkFile = existsSync(join(dataDir, "network-settings.json"));
  const hasAccountsFile = existsSync(join(dataDir, "site-accounts.enc.json"));
  const hasAccessFile = existsSync(join(dataDir, "access-settings.json"));

  const env = parseEnvKeys(envPath);
  // The installer keeps this marker across restarts, even after the first password creates access-settings.json.
  const newInstall = process.env.RAVEN_INSTALLED === "true" &&
    (env.RAVEN_FIRST_RUN_SETUP ?? env.EAGLE_FIRST_RUN_SETUP) === "true" && !env.VIEWER_PASSWORD;
  const isUpgrading =
    !exists && !newInstall &&
    (ctx.indexedCount > 0 ||
      ctx.profileCount > 1 ||
      ctx.backupCount > 0 ||
      hasNetworkFile ||
      hasAccountsFile ||
      hasAccessFile);
  const isFirstRun = !exists && !isUpgrading;
  const shouldShowWizard = !state.completedAt && !state.wizardDeferredAt && !isUpgrading;
  const showUpgradeBanner = isUpgrading && !state.completedAt && !state.dismissedAt;

  const [network, galleryDl, formatTools, storedAccounts] = await Promise.all([
    readNetworkSettings(dataDir).catch(() => ({
      proxyMode: "system" as const,
      proxyUrl: "",
      maxFileSizeBytes: 1024 * 1024 * 1024,
      downloads: 3,
      requestsPerSecond: 2,
    })),
    verifyGalleryDlCapability(dataDir).catch(() => ({ available: false, version: null })),
    inspectFormatTools().catch(() => []),
    readSiteAccounts(dataDir).catch(() => ({ version: 1 as const })),
  ]);

  const ffmpegTool = formatTools.find((t) => t.id === "ffmpeg");
  const ffmpegAvailable = ffmpegTool?.state === "available";
  const siteSummaries = summarizeSiteAccounts(storedAccounts, galleryDl.available);
  const configuredSites = siteSummaries.filter((s) => s.configured);
  const siteErrors = siteSummaries.filter((s) => Boolean(s.lastError));
  const onlineGalleryConfigured = siteSummaries.filter(
    (s) => (s.site === "pixiv" || s.site === "danbooru" || s.site === "gelbooru") && s.hasWebSession,
  );

  const effectiveHost = env.HOST?.trim() || ctx.activeHost || "127.0.0.1";
  const effectivePort = parseValidPort(env.PORT) ?? ctx.activePort;
  const effectivePublicUrl = env.PUBLIC_URL?.trim() || ctx.activePublicUrl || "";
  const effectiveSecureCookies = env.SECURE_COOKIES
    ? env.SECURE_COOKIES.trim().toLowerCase() === "true" || env.SECURE_COOKIES.trim() === "1"
    : ctx.activeSecureCookies;

  const items: SetupItem[] = [
    makeItem(
      "library",
      "图库连接",
      "连接现有 Eagle 图库或创建新的 Raven 原生 Vault 图库",
      ctx.libraryAvailable
        ? `当前图库「${ctx.profileName}」已就绪（${ctx.indexedCount} 项素材）。`
        : "尚未连接可用图库，请连接已有目录或新建 Vault 图库。",
      ctx.libraryAvailable ? "ready" : "needs-setup",
      "index",
      ["local"],
      false,
      ctx.libraryAvailable ? "管理图库" : "连接图库",
      disabledSet,
    ),
    makeItem(
      "admin-account",
      "管理员口令",
      "确保管理员口令非默认值且具备足够强度",
      ctx.isDefaultAdminPassword
        ? "当前仍在使用默认管理员口令，请尽快修改。"
        : ctx.adminPasswordLength < 12
          ? `已设置自定义口令（${ctx.adminPasswordLength} 位）；若开启公网访问建议至少 12 位。`
          : "已配置高强度自定义管理员口令。",
      ctx.isDefaultAdminPassword ? "attention" : "ready",
      "security",
      ["local", "remote", "sharing"],
      false,
      "修改口令",
      disabledSet,
    ),
    makeItem(
      "network",
      "网络与代理",
      "统一管理直连、系统代理或手动代理及下载限速",
      network.proxyMode === "manual"
        ? `已启用手动代理（${network.proxyUrl}），并发 ${network.downloads}。`
        : network.proxyMode === "system"
          ? hasNetworkFile
            ? `已启用系统代理模式，并发 ${network.downloads}。`
            : `默认跟随系统代理（无系统代理时自动直连），并发 ${network.downloads}。`
          : `直连模式（下载并发 ${network.downloads}，速率 ${network.requestsPerSecond}/秒）。`,
      network.proxyMode !== "direct" || hasNetworkFile
        ? "ready"
        : goalSet.has("online-gallery") || goalSet.has("creator-sync")
          ? "needs-setup"
          : "ready",
      "network",
      ["online-gallery", "creator-sync"],
      true,
      "配置网络",
      disabledSet,
    ),
    makeItem(
      "download-tools",
      "外部下载与媒体工具",
      "检测 gallery-dl 与 FFmpeg 可用性（可选组件）",
      `gallery-dl：${galleryDl.available ? `已安装 (${galleryDl.version ?? "ok"})` : "未检测到"} · FFmpeg：${ffmpegAvailable ? "已安装" : "未检测到"}`,
      galleryDl.available && ffmpegAvailable
        ? "ready"
        : goalSet.has("creator-sync") && !galleryDl.available
          ? "attention"
          : "needs-setup",
      "tools",
      ["creator-sync"],
      true,
      "检查工具",
      disabledSet,
    ),
    makeItem(
      "site-accounts",
      "站点账号与凭据",
      "使用本机加密统一保存 Pixiv / Danbooru / Gelbooru / X 凭据",
      siteErrors.length > 0
        ? `部分站点最近验证失败：${siteErrors.map((s) => s.label).join("、")}。`
        : configuredSites.length > 0
          ? `已配置 ${configuredSites.length} 个站点：${configuredSites.map((s) => s.label).join("、")}。`
          : "尚未配置任何站点凭据；公开浏览可直接使用，收藏与同步需要凭据。",
      siteErrors.length > 0
        ? "attention"
        : configuredSites.length > 0
          ? "ready"
          : goalSet.has("online-gallery") || goalSet.has("creator-sync")
            ? "needs-setup"
            : "needs-setup",
      "sites",
      ["online-gallery", "creator-sync"],
      true,
      "管理账号",
      disabledSet,
    ),
    makeItem(
      "online-gallery",
      "在线图库",
      "浏览 Pixiv、Danbooru、Gelbooru 作品并一键收藏入库",
      onlineGalleryConfigured.length > 0
        ? `已接入 ${onlineGalleryConfigured.map((s) => s.label).join("、")} 登录态，支持收藏与原图。`
        : "支持直接公开浏览；如需浏览收藏夹与高清原图，请先配置站点账号。",
      onlineGalleryConfigured.length > 0
        ? "ready"
        : goalSet.has("online-gallery")
          ? "needs-setup"
          : "ready",
      "sites",
      ["online-gallery"],
      true,
      "前往站点设置",
      disabledSet,
    ),
    makeItem(
      "creator-sync",
      "画师订阅同步",
      "定时同步已订阅画师作品，支持断点续传与失败重试",
      ctx.engine !== "vault-v1"
        ? "当前为兼容模式（Eagle 图库），切换至 Vault-V1 原生图库后可用。"
        : !galleryDl.available && goalSet.has("creator-sync")
          ? "未检测到 gallery-dl，请先安装或配置路径后启用订阅同步。"
          : ctx.syncConfigured
            ? "Vault-V1 画师同步模块已就绪。"
            : "可在画师视图添加订阅，或先完成站点凭据与工具检查。",
      ctx.engine !== "vault-v1"
        ? "disabled"
        : !galleryDl.available && goalSet.has("creator-sync")
          ? "attention"
          : ctx.syncConfigured
            ? "ready"
            : "needs-setup",
      "sync",
      ["creator-sync"],
      true,
      "打开同步设置",
      disabledSet,
    ),
    makeItem(
      "remote-access",
      "局域网与公网访问",
      "按需开启手机局域网扫码访问或 HTTPS 公网反向代理",
      effectivePublicUrl && !effectiveSecureCookies
        ? `已填写公网地址 ${effectivePublicUrl}，但 SECURE_COOKIES 未开启，请检查安全设置。`
        : effectivePublicUrl
          ? `已配置公网 HTTPS 访问（${effectivePublicUrl}）。`
          : effectiveHost === "0.0.0.0" || effectiveHost === "::"
            ? `已开启局域网监听（${effectiveHost}:${effectivePort}）。`
            : `仅本机访问（127.0.0.1:${effectivePort}），默认最安全。`,
      effectivePublicUrl && !effectiveSecureCookies
        ? "attention"
        : effectivePublicUrl || effectiveHost === "0.0.0.0" || effectiveHost === "::"
          ? "ready"
          : goalSet.has("remote")
            ? "needs-setup"
            : "ready",
      "remote",
      ["remote"],
      true,
      "配置远程访问",
      disabledSet,
    ),
    makeItem(
      "guest-sharing",
      "访客权限与分享链接",
      "按文件夹限制访客可见范围，创建带口令与过期时间的分享链接",
      ctx.guestEnabled && !ctx.guestScoped
        ? "访客登录已启用但未绑定有效授权文件夹，当前访客请求将被安全拦截。"
        : ctx.guestScoped || ctx.shareCount > 0
          ? `访客授权：${ctx.guestScoped ? "已绑定文件夹" : "未启用"} · 分享链接：${ctx.shareCount} 条。`
          : "当前未开启访客口令访问，也没有对外分享链接。",
      ctx.guestEnabled && !ctx.guestScoped
        ? "attention"
        : ctx.guestScoped || ctx.shareCount > 0
          ? "ready"
          : goalSet.has("sharing")
            ? "needs-setup"
            : "ready",
      "security",
      ["sharing"],
      true,
      "管理权限与分享",
      disabledSet,
    ),
    makeItem(
      "backup",
      "备份与快照",
      "定期备份数据库或创建 Vault 安全快照以防误操作",
      ctx.backupCount > 0
        ? `已检测到 ${ctx.backupCount} 份备份或快照。`
        : ctx.indexedCount > 0
          ? "图库已有素材但尚未创建备份，建议定期创建快照。"
          : "导入素材后可在索引设置中创建备份或快照。",
      ctx.backupCount > 0
        ? "ready"
        : ctx.indexedCount > 0
          ? "attention"
          : "needs-setup",
      "index",
      ["local"],
      true,
      "前往备份",
      disabledSet,
    ),
    makeItem(
      "auto-conversion",
      "导入后自动转换",
      "可选开启 AVIF/WebP 自动压缩转换以节省磁盘空间",
      ctx.autoConvertEnabled
        ? "已开启导入后自动格式转换。"
        : "默认关闭，导入文件保留原格式；可按需开启。",
      ctx.autoConvertEnabled ? "ready" : "needs-setup",
      "conversion",
      ["local"],
      true,
      "转换设置",
      disabledSet,
    ),
  ];

  const counts = {
    ready: items.filter((i) => i.status === "ready").length,
    needsSetup: items.filter((i) => i.status === "needs-setup").length,
    attention: items.filter((i) => i.status === "attention").length,
    disabled: items.filter((i) => i.status === "disabled").length,
  };

  return {
    state,
    shouldShowWizard,
    showUpgradeBanner,
    isFirstRun,
    isUpgrading,
    counts,
    environment: {
      appVersion: detectAppVersion(),
      engine: ctx.engine,
      profileId: ctx.profileId,
      profileName: ctx.profileName,
      libraryAvailable: ctx.libraryAvailable,
      indexedCount: ctx.indexedCount,
      candidates: ctx.candidates,
      defaultVaultDir: join(homedir(), "Pictures", "Raven.vault"),
    },
    items,
  };
}

export function registerSetupCenterRoutes(app: FastifyInstance, opts: SetupCenterRoutesOptions): void {
  const envPath = opts.envPath ?? process.env.RAVEN_CONFIG_PATH ?? resolve(".env");

  app.get("/api/admin/setup-center", async (request, reply) => {
    if (!(await opts.requireAdmin(request, reply))) return;
    const ctx = await opts.getContext();
    return computeSetupCenter(opts.dataDir, ctx, envPath);
  });

  app.put<{
    Body: {
      goals?: unknown;
      disabledItems?: unknown;
      wizardStep?: unknown;
      markCompleted?: unknown;
      dismissBanner?: unknown;
      deferWizard?: unknown;
      reopenWizard?: unknown;
    };
  }>("/api/admin/setup-center/state", async (request, reply) => {
    if (!(await opts.requireAdmin(request, reply))) return;
    const body = request.body ?? {};
    const { state } = readSetupState(opts.dataDir);
    const now = new Date().toISOString();

    const next: SetupState = {
      version: 1,
      completedAt: state.completedAt,
      dismissedAt: state.dismissedAt,
      wizardDeferredAt: state.wizardDeferredAt,
      goals: body.goals !== undefined ? normalizeGoals(body.goals, state.goals) : state.goals,
      disabledItems: body.disabledItems !== undefined
        ? normalizeDisabledItems(body.disabledItems, state.disabledItems)
        : state.disabledItems,
      wizardStep: state.wizardStep,
    };

    if (body.wizardStep !== undefined) {
      if (typeof body.wizardStep !== "number" || !Number.isInteger(body.wizardStep) || body.wizardStep < 0 || body.wizardStep > 4) {
        return reply.code(400).send({ error: "wizardStep 必须是 0 到 4 之间的整数" });
      }
      next.wizardStep = body.wizardStep;
    }

    if (body.markCompleted === true) {
      next.completedAt = now;
      next.dismissedAt = null;
      next.wizardDeferredAt = null;
      next.wizardStep = 4;
    }
    if (body.deferWizard === true) next.wizardDeferredAt = now;
    if (body.dismissBanner === true) {
      next.dismissedAt = now;
    }
    if (body.reopenWizard === true) {
      next.completedAt = null;
      next.dismissedAt = null;
      next.wizardDeferredAt = null;
      next.wizardStep = 0;
    }

    await writeSetupState(opts.dataDir, next);
    const ctx = await opts.getContext();
    return computeSetupCenter(opts.dataDir, ctx, envPath);
  });
}
