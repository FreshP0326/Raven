import { useEffect, useMemo, useRef, useState } from "react";
import { Search, Tag, X } from "lucide-react";
import { api } from "../api";
import { getTagIndex, matchTopTags } from "../tag-index";
import type { TagSummary, TagsOverviewResponse } from "../types";
import type { TagMatch } from "../../server/gallery-tag-dictionary";
import type { OnlineGallerySource } from "../../server/online-gallery";

type Result = TagMatch[] | "loading" | "failed";
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function useMatches(source: OnlineGallerySource | "dictionary", q: string): Result {
  const [result, setResult] = useState<{ key: string; rows: Result }>();
  const key = source + ":" + q;
  useEffect(() => {
    if (!q) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const rows = await api<TagMatch[]>("/api/admin/online-gallery/suggestions?" + new URLSearchParams({ source, q }), {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setResult({ key, rows });
      } catch {
        if (!controller.signal.aborted) setResult({ key, rows: "failed" });
      }
    }, source === "dictionary" ? 60 : 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, q, source]);
  return result?.key === key ? result.rows : "loading";
}

interface Props {
  source: OnlineGallerySource;
  label: string;
  fuzzy?: boolean;
  suggestions?: { online: boolean; local: boolean; dictionary: boolean };
  query: string;
  onChange: (value: string) => void;
}

