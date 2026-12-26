import { useVirtualizer } from "@tanstack/react-virtual";
import { createPortal } from "react-dom";
import { Check, TriangleAlert, X } from "lucide-react";
import { CreatorAvatar } from "./CreatorAvatar";
import type { MediaAccess } from "../types";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { CreatorDirectory, CreatorReviews } from "../../server/vault/index";
import { ConfirmedSources } from "./SourceDiagnostics";
import { PRIMARY_SYNC_PROVIDERS, sites, type Provider } from "../../server/subscription";

type Plan = CreatorReviews["works"][number];
type Props = {
  profileId:string; mediaAccess:MediaAccess|null;
  reviews: CreatorReviews;
  showConfirmed?:boolean; openDiagnostics:()=>void;
  creators: CreatorDirectory["creators"];
  busy: boolean;
  select: (id: string) => void;
  run: (action: string, payload: Record<string, unknown>) => Promise<void>;
  decide: (plans: Plan[], skip: boolean) => void;
};

function ReviewWorks({
  plan,
  name,
  busy,
  run,
  select,
}: Pick<Props, "busy" | "run" | "select"> & { plan: Plan; name: string }) {
  const [skip, setSkip] = useState(new Set<string>());
  const [open, setOpen] = useState(false);
  const { id, planId, posts } = plan;
  const accepted = posts.filter((p) => !skip.has(p.key)).map((p) => p.key);
  const platforms = new Set(
    posts.map((p) => {
      const site = p.key.split(":")[0];
      return Object.entries(sites).find(([key]) => key === site)?.[1] ?? site;
    }),
  );
  return (
    <div className="inbox-item">
      <div className="sc-row">
        <div className="sc-fill">
          <button className="sc-name" onClick={() => select(id)}>
            {name}
          </button>
          {[...platforms].map((site) => (
            <span key={site} className="sc-tag">
              {site}
            </span>
          ))}
          <small>新增 {posts.length} 张作品</small>
        </div>
        <details className="skip-menu">
          <summary>永久跳过</summary>
          <div className="sc-pop">
            <p>
              永久跳过「{name}」的 {posts.length} 张作品？以后同步也不会再收录。
            </p>
            <button onClick={(e) => e.currentTarget.closest("details")?.removeAttribute("open")}>取消</button>
            <button
              className="sc-danger"
              disabled={busy}
              onClick={() => void run("reviewWorks", { id, planId, accepted: [] })}
            >
              确认永久跳过
            </button>
          </div>
        </details>
        <button
          className="sc-soft"
          disabled={busy || !accepted.length}
          onClick={() => {
            if (!skip.size || window.confirm("未勾选的 " + skip.size + " 张作品以后将永久跳过，继续？"))
              void run("reviewWorks", { id, planId, accepted });
          }}
        >
          {skip.size ? "入库 " + accepted.length : "入库"}
        </button>
      </div>
      <details className="sc-fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>
          逐张选择 · {accepted.length} / {posts.length}
        </summary>
        {open && (
          <>
            <button onClick={() => setSkip(skip.size ? new Set() : new Set(posts.map((p) => p.key)))}>
              {skip.size ? "全选" : "取消全选"}
            </button>
            {posts.map((post) => (
              <div className="sc-row" key={post.key}>
                <input
                  type="checkbox"
                  aria-label={post.key}
                  checked={!skip.has(post.key)}
                  onChange={() => {
                    const next = new Set(skip);
                    if (!next.delete(post.key)) next.add(post.key);
                    setSkip(next);
                  }}
                />
                {post.url ? (
                  <a href={post.url} target="_blank" rel="noreferrer">
                    {post.key} ↗
                  </a>
                ) : (
                  post.key
                )}
                <small>{post.tags.join(" · ")}</small>
              </div>
            ))}
            {!!skip.size && <small>入库时，未勾选的 {skip.size} 张作品将永久跳过。</small>}
          </>
        )}
      </details>
    </div>
  );
}

type Change = CreatorReviews["changes"][number];
type AccountSelection = Record<string,string[]>;
type ChangeSelections = Record<string,AccountSelection>;

