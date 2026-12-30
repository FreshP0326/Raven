import { SyncProgressCard } from "./SyncProgressCard";
import type { MediaAccess } from "../types";
import { sites } from "../../server/subscription";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { observeNonZeroRect } from "../virtual-rect";
import { CreatorAvatar } from "./CreatorAvatar";
import { ChevronDown, ChevronRight, RefreshCw, Search } from "lucide-react";
import type { CreatorTaskList, TaskState } from "../../server/vault/index";
import { useCreatorPreview } from "./CreatorPreview";

const labels: Record<TaskState, string> = {
  queued: "排队中",
  running: "进行中",
  completed: "已完成",
  paused: "等待恢复",
  failed: "执行失败",
  cancelled: "已取消",
};
const stamp = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
type Props = {
  onTools?: (id: number, title: string) => void;
  names:Map<string,string>;
  profileId: string;
  mediaAccess: MediaAccess | null;
  tasks: CreatorTaskList & { active?: string };
  busy: boolean;
  filter: string;
  scope: LogScope;
  select: (id: string) => void;
  run: (action: string, payload?: Record<string, unknown>) => Promise<void>;
};

type Task=CreatorTaskList["tasks"][number];
type Actions=Pick<Props,"run"|"busy">;

function TaskActions({task:t,busy,run}:Actions & {task:Task}) {
  const action=(name:string)=>void run(name,{id:t.id});
  if (t.state==="completed" || t.state==="cancelled") return null;
  return <>
    {t.blockedProvider ? null : t.state==="queued" || t.state==="running" ?
      <button className="sc-link" disabled={busy} onClick={()=>action("pause")}>暂停</button> :
      <button disabled={busy} onClick={()=>action("resume")}>{t.state==="failed"?"重试":"恢复"}</button>}
    <button className="sc-link" disabled={busy} onClick={()=>action("cancel")}>取消</button>
  </>;
}

function ConversionGroup({items,busy,run}:Actions & {items:Task[]}) {
  const [open,setOpen]=useState(false);
  const failed=items.filter(t=>t.state==="failed");
  const done=items.filter(t=>t.state==="completed" || t.state==="cancelled").length;
  const converted=items.filter(t=>t.state==="completed" && (t.detail==="已转换原件" || t.detail==="已另存副本")).length;
  const toggle=()=>setOpen(v=>!v);
  const arrow=open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>;
  const finished=done===items.length;
  return <>
    {finished ? <button className="log-count" aria-expanded={open} onClick={toggle}
      title={"已处理 "+done+" 张，点击查看明细"}>已转码 {converted} 张{converted!==done && " · 其他 "+(done-converted)}{arrow}</button> :
      <div className="log-convert">
        <button className="sc-link" aria-expanded={open} onClick={toggle}>{arrow}图片转换 {done} / {items.length} 张</button>
        {!!failed.length && <span className="sc-state failed">失败 {failed.length}</span>}
        <span className="sc-fill"/>
        {!!failed.length && <button disabled={busy} onClick={()=>void run("resume",{conversions:failed.map(t=>t.id)})}>重试</button>}
        <button className="sc-link" aria-expanded={open} onClick={toggle}>{open?"收起明细":"展开明细"}</button>
      </div>}
    {open && <div className="log-details">
      {items.map(t=><div className="sc-row" key={t.id}>
        <span className={"sc-state "+t.state}>{labels[t.state]}</span>
        <span className="sc-fill">{t.title}<small>{t.detail}</small></span>
        <TaskActions task={t} busy={busy} run={run}/>
      </div>)}
    </div>}
  </>;
}

const scopes = ["全部", "进行中", "失败"] as const;
export type LogScope = typeof scopes[number];

export function LogFilters({scope, filter, setScope, setFilter}: Pick<Props,"scope"|"filter"> & {
  setScope: (scope: LogScope) => void;
  setFilter: (query: string) => void;
}) {
  return <>
    <div className="log-filters" role="group" aria-label="任务状态">
      {scopes.map(s => <button key={s} aria-pressed={scope===s} onClick={()=>setScope(s)}>{s}</button>)}
    </div>
    <label className="sc-search">
      <Search size={16}/>
      <input type="search" aria-label="搜索画师" placeholder="搜索画师…" value={filter} onChange={e=>setFilter(e.target.value)}/>
    </label>
  </>;
}

