import "./setup-center.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Compass, Database, RefreshCw } from "lucide-react";
import { api } from "../api";
import type { SettingsSectionId } from "../settings-sections";

export type SetupGoal = "local" | "online-gallery" | "creator-sync" | "remote" | "sharing";
export type SetupStatus = "ready" | "needs-setup" | "attention" | "disabled";
type FilterTab = "all" | "pending" | "ready";

export interface SetupItem {
  id: string;
  title: string;
  summary: string;
  detail: string;
  status: SetupStatus;
  statusLabel: string;
  section: SettingsSectionId;
  goals: SetupGoal[];
  optional: boolean;
  actionLabel: string;
}

export interface SetupCenterResponse {
  state: {
    version: 1;
    completedAt: string | null;
    dismissedAt: string | null;
    wizardDeferredAt: string | null;
    goals: SetupGoal[];
    disabledItems: string[];
    wizardStep: number;
  };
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
  environment: {
    appVersion: string;
    engine: "eagle" | "vault-v1";
    profileId: string;
    profileName: string;
    libraryAvailable: boolean;
    indexedCount: number;
    candidates: Array<{ path: string; name: string; source: string }>;
    defaultVaultDir: string;
  };
  items: SetupItem[];
}

export const GOAL_LABELS: ReadonlyArray<{ id: SetupGoal; label: string; desc: string }> = [
  { id: "local", label: "本地图库整理", desc: "浏览、检索、标签与备份" },
  { id: "online-gallery", label: "在线图库浏览", desc: "Pixiv / Danbooru / Gelbooru" },
  { id: "creator-sync", label: "画师订阅同步", desc: "定时拉取与断点恢复" },
  { id: "remote", label: "局域网 / 公网访问", desc: "手机扫码或 HTTPS 远程访问" },
  { id: "sharing", label: "访客与分享链接", desc: "按文件夹授权与口令分享" },
];

const STATUS_PRIORITY: Record<SetupStatus, number> = {
  attention: 0,
  "needs-setup": 1,
  disabled: 2,
  ready: 3,
};

