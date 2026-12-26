import { useEffect, useRef, useState } from "react";
import { Images, FolderOpen, Plus, Link2, FileText } from "lucide-react";
import { collectFromFileList } from "../import/collector";
import type { CollectWarning, ImportEntry } from "../import/types";

interface ImportButtonProps {
  onCollect: (kind: "note" | "links" | "txt" | "url") => void;
  onImport: (entries: ImportEntry[], warnings: CollectWarning[]) => void;
  disabled: boolean;
}

function useImportPicker(onImport: ImportButtonProps["onImport"]) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const handleFiles = (files: FileList): void => {
    const { entries, warnings } = collectFromFileList(files);
    if (entries.length > 0) onImport(entries, warnings);
  };

  const inputs = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => { if (e.target.files?.length) handleFiles(e.target.files); e.target.value = ""; }}
      />
      <input
        ref={(element) => { folderInputRef.current = element; element?.setAttribute("webkitdirectory", ""); }}
        type="file"
        hidden
        onChange={(e) => { if (e.target.files?.length) handleFiles(e.target.files); e.target.value = ""; }}
      />
    </>
  );
  return { inputs, fileInputRef, folderInputRef };
}

export function FirstImport({ onImport, disabled }: Pick<ImportButtonProps, "onImport" | "disabled">) {
  const { inputs, fileInputRef, folderInputRef } = useImportPicker(onImport);
  return (
    <div className="first-import">
      <Images size={36} strokeWidth={1.5} aria-hidden="true" />
      <h2>导入第一批素材</h2>
      <p className="first-desktop">选择文件或文件夹，也可以直接拖入</p>
      <p className="first-compact">从设备中选择要导入的文件</p>
      <div className="first-actions">
        <button type="button" disabled={disabled} onClick={() => fileInputRef.current?.click()}><Plus size={16} />选择文件</button>
        <button className="first-desktop" type="button" disabled={disabled} onClick={() => folderInputRef.current?.click()}><FolderOpen size={16} />文件夹</button>
      </div>
      {inputs}
    </div>
  );
}

/** Toolbar "+ 导入 ▾" menu: choose files or choose folder. Admin-only entry. */
export function ImportButton({ onImport, onCollect, disabled }: ImportButtonProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const { inputs, fileInputRef, folderInputRef } = useImportPicker(onImport);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("click", close);
    const escape = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("click", close); window.removeEventListener("keydown", escape); };
  }, [open]);

  return (
    <div className="import-button" ref={rootRef}>
      <button
        type="button"
        className="import-button-main"
        disabled={disabled}
        aria-label="导入"
        title="导入到当前文件夹。Eagle 关闭时也可使用。"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Plus size={16} strokeWidth={2.1} />
      </button>
      {open && (
        <div className="import-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onCollect("note"); }}><FileText size={14} />新建笔记</button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onCollect("links"); }}><Link2 size={14} />收藏链接 / 批量导入</button>
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); fileInputRef.current?.click(); }}
          >
            <Plus size={14} />
            <span>选择文件</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); folderInputRef.current?.click(); }}
          >
            <FolderOpen size={14} />
            <span>选择文件夹</span>
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onCollect("txt"); }}><FileText size={14} />查看文本笔记</button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onCollect("url"); }}><Link2 size={14} />查看网页和视频书签</button>
        </div>
      )}
      {inputs}
    </div>
  );
}
