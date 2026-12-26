import { SiteLogo } from "./SiteLogo";
import { useState } from "react";
import { sites } from "../../server/subscription";
import type { CreatorDirectory, CreatorReviews } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { CreatorAvatar } from "./CreatorAvatar";
import "./site-accounts.css";

type Issue=CreatorReviews["failures"][number];
export type Diagnostics=Pick<CreatorReviews,"diagnostics"|"legacy"|"failures"|"updated">;
type Context={
  creators:CreatorDirectory["creators"]; profileId:string; mediaAccess:MediaAccess|null;
  reviews:Diagnostics; busy:boolean;
};
const clock=new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
export function checkTime(value:number) {
  const date=new Date(value);
  const today=date.toDateString()===new Date().toDateString();
  return (today?"今天":date.toLocaleDateString("zh-CN",{month:"long",day:"numeric"}))+" "+clock.format(date);
}

function Original({item}:{item:Issue}) {
  const {provider,tag}=item;
  const href=provider==="gelbooru"?"https://gelbooru.com/index.php?page=post&s=list&tags="+encodeURIComponent(tag)
    :provider==="danbooru"?"https://danbooru.donmai.us/posts?tags="+encodeURIComponent(tag)
    :provider==="pixiv" && /^\d+$/.test(tag)?"https://www.pixiv.net/users/"+tag:tag;
  if(!URL.canParse(href)) return null;
  const url=new URL(href);
  if(url.protocol!=="https:" || url.username || url.password) return null;
  return <a href={url.href} target="_blank" rel="noopener noreferrer">查看原页 ↗</a>;
}

export function ConfirmedSources({reviews,creators,profileId,mediaAccess,busy,run,openDiagnostics,select}:Context & {
  run:(action:string,payload:Record<string,unknown>)=>Promise<void>;openDiagnostics:()=>void;select:(id:string)=>void;
}) {
  const {diagnostics,legacy,failures}=reviews;
  const summary=[
    diagnostics.length && diagnostics.length+" 个站点故障（"+diagnostics.reduce((n,g)=>n+g.items.length,0)+" 个来源）",
    legacy.length && legacy.length+" 条原因未知旧记录",
  ].filter(Boolean).join("及");
  const people=new Map(creators.map(c=>[c.id,c]));
  return <>
    {failures.map(item=>{
      const {id,provider,tag,checked,reason,success}=item;
      const person=people.get(id);
      const decide=(disable:boolean)=>void run("reviewSource",{id,provider,tag,checked,disable});
      return <section className="sc-record source-review" key={JSON.stringify([id,provider,tag])}>
        <div className="sc-row">
          <CreatorAvatar {...{id,profileId,mediaAccess}} name={person?.name??id} avatar={person?.avatar} tone={id.charCodeAt(0)%3}/>
          <div className="sc-fill">
            <button className="sc-name" onClick={()=>select(id)}>{person?.name??id}</button>
            <small>{sites[provider]} · {tag} <span className="sc-state failed">{reason}</span></small>
          </div>
          <div className="sc-actions">
            <button className="sc-link ignore-source" disabled={busy} onClick={()=>decide(false)}>忽略</button>
            <Original item={item}/>
            <button className="sc-danger" disabled={busy} onClick={()=>decide(true)}>停用此来源</button>
          </div>
        </div>
        <div className="source-evidence">用户接口明确返回「{reason}」</div>
        <small>{checkTime(checked)} 复核一致 · 上次成功 {success?checkTime(success):"暂无记录"}</small>
      </section>;
    })}
    {summary && <div className="sc-record sc-row source-guide"><small className="sc-fill">来源诊断中另有 {summary}，已保留订阅</small>
      <button className="sc-link" onClick={openDiagnostics}>查看来源诊断 →</button></div>}
  </>;
}

export type CheckProgress={site:string;done:number;total:number};
export function SourceDiagnostics({reviews,creators,profileId,mediaAccess,busy,network,openReview,check,progress}:Context & {
  network:()=>void; openReview:()=>void; check:(site:string)=>void; progress?:CheckProgress;
}) {
  const [expanded,setExpanded]=useState(new Set<string>());
  const people=new Map(creators.map(c=>[c.id,c]));
  const {diagnostics,legacy,failures}=reviews;
  const first=failures[0];
  const label=(site:string,title:string)=>progress?.site===site?"检查中 "+progress.done+"/"+progress.total:title;
  return <>
    {diagnostics.map(({site,items,started,updated,attempts,successes})=>{
      const all=expanded.has(site);
      const reason=items.every(row=>row.reason===items[0].reason)?items[0].reason:"多种请求异常";
      return <section className="sc-record source-site" key={site}>
        <div className="sc-row">
          <SiteLogo site={site} />
          <div className="sc-fill"><strong>{site}</strong> <span className="sc-state paused">{reason} · {items.length} 个来源</span>
            <small>{checkTime(started)} 至 {new Date(started).toDateString()===new Date(updated).toDateString()?clock.format(updated):checkTime(updated)} · 同站检查 {attempts} 次，成功 {successes} 次 · 暂不影响订阅状态</small>
          </div>
          <button onClick={network}>检查网络</button>
          <button className="sc-primary" disabled={busy} aria-busy={progress?.site===site} onClick={()=>check(site)}>{label(site,"重新检查站点")}</button>
        </div>
        <details className="source-list">
          <summary>受影响的来源 ({items.length})</summary>
          {(all?items:items.slice(0,5)).map(item=>{
            const {id,tag,checked,elapsed}=item;
            const person=people.get(id);
            return <div className="sc-row" key={JSON.stringify([id,item.provider,tag])}>
              <CreatorAvatar {...{profileId,mediaAccess,id}} name={person?.name??id} avatar={person?.avatar} tone={id.charCodeAt(0)%3}/>
              <span className="sc-fill">{person?.name??id} · {tag}</span>
              <small>{checkTime(checked)} · {item.reason} {elapsed<1000?elapsed+" 毫秒":Number((elapsed/1000).toFixed(1))+" 秒"}</small>
              <Original item={item}/>
            </div>;
          })}
          {items.length>5 && <button className="sc-link" aria-expanded={all} onClick={()=>{
            const next=new Set(expanded);
            if(all) next.delete(site); else next.add(site);
            setExpanded(next);
          }}>{all?"收起":"展开其余 "+(items.length-5)+" 个受影响来源 ▸"}</button>}
        </details>
      </section>;
    })}
    {!!legacy.length && <div className="sc-record sc-row source-guide"><span className="sc-fill"><strong>历史未知记录 · {legacy.length} 条</strong>{"\u3000"}仅记录过失败次数，已保留订阅</span>
      <button disabled={busy} onClick={()=>check("legacy")}>{label("legacy","分批复查")}</button></div>}
    {first && <div className="sc-record sc-row source-guide"><strong className="sc-fill"><span className="source-dot">●</span> {first.site} · {people.get(first.id)?.name??first.id} · {first.reason==="账号已注销"?"已确认注销":"已确认 · "+first.reason}</strong>
      <button className="sc-link" onClick={openReview}>前往待审核 ({failures.length}) →</button></div>}
    {!diagnostics.length && !legacy.length && !first && <div className="sc-empty">暂无来源异常</div>}
  </>;
}
