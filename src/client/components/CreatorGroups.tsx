import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { sortLabels, type CreatorOrder, type SortField } from "../creator-order";
import { ArrowDown, ArrowUp, ArrowDownWideNarrow, ArrowUpNarrowWide, Check, Plus, Settings, X } from "lucide-react";
import type { MediaAccess } from "../types";
import type { CreatorDirectory } from "../../server/vault/index";
import { creatorAction } from "../menu-actions";
import { getUiZoomFactor } from "../ui-preferences";
import { pastelIndex } from "../creator-initial";
import "./creator-groups.css";
import { GroupWorkbench } from "./GroupWorkbench";

type Group = CreatorDirectory["groups"][number];
type Person = CreatorDirectory["creators"][number];
export type GroupFilter = { ids: string[]; match: "all" | "any"; ungrouped: boolean };
type Common = { profileId: string; groups: Group[]; refresh: () => void };
type Sidebar = Common & {
  people: Person[];
  filter: GroupFilter;
  change: (value: GroupFilter) => void;
  count: number;
  context?: (group: Group, x: number, y: number) => void;
  mediaAccess: MediaAccess | null;
  deleted: (id: string) => void;
};

function GroupPanel({ anchor, close, children, side, sort }: {
  sort?: boolean;
  anchor: RefObject<HTMLElement | null>; close: () => void; children: React.ReactNode; side: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = anchor.current!;
    const box = panel.current!;
    const origin = side ? target.closest(".cg-bar") ?? target : target;
    function place() {
      const zoom = getUiZoomFactor();
      const rect = origin.getBoundingClientRect();
      box.style.maxWidth = (innerWidth - 16) / zoom + "px";
      box.style.maxHeight = Math.min(380, (innerHeight - 16) / zoom) + "px";
      const { width, height } = box.getBoundingClientRect();
      const right = side && rect.right + width + 16 <= innerWidth;
      const x = right ? rect.right + 12 : rect.left;
      const y = right ? rect.top : rect.bottom + 4;
      box.style.left = Math.max(8, Math.min(x, innerWidth - width - 8)) / zoom + "px";
      box.style.top = Math.max(8, Math.min(y, innerHeight - height - 8)) / zoom + "px";
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(box);
    observer.observe(origin);
    observer.observe(document.documentElement);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, side]);
  useLayoutEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !anchor.current?.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      anchor.current?.querySelector("button")?.focus({ preventScroll: true });
      close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, close]);
  return createPortal(<div ref={panel} className={sort ? "cg cg-panel creator-sort" : "cg cg-panel"} role="dialog" aria-label={sort ? "创作者排序" : side ? "筛选分组" : "设置所属分组"}>
    {children}
  </div>, document.body);
}

function GroupPicker({ profileId, groups, refresh, selected, toggle, memberId, sidebar, manage, busy }: Common & {
  selected: string[]; toggle: (id: string, checked: boolean) => void; memberId?: string;
  sidebar?: Sidebar; manage?: () => void; busy?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const name = query.trim();
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const person of sidebar?.people ?? []) {
      for (const id of person.groups.length ? person.groups : [""]) result.set(id, (result.get(id) ?? 0) + 1);
    }
    return result;
  }, [sidebar?.people]);
  async function create() {
    if (!name || saving || busy) return;
    setSaving(true);
    try {
      await creatorAction(profileId, "createGroup", { name, memberId });
      setQuery("");
      setError("");
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
    } finally { setSaving(false); }
  }
  const visible = groups.filter(g => g.name.toLowerCase().includes(name.toLowerCase()));
  return <>
    <form onSubmit={e => { e.preventDefault(); void create(); }}>
      <input autoFocus maxLength={200} placeholder="搜索或新建分组…" aria-label="搜索或新建分组" value={query}
        onChange={e => { setQuery(e.target.value); setError(""); }}/>
      <button disabled={!name || saving || busy} title="新建分组" aria-label="新建分组"><Plus size={15}/></button>
    </form>
    {error && <div role="alert">{error}</div>}
    {sidebar && <div className="cg-quick">
      <button aria-pressed={!selected.length && !sidebar.filter.ungrouped} onClick={() => sidebar.change({...sidebar.filter, ids: [], ungrouped: false})}>全部 ({sidebar.people.length})</button>
      <button aria-pressed={sidebar.filter.ungrouped} onClick={() => sidebar.change({...sidebar.filter, ids: [], ungrouped: true})}>未分组 ({counts.get("") ?? 0})</button>
    </div>}
    <div className="cg-options">
      {visible.map(g => <label key={g.id} title={g.name} onContextMenu={sidebar?.context ? e => {
        e.preventDefault(); sidebar.context?.(g, e.clientX, e.clientY);
      } : undefined}>
        <input type="checkbox" disabled={busy || saving} checked={selected.includes(g.id)} onChange={e => toggle(g.id, e.target.checked)}/>
        <i data-tone={g.tone ?? pastelIndex(g.id)}/><span>{g.name}</span>{sidebar && <small>{counts.get(g.id) ?? 0}</small>}
      </label>)}
      {!visible.length && <p>{name ? "按回车新建分组" : "输入名称新建分组"}</p>}
    </div>
    {sidebar && <footer>
      {(["all", "any"] as const).map(mode => <button key={mode} disabled={selected.length < 2}
        aria-pressed={selected.length >= 2 && sidebar.filter.match === mode}
        onClick={() => sidebar.change({...sidebar.filter, match: mode})}>{mode === "all" ? "全部满足" : "任一满足"}</button>)}
      <button onClick={manage}>管理分组 ↗</button>
    </footer>}
  </>;
}

