import { useEffect, useMemo, useRef, useState } from "react";
import { Folder as FolderIcon, Images, MoveRight, X } from "lucide-react";
import { flattenFolders, folderDescendantIds } from "../drag-move";
import type { InternalDrag } from "../drag-move";
import type { Folder } from "../types";

interface MoveTargetDialogProps {
  title: string;
  folders: Folder[];
  drag: InternalDrag;
  allowRoot: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (targetFolderId: string | null) => void;
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

/**
 * Menu-reachable fallback for moving items or folders, used by touch and
 * keyboard users. It shares the same destination rules as drag and drop.
 */
export function MoveTargetDialog({ title, folders, drag, allowRoot, busy, error, onCancel, onConfirm }: MoveTargetDialogProps) {
  const [query, setQuery] = useState("");
  const dialogRef = useRef<HTMLElement>(null);
  const busyRef = useRef(busy);
  const cancelRef = useRef(onCancel);
  busyRef.current = busy;
  cancelRef.current = onCancel;
  const rows = useMemo(() => {
    const excludedIds = drag.kind === "folder"
      ? folderDescendantIds(folders, drag.folderId)
      : drag.sourceFolderId ? new Set([drag.sourceFolderId]) : new Set<string>();
    return flattenFolders(folders).filter((row) => !excludedIds.has(row.folder.id));
  }, [drag, folders]);
  const filtered = useMemo(() => {
    const token = normalize(query.trim());
    if (!token) return rows;
    return rows.filter((row) => normalize(row.path).includes(token) || normalize(row.folder.name).includes(token));
  }, [query, rows]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busyRef.current) {
        event.stopPropagation();
        cancelRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? [])];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, []);

  return (
    <div className="app-dialog-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
      <section ref={dialogRef} className="move-target-dialog" role="dialog" aria-modal="true" aria-busy={busy} aria-labelledby="move-target-title" tabIndex={-1}>
        <header className="move-target-header">
          <div>
            <h2 id="move-target-title">{title}</h2>
            <p>选择一个目标文件夹</p>
          </div>
          <button type="button" className="move-target-close" aria-label="关闭" onClick={onCancel} disabled={busy}><X size={16} /></button>
        </header>
        <label className="move-target-search">
          <input autoFocus value={query} placeholder="搜索文件夹" aria-label="搜索目标文件夹" onChange={(event) => setQuery(event.target.value)} disabled={busy} />
        </label>
        <div className="move-target-list">
          <button type="button" className="move-target-row move-target-root" disabled={busy || !allowRoot} onClick={() => onConfirm(null)}>
            <Images size={15} strokeWidth={1.7} />
            <span>根目录</span>
            <small>移到顶层</small>
            <MoveRight size={14} />
          </button>
          {filtered.length === 0 && query.trim() ? (
            <p className="move-target-empty">没有匹配的文件夹</p>
          ) : filtered.slice(0, 200).map((row) => (
            <button type="button" key={row.folder.id} className="move-target-row" style={{ paddingLeft: 10 + row.depth * 14 }} disabled={busy} onClick={() => onConfirm(row.folder.id)} title={row.path}>
              <FolderIcon size={15} strokeWidth={1.7} />
              <span>{row.folder.name}</span>
              <small>{row.path}</small>
              <MoveRight size={14} />
            </button>
          ))}
          {filtered.length > 200 && <p className="move-target-empty">共 {filtered.length.toLocaleString()} 个文件夹，请搜索缩小范围</p>}
        </div>
        {error && <p className="move-target-error" role="alert">{error}</p>}
        <footer className="move-target-footer">
          <button type="button" onClick={onCancel} disabled={busy}>取消</button>
        </footer>
      </section>
    </div>
  );
}
