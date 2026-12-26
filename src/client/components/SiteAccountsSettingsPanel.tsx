import "./site-accounts.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, ArrowUpRight, BookOpen, CheckCircle2, Download, Plus, RefreshCw, ShieldCheck } from "lucide-react";
import { api } from "../api";
import type { SettingsSectionId } from "../settings-sections";
import { SiteCatalog, type Instance } from "./SiteCatalog";
import { SiteLogo } from "./SiteLogo";
import { SITE_REGISTRY } from "../site-registry";

type CapabilityState = "ready" | "needs-account" | "needs-tool" | "limited" | "unsupported";

export interface SiteSummary {
  site: string;
  label: string;
  configured: boolean;
  maskedIdentity: string | null;
  hasWebSession?: boolean;
  hasSyncCredential?: boolean;
  capabilities: {
    browse: CapabilityState;
    favorites: CapabilityState;
    original: CapabilityState;
    sync: CapabilityState;
  };
  lastVerifiedAt: string | null;
  lastError: string | null;
  syncNote: string;
}

interface FormatToolInfo {
  id: string;
  name: string;
  state: "available" | "missing" | "unusable";
  version?: string;
  download: string;
}

export interface SiteAccountsResponse {
  storageProtection: "windows-dpapi" | "macos-keychain" | "linux-secret-service" | "local-keyfile";
  effectiveProxy: {
    mode: "direct" | "system" | "manual";
    proxyUrl: string | null;
    source: "direct" | "env" | "windows-system" | "macos-system" | "linux-system" | "manual";
  };
  sites: SiteSummary[];
  tools: {
    galleryDl: {
      available: boolean;
      version: string | null;
      customExecutable: boolean;
      advice?: string;
    };
    formatTools: FormatToolInfo[];
    tagDictionary: {
      installed: boolean;
      sizeBytes: number;
    };
  };
}

interface DownloadVerifyResult {
  ok: boolean;
  proxyMode: string;
  effectiveProxy: string | null;
  proxySource: string;
  directDownload: {
    ok: boolean;
    source: string;
    status: number | null;
    bytes: number;
    format: string | null;
    width?: number;
    height?: number;
    elapsedMs: number;
    errorCode?: string;
    error?: string;
    advice?: string;
  };
  galleryDl: {
    available: boolean;
    version: string | null;
    customExecutable: boolean;
    advice?: string;
  };
  checkedAt: string;
}

const CAP_LABELS: Record<CapabilityState, string> = {
  ready: "可用",
  "needs-account": "需账号",
  "needs-tool": "缺组件",
  limited: "受限",
  unsupported: "暂不支持",
};


const PROXY_SOURCE_LABELS: Record<string, string> = {
  direct: "直连",
  env: "环境变量代理",
  "windows-system": "Windows 系统代理",
  "macos-system": "macOS 系统代理",
  "linux-system": "Linux 系统代理",
  manual: "手动代理",
};

const PROTECTION_LABELS: Record<SiteAccountsResponse["storageProtection"], string> = {
  "windows-dpapi": "Windows DPAPI 加密保护",
  "macos-keychain": "macOS 钥匙串加密保护",
  "linux-secret-service": "Linux 密钥环加密保护",
  "local-keyfile": "本地受限密钥加密保护",
};

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function compactProxyHost(proxyUrl: string | null): string | null {
  if (!proxyUrl) return null;
  try {
    const parsed = new URL(proxyUrl);
    return parsed.host || proxyUrl;
  } catch {
    return proxyUrl.replace(/^https?:\/\//i, "");
  }
}

function compactToolVersion(tool: FormatToolInfo): string {
  if (tool.state !== "available") return "可选组件";
  const raw = (tool.version ?? "").trim();
  if (!raw) return "已就绪";
  const nanazipMatch = raw.match(/NanaZip\s+(\d+(?:\.\d+)*)/i);
  if (nanazipMatch) return `NanaZip ${nanazipMatch[1]}`;
  const sevenZipMatch = raw.match(/7-Zip(?:\s*\([^)]*\))?\s+(\d+(?:\.\d+)*)/i);
  if (sevenZipMatch) return `v${sevenZipMatch[1]}`;
  const ffmpegMatch = raw.match(/ffmpeg\s+version\s+v?(\d+(?:\.\d+)*)/i);
  if (ffmpegMatch) return `v${ffmpegMatch[1]}`;
  const semverMatch = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/);
  if (semverMatch) return `v${semverMatch[1]}`;
  return raw.split(/\s+/).slice(0, 2).join(" ");
}

function compactToolDisplayName(tool: FormatToolInfo): string {
  const lower = tool.name.toLowerCase();
  if (lower.includes("ffmpeg")) return "FFmpeg";
  if (lower.includes("7-zip") || lower.includes("7z") || lower.includes("nanazip")) return "7-Zip";
  return tool.name;
}