function errorReason(t: Task) {
  const detail = t.detail.replace(/^(定时|手动) · /,"").trim();
  const sources = detail.split("，请重试 ")[1];
  return sources ? sources+" 同步失败" : detail || "同步失败";
}

function SourceHold({task,busy,run}:Actions & {task:Task}) {
  const {blockedProvider:provider,batch,retryAt,retryAfter,retryLimit}=task;
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if (!retryAt && (retryAfter ?? 0)<=Date.now()) return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[retryAt,retryAfter]);
  if (!provider) return null;
  const seconds=Math.max(0,Math.ceil(((retryAt ?? 0)-now)/1000));
  const reason=task.detail.replace(sites[provider]+" · ","").replace(/，已暂停重试$/,"");
  return <div className="log-convert source-hold">
    <span className="sc-fill"><strong>{sites[provider]}</strong> · {reason}
      {retryAt ? <> · <b>{seconds ? seconds+" 秒后自动重试" : "等待试连"}</b>
        {retryLimit && retryLimit>1 ? " · 下载并发 "+retryLimit+" → 1" : ""}</> : null}
    </span>
    <button disabled={busy || (retryAfter ?? 0)>now} onClick={()=>void run("resume",{batch,provider})}>
      {retryAt ? "立即重试" : "恢复 "+sites[provider]}</button>
    {!!retryAt && <button disabled={busy} onClick={()=>void run("pause",{batch,provider})}>暂停</button>}
  </div>;
}

const observeBatchPanelRect = observeNonZeroRect<HTMLDivElement, Element>({ width: 640, height: 480 });

type BatchPanelRow =
  | { kind: "task"; key: string; task: Task; matched: boolean }
  | { kind: "success-toggle"; key: string };

