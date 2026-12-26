import { useEffect, useRef, useState } from "react";
import { FolderOpen, Library } from "lucide-react";
import { activateLibraryAndWait, api } from "../api";
import type { LibraryAdminResponse, LibraryProfileSummary } from "../types";

export type LibraryAction = { kind: "open" } | { kind: "merge" } | { kind: "items"; ids: string[] }
  | { kind: "folder"; folderId: string; name: string };
type Summary = { added: number; skipped: number; folders: number; confirmation: string };
const headers = { "X-Raven-Admin": "1" };

export function LibraryTransferDialog({ action, activeId, onClose, onMerged }: {
  action: LibraryAction; activeId: string | null; onClose: () => void; onMerged: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [profiles, setProfiles] = useState<LibraryProfileSummary[]>([]);
  const [id, setId] = useState("");
  const [path, setPath] = useState("");
  const [summary, setSummary] = useState<Summary>();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const current = profiles.find(p => p.active);
  const other = profiles.find(p => p.id === id);
  const opening = action.kind === "open";
  const merge = action.kind === "merge";
  const target = merge ? current : other;
  const heading = opening ? "打开已有素材库" : merge ? "合并其他库到当前库" : "添加到其他素材库";
  const close = () => {
    if (busy) return;
    onClose();
  };

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    const controller = new AbortController();
    void api<LibraryAdminResponse>("/api/admin/libraries", { headers, signal: controller.signal }).then(data => {
      setProfiles(prev => [...data.profiles, ...prev.filter(p => !data.profiles.some(profile => profile.id === p.id))]);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => { controller.abort(); modal.close(); };
  }, []);

  async function chooseLibrary() {
    try {
      const selected = await window.ravenDesktop?.chooseLibrary?.();
      if (!selected) return;
      const saved = profiles.find(p => p.path === selected);
      if (saved?.active) {
        setError("该素材库已经打开");
        return;
      }
      setId(saved?.id ?? "");
      setPath(selected);
      setError("");
    } catch {
      setError("无法打开目录选择器，请输入完整路径");
    }
  }

  async function submit() {
    if (busy) return;
    setBusy(opening ? "正在打开…" : summary ? "正在写入…" : "正在检查…");
    setError("");
    try {
      let otherId = id;
      if (!otherId) {
        const { profile } = await api<{ profile: LibraryProfileSummary }>("/api/admin/libraries", {
          method: "POST", headers, body: JSON.stringify({ path: path.trim() }),
        });
        otherId = profile.id;
        setProfiles(prev => [...prev.filter(p => p.id !== profile.id), { ...profile, active: false, available: true }]);
        setId(otherId);
      }
      if (opening) {
        await activateLibraryAndWait(otherId);
        onClose();
        return;
      }
      const result = await api<Summary>("/api/admin/libraries/transfer", {
        method: "POST", headers, body: JSON.stringify({ activeId, otherId, selection: action, confirmation: summary?.confirmation }),
      });
      if (summary) {
        setDone(true);
        if (merge) onMerged();
      }
      setSummary(result);
    } catch (e) {
      setError((e instanceof Error ? e.message : "操作失败") + (summary ? "。请重新预览，已写入的素材会按 ID 跳过。" : ""));
      setSummary(undefined);
    } finally {
      setBusy("");
    }
  }

  const empty = summary && !summary.added && !summary.folders;
  return <dialog ref={dialog} className="trash-confirm library-transfer" aria-labelledby="transfer-heading" aria-busy={!!busy}
    onCancel={event => { event.preventDefault(); close(); }} onKeyDown={event => event.stopPropagation()}>
    {opening ? <FolderOpen className="is-accent" /> : <Library className="is-accent" />}
    <h2 id="transfer-heading">{done ? "传输完成" : heading}</h2>
    {opening ? <p>打开后切换到该库，原件保留在原位置。</p> :
      <p>{action.kind === "items" ? `已选 ${action.ids.length} 项 · ` : action.kind === "folder" ? `「${action.name}」含子文件夹 · ` : ""}
        {merge ? other?.name ?? "来源库" : current?.name} → {target?.name ?? "目标库"}</p>}
    {!done && <>
      <div className="library-path-control">
        <select aria-label={merge ? "来源素材库" : "目标素材库"} className="settings-select" value={id} disabled={!!busy}
          onChange={e => { setId(e.target.value); setSummary(undefined); setError(""); }}>
          <option value="">使用其他素材库路径…</option>
          {profiles.filter(p => !p.active).map(p => <option value={p.id} key={p.id} disabled={!p.available}>
            {p.name} · {p.engine === "eagle" ? "Eagle" : "Vault"}{!p.available ? "（不可用）" : ""}
          </option>)}
        </select>
      </div>
      {!id ? <div className="library-path-control">
        <input aria-label="素材库完整路径" placeholder="服务端 .library 或 .vault 完整路径" value={path} disabled={!!busy}
          onChange={e => { setPath(e.target.value); setError(""); }} />
        {window.ravenDesktop?.chooseLibrary && <button className="index-action" type="button" disabled={!!busy} onClick={() => void chooseLibrary()}>浏览…</button>}
      </div> : <p>{other?.path}</p>}
      {!id && !opening && <p>预览时会将该路径保存到素材库列表。</p>}
      {!opening && <p>保留来源库和标签，跳过回收站与相同 ID。{target?.engine === "eagle" && "写入前请关闭 Eagle。"}</p>}
    </>}
    {summary && <p role="status">{done ? "已新增" : "将新增"} {summary.added} 项素材、{summary.folders} 个文件夹，跳过 {summary.skipped} 项重复素材。</p>}
    {error && <p className="trash-confirm-error" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={!!busy} onClick={close}>{done || empty ? "完成" : "取消"}</button>
      {!done && !empty && <button className="is-primary" type="button" disabled={!!busy || (!id && !path.trim())} onClick={() => void submit()}>
        {busy || (opening ? "打开" : !summary ? "预览" : merge ? "确认合并" : "确认复制")}
      </button>}
    </footer>
  </dialog>;
}
