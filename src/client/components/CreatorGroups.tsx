import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Grid2X2, Plus, Settings, X } from "lucide-react";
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

function GroupPanel({ anchor, close, children, side }: {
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
  return createPortal(<div ref={panel} className="cg cg-panel" role="dialog" aria-label={side ? "筛选分组" : "设置所属分组"}>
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

export function CreatorGroupBar(props: Sidebar) {
  const { groups, filter, change, count } = props;
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const names = filter.ids.map(id => groups.find(g => g.id === id)?.name).filter(Boolean);
  const label = filter.ungrouped ? "未分组" : names.join(" + ") || "全部";
  const active = filter.ungrouped || !!names.length;
  useLayoutEffect(() => {
    const el = measure.current!;
    const resize = () => setCompact(el.scrollWidth > el.clientWidth);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [label]);
  function manage() { setOpen(false); setManaging(true); }
  return <div className="cg cg-bar">
    <div ref={anchor} className="cg-pill" data-active={active}>
      <button aria-expanded={open} aria-label={"分组: " + label} title={"分组: " + label} onClick={() => setOpen(!open)}>
        <Grid2X2 size={13}/>
        <span className="cg-caption">
          <span aria-hidden ref={measure}><span>分组: </span>{label}</span>
          <span><span>分组: </span>{compact && names.length > 1 ? names[0] : label}</span>
          {compact && names.length > 1 && <small>+{names.length - 1}</small>}
        </span>
        <ChevronDown size={13}/>
      </button>
      {active && <button className="cg-clear" aria-label="清空分组筛选" onClick={() => change({...filter, ids: [], ungrouped: false})}><X size={13}/></button>}
    </div>
    <small>{count}人</small>
    <button title="管理分组与批量整理" aria-label="管理分组与批量整理" onClick={manage}><Settings size={15}/></button>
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
