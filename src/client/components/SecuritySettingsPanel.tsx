import "./security-access.css";
import { useCallback, useEffect, useState } from "react";
import { LogOut, Monitor, RefreshCw, ShieldCheck } from "lucide-react";
import { ApiError, api } from "../api";
import type { AuthSessionSummary } from "../types";
import {
  AdminPasswordCard,
  GuestPermissionsCard,
  GuestPreviewModal,
  ShareLinksCard,
  type AccessStateResponse,
} from "./AccessControlCards";

interface SessionListResponse {
  currentSessionId: string;
  sessions: AuthSessionSummary[];
}

type SessionListState =
  | { status: "loading" }
  | { status: "ready"; currentSessionId: string; sessions: AuthSessionSummary[] }
  | { status: "error"; message: string };

type SecurityTab = "passwords" | "guest" | "shares";

interface SecuritySettingsPanelProps {
  shareFilter?: import("../types").ShareTarget;
  onSignedOut: () => void;
  renderQr?: (url: string, label: string) => React.ReactNode;
}

function deviceName(userAgent: string): string {
  const browser = /Edg\//.test(userAgent) ? "Edge"
    : /Firefox\//.test(userAgent) ? "Firefox"
      : /Chrome\//.test(userAgent) ? "Chrome"
        : /Safari\//.test(userAgent) ? "Safari"
          : "浏览器";
  const platform = /Windows NT/.test(userAgent) ? "Windows"
    : /Android/.test(userAgent) ? "Android"
      : /iPhone|iPad|iPod/.test(userAgent) ? "iOS"
        : /Mac OS X/.test(userAgent) ? "macOS"
          : /Linux/.test(userAgent) ? "Linux"
            : "未知设备";
  return `${browser} · ${platform}`;
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function errorMessage(error: unknown): string {
  return error instanceof ApiError && error.status === 401
    ? "登录状态已失效，请重新登录后管理设备。"
    : error instanceof Error ? error.message : "无法读取登录设备";
}

export function SecuritySettingsPanel({ onSignedOut, renderQr, shareFilter }: SecuritySettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<SecurityTab>(shareFilter ? "shares" : "passwords");
  const [state, setState] = useState<SessionListState>({ status: "loading" });
  const [accessState, setAccessState] = useState<AccessStateResponse | null>(null);
  const [accessError, setAccessError] = useState("");
  const [previewTarget, setPreviewTarget] = useState<{ open: boolean; shareId?: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const loadSessions = useCallback(async () => {
    setState({ status: "loading" });
    setAccessError("");
    try {
      const [response, access] = await Promise.all([
        api<SessionListResponse>("/api/auth/sessions", { cache: "no-store" }),
        api<AccessStateResponse>("/api/admin/access", { cache: "no-store" }).catch((err: unknown) => {
          setAccessError(err instanceof Error ? err.message : "无法读取访问与分享配置");
          return null;
        }),
      ]);
      setState({ status: "ready", ...response });
      if (access) setAccessState(access);
    } catch (error) {
      setState({ status: "error", message: errorMessage(error) });
    }
  }, []);

  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const revokeSession = async (session: AuthSessionSummary): Promise<void> => {
    if (busyId || !window.confirm(`结束 ${deviceName(session.userAgent)} 的登录会话？`)) return;
    setBusyId(session.id);
    setNotice("");
    try {
      await api(`/api/auth/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      setNotice("已结束该设备的登录会话。");
      await loadSessions();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  const revokeOthers = async (): Promise<void> => {
    if (state.status !== "ready" || busyId) return;
    const otherCount = state.sessions.filter((session) => session.id !== state.currentSessionId).length;
    if (otherCount === 0 || !window.confirm(`结束其他 ${otherCount} 台设备的登录会话？此设备会保持登录。`)) return;
    setBusyId("others");
    setNotice("");
    try {
      const response = await api<{ revoked: number }>("/api/auth/sessions/revoke-others", { method: "POST" });
      setNotice(`已结束 ${response.revoked} 个其他设备的会话。`);
      await loadSessions();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  const signOut = async (): Promise<void> => {
    if (busyId || !window.confirm("退出此设备的登录？其他设备不会受到影响。")) return;
    setBusyId("logout");
    setNotice("");
    try {
      await api("/api/auth/logout", { method: "POST" });
      onSignedOut();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  const otherCount = state.status === "ready"
    ? state.sessions.filter((session) => session.id !== state.currentSessionId).length
    : 0;

  return (
    <div className="security-settings-panel">
      <div className="security-tab-bar">
        <div className="ui-segmented" role="tablist" aria-label="安全与分享分区">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "passwords"}
            className={`ui-segmented-btn${activeTab === "passwords" ? " is-active" : ""}`}
            onClick={() => setActiveTab("passwords")}
          >
            口令与设备
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "guest"}
            className={`ui-segmented-btn${activeTab === "guest" ? " is-active" : ""}`}
            onClick={() => setActiveTab("guest")}
          >
            访客权限
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "shares"}
            className={`ui-segmented-btn${activeTab === "shares" ? " is-active" : ""}`}
            onClick={() => setActiveTab("shares")}
          >
            分享链接
          </button>
        </div>
      </div>

      {activeTab === "passwords" && (
        <>
          {accessState && (
            <AdminPasswordCard
              admin={accessState.admin}
              onUpdated={(next) => { setAccessState(next); void loadSessions(); }}
            />
          )}

          <section className="settings-section-block">
            <h2 className="settings-section-heading">登录设备</h2>
            <div className="settings-card security-card is-flush security-sessions">
              <div className="security-toolbar">
                <div className="security-summary">
                  <ShieldCheck size={16} aria-hidden="true" />
                  <span>会话独立保存，素材库离线或切换不会使登录失效。</span>
                </div>
                <button type="button" className="security-button" disabled={state.status === "loading" || Boolean(busyId)} onClick={() => void loadSessions()}>
                  <RefreshCw size={14} className={state.status === "loading" ? "spin" : undefined} aria-hidden="true" />刷新
                </button>
              </div>

              {state.status === "loading" ? (
                <p className="security-empty" role="status">正在读取登录设备…</p>
              ) : state.status === "error" ? (
                <div className="security-empty is-error" role="alert">
                  <span>{state.message}</span>
                  <button type="button" className="security-button" onClick={() => void loadSessions()}>重试</button>
                </div>
              ) : state.sessions.length === 0 ? (
                <p className="security-empty">暂时没有活动会话。</p>
              ) : (
                <div className="security-session-list">
                  {state.sessions.map((session) => {
                    const current = session.id === state.currentSessionId;
                    return (
                      <div className="security-session-row" key={session.id}>
                        <div className="security-device-icon"><Monitor size={16} aria-hidden="true" /></div>
                        <div className="security-device-copy">
                          <strong>
                            {deviceName(session.userAgent)}{" "}
                            <span className="security-role-tag">
                              · {session.role === "admin" ? "管理员" : session.role === "guest" ? "访客" : "分享"}
                            </span>
                          </strong>
                          <span>登录于 {formatTime(session.createdAt)} · 最近活动 {formatTime(session.lastSeenAt)}</span>
                        </div>
                        <span className="security-session-expiry">闲置到期 {formatTime(session.expiresAt)}</span>
                        {current ? (
                          <span className="security-current">本设备</span>
                        ) : (
                          <button type="button" className="security-button is-danger" disabled={Boolean(busyId)} onClick={() => void revokeSession(session)}>
                            {busyId === session.id ? "处理中…" : "结束会话"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {notice && <p className="security-notice" role="status">{notice}</p>}
              <div className="security-actions">
                <button type="button" className="security-button is-danger" disabled={otherCount === 0 || Boolean(busyId)} onClick={() => void revokeOthers()}>
                  {busyId === "others" ? "处理中…" : "结束其他设备"}
                </button>
                <button type="button" className="security-button" disabled={Boolean(busyId)} onClick={() => void signOut()}>
                  <LogOut size={14} aria-hidden="true" />退出此设备
                </button>
              </div>
            </div>
          </section>
        </>
      )}

      {activeTab === "guest" && (
        accessState ? (
          <GuestPermissionsCard
            state={accessState}
            onUpdated={(next) => { setAccessState(next); void loadSessions(); }}
            onPreview={() => setPreviewTarget({ open: true })}
          />
        ) : (
          <section className="settings-card security-card">
            {accessError ? (
              <div className="security-empty is-error" role="alert" style={{ padding: 0 }}>
                <span>{accessError}</span>
                <button type="button" className="security-button" onClick={() => void loadSessions()}>重试</button>
              </div>
            ) : (
              <p className="security-empty" role="status" style={{ padding: 0 }}>正在读取访客权限配置…</p>
            )}
          </section>
        )
      )}

      {activeTab === "shares" && (
        <ShareLinksCard
          initialFilter={shareFilter}
          onPreviewShare={(shareId) => setPreviewTarget({ open: true, shareId })}
          renderQr={renderQr}
        />
      )}

      {previewTarget?.open && (
        <GuestPreviewModal shareId={previewTarget.shareId} onClose={() => setPreviewTarget(null)} />
      )}
    </div>
  );
}
