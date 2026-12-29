import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, LayoutGrid, List, ListChecks, Minus, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import type { CreatorDirectory, CreatorPreview } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { api } from "../api";
import { creatorAction } from "../menu-actions";
import { creatorInitial, pastelIndex } from "../creator-initial";
import { creatorAvatarUrl, mediaUrl } from "../media";
import { getUiZoomFactor } from "../ui-preferences";
import { markImageLoaded, onFadeImageLoad } from "../motion";
import "./group-workbench.css";

type Person = CreatorDirectory["creators"][number];
type Group = CreatorDirectory["groups"][number];
type Props = {
  people: Person[];
  groups: Group[];
  mediaAccess: MediaAccess | null;
  profileId: string;
  refresh: () => void;
  context?: (group: Group, x: number, y: number) => void;
  deleted: (id: string) => void;
  close: () => void;
};
type Delta = [group: string, people: string[]][];
type Toast = { message: string; undo?: { groups: Delta; member: boolean } };
type Popup = { anchor: HTMLElement; kind: "add" | "remove" | "selection" | "person"; personId?: string };
const tones = ["主题", "天空", "橙色", "紫色", "金色", "红色", "粉色", "绿色"];
const byName = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const toneOf = (group: Group) => group.tone ?? pastelIndex(group.id);

