import "./security-access.css";
import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Clock,
  Copy,
  Download,
  Eye,
  Folder,
  Image as ImageIcon,
  Info,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import type { ShareSecretResponse, ShareSummary } from "../types";
import { QrCode, downloadQrPng } from "./QrCode";
import { ToggleSwitch } from "./ToggleSwitch";

export interface AccessFolderOption {
  id: string;
  name: string;
  path: string;
  depth: number;
}

export interface AccessStateResponse {
  admin: {
    usingCustomPassword: boolean;
    passwordLength: number;
    isDefaultPassword: boolean;
  };
  guest: {
    enabled: boolean;
    active: boolean;
    expired: boolean;
    hasPassword: boolean;
    folderId: string | null;
    folderName: string | null;
    folderPath: string | null;
    folderMissing: boolean;
    allowOriginalDownload: boolean;
    expiresAt: number | null;
    activeSessions: number;
  };
  activeProfileId: string;
  folders: AccessFolderOption[];
}

export interface GuestPreviewResponse {
  mode: "guest" | "share";
  label: string;
  enabled: boolean;
  authorized: boolean;
  reason?: string;
  rootFolderId: string | null;
  rootFolderName: string | null;
  allowOriginalDownload: boolean;
  expiresAt: number | null;
  folders: Array<{ id: string; name: string; path: string }>;
  totalItems: number;
  sampleItems: Array<{ id: string; name: string; ext: string; modificationTime: number; width: number; height: number }>;
  mediaAccess: { token: string; expiresAt: number } | null;
}

function formatExpiry(timestamp: number | null): string {
  if (!timestamp) return "永久有效";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(timestamp);
}

function formatCompactExpiry(timestamp: number | null): string {
  if (!timestamp) return "永久有效";
  const d = new Date(timestamp);
  return `${d.getMonth() + 1}月${d.getDate()}日到期`;
}

function statusLabel(status: ShareSummary["status"]): string {
  if (status === "active") return "生效中";
  if (status === "expired") return "已过期";
  if (status === "revoked") return "已撤销";
  return "目标缺失";
}

function statusClass(status: ShareSummary["status"]): string {
  if (status === "active") return "is-active";
  if (status === "expired") return "is-expired";
  if (status === "revoked") return "is-revoked";
  return "is-missing-folder";
}

function toLocalDateTimeInput(timestamp: number | null): string {
  if (!timestamp) return "";
  const date = new Date(timestamp - new Date().getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
}

function formatAspectRatio(width: number, height: number): string | null {
  if (!width || !height) return null;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(width), Math.round(height));
  const rw = Math.round(width) / divisor;
  const rh = Math.round(height) / divisor;
  if (rw <= 24 && rh <= 24) return `${rw}:${rh}`;
  const ratio = width / height;
  if (Math.abs(ratio - 16 / 9) < 0.08) return "16:9";
  if (Math.abs(ratio - 4 / 3) < 0.08) return "4:3";
  if (Math.abs(ratio - 3 / 4) < 0.08) return "3:4";
  if (Math.abs(ratio - 1) < 0.05) return "1:1";
  return `${ratio.toFixed(1)}:1`;
}