export function GalleryTagInput({ source, label, query, onChange, fuzzy = false, suggestions = { online: true, local: true, dictionary: true } }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [library, setLibrary] = useState<TagSummary[] | "loading" | "failed">("loading");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState("");
  const [open, setOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    void api<TagsOverviewResponse>("/api/tags")
      .then(({ tags }) => setLibrary(tags))
      .catch(() => setLibrary("failed"));
  }, []);
  const libraryIndex = useMemo(
    () => (Array.isArray(library) ? getTagIndex(library) : null),
    [library],
  );

  const before = query.slice(0, caret).match(/[^\s,，]*$/u)?.[0] ?? "";
  const start = caret - before.length + (/^[-~]/.test(before) ? 1 : 0);
  const end = caret + (query.slice(caret).match(/^[^\s,，]*/u)?.[0].length ?? 0);
  const word = query.slice(start, end).normalize("NFKC");
  const q = Object.values(suggestions).some(Boolean) && open && !composing && word.length <= 100 && !/[:：*]/u.test(word) ? word : "";
  const dictionary = useMatches("dictionary", suggestions.dictionary ? q : "");
  const online = useMatches(source, suggestions.online ? q : "");
  const rows = useMemo(() => {
    if (!q) return [];
    const key = q.toLowerCase();
    const local: TagMatch[] = suggestions.local && libraryIndex
      ? matchTopTags(libraryIndex, q, {
          mode: fuzzy ? "includes" : "startsWith",
          limit: 10,
          sortByCount: true,
        }).map(({ tag, count }) => ({ tag, count, translation: null }))
      : [];
    const base = Array.isArray(dictionary) ? dictionary : [];
    const remote = Array.isArray(online) ? online : [];
    const translations = new Map(base.map(item => [item.tag.toLowerCase(), item.translation]));
    const merged = new Map<string, TagMatch & { origin: string }>();
    function add(items: TagMatch[], origin: string) {
      for (const item of items) {
        const id = item.tag.toLowerCase();
        if (!merged.has(id)) merged.set(id, { ...item, origin, translation: item.translation || translations.get(id) || null });
      }
    }
    add(remote.slice(0, 5), label);
    add(local.slice(0, 2), "本地");
    add(base.slice(0, 3), "BASE");
    add(remote, label);
    add(base, "BASE");
    add(local, "本地");
    return [...merged.values()].sort((a, b) => Number(b.tag.toLowerCase() === key) - Number(a.tag.toLowerCase() === key)).slice(0, 10);
  }, [q, libraryIndex, dictionary, online, label, fuzzy, suggestions.local]);
  const index = rows.findIndex(item => item.tag === active);
  function apply(tag: string) {
    const inserted = tag + (end === query.length ? " " : "");
    onChange(query.slice(0, start) + inserted + query.slice(end));
    setOpen(false);
    requestAnimationFrame(() => input.current?.setSelectionRange(start + inserted.length, start + inserted.length));
  }
  function updateCaret(element: HTMLInputElement) {
    setCaret(element.selectionStart ?? element.value.length);
    setActive("");
    setOpen(true);
  }
  const pending = (suggestions.local && library === "loading") || dictionary === "loading" || online === "loading";
  return <>
    <span className="online-gallery-query">
      <Search size={15} />
      <input ref={input} aria-label="关键词或标签" placeholder="关键词 / 标签" autoComplete="off"
        role="combobox" aria-autocomplete="list" aria-expanded={!!q}
        aria-controls={q ? "gallery-tag-list" : undefined}
        aria-activedescendant={q && index >= 0 ? "gallery-tag-" + index : undefined}
        value={query}
        onChange={e => { onChange(e.target.value); updateCaret(e.target); }}
        onClick={e => updateCaret(e.currentTarget)}
        onFocus={e => updateCaret(e.target)}
        onBlur={() => setOpen(false)}
        onSelect={e => setCaret(e.currentTarget.selectionStart ?? query.length)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={e => { setComposing(false); updateCaret(e.currentTarget); }}
        onKeyDown={e => {
          if (composing || e.nativeEvent.isComposing) { if (e.key === "Enter") e.preventDefault(); e.stopPropagation(); return; }
          if (!q) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          } else if (rows.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            const next = index >= 0 ? (index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length : e.key === "ArrowDown" ? 0 : rows.length - 1;
            setActive(rows[next].tag);
            document.getElementById("gallery-tag-" + next)?.scrollIntoView?.({ block: "nearest" });
          } else if (rows.length && ((e.key === "Enter" && index >= 0) || e.key === "Tab") && !e.shiftKey) {
            e.preventDefault();
            apply(rows[Math.max(0, index)].tag);
          } else if (e.key === "Enter") setOpen(false);
        }}
      />
    </span>
    {q && <div className="online-tag-suggestions" onMouseDown={e => e.preventDefault()}>
      <div className="online-tag-suggestions-head">
        <strong>标签补全</strong><code>{q}</code><span>{rows.length} 个建议</span>
        <small>↑ ↓ 选择 · Enter 搜索或确认 · Tab 补全 · Esc 关闭</small>
        <button type="button" aria-label="关闭标签补全" onClick={() => setOpen(false)}><X size={14} /></button>
      </div>
      <div role="listbox" id="gallery-tag-list" aria-label="标签补全建议">
        {rows.map((item, i) => <button key={item.tag} id={"gallery-tag-" + i} type="button" tabIndex={-1}
          role="option" aria-selected={i === index} className={i === index ? "is-active" : ""}
          onMouseMove={() => setActive(item.tag)} onClick={() => apply(item.tag)}>
          <Tag size={14} aria-hidden="true" />
          <span className="online-tag-suggestion-name" title={item.tag}>{item.tag}</span>
          <span className="online-tag-suggestion-value" title={item.translation ?? ""}>{item.translation || "未汉化"}</span>
          <span className="online-tag-suggestion-count" title={item.count?.toLocaleString()}>{item.count === null ? "" : compact.format(item.count)}</span>
          <small className="online-tag-suggestion-source">{item.origin}{item.translation && <b> ZH</b>}</small>
        </button>)}
      </div>
      {!rows.length && <div className="online-tag-status">{pending ? "查询中…" : "暂无建议"}</div>}
      <div className="online-tag-status" role="status">
        {suggestions.local && <span>本地 {library === "loading" ? "加载中" : library === "failed" ? "不可用" : "就绪"}</span>}
        {suggestions.dictionary && <span title="ffdkj · Danbooru 中英标签词典">中文词典 {dictionary === "loading" ? "加载中" : dictionary === "failed" ? "不可用" : "已加载"}</span>}
        {suggestions.online && <span>{label} {online === "loading" ? "查询中" : online === "failed" ? "查询失败" : "已查询"}</span>}
      </div>
    </div>}
  </>;
}
