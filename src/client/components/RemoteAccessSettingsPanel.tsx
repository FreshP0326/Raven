import "./remote-access.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  Globe,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Wifi,
} from "lucide-react";
import { api } from "../api";
import { QrCode } from "./QrCode";
import { ToggleSwitch } from "./ToggleSwitch";

type RemoteAccessMode = "local" | "lan" | "public";
type PublicSubMode = "tunnel" | "tailscale";

interface NetworkEndpoint {
  interfaceName: string;
  address: string;
  url: string;
  kind: "lan" | "tailscale" | "virtual";
}

interface RemoteConfigSnapshot {
  mode: RemoteAccessMode;
  publicSubMode: PublicSubMode;
  host: string;
  port: number;
  allowLanHttp: boolean;
  secureCookies: boolean;
  publicUrl: string;
}

interface RemoteAccessResponse {
  active: RemoteConfigSnapshot;
  configured: RemoteConfigSnapshot;
  restartRequired: boolean;
  canAutoRestart: boolean;
  minPort: number;
  maxPort: number;
  localUrl: string;
  endpoints: NetworkEndpoint[];
  firewallCommand: string;
  securityChecklist: {
    strongAdminPassword: boolean;
    httpsEnforced: boolean;
    guestScoped: boolean;
    warnings: string[];
  };
}

interface CheckResult {
  ok: boolean;
  checks: Array<{ id: string; label: string; status: "pass" | "warn" | "fail"; detail: string }>;
  checkedAt: string;
}

const PORT_PRESETS = [4177, 4178, 8177, 14177];

function isPrivateLanIp(address: string): boolean {
  return (
    address.startsWith("192.168.")
    || address.startsWith("10.")
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)
  );
}

function isVirtualEndpoint(ep: NetworkEndpoint): boolean {
  if (ep.kind === "virtual") return true;
  return /hyper-v|vethernet|wsl|docker|virtualbox|vmware/i.test(ep.interfaceName);
}