export function AdminPasswordCard({
  admin,
  onUpdated,
}: {
  admin: AccessStateResponse["admin"];
  onUpdated: (next: AccessStateResponse) => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const weakWarning = admin.isDefaultPassword || admin.passwordLength < 12;
  const canSubmit =
    !busy
    && currentPassword.length > 0
    && newPassword.trim().length >= 8
    && confirmPassword.trim().length >= 8
    && newPassword === confirmPassword;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    if (newPassword !== confirmPassword) {
      setError("两次输入的新口令不一致");
      return;
    }
    if (newPassword.trim().length < 8) {
      setError("新口令至少需要 8 个字符");
      return;
    }
    setBusy(true);
    try {
      const res = await api<AccessStateResponse & { revoked: number }>("/api/admin/access/admin-password", {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions: revokeOthers }),
      });
      onUpdated(res);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice(revokeOthers ? `管理员口令已更新，并已结束 ${res.revoked} 台其他设备会话。` : "管理员口令已更新。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "修改管理员口令失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section-block">
      <h2 className="settings-section-heading">管理员口令</h2>
      <div className="settings-card security-card">
        <div className={`security-callout${weakWarning ? " is-warn" : " is-ok"}`}>
          {weakWarning ? <ShieldAlert size={16} aria-hidden="true" /> : <KeyRound size={16} aria-hidden="true" />}
          <span>
            {admin.isDefaultPassword
              ? "当前仍在使用默认管理员口令，请立即修改。"
              : admin.passwordLength < 12
                ? "当前口令长度不足 12 位，如需开启公网访问建议加长。"
                : admin.usingCustomPassword
                  ? "已启用自定义管理员口令（哈希保存，不写入明文配置）。"
                  : "正在使用环境变量配置的管理员口令，可在此随时修改。"}
          </span>
        </div>

        <form className="security-form" onSubmit={(event) => void submit(event)}>
          <div className="security-grid-3">
            <label className="ui-field">
              <span className="ui-field-label">当前口令</span>
              <input
                className="ui-input"
                type="password"
                required
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </label>
            <label className="ui-field">
              <span className="ui-field-label">新口令（至少 8 位）</span>
              <input
                className="ui-input"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                placeholder="建议 12 位以上"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </label>
            <label className="ui-field">
              <span className="ui-field-label">确认新口令</span>
              <input
                className="ui-input"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </label>
          </div>
          <div className="security-card-footer">
            <ToggleSwitch
              checked={revokeOthers}
              onChange={setRevokeOthers}
              label="修改后退出其他设备会话"
            />
            <button type="submit" className="security-button is-primary" disabled={!canSubmit}>
              {busy ? "保存中…" : "更新管理员口令"}
            </button>
          </div>
        </form>
        {error && <p className="security-feedback is-error" role="alert">{error}</p>}
        {notice && <p className="security-feedback is-notice" role="status">{notice}</p>}
      </div>
    </section>
  );
}

