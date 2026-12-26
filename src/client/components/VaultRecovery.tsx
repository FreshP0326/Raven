import { useId, useEffect, useRef, useState, type ReactNode } from "react";
import { Archive, CheckCircle2, HardDrive, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "../api";
import { formatBytes, formatDate } from "../format";
import type { RebuildPreview, RebuildStatus } from "../../server/vault-rebuild";
import type { VaultAdminHealthResponse } from "../types";
import "./vault-recovery.css";

type Snapshot = VaultAdminHealthResponse["snapshots"][number];
const headers = { "X-Raven-Admin": "1" };
const route = "/api/admin/vault/rebuild";
const phases = { idle: "", checking: "校验源文件", copying: "复制并校验素材", verifying: "核验元数据", completed: "新库已就绪", failed: "未能重建素材库" };
const kinds: Record<string, string> = { manual: "手动快照", scheduled: "定时快照", pre_restore: "恢复前保护快照", pre_upgrade: "升级前保护快照" };

function RecoveryDialog({ title, busy, onClose, children }: {
  title: string; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial]")?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="vault-recovery" aria-labelledby={heading} aria-busy={busy}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onKeyDown={event => event.stopPropagation()}>
      <h2 id={heading}>{title}</h2>
      {children}
    </dialog>
  );
}

