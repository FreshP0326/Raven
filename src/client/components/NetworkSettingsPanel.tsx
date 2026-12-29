import "./network-settings.css";
import { useEffect, useMemo, useState } from "react";
import { Minus, Plus, Wifi } from "lucide-react";
import { api } from "../api";
import type { NetworkSettings, ProxyMode } from "../../server/network-settings";

type CheckStatus = "ok" | "failed" | "unchecked" | "unconfigured";
type SiteCheck = { source: "pixiv" | "danbooru" | "gelbooru"; api: CheckStatus; media: CheckStatus; checkedAt: string };
type CheckResponse = { sites: SiteCheck[]; checkedAt: string };
const DEFAULTS: NetworkSettings = { proxyMode: "system", proxyUrl: "", maxFileSizeBytes: 1024 ** 3, downloads: 3, requestsPerSecond: 2 };
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const labels = { pixiv: "Pixiv", danbooru: "Danbooru", gelbooru: "Gelbooru" } as const;
const proxyModes: readonly [ProxyMode, string][] = [["direct", "直连"], ["system", "系统代理"], ["manual", "手动代理"]];

function timeLabel(value?: string): string {
  return value ? new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "";
}

export function NetworkSettingsPanel({onStateChange}: {onStateChange?: (state: "clean" | "dirty" | "saving") => void} = {}) {
  const [saved, setSaved] = useState<NetworkSettings>();
  const [draft, setDraft] = useState<NetworkSettings>(DEFAULTS);
  const [sites, setSites] = useState<SiteCheck[]>([]);
  const [checkedAt, setCheckedAt] = useState("");
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const [checking, setChecking] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [sizeUnit, setSizeUnit] = useState<"MiB" | "GiB">("GiB");
  const [sizeInput, setSizeInput] = useState("1");

  useEffect(() => {
    const controller = new AbortController();
    void api<NetworkSettings>("/api/admin/network-settings", { signal: controller.signal })
      .then(value => { setSaved(value); setDraft(value); setSizeInput(String(value.maxFileSizeBytes / GIB)); })
      .catch(error => { if (!controller.signal.aborted) setErrorMessage(error instanceof Error ? error.message : "无法读取网络设置"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  const proxyError = useMemo(() => {
    if (draft.proxyMode !== "manual") return "";
    try {
      const url = new URL(draft.proxyUrl);
      return url.hostname && url.port !== "0" && ["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) && !url.username && !url.password && (url.pathname === "" || url.pathname === "/") && !url.search && !url.hash
        ? "" : "请输入不含认证信息的 HTTP、HTTPS 或 SOCKS5 代理地址";
    } catch { return "请输入有效的 HTTP、HTTPS 或 SOCKS5 代理地址"; }
  }, [draft.proxyMode, draft.proxyUrl]);
  const sizeBytes = Number(sizeInput) * (sizeUnit === "MiB" ? MIB : GIB);
  const sizeError = !Number.isSafeInteger(sizeBytes) || sizeBytes < 50 * MIB || sizeBytes > 20 * GIB ? "单文件上限需在 50 MiB 至 20 GiB 之间，且换算结果需为整数字节" : "";
  const nextDraft = { ...draft, proxyUrl: draft.proxyMode === "manual" ? draft.proxyUrl.trim() : "", maxFileSizeBytes: sizeBytes };
  const changes = saved ? (Object.keys(nextDraft) as (keyof NetworkSettings)[]).filter(key => nextDraft[key] !== saved[key]).length : 0;
  const isDirty = changes > 0;
  useEffect(() => {
    onStateChange?.(busy ? "saving" : isDirty ? "dirty" : "clean");
  }, [busy, isDirty, onStateChange]);
  const hasError = !!proxyError || !!sizeError;

  async function check(source?: SiteCheck["source"]) {
    if (source) setChecking(source); else setTesting(true);
    setErrorMessage("");
    try {
      const result = await api<CheckResponse>("/api/admin/network-settings/check", {
        method: "POST", headers: { "X-Raven-Admin": "1" }, body: JSON.stringify(source ? { source } : {}),
      });
      setSites(current => source ? [...current.filter(site => site.source !== source), ...result.sites] : result.sites);
      setCheckedAt(result.checkedAt);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "连接测试失败");
    } finally { if (source) setChecking(undefined); else setTesting(false); }
  }

  async function save() {
    if (!isDirty || hasError || busy) return;
    setBusy(true);
    setErrorMessage("");
    try {
      const value = await api<NetworkSettings>("/api/admin/network-settings", { method: "PUT", headers: { "X-Raven-Admin": "1" }, body: JSON.stringify(nextDraft) });
      if (value.proxyMode !== saved?.proxyMode || value.proxyUrl !== saved?.proxyUrl) {
        setSites([]); setCheckedAt("");
      }
      setSaved(value);
      setDraft({ ...value, proxyUrl: value.proxyMode === "manual" ? value.proxyUrl : draft.proxyUrl });
      setToast("网络设置已保存"); window.setTimeout(() => setToast(""), 1800);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "保存网络设置失败");
    } finally { setBusy(false); }
  }

  function setFileSize(bytes: number) {
    setSizeUnit(bytes < GIB ? "MiB" : "GiB"); setSizeInput(String(bytes / (bytes < GIB ? MIB : GIB)));
    setDraft(value => ({ ...value, maxFileSizeBytes: bytes }));
  }

  const failed = sites.some(site => site.api === "failed" || site.media === "failed");
  const summary = !checkedAt ? "尚未检查" : failed
    ? "部分站点不可达" : sites.length < Object.keys(labels).length ? `已检查 ${sites.length} 个站点 · ${timeLabel(checkedAt)}` : `网络请求可用 · 上次检查 ${timeLabel(checkedAt)}`;

  if (loading) return <div className="network-settings-panel" aria-busy="true"><div className="settings-card network-loading">正在读取网络设置…</div></div>;
  return <div className="network-settings-panel">
    <section className="settings-card network-card">
      <div className="network-overview"><div className="network-summary"><span className={`network-dot${!checkedAt ? " is-unchecked" : failed ? " is-error" : ""}`} />{summary}</div>
        <button className="security-button" disabled={testing || !!checking || busy} onClick={() => void check()}>{testing ? "测试中…" : "测试连接"}</button></div>
      {isDirty && <p className="sync-note">连接测试使用已保存的代理设置。</p>}
      <div className="network-site-list">{(Object.keys(labels) as SiteCheck["source"][]).map(source => {
        const site = sites.find(item => item.source === source);
        const statusLabel = (value?: CheckStatus) => value === "ok" ? "正常" : value === "failed" ? "失败" : value === "unconfigured" ? "未配置" : "未检查";
        return <div className="network-site-row" key={source}><strong>{labels[source]}</strong>
          <span className={`network-badge ${site?.api === "ok" ? "is-ok" : site?.api === "failed" ? "is-error" : ""}`}>API {statusLabel(site?.api)}</span>
          <span className={`network-badge ${site?.media === "ok" ? "is-ok" : site?.media === "failed" ? "is-error" : ""}`}>媒体 {statusLabel(site?.media)}</span>
          <span className="network-site-actions">{site && <span className="network-site-time">{timeLabel(site.checkedAt)}</span>}<button className="network-text-button" disabled={testing || !!checking || busy} onClick={() => void check(source)}>{checking === source ? "检查中" : "检查"}</button></span>
        </div>;
      })}</div>
    </section>

    <fieldset disabled={busy || !saved}>
    <section className="settings-card network-card" aria-label="代理与文件限制">
      <div className="settings-row"><div className="settings-row-copy"><strong>代理模式</strong><p>仅影响本应用发起的网络请求</p></div>
        <div className="pref-segment" role="group" aria-label="代理模式">{proxyModes.map(([mode, label]) => <button key={mode} type="button" aria-pressed={draft.proxyMode === mode} onClick={() => setDraft(value => ({ ...value, proxyMode: mode }))}>{label}</button>)}</div></div>
      {draft.proxyMode === "manual" &&
        <div className="settings-row network-proxy-field"><div className="settings-row-copy"><strong>代理地址</strong>{proxyError && <p role="alert" className="settings-row-error">{proxyError}</p>}</div>
          <input className={`network-url-input${proxyError ? " has-error" : ""}`} aria-label="代理地址" aria-invalid={!!proxyError} placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080" value={draft.proxyUrl} onChange={event => setDraft(value => ({ ...value, proxyUrl: event.target.value }))}/></div>}
      <div className="settings-row network-size-row"><div className="settings-row-copy"><strong>单文件上限</strong><p>图片与视频共用，可设 50 MiB 至 20 GiB</p>{sizeError && <p role="alert" className="settings-row-error">{sizeError}</p>}</div>
        <div className="network-size-control"><input aria-label="单文件大小上限" type="number" min="0" step="any" value={sizeInput} className="network-number" aria-invalid={!!sizeError} onChange={event => setSizeInput(event.target.value)} onBlur={() => { if (!sizeError) setDraft(value => ({ ...value, maxFileSizeBytes: sizeBytes })); }}/><div className="network-unit-segment">{(["MiB", "GiB"] as const).map(unit => <button key={unit} type="button" aria-pressed={sizeUnit === unit} onClick={() => { setSizeUnit(unit); if (sizeInput) setSizeInput(String(sizeBytes / (unit === "MiB" ? MIB : GIB))); }}>{unit}</button>)}</div></div></div>
      <div className="network-presets">{([[256 * MIB,"256 MiB"],[500 * MIB,"500 MiB"],[GIB,"1 GiB"],[5 * GIB,"5 GiB"]] as const).map(([bytes,label]) => <button key={label} type="button" className={sizeBytes === bytes ? "is-selected" : ""} onClick={() => setFileSize(bytes)}>{label}</button>)}</div>
    </section>

    <details className="pref-details network-dictionary" onToggle={event => {
      if (event.currentTarget.open) event.currentTarget.scrollIntoView?.({block: "nearest"});
    }}>
      <summary><strong>标签词典下载</strong><span className="pref-summary">并发 {draft.downloads} · {draft.requestsPerSecond} 次/秒</span></summary>
      <div className="settings-row"><div className="settings-row-copy"><strong>词典下载并发</strong><p>同时下载的标签词典文件数</p></div><div className="network-stepper"><button aria-label="减少词典下载并发" disabled={draft.downloads <= 1} onClick={() => setDraft(value => ({ ...value, downloads: Math.max(1, value.downloads - 1) }))}><Minus size={14}/></button><output>{draft.downloads}</output><button aria-label="增加词典下载并发" disabled={draft.downloads >= 10} onClick={() => setDraft(value => ({ ...value, downloads: Math.min(10, value.downloads + 1) }))}><Plus size={14}/></button><span>个文件</span></div></div>
      <div className="settings-row"><div className="settings-row-copy"><strong>词典请求速率</strong><p>仅限制标签词典请求</p></div><div className="network-stepper"><button aria-label="减少词典请求速率" disabled={draft.requestsPerSecond <= 1} onClick={() => setDraft(value => ({ ...value, requestsPerSecond: Math.max(1, value.requestsPerSecond - 1) }))}><Minus size={14}/></button><output>{draft.requestsPerSecond}</output><button aria-label="增加词典请求速率" disabled={draft.requestsPerSecond >= 20} onClick={() => setDraft(value => ({ ...value, requestsPerSecond: Math.min(20, value.requestsPerSecond + 1) }))}><Plus size={14}/></button><span>次 / 秒</span></div></div>
    </details>
    </fieldset>
    <footer className="network-actions">
      <button className="network-reset" disabled={!saved || busy || JSON.stringify(nextDraft) === JSON.stringify(DEFAULTS)}
        onClick={() => { setDraft(DEFAULTS); setSizeUnit("GiB"); setSizeInput("1"); }}>恢复默认</button>
      <span>{isDirty ? changes + " 项更改未保存" : "连接测试仅检查 API 与媒体域名"}</span>
      <div className="sync-actions">
        {isDirty && saved && <button className="network-reset" disabled={busy}
          onClick={() => { setDraft(saved); setSizeUnit("GiB"); setSizeInput(String(saved.maxFileSizeBytes / GIB)); setErrorMessage(""); }}>放弃更改</button>}
        <button className="network-save" disabled={!isDirty || hasError || busy || testing || !!checking} onClick={() => void save()}>{busy ? "保存中…" : "保存设置"}</button>
      </div>
    </footer>
    {errorMessage && <div className="network-error" role="alert">{errorMessage}</div>}
    {toast && <div className="network-toast" role="status"><Wifi size={15}/>{toast}</div>}
  </div>;
}