type SortProps = { order: CreatorOrder; onOrder: (patch: Partial<CreatorOrder>) => void };

function CreatorSortMenu({ order, onOrder }: SortProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const Icon = order.descending ? ArrowDownWideNarrow : ArrowUpNarrowWide;
  const title = "创作者排序 · " + sortLabels[order.field] + (order.descending ? "降序" : "升序");
  return <div ref={anchor} className="creator-sort-anchor">
    <button type="button" className="cg-manage" aria-label="创作者排序" title={title}
      aria-expanded={open} onClick={() => setOpen(!open)}><Icon size={17}/></button>
    {open && <GroupPanel anchor={anchor} close={() => setOpen(false)} side={false} sort>
      {(Object.keys(sortLabels) as SortField[]).map(field =>
        <button key={field} aria-pressed={order.field === field}
          onClick={() => { if (order.field !== field) onOrder({ field, descending: field !== "name" }); }}>
          <Check size={15} visibility={order.field === field ? "visible" : "hidden"}/>{sortLabels[field]}
        </button>)}
      <hr/>
      <button aria-pressed={!order.descending} onClick={() => onOrder({ descending: false })}><ArrowUp size={15}/>升序</button>
      <button aria-pressed={order.descending} onClick={() => onOrder({ descending: true })}><ArrowDown size={15}/>降序</button>
      <hr/>
      <label><input type="checkbox" checked={order.favorites} onChange={e => onOrder({ favorites: e.target.checked })}/>收藏优先</label>
      <label><input type="checkbox" checked={order.subscriptions} onChange={e => onOrder({ subscriptions: e.target.checked })}/>订阅优先</label>
    </GroupPanel>}
  </div>;
}

export function CreatorGroupBar(props: Sidebar & SortProps) {
  const { groups, filter, change, count } = props;
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const names = filter.ids.map(id => groups.find(g => g.id === id)?.name).filter(Boolean);
  const label = filter.ungrouped ? "未分组" : names.join(" + ") || "全部分组";
  const active = filter.ungrouped || !!names.length;
  const formattedCount = count.toLocaleString("zh-CN");
  function manage() { setOpen(false); setManaging(true); }
  return <div className="cg cg-bar">
    <div ref={anchor} className="cg-pill" data-active={active}>
      <button className="cg-trigger" aria-expanded={open} aria-label={label + "，" + formattedCount + " 位创作者"}
        title={label} onClick={() => setOpen(!open)}>
        <span className="cg-caption">{label}</span>
      </button>
      <span className="cg-info">
        <small>{formattedCount}</small>
        {active && <button className="cg-clear" aria-label="清空分组筛选" onClick={() => {
          change({...filter, ids: [], ungrouped: false});
          anchor.current?.querySelector("button")?.focus({ preventScroll: true });
        }}><X size={13}/></button>}
      </span>
    </div>
    <CreatorSortMenu order={props.order} onOrder={props.onOrder}/>
    <button className="cg-manage" title="管理分组与批量整理" aria-label="管理分组与批量整理" onClick={manage}><Settings size={19}/></button>
    {open && <GroupPanel anchor={anchor} close={() => setOpen(false)} side>
      <GroupPicker {...props} sidebar={{...props, context: (g,x,y) => { setOpen(false); props.context?.(g,x,y); }}}
        selected={filter.ids} manage={manage} toggle={(id, checked) => change({...filter, ungrouped: false,
          ids: checked ? [...filter.ids, id] : filter.ids.filter(item => item !== id)})}/>
    </GroupPanel>}
    {managing && <GroupWorkbench {...props} close={() => setManaging(false)}/>}
  </div>;
}

export function CreatorMemberships({ person, ...props }: Common & { person: Person }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function toggle(groupId: string, member: boolean) {
    setBusy(true);
    setError("");
    try {
      await creatorAction(props.profileId, "group", { id: person.id, groupId, member });
      props.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "修改失败");
    } finally { setBusy(false); }
  }
  return <div className="cg cg-members">
    <div className="cg-chips">
      {!person.groups.length && <small>未分组</small>}
      {props.groups.filter(g => person.groups.includes(g.id)).map(g =>
        <span className="cg-chip" key={g.id} title={g.name}>
          <span>{g.name}</span>
          <button disabled={busy} title={"移出 " + g.name} aria-label={"移出 " + g.name} onClick={() => void toggle(g.id, false)}><X size={12}/></button>
        </span>)}
    </div>
    <div ref={anchor}><button aria-expanded={open} aria-label="设置所属分组" title="设置所属分组" onClick={() => setOpen(!open)}><Plus size={14}/></button></div>
    {open && <GroupPanel anchor={anchor} close={() => setOpen(false)} side={false}>
      <GroupPicker {...props} memberId={person.id} selected={person.groups} toggle={toggle} busy={busy}/>
      {error && <div role="alert">{error}</div>}
    </GroupPanel>}
    {!open && error && <span role="alert">{error}</span>}
  </div>;
}
