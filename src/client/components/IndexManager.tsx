import { ServerPortSettings } from "./ServerPortSettings";
import { ExternalRebuild, VaultSnapshots } from "./VaultRecovery";
import { formatBytes, formatDate } from "../format";
import { Row, Segment } from "./SettingControls";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  Plus,
  Sparkles,
  CheckCircle2,
  Database,
  FolderPlus,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import { api, activateLibraryAndWait, waitForLibraryRestart } from "../api";
import type {
  IndexAdminResponse,
  IndexBackup,
  LibraryAdminResponse,
  VaultAdminHealthResponse,
  VaultMigrationJobStatus,
  VaultMigrationPreview,
} from "../types";

interface IndexSettingsPanelProps {
  onRestoreDialogChange?: (open: boolean) => void;
  onLibraryChanged?: () => void | Promise<void>;
}

function operationLabel(operation: IndexAdminResponse["index"]["operation"]): string {
  const labels: Record<IndexAdminResponse["index"]["operation"], string> = {
    idle: "空闲",
    startup: "启动索引",
    sync: "增量同步",
    "folder-sync": "文件夹同步",
    verification: "完整校验",
    reconciliation: "索引对账",
    palette: "调色板索引",
    backup: "数据库备份",
    restore: "数据库恢复",
  };
  return labels[operation];
}