export function SetupCenterPanel({
  onNavigateSection,
  onOpenWizard,
}: {
  onNavigateSection?: (id: SettingsSectionId) => void;
  onOpenWizard?: (data: SetupCenterResponse) => void;
}) {
  const [data, setData] = useState<SetupCenterResponse | null>(null);
  const [filter, setFilter] = useState<FilterTab>("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await api<SetupCenterResponse>("/api/admin/setup-center", { cache: "no-store" });
      setData(res);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法读取配置中心状态");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateState = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const next = await api<SetupCenterResponse>("/api/admin/setup-center/state", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
        body: JSON.stringify(patch),
      });
      setData(next);
      return next;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存配置状态失败");
    } finally {
      setBusy(false);
    }
  };

  const toggleGoal = (goal: SetupGoal) => {
    if (!data) return;
    const current = new Set(data.state.goals);
    if (current.has(goal) && current.size > 1) current.delete(goal);
    else current.add(goal);
    void updateState({ goals: [...current] });
  };

  const toggleDisabled = (itemId: string) => {
    if (!data) return;
    const current = new Set(data.state.disabledItems);
    if (current.has(itemId)) current.delete(itemId);
    else current.add(itemId);
    void updateState({ disabledItems: [...current] });
  };

  const reopenWizard = async () => {
    const next = await updateState({ reopenWizard: true });
    if (next) onOpenWizard?.(next);
  };

  const { pendingItems, readyItems, completionPct } = useMemo(() => {
    if (!data) return { pendingItems: [], readyItems: [], completionPct: 0 };
    const sorted = [...data.items].sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]);
    const pending = sorted.filter((item) => item.status !== "ready");
    const ready = sorted.filter((item) => item.status === "ready");
    const activeTotal = data.counts.ready + data.counts.needsSetup + data.counts.attention;
    const pct = activeTotal > 0 ? Math.round((data.counts.ready / activeTotal) * 100) : 100;
    return { pendingItems: pending, readyItems: ready, completionPct: pct };
  }, [data]);

  if (loading) {
    return <p className="security-empty" role="status">正在检测各项配置状态…</p>;
  }

  const showPending = filter === "all" || filter === "pending";
  const showReady = filter === "all" || filter === "ready";
  const pendingCount = pendingItems.length;

  return (
    <div className="setup-center-panel">
      {error && <p className="site-card-error" role="alert">{error}</p>}
      {data && (
        <>
          <section className="settings-section-block">
            <h2 className="settings-section-heading">配置总览</h2>
            <div className="settings-card setup-overview-card">
              <div className="setup-overview-top">
                <div className="setup-overview-title">
                  <Database size={16} aria-hidden="true" />
                  <strong>
                    {data.environment.engine === "vault-v1" ? "原生图库模式" : "Eagle 兼容模式"} · {data.environment.profileName}
                    {data.environment.libraryAvailable ? `（${data.environment.indexedCount} 项）` : "（未连接）"}
                  </strong>
                </div>
                <div className="setup-item-actions">
                  <button type="button" className="security-button" disabled={busy} onClick={() => void load()}>
                    <RefreshCw size={13} className={busy ? "spin" : undefined} aria-hidden="true" />刷新检测
                  </button>
                  {onOpenWizard && (
                    <button type="button" className="security-button" disabled={busy} onClick={() => void reopenWizard()}>
                      <Compass size={13} aria-hidden="true" />重新打开向导
                    </button>
                  )}
                </div>
              </div>

              <div className="setup-progress-row">
                <div className="setup-progress-track" aria-label={`配置完成度 ${completionPct}%`}>
                  <div className="setup-progress-fill" style={{ transform: `scaleX(${Math.max(0, Math.min(1, completionPct / 100))})` }} />
                </div>
                <span className="setup-progress-pct">{completionPct}%</span>
              </div>

              <div className="setup-status-summary">
                <span className="setup-summary-item is-ready">
                  <i className="setup-status-dot" aria-hidden="true" />已就绪 {data.counts.ready}
                </span>
                <span className="setup-summary-sep" aria-hidden="true">·</span>
                <span className="setup-summary-item is-needs-setup">
                  <i className="setup-status-dot" aria-hidden="true" />待配置 {data.counts.needsSetup}
                </span>
                <span className="setup-summary-sep" aria-hidden="true">·</span>
                <span className="setup-summary-item is-attention">
                  <i className="setup-status-dot" aria-hidden="true" />需注意 {data.counts.attention}
                </span>
                {data.counts.disabled > 0 && (
                  <>
                    <span className="setup-summary-sep" aria-hidden="true">·</span>
                    <span className="setup-summary-item is-disabled">
                      <i className="setup-status-dot" aria-hidden="true" />未启用 {data.counts.disabled}
                    </span>
                  </>
                )}
              </div>
            </div>
          </section>

          <section className="settings-section-block">
            <h2 className="settings-section-heading">使用场景</h2>
            <div className="settings-card setup-goals-card">
              {GOAL_LABELS.map((goal) => {
                const active = data.state.goals.includes(goal.id);
                return (
                  <button
                    key={goal.id}
                    type="button"
                    disabled={busy}
                    className={`setup-goal-chip${active ? " is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => toggleGoal(goal.id)}
                    title={goal.desc}
                  >
                    {goal.label}
                  </button>
                );
              })}
            </div>
          </section>

          <section className="settings-section-block">
            <div className="setup-list-header">
              <h2 className="settings-section-heading">配置清单</h2>
              <div className="ui-segmented is-subtle" role="tablist" aria-label="筛选配置项">
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "all"}
                  className={`ui-segmented-btn${filter === "all" ? " is-active" : ""}`}
                  onClick={() => setFilter("all")}
                >
                  全部 <span className="ui-segmented-count">{data.items.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "pending"}
                  className={`ui-segmented-btn${filter === "pending" ? " is-active" : ""}`}
                  onClick={() => setFilter("pending")}
                >
                  待处理 <span className="ui-segmented-count">{pendingCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "ready"}
                  className={`ui-segmented-btn${filter === "ready" ? " is-active" : ""}`}
                  onClick={() => setFilter("ready")}
                >
                  已就绪 <span className="ui-segmented-count">{readyItems.length}</span>
                </button>
              </div>
            </div>

            {showPending && pendingItems.length > 0 && (
              <div className="setup-items-list">
                {pendingItems.map((item) => {
                  const skipped = data.state.disabledItems.includes(item.id);
                  return (
                    <div className="settings-card setup-item-card" key={item.id}>
                      <div className="setup-item-copy">
                        <div className="setup-item-head">
                          <i className={`setup-status-dot is-${item.status}`} aria-hidden="true" />
                          <strong>{item.title}</strong>
                          <span className={`setup-badge is-${item.status}`}>{item.statusLabel}</span>
                        </div>
                        <p>{item.detail}</p>
                      </div>
                      <div className="setup-item-actions">
                        {item.optional && (
                          <button
                            type="button"
                            className="security-button is-ghost"
                            disabled={busy}
                            onClick={() => toggleDisabled(item.id)}
                          >
                            {skipped ? "重新启用" : "暂不启用"}
                          </button>
                        )}
                        {onNavigateSection && (
                          <button
                            type="button"
                            className={`security-button${item.status === "attention" ? " is-primary" : ""}`}
                            onClick={() => onNavigateSection(item.section)}
                          >
                            {item.actionLabel}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {showPending && filter === "pending" && pendingItems.length === 0 && (
              <p className="security-empty">所有配置项均已就绪。</p>
            )}

            {showReady && readyItems.length > 0 && (
              <div className="setup-ready-group">
                {filter === "all" && (
                  <div className="setup-ready-heading">已就绪 ({readyItems.length})</div>
                )}
                <div className="settings-card setup-ready-card">
                  {readyItems.map((item) => (
                    <div className="setup-ready-row" key={item.id}>
                      <div className="setup-ready-left">
                        <Check size={14} className="setup-ready-check" aria-hidden="true" />
                        <strong>{item.title}</strong>
                        <span className="setup-ready-status">{item.statusLabel}</span>
                      </div>
                      {onNavigateSection && (
                        <button
                          type="button"
                          className="setup-ready-link"
                          onClick={() => onNavigateSection(item.section)}
                        >
                          <span>管理</span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
