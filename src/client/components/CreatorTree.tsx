import type { CreatorDirectory } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { creatorAvatarKey, creatorAvatarUrl } from "../media";
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type Ref } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Clock, Inbox, Folder, Images, Plus, Rss, Search, Star, RefreshCw, UserRoundX, X } from "lucide-react";
import { useCreatorPreview } from "./CreatorPreview";
import { api } from "../api";
import { scopes, type CreatorSelection } from "../creator-selection";

import { useAvatarSync } from "../useAvatarSync";
import { creatorInitial, pastelIndex } from "../creator-initial";
import "./creator-tree.css";

type Directory = CreatorDirectory;
type Props = {
  profileId: string;
  mediaAccess: MediaAccess | null;
  directory?: Directory;
  directoryError: string;
  selection: CreatorSelection;
  onSelect: (selection: CreatorSelection) => void;
  onTitle: (title: string) => void;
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

export const CreatorTree = memo(function CreatorTree({ target,onContextCreator,profileId, mediaAccess, directory, directoryError, selection, onSelect, onTitle, onChanged, onAdd, onContextGroup, selectedIds, searchRef, counts, onAvatars, onAvatarNotice }: Props) {
  const { start, syncing, progress } = useAvatarSync(profileId, onAvatars, onAvatarNotice);
  const loading = !directory && !directoryError;
  const tooltip = loading ? "正在载入创作者" : !syncing ? "同步所有头像" : progress?.total
    ? `正在同步头像 ${progress.completed}/${progress.total}…` : "正在准备同步头像…";
  const {hover,strip}=useCreatorPreview();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const [assignExpanded, setAssignExpanded] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [addingGroup, setAddingGroup] = useState(false);
  const [name, setName] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const selected = useMemo(() => (selection.kind === "people" ? selection.ids : []), [selection]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const person = selected.length === 1 ? directory?.creators.find(c => c.id === selected[0]) : undefined;
  const title = selection.kind === "people" ? person?.name ?? (selected.length > 1 ? selected.length + " 位创作者" : "创作者")
    : selection.kind === "group" ? directory?.groups.find(g => g.id === selection.id)?.name ?? "分组" : scopes[selection.kind];
  useEffect(() => onTitle(title), [title, onTitle]);
  const entries = useMemo(() => {
    const term = deferredFilter.trim().toLowerCase();
    const creators = directory?.creators ?? [];
    return term ? creators.filter(c => [c.name, ...c.aliases].some(s => s.toLowerCase().includes(term))) : creators;
  }, [deferredFilter, directory]);
  const rows = useVirtualizer({ count: entries.length, getScrollElement: () => scroller.current, estimateSize: () => 36, overscan: 8 });

  async function submit(action: string, payload: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await api("/api/admin/creators", { method: "POST", headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action, ...payload }) });
      if (action === "createGroup") setMessage("分组已创建，选择创作者即可加入。");
      if (action === "assign" || action === "unassign") setMessage(action === "assign" ? "已关联所选素材" : "已移除所选关联");
      setName("");
      setAddingGroup(false);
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
      <div className="creator-heading">我的分组<button aria-label="创建分组" onClick={() => {setName(""); setAddingGroup(true);}}><Plus size={14}/></button></div>
      {directory?.groups.map(g => <button key={g.id} className={"all-items" + (target===g.id?" ctx-target":"") + (selection.kind === "group" && selection.id === g.id ? " is-selected" : "")}
        onClick={() => onSelect({ kind:"group", id:g.id })}
        onContextMenu={onContextGroup ? (event) => { event.preventDefault(); event.stopPropagation(); onContextGroup(g, event.clientX, event.clientY); } : undefined}>
        <Folder size={14}/><span>{g.name}</span></button>)}
    </div>
    {addingGroup && <form className="folder-search" onSubmit={event => {event.preventDefault(); void submit("createGroup", {name});}}>
      <input autoFocus value={name} maxLength={200} onChange={e => setName(e.target.value)} placeholder="分组名称"/>
      <button disabled={busy || !name.trim()} aria-label="保存"><Plus size={14}/></button>
      <button type="button" aria-label="取消" onClick={() => setAddingGroup(false)}><X size={14}/></button>
    </form>}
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
        <button type="button" aria-label={tooltip} aria-busy={loading} disabled={loading || syncing} onClick={start}><RefreshCw size={16}/></button>
        <span role="tooltip">{tooltip}</span>
      </span>
      <span className="creator-tool">
        <button type="button" aria-label="添加创作者" onClick={onAdd}><Plus size={17}/></button>
        <span role="tooltip">添加创作者</span>
      </span>
      {syncing && <progress aria-label="头像同步进度" value={progress?.completed ?? 0} max={progress?.total || 1}/>}
    </div>
    <div ref={scroller} className="folder-tree-content" aria-busy={loading} title="按住 Ctrl 或 ⌘ 选择多位创作者">
      <div className="creator-skeleton" aria-hidden="true">
        {[0, 1, 2].map(index => <div className="creator-placeholder" key={index}>
          <i/><i/><i/><i/>
        </div>)}
      </div>
      <div className="creator-results" style={{height:rows.getTotalSize() || undefined,position:"relative"}}>
        {!loading && !entries.length && <small>{directoryError || (filter ? "未找到匹配的创作者" : "点 + 创建")}</small>}
        {rows.getVirtualItems().map(row => {
          const c = entries[row.index];
          return <button key={c.id} {...hover(c.id)} style={{top:0,transform:`translateY(${row.start}px)`}} onContextMenu={e=>{e.preventDefault();e.stopPropagation();onContextCreator?.(c.id,e.clientX,e.clientY);}} className={"all-items creator-row" + (target===c.id?" ctx-target":"") + (selectedSet.has(c.id) ? " is-selected" : "")}
            aria-pressed={selectedSet.has(c.id)} onClick={event => select(c.id,event.ctrlKey || event.metaKey)}>
            {c.topic ? <span className="creator-topic-icon" title="独立来源"><Rss size={15} aria-label="独立来源"/></span> : (
              <span className="creator-avatar-wrap" data-pastel={pastelIndex(c.id)}>
                <span aria-hidden="true">{creatorInitial(c.name)}</span>
                {c.avatar && <img key={creatorAvatarKey(c.avatar)} loading="lazy" alt=""
                  src={creatorAvatarUrl(c.avatar, mediaAccess)}
                  onError={event => { event.currentTarget.hidden = true; }}/>}
                {c.subscribed && <span className="creator-sub-dot" title="已订阅" role="img" aria-label="已订阅"/>}
              </span>
            )}
            <span className={c.topic ? "creator-row-name" : "creator-row-name artist-name"} title={c.name}>{c.name}</span>
            {c.favorite && <Star size={12}/>}
            {counts && <small className="folder-count">{c.count}</small>}</button>;
        })}
      </div>
    </div>
    {!!selectedIds.size && <div className="creator-actions"><select disabled={busy} aria-label="关联所选素材" value=""
      onFocus={() => setAssignExpanded(true)}
      onPointerDown={() => setAssignExpanded(true)}
      onChange={e => void submit("assign",{id:e.target.value,assetUids:[...selectedIds]})}>
      <option value="" disabled>将所选 {selectedIds.size} 项关联到…</option>{(assignExpanded ? entries : entries.slice(0, 200)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select></div>}
    {message && <div className="creator-actions"><small role="status">{message} <button onClick={() => setMessage("")}>关闭</button></small></div>}
  </div>;
});