function SyncBatch({batch, items, query, scope, renderTask, busy, run, showConversions}: Actions & {
  batch: string;
  items: Task[];
  query: string;
  scope: LogScope;
  renderTask: (task: Task) => ReactNode;
  showConversions: boolean;
}) {
  const [open,setOpen] = useState(!!query || showConversions);
  const [successOpen,setSuccessOpen] = useState<boolean>();
  const filterKey = query + ":" + scope;
  const prevFilterRef = useRef({ filterKey, autoOpen: Boolean(query) || showConversions });
  useLayoutEffect(() => {
    const autoOpen = Boolean(query) || showConversions;
    const prev = prevFilterRef.current;
    if (filterKey !== prev.filterKey) {
      setOpen(autoOpen);
      setSuccessOpen(undefined);
    } else if (autoOpen && !prev.autoOpen) {
      setOpen(true);
    }
    prevFilterRef.current = { filterKey, autoOpen };
  }, [filterKey, query, showConversions]);
  const done = useMemo(() => items.filter(t=>t.state==="completed"), [items]);
  const failed = useMemo(() => items.filter(t=>t.state==="failed"), [items]);
  const rest = useMemo(() => items.filter(t=>t.state!=="completed" && t.state!=="failed"), [items]);
  const current = rest.find(t=>t.state==="running");
  const active = !!current || rest.some(t=>t.state==="queued");
  const remaining = rest.filter(t=>t.state!=="cancelled").length;
  const cancelled = rest.length-remaining;
  const total = items.length;
  const partial = failed.length>0 && failed.length<total;
  const state = active ? "running" : failed.length ? "failed" : remaining ? "paused" : cancelled ? "cancelled" : "completed";
  const waiting = rest.filter(t=>t.retryAt).length;
  const status = !active && waiting ? "等待重试" : active ? `进行中 · ${total-remaining}/${total}` : partial ? "部分失败" :
    state==="failed" ? "失败" : labels[state];
  const importing = items[0].scope==="review";
  const name = items[0].scheduled ? "定时同步" : importing ? "批量导入" : "手动同步";
  const reasons = new Map<string,number>();
  for (const t of failed) {
    const reason = errorReason(t);
    reasons.set(reason,(reasons.get(reason) ?? 0)+1);
  }
  const errors = [...reasons].sort((a,b)=>b[1]-a[1]).map(([reason,n])=>reason+(n>1?" × "+n:"")).join(" · ");
  const blocked = new Map(items.flatMap(t=>t.blockedProvider ? [[t.blockedProvider,t] as const] : []));
  let updated=0, added=0, successAdded=0;
  for (const t of items) {
    updated=Math.max(updated,t.updated);
    const count=t.added ?? Number(/新增 (\d+) 张/.exec(t.detail)?.[1] ?? 0);
    added+=count;
    if(t.state==="completed") successAdded+=count;
  }
  const summary = active ? [
    current ? (importing?"正在导入 ":"正在同步 ")+current.title : "排队中", "剩余 "+remaining+" 位",
    failed.length && failed.length+" 失败"
  ] : [
    done.length===total ? done.slice(0,3).map(t=>t.title).join("、")+(total>3?" 等":"") : done.length && done.length+" 成功",
    failed.length && failed.length+" 失败", waiting && waiting+" 待同步", remaining>waiting && (remaining-waiting)+" 暂停", cancelled && cancelled+" 取消", "新增 "+added+" 张"
  ];
  const successes = useMemo(
    () => successOpen ?? (showConversions || (!!query && done.some(t => t.title.toLowerCase().includes(query)))),
    [done, query, showConversions, successOpen],
  );
  const panelRows = useMemo<BatchPanelRow[]>(() => {
    if (!open) return [];
    const hit = (t: Task) => !!query && t.title.toLowerCase().includes(query);
    const pushList = (target: BatchPanelRow[], list: Task[]) => {
      const ordered = query ? list.slice().sort((a, b) => Number(hit(b)) - Number(hit(a))) : list;
      for (const task of ordered) {
        target.push({ kind: "task", key: `t:${task.id}`, task, matched: hit(task) });
      }
    };
    const out: BatchPanelRow[] = [];
    pushList(out, failed);
    pushList(out, rest);
    if (done.length) {
      out.push({ kind: "success-toggle", key: "success-toggle" });
      if (successes) pushList(out, done);
    }
    return out;
  }, [done, failed, open, query, rest, successes]);
  const panelRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    enabled: open,
    count: panelRows.length,
    getScrollElement: () => panelRef.current,
    observeElementRect: observeBatchPanelRect,
    getItemKey: (index) => panelRows[index]?.key ?? index,
    estimateSize: () => 42,
    measureElement: (el) => {
      const height = el.getBoundingClientRect().height;
      return height > 0 ? height : 42;
    },
    overscan: 6,
    initialRect: { width: 640, height: 480 },
  });
  const rowVirtualizerRef = useRef(rowVirtualizer);
  rowVirtualizerRef.current = rowVirtualizer;
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const totalHeight = rowVirtualizerRef.current.getTotalSize();
    if (el.scrollTop > totalHeight) {
      el.scrollTop = 0;
      rowVirtualizerRef.current.scrollToOffset(0);
    }
  }, [panelRows.length]);
  return <section className="sc-record sync-batch">
    <div className="batch-head">
      <button className="batch-toggle" aria-expanded={open} onClick={()=>setOpen(!open)}>
        {open ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
        <strong>{name} · {total} 位画师</strong>
        <span className={"sc-state "+state}>{status}</span>
        <time>{stamp.format(updated)}</time>
      </button>
      {!active && !!failed.length && <button className="batch-retry" disabled={busy} onClick={()=>void run("resume",{batch})}>
        <RefreshCw size={14}/>重试失败 {failed.length} 项
      </button>}
      {!!remaining && <button disabled={busy} onClick={()=>{
        if(window.confirm("取消本批次剩余 "+remaining+" 项？已入库的素材会保留。")) void run("cancel",{batch});
      }}>取消剩余</button>}
    </div>
    {(active || partial) && <div className="batch-meter" data-running={active} aria-hidden="true">
      <span style={{transform:`scaleX(${done.length/total})`}}/><span style={{transform:`scaleX(${failed.length/total})`}}/>
    </div>}
    <div className="batch-summary">{summary.filter(Boolean).join(" · ")}
      {errors && <span title={errors}> · {errors}</span>}
    </div>
    {[...blocked].map(([provider,task])=><SourceHold key={provider} task={task} busy={busy} run={run}/>)}
    {[...new Map(rest.flatMap(({ recovery }) => recovery && recovery.current < recovery.limit ? [[recovery.provider, recovery] as const] : [])).values()].map(r =>
      <div className="log-convert" key={r.provider}>{sites[r.provider]} 正在恢复 · 下载并发 {r.current}/{r.limit}</div>)}
    {open && <div className="batch-panel">
      <div ref={panelRef} className="batch-panel-scroll">
        <div style={{ position: "relative", height: rowVirtualizer.getTotalSize(), width: "100%" }}>
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const row = panelRows[vRow.index];
            if (!row) return null;
            return (
              <div
                key={vRow.key}
                data-index={vRow.index}
                ref={rowVirtualizer.measureElement}
                className="batch-virtual-row"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`,
                }}
              >
                {row.kind === "success-toggle" ? (
                  <button className="batch-success" aria-expanded={successes} onClick={()=>setSuccessOpen(!successes)}>
                    ✓ {done.length<total?"其余 ":""}{done.length} 位{importing?"导入":"同步"}成功 · 新增 {successAdded} 张
                    {successes?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
                  </button>
                ) : (
                  <div className="sync-batch-item" data-match={row.matched}>{renderTask(row.task)}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>}
  </section>;
}

function LegacyTasks({items, query, renderTask}: {
  items: Task[];
  query: string;
  renderTask: (task:Task)=>ReactNode;
}) {
  const [open,setOpen] = useState(!!query);
  return <details className="batch-legacy" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>早期单条历史记录</summary>
    {open && items.map(t=><div className="sync-batch-item" data-match={!!query} key={t.id}>{renderTask(t)}</div>)}
  </details>;
}

export function CreatorTaskLog({ onTools, names, profileId, mediaAccess, tasks, busy, filter, scope, select, run }: Props) {
  const [limit, setLimit] = useState(80);
  const { hover, strip } = useCreatorPreview();
  const query = filter.trim().toLowerCase();
  const log = useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(query) log.current?.querySelector("[data-match=true]")?.scrollIntoView?.({block:"nearest"});
  },[query,scope]);
  const matches = (s:string)=>s.toLowerCase().includes(query);
  const inScope = (t:Task)=>scope==="全部" || (scope==="失败" ? t.state==="failed" : t.state==="running" || t.state==="queued" || !!t.retryAt);
  const card = tasks.progress;
  const groups=new Map<string,Task[]>();
  const syncs=tasks.tasks.filter(t=>t.kind==="sync");
  const plansById=new Set(syncs.map(t=>t.planId).filter(Boolean));
  for (const t of tasks.tasks) {
    if (t.kind!=="convert") continue;
    const key=t.planId && (plansById.has(t.planId) || card?.planId===t.planId) ? t.planId : "other:"+(t.creatorId ?? "");
    const group=groups.get(key) ?? [];
    group.push(t);
    groups.set(key,group);
  }
  const conversions=(plan?:string|null)=>plan ? groups.get(plan) ?? [] : [];
  const batches = new Map<string,Task[]>();
  const legacy:Task[]=[];
  const relevant = (t:Task)=>inScope(t) || conversions(t.planId).some(inScope);
  for(const task of syncs) {
    if(!task.batch) {
      if(matches(task.title) && relevant(task)) legacy.push(task);
      continue;
    }
    const items=batches.get(task.batch) ?? [];
    items.push(task);
    batches.set(task.batch,items);
  }
  // Keep cards in creation order when retries change queue priority and timestamps.
  const rows=[...batches].filter(([,items])=>items.some(relevant) && items.some(t=>matches(t.title)))
    .map(([batch,items])=>({batch,items,lastId:items.reduce((id,t)=>Math.max(id,t.id),0)}))
    .sort((a,b)=>b.lastId-a.lastId);
  const renderTask = (t:Task) => <>
    <div className="batch-artist">
      <CreatorAvatar tone={t.id%3} id={t.target} name={t.title} profileId={profileId} mediaAccess={mediaAccess}/>
      <button className="sc-name" {...hover(t.target)} onClick={()=>select(t.target)}>{t.title}</button>
      <span className={"sc-fill "+t.state} title={t.detail}>
        {t.state==="failed" ? errorReason(t) : t.state==="completed" ? t.detail || "已完成" :
          [t.retryAt?"等待重试":labels[t.state],t.detail].filter(Boolean).join(" · ")}
      </span>
      {onTools && t.state === "failed" && /gallery-dl|下载组件/i.test(t.detail) &&
        <button disabled={busy} onClick={() => onTools(t.id, t.title)}>检查工具</button>}
      {!t.batch && <time>{stamp.format(t.updated)}</time>}
      {t.batch && t.state==="failed" ? <button disabled={busy} onClick={()=>void run("resume",{id:t.id})}>重试</button> :
        <TaskActions task={t} busy={busy} run={run}/>}
    </div>
    {t.id===card?.taskId && t.state==="running" && <SyncProgressCard progress={card} profileId={profileId}
      mediaAccess={mediaAccess} busy={busy} select={select} run={run}/>}
    {!!conversions(t.planId).length && <ConversionGroup items={conversions(t.planId)} busy={busy} run={run}/>}
  </>;
  const other=[...groups].filter(([key,items])=>key.startsWith("other:") &&
    items.some(t=>inScope(t) && matches(names.get(t.creatorId ?? "") ?? "")));
  const boundPlans = new Set(syncs.filter(t=>t.state!=="completed" && t.state!=="cancelled").map(t=>t.target));
  const plans = tasks.plans.filter(p=>p.id!==card?.id && !boundPlans.has(p.id) && matches(p.name));
  return (
    <>
      {strip}
      {card && !card.taskId && matches(card.name) && scope!=="失败" && <>
        <SyncProgressCard key={card.id} progress={card} profileId={profileId} mediaAccess={mediaAccess} busy={busy} select={select} run={run}/>
        {!!conversions(card.planId).length && <ConversionGroup items={conversions(card.planId)} busy={busy} run={run}/>}
      </>}
      <div ref={log} className="batch-list">
        {rows.slice(0,limit).map(({batch,items})=>
          <SyncBatch key={batch} batch={batch} items={items} query={query} scope={scope} renderTask={renderTask} busy={busy} run={run}
            showConversions={scope!=="全部" && !items.some(inScope)}/>)}
      </div>
      {other.map(([key,items])=><section className="sc-record" key={key}>
        <div className="log-summary">
          <strong>{names.get(items[0].creatorId ?? "") ?? "独立任务"} · 图片转换</strong>
          <ConversionGroup items={items} busy={busy} run={run}/>
        </div>
      </section>)}
      {(!card || card.taskId !== undefined || !matches(card.name) || scope==="失败") && !legacy.length && !rows.length && !other.length && (
        <div className="sc-empty">{filter || scope !== "全部" ? "没有匹配的记录" : "暂无同步记录"}</div>
      )}
      {rows.length > limit && (
        <button onClick={() => setLimit((n) => n + 80)}>显示更多</button>
      )}
      {!!legacy.length && <LegacyTasks key={query} items={legacy} query={query} renderTask={renderTask}/>}
      {scope === "全部" && !!plans.length && (
        <details className="sc-fold">
          <summary>已保存计划 · {plans.length}</summary>
          {plans.map((p) => (
            <div className="sc-row" key={p.id}>
              <button {...hover(p.id)} onClick={() => select(p.id)}>
                {p.name}
              </button>
              {p.total > 0 && (
                <small>
                  {p.processed} / {p.total}
                </small>
              )}
            </div>
          ))}
        </details>
      )}
      {tasks.tasks.some((t) => t.state === "completed" || t.state === "cancelled") && (
        <button
          className="sc-link"
          disabled={busy}
          onClick={() => {
            if (window.confirm("清空所有已完成和已取消的任务记录？保留导入的素材。"))
              void run("clearTasks");
          }}
        >
          清空已结束任务
        </button>
      )}
    </>
  );
}