const changeKeyCache = new WeakMap<Change, string>();

function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function changeSelectionKey(change: Change): string {
  const cached = changeKeyCache.get(change);
  if (cached) return cached;
  let fingerprint = `${change.id}\x1f${change.kind}\x1f${change.message}`;
  for (const account of change.accounts) {
    fingerprint += `\x1e${account.provider}`;
    for (const option of account.options) {
      fingerprint += `\x1d${option.tag}:${option.current ? 1 : 0}${option.proposed ? 1 : 0}:${option.owner ?? ""}`;
    }
  }
  const key = `${change.id}:${change.kind}:${fnv1aHash(fingerprint)}`;
  changeKeyCache.set(change, key);
  return key;
}

function initialSelection(change:Change):AccountSelection {
  return Object.fromEntries(change.accounts.map(({provider,options})=>
    [provider,options.filter(option=>option.current && !option.owner).map(option=>option.tag)]));
}

function proposedSelection(change:Change):AccountSelection {
  return Object.fromEntries(change.accounts.map(({provider,options})=>
    [provider,options.filter(option=>option.proposed && !option.owner).map(option=>option.tag)]));
}

function changedAccountCount(change:Change,selection:AccountSelection) {
  return change.accounts.reduce((count,{provider,options})=>count+options.filter(option=>
    !option.owner && option.current!==(selection[provider] ?? []).includes(option.tag)).length,0);
}

