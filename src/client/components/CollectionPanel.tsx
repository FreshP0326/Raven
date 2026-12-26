import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { linkLabels, linkName, videoSource, type LinkInput } from "../../server/links";
import { noteEntry, parseLinks, type CollectionDraft, type LinkKind } from "../import/collection";
import type { ImportEntry } from "../import/types";

interface Props {
  draft: CollectionDraft;
  destination: string;
  onLinks: (links: LinkInput[]) => Promise<void>;
  onSave: (entries: ImportEntry[]) => void;
  onClose: () => void;
  onEdit: (text: string) => Promise<void>;
}

export function CollectionPanel({ draft, destination, onLinks, onSave, onClose, onEdit }: Props) {
  const note = draft.kind !== "links";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const close = () => {
    const dirty = draft.kind === "edit" ? text !== draft.text : !!(text.trim() || title.trim());
    if (!saving && (!dirty || window.confirm("放弃未保存的内容？"))) onClose();
  };
  const [text, setText] = useState(draft.text);
  const [title, setTitle] = useState("");
  const [choices, setChoices] = useState<Record<string, LinkKind | "skip">>({});
  const links = useMemo(() => note ? [] : parseLinks(text), [text, note]);
  const selected = links.flatMap(row => {
    if (row.error || !row.url) return [];
    const kind = choices[row.url.href] ?? row.kind;
    return kind === "skip" ? [] : [{ url: row.url, kind }];
  });
  const disabled = note ? !text.trim() : !selected.length || selected.length > 500;
  const submit = () => {
    if (disabled || saving) return;
    if (draft.kind === "edit" || !note) {
      setSaving(true);
      setError("");
      const request = note ? onEdit(text) : onLinks(selected.map(({ url, kind }) => ({
        url: url.href, kind, title: links.length === 1 ? title : undefined,
      })));
      void request.catch(reason => setError(reason instanceof Error ? reason.message : "保存失败"))
        .finally(() => setSaving(false));
      return;
    }
    onSave([noteEntry(title, text)]);
  };
  return <aside className="workspace-inspector" aria-label="新建收藏" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === "Escape") close();
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); submit(); }
  }}>
    <div className="lightbox-info-head">
      <strong>{draft.kind === "edit" ? "编辑笔记" : note ? "新建笔记" : "收藏链接"}</strong>
      <button type="button" aria-label="关闭收藏" onClick={close}><X size={17} /></button>
    </div>
    <div className="lightbox-info-body">
      <p>{draft.kind === "edit" ? draft.name : "存入 " + destination}</p>
      {error && <div className="inspector-inline-error" role="alert">{error}</div>}
      {draft.kind !== "edit" && (note || links.length <= 1) && <section>
        <h3>名称</h3>
        <input className="inspector-url-input" aria-label="名称" placeholder={note ? "默认使用首行" : "自动获取标题或文件名"} value={title} onChange={e => setTitle(e.target.value)} />
      </section>}
      <section>
        <h3>{note ? "正文" : "每行一个网址"}</h3>
        <textarea readOnly={saving} autoFocus className="inspector-textarea" aria-label={note ? "笔记正文" : "链接列表"} rows={note ? 14 : 5}
          value={text} onChange={e => setText(e.target.value)} placeholder={note ? "写下灵感…" : "https://…"} />
      </section>
      {links.map((row, index) => <div className="import-item" key={index}>
        <span className="import-item-name" title={row.raw}>{row.url ? (videoSource(row.url)?.site || row.url.hostname) + (row.url.pathname === "/" ? "" : " · " + (row.url.searchParams.get("v") || linkName(row.url))) : row.raw}</span>
        {row.error || !row.url ? <span className="import-warning">{row.error} · 跳过</span> :
          <select aria-label={"处理方式 " + row.raw} className="inspector-url-input"
            value={choices[row.url.href] ?? row.kind} onChange={e => {
              const value = e.target.value;
              const kind = (Object.keys(linkLabels) as LinkKind[]).find(key => key === value);
              if (kind || value === "skip") setChoices({ ...choices, [row.url.href]: kind ?? "skip" });
            }}>
            {(Object.keys(linkLabels) as LinkKind[]).filter(kind =>
              kind === "bookmark" || kind === row.kind || (kind === "file" && row.kind !== "video")
            ).map(kind => <option key={kind} value={kind}>{linkLabels[kind]}</option>)}
            <option value="skip">跳过</option>
          </select>}
      </div>)}
      {selected.length > 500 && <p role="alert">一次最多收藏 500 项</p>}
      <section className="inspector-section-head">
        <p>Ctrl + Enter</p>
        <button className="inspector-mini-save" type="button" disabled={disabled || saving} onClick={submit}>
          {saving ? "保存中…" : note ? "保存笔记" : "收藏 " + selected.length + " 项"}
        </button>
      </section>
    </div>
  </aside>;
}
