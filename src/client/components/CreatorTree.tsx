import type { CreatorDirectory } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { creatorAvatarKey, creatorAvatarUrl } from "../media";
import { memo, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState, type Ref } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { movePin, orderCreators, sortLabels, useCreatorOrder, type SortStats } from "../creator-order";
import { formatDate } from "../format";
import { GripVertical, Pin, Clock, Inbox, Images, Plus, Rss, Search, Star, RefreshCw, UserRoundX, X } from "lucide-react";
import { useCreatorPreview } from "./CreatorPreview";
import { api } from "../api";
import { scopes, type CreatorSelection } from "../creator-selection";

import { useAvatarSync } from "../useAvatarSync";
import { creatorInitial, pastelIndex } from "../creator-initial";
import { navigationKey } from "../navigation-key";
import { markImageLoaded, onFadeImageLoad } from "../motion";
import { CreatorGroupBar, type GroupFilter } from "./CreatorGroups";
import "./creator-tree.css";

type Directory = CreatorDirectory;
type Props = {
  profileId: string;
  mediaAccess: MediaAccess | null;
  directory?: Directory;
  directoryError: string;
  selection: CreatorSelection;
  onSelect: (selection: CreatorSelection) => void;
  preload: (id: string, signal: AbortSignal) => void;
  onTitle: (title: string) => void;
  refreshGroups: () => void;
  onChanged: () => void;
  onAdd: () => void;
  target?:string;onContextCreator?:(id:string,x:number,y:number)=>void;
  onContextGroup?: (group: { id: string; name: string }, x: number, y: number) => void;
  selectedIds: Set<string>;
  searchRef: Ref<HTMLInputElement>;
  counts: boolean;
  onAvatars: Parameters<typeof useAvatarSync>[1];
  onAvatarNotice: Parameters<typeof useAvatarSync>[2];

};