export function VaultSnapshots({ snapshots, name, disabled, onChanged }: {
  snapshots: Snapshot[]; name: string; disabled: boolean; onChanged: (message: string, restored: boolean) => void;
}) {
  const [pending, setPending] = useState<{ snapshot: Snapshot; restore: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function open(snapshot: Snapshot, restore: boolean) {
    setError("");
    setPending({ snapshot, restore });
  }
  async function submit() {
    if (!pending || busy) return;
    const { snapshot, restore } = pending;
    setBusy(true);
    setError("");
    try {
      const result = restore
        ? await api<{ message: string }>("/api/admin/vault/restore", {
            method: "POST", headers, body: JSON.stringify({ snapshotId: snapshot.id, confirmation: "RESTORE", deepVerifyHashes: true }),
          })
        : await api<{ message: string }>("/api/admin/vault/snapshots/" + encodeURIComponent(snapshot.id), {
            method: "DELETE", headers: { ...headers, "X-Confirm-Delete": snapshot.id },
          });
      setPending(null);
      onChanged(result.message, restore);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，请刷新快照列表");
    } finally { setBusy(false); }
  }
  if (!snapshots.length) return null;
  return (
    <details className="index-history">
      <summary>Vault 快照 ({snapshots.length})</summary>
      <div className="backup-list">
        {snapshots.map(snap => (
          <div key={snap.id}>
            <Archive size={15} />
            <span><strong>{kinds[snap.kind] ?? snap.kind} · {snap.state === "PUBLISHED" ? "可用" : "不可用"}</strong>
              <small>{formatDate(snap.createdAt, "index")} · {snap.objectCount.toLocaleString()} 个对象</small></span>
            <div className="index-actions">
              <button type="button" disabled={snap.state !== "PUBLISHED" || disabled} onClick={() => open(snap, true)}>恢复</button>
              <button type="button" disabled={disabled} onClick={() => open(snap, false)}>删除</button>
            </div>
          </div>
        ))}
      </div>
      {pending && (
        <RecoveryDialog title={pending.restore ? "恢复至此快照？" : "永久删除快照？"} busy={busy} onClose={() => setPending(null)}>
          <div className="vault-body">
          <div className="vault-source"><Archive size={18}/><div><strong>{name}</strong>
            <small>{formatDate(pending.snapshot.createdAt, "index")} · {pending.snapshot.objectCount.toLocaleString()} 个对象</small></div></div>
          {pending.restore ? <>
            <p>文件夹、标签和评分会回到快照时的状态。之后导入的素材将不再出现在当前库，共享链接会暂停。</p>
            <p className="vault-safe"><ShieldCheck size={16}/>先创建保护快照。保存失败时自动停止恢复。</p>
          </> : <p>将失去这个恢复点，仅由它保留的素材可能被清理。此操作无法撤销。</p>}
          {error && <p role="alert">{error}</p>}
          </div>
          <footer>
            <button data-initial disabled={busy} onClick={() => setPending(null)}>取消</button>
            <button className="danger" disabled={busy} onClick={() => void submit()}>
              {pending.restore ? <RotateCcw size={14}/> : <Trash2 size={14}/>}
              {busy ? "正在处理…" : pending.restore ? "保存当前状态并恢复" : "永久删除"}
            </button>
          </footer>
        </RecoveryDialog>
      )}
    </details>
  );
}

export function ExternalRebuild() {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState("");
  const [destination, setDestination] = useState("");
  const [preview, setPreview] = useState<RebuildPreview>();
  const [job, setJob] = useState<RebuildStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = job && ["checking", "copying", "verifying"].includes(job.phase);
  useEffect(() => {
    if (!open || !running) return;
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const next = await api<RebuildStatus>(route, { headers, signal: controller.signal });
        if (controller.signal.aborted) return;
        setJob(next);
        setError(next.phase === "idle" ? "服务已重启，请检查目标目录是否已生成。" : "");
      } catch {
        if (!controller.signal.aborted) setError("暂时无法读取进度，正在重试。请勿断开磁盘。");
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 1000);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, running]);
  async function begin() {
    setJob(undefined);
    setOpen(true);
    setBusy(true);
    setError("");
    setPreview(undefined);
    try {
      const current = await api<RebuildStatus>(route, { headers });
      setJob(current.phase === "idle" ? undefined : current);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法读取任务"); }
    finally { setBusy(false); }
  }
  async function advance() {
    setBusy(true);
    setError("");
    const paths = { source: source.trim(), destination: destination.trim() };
    try {
      if (!preview) {
        setPreview(await api<RebuildPreview>(route, { method: "POST", headers, body: JSON.stringify(paths) }));
      } else {
        setJob(await api<RebuildStatus>(route, { method: "POST", headers,
          body: JSON.stringify({ ...paths, confirmation: "REBUILD", fingerprint: preview.fingerprint }) }));
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "检查失败，请核对路径"); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" onClick={() => void begin()}><HardDrive size={14}/>从异盘备份重建</button>
    {open && <RecoveryDialog title="从异盘备份重建" busy={busy} onClose={() => setOpen(false)}>
      <div className="vault-body" key={job ? 2 : preview ? 1 : 0}>
      <ol className="vault-steps">{["选择目录", "核对备份", "重建与校验"].map((label, i) =>
        <li key={label} aria-current={i === (job ? 2 : preview ? 1 : 0) ? "step" : undefined}>{i + 1} / 3{"\u3000"}{label}</li>)}</ol>
      {job ? <div role="status">
        <strong>{phases[job.phase]}</strong>
        <p>{job.destination}</p>
        {running && <>
          <progress value={job.done} max={Math.max(1, job.count)} />
          <p>{job.done.toLocaleString()} / {job.count.toLocaleString()} 个对象 · 请保持磁盘连接</p>
        </>}
        <p>{job.message}</p>
      </div> : preview ? <>
        <div className="vault-source"><CheckCircle2 size={18}/><div><strong>{preview.existingName ?? "Vault 备份"} · {preview.count.toLocaleString()} 个对象</strong>
          <small>{formatDate(preview.createdAt, "index")}</small></div></div>
        <p>备份来源 {source}</p><p>新库位置 {destination}</p>
        <p>预计需要 {formatBytes(preview.required, "storage")} · 可用 {formatBytes(preview.available, "storage")}</p>
        <p className="vault-safe"><ShieldCheck size={16}/>清单与数据库已核对。将逐个校验素材，原库和备份保持不变。</p>
      </> : <>
        <p>在服务电脑上选择完整备份。新库的上级目录须已存在。</p>
        <label>备份目录<textarea rows={1} data-initial value={source} disabled={busy} onChange={e => setSource(e.target.value.replace(/[\r\n]/g, ""))} placeholder="包含 backup-manifest.json 的目录"/></label>
        <label>新素材库路径<textarea rows={1} value={destination} disabled={busy} onChange={e => setDestination(e.target.value.replace(/[\r\n]/g, ""))} placeholder="尚未创建的 .vault 路径"/></label>
      </>}
      {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button disabled={busy} onClick={() => setOpen(false)}>{running ? "后台继续" : job ? "关闭" : "取消"}</button>
        {!running && (preview || job) && <button disabled={busy} onClick={() => { setPreview(undefined); setJob(undefined); setError(""); }}>{job ? "重新选择" : "上一步"}</button>}
        {!job && <button className="primary" disabled={busy || !source.trim() || !destination.trim()} onClick={() => void advance()}>
          {busy ? "正在检查…" : preview ? "开始重建" : "检查备份"}</button>}
      </footer>
    </RecoveryDialog>}
  </>;
}
