import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Folder, Pin } from "lucide-react";
import { flattenFolders } from "../drag-move";
import type { Folder as FolderNode } from "../types";
import "./quick-classify.css";

interface Props {
  folders: FolderNode[];
  itemCount: number;
  profileId: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (ids: string[]) => Promise<string[]>;
}

function readIds(key: string, limit = 6): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(0, limit) : [];
  } catch {
    return [];
  }
}

export function QuickClassifyDialog({ folders, itemCount, profileId, busy, error, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [checked, setChecked] = useState<string[]>([]);
  const key = "raven-recent-folders:" + profileId;
  const [recent] = useState(() => readIds(key));
  const pinKey = "raven-pinned-folders:" + profileId;
  const [pins, setPins] = useState(() => readIds(pinKey, Infinity));
  const rows = useMemo(() => {
    const all = flattenFolders(folders);
    const byId = new Map(all.map(row => [row.folder.id, row]));
    const priority = new Set([...pins, ...recent]);
    const first = [...priority].flatMap(id => byId.get(id) ?? []);
    return [...first, ...all.filter(row => !priority.has(row.folder.id))].map(row => ({
      ...row, token: row.path.normalize("NFKC").toLowerCase(),
    }));
  }, [folders, pins, recent]);
  const matches = useMemo(() => {
    const terms = query.normalize("NFKC").trim().toLowerCase().split(/\s+/);
    return terms[0] ? rows.filter(row => terms.every(term => row.token.includes(term))) : rows;
  }, [query, rows]);
  const visible = matches.slice(0, 200);
  const groupFor = (id: string) => query.trim() ? "搜索结果" : pins.includes(id) ? "固定文件夹" : recent.includes(id) ? "最近使用" : "全部文件夹";
  const current = visible[cursor]?.folder.id;

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    search.current?.focus();
    return () => node.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector(".is-current")?.scrollIntoView({ block: "nearest" });
  }, [cursor, query]);

  function toggle(id: string) {
    setChecked(prev => prev.includes(id) ? prev.filter(value => value !== id) : [...prev, id]);
    search.current?.focus();
  }

  async function apply() {
    const ids = checked.length ? checked : current ? [current] : [];
    if (busy || !ids.length) return;
    const done = await onConfirm(ids);
    setChecked(ids.filter(id => !done.includes(id)));
    try {
      localStorage.setItem(key, JSON.stringify([...new Set([...done, ...recent])].slice(0, 6)));
    } catch { /* Storage can be unavailable in private browsing. */ }
  }

  return (
    <dialog ref={dialog} className="quick-classify" aria-label="快速分类" aria-busy={busy}
      onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}
      onClick={event => { if (event.target === event.currentTarget && !busy) onCancel(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || busy) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          search.current?.focus();
          if (visible.length) setCursor((cursor + (event.key === "ArrowDown" ? 1 : -1) + visible.length) % visible.length);
        } else if (event.key === "Enter" && event.target === search.current) {
          event.preventDefault();
          if (event.repeat) return;
          if (event.ctrlKey || event.metaKey) { if (current) toggle(current); }
          else void apply();
        }
      }}>
      <header>
        <button className="move-target-close" disabled={busy} onClick={onCancel} aria-label="返回"><ArrowLeft size={16} /></button>
        <input ref={search} placeholder="搜索文件夹…" aria-label="搜索分类文件夹" value={query} readOnly={busy}
          onChange={event => { setQuery(event.target.value); setCursor(0); }} />
        <small>{itemCount} 项 · 保留原分类</small>
      </header>
      <div className="qc-list">
        {visible.map(({ folder, path }, index) => {
          const picked = checked.includes(folder.id);
          const group = groupFor(folder.id);
          const pinned = pins.includes(folder.id);
          return <div key={folder.id}>
            {(index === 0 || groupFor(visible[index - 1].folder.id) !== group) && <small>{group}</small>}
            <div className="qc-entry">
              <button className={index === cursor ? "is-current" : ""} aria-pressed={picked} disabled={busy}
                onClick={() => { setCursor(index); toggle(folder.id); }}>
                <Folder size={16} /><span>{folder.name}<small title={path}>{path}</small></span>
                {picked ? <Check size={16} /> : index === cursor && !checked.length && <kbd>Enter</kbd>}
              </button>
              <button className="qc-pin" disabled={busy} aria-label={(pinned ? "取消固定 " : "固定 ") + folder.name}
                title={pinned ? "取消固定" : "固定文件夹"} onClick={() => {
                  const next = pinned ? pins.filter(id => id !== folder.id) : [folder.id, ...pins];
                  setPins(next);
                  setCursor(0);
                  search.current?.focus();
                  try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch { /* Keep session pins. */ }
                }}><Pin size={14} fill={pinned ? "currentColor" : "none"} /></button>
            </div>
          </div>;
        })}
        {!visible.length && <p className="move-target-empty">{query ? "没有匹配的文件夹" : "暂无可选文件夹"}</p>}
        {matches.length > 200 && <p className="move-target-empty">仅显示前 200 项，请搜索缩小范围</p>}
      </div>
      {error && <div className="inspector-inline-error" role="alert">{error}</div>}
      <footer>
        <span><kbd>↑</kbd> <kbd>↓</kbd> 移动</span>
        <span><kbd>Ctrl</kbd> <kbd>↵</kbd> 多选</span>
        <span><kbd>Enter</kbd> 添加</span>
        <span><kbd>Esc</kbd> 关闭</span>
        <button disabled={busy || (!checked.length && !current)} onClick={() => void apply()}>
          {busy ? "添加中…" : checked.length ? `添加到 ${checked.length} 个文件夹` : "添加"}
        </button>
      </footer>
    </dialog>
  );
}