function ReviewList<T>({ items, itemKey, render, estimate }: {
  items: T[];
  itemKey: (item: T) => string;
  render: (item: T) => ReactNode;
  estimate: number;
}) {
  const list = useRef<HTMLDivElement>(null);
  const scroll = () => list.current?.closest<HTMLElement>(".center-body, .review-confirm-list") ?? null;
  const [margin, setMargin] = useState(0);
  const virtual = items.length > 40;
  useLayoutEffect(() => {
    const container = scroll();
    const element = list.current;
    if (!container || !element) return;
    const update = () => setMargin(element.getBoundingClientRect().top -
      container.getBoundingClientRect().top + container.scrollTop - container.clientTop);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [virtual]);
  const rows = useVirtualizer({
    enabled: virtual,
    count: items.length,
    getScrollElement: scroll,
    getItemKey: useCallback((index: number) => itemKey(items[index]), [items, itemKey]),
    estimateSize: () => estimate,
    scrollMargin: margin,
    overscan: 4,
  });
  if (!virtual) return <>{items.map(render)}</>;
  return <div ref={list} style={{position:"relative", height:rows.getTotalSize(), overflowAnchor:"none"}}>
    {rows.getVirtualItems().map(row =>
      <div key={row.key} data-index={row.index} ref={rows.measureElement}
        style={{position:"absolute",top:0,width:"100%",transform:`translateY(${row.start-margin}px)`}}>
        {render(items[row.index])}
      </div>)}
  </div>;
}

function ReviewChange({change,changeKey,name,busy,run,profileId,mediaAccess,selected,setSelected,order,setOrder}:Pick<Props,"busy"|"run"|"profileId"|"mediaAccess"> & {
  change:Change; changeKey:string; name:string; selected:AccountSelection;
  order: Provider[]; setOrder: (order: Provider[]) => void;
  setSelected:(update:(current:AccountSelection)=>AccountSelection)=>void;
}) {
  const {id,kind,message,accounts}=change;
  const label=(provider:string)=>sites[provider as Provider] ?? provider;
  const formatAccount=(provider:string,tag:string)=>{
    if(provider==="pixiv") return tag.replace(/^https?:\/\/(?:www\.)?pixiv\.net\/(?:[a-z]+\/)?users\//, "");
    if(provider==="x") return tag.replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//, "@");
    if(provider==="bluesky") return tag.replace(/^https?:\/\/(?:www\.)?bsky\.app\/profile\//, "@");
    if(provider==="bilibili") return tag.replace(/^https?:\/\/space\.bilibili\.com\//, "UID ");
    return tag.replace(/^https?:\/\//, "");
  };
  const summaries=accounts.map(({provider,options})=>{
    const tags=selected[provider] ?? [];
    const changed=options.some(o=>Boolean(o.current)!==tags.includes(o.tag));
    return {changed,text:label(provider)+(changed ? tags.length ? " 绑定 " : " 保留 " : " 保留 ")+tags.length+" 个"};
  });
  const policyChanged=order.join()!==change.policy.order.join();
  const modified=policyChanged || summaries.some(s=>s.changed);
  const submit=(keep:boolean)=>void run("repair",{entries:[{id,kind,message,keep,accounts:keep ? undefined : selected,policy:!keep && policyChanged ? {...change.policy,order} : undefined}]});
  const actions=<div className="review-actions">
    <button disabled={busy} onClick={()=>submit(true)}>保留原设置</button>
    <button className="sc-primary" disabled={busy || (!!accounts.length && (!modified || !order.length))} onClick={()=>submit(false)}>确认变更</button>
  </div>;
  return <section className="sc-record">
    <div className="review-head">
      <CreatorAvatar id={id} name={name} profileId={profileId} mediaAccess={mediaAccess}/>
      <div className="sc-fill"><strong>{name} · {kind==="rename" ? "画师改名" : kind==="urls" ? "账号变更" : "来源失效"}</strong>
        <small>{accounts.length ? "账号可多选。仅绑定不会启用下载。" : message}</small>
      </div>
      {!accounts.length && actions}
    </div>
    {accounts.map(({provider,options})=><div className="review-site" key={provider} role="group" aria-label={label(provider)}>
      <strong>{label(provider)}</strong>
      {options.map(({tag,current,owner,proposed})=>{
        const tags=selected[provider] ?? [];
        const on=tags.includes(tag);
        return <span className="review-option" key={tag}>
          <button data-review-key={changeKey} data-review-provider={provider} data-review-tag={tag}
            disabled={busy || !!owner} aria-pressed={on} title={owner ? "已关联 "+owner : tag}
            onClick={()=>setSelected(previous=>{
              const currentTags=previous[provider] ?? [];
              return {...previous,[provider]:currentTags.includes(tag) ? currentTags.filter(t=>t!==tag) : [...currentTags,tag]};
            })}>
            {on && <Check size={14}/>}{formatAccount(provider,tag)}{current && <small>当前</small>}
            {!proposed && <small>来源已移除</small>}
          </button>
          {owner && <span className="review-owner" tabIndex={0} title={"已关联画师："+owner} aria-label={"已关联画师："+owner}>
            <TriangleAlert size={13}/>已关联其他画师</span>}
        </span>;
      })}
    </div>)}
    {!!accounts.length && <div className="review-site" role="group" aria-label="此画师的下载站">
      <strong>下载站</strong>
      {[...order,...(order.includes("gallery") ? [...PRIMARY_SYNC_PROVIDERS, "gallery" as const] : PRIMARY_SYNC_PROVIDERS).filter(key=>!order.includes(key))].map(key=>
        <label key={key}><input type="checkbox" checked={order.includes(key)} disabled={busy}
          onChange={()=>setOrder(order.includes(key) ? order.filter(p=>p!==key) : [...order,key])}/> {sites[key]}</label>)}
      <small>{!order.length ? "请至少选择一个下载站" : change.policy.mode==="all" ? "下载所有勾选站点" : "按勾选顺序回退"}</small>
    </div>}
    {!!accounts.length && <div className="review-bottom">
      <small>{summaries.map(s=>s.text).join(" · ")}{!modified && " · 未更改"}</small>{actions}
    </div>}
  </section>;
}

type AccountUpdate = { id: string; provider: string; tag: string; enabled: boolean };

function accountUpdateKey({ id, provider, tag }: AccountUpdate) {
  return JSON.stringify([id, provider, tag]);
}

function AccountConfirmation({ updates, names, busy, close, apply }: {
  updates: AccountUpdate[];
  names: Map<string, string>;
  busy: boolean;
  close: () => void;
  apply: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState<"全部" | "解除" | "绑定">("全部");
  const groups = useMemo(() => {
    const removed = updates.filter(update => !update.enabled);
    const added = updates.filter(update => update.enabled);
    return { 全部: [...removed, ...added], 解除: removed, 绑定: added };
  }, [updates]);
  const total = updates.length.toLocaleString("zh-CN");
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLButtonElement>(".review-return")?.focus({ preventScroll: true });
    return () => element.close();
  }, []);

  return createPortal(
    <dialog className="review-confirm" ref={dialog} aria-labelledby="review-confirm-title"
      onCancel={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) close();
      }}
      onClick={event => {
        if (busy || event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      <header>
        <h2 id="review-confirm-title">确认账号变更</h2>
        <button aria-label="关闭" disabled={busy} onClick={close}><X size={16}/></button>
      </header>
      <div className="review-summary">
        <span>共 {total} 项 · <span className="review-remove">解除 {groups.解除.length.toLocaleString("zh-CN")}</span> · <span className="review-add">绑定 {groups.绑定.length.toLocaleString("zh-CN")}</span></span>
        {updates.length > 1 && <div role="group" aria-label="筛选明细，不改变提交范围">
          {(["全部", "解除", "绑定"] as const).map(value =>
            <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}
              disabled={busy || !groups[value].length}>{value}</button>)}
        </div>}
      </div>
      <div className="review-columns" aria-hidden="true"><span>画师</span><span>平台账号</span><span>变更</span></div>
      <div key={filter} className="review-confirm-list" role="region" aria-label="即将应用的变更" tabIndex={0}>
        <ReviewList items={groups[filter]} estimate={44} itemKey={accountUpdateKey}
          render={update => {
            const { id, provider, tag, enabled } = update;
            const name = names.get(id) ?? id;
            const providerLabel = sites[provider as Provider] ?? provider;
            const account = provider === "pixiv"
              ? tag.replace(/^https?:\/\/(?:www\.)?pixiv\.net\/(?:[a-z]+\/)?users\//, "")
              : provider === "x"
                ? tag.replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//, "@")
                : provider === "bluesky"
                  ? tag.replace(/^https?:\/\/(?:www\.)?bsky\.app\/profile\//, "@")
                  : provider === "bilibili"
                    ? tag.replace(/^https?:\/\/space\.bilibili\.com\//, "UID ")
                    : tag.replace(/^https?:\/\//, "");
            return <div className="review-update" key={accountUpdateKey(update)}>
              <span title={name}>{name}</span>
              <span title={tag}><span>{providerLabel} · </span>{account}</span>
              <span className={enabled ? "review-add" : "review-remove"}>{enabled ? "＋ 绑定" : "× 解除"}</span>
            </div>;
          }}/>
      </div>
      <footer>
        <button className="review-return" disabled={busy} onClick={close}>返回修改</button>
        <button disabled={busy || !updates.length} onClick={() => void apply()}>
          {busy ? "应用中…" : (filter === "全部" ? "确认应用" : "应用全部") + " (" + total + ")"}
        </button>
      </footer>
    </dialog>, document.body,
  );
}

export function CreatorInbox({ showConfirmed,openDiagnostics,reviews, creators, busy, select, run, decide,profileId,mediaAccess }: Props) {
  const { works, changes, failures } = reviews;
  const [category, setCategory] = useState<"changes"|"works"|"failures">(
    showConfirmed ? "failures" : changes.length ? "changes" : works.length ? "works" : failures.length ? "failures" : "changes",
  );
  const [selections,setSelections]=useState<ChangeSelections>({});
  const [orders,setOrders]=useState<Record<string,Provider[]>>({});
  const [confirmOpen,setConfirmOpen]=useState(false);
  const drag=useRef<{pointerId:number;key:string;provider:string;tag:string;selected:boolean}|null>(null);
  const suppressPointerClick=useRef(false);
  const changeByKey = useMemo(
    () => new Map(changes.map((change) => [changeSelectionKey(change), change])),
    [changes],
  );
  const accountChanges = useMemo(
    () => changes.filter((change) => change.kind === "urls"),
    [changes],
  );
  const names = useMemo(
    () => new Map(creators.map((c) => [c.id, c.name])),
    [creators],
  );
  useEffect(()=>{
    // Drafts survive virtual rows unmounting and expire with their findings.
    const prune = <T,>(drafts: Record<string,T>) =>
      Object.fromEntries(Object.entries(drafts).filter(([key])=>changeByKey.has(key)));
    setSelections(prune<AccountSelection>);
    setOrders(prune<Provider[]>);
  },[changeByKey]);
  useEffect(()=>{
    const stop=(event:PointerEvent)=>{
      if(drag.current?.pointerId===event.pointerId){
        drag.current=null;
        window.setTimeout(()=>{suppressPointerClick.current=false;},0);
      }
    };
    const cancel=()=>{drag.current=null;suppressPointerClick.current=false;};
    window.addEventListener("pointerup",stop);
    window.addEventListener("pointercancel",cancel);
    window.addEventListener("blur",cancel);
    return ()=>{
      window.removeEventListener("pointerup",stop);
      window.removeEventListener("pointercancel",cancel);
      window.removeEventListener("blur",cancel);
    };
  },[]);
  const setOption=(key:string,provider:string,tag:string,enabled:boolean)=>{
    const change=changeByKey.get(key);
    if(!change)return;
    setSelections(current=>{
      const selection=current[key] ?? initialSelection(change);
      const tags=selection[provider] ?? [];
      if(tags.includes(tag)===enabled)return current;
      return {...current,[key]:{...selection,[provider]:enabled ? [...tags,tag] : tags.filter(value=>value!==tag)}};
    });
  };
  const optionFromTarget=(target:EventTarget|null)=>{
    if(!(target instanceof Element))return null;
    const button=target.closest<HTMLButtonElement>("button[data-review-key]");
    if(!button || button.disabled)return null;
    const {reviewKey,reviewProvider,reviewTag}=button.dataset;
    return reviewKey && reviewProvider && reviewTag ? {button,key:reviewKey,provider:reviewProvider,tag:reviewTag} : null;
  };
  const beginDrag=(event:ReactPointerEvent<HTMLDivElement>)=>{
    if(event.pointerType!=="mouse" || event.button!==0)return;
    const option=optionFromTarget(event.target);
    if(!option)return;
    event.preventDefault();
    const selected=option.button.getAttribute("aria-pressed")!=="true";
    drag.current={pointerId:event.pointerId,key:option.key,provider:option.provider,tag:option.tag,selected};
    suppressPointerClick.current=true;
    setOption(option.key,option.provider,option.tag,selected);
  };
  const continueDrag=(event:ReactPointerEvent<HTMLDivElement>)=>{
    const current=drag.current;
    if(!current || current.pointerId!==event.pointerId || !(event.buttons&1))return;
    const option=optionFromTarget(event.target);
    if(!option)return;
    if(option.key===current.key && option.provider===current.provider && option.tag===current.tag)return;
    current.key=option.key;
    current.provider=option.provider;
    current.tag=option.tag;
    setOption(option.key,option.provider,option.tag,current.selected);
  };
  const suppressDragClick=(event:ReactMouseEvent<HTMLDivElement>)=>{
    if(event.detail===0 || !suppressPointerClick.current || !optionFromTarget(event.target))return;
    suppressPointerClick.current=false;
    event.preventDefault();
    event.stopPropagation();
  };
  const selectedAccountChangeCount=useMemo(()=>Object.entries(selections).reduce((count,[key,selection])=>{
    const change=changeByKey.get(key);
    return change?.kind==="urls" ? count+changedAccountCount(change,selection) : count;
  },0),[changeByKey,selections]);
  const selectAllChanges=()=>setSelections(Object.fromEntries(accountChanges.map(change=>
    [changeSelectionKey(change),proposedSelection(change)])));
  const clearChanges=()=>setSelections({});
  const selectedChanges=useMemo(()=>!confirmOpen ? [] : accountChanges.flatMap(change=>{
    const selection=selections[changeSelectionKey(change)];
    if(!selection)return [];
    const updates=change.accounts.flatMap(({provider,options})=>options.flatMap(option=>{
      if(option.owner)return [];
      const enabled=(selection[provider] ?? []).includes(option.tag);
      if(option.current===enabled)return [];
      return [{provider,tag:option.tag,enabled}];
    }));
    if (!updates.length) return [];
    return [{id:change.id,kind:change.kind,message:change.message,
      accounts:Object.fromEntries(change.accounts.map(({provider})=>[provider,selection[provider] ?? []])),updates}];
  }),[confirmOpen,accountChanges,selections]);
  const updates=useMemo(()=>selectedChanges.flatMap(({id,updates})=>
    updates.map(update=>({id,...update}))),[selectedChanges]);
  const applySelectedChanges=async()=>{
    if(!selectedChanges.length)return;
    await run("repair",{entries:selectedChanges.map(({id,kind,message,accounts})=>({id,kind,message,accounts}))});
    setConfirmOpen(false);
  };
  const categories = { works: "作品", changes: "社交账号", failures: "已确认失效" } as const;
  return (
    <div className="review-inbox" onPointerDown={beginDrag} onPointerMove={continueDrag} onClickCapture={suppressDragClick}>
      <div className="sc-tools">
        {(["works", "changes", "failures"] as const).map((key) => (
          <button key={key} className={key==="failures" && failures.length?"sc-chip has-confirmed":"sc-chip"} aria-pressed={category === key} onClick={() => setCategory(key)}>
            {categories[key]} {reviews[key].length}
          </button>
        ))}
        <small className="source-hint">仅展示接口明确确认且复核一致的失效来源</small>
      </div>
      {category === "works" &&
        (works.length ? (
          <>
            <div className="sc-tools">
              <small className="sc-fill">未确认的作品不会进入图库</small>
              <button title="以后同步也会永久跳过" disabled={busy} onClick={() => decide(works, true)}>
                全部忽略作品
              </button>
              <button className="sc-soft" disabled={busy} onClick={() => decide(works, false)}>
                全部入库作品
              </button>
            </div>
            {works.map((plan) => (
              <ReviewWorks
                key={plan.planId}
                plan={plan}
                name={names.get(plan.id) ?? plan.id}
                busy={busy}
                select={select}
                run={run}
              />
            ))}
          </>
        ) : (
          <div className="sc-empty">
            暂无待审核作品<small>未确认的作品不会进入图库</small>
          </div>
        ))}
      {category !== "works" && !reviews[category].length && <div className="sc-empty">暂无{categories[category]}</div>}
      {category === "changes" &&
        <>
        {!!accountChanges.length && <div className="sc-tools">
          <small className="sc-fill">按住鼠标左键拖选；已关联其他画师的账号不会被接管</small>
          <button disabled={busy} onClick={selectAllChanges}>全选变更</button>
          <button disabled={busy || selectedAccountChangeCount===0} onClick={clearChanges}>清空选择</button>
          <button className="sc-primary" disabled={busy || selectedAccountChangeCount===0} onClick={()=>setConfirmOpen(true)}>
            <Check size={15}/> 确认应用所选变更 ({selectedAccountChangeCount})
          </button>
        </div>}
        <ReviewList items={changes} estimate={240} itemKey={changeSelectionKey} render={change => {
          const key = changeSelectionKey(change);
          return (
          <ReviewChange key={key} changeKey={key}
            change={change} name={names.get(change.id) ?? change.id} profileId={profileId}
            mediaAccess={mediaAccess} busy={busy} run={run}
            order={orders[key] ?? change.policy.order} setOrder={order=>setOrders(current=>({...current,[key]:order}))}
            selected={selections[key] ?? initialSelection(change)}
            setSelected={update=>setSelections(current=>({
              ...current,[key]:update(current[key] ?? initialSelection(change)),
            }))}/>
          );
        }}/>
        </>}
      {confirmOpen && <AccountConfirmation updates={updates} names={names} busy={busy}
        close={() => setConfirmOpen(false)} apply={applySelectedChanges}/>}
      {category==="failures" && <ConfirmedSources {...{reviews,creators,busy,select,run,profileId,mediaAccess,openDiagnostics}}/>}
    </div>
  );
}