export const CreatorTree = memo(function CreatorTree({ preload, target,onContextCreator,profileId, mediaAccess, directory, directoryError, selection, onSelect, onTitle, refreshGroups, onChanged, onAdd, onContextGroup, selectedIds, searchRef, counts, onAvatars, onAvatarNotice }: Props) {
  const { start, syncing, progress } = useAvatarSync(profileId, onAvatars, onAvatarNotice);
  const loading = !directory && !directoryError;
  const tooltip = loading ? "正在载入创作者" : !syncing ? "同步所有头像" : progress?.total
    ? `正在同步头像 ${progress.completed}/${progress.total}…` : "正在准备同步头像…";
  const {hover,strip}=useCreatorPreview();
  const [pointed, setPointed] = useState<string>();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const [assignExpanded, setAssignExpanded] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>({ ids: [], match: "all", ungrouped: false });
  const activeFilter = useMemo(() => {
    const ids = groupFilter.ids.filter(id => directory?.groups.some(group => group.id === id));
    return { ...groupFilter, ids };
  }, [directory, groupFilter]);
  const scroller = useRef<HTMLDivElement>(null);
  const selected = useMemo(() => (selection.kind === "people" ? selection.ids : []), [selection]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const person = selected.length === 1 ? directory?.creators.find(c => c.id === selected[0]) : undefined;
  const title = selection.kind === "people" ? person?.name ?? (selected.length > 1 ? selected.length + " 位创作者" : "创作者")
    : selection.kind === "group" ? directory?.groups.find(g => g.id === selection.id)?.name ?? "分组" : scopes[selection.kind];
  useEffect(() => onTitle(title), [title, onTitle]);
  const { order, change } = useCreatorOrder(profileId);
  const [stats, setStats] = useState<Map<string, SortStats>>();
  const [statsFailed, setStatsFailed] = useState(false);
  const [dragged, setDragged] = useState<string>();
  const [drop, setDrop] = useState<{ id: string; after: boolean }>();
  const needsStats = order.field !== "name" && order.field !== "count";
  useEffect(() => {
    if (!needsStats || !directory) return;
    const controller = new AbortController();
    const url = "/api/admin/creators?" + new URLSearchParams({ profileId, view: "sortStats" });
    const timer = window.setTimeout(() => {
      void api<SortStats[]>(url, { signal: controller.signal }).then(data => {
        if (controller.signal.aborted) return;
        setStatsFailed(false);
        setStats(new Map(data.map(item => [item.id, item])));
      }).catch(() => {
        if (!controller.signal.aborted) setStatsFailed(true);
      });
    }, 120);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [profileId, directory, needsStats]);

  const { entries, pinCount } = useMemo(() => {
    const term = deferredFilter.trim().toLowerCase();
    const creators = directory?.creators ?? [];
    const { ids, match, ungrouped } = activeFilter;
    const filtered = creators.filter(c => {
      if (ungrouped && c.groups.length) return false;
      if (ids.length && !(match === "all" ? ids.every(id => c.groups.includes(id)) : ids.some(id => c.groups.includes(id)))) return false;
      return !term || [c.name, ...c.aliases].some(s => s.toLowerCase().includes(term));
    });
    return orderCreators(filtered, order, stats);
  }, [deferredFilter, directory, activeFilter, order, stats]);

  // Section headings occupy one virtual row each, but never participate in selection.
  const hasRest = pinCount > 0 && pinCount < entries.length;
  const virtualIndex = (index: number) => index + Number(pinCount > 0) + Number(hasRest && index >= pinCount);
  function metric(c: Directory["creators"][number], pinned: boolean) {
    if (pinned || !needsStats) return directory?.countsReady === false ? null : c.count;
    if (!stats) return statsFailed ? "—" : "…";
    const item = stats.get(c.id);
    if (order.field === "recent") {
      const date = formatDate(item?.recent ?? null, "media");
      const [day, time] = date.split(" ");
      const today = formatDate(Date.now(), "media").split(" ")[0];
      return <span title={date}>{day === today ? time : day}</span>;
    }
    return order.field === "unread" ? (item?.unread ?? 0) + " 未读" : (item?.starred ?? 0) + " 收藏";
  }
  const warmPage = useEffectEvent(preload);
  const currentIndex = selected.length === 1 ? entries.findIndex(c => c.id === selected[0]) : -1;
  const neighbor = currentIndex >= 0 ? entries[currentIndex + 1]?.id : undefined;
  const candidate = pointed && !selectedSet.has(pointed) ? pointed : neighbor;
  useEffect(() => {
    if (!candidate || !window.ravenDesktop) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => warmPage(candidate, controller.signal), candidate === pointed ? 65 : 900);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [candidate, pointed]);
  const rows = useVirtualizer({ count: virtualIndex(entries.length), getScrollElement: () => scroller.current, estimateSize: () => 36, overscan: 8 });

  async function submit(action: string, payload: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await api("/api/admin/creators", { method: "POST", headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action, ...payload }) });
      if (action === "assign" || action === "unassign") setMessage(action === "assign" ? "已关联所选素材" : "已移除所选关联");
      onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "操作失败"); }
    finally { setBusy(false); }
  }

  function select(id: string, multi: boolean) {
    if (multi && selected.length >= 100 && !selected.includes(id)) { setMessage("一次最多选择 100 位创作者"); return; }
    const ids = !multi ? [id] : selected.includes(id) ? selected.filter(item => item !== id) : [...selected,id];
    onSelect(ids.length ? { kind:"people", ids } : { kind:"all" });
  }

  return <div className="folder-tree creator-tree">
    {strip}<div className="creator-nav">
      {([["all",Images],["feed",Clock],["unread",Inbox],["favorites",Star],["subscriptions",Rss],["unassigned",UserRoundX]] as const).map(([key, Icon]) =>
        <button key={key} className={"all-items" + (selection.kind === key ? " is-selected" : "")} onClick={() => onSelect({ kind:key })}>
          <Icon size={15}/>{scopes[key]}{key==="unread" && <small className="folder-count">{directory?.unread}</small>}</button>)}
      {(selection.kind==="feed" || selection.kind==="unread") && !!selectedIds.size && <div className="creator-actions">
        <button disabled={busy} onClick={() => void submit("readFeed",{assetUids:[...selectedIds]})}>所选标为已读</button>
        <button disabled={busy} onClick={() => void submit("readFeed",{assetUids:[...selectedIds],unread:true})}>标为未读</button>
      </div>}
    </div>
    <div className="creator-toolbar">
      <div className="folder-search">
        <Search size={14}/>
        <input ref={searchRef} placeholder="查找创作者" aria-label="查找创作者" value={filter}
          onChange={event => {setFilter(event.target.value); scroller.current?.scrollTo(0,0);}}/>
        {filter && <button type="button" aria-label="清空搜索" onClick={event => {
          setFilter("");
          scroller.current?.scrollTo(0,0);
          event.currentTarget.parentElement?.querySelector("input")?.focus();
        }}><X size={14}/></button>}
      </div>
      <span className="creator-tool avatar-sync">
        <button type="button" aria-label={tooltip} aria-busy={loading} data-syncing={syncing ? "true" : undefined} disabled={loading || syncing} onClick={start}><RefreshCw size={16}/></button>
        <span role="tooltip">{tooltip}</span>
      </span>
      <span className="creator-tool">
        <button type="button" aria-label="添加创作者" onClick={onAdd}><Plus size={24}/></button>
        <span role="tooltip">添加创作者</span>
      </span>
      {syncing && <progress aria-label="头像同步进度" value={progress?.completed ?? 0} max={progress?.total || 1}/>}
    </div>
    <CreatorGroupBar order={order} onOrder={patch => {
      change(patch);
      scroller.current?.scrollTo(0, 0);
    }} profileId={profileId} groups={directory?.groups ?? []} people={directory?.creators ?? []}
      filter={activeFilter} count={entries.length} refresh={refreshGroups} context={onContextGroup}
      mediaAccess={mediaAccess} deleted={id => { if (selection.kind === "group" && selection.id === id) onSelect({kind: "all"}); }}
      change={next => { setGroupFilter(next); scroller.current?.scrollTo(0, 0); }}/>
    <div ref={scroller} className="folder-tree-content" aria-busy={loading} title="按住 Ctrl 或 ⌘ 选择多位创作者">
      <div className="creator-skeleton" aria-hidden="true">
        {[0, 1, 2].map(index => <div className="creator-placeholder" key={index}>
          <i/><i/><i/><i/>
        </div>)}
      </div>
      <div className="creator-results" style={{height:rows.getTotalSize() || undefined,position:"relative"}}>
        {directoryError && !entries.length ? (
          <button type="button" className="error-banner" title={directoryError} onClick={refreshGroups}>创作者加载失败 · 点击重试</button>
        ) : !loading && !entries.length && <small>{filter || activeFilter.ungrouped || activeFilter.ids.length ? "未找到匹配的创作者" : "点 + 创建"}</small>}
        {rows.getVirtualItems().map(row => {
          const style = { top: 0, transform: `translateY(${row.start}px)` };
          if (pinCount && row.index === 0) return <div key="header:pins" className="creator-section" style={style}>
            <Pin size={13}/>置顶 · {pinCount}
          </div>;
          if (hasRest && row.index === pinCount + 1) return <div key="header:rest" className="creator-section" style={style}>
            其余 {entries.length - pinCount}<span>{sortLabels[order.field]} {order.descending ? "↓" : "↑"}</span>
          </div>;
          const pinned = row.index <= pinCount && pinCount > 0;
          const entryIndex = row.index - (pinCount ? pinned ? 1 : 2 : 0);
          const c = entries[entryIndex];
          return <button key={c.id} {...hover(c.id)} style={style}
            data-drop={drop?.id === c.id ? drop.after ? "after" : "before" : undefined}
            onDragOver={event => {
              if (!dragged || !pinned) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              const after = event.clientY > rect.top + rect.height / 2;
              if (drop?.id !== c.id || drop.after !== after) setDrop({ id: c.id, after });
            }}
            onDragLeave={event => {
              if (drop?.id === c.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(undefined);
            }}
            onDrop={event => {
              if (!dragged || !pinned) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              change({ pins: movePin(order.pins, dragged, c.id, event.clientY > rect.top + rect.height / 2) });
              setDragged(undefined);
              setDrop(undefined);
            }}
            onContextMenu={e=>{e.preventDefault();e.stopPropagation();onContextCreator?.(c.id,e.clientX,e.clientY);}} className={"all-items creator-row" + (target===c.id?" ctx-target":"") + (selectedSet.has(c.id) ? " is-selected" : "")}
            onMouseEnter={() => setPointed(c.id)} onMouseLeave={() => setPointed(undefined)}
            aria-pressed={selectedSet.has(c.id)} onClick={event => select(c.id,event.ctrlKey || event.metaKey)}
            onKeyDown={event => {
              if (pinned && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                event.preventDefault();
                event.stopPropagation();
                const down = event.key === "ArrowDown";
                const index = entryIndex + (down ? 1 : -1);
                if (index >= 0 && index < pinCount) {
                  change({ pins: movePin(order.pins, c.id, entries[index].id, down) });
                  rows.scrollToIndex(virtualIndex(index), { align: "auto" });
                }
                return;
              }
              const key = navigationKey(event);
              if ((key !== "ArrowUp" && key !== "ArrowDown") || selected.length !== 1 || selected[0] !== c.id) return;
              event.preventDefault();
              const index = entryIndex + (key === "ArrowUp" ? -1 : 1);
              const next = entries[index];
              if (!next) return;
              let button = key === "ArrowUp" ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
              if (button?.classList.contains("creator-section")) {
                button = key === "ArrowUp" ? button.previousElementSibling : button.nextElementSibling;
              }
              if (button instanceof HTMLButtonElement) button.focus({ preventScroll: true });
              rows.scrollToIndex(virtualIndex(index), { align: "auto" });
              select(next.id, false);
            }}>
            {pinned && <span className="creator-grip" draggable title="拖动或用 Alt + ↑ ↓ 调整置顶顺序"
              onClick={event => event.stopPropagation()}
              onDragStart={event => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-raven-creator-pin", c.id);
                if (event.currentTarget.parentElement) event.dataTransfer.setDragImage(event.currentTarget.parentElement, 16, 18);
                setDragged(c.id);
              }}
              onDragEnd={() => { setDragged(undefined); setDrop(undefined); }}><GripVertical size={15}/></span>}
            {c.topic ? <span className="creator-topic-icon" title="独立来源"><Rss size={15} aria-label="独立来源"/></span> : (
              <span className="creator-avatar-wrap" data-pastel={pastelIndex(c.id)}>
                <span aria-hidden="true">{creatorInitial(c.name)}</span>
                {c.avatar && <img key={creatorAvatarKey(c.avatar)} ref={el => { if (el?.complete && el.naturalWidth > 0) markImageLoaded(el); }} data-fade-img="" onLoad={onFadeImageLoad} loading="lazy" alt=""
                  src={creatorAvatarUrl(c.avatar, mediaAccess)}
                  onError={event => { event.currentTarget.hidden = true; }}/>}
                {c.subscribed && <span className="creator-sub-dot" title="已订阅" role="img" aria-label="已订阅"/>}
              </span>
            )}
            <span className={c.topic ? "creator-row-name" : "creator-row-name artist-name"} title={c.name}>{c.name}</span>
            {c.favorite && <Star size={12}/>}
            {counts && <small className="folder-count">{metric(c, pinned)}</small>}</button>;
        })}
      </div>
    </div>
    {!!selectedIds.size && <div className="creator-actions"><select disabled={busy} aria-label="关联所选素材" value=""
      onFocus={() => setAssignExpanded(true)}
      onPointerDown={() => setAssignExpanded(true)}
      onChange={e => void submit("assign",{id:e.target.value,assetUids:[...selectedIds]})}>
      <option value="" disabled>将所选 {selectedIds.size} 项关联到…</option>{(assignExpanded ? entries : entries.slice(0, 200)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select></div>}
    {needsStats && statsFailed && <div className="creator-actions">
      <button type="button" onClick={refreshGroups}>排序统计加载失败 · 点击重试</button>
    </div>}
    {message && <div className="creator-actions"><small role="status">{message} <button onClick={() => setMessage("")}>关闭</button></small></div>}
  </div>;
});
