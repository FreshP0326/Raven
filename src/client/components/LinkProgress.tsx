import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { linkLabels, type LinkBatch, type LinkTask } from "../../server/links";
import { api } from "../api";
import type { CollectionReceipt } from "../import/useMediaImport";

interface Props {
  profileId: string;
  revision: number;
  history: CollectionReceipt[];
  busy: boolean;
  onBookmarks: (batch: LinkBatch) => void;
  onComplete: (batch: LinkBatch) => void;
  onUndo: (receipt: CollectionReceipt) => void;
  onEdit: (receipt: CollectionReceipt) => void;
}

function status(task: LinkTask) {
  switch (task.state) {
    case "downloading": return task.total ? (task.received / 1048576).toFixed(1) + " / " + (task.total / 1048576).toFixed(1) + " MB · " + Math.floor(task.received * 100 / task.total) + "%" :
      task.received ? (task.received / 1048576).toFixed(1) + " MB" : "读取中";
    case "queued": return "等待";
    case "saving": return "写入中";
    case "done": return "已入库";
    case "failed": return "失败";
    case "canceled": return "已取消";
  }
}

export function LinkProgress({ profileId, revision, history, busy, onBookmarks, onComplete, onUndo, onEdit }: Props) {
  const [batches, setBatches] = useState<LinkBatch[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [update, setUpdate] = useState(0);
  const completed = useRef(new Map<string, number>());
  const callback = useRef(onComplete);
  useEffect(() => { callback.current = onComplete; }, [onComplete]);
  useEffect(() => {
    if (retrying) return;
    let stopped = false;
    let timer: number;
    async function poll() {
      try {
        const rows = await api<LinkBatch[]>("/api/admin/links");
        if (stopped) return;
        const current = rows.filter(row => row.profileId === profileId);
        setBatches(current);
        setOffline(false);
        for (const batch of current) {
          const count = batch.tasks.filter(task => task.state === "done").length;
          if (batch.finished && count && completed.current.get(batch.id) !== count) {
            completed.current.set(batch.id, count);
            callback.current(batch);
          }
        }
        if (current.some(row => !row.finished)) timer = window.setTimeout(poll, 800);
      } catch {
        if (stopped) return;
        setOffline(true);
        timer = window.setTimeout(poll, 5000);
      }
    }
    if (revision === 0 && update === 0) {
      timer = window.setTimeout(() => void poll(), 1_000);
    } else {
      void poll();
    }
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [profileId, revision, update, retrying]);

  async function act(batch: LinkBatch, action: "retry" | "cancel" | "dismiss", index?: number, url?: string) {
    setError("");
    if (action === "retry") setRetrying(batch.id);
    try {
      await api("/api/admin/links/" + batch.id, { method: "POST", headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ action, index, url }) });
      if (action === "retry") setBatches(rows => rows.map(row => row.id === batch.id ? { ...row, finished: false } : row));
      setUpdate(n => n + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "操作失败"); }
    finally { if (action === "retry") setRetrying(null); }
  }
  const active = batches.find(row => !row.finished) ?? batches.at(-1);
  const message = offline ? "暂时无法读取链接队列，正在重连" : error;
  if (!active) return message ? <p className="import-message">{message}</p> : null;
  const receiptFor = (batch: LinkBatch) => history.find(item => item.linkBatchId === batch.id);
  const actions = (batch: LinkBatch) => {
    const receipt = receiptFor(batch);
    if (retrying === batch.id) return <span>正在重试</span>;
    return batch.finished ? <>
      {!receipt?.undone && batch.tasks.some(t => t.state === "done" && (t.kind === "video" || t.kind === "bookmark")) &&
        <button onClick={() => onBookmarks(batch)}>查看书签</button>}
      {receipt && <button disabled={busy} onClick={() => onUndo(receipt)}>{receipt.undone ? "恢复" : "撤销"}</button>}
      {receipt && !receipt.undone && <button onClick={() => onEdit(receipt)}>编辑分类</button>}
      <button onClick={() => void act(batch, "dismiss")} aria-label="关闭链接进度"><X size={14} /></button>
    </> : <button onClick={() => void act(batch, "cancel")}>取消剩余</button>;
  };
  const count = (state: LinkTask["state"]) => active.tasks.filter(t => t.state === state).length;
  const done = count("done"), failed = count("failed"), canceled = count("canceled");
  return <section className="import-bar-wrapper" aria-label="链接队列">
    {expanded && <div className="import-detail">
      {batches.slice().reverse().map(batch => <div key={batch.id}>
        <div className="import-bar"><span className="import-bar-active">{batch.label} · {batch.tasks.length} 项</span>{actions(batch)}</div>
        {batch.tasks.map((task, index) => <div key={index} className="import-item">
          <span className="import-item-name" title={task.url}>{task.filename || task.title || task.url}</span>
          <span>{linkLabels[task.kind]} · {status(task)}</span>
          {["queued", "downloading"].includes(task.state) && <button onClick={() => void act(batch, "cancel", index)}>取消</button>}
          {!retrying && batch.finished && !task.uncertain && !receiptFor(batch)?.undone && ["failed", "canceled"].includes(task.state) && <span>
            <button disabled={busy} onClick={() => void act(batch, "retry", index)}>重试</button>
            <button disabled={busy} onClick={() => {
              const url = window.prompt("修改链接并重试", task.url)?.trim();
              if (url) void act(batch, "retry", index, url);
            }}>修改链接</button>
          </span>}
          {task.state === "done" && (task.kind === "bookmark" || task.kind === "video") &&
            <a href={task.url} target="_blank" rel="noopener noreferrer">打开原页</a>}
          {task.error && task.state !== "canceled" && <span className="import-item-error">{task.error}</span>}
        </div>)}
        {batch.warning && <p className="import-warning">{batch.warning}</p>}
      </div>)}
    </div>}
    <div className="import-bar">
      <progress value={done + failed + canceled} max={active.tasks.length} aria-label="链接进度" />
      <span role="status">{receiptFor(active)?.undone ? "已撤销" : active.finished ? "已入库" : "收藏中"} {done} / {active.tasks.length}
        {failed > 0 && " · 失败 " + failed}{canceled > 0 && " · 取消 " + canceled}</span>
      <span className="import-bar-active">{active.label}{batches.length > 1 && " · 共 " + batches.length + " 批"}</span>
      {!expanded && actions(active)}
      <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}详情</button>
    </div>
    {message && <p role="alert" className="import-message">{message}</p>}
  </section>;
}
