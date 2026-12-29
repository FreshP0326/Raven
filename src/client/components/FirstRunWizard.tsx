import "./first-run-wizard.css";
import { useEffect, useState } from "react";
import type { ComponentType } from "react";
import {
  ArrowRight,
  Check,
  Clock,
  Folder,
  Globe,
  Plus,
  RefreshCw,
  Share2,
  Wifi,
} from "lucide-react";
import { api, waitForLibraryRestart } from "../api";
import type { SettingsSectionId } from "../settings-sections";
import { GOAL_LABELS, type SetupCenterResponse, type SetupGoal } from "./SetupCenterPanel";

const STEP_TITLES = [
  "选择使用场景",
  "连接或创建图库",
  "网络与站点账号",
  "远程访问与分享",
  "准备就绪",
];

const GOAL_ICONS: Record<SetupGoal, ComponentType<{ size?: number; strokeWidth?: number }>> = {
  local: Folder,
  "online-gallery": Globe,
  "creator-sync": RefreshCw,
  remote: Wifi,
  sharing: Share2,
};

type LibraryTab = "connect" | "create";

export function FirstRunWizard({
  initialData,
  onClose,
  onComplete,
  onOpenSection,
  onLibraryChanged,
}: {
  initialData: SetupCenterResponse;
  onClose: () => void;
  onComplete: (next: SetupCenterResponse) => void;
  onOpenSection: (section: SettingsSectionId) => void;
  onLibraryChanged?: () => void | Promise<void>;
}) {
  const [data, setData] = useState<SetupCenterResponse>(initialData);
  const [step, setStep] = useState<number>(Math.max(0, Math.min(4, initialData.state.wizardStep || 0)));
  const [stepDir, setStepDir] = useState<"forward" | "back">("forward");
  const [goals, setGoals] = useState<SetupGoal[]>(initialData.state.goals);
  const [libraryTab, setLibraryTab] = useState<LibraryTab>(
    initialData.environment.candidates.length > 0 ? "connect" : "create",
  );
  const [showManualPath, setShowManualPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [vaultName, setVaultName] = useState("我的 Raven 图库");
  const [vaultPath, setVaultPath] = useState(initialData.environment.defaultVaultDir);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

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

  const persistState = async (patch: Record<string, unknown>) => {
    const next = await api<SetupCenterResponse>("/api/admin/setup-center/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
      body: JSON.stringify(patch),
    });
    setData(next);
    return next;
  };

  const goToStep = async (target: number) => {
    setError("");
    setNotice("");
    const clamped = Math.max(0, Math.min(4, target));
    setBusy(true);
    try {
      await persistState({ goals, wizardStep: clamped });
      setStepDir(clamped >= step ? "forward" : "back");
      setStep(clamped);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存向导进度失败");
    } finally {
      setBusy(false);
    }
  };

  const toggleGoal = (goal: SetupGoal) => {
    setGoals((prev) => {
      const next = new Set(prev);
      if (next.has(goal) && next.size > 1) next.delete(goal);
      else next.add(goal);
      return [...next];
    });
  };

  const createVault = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await persistState({ goals, wizardStep: 1 });
      const created = await api<{ profile: { id: string; name: string } }>("/api/admin/libraries/create-vault", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
        body: JSON.stringify({ path: vaultPath.trim(), name: vaultName.trim() || undefined }),
      });
      await persistState({ goals, wizardStep: 2 });
      const activated = await api<{ scheduled: boolean; message?: string }>(
        `/api/admin/libraries/${encodeURIComponent(created.profile.id)}/activate`,
        {
          method: "POST",
          headers: { "X-Raven-Admin": "1" },
        },
      );
      if (activated.scheduled) {
        setNotice("图库已创建，正在重启以载入 Vault-V1，重启后将继续引导。");
        await waitForLibraryRestart(created.profile.id);
      } else {
        setNotice(`已创建并启用「${created.profile.name}」。`);
        await onLibraryChanged?.();
        setStep(2);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "创建 Vault 图库失败");
    } finally {
      setBusy(false);
    }
  };

  const connectCandidate = async (candidatePath: string, candidateName?: string) => {
    const trimmed = candidatePath.trim();
    if (!trimmed) return;
    const derivedName = candidateName || trimmed.split(/[\\/]/).filter(Boolean).pop() || "本地图库";
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const created = await api<{ profile: { id: string; name: string } }>("/api/admin/libraries", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
        body: JSON.stringify({ path: trimmed, name: derivedName }),
      });
      await persistState({ goals, wizardStep: 2 });
      const activated = await api<{ scheduled: boolean }>(
        `/api/admin/libraries/${encodeURIComponent(created.profile.id)}/activate`,
        { method: "POST", headers: { "X-Raven-Admin": "1" } },
      );
      if (activated.scheduled) {
        setNotice("图库已连接，正在重启载入。");
        await waitForLibraryRestart(created.profile.id);
      } else {
        await onLibraryChanged?.();
        setStep(2);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "连接图库失败");
    } finally {
      setBusy(false);
    }
  };

  const pickManualDirectory = async () => {
    const desktopPicker = window.ravenDesktop?.chooseLibrary;
    if (desktopPicker) {
      try {
        const picked = await desktopPicker();
        if (picked) await connectCandidate(picked);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "选择目录失败");
      }
      return;
    }
    setShowManualPath((prev) => !prev);
  };

  const dismiss = async () => {
    setBusy(true);
    try {
      const next = await persistState({ goals, deferWizard: true });
      onComplete(next);
    } catch {
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await persistState({ goals, markCompleted: true });
      onComplete(next);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "完成向导失败");
    } finally {
      setBusy(false);
    }
  };

  const jumpTo = async (section: SettingsSectionId) => {
    await persistState({ goals, wizardStep: step }).catch(() => undefined);
    onClose();
    onOpenSection(section);
  };

  const candidates = data.environment.candidates;

  return (
    <div className="wizard-backdrop" role="presentation">
      <div className="wizard-dialog" role="dialog" aria-modal="true" aria-label="首次启动向导">
        <div className="wizard-progress" aria-hidden="true">
          {STEP_TITLES.map((title, index) => (
            <span
              key={title}
              className={`wizard-progress-seg${index <= step ? " is-active" : ""}`}
            />
          ))}
        </div>

        <header className="wizard-header">
          <div className="wizard-title-block">
            <div className="wizard-title-row">
              <h2>{STEP_TITLES[step]}</h2>
              <span className="wizard-step-pill">步骤 {step + 1} / {STEP_TITLES.length}</span>
            </div>
            {step === 0 && (
              <p className="wizard-subtitle">选择你计划使用的功能，稍后可随时调整</p>
            )}
          </div>
          <button type="button" className="security-button is-ghost" disabled={busy} onClick={() => void dismiss()}>
            <Clock size={13} aria-hidden="true" />稍后配置
          </button>
        </header>

        <div className="wizard-body scrollbar-fade">
          {error && <p className="wizard-error" role="alert">{error}</p>}
          {notice && <p className="wizard-note" role="status">{notice}</p>}
          <div key={step} className="wizard-step-panel" data-dir={stepDir}>

          {step === 0 && (
            <div className="wizard-goal-grid">
              {GOAL_LABELS.map((item) => {
                const selected = goals.includes(item.id);
                const Icon = GOAL_ICONS[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`wizard-goal-card${selected ? " is-selected" : ""}`}
                    aria-pressed={selected}
                    onClick={() => toggleGoal(item.id)}
                  >
                    {selected && (
                      <span className="wizard-goal-check" aria-hidden="true">
                        <Check size={11} strokeWidth={3} />
                      </span>
                    )}
                    <span className="wizard-goal-icon" aria-hidden="true">
                      <Icon size={20} strokeWidth={1.75} />
                    </span>
                    <strong>{item.label}</strong>
                    <span>{item.desc}</span>
                  </button>
                );
              })}
            </div>
          )}

          {step === 1 && (
            <div className="wizard-library-step">
              <div className={`wizard-connected-strip${data.environment.libraryAvailable ? " is-connected" : ""}`}>
                <i className="wizard-connected-dot" aria-hidden="true" />
                <span>
                  {data.environment.libraryAvailable
                    ? `当前已连接：${data.environment.profileName}（${data.environment.indexedCount} 项素材）`
                    : `当前未连接图库：${data.environment.profileName}`}
                </span>
              </div>

              <div className="ui-segmented is-block is-subtle" role="tablist" aria-label="图库连接方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={libraryTab === "connect"}
                  className={`ui-segmented-btn${libraryTab === "connect" ? " is-active" : ""}`}
                  onClick={() => setLibraryTab("connect")}
                >
                  连接本机已有图库 <span className="ui-segmented-count">({candidates.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={libraryTab === "create"}
                  className={`ui-segmented-btn${libraryTab === "create" ? " is-active" : ""}`}
                  onClick={() => setLibraryTab("create")}
                >
                  创建新原生图库
                </button>
              </div>

              {libraryTab === "connect" ? (
                <div className="wizard-candidate-list">
                  {candidates.length === 0 ? (
                    <p className="wizard-note">未自动检测到本机图库，可以手动输入路径或切换到「创建新原生图库」。</p>
                  ) : (
                    candidates.map((cand) => (
                      <div className="wizard-candidate" key={cand.path}>
                        <span className="wizard-candidate-icon" aria-hidden="true">
                          <Folder size={18} strokeWidth={1.75} />
                        </span>
                        <div className="wizard-candidate-copy">
                          <strong>{cand.name}</strong>
                          <code title={cand.path}>{cand.path}</code>
                        </div>
                        <button
                          type="button"
                          className="security-button"
                          disabled={busy}
                          onClick={() => void connectCandidate(cand.path, cand.name)}
                        >
                          连接此图库
                        </button>
                      </div>
                    ))
                  )}

                  <button
                    type="button"
                    className="wizard-manual-trigger"
                    disabled={busy}
                    onClick={() => void pickManualDirectory()}
                  >
                    <Plus size={14} aria-hidden="true" />
                    <span>手动选择其他目录…</span>
                  </button>

                  {showManualPath && (
                    <div className="wizard-manual-row">
                      <input
                        className="ui-input is-mono"
                        placeholder="输入图库目录完整路径，例如 G:\Libraries\My.library"
                        value={manualPath}
                        onChange={(e) => setManualPath(e.target.value)}
                      />
                      <button
                        type="button"
                        className="security-button is-primary"
                        disabled={busy || !manualPath.trim()}
                        onClick={() => void connectCandidate(manualPath)}
                      >
                        连接
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="wizard-create-form">
                  <label className="ui-field">
                    <span className="ui-field-label">图库名称</span>
                    <input
                      className="ui-input"
                      value={vaultName}
                      onChange={(e) => setVaultName(e.target.value)}
                    />
                  </label>
                  <label className="ui-field">
                    <span className="ui-field-label">存储目录</span>
                    <input
                      className="ui-input is-mono"
                      value={vaultPath}
                      onChange={(e) => setVaultPath(e.target.value)}
                    />
                  </label>
                  <div>
                    <button
                      type="button"
                      className="security-button is-primary"
                      disabled={busy || !vaultPath.trim()}
                      onClick={() => void createVault()}
                    >
                      {busy ? "创建中…" : "创建并切换为活动图库"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="wizard-info-step">
              <p className="wizard-note">
                {goals.includes("online-gallery") || goals.includes("creator-sync")
                  ? "你选择了在线图库或画师订阅同步，可前往「网络与下载」配置代理，并在「站点与账号」添加加密凭据及验证 gallery-dl。"
                  : "当前未选择外站功能，可跳过此步；之后随时可以在设置中开启代理与站点账号。"}
              </p>
              <div className="wizard-action-cards">
                <button type="button" className="wizard-link-card" onClick={() => void jumpTo("network")}>
                  <Wifi size={18} aria-hidden="true" />
                  <div>
                    <strong>打开网络与下载</strong>
                    <span>设置应用代理、单文件上限并测试连接</span>
                  </div>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
                <button type="button" className="wizard-link-card" onClick={() => void jumpTo("tools")}>
                  <Globe size={18} aria-hidden="true" />
                  <div><strong>检查外部工具</strong><span>配置 gallery-dl、FFmpeg 和 7-Zip</span></div>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
                <button type="button" className="wizard-link-card" onClick={() => void jumpTo("sites")}>
                  <Globe size={18} aria-hidden="true" />
                  <div>
                    <strong>打开站点与账号</strong>
                    <span>管理加密凭据并实测下载能力</span>
                  </div>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="wizard-info-step">
              <p className="wizard-note">
                {goals.includes("remote") || goals.includes("sharing")
                  ? "建议先在「安全与分享」修改管理员口令并绑定访客授权文件夹，再在「远程访问」启用局域网扫码或 HTTPS 公网访问。"
                  : "默认仅允许本机访问（127.0.0.1），最安全；需要手机扫码或分享给他人时再开启。"}
              </p>
              <div className="wizard-action-cards">
                <button type="button" className="wizard-link-card" onClick={() => void jumpTo("security")}>
                  <Share2 size={18} aria-hidden="true" />
                  <div>
                    <strong>打开安全与分享</strong>
                    <span>修改口令、配置访客目录与分享链接</span>
                  </div>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
                <button type="button" className="wizard-link-card" onClick={() => void jumpTo("remote")}>
                  <Wifi size={18} aria-hidden="true" />
                  <div>
                    <strong>打开远程访问</strong>
                    <span>启用局域网扫码或 Tailscale / Tunnel</span>
                  </div>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="wizard-info-step">
              <p className="wizard-note">已完成基础引导。以下为当前关键项状态，点击完成即可进入图库：</p>
              <div className="wizard-candidate-list">
                {data.items.filter((i) => i.status === "attention" || !i.optional).map((item) => (
                  <div className="wizard-summary-row" key={item.id}>
                    <div className="wizard-summary-title">
                      <i className={`setup-status-dot is-${item.status}`} aria-hidden="true" />
                      <strong>{item.title}</strong>
                    </div>
                    <span className="wizard-summary-detail">{item.statusLabel} · {item.detail}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          </div>
        </div>

        <footer className="wizard-footer">
          <div className="wizard-footer-group">
            {step === 0 ? (
              <span className="wizard-selected-count">
                <i aria-hidden="true" />
                已选择 {goals.length} 个场景
              </span>
            ) : (
              <button type="button" className="security-button" disabled={busy} onClick={() => void goToStep(step - 1)}>
                上一步
              </button>
            )}
          </div>
          <div className="wizard-footer-group">
            {step < 4 ? (
              <button type="button" className="security-button is-primary" disabled={busy} onClick={() => void goToStep(step + 1)}>
                <span>下一步</span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : (
              <button type="button" className="security-button is-primary" disabled={busy} onClick={() => void finish()}>
                完成并进入
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