export function GuestPermissionsCard({
  state,
  onUpdated,
  onPreview,
}: {
  state: AccessStateResponse;
  onUpdated: (next: AccessStateResponse) => void;
  onPreview: () => void;
}) {
  const initialExpiryPreset = state.guest.expiresAt ? "custom" : "forever";
  const initialCustomExpiry = toLocalDateTimeInput(state.guest.expiresAt);

  const [enabled, setEnabled] = useState(state.guest.enabled);
  const [folderId, setFolderId] = useState(state.guest.folderId ?? "");
  const [allowOriginal, setAllowOriginal] = useState(state.guest.allowOriginalDownload);
  const [expiryPreset, setExpiryPreset] = useState<"forever" | "7d" | "30d" | "custom">(initialExpiryPreset);
  const [customExpiry, setCustomExpiry] = useState(initialCustomExpiry);
  const [newGuestPassword, setNewGuestPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setEnabled(state.guest.enabled);
    setFolderId(state.guest.folderId ?? "");
    setAllowOriginal(state.guest.allowOriginalDownload);
    setExpiryPreset(state.guest.expiresAt ? "custom" : "forever");
    setCustomExpiry(toLocalDateTimeInput(state.guest.expiresAt));
  }, [state.guest]);

  const isDirty =
    enabled !== state.guest.enabled
    || folderId !== (state.guest.folderId ?? "")
    || allowOriginal !== state.guest.allowOriginalDownload
    || expiryPreset !== initialExpiryPreset
    || (expiryPreset === "custom" && customExpiry !== initialCustomExpiry)
    || Boolean(newGuestPassword.trim());

  const computeExpiresAt = (): number | null => {
    if (expiryPreset === "forever") return null;
    if (expiryPreset === "7d") return Date.now() + 7 * 86_400_000;
    if (expiryPreset === "30d") return Date.now() + 30 * 86_400_000;
    const parsed = Date.parse(customExpiry);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const expiresAt = computeExpiresAt();
      const body = {
        enabled,
        folderId: folderId || null,
        allowOriginalDownload: allowOriginal,
        expiresAt,
        password: newGuestPassword.trim() ? { mode: "replace", value: newGuestPassword } : { mode: "keep" },
      };
      const res = await api<AccessStateResponse & { revoked: number }>("/api/admin/access/guest", {
        method: "PUT",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify(body),
      });
      onUpdated(res);
      setNewGuestPassword("");
      setNotice(res.revoked > 0 ? `访客权限已保存，并已撤销 ${res.revoked} 个旧访客会话。` : "访客权限已保存。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存访客权限失败");
    } finally {
      setBusy(false);
    }
  };

  const revokeAll = async () => {
    if (!window.confirm("撤销所有访客设备的登录会话？")) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<AccessStateResponse & { revoked: number }>("/api/admin/access/guest/revoke-sessions", {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
      });
      onUpdated(res);
      setNotice(`已撤销 ${res.revoked} 个访客会话。`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "撤销访客会话失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section-block">
      <h2 className="settings-section-heading">访客权限</h2>
      <div className="settings-card security-card">
        <div className={`security-callout${state.guest.folderMissing ? " is-warn" : ""}`}>
          <Info size={15} aria-hidden="true" />
          <span>
            Eagle 与 Vault 模式统一严格按授权文件夹隔离；未指定授权文件夹时，访客将无法查看任何素材。
            {state.guest.folderMissing && (
              <strong className="security-inline-warn">注意：原授权文件夹已移除！</strong>
            )}
          </span>
        </div>

        <form className="security-form" onSubmit={(event) => void save(event)}>
          <div className="security-toggle-row">
            <ToggleSwitch
              checked={enabled}
              onChange={setEnabled}
              label="启用访客口令登录"
            />
            <ToggleSwitch
              checked={allowOriginal}
              onChange={setAllowOriginal}
              label="允许访客下载原图"
            />
          </div>

          <div className="security-grid-3">
            <label className="ui-field">
              <span className="ui-field-label">授权文件夹（含子文件夹）</span>
              <select
                className="ui-select"
                value={folderId}
                onChange={(e) => setFolderId(e.target.value)}
              >
                <option value="">请选择授权文件夹</option>
                {state.folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {"　".repeat(folder.depth)}{folder.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="ui-field">
              <span className="ui-field-label">
                {state.guest.hasPassword ? "更换访客口令" : "设置访客口令"}
              </span>
              <input
                className="ui-input"
                type="password"
                autoComplete="new-password"
                placeholder={state.guest.hasPassword ? "留空保留现有口令" : "至少 8 位字符"}
                value={newGuestPassword}
                onChange={(e) => setNewGuestPassword(e.target.value)}
              />
            </label>
            <label className="ui-field">
              <span className="ui-field-label">有效期</span>
              <select
                className="ui-select"
                value={expiryPreset}
                onChange={(e) => setExpiryPreset(e.target.value as "forever" | "7d" | "30d" | "custom")}
              >
                <option value="forever">永久有效</option>
                <option value="7d">7 天后过期</option>
                <option value="30d">30 天后过期</option>
                <option value="custom">自定义时间</option>
              </select>
            </label>
          </div>

          {expiryPreset === "custom" && (
            <div className="security-grid-2">
              <label className="ui-field">
                <span className="ui-field-label">自定义过期时间</span>
                <input
                  className="ui-input"
                  type="datetime-local"
                  value={customExpiry}
                  onChange={(e) => setCustomExpiry(e.target.value)}
                />
              </label>
            </div>
          )}

          <div className="security-card-footer">
            <div className="security-card-footer-group">
              <button type="button" className="security-button" onClick={onPreview}>
                <Eye size={14} aria-hidden="true" />以访客身份预览
              </button>
              <button
                type="button"
                className="security-button is-danger"
                disabled={busy || state.guest.activeSessions === 0}
                onClick={() => void revokeAll()}
              >
                <Users size={14} aria-hidden="true" />撤销访客会话 ({state.guest.activeSessions})
              </button>
            </div>
            <button type="submit" className="security-button is-primary" disabled={busy || !isDirty}>
              {busy ? "保存中…" : "保存访客权限"}
            </button>
          </div>
        </form>
        {error && <p className="security-feedback is-error" role="alert">{error}</p>}
        {notice && <p className="security-feedback is-notice" role="status">{notice}</p>}
      </div>
    </section>
  );
}

export function ShareLinksCard({
  initialFilter,
  onPreviewShare,
  renderQr,
}: {
  initialFilter?: import("../types").ShareTarget;
  onPreviewShare: (shareId: string) => void;
  renderQr?: (url: string, label: string) => React.ReactNode;
}) {
  const [shares, setShares] = useState<ShareSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState(initialFilter);
  const visibleShares = filter ? shares.filter(s => (s.targetKind ?? "folder") === filter.kind && s.rootFolderId === filter.id) : shares;
  const [createdLink, setCreatedLink] = useState<{ id: string; label: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loadShares = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ shares: ShareSummary[] }>("/api/admin/shares", { cache: "no-store" });
      setShares(res.shares ?? []);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法读取分享列表");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  const rotateShare = async (share: ShareSummary) => {
    if (!window.confirm(`重置「${share.name}」的分享链接？旧链接与已打开会话将立即失效。`)) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<ShareSecretResponse>(`/api/admin/shares/${encodeURIComponent(share.id)}/rotate`, {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
      });
      setCreatedLink({ id: share.id, label: share.name, url: res.shareUrl });
      setNotice("已生成新分享链接。");
      await loadShares();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "重置链接失败");
    } finally {
      setBusy(false);
    }
  };

  const revokeShare = async (share: ShareSummary) => {
    if (!window.confirm(`撤销分享「${share.name}」？访问者将立即失去权限。`)) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/shares/${encodeURIComponent(share.id)}/revoke`, {
        method: "POST",
        headers: { "X-Raven-Admin": "1" },
      });
      if (createdLink?.id === share.id) setCreatedLink(null);
      setNotice("分享已撤销。");
      await loadShares();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "撤销分享失败");
    } finally {
      setBusy(false);
    }
  };

  const updateShare = async (share: ShareSummary, patch: { name: string } | { allowOriginalDownload: boolean }) => {
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/shares/${encodeURIComponent(share.id)}`, {
        method: "PATCH",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify(patch),
      });
      setNotice("name" in patch ? "分享名称已更新。" : "已更新原图下载权限（旧会话需重新进入）。");
      await loadShares();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "更新分享失败");
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("已复制分享链接。");
    } catch {
      setError("复制失败，请手动选中复制。");
    }
  };

  const saveQr = (label: string, url: string) => {
    const safeName = label.replace(/[\\/:*?"<>|]+/g, "_").trim() || "share";
    if (!downloadQrPng(url, `${safeName}-qr.png`, 512)) {
      setError("生成二维码图片失败。");
    }
  };

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {error && <p className="security-feedback is-error" role="alert">{error}</p>}
      {notice && <p className="security-feedback is-notice" role="status">{notice}</p>}
      {createdLink && (
        <section className="share-created-card" role="status">
          <div className="share-created-top">
            <strong style={{ fontSize: 13.5, color: "var(--text-primary)" }}>新分享链接已创建</strong>
            <button
              type="button"
              className="security-button is-ghost is-icon"
              aria-label="隐藏"
              title="隐藏"
              onClick={() => setCreatedLink(null)}
            >
              <X size={15} />
            </button>
          </div>
          <div className="share-created-body">
            <div className="share-created-qr">
              {renderQr ? (
                renderQr(createdLink.url, `分享二维码：${createdLink.label}`)
              ) : (
                <QrCode value={createdLink.url} label={`分享二维码：${createdLink.label}`} size={104} padding={8} />
              )}
            </div>
            <div className="share-created-info">
              <div className="share-created-title">{createdLink.label}</div>
              <div className="share-url-row">
                <input
                  className="share-url-input"
                  type="text"
                  readOnly
                  value={createdLink.url}
                  aria-label="新分享链接"
                />
                <button
                  type="button"
                  className="security-button is-primary"
                  onClick={() => void copyText(createdLink.url)}
                >
                  <Copy size={13} aria-hidden="true" />复制链接
                </button>
                <button
                  type="button"
                  className="security-button"
                  onClick={() => saveQr(createdLink.label, createdLink.url)}
                >
                  <Download size={13} aria-hidden="true" />保存二维码
                </button>
              </div>
              <span className="share-created-warn">
                <AlertTriangle size={13} aria-hidden="true" />
                完整链接仅显示一次，请立即保存
              </span>
            </div>
          </div>
        </section>
      )}

      <section className="settings-card security-card is-flush">
        <div className="security-card-head" style={{ padding: "14px 18px", borderBottom: "1px solid var(--line)" }}>
          <strong style={{ overflowWrap: "anywhere" }}>分享链接{filter ? " · " + filter.name : ""}</strong>
          {filter && <button className="security-button" onClick={() => setFilter(undefined)}>查看全部</button>}
        </div>
        {loading ? (
          <p className="security-empty">正在读取分享列表…</p>
        ) : visibleShares.length === 0 ? (
          <p className="security-empty">暂无链接。右键点击文件夹、文件或创作者，选择「分享」。</p>
        ) : (
          <div className="share-list">
            {visibleShares.map((share) => (
              <div className="share-list-row" key={share.id}>
                <div className="share-list-info">
                  <div className="share-list-title-line">
                    {share.status === "active" ? (
                      <input className="share-edit-name" aria-label="分享名称" maxLength={80} key={share.name}
                        defaultValue={share.name} disabled={busy}
                        onKeyDown={e => {
                          if (e.key === "Escape") { e.stopPropagation(); e.currentTarget.value = share.name; }
                          if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
                        }}
                        onBlur={e => {
                          const name = e.currentTarget.value.trim();
                          e.currentTarget.value = share.name;
                          if (name && name !== share.name) void updateShare(share, { name });
                        }} />
                    ) : <strong>{share.name}</strong>}
                    <span className={`share-status-pill ${statusClass(share.status)}`}>
                      <i className="share-status-dot" aria-hidden="true" />
                      {statusLabel(share.status)}
                    </span>
                  </div>
                  <div className="share-list-meta">
                    {share.targetKind === "file" ? "文件" : share.targetKind === "creator" ? "创作者" : "文件夹"}：{share.rootFolderPath ?? "已删除"} · {share.passwordProtected ? "口令保护" : "免口令"} · 访问 {share.accessCount} 次 · {formatCompactExpiry(share.expiresAt)}
                  </div>
                </div>
                <div className="share-list-actions">
                  {share.status === "active" && (
                    <ToggleSwitch
                      compact
                      label="原图"
                      labelPosition="left"
                      checked={share.allowOriginalDownload}
                      disabled={busy}
                      ariaLabel={`${share.name} 允许下载原图`}
                      onChange={() => void updateShare(share, { allowOriginalDownload: !share.allowOriginalDownload })}
                    />
                  )}
                  <button type="button" className="security-button" onClick={() => onPreviewShare(share.id)}>
                    <Eye size={13} aria-hidden="true" />预览
                  </button>
                  {share.status === "active" && (
                    <button type="button" className="security-button" disabled={busy} onClick={() => void rotateShare(share)}>
                      <RefreshCw size={13} aria-hidden="true" />重置
                    </button>
                  )}
                  {(share.status === "active" || share.status === "missing-folder") && (
                    <button type="button" className="security-button is-danger" disabled={busy} onClick={() => void revokeShare(share)}>
                      <Trash2 size={13} aria-hidden="true" />撤销
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function GuestPreviewModal({
  shareId,
  onClose,
}: {
  shareId?: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<GuestPreviewResponse | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const url = shareId
      ? `/api/admin/access/guest-preview?shareId=${encodeURIComponent(shareId)}`
      : "/api/admin/access/guest-preview";
    void api<GuestPreviewResponse>(url, { cache: "no-store" })
      .then((res) => { if (!cancelled) setData(res); })
      .catch((caught) => { if (!cancelled) setError(caught instanceof Error ? caught.message : "无法生成预览"); });
    return () => { cancelled = true; };
  }, [shareId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="guest-preview-backdrop" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label="以访客身份预览"
        className="guest-preview-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="guest-preview-header">
          <div className="guest-preview-title-wrap">
            <h2>以访客身份预览</h2>
            {data && (
              <span className={`share-status-pill ${data.authorized ? "is-active" : "is-missing-folder"}`}>
                {data.authorized ? "访客可访问" : "当前不可访问"}
              </span>
            )}
          </div>
          <button
            type="button"
            className="security-button is-ghost is-icon"
            onClick={onClose}
            aria-label="关闭预览"
            title="关闭预览 (Esc)"
          >
            <X size={17} />
          </button>
        </header>

        <div className="guest-preview-body scrollbar-fade">
          {error && <p className="security-feedback is-error" role="alert">{error}</p>}
          {!data && !error && <p className="security-empty">正在模拟访客可见范围…</p>}
          {data && (
            <>
              <div className="guest-preview-summary">
                <span className="guest-preview-meta-item">
                  <Folder size={13} aria-hidden="true" />
                  授权范围：{data.rootFolderName ?? "未配置"}
                </span>
                <span className="guest-preview-sep" aria-hidden="true">·</span>
                <span className="guest-preview-meta-item">
                  <ImageIcon size={13} aria-hidden="true" />
                  可见素材：{data.totalItems} 项
                </span>
                <span className="guest-preview-sep" aria-hidden="true">·</span>
                <span className="guest-preview-meta-item">
                  <Eye size={13} aria-hidden="true" />
                  {data.allowOriginalDownload ? "允许下载原图" : "仅限缩略/预览"}
                </span>
                <span className="guest-preview-sep" aria-hidden="true">·</span>
                <span className="guest-preview-meta-item">
                  <Clock size={13} aria-hidden="true" />
                  {formatExpiry(data.expiresAt)}
                </span>
              </div>

              {data.reason && (
                <div className="security-callout is-warn">
                  <ShieldAlert size={15} aria-hidden="true" />
                  <span>{data.reason}</span>
                </div>
              )}

              <div className="guest-preview-frame">
                <div className="guest-preview-hint">
                  <Info size={14} aria-hidden="true" />
                  <span>以下为访客视角可见的真实范围，已隐藏未授权目录与原图下载入口</span>
                </div>

                <h3 className="guest-preview-section-label">可见内容预览</h3>

                {data.sampleItems.length > 0 ? (
                  <div className="guest-preview-grid">
                    {data.sampleItems.map((item) => {
                      const accessParam = data.mediaAccess ? `&access=${encodeURIComponent(data.mediaAccess.token)}` : "";
                      const ratio = formatAspectRatio(item.width, item.height);
                      const ext = item.ext ? item.ext.replace(/^\./, "").toUpperCase() : "";
                      return (
                        <figure key={item.id} className="guest-preview-card">
                          <div className="guest-preview-thumb">
                            <img
                              src={`/media/${encodeURIComponent(item.id)}/thumbnail.webp?v=${item.modificationTime}${accessParam}`}
                              alt={item.name}
                            />
                            {ratio && <span className="guest-preview-ratio">{ratio}</span>}
                          </div>
                          <figcaption className="guest-preview-caption">
                            <strong title={item.name}>{item.name}</strong>
                            <span>
                              {item.width && item.height ? `${item.width} × ${item.height}` : ""}
                              {item.width && item.height && ext ? " · " : ""}
                              {ext}
                            </span>
                          </figcaption>
                        </figure>
                      );
                    })}
                  </div>
                ) : (
                  data.authorized && <p className="security-empty">分享范围内暂无可显示的素材。</p>
                )}
              </div>
            </>
          )}
        </div>

        <footer className="guest-preview-footer">
          <span className="guest-preview-lock-note">
            <Lock size={13} aria-hidden="true" />
            当前以只读访客权限模拟
          </span>
          <button type="button" className="security-button" onClick={onClose}>
            关闭预览
          </button>
        </footer>
      </section>
    </div>
  );
}