export function SiteAccountsSettingsPanel({
  onNavigateSection,
}: {
  onNavigateSection?: (section: SettingsSectionId) => void;
} = {}) {
  const [data, setData] = useState<SiteAccountsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [verifyResult, setVerifyResult] = useState<DownloadVerifyResult | null>(null);
  const [catalog, setCatalog] = useState<string | null>(null);
  const [enabledSites, setEnabledSites] = useState<string[]>(["pixiv", "danbooru", "x"]);
  const [instances, setInstances] = useState<Instance[]>([]);
  const [menuSite, setMenuSite] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError("");
    try {
      const result = await api<SiteAccountsResponse>("/api/admin/site-accounts", { cache: "no-store" });
      setData(result);
      let saved: unknown = null;
      try { saved = JSON.parse(localStorage.getItem("eagle.enabledSites") ?? "null") as unknown; } catch { saved = null; }
      const migrated = result.sites.filter((site) => site.configured).map((site) => site.site);
      const next = Array.isArray(saved) ? saved.filter((value): value is string => typeof value === "string") : ["pixiv", "danbooru", "x"];
      setEnabledSites([...new Set([...next, ...migrated])]);
      let savedInstances: unknown = [];
      try { savedInstances = JSON.parse(localStorage.getItem("eagle.siteInstances") ?? "[]") as unknown; } catch { savedInstances = []; }
      if (Array.isArray(savedInstances)) setInstances(savedInstances.filter((item): item is { id: string; site: string; domain: string } => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && typeof (item as { site?: unknown }).site === "string" && typeof (item as { domain?: unknown }).domain === "string")));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法读取站点与账号状态");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (data) localStorage.setItem("eagle.enabledSites", JSON.stringify(enabledSites)); }, [data, enabledSites]);
  useEffect(() => { if (data) localStorage.setItem("eagle.siteInstances", JSON.stringify(instances)); }, [data, instances]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (site: string, drop: boolean) => {
    const account = data?.sites.find(item => item.site === site);
    setMenuSite(null);
    if (drop && instances.some(instance => instance.site === site) && !window.confirm("移出该平台也会移出其所有实例，继续吗？")) return;
    if (account?.configured && !window.confirm(drop ? "清除凭据并移出列表？本地作品不受影响。" : "清除该站已保存的凭据？")) return;
    if (!account?.configured) {
      if (drop) removeFromList(site);
      return;
    }
    setBusyKey(`del:${site}`);
    setError("");
    setNotice("");
    try {
      const next = await api<SiteAccountsResponse>(`/api/admin/site-accounts/${site}`, {
        method: "DELETE",
        headers: { "X-Raven-Admin": "1" },
      });
      setData(next);
      if (drop) removeFromList(site);
      setNotice("已清除凭据。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "清除凭据失败");
    } finally {
      setBusyKey(null);
    }
  };

  const verifySite = async (site: string) => {
    setBusyKey(`verify:${site}`);
    setError("");
    setNotice("");
    try {
      const next = await api<SiteAccountsResponse & { ok: boolean }>(`/api/admin/site-accounts/${site}/verify`, {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
      });
      setData(next);
      setNotice(`${site.toUpperCase()} 凭据验证通过。`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "站点凭据验证失败");
      await load();
    } finally {
      setBusyKey(null);
    }
  };

  const verifyDownload = async (source?: "pixiv" | "danbooru" | "gelbooru") => {
    setBusyKey("verify-download");
    setError("");
    setNotice("");
    try {
      const result = await api<DownloadVerifyResult>("/api/admin/site-accounts/verify-download", {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify(source ? { source } : {}),
      });
      setVerifyResult(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "下载能力验证失败");
    } finally {
      setBusyKey(null);
    }
  };

  const addSite = (site: string, domain?: string) => {
    setEnabledSites(current => current.includes(site) ? current : [...current, site]);
    if (domain) {
      const id = `${site}:${domain}`;
      setInstances(current => current.some(item => item.id === id) ? current : [...current, { site, domain, id }]);
    }
  };

  const removeFromList = (siteId: string) => {
    setEnabledSites((current) => current.filter((id) => id !== siteId));
    setInstances((current) => current.filter((item) => item.id !== siteId && item.site !== siteId));
    setMenuSite(null);
  };

  const visibleSites = useMemo(() => {
    if (!data) return [];
    return enabledSites.flatMap(id => {
      const account = data.sites.find(item => item.site === id);
      if (!account || !SITE_REGISTRY.some(item => item.id === id)) return [];
      const domains = instances.filter(item => item.site === id);
      return [account, ...domains.map(instance => ({
        ...account, site: instance.id, label: `${account.label} · ${instance.domain}`,
        maskedIdentity: "实例", configured: false, lastVerifiedAt: null, lastError: null,
        syncNote: "实例地址保存在此设备，凭据由平台统一管理。",
      }))];
    });
  }, [data, enabledSites, instances]);

  if (loading && !data) {
    return (
      <div className="site-accounts-panel" aria-busy="true">
        <h2 className="settings-section-heading">站点与账号</h2>
        <div className="settings-card site-card">正在读取站点账号与下载组件状态…</div>
      </div>
    );
  }

  const proxyHost = data ? compactProxyHost(data.effectiveProxy.proxyUrl) : null;
  const proxyLabel = data
    ? `${PROXY_SOURCE_LABELS[data.effectiveProxy.source] ?? data.effectiveProxy.mode}${proxyHost ? ` · ${proxyHost}` : ""}`
    : "";

  return (
    <div className="site-accounts-panel">
      <div className="site-accounts-heading">
        <h2 className="settings-section-heading">站点与账号</h2>
        <button type="button" className="security-button is-primary site-add-button" disabled={!data || Boolean(busyKey)} onClick={() => setCatalog("")}><Plus size={14} aria-hidden="true" />添加站点</button>
      </div>

      {data && (
        <div className="site-accounts-banner">
          <span className="site-accounts-protection">
            <ShieldCheck size={16} aria-hidden="true" />
            {PROTECTION_LABELS[data.storageProtection] ?? "本地受限密钥加密保护"}
          </span>
          {onNavigateSection ? (
            <button
              type="button"
              className="site-accounts-proxy-link"
              onClick={() => onNavigateSection("network")}
              title={data.effectiveProxy.proxyUrl ? `跳转网络与下载（${data.effectiveProxy.proxyUrl}）` : "跳转网络与下载设置"}
            >
              <span>{proxyLabel}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          ) : (
            <span className="site-accounts-proxy">{proxyLabel}</span>
          )}
          <button type="button" className="security-button" disabled={Boolean(busyKey)} onClick={() => void load()}>
            <RefreshCw size={13} aria-hidden="true" />刷新
          </button>
        </div>
      )}

      {error && <p className="site-card-error" role="alert">{error}</p>}
      {notice && <p className="site-toast" role="status">{notice}</p>}

      {visibleSites.map((site) => {
        const isLegacy = site.site === "pixiv" || site.site === "danbooru" || site.site === "gelbooru" || site.site === "x";
        const caps: Array<[string, CapabilityState]> = [
          ["浏览", site.capabilities.browse],
          ["收藏", site.capabilities.favorites],
          ["原图", site.capabilities.original],
          ["同步", site.capabilities.sync],
        ];
        return (
          <section key={site.site} className="settings-card site-card">
            <div className="site-card-main">
              <SiteLogo site={site.site} />
              <div className="site-card-body">
                <div className="site-card-title-row">
                  <strong>{site.label}</strong>
                  <span className="site-identity">{site.maskedIdentity ?? (site.configured ? "已配置" : "未配置")}</span>
                </div>

                <div className="site-capabilities">
                  {caps.map(([label, state]) => (
                    <span key={label} className={`site-cap-inline is-${state}`}>
                      <i className="site-cap-dot" aria-hidden="true" />
                      <span>{label}</span>
                      <strong>{CAP_LABELS[state]}</strong>
                    </span>
                  ))}
                </div>

                <p className="site-card-note">
                  {site.syncNote}
                  {site.lastVerifiedAt && isLegacy && site.site !== "x" && (site.site !== "pixiv" || site.hasWebSession) && ` · 上次验证 ${new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(site.lastVerifiedAt))}`}
                </p>
                {site.lastError && <p className="site-card-error" role="alert">最近校验失败：{site.lastError}</p>}
              </div>

              <div className="site-card-actions">
                <button type="button" className="security-button" disabled={Boolean(busyKey)} onClick={() => { setMenuSite(null); setCatalog(site.site); }}>
                  <BookOpen size={14} aria-hidden="true" />配置教程
                </button>
                {site.configured && isLegacy && site.site !== "x" && (site.site !== "pixiv" || site.hasWebSession) && (
                  <button
                    type="button"
                    className="security-button"
                    disabled={Boolean(busyKey)}
                    onClick={() => void verifySite(site.site)}
                  >
                    {busyKey === `verify:${site.site}` ? "验证中…" : "验证"}
                  </button>
                )}
                <div className="site-more-wrap">
                  <button type="button" className="security-button site-more-button" aria-label="更多操作" onClick={() => setMenuSite((current) => current === site.site ? null : site.site)}>⋯</button>
                  {menuSite === site.site && <div className="site-more-menu">
                    {site.configured && <button type="button" className="is-danger" onClick={() => void remove(site.site, false)}>清除凭据</button>}
                    <button type="button" onClick={() => void remove(site.site, true)}>{site.configured ? "清除并移出列表" : "移出列表"}</button>
                  </div>}
                </div>
              </div>
            </div>
          </section>
        );
      })}

      {catalog !== null && data && (
        <SiteCatalog initial={catalog} data={data} enabled={enabledSites} instances={instances}
          onAdd={addSite} onUpdate={setData} onClose={() => setCatalog(null)} />
      )}

      {data && (
        <section className="settings-card site-card site-tools-card">
          <div className="site-tools-header">
            <strong>组件状态与下载验证</strong>
            <button
              type="button"
              className="security-button"
              disabled={Boolean(busyKey)}
              onClick={() => void verifyDownload()}
            >
              <Download size={13} aria-hidden="true" />
              {busyKey === "verify-download" ? "正在验证…" : "验证下载能力"}
            </button>
          </div>

          {onNavigateSection && <button type="button" className="security-button" onClick={() => onNavigateSection("tools")}>配置外部工具</button>}
          <div className="site-tools-list">
            <div
              className="site-tool-row"
              title={
                data.tools.galleryDl.available
                  ? `gallery-dl ${data.tools.galleryDl.version ?? ""} (${data.tools.galleryDl.customExecutable ? "自定义可执行文件" : "系统 PATH"})`
                  : data.tools.galleryDl.advice ?? "未检测到 gallery-dl"
              }
            >
              <span className="site-tool-line">
                {data.tools.galleryDl.available
                  ? `gallery-dl · v${data.tools.galleryDl.version}${data.tools.galleryDl.customExecutable ? " · 自定义路径" : " · 系统 PATH"}`
                  : "gallery-dl · 未检测到"}
              </span>
              <span className={`site-tool-pill is-${data.tools.galleryDl.available ? "ready" : "needs-tool"}`}>
                {data.tools.galleryDl.available ? "可用" : "未安装"}
              </span>
            </div>

            {data.tools.formatTools.map((tool) => {
              const displayName = compactToolDisplayName(tool);
              const compactVer = compactToolVersion(tool);
              return (
                <div
                  className="site-tool-row"
                  key={tool.id}
                  title={tool.version ? `${tool.name}\n${tool.version}` : `${tool.name} · 缺少时部分格式预览受限`}
                >
                  <span className="site-tool-line">
                    {displayName} · {compactVer}
                  </span>
                  <span className={`site-tool-pill is-${tool.state === "available" ? "ready" : "neutral"}`}>
                    {tool.state === "available" ? "可用" : "可选"}
                  </span>
                </div>
              );
            })}

            <div
              className="site-tool-row"
              title={data.tools.tagDictionary.installed ? `在线标签词典已缓存（${formatBytes(data.tools.tagDictionary.sizeBytes)}）` : "首次使用在线标签联想时自动下载"}
            >
              <span className="site-tool-line">
                {data.tools.tagDictionary.installed
                  ? `在线标签词典 · 已缓存 ${formatBytes(data.tools.tagDictionary.sizeBytes)}`
                  : "在线标签词典 · 按需下载"}
              </span>
              <span className={`site-tool-pill is-${data.tools.tagDictionary.installed ? "ready" : "neutral"}`}>
                {data.tools.tagDictionary.installed ? "已就绪" : "按需下载"}
              </span>
            </div>
          </div>

          {verifyResult && (
            <div
              className={`site-verify-bar${verifyResult.directDownload.ok ? " is-ok" : " is-fail"}`}
              role="status"
              title={
                verifyResult.directDownload.ok
                  ? `HTTP ${verifyResult.directDownload.status} · ${formatBytes(verifyResult.directDownload.bytes)} · ${verifyResult.directDownload.format ?? ""}${verifyResult.directDownload.width && verifyResult.directDownload.height ? ` (${verifyResult.directDownload.width}×${verifyResult.directDownload.height})` : ""} · ${verifyResult.directDownload.elapsedMs} ms · gallery-dl: ${verifyResult.galleryDl.available ? `v${verifyResult.galleryDl.version}` : "未安装"}`
                  : verifyResult.directDownload.error
              }
            >
              {verifyResult.directDownload.ok ? (
                <div className="site-verify-line">
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>
                    直连/代理图片下载通过 · {verifyResult.directDownload.source} · HTTP {verifyResult.directDownload.status} · {formatBytes(verifyResult.directDownload.bytes)} · {verifyResult.directDownload.elapsedMs} ms
                  </span>
                </div>
              ) : (
                <div className="site-verify-stack">
                  <div className="site-verify-line">
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>
                      直连/代理图片下载失败 · {verifyResult.directDownload.source} · {verifyResult.directDownload.error} · {verifyResult.directDownload.elapsedMs} ms
                    </span>
                  </div>
                  {verifyResult.directDownload.advice && (
                    <span className="site-verify-advice">建议：{verifyResult.directDownload.advice}</span>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