function memberCounts(people: Person[]) {
  const counts = new Map<string, number>();
  for (const p of people) {
    for (const id of p.groups.length ? p.groups : [""]) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function WorkbenchPopup({ popup, close, children }: { popup: Popup; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const { anchor, kind } = popup;
    function place() {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = box.getBoundingClientRect();
      const zoom = getUiZoomFactor();
      const top = kind === "add" || kind === "remove" || rect.bottom + height + 10 > innerHeight
        ? rect.top - height - 7 : rect.bottom + 7;
      box.style.left = Math.max(6, Math.min(innerWidth - width - 6, rect.left + (rect.width - width) / 2)) / zoom + "px";
      box.style.top = Math.max(6, Math.min(innerHeight - height - 6, top)) / zoom + "px";
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(box);
    observer.observe(anchor);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, [popup]);
  useEffect(() => {
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !ref.current?.contains(e.target) && !popup.anchor.contains(e.target)) close();
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        popup.anchor.focus({ preventScroll: true });
        close();
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [popup, close]);
  return <div ref={ref} className="cg-panel gw-popup" role="dialog" aria-label="分组选项">{children}</div>;
}

function ArtistCard({ person, previews, groups, access, selected, compact, pick, startDrag, endDrag, edit, remove }: {
  person: Person; previews?: CreatorPreview[]; groups: Map<string, Group>; access: MediaAccess | null; selected: boolean; compact: boolean;
  pick: (shift: boolean) => void; startDrag: (e: DragEvent) => void; endDrag: () => void;
  edit: (event: MouseEvent<HTMLButtonElement>) => void; remove: (id: string) => void;
}) {
  const tags = person.groups.flatMap(id => groups.get(id) ?? []);
  return <article className="gw-card" data-selected={selected} draggable
    onDragStart={startDrag} onDragEnd={endDrag} onClick={e => pick(e.shiftKey)}>
    {!compact && <div className="gw-art">
      {[0,1,2].map(i => {
        const art = previews?.[i];
        return <div key={art?.id ?? i}>{art && <img ref={el => { if (el?.complete && el.naturalWidth > 0) markImageLoaded(el); }} data-fade-img="" onLoad={onFadeImageLoad} alt="" loading="lazy" draggable={false}
          src={mediaUrl(art.id, art.modificationTime, "thumbnail", access, Date.now(), "compact")}
          onError={e => { e.currentTarget.hidden = true; }}/>}</div>;
      })}
    </div>}
    <button className="gw-check" aria-label={"选择 " + person.name} aria-pressed={selected}>
      {selected && <Check size={14} strokeWidth={3}/>}
    </button>
    <div className="gw-identity">
      <span className="gw-avatar">{creatorInitial(person.name)}
        {person.avatar && <img ref={el => { if (el?.complete && el.naturalWidth > 0) markImageLoaded(el); }} data-fade-img="" onLoad={onFadeImageLoad} alt="" draggable={false} src={creatorAvatarUrl(person.avatar, access)}
          onError={e => { e.currentTarget.hidden = true; }}/>}</span>
      <strong title={person.name}>{person.name}</strong><small>{person.count.toLocaleString()} 件</small>
    </div>
    <div className="gw-tags" onClick={e => { if (e.target !== e.currentTarget) e.stopPropagation(); }}>
      {!tags.length && <span className="gw-tag" data-tone="4">未分组</span>}
      {tags.slice(0,3).map(g => <span className="gw-tag" key={g.id} data-tone={toneOf(g)} title={g.name}>
        <span>{g.name}</span><button aria-label={"移出 " + g.name} onClick={() => remove(g.id)}><X size={11}/></button>
      </span>)}
      {tags.length > 3 && <button title={tags.slice(3).map(g => g.name).join("、")} onClick={edit}>+{tags.length - 3}</button>}
      <button onClick={edit} aria-label={"设置 " + person.name + " 的分组"}>+ 分组</button>
    </div>
  </article>;
}

export function GroupWorkbench({ people, groups, profileId, mediaAccess, refresh, deleted, close, context }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const badge = useRef<HTMLDivElement>(null);
  const drag = useRef<Person[]>([]);
  const last = useRef<string | null>(null);
  const [width, setWidth] = useState(0);
  const [scope, setScope] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("count");
  const [compact, setCompact] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [over, setOver] = useState("");
  const [popup, setPopup] = useState<Popup>();
  const [search, setSearch] = useState("");
  const [checked, setChecked] = useState(new Set<string>());
  const [editing, setEditing] = useState<{id?: string; name: string; tone: number}>();
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>();
  const undo = toast?.undo;
  const [error, setError] = useState("");
  const [previewsById, setPreviewsById] = useState<Record<string, CreatorPreview[]>>({});
  const resolvedPreviewIdsRef = useRef<Set<string>>(new Set());
  const inFlightPreviewIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    setPreviewsById({});
    resolvedPreviewIdsRef.current.clear();
    inFlightPreviewIdsRef.current.clear();
  }, [profileId]);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(scroll.current!);
    return () => { observer.disconnect(); modal.close(); };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const counts = useMemo(() => memberCounts(people), [people]);
  const index = useMemo(() => new Map(groups.map(g => [g.id, g])), [groups]);
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    return people.filter(p => (scope === null || (scope ? p.groups.includes(scope) : !p.groups.length))
      && (!term || [p.name, ...p.aliases].some(s => s.toLowerCase().includes(term))))
      .sort((a,b) => (sort === "updated" ? b.updated - a.updated : sort === "count" ? b.count - a.count : 0)
        || byName.compare(a.name,b.name));
  }, [scope, people, query, sort]);
  const chosen = useMemo(() => visible.filter(p => selected.has(p.id)), [visible, selected]);
  const contained = useMemo(() => memberCounts(chosen), [chosen]);
  const columns = compact ? 1 : Math.max(1, Math.min(3, Math.floor((width + 12) / 228)));
  const rowHeight = compact ? 58 : Math.ceil(((width - 12 * (columns - 1)) / columns - 34) / 3) + 106;
  const rows = useVirtualizer({ count: Math.ceil(visible.length / columns), getScrollElement: () => scroll.current,
    estimateSize: () => rowHeight, overscan: 2 });
  const virtualRows = rows.getVirtualItems();
  const visiblePreviewIdsKey = compact
    ? ""
    : virtualRows
        .flatMap(row => visible.slice(row.index * columns, (row.index + 1) * columns))
        .filter(person => person.count > 0)
        .map(person => person.id)
        .join(",");
  useEffect(() => {
    if (compact || !visiblePreviewIdsKey) return;
    const resolved = resolvedPreviewIdsRef.current;
    const inFlight = inFlightPreviewIdsRef.current;
    const missing = visiblePreviewIdsKey
      .split(",")
      .filter(id => id && !resolved.has(id) && !inFlight.has(id))
      .slice(0, 60);
    if (!missing.length) return;
    let started: string[] = [];
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      started = missing.filter(id => !resolved.has(id) && !inFlight.has(id));
      if (!started.length) return;
      for (const id of started) inFlight.add(id);
      void api<{ previews: Record<string, CreatorPreview[]> }>("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        signal: controller.signal,
        body: JSON.stringify({ profileId, action: "previews", ids: started }),
      })
        .then(res => {
          if (controller.signal.aborted) return;
          for (const id of started) {
            inFlight.delete(id);
            resolved.add(id);
          }
          setPreviewsById(prev => ({ ...prev, ...res.previews }));
        })
        .catch(() => {
          for (const id of started) inFlight.delete(id);
        });
    }, 40);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      for (const id of started) inFlight.delete(id);
    };
  }, [profileId, compact, visiblePreviewIdsKey]);
  useLayoutEffect(() => { rows.measure(); }, [rows, rowHeight]);
  useLayoutEffect(() => { scroll.current?.scrollTo(0,0); last.current = null; }, [scope, query, sort, compact]);
  const current = popup?.personId ? visible.find(p => p.id === popup.personId) : undefined;
  useEffect(() => {
    if (popup?.kind === "person" && (!current || !popup.anchor.isConnected)) setPopup(undefined);
  }, [popup, current, columns]);
  function cancel() { setSelected(new Set()); last.current = null; setPopup(undefined); }
  function browse(id: string | null) { setScope(id); cancel(); }
  function show(event: MouseEvent<HTMLButtonElement>, kind: Popup["kind"], person?: Person) {
    const anchor = event.currentTarget;
    setPopup(popup?.anchor === anchor ? undefined : { anchor, kind, personId: person?.id });
    setSearch("");
    setChecked(new Set());
  }
  function pick(p: Person, i: number, shift: boolean) {
    const next = new Set(selected);
    const from = shift ? visible.findIndex(item => item.id === last.current) : -1;
    if (from >= 0) for (const item of visible.slice(Math.min(from,i),Math.max(from,i)+1)) next.add(item.id);
    else if (next.has(p.id)) next.delete(p.id);
    else next.add(p.id);
    last.current = p.id;
    setSelected(next);
  }
  function startDrag(event: DragEvent, person: Person) {
    drag.current = selected.has(person.id) ? chosen : [person];
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", "拖动 " + drag.current.length + " 位画师");
    badge.current!.textContent = "拖动 " + drag.current.length + " 位画师";
    event.dataTransfer.setDragImage(badge.current!, 14, 14);
  }
  function endDrag() { setOver(""); drag.current = []; }
  async function save(action: string, payload: Record<string, unknown>, success: (id: string) => void) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { id } = await creatorAction(profileId, action, payload);
      success(id);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "修改分组失败");
      refresh();
    } finally { setBusy(false); }
  }
  function apply(targets: Person[], ids: string[], member: boolean, batch = true) {
    const changes: Delta = [];
    for (const id of ids) {
      const diff = targets.filter(p => p.groups.includes(id) !== member).map(p => p.id);
      if (diff.length) changes.push([id, diff]);
    }
    if (!changes.length) { setPopup(undefined); setToast({ message: "分组无需变更" }); return; }
    const names = changes.map(([id]) => "「" + index.get(id)?.name + "」").join("");
    const affected = new Set(changes.flatMap(([,people]) => people)).size;
    void save("editMemberships", { groups: changes, member }, () => {
      if (batch) cancel();
      else if (scope !== null && (!scope || ids.includes(scope))) {
        setPopup(undefined);
        setSelected(prev => {
          const next = new Set(prev);
          for (const p of targets) next.delete(p.id);
          return next;
        });
      }
      setToast({ message: "已将 " + affected + " 位画师" + (member ? "加入" : "移出") + names,
        undo: { groups: changes, member: !member } });
    });
  }
  function removeGroup(g: Group) {
    if (!window.confirm("删除分组「" + g.name + "」？只解除分组关联，保留所有画师和作品。")) return;
    void save("deleteGroup", { id: g.id }, () => {
      if (scope === g.id) browse(null);
      if (editing?.id === g.id) setEditing(undefined);
      deleted(g.id);
      setToast({message: "已删除分组「" + g.name + "」"});
    });
  }
  function bulk(mode: "loaded" | "invert" | "ungrouped") {
    const loaded = virtualRows.flatMap(row => visible.slice(row.index * columns, (row.index + 1) * columns));
    const targets = mode === "loaded" ? loaded : visible.filter(p => mode === "invert" ? !selected.has(p.id) : !p.groups.length);
    setSelected(new Set(targets.map(p => p.id)));
    last.current = null;
    setPopup(undefined);
  }
  const options = groups.filter(g => (popup?.kind !== "remove" || contained.has(g.id))
    && g.name.toLowerCase().includes(search.trim().toLowerCase()));
  return createPortal(<dialog ref={dialog} className="cg gw" aria-label="创作者分组工作台" onCancel={close}>
    <header><h2>创作者分组工作台</h2><span>支持多分组与拖拽归类</span>
      <button aria-label="关闭工作台" onClick={close}><X size={17}/></button></header>
    <div className="gw-body">
      <aside>
        <button className="gw-new" onClick={() => setEditing({name:"", tone: groups.length % tones.length})}><Plus size={16}/>新建分组</button>
        {editing && <form className="gw-editor" onSubmit={e => {
          e.preventDefault();
          if (editing.name.trim()) void save(editing.id ? "renameGroup" : "createGroup", {...editing, name:editing.name.trim()}, () => setEditing(undefined));
        }}>
          <input autoFocus maxLength={200} aria-label="分组名称" placeholder="分组名称" value={editing.name}
            onChange={e => setEditing({...editing, name:e.target.value})}/>
          <div>{tones.map((name,tone) => <button key={name} type="button" title={name} aria-label={name}
            aria-pressed={editing.tone === tone} onClick={() => setEditing({...editing,tone})}><i data-tone={tone}/></button>)}</div>
          <button type="button" onClick={() => setEditing(undefined)}>取消</button>
          <button className="gw-primary" disabled={busy || !editing.name.trim()}>保存</button>
        </form>}
        <h3>智能分组</h3>
        <button className="gw-scope" aria-pressed={scope === null} onClick={() => browse(null)}>全部创作者<small>{people.length.toLocaleString()}</small></button>
        <button className="gw-scope" aria-pressed={scope === ""} onClick={() => browse("")}>未分组<small className="gw-pending">{counts.get("") ?? 0}</small></button>
        <h3>自定义分组 ({groups.length})</h3>
        <div className="gw-groups">
          {groups.map(g => <div key={g.id} className="gw-target" data-over={over === g.id} data-active={scope === g.id}
            onContextMenu={e => { e.preventDefault(); close(); context?.(g,e.clientX,e.clientY); }}
            onDragOver={e => {
              if (!drag.current.length || busy) return;
              e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setOver(g.id);
            }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(""); }}
            onDrop={e => {
              if (!drag.current.length) return;
              e.preventDefault(); e.stopPropagation(); apply(drag.current,[g.id],true); endDrag();
            }}>
            <button title={g.name} onClick={() => browse(g.id)}>
              <i data-tone={toneOf(g)}/><span>{g.name}</span><small>{over === g.id ? "拖放至此加入" : counts.get(g.id) ?? 0}</small>
            </button>
            <div>
              <button title="重命名或改色" aria-label={"编辑 " + g.name} onClick={() => setEditing({id:g.id, name:g.name, tone:toneOf(g)})}><Pencil size={14}/></button>
              <button title="删除分组" aria-label={"删除 " + g.name} disabled={busy} onClick={() => removeGroup(g)}><Trash2 size={14}/></button>
            </div>
          </div>)}
        </div>
      </aside>
      <section className="gw-area">
        <div className="gw-toolbar">
          <label><Search size={15}/><input type="search" placeholder="搜索创作者名称或别名…" aria-label="搜索创作者名称或别名" value={query}
            onChange={e => { setQuery(e.target.value); cancel(); }}/></label>
          <select aria-label="排序" value={sort} onChange={e => setSort(e.target.value)}>
            <option value="count">按作品数</option><option value="updated">最近更新</option><option value="name">名称 A-Z</option>
          </select>
          <div><button title="视觉卡片网格" aria-label="视觉卡片网格" aria-pressed={!compact} onClick={() => setCompact(false)}><LayoutGrid size={15}/></button>
            <button title="紧凑列表" aria-label="紧凑列表" aria-pressed={compact} onClick={() => setCompact(true)}><List size={16}/></button></div>
          <button title="批量选择" aria-label="批量选择" onClick={e => show(e,"selection")}>
            <ListChecks className="gw-narrow" size={16}/><span>批量选择</span><ChevronDown size={13}/>
          </button>
        </div>
        <div className="gw-scroll" ref={scroll} data-compact={compact} onScroll={() => { if (popup?.kind === "person") setPopup(undefined); }}>
          {!visible.length && <p>{query ? "未找到匹配的创作者" : "暂无创作者"}</p>}
          <div style={{height:rows.getTotalSize() + (chosen.length ? 80 : 0), position:"relative"}}>
            {virtualRows.map(row => <div className="gw-row" key={row.index}
              style={{top:0, transform:`translateY(${row.start}px)`, height:rowHeight-12, gridTemplateColumns:"repeat(" + columns + ", minmax(0, 1fr))"}}>
              {visible.slice(row.index*columns,(row.index+1)*columns).map((p,i) =>
                <ArtistCard key={p.id} person={p} previews={previewsById[p.id]} groups={index} access={mediaAccess} compact={compact} selected={selected.has(p.id)}
                  pick={shift => pick(p,row.index*columns+i,shift)} startDrag={e => startDrag(e,p)} endDrag={endDrag}
                  edit={e => show(e,"person",p)} remove={id => apply([p],[id],false,false)}/>)}
            </div>)}
          </div>
        </div>
        {!!chosen.length && <div className="gw-island">
          <strong>已选 {chosen.length} 位画师</strong>
          <button aria-label="取消" title="取消" onClick={cancel}><X className="gw-narrow" size={15}/><span>取消</span></button>
          <button aria-label="加入分组" title="加入分组" className="gw-primary" disabled={busy} onClick={e => show(e,"add")}><Plus size={13}/><span>加入分组</span><ChevronDown size={13}/></button>
          <button aria-label="移出分组" title="移出分组" disabled={busy || !chosen.some(p => p.groups.length)} onClick={e => show(e,"remove")}><Minus size={13}/><span>移出分组</span><ChevronDown size={13}/></button>
          <button aria-label="清空分组" title="清空分组" disabled={busy || !chosen.some(p => p.groups.length)} onClick={() => {
            if (chosen.length < 10 || window.confirm("清空所选 " + chosen.length + " 位画师的所有分组？"))
              apply(chosen,groups.map(g => g.id),false);
          }}><span>清空分组</span><Trash2 className="gw-narrow" size={14}/></button>
        </div>}
      </section>
    </div>
    {popup && <WorkbenchPopup popup={popup} close={() => setPopup(undefined)}>
      {popup.kind === "selection" ? <>
        <button onClick={() => bulk("loaded")}>选择当前已加载</button>
        <button onClick={() => bulk("invert")}>反选</button>
        <button onClick={() => bulk("ungrouped")}>仅选未分组</button>
      </> : <>
        <form onSubmit={e => {
          e.preventDefault();
          if (!search.trim() || popup.kind === "remove") return;
          void save("createGroup", { name:search.trim(), memberId:current?.id }, id => {
            setSearch("");
            if (!current) setChecked(prev => new Set(prev).add(id));
          });
        }}>
          <input autoFocus maxLength={200} placeholder={popup.kind === "remove" ? "搜索分组…" : "搜索或新建分组…"} value={search} onChange={e => setSearch(e.target.value)}/>
          {popup.kind !== "remove" && <button aria-label="新建分组" disabled={busy || !search.trim()}><Plus size={14}/></button>}
        </form>
        <div className="cg-options">
          {options.map(g => <label key={g.id} title={g.name}>
            <input type="checkbox" disabled={busy} checked={current ? current.groups.includes(g.id) : checked.has(g.id)} onChange={e => {
              if (current) apply([current],[g.id],e.target.checked,false);
              else {
                const next = new Set(checked);
                if (e.target.checked) next.add(g.id); else next.delete(g.id);
                setChecked(next);
              }
            }}/>
            <i data-tone={toneOf(g)}/><span>{g.name}</span>
            {popup.kind === "remove" && <small>({contained.get(g.id)}/{chosen.length})</small>}
          </label>)}
          {!options.length && <p>没有匹配的分组</p>}
        </div>
        {popup.kind !== "person" && <button className="gw-primary" disabled={busy || !checked.size}
          onClick={() => apply(chosen,[...checked],popup.kind === "add")}>应用到 {chosen.length} 人</button>}
      </>}
    </WorkbenchPopup>}
    {toast && <div className="gw-toast" role="status"><span title={toast.message}>{toast.message}</span>
      {undo && <button disabled={busy} onClick={() => void save("editMemberships", undo, () => setToast({message:"已撤销"}))}>撤销</button>}
    </div>}
    {error && <div role="alert" className="gw-toast">{error}<button onClick={() => setError("")}><X size={14}/></button></div>}
    <div ref={badge} className="gw-drag" aria-hidden/>
  </dialog>, document.body);
}