function stripProtocol(url: string): string {
  return url.replace(/^https?:\/\//i, "");
}

export function RemoteAccessSettingsPanel({ onNavigateSection }: { onNavigateSection?: (id: "security") => void }) {
  const [data, setData] = useState<RemoteAccessResponse | null>(null);
  const [mode, setMode] = useState<RemoteAccessMode>("local");
  const [publicSubMode, setPublicSubMode] = useState<PublicSubMode>("tailscale");
  const [port, setPort] = useState("4177");
  const [publicUrl, setPublicUrl] = useState("");
  const [allowLanHttp, setAllowLanHttp] = useState(false);
  const [showVirtual, setShowVirtual] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckResult | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const { physicalEndpoints, virtualEndpoints, preferredUrl } = useMemo(() => {
    const all = data?.endpoints ?? [];
    const physical = all.filter((ep) => !isVirtualEndpoint(ep));
    const virtual = all.filter((ep) => isVirtualEndpoint(ep));
    physical.sort((a, b) => {
      const score = (ep: NetworkEndpoint) => {
        if (ep.kind === "lan" && isPrivateLanIp(ep.address)) return 0;
        if (ep.kind === "lan") return 1;
        if (ep.kind === "tailscale") return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    const best = physical[0]?.url ?? virtual[0]?.url ?? null;
    return { physicalEndpoints: physical, virtualEndpoints: virtual, preferredUrl: best };
  }, [data?.endpoints]);

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await api<RemoteAccessResponse>("/api/admin/remote-access", { cache: "no-store" });
      setData(res);
      setMode(res.configured.mode);
      setPublicSubMode(res.configured.publicSubMode);
      setPort(String(res.configured.port));
      setPublicUrl(res.configured.publicUrl);
      setAllowLanHttp(res.configured.allowLanHttp);
      const physical = res.endpoints.filter((ep) => !isVirtualEndpoint(ep));
      physical.sort((a, b) => {
        const score = (ep: NetworkEndpoint) => {
          if (ep.kind === "lan" && isPrivateLanIp(ep.address)) return 0;
          if (ep.kind === "lan") return 1;
          if (ep.kind === "tailscale") return 2;
          return 3;
        };
        return score(a) - score(b);
      });
      const preferred = physical[0] ?? res.endpoints[0];
      if (preferred) setQrUrl(preferred.url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法读取远程访问配置");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeQrUrl = qrUrl && data?.endpoints.some((ep) => ep.url === qrUrl) ? qrUrl : preferredUrl;

  const copy = async (text: string, message = "已复制到剪贴板。") => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(message);
    } catch {
      setError("复制失败，请手动选中复制。");
    }
  };

  const save = async (restartNow: boolean, overrideMode?: RemoteAccessMode) => {
    const nextMode = overrideMode ?? mode;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await api<RemoteAccessResponse & { message: string; scheduled: boolean }>("/api/admin/remote-access", {
        method: "PUT",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify({
          mode: nextMode,
          publicSubMode,
          port: Number(port),
          publicUrl: nextMode === "public" ? publicUrl.trim() : "",
          allowLanHttp: nextMode === "lan" || (nextMode === "public" && allowLanHttp),
          restartNow,
        }),
      });
      setData(res);
      setMode(res.configured.mode);
      setNotice(res.message);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存远程访问配置失败");
    } finally {
      setBusy(false);
    }
  };

  const runCheck = async () => {
    setChecking(true);
    setError("");
    try {
      const res = await api<CheckResult>("/api/admin/remote-access/check", {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify(mode === "public" && publicUrl.trim() ? { publicUrl: publicUrl.trim() } : {}),
      });
      setCheckResult(res);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "连接验证失败");
    } finally {
      setChecking(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="remote-access-panel" aria-busy="true">
        <h2 className="settings-section-heading">远程访问</h2>
        <div className="settings-card remote-card">正在读取远程访问配置…</div>
      </div>
    );
  }

  const renderEndpointCard = (ep: NetworkEndpoint, recommended: boolean) => {
    const selected = activeQrUrl === ep.url;
    return (
      <div
        key={ep.url}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        className={`remote-endpoint-card${selected ? " is-selected" : ""}`}
        onClick={() => setQrUrl(ep.url)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setQrUrl(ep.url);
          }
        }}
      >
        <div className="remote-endpoint-info">
          <div className="remote-endpoint-url-row">
            <code>{ep.url}</code>
            {recommended && <span className="remote-recommend-badge">推荐</span>}
          </div>
          <span>{ep.interfaceName}</span>
        </div>
        <button
          type="button"
          className="security-button is-icon"
          aria-label={`复制地址 ${ep.url}`}
          title="复制地址"
          onClick={(event) => {
            event.stopPropagation();
            void copy(ep.url);
          }}
        >
          <Copy size={14} aria-hidden="true" />
        </button>
      </div>
    );
  };

  return (
    <div className="remote-access-panel">
      <h2 className="settings-section-heading">远程访问</h2>

      <section className="settings-card remote-card">
        <div className="remote-card-head">
          <strong>访问模式</strong>
          {data && (
            <span className="remote-listen-pill">
              当前监听：{data.active.host}:{data.active.port}
              {data.restartRequired ? " · 待重启" : ""}
            </span>
          )}
        </div>

        <div className="remote-mode-grid">
          <button
            type="button"
            className={`remote-mode-card${mode === "local" ? " is-selected" : ""}`}
            aria-pressed={mode === "local"}
            onClick={() => setMode("local")}
          >
            {mode === "local" && (
              <span className="remote-mode-check" aria-hidden="true">
                <Check size={11} strokeWidth={3} />
              </span>
            )}
            <div className="remote-mode-title">
              <Monitor size={18} strokeWidth={1.75} aria-hidden="true" />
              <strong>仅本机访问</strong>
            </div>
            <span>最安全，仅当前电脑通过 127.0.0.1 访问</span>
          </button>

          <button
            type="button"
            className={`remote-mode-card${mode === "lan" ? " is-selected" : ""}`}
            aria-pressed={mode === "lan"}
            onClick={() => setMode("lan")}
          >
            {mode === "lan" && (
              <span className="remote-mode-check" aria-hidden="true">
                <Check size={11} strokeWidth={3} />
              </span>
            )}
            <div className="remote-mode-title">
              <Wifi size={18} strokeWidth={1.75} aria-hidden="true" />
              <strong>局域网访问</strong>
            </div>
            <span>同一 Wi-Fi 下的手机、平板扫码直接浏览</span>
          </button>

          <button
            type="button"
            className={`remote-mode-card${mode === "public" ? " is-selected" : ""}`}
            aria-pressed={mode === "public"}
            onClick={() => setMode("public")}
          >
            {mode === "public" && (
              <span className="remote-mode-check" aria-hidden="true">
                <Check size={11} strokeWidth={3} />
              </span>
            )}
            <div className="remote-mode-title">
              <Globe size={18} strokeWidth={1.75} aria-hidden="true" />
              <strong>公网访问引导</strong>
            </div>
            <span>通过 Tailscale 或 Cloudflare Tunnel 安全远程访问</span>
          </button>
        </div>

        <div className="remote-port-row">
          <label className="remote-port-label" htmlFor="remote-port-input">
            监听端口
          </label>
          <input
            id="remote-port-input"
            className="ui-input is-mono remote-port-input"
            type="number"
            min={data?.minPort ?? 1024}
            max={data?.maxPort ?? 65535}
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
          <div className="remote-port-presets">
            {PORT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`remote-preset-pill${Number(port) === preset ? " is-active" : ""}`}
                onClick={() => setPort(String(preset))}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
      </section>

      {mode === "lan" && data && (
        <section className="settings-card remote-card">
          <div className="remote-card-head">
            <strong className="remote-section-title">
              <Smartphone size={15} aria-hidden="true" />
              局域网地址与手机扫码
            </strong>
            <button type="button" className="security-button is-ghost" disabled={busy} onClick={() => void save(false, "local")}>
              恢复仅本机访问
            </button>
          </div>

          {data.endpoints.length === 0 ? (
            <p className="site-card-note">未检测到可用的局域网 IPv4 地址，请检查 Wi-Fi 或网线连接。</p>
          ) : (
            <div className="remote-lan-split">
              <div className="remote-endpoints-col">
                {physicalEndpoints.map((ep, index) => renderEndpointCard(ep, index === 0 && ep.kind === "lan"))}

                {virtualEndpoints.length > 0 && (
                  <div className="remote-virtual-wrap">
                    <button
                      type="button"
                      className="remote-virtual-toggle"
                      aria-expanded={showVirtual}
                      onClick={() => setShowVirtual((prev) => !prev)}
                    >
                      <span>{showVirtual ? "收起" : "展开"} {virtualEndpoints.length} 个虚拟网卡地址（Hyper-V / WSL）</span>
                      <ChevronRight
                        size={14}
                        aria-hidden="true"
                        className={`remote-virtual-caret${showVirtual ? " is-open" : ""}`}
                      />
                    </button>
                    {showVirtual && (
                      <div className="remote-virtual-list">
                        {virtualEndpoints.map((ep) => renderEndpointCard(ep, false))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {activeQrUrl && (
                <div className="remote-qr-panel">
                  <QrCode value={activeQrUrl} label={`扫码访问 ${activeQrUrl}`} size={112} padding={8} />
                  <div className="remote-qr-meta">
                    <strong>扫码访问当前选中地址</strong>
                    <code>{stripProtocol(activeQrUrl)}</code>
                    <span>请保持手机与电脑连接在同一 Wi-Fi</span>
                  </div>
                </div>
              )}
            </div>
          )}

          <details className="remote-firewall-details">
            <summary>Windows 防火墙放行指引</summary>
            <div className="remote-firewall-body">
              <p className="site-card-note">如果手机无法打开上述地址，请在管理员 PowerShell 中放行专用网络入站端口：</p>
              <div className="remote-code-box">
                <code>{data.firewallCommand}</code>
                <button
                  type="button"
                  className="security-button remote-copy-btn"
                  onClick={() => void copy(data.firewallCommand, "已复制防火墙命令。")}
                >
                  <Copy size={13} aria-hidden="true" />复制
                </button>
              </div>
            </div>
          </details>
        </section>
      )}

      {mode === "public" && data && (
        <section className="settings-card remote-card">
          <strong className="remote-section-title">
            <Globe size={15} aria-hidden="true" />
            公网访问方案引导
          </strong>

          <div className="ui-segmented is-subtle" role="tablist" aria-label="公网访问方案">
            <button
              type="button"
              role="tab"
              aria-selected={publicSubMode === "tailscale"}
              className={`ui-segmented-btn${publicSubMode === "tailscale" ? " is-active" : ""}`}
              onClick={() => setPublicSubMode("tailscale")}
            >
              自己出门访问（Tailscale）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={publicSubMode === "tunnel"}
              className={`ui-segmented-btn${publicSubMode === "tunnel" ? " is-active" : ""}`}
              onClick={() => setPublicSubMode("tunnel")}
            >
              分享给朋友（Cloudflare Tunnel）
            </button>
          </div>

          {publicSubMode === "tailscale" ? (
            <div className="remote-guide-block">
              <p>在电脑和手机上登录同一个 Tailscale 账号后，直接使用 Tailscale 私有地址访问，无需在路由器暴露公网端口。</p>
              <div className="remote-code-box">
                <code>tailscale serve --bg http://127.0.0.1:{port}</code>
                <button
                  type="button"
                  className="security-button remote-copy-btn"
                  onClick={() => void copy(`tailscale serve --bg http://127.0.0.1:${port}`)}
                >
                  <Copy size={13} aria-hidden="true" />复制
                </button>
              </div>
            </div>
          ) : (
            <div className="remote-guide-block">
              <p>推荐通过 Cloudflare Tunnel 等 HTTPS 反向代理对外暴露，不要直接将 HTTP 端口映射到公网路由器。</p>
              <div className="remote-code-box">
                <code>cloudflared tunnel --url http://127.0.0.1:{port}</code>
                <button
                  type="button"
                  className="security-button remote-copy-btn"
                  onClick={() => void copy(`cloudflared tunnel --url http://127.0.0.1:${port}`)}
                >
                  <Copy size={13} aria-hidden="true" />复制
                </button>
              </div>
            </div>
          )}

          <label className="ui-field">
            <span className="ui-field-label">
              HTTPS 公网访问地址（{publicSubMode === "tailscale" ? "可选" : "必填"}）
            </span>
            <input
              className="ui-input is-mono"
              type="url"
              placeholder="https://gallery.example.com"
              value={publicUrl}
              onChange={(e) => setPublicUrl(e.target.value)}
            />
          </label>

          {publicSubMode === "tunnel" && (
            <ToggleSwitch
              checked={allowLanHttp}
              onChange={setAllowLanHttp}
              label="同时允许局域网手机通过 HTTP 访问"
            />
          )}
        </section>
      )}

      {data && data.securityChecklist.warnings.length > 0 && (
        <section className="settings-card remote-card remote-warning-card">
          <strong className="remote-warning-title">
            <ShieldAlert size={15} aria-hidden="true" />
            安全检查提醒
          </strong>
          <ul className="remote-warning-list">
            {data.securityChecklist.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
          {onNavigateSection && (
            <div>
              <button type="button" className="security-button" onClick={() => onNavigateSection("security")}>
                前往「安全与分享」检查口令与访客范围
              </button>
            </div>
          )}
        </section>
      )}

      {checkResult && (
        <div className="remote-checks" role="status">
          {checkResult.checks.map((check) => (
            <div className="remote-check-row" key={check.id}>
              <strong>{check.label}</strong>
              <span className={`remote-check-status is-${check.status}`}>
                {check.detail}
              </span>
            </div>
          ))}
        </div>
      )}

      {error && <p className="site-card-error" role="alert">{error}</p>}
      {notice && <p className="site-toast" role="status">{notice}</p>}

      <div className="remote-actions">
        <button type="button" className="security-button" disabled={checking || busy} onClick={() => void runCheck()}>
          <RefreshCw size={13} className={checking ? "spin" : undefined} aria-hidden="true" />{checking ? "验证中…" : "验证连接"}
        </button>
        <button type="button" className="security-button" disabled={busy} onClick={() => void save(false)}>
          仅保存
        </button>
        {data?.canAutoRestart && (
          <button type="button" className="security-button is-primary" disabled={busy} onClick={() => void save(true)}>
            {busy ? "处理中…" : "保存并重启"}
          </button>
        )}
      </div>
    </div>
  );
}
