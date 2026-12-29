import type { CreatorSyncSummary, CreatorTaskList } from "../../server/vault/index";
import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { api } from "../api";
import { notifySyncActivityChanged } from "../sync-status";

type Task = Pick<CreatorTaskList["tasks"][number], "id" | "state" | "detail">;
type Status = { running?: boolean; plan?: CreatorSyncSummary | null; task?: Task };
type Action = "pause" | "preview" | "start" | "cancel" | "discard" | "enqueue" | "resume";
type Props = {
  enabled: boolean;
  profileId: string;
  creatorId: string;
  tasksOpen: boolean;
  onReview: () => void;
  onChanged: () => void;
  onOpenTasks: () => void;
  onCloseSettings: () => void;
};

export function request(profileId: string, creatorId: string, action: Action | "status", options: Record<string, unknown> = {}) {
  return api<Status & { completed?: CreatorSyncSummary; added?: number; skipped?: number }>("/api/admin/creator-sync", {
    method: "POST", headers: { "x-raven-admin": "1" },
    body: JSON.stringify({ profileId, creatorId, action, ...options }),
  });
}

export function useCreatorSyncControls({ enabled, profileId, creatorId, tasksOpen, onChanged, onOpenTasks, onReview, onCloseSettings }: Props) {
  const [state, setState] = useState<Status>();
  const [pending, setPending] = useState<Action>();
  const [message, setMessage] = useState("");
  const [refresh, setRefresh] = useState(0);
  const hadWork = useRef(false);
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; }, [onChanged]);

  useEffect(() => {
    if (!enabled || tasksOpen || pending) return;
    let closed = false;
    let timeout: number | undefined;
    async function update() {
      try {
        const result = await request(profileId, creatorId, "status");
        if (closed) return;
        setState(result);
        const active = !!result.running || result.task?.state === "running" || result.task?.state === "queued";
        if (!active && hadWork.current) changed.current();
        hadWork.current = active;
        if (active) timeout = window.setTimeout(update, 1500);
      } catch (error) {
        if (closed) return;
        setState(undefined);
        setMessage(error instanceof Error ? error.message : "无法读取同步进度");
      }
    }
    void update();
    return () => { closed = true; window.clearTimeout(timeout); };
  }, [enabled, profileId, creatorId, tasksOpen, pending, refresh]);

  const { task, plan, running } = state ?? {};
  async function submit(action: Action, full = false) {
    if (action === "cancel") {
      try {
        await request(profileId, creatorId, action);
        notifySyncActivityChanged();
      }
      catch (error) { setMessage(error instanceof Error ? error.message : "停止失败"); }
      return;
    }
    setPending(action);
    setMessage("");
    let polling = action === "start";
    const timer = polling ? window.setInterval(() => {
      void request(profileId, creatorId, "status").then(result => {
        if (polling && result.running && result.plan?.id === plan?.id) setState(result);
      }).catch(() => {});
    }, 1500) : undefined;
    try {
      const options = action === "enqueue" ? { kind: "sync", targets: [creatorId], ...(full ? { full: true } : {}) }
        : action === "resume" ? { id: task?.id } : { planId: plan?.id, full };
      const result = await request(profileId, creatorId, action, options);
      notifySyncActivityChanged();
      if (action === "enqueue" || action === "resume") {
        // A short job can already be finished by the first status read.
        hadWork.current = true;
        setState(undefined);
      } else {
        setState(result);
      }
      if (result.completed) {
        const { imported, limited, failedSources } = result.completed;
        setMessage(`已导入 ${imported} 项` + (limited ? "，仍有剩余，请继续检查" : "") +
          (failedSources.length ? "，检查失败 " + failedSources.join("、") : ""));
        onChanged();
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "同步失败");
      if (action === "start") onChanged();
    } finally {
      polling = false;
      window.clearInterval(timer);
      setPending(undefined);
    }
  }

  const status = enabled && (message || plan || task?.detail) && <div className="profile-sync-status" role="status">
    {message && <small>{message}</small>}
    {task?.detail && <small>{task.detail}</small>}
    {plan && <small>{plan.sources.join(" + ")} · {plan.full ? "历史" : "增量"}检查 {plan.scanned} 项，已处理 {plan.next}/{plan.total} 项{plan.limited ? "，分批处理" : ""}</small>}
    {!!plan?.failedSources.length && !plan.fallback && <small>未能检查 {plan.failedSources.join("、")}，将保留其进度。</small>}
  </div>;

  function primaryAction() {
    if (!enabled) return null;
    if (pending === "enqueue" || pending === "resume" || pending === "discard")
      return <button disabled>正在提交…</button>;
    if (!state) return <button disabled={!message} onClick={() => { setMessage(""); setRefresh(n => n + 1); }}>
      {message ? "重试读取进度" : "读取中…"}
    </button>;

    // A saved manual preview must remain actionable even if a later queue entry failed.
    if (plan?.review) return <button onClick={onReview}>待审核 · {plan.total}</button>;
    if (plan?.taskId || (task && !plan)) {
      if (task?.state === "paused" || task?.state === "failed")
        return <button onClick={() => void submit("resume")}>{task.state === "paused" ? "继续同步" : "重试同步"}</button>;
      return <button onClick={onOpenTasks}>{task?.state === "queued" ? "排队中" : "同步中"} · 查看任务</button>;
    }
    if (running || pending) return <>
      <small>{plan ? "正在同步…" : "正在检查来源…"}</small>
      <button onClick={() => void submit("cancel")}>停止</button>
    </>;
    if (plan) return <>
      <button onClick={() => void submit("start")}>{plan.total === plan.next ? "完成检查" : plan.next ? "继续同步" : "确认下载"}</button>
      <button onClick={() => void submit("discard")}>放弃计划</button>
    </>;
    return <>
      <button title="在后台检查并下载新作品（已删除的作品不会自动重新下载）" onClick={() => void submit("enqueue")}><RefreshCw size={14}/>立即同步</button>
      <button title="手动全部同步：扫描该创作者全部作品并补全本地缺失的图片/媒体（含曾删除的自动同步文件）" onClick={() => {
        if (window.confirm("手动全部同步将重新扫描该创作者的全部作品，并下载本地缺失的媒体（包括此前已删除的自动同步文件）。继续？")) {
          void submit("enqueue", true);
        }
      }}><Download size={14}/>全部同步</button>
    </>;
  }

  const ready = enabled && state && !pending && !running && !plan && !task;
  const history = <>
    <button disabled={!ready} className="profile-primary" title="先检查新作品，确认后下载" onClick={() => { onCloseSettings(); void submit("preview"); }}><RefreshCw size={15}/>检查更新</button>
    <button disabled={!ready} title="检查全部作品并补全缺失媒体，确认后下载" onClick={() => { onCloseSettings(); void submit("preview", true); }}><Download size={15}/>补全缺失</button>
  </>;
  return { primary: primaryAction(), history, status };
}