async function adminPost<T>(url: string, body?: object): Promise<T> {
  return api<T>(url, {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function IndexStatusRow({
  label,
  value,
  description,
  tone,
}: {
  label: string;
  value: string;
  description?: string;
  tone?: "is-good" | "is-warn";
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-copy">
        <strong>{label}</strong>
        {description && <p>{description}</p>}
      </div>
      <span className={tone ? `index-value ${tone}` : "index-value"}>{value}</span>
    </div>
  );
}

const indexTabs = [
  ["libraries", "素材库"],
  ["maintenance", "备份与维护"],
  ["migration", "Eagle 迁移"],
] as const;
type IndexTab = (typeof indexTabs)[number][0];
type LibraryForm = "add" | "create" | "repair" | "discover";
const stageLabels = { idle: "空闲", building: "构建中", ready: "已就绪", error: "异常", interrupted: "已中断" };

function shortTime(value: number | null) {
  if (!value) return "尚无记录";
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : formatDate(value, "index");
}

export function IndexSettingsPanel({ onRestoreDialogChange, onLibraryChanged }: IndexSettingsPanelProps) {
  const [tab, setTab] = useState<IndexTab>("libraries");
  const [form, setForm] = useState<LibraryForm | null>(null);
  const toggleForm = (next: LibraryForm) => setForm((current) => (current === next ? null : next));
  const [data, setData] = useState<IndexAdminResponse | null>(null);
  const [pending, setPending] = useState<{ id: string; deleting: boolean } | null>(() => {
    const id = sessionStorage.getItem("confirm-library-deletion");
    return id ? { id, deleting: true } : null;
  });
  const [confirmation, setConfirmation] = useState("");
  useEffect(() => { sessionStorage.removeItem("confirm-library-deletion"); }, []);
  const [libraries, setLibraries] = useState<LibraryAdminResponse | null>(null);
  const [vaultInfo, setVaultInfo] = useState<VaultAdminHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [action, setAction] = useState("");
  const [restoreCandidate, setRestoreCandidate] = useState<IndexBackup | null>(null);
  const [repairPath, setRepairPath] = useState("");
  const [newLibraryPath, setNewLibraryPath] = useState("");
  const [newVaultPath, setNewVaultPath] = useState("");
  const [newVaultName, setNewVaultName] = useState("");
  const [backupTargetDir, setBackupTargetDir] = useState("");
  const [migrateSourceDir, setMigrateSourceDir] = useState("");
  const [migrateDestDir, setMigrateDestDir] = useState("");
  const [migrateName, setMigrateName] = useState("");
  const [migrateTransferMode, setMigrateTransferMode] = useState<"hardlink" | "copy">("hardlink");
  const [migrateConcurrency, setMigrateConcurrency] = useState(16);
  const [migrateBatchSize, setMigrateBatchSize] = useState(400);
  const [migratePreview, setMigratePreview] = useState<VaultMigrationPreview | null>(null);
  const [migrationJob, setMigrationJob] = useState<VaultMigrationJobStatus | null>(null);
  const [migrationFeedback, setMigrationFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const refreshInFlightRef = useRef(false);
  const restoreDialogRef = useRef<HTMLDivElement>(null);
  const restoreCancelRef = useRef<HTMLButtonElement>(null);

  const refresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    try {
      const response = await api<IndexAdminResponse>("/api/admin/index", { headers: { "X-Raven-Admin": "1" } });
      setData(response);
      setReadError("");
    } catch (refreshError) {
      setReadError(refreshError instanceof Error ? refreshError.message : "无法读取索引状态");
    } finally {
      refreshInFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  const refreshLibraries = useCallback(async () => {
    try {
      const response = await api<LibraryAdminResponse>("/api/admin/libraries", { headers: { "X-Raven-Admin": "1" } });
      setLibraries(response);
      const active = response.profiles.find((profile) => profile.active);
      setRepairPath((current) => current || active?.path || "");
      const defaultEagle =
        (active?.engine === "eagle" && active.path ? active : null) ??
        response.profiles.find((profile) => profile.engine === "eagle" && profile.path);
      if (defaultEagle?.path) {
        setMigrateSourceDir((current) => current || defaultEagle.path || "");
        setMigrateDestDir((current) => current || defaultEagle.path!.replace(/\.library[\\/]?$/i, ".vault"));
      }
      if (response.activeEngine === "vault-v1") {
        const vh = await api<VaultAdminHealthResponse>("/api/admin/vault/health", { headers: { "X-Raven-Admin": "1" } });
        setVaultInfo(vh);
      } else {
        setVaultInfo(null);
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : "无法读取素材库配置");
    }
  }, []);

  const refreshMigrationStatus = useCallback(async () => {
    try {
      const res = await api<{ job: VaultMigrationJobStatus }>("/api/admin/vault/migrate/status", {
        headers: { "X-Raven-Admin": "1" },
      });
      setMigrationJob((prev) => {
        if (prev?.state === "running" && res.job.state === "completed") {
          void refreshLibraries();
        }
        return res.job;
      });
    } catch {
      // Ignore if endpoint is unavailable during restart
    }
  }, [refreshLibraries]);

  const indexActiveRef = useRef(true);
  useEffect(() => {
    indexActiveRef.current = Boolean(data?.index && (data.index.operation !== "idle" || data.index.phase !== "ready"));
  }, [data?.index]);

  useEffect(() => {
    void refresh();
    void refreshLibraries();
    void refreshMigrationStatus();
    let disposed = false;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (disposed || document.hidden) return;
      timer = window.setTimeout(() => {
        void refresh().finally(schedule);
      }, indexActiveRef.current ? 2_000 : 15_000);
    };
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
        timer = undefined;
      } else {
        schedule();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh, refreshLibraries, refreshMigrationStatus]);

  useEffect(() => {
    if (migrationJob?.state !== "running") return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshMigrationStatus();
    }, 800);
    return () => window.clearInterval(timer);
  }, [migrationJob?.state, refreshMigrationStatus]);

  useEffect(() => {
    onRestoreDialogChange?.(restoreCandidate !== null);
  }, [onRestoreDialogChange, restoreCandidate]);

  useEffect(() => {
    if (!restoreCandidate) return;
    restoreCancelRef.current?.focus();
    const handleDialogKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setRestoreCandidate(null);
        return;
      }
      if (event.key === "Tab") {
        const focusable = restoreDialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])");
        if (!focusable?.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleDialogKey, true);
    return () => window.removeEventListener("keydown", handleDialogKey, true);
  }, [restoreCandidate]);

  const runAction = async (name: string, task: () => Promise<{ message?: string }>): Promise<void> => {
    setAction(name);
    setMessage("");
    setError("");
    try {
      const result = await task();
      setMessage(result.message ?? "操作已开始");
      await refresh();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "操作失败");
    } finally {
      setAction("");
    }
  };

  const status = data?.index;
  const isVault = libraries?.activeEngine === "vault-v1";
  const createSnapshot = async () => {
    const result = await adminPost<{ message?: string }>("/api/admin/vault/snapshots", { kind: "manual" });
    await refreshLibraries();
    return result;
  };
  const activeLibrary = libraries?.profiles.find((profile) => profile.active) ?? null;
  const operationActive = Boolean(status && status.operation !== "idle");
  const candidates = libraries?.candidates.filter((candidate) => candidate.exists) ?? [];
  const health = vaultInfo?.health;
  const warning =
    status &&
    (readError ||
      status.phase === "error" ||
      status.phase === "degraded" ||
      !status.source.filesystemAvailable ||
      status.recovery.state === "retrying" ||
      status.metadata.state === "error" ||
      status.metadata.state === "interrupted" ||
      status.palette.state === "error");
  const indexLabel = !status
    ? loading
      ? "正在读取"
      : "状态不可用"
    : warning
      ? "索引异常"
      : operationActive
        ? operationLabel(status.operation)
        : status.phase === "ready"
          ? "索引健康"
          : status.phase === "idle"
            ? "索引空闲"
            : "正在索引";
  const progressTotal = status?.total || status?.expected || 0;
  const progressCurrent = status?.processed ?? 0;
  const progress = progressTotal > 0 ? Math.min(100, (progressCurrent / progressTotal) * 100) : 0;

  return (
    <div className="index-settings-panel">
      <Segment label="索引分类" value={tab} options={indexTabs} onChange={setTab} />
      {readError && (
        <div role="alert" className="index-manager-alert is-error">
          {readError}
        </div>
      )}
      {error && (
        <div role="alert" className="index-manager-alert is-error">
          <ShieldAlert size={15} />
          {error}
        </div>
      )}
      {message && (
        <div className="index-manager-alert">
          <CheckCircle2 size={15} />
          {message}
        </div>
      )}

      {tab === "libraries" && (
        <>
          <section className="settings-card index-card" aria-labelledby="index-status">
            <h2 id="index-status">运行状态</h2>
            <details className="index-health">
              <summary>
                <strong>
                  <i
                    className={
                      warning ? "fault" : !status ? "offline" : operationActive || status.phase !== "ready" ? "working" : ""
                    }
                  />
                  {indexLabel}
                  {status && " · " + status.indexed.toLocaleString() + " 项"}
                </strong>
                <span title={formatDate(status?.lastSyncAt ?? null, "index")}>上次同步 {shortTime(status?.lastSyncAt ?? null)}</span>
                详情 <ChevronDown size={15} />
              </summary>
              <div className="settings-row index-task-row">
                <div className="settings-row-copy">
                  <strong>索引任务</strong>
                  {(operationActive || warning) && status?.message && <p>{status.message}</p>}
                  {status && !operationActive && (
                    <p>
                      已索引 {status.indexed.toLocaleString()} / {progressTotal.toLocaleString()}
                    </p>
                  )}
                </div>
                <span className={`index-value${operationActive ? " is-good" : ""}`}>
                  {status ? operationLabel(status.operation) : "正在读取"}
                </span>
                {operationActive && (
                  <div className="index-task-progress">
                    <div
                      className="index-progress"
                      role="progressbar"
                      aria-valuenow={Math.round(progress)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label="索引进度"
                    >
                      <i style={{ transform: `scaleX(${Math.max(0, Math.min(1, progress / 100))})` }} />
                    </div>
                    <div className="index-speed-row">
                      <span>
                        {progressCurrent.toLocaleString()} / {progressTotal.toLocaleString()} ·{" "}
                        {progress.toFixed(progress < 10 ? 1 : 0)}%
                      </span>
                      {status?.itemsPerSecond ? <span>{status.itemsPerSecond.toLocaleString()} 项/秒</span> : null}
                    </div>
                  </div>
                )}
              </div>
              {status && (
                <>
                  <IndexStatusRow label="上次同步" value={formatDate(status.lastSyncAt, "index")} />
                  <IndexStatusRow
                    label="素材库文件"
                    value={status.source.filesystemAvailable ? "可读" : "断开"}
                    tone={status.source.filesystemAvailable ? "is-good" : "is-warn"}
                  />
                  {!isVault && <IndexStatusRow
                    label="Eagle API 加速"
                    description={
                      status.source.eagleApiAvailable && !status.source.apiAccelerationActive
                        ? "Eagle 打开的是其他素材库"
                        : undefined
                    }
                    value={status.source.apiAccelerationActive ? "可用" : status.source.eagleApiAvailable ? "未启用" : "离线"}
                    tone={status.source.apiAccelerationActive ? "is-good" : undefined}
                  />}
                  <IndexStatusRow
                    label="调色板索引"
                    description={`${status.palette.processed.toLocaleString()} / ${status.palette.total.toLocaleString()}`}
                    value={
                      status.palette.state === "ready"
                        ? "已就绪"
                        : status.palette.state === "building"
                          ? `${status.palette.itemsPerSecond.toLocaleString()} 项/秒`
                          : stageLabels[status.palette.state]
                    }
                    tone={status.palette.state === "ready" ? "is-good" : undefined}
                  />
                  <IndexStatusRow
                    label="筛选元数据"
                    description={`${status.metadata.processed.toLocaleString()} / ${status.metadata.total.toLocaleString()}`}
                    value={
                      status.metadata.state === "ready"
                        ? "已就绪"
                        : status.metadata.state === "building"
                          ? `${status.metadata.itemsPerSecond.toLocaleString()} 项/秒`
                          : stageLabels[status.metadata.state]
                    }
                    tone={
                      status.metadata.state === "ready"
                        ? "is-good"
                        : status.metadata.state === "error"
                          ? "is-warn"
                          : undefined
                    }
                  />
                  <IndexStatusRow
                    label="自动恢复"
                    description={status.recovery.lastError ?? undefined}
                    value={
                      status.recovery.state === "retrying"
                        ? `第 ${status.recovery.attempts} 次重试`
                        : status.recovery.state === "recovered"
                          ? "已恢复"
                          : "正常"
                    }
                    tone={status.recovery.state === "retrying" ? "is-warn" : "is-good"}
                  />
                </>
              )}
            </details>
            {status && (
              <div className="index-chips">
                <span>
                  <i className={status.source.filesystemAvailable ? "" : "fault"} />
                  文件 · {status.source.filesystemAvailable ? "可读" : "断开"}
                </span>
                {(["palette", "metadata"] as const).map((key) => {
                  const state = status[key].state;
                  return (
                    <span key={key}>
                      <i
                        className={
                          state === "ready" ? "" : state === "idle" ? "offline" : state === "building" ? "working" : "fault"
                        }
                      />
                      {key === "palette" ? "调色板" : "元数据"} · {stageLabels[state]}
                    </span>
                  );
                })}
                {!isVault && <span>
                  <i className={status.source.apiAccelerationActive ? "" : "offline"} />
                  Eagle API ·{" "}
                  {status.source.apiAccelerationActive ? "可用" : status.source.eagleApiAvailable ? "未启用" : "离线"}
                </span>}
              </div>
            )}
          </section>
          <section className="settings-card index-card" aria-labelledby="index-libraries">
            <h2 id="index-libraries">我的素材库</h2>
            {!libraries?.profiles.length && <p>{libraries ? "尚未配置素材库" : "正在读取素材库…"}</p>}
            {libraries?.profiles
              .slice()
              .sort((a, b) => Number(b.active) - Number(a.active))
              .map((profile) => (
                <div className="index-library" data-current={profile.active} key={profile.id}>
                  <Database size={20} />
                  <div>
                    <strong>{profile.name}</strong>
                    <span className="index-chip">
                      {profile.active ? "当前" : profile.engine === "vault-v1" ? "Vault-V1" : "旧库"}
                    </span>
                    {!profile.available && <span className="index-chip">断开</span>}
                    {profile.active && profile.engine === "vault-v1" && vaultInfo && !vaultInfo.mounted && (
                      <span className="index-chip">未挂载</span>
                    )}
                    <p title={profile.path ?? undefined}>
                      {profile.active && (profile.engine === "vault-v1" ? "Vault-V1 原生引擎 · " : "Eagle 兼容引擎 · ")}
                      {profile.path ?? "路径未配置"}
                    </p>
                  </div>
                  <div className="index-library-actions">
                    {profile.active ? (
                      <button type="button" aria-expanded={form === "repair"} onClick={() => toggleForm("repair")}>修复路径</button>
                    ) : (
                      <button type="button" disabled={!profile.available || Boolean(action) || operationActive}
                        onClick={() => void runAction("activate", async () => {
                          await activateLibraryAndWait(profile.id);
                          return { message: "已切换素材库" };
                        })}>切换</button>
                    )}
                    {profile.path && <>
                      <button type="button" disabled={Boolean(action) || operationActive}
                        onClick={() => setPending({ id: profile.id, deleting: false })}>移除</button>
                      <button type="button" className="is-danger" disabled={!profile.available || Boolean(action) || operationActive}
                        onClick={() => { setConfirmation(""); setPending({ id: profile.id, deleting: true }); }}>删除</button>
                    </>}
                  </div>
                  {pending?.id === profile.id && (
                    <div className="index-library-confirm" role="group" aria-label={pending.deleting ? "确认删除素材库" : "确认移除素材库"}>
                      <strong>{profile.name}</strong>
                      <p>{profile.path}</p>
                      <p>{!pending.deleting
                        ? "仅从列表移除，磁盘文件保持不变，之后可重新添加。" + (profile.active ? "服务将自动重启。" : "")
                        : profile.active ? "先停用当前库并重启服务，返回后再确认删除。停用不会删除文件。"
                        : "整个目录（含原件和库内快照）将移入系统回收站。请关闭占用该库的程序。"}</p>
                      {pending.deleting && !profile.active && <label>输入库名「{profile.name}」确认删除
                        <input autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} />
                      </label>}
                      <div className="index-library-actions">
                        <button type="button" disabled={Boolean(action)} onClick={() => setPending(null)}>取消</button>
                        <button type="button" className="is-danger"
                          disabled={Boolean(action) || operationActive || (pending.deleting && !profile.active && confirmation !== profile.name)}
                          onClick={() => void runAction("remove", async () => {
                            const mode = !pending.deleting ? "remove" : profile.active ? "deactivate" : "delete";
                            const result = await adminPost<{ message: string; restartProfileId: string | null }>(
                              "/api/admin/libraries/" + encodeURIComponent(profile.id) + "/remove",
                              { action: mode, path: profile.path, name: mode === "delete" ? confirmation : profile.name },
                            );
                            setPending(null);
                            if (result.restartProfileId) {
                              if (mode === "deactivate") sessionStorage.setItem("confirm-library-deletion", profile.id);
                              await waitForLibraryRestart(result.restartProfileId);
                            } else await refreshLibraries();
                            return result;
                          })}>
                          {action === "remove" ? "正在处理…" : !pending.deleting ? "确认移除" : profile.active ? "停用并继续" : "移入系统回收站"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            {form === "repair" && (
              <div className="index-reveal">
                {isVault && <p className="sync-note">{vaultInfo?.mounted
                  ? "请先在「备份与维护」安全弹出，再选择原 Vault 的新路径。"
                  : "修复后，请在「备份与维护」重新挂载 Vault。"}</p>}
                <div className="library-path-control">
                  <input
                    value={repairPath}
                    onChange={(event) => setRepairPath(event.target.value)}
                    placeholder={isVault ? "原 Vault (.vault) 完整路径" : "原 Eagle (.library) 完整路径"}
                    aria-label="当前素材库路径"
                  />
                  <button
                    type="button"
                    disabled={!activeLibrary || !repairPath || Boolean(action) || operationActive || (isVault && vaultInfo?.mounted)}
                    onClick={() =>
                      void runAction("repair-library", async () => {
                        const result = await api<{ profile: unknown }>(
                          `/api/admin/libraries/${encodeURIComponent(activeLibrary?.id ?? "")}/path`,
                          {
                            method: "PUT",
                            headers: { "X-Raven-Admin": "1" },
                            body: JSON.stringify({ path: repairPath }),
                          },
                        );
                        await refreshLibraries();
                        setForm(null);
                        await onLibraryChanged?.();
                        return { ...result, message: "素材库路径已验证并保存" };
                      })
                    }
                  >
                    确认修复
                  </button>
                </div>
              </div>
            )}
            <div className="index-tools">
              <ExternalRebuild />
              <button type="button" aria-expanded={form === "add"} onClick={() => toggleForm("add")}>
                <Plus size={14} />
                添加已有库
              </button>
              <button type="button" aria-expanded={form === "create"} onClick={() => toggleForm("create")}>
                <Plus size={14} />
                新建 Vault 库
              </button>
              <button
                className="index-discover"
                type="button"
                aria-expanded={form === "discover"}
                onClick={() => toggleForm("discover")}
              >
                <Sparkles size={14} />
                自动发现 ({candidates.length})<ChevronDown size={14} />
              </button>
            </div>
            {form === "add" && (
              <div className="index-reveal">
                <div className="library-path-control is-new">
                  <input
                    value={newLibraryPath}
                    onChange={(event) => setNewLibraryPath(event.target.value)}
                    placeholder="添加已有 Eagle (.library) 或 Vault-V1 (.vault) 路径"
                    aria-label="添加已有素材库路径"
                  />
                  <button
                    type="button"
                    disabled={!newLibraryPath || Boolean(action) || operationActive}
                    onClick={() =>
                      void runAction("add-library", async () => {
                        await api<{ profile: unknown }>("/api/admin/libraries", {
                          method: "POST",
                          headers: { "X-Raven-Admin": "1" },
                          body: JSON.stringify({ path: newLibraryPath }),
                        });
                        setNewLibraryPath("");
                        setForm(null);
                        await refreshLibraries();
                        return { message: "素材库已保存，可随时在 Eagle 与 Vault-V1 间切换" };
                      })
                    }
                  >
                    <FolderPlus size={15} />
                    确认添加
                  </button>
                </div>
              </div>
            )}
            {form === "create" && (
              <div className="index-reveal">
                <div className="library-path-control is-new is-named">
                  <input
                    value={newVaultName}
                    onChange={(event) => setNewVaultName(event.target.value)}
                    placeholder="新 Vault 名称（可选）"
                    aria-label="新 Vault 名称"
                  />
                  <input
                    value={newVaultPath}
                    onChange={(event) => setNewVaultPath(event.target.value)}
                    placeholder="新建原生 Vault-V1 目录路径（如 D:\\Media\\My.vault）"
                    aria-label="新建 Vault-V1 目录路径"
                  />
                  <button
                    type="button"
                    disabled={!newVaultPath || Boolean(action) || operationActive}
                    onClick={() =>
                      void runAction("create-vault", async () => {
                        const result = await adminPost<{ message?: string }>("/api/admin/libraries/create-vault", {
                          path: newVaultPath,
                          name: newVaultName || undefined,
                        });
                        setNewVaultPath("");
                        setNewVaultName("");
                        setForm(null);
                        await refreshLibraries();
                        return result;
                      })
                    }
                  >
                    <Database size={15} />
                    确认新建
                  </button>
                </div>
              </div>
            )}
            {form === "discover" && (
              <div className="library-candidate-list index-reveal">
                <small>{candidates.length ? "选择路径后，请确认修复当前素材库。" : "未发现可用路径"}</small>
                {candidates.map((candidate) => (
                  <button
                    key={candidate.source + candidate.path}
                    type="button"
                    onClick={() => {
                      setRepairPath(candidate.path);
                      setForm("repair");
                    }}
                  >
                    <span title={candidate.path}>{candidate.path}</span>
                    <b>
                      {candidate.identityMatch === "same"
                        ? "同一素材库"
                        : candidate.source === "eagle-api"
                          ? "Eagle API"
                          : "Eagle 设置"}
                    </b>
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {tab === "maintenance" && (
        <>
          <section className="settings-card index-card index-maintenance" aria-labelledby="index-backups">
            <h2 id="index-backups">
              <Database size={16} />
              备份与 Vault 维护
            </h2>
            <div className="index-tools"><ExternalRebuild /></div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>索引数据库</strong>
                {data && (
                  <p>
                    {formatBytes(data.database.size, "storage")} · 修改于{" "}
                    <time title={formatDate(data.database.modifiedAt, "index")}>{shortTime(data.database.modifiedAt)}</time>
                    {isVault && !vaultInfo?.mounted ? <span className="index-chip">未挂载</span> :
                      !data.database.backups.length ? <span className="index-chip pending">尚未创建备份</span> :
                      isVault && <span className="index-chip">随快照备份</span>}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={!libraries || Boolean(action) || operationActive || (isVault && !vaultInfo?.mounted)}
                title={isVault ? "Vault 索引随一致性快照备份" : undefined}
                onClick={() => void runAction("backup", isVault ? createSnapshot : () => adminPost("/api/admin/index/backups"))}
              >
                <Archive size={15} />
                {action === "backup" ? "正在备份" : "创建备份"}
              </button>
            </div>
            {libraries && !isVault && data && data.database.backups.length > 0 && (
              <details className="index-history">
                <summary>索引备份记录 ({data.database.backups.length})</summary>
                {data.database.backups.map((backup) => (
                  <div className="settings-row" key={backup.fileName}>
                    <div className="settings-row-copy">
                      <strong>{backup.kind === "manual" ? "手动备份" : "恢复前安全备份"}</strong>
                      <p>
                        {formatDate(backup.createdAt, "index")} · {formatBytes(backup.size, "storage")}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={Boolean(action) || operationActive}
                      onClick={() => setRestoreCandidate(backup)}
                    >
                      恢复
                    </button>
                  </div>
                ))}
              </details>
            )}
            {!data && <p>{loading ? "正在读取备份" : "备份列表不可用"}</p>}
            {libraries?.activeEngine === "vault-v1" && (
              <div className="vault-control-strip">
                {vaultInfo?.mountError && (
                  <div className="index-manager-alert is-error" style={{ marginBottom: "8px" }}>
                    <ShieldAlert size={15} />
                    Vault 挂载异常：{vaultInfo.mountError}
                  </div>
                )}
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>Vault-V1 引擎</strong>
                    {vaultInfo?.mounted && health ? (
                      <details className="index-engine">
                        <summary className="index-chips" aria-label="引擎详情">
                          <span>{health.lifecycleState === "RUNNING" ? "运行中" : health.lifecycleState}</span>
                          <span>WAL {health.walState === "NORMAL" ? "正常" : health.walState}</span>
                          <span>保护库{health.protectionState === "HEALTHY" ? "健康" : health.protectionState}</span>
                          <ChevronDown size={13} />
                        </summary>
                        <p>
                          {health.lifecycleState} · WAL {health.walState} · 保护库 {health.protectionState}
                        </p>
                        <p>
                          Epoch {health.vaultEpoch} · 读子进程 {health.activeReaders} · 资产{" "}
                          {vaultInfo.stats?.total.toLocaleString() ?? "未知"}
                        </p>
                      </details>
                    ) : (
                      <p>未挂载，可重新挂载或切换回 Eagle。</p>
                    )}
                  </div>
                  <div className="index-actions">
                    {!vaultInfo?.mounted ? (
                      <button
                        type="button"
                        disabled={Boolean(action)}
                        onClick={() =>
                          void runAction("vault-remount", async () => {
                            const res = await adminPost<{ message?: string }>("/api/admin/vault/remount");
                            await refreshLibraries();
                            return res;
                          })
                        }
                      >
                        重新挂载 Vault-V1
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={Boolean(action)}
                          onClick={() => void runAction("vault-snap", createSnapshot)}
                        >
                          一致性快照
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(action)}
                          onClick={() =>
                            void runAction("vault-audit", () =>
                              adminPost("/api/admin/vault/audit", { verifyObjectHashes: false }),
                            )
                          }
                        >
                          完整性审计
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(action)}
                          onClick={() =>
                            void runAction("vault-eject", async () => {
                              const res = await adminPost<{ message?: string }>("/api/admin/vault/safe-eject");
                              await refreshLibraries();
                              return res;
                            })
                          }
                        >
                          安全弹出
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {vaultInfo?.mounted && (
                  <>
                    <div className="settings-row">
                      <div className="settings-row-copy"><strong>异盘增量备份</strong><p>先创建当前快照，再复制并校验素材。请为每个库使用独立目录。</p></div>
                      <div className="library-path-control">
                        <input
                          value={backupTargetDir}
                          onChange={(event) => setBackupTargetDir(event.target.value)}
                          placeholder="目标目录（如 E:\\VaultBackup）"
                          aria-label="异盘备份目标目录"
                        />
                        <button
                          type="button"
                          disabled={!backupTargetDir || Boolean(action)}
                          onClick={() =>
                            void runAction("vault-backup", async () => {
                              const res = await adminPost<{ message?: string }>("/api/admin/vault/backup", {
                                targetDir: backupTargetDir,
                              });
                              await refreshLibraries();
                              return res;
                            })
                          }
                        >
                          执行备份
                        </button>
                      </div>
                    </div>
                    <VaultSnapshots
                      key={activeLibrary?.id}
                      name={activeLibrary?.name ?? "Vault"}
                      snapshots={vaultInfo.snapshots}
                      disabled={Boolean(action) || operationActive}
                      onChanged={(text, restored) => {
                        setMessage(text);
                        setError("");
                        void refreshLibraries();
                        if (restored) void Promise.resolve(onLibraryChanged?.()).catch(() => {
                          setError("快照已恢复，但刷新素材列表失败。请重新加载页面。");
                        });
                      }}
                    />
                  </>
                )}
              </div>
            )}
          </section>
          <ServerPortSettings disabled={Boolean(action)} runAction={runAction} />
        </>
      )}

      {tab === "migration" && (
        <section className="settings-card index-card index-migrate" aria-labelledby="index-migration">
          <div className="index-group-heading">
            <div className="settings-row-copy">
              <h2 id="index-migration">
                <Database size={16} />
                迁移到 Vault-V1
              </h2>
              <p>保留原 Eagle 库，支持去重与暂停后继续。</p>
            </div>
            <span
              className={`index-value${migrationJob?.state === "completed" ? " is-good" : migrationJob?.state === "failed" ? " is-warn" : ""}`}
            >
              {migrationJob?.state === "running"
                ? "迁移中"
                : migrationJob?.state === "completed"
                  ? "已完成"
                  : migrationJob?.state === "cancelled"
                    ? "已暂停"
                    : migrationJob?.state === "failed"
                      ? "失败"
                      : "就绪"}
            </span>
          </div>
          {libraries?.profiles.some((p) => p.engine === "eagle" && p.path) && (
            <details className="index-history">
              <summary>选择已有 Eagle 库</summary>
              <div className="library-candidate-list">
                {libraries.profiles
                  .filter((p) => p.engine === "eagle" && p.path)
                  .map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      disabled={migrationJob?.state === "running"}
                      onClick={(event) => {
                        event.currentTarget.closest("details")?.removeAttribute("open");
                        setMigratePreview(null);
                        setMigrateSourceDir(p.path!);
                        setMigrateDestDir(p.path!.replace(/\.library[\\/]?$/i, ".vault"));
                        setMigrateName(`${p.name} (Vault-V1)`);
                      }}
                    >
                      <span>{p.name}</span>
                      <b>{p.path}</b>
                    </button>
                  ))}
              </div>
            </details>
          )}

          <label className="index-label" htmlFor="index-source">
            源 Eagle 库
          </label>
          <div className="library-path-control">
            <input
              id="index-source"
              value={migrateSourceDir}
              disabled={migrationJob?.state === "running"}
              onChange={(e) => {
                setMigrateSourceDir(e.target.value);
                setMigratePreview(null);
              }}
              placeholder="源 Eagle (.library) 完整路径，例如 D:\\Media\\Design.library"
              aria-label="源 Eagle 素材库路径"
            />
            <button
              type="button"
              disabled={!migrateSourceDir || migrationJob?.state === "running" || Boolean(action)}
              onClick={() =>
                void runAction("vault-migrate-preview", async () => {
                  setMigrationFeedback(null);
                  try {
                    const res = await adminPost<{ preview: VaultMigrationPreview; message?: string }>(
                      "/api/admin/vault/migrate/preview",
                      {
                        sourceEagleDir: migrateSourceDir,
                      },
                    );
                    setMigratePreview(res.preview);
                    if (!migrateName) setMigrateName(res.preview.suggestedName);
                    setMigrationFeedback({ kind: "info", text: res.message ?? "预扫描完成" });
                    return res;
                  } catch (err) {
                    setMigrationFeedback({ kind: "error", text: err instanceof Error ? err.message : "预扫描失败" });
                    throw err;
                  }
                })
              }
            >
              {action === "vault-migrate-preview" ? "扫描中..." : "预扫描评估"}
            </button>
          </div>

          <label className="index-label" htmlFor="index-dest">
            目标目录与新库名称
          </label>
          <div className="library-path-control is-new">
            <input
              id="index-dest"
              value={migrateDestDir}
              disabled={migrationJob?.state === "running"}
              onChange={(e) => setMigrateDestDir(e.target.value)}
              placeholder="目标 Vault-V1 (.vault) 路径，例如 D:\\Media\\Design.vault"
              aria-label="目标 Vault-V1 目录路径"
            />
            <input
              value={migrateName}
              disabled={migrationJob?.state === "running"}
              onChange={(e) => setMigrateName(e.target.value)}
              placeholder="新库显示名称（可选）"
              aria-label="迁移后新 Vault 名称"
            />
          </div>

          <details className="pref-details">
            <summary>高级迁移参数（推荐默认）</summary>
            <Row label="文件模式">
              <Segment
                label="文件模式"
                disabled={migrationJob?.state === "running"}
                value={migrateTransferMode}
                options={[
                  ["hardlink", "同盘硬链接，跨盘拷贝"],
                  ["copy", "拷贝为独立副本"],
                ]}
                onChange={setMigrateTransferMode}
              />
            </Row>
            <Row label="并发度" hint="机械盘拷贝 4，常规 SSD 8，硬链接 16，高队列深度 24">
              <Segment
                label="并发度"
                disabled={migrationJob?.state === "running"}
                value={migrateConcurrency}
                options={[4, 8, 16, 24].map((n) => [n, String(n)] as const)}
                onChange={setMigrateConcurrency}
              />
            </Row>
            <Row label="事务批大小" hint="大库推荐每次 400 项">
              <Segment
                label="事务批大小"
                disabled={migrationJob?.state === "running"}
                value={migrateBatchSize}
                options={[
                  [200, "200 项"],
                  [400, "400 项"],
                ]}
                onChange={setMigrateBatchSize}
              />
            </Row>
          </details>
          <div className="index-migration-options">
            {migrationJob?.state === "running" ? (
              <button
                type="button"
                disabled={Boolean(action)}
                onClick={() =>
                  void runAction("vault-migrate-cancel", async () => {
                    setMigrationFeedback(null);
                    try {
                      const res = await adminPost<{ status: VaultMigrationJobStatus; message?: string }>(
                        "/api/admin/vault/migrate/cancel",
                      );
                      setMigrationJob(res.status);
                      setMigrationFeedback({ kind: "info", text: res.message ?? "已请求暂停迁移" });
                      return res;
                    } catch (err) {
                      setMigrationFeedback({ kind: "error", text: err instanceof Error ? err.message : "暂停迁移失败" });
                      throw err;
                    }
                  })
                }
              >
                {action === "vault-migrate-cancel" ? "暂停中..." : "暂停并安全保存"}
              </button>
            ) : (
              <button
                type="button"
                className="index-primary"
                disabled={!migrateSourceDir || !migrateDestDir || Boolean(action)}
                onClick={() =>
                  void runAction("vault-migrate-start", async () => {
                    setMigrationFeedback(null);
                    try {
                      const res = await adminPost<{ job: VaultMigrationJobStatus; message?: string }>(
                        "/api/admin/vault/migrate/start",
                        {
                          sourceEagleDir: migrateSourceDir,
                          destVaultDir: migrateDestDir,
                          name: migrateName || undefined,
                          transferMode: migrateTransferMode,
                          concurrency: migrateConcurrency,
                          batchSize: migrateBatchSize,
                          autoRegisterProfile: true,
                        },
                      );
                      setMigrationJob(res.job);
                      setMigrationFeedback({ kind: "info", text: res.message ?? "迁移任务已启动" });
                      return res;
                    } catch (err) {
                      setMigrationFeedback({ kind: "error", text: err instanceof Error ? err.message : "启动迁移失败" });
                      throw err;
                    }
                  })
                }
              >
                <Database size={14} />{" "}
                {action === "vault-migrate-start"
                  ? "启动中..."
                  : migrationJob?.state === "cancelled"
                    ? "继续断点续传"
                    : "开始迁移"}
              </button>
            )}
            {migrationJob?.state === "completed" && migrationJob.registeredProfileId && (
              <button
                type="button"
                disabled={Boolean(action)}
                onClick={() =>
                  void runAction("vault-migrate-switch", async () => {
                    const res = await adminPost<{ message?: string }>(
                      `/api/admin/libraries/${encodeURIComponent(migrationJob.registeredProfileId!)}/activate`,
                    );
                    await onLibraryChanged?.();
                    return res;
                  })
                }
              >
                立即切换至新 Vault-V1 库
              </button>
            )}
          </div>

          {migratePreview && migrationJob?.state !== "running" && (
            <small style={{ display: "block", marginTop: "8px" }}>
              预扫描结果：{migratePreview.discoveredItems.toLocaleString()} 个素材 ·{" "}
              {migratePreview.discoveredFolders.toLocaleString()} 个目录 ·{" "}
              {migratePreview.discoveredTagGroups.toLocaleString()} 个标签组
            </small>
          )}

          {migrationFeedback && (
            <div
              className={migrationFeedback.kind === "error" ? "index-manager-alert is-error" : "index-manager-alert"}
              style={{ marginTop: "8px" }}
            >
              {migrationFeedback.kind === "error" ? <ShieldAlert size={15} /> : <CheckCircle2 size={15} />}
              {migrationFeedback.text}
            </div>
          )}

          {migrationJob?.error && (
            <div className="index-manager-alert is-error" style={{ marginTop: "8px" }}>
              <ShieldAlert size={15} />
              迁移异常：{migrationJob.error}
            </div>
          )}

          {migrationJob?.progress &&
            migrationJob.state !== "idle" &&
            (() => {
              const p = migrationJob.progress;
              const pct = p.discoveredItems > 0 ? Math.min(100, (p.processedItems / p.discoveredItems) * 100) : 0;
              return (
                <div style={{ marginTop: "10px" }}>
                  <div
                    className="index-progress"
                    role="progressbar"
                    aria-valuenow={Math.round(pct)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="迁移进度"
                  >
                    <i style={{ transform: `scaleX(${Math.max(0, Math.min(1, pct / 100))})` }} />
                  </div>
                  <div className="index-speed-row" style={{ marginTop: "4px" }}>
                    <span>
                      阶段：{p.phase}
                      {p.transferMode === "hardlink" ? " · 零拷贝硬链接" : " · 物理拷贝"}
                      {p.usedIndexFastPath ? " · SSD索引加速" : ""}
                      {" · "}
                      {p.processedItems.toLocaleString()} / {p.discoveredItems.toLocaleString()} ({pct.toFixed(1)}%)
                      {p.deduplicatedItems > 0
                        ? ` · 去重 ${p.deduplicatedItems.toLocaleString()}（省 ${formatBytes(p.bytesDeduplicated, "storage")}）`
                        : ""}
                      {p.skippedAlreadyMigrated > 0 ? ` · 续传跳过 ${p.skippedAlreadyMigrated.toLocaleString()}` : ""}
                      {p.failedCount > 0 ? ` · 失败 ${p.failedCount}` : ""}
                    </span>
                    <span>
                      {p.itemsPerSecond.toLocaleString()} 项/秒 · {formatBytes(p.bytesPerSecond, "storage")}/s
                      {p.etaSeconds ? ` · 约剩 ${p.etaSeconds}s` : ""}
                    </span>
                  </div>
                </div>
              );
            })()}
        </section>
      )}

      {restoreCandidate && (
        <div className="restore-confirm" role="alertdialog" aria-modal="true" aria-labelledby="restore-confirm-title">
          <div ref={restoreDialogRef}>
            <RotateCcw size={22} aria-hidden="true" />
            <h2 id="restore-confirm-title">恢复这个索引备份？</h2>
            <p>恢复前会自动保存当前数据库。服务会短暂重启，Eagle素材库文件不会被修改。</p>
            <small>
              {formatDate(restoreCandidate.createdAt, "index")} · {formatBytes(restoreCandidate.size, "storage")}
            </small>
            <footer>
              <button ref={restoreCancelRef} type="button" onClick={() => setRestoreCandidate(null)}>
                取消
              </button>
              <button
                type="button"
                className="is-danger"
                disabled={action === "restore"}
                onClick={() =>
                  void runAction("restore", async () => {
                    const result = await adminPost<{ message: string }>("/api/admin/index/restore", {
                      fileName: restoreCandidate.fileName,
                      confirmation: "RESTORE",
                    });
                    setRestoreCandidate(null);
                    return result;
                  })
                }
              >
                {action === "restore" ? "正在准备" : "确认恢复并重启"}
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
