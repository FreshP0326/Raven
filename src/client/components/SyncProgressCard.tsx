import { useState } from "react";
import { Check, ChevronDown, ChevronRight, CirclePause, CirclePlay, Download, ScanSearch, Save } from "lucide-react";
import { sites } from "../../server/subscription";
import type { CreatorTaskList } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { mediaUrl } from "../media";
import { CreatorAvatar } from "./CreatorAvatar";
import "./sync-progress.css";

type Progress = NonNullable<CreatorTaskList["progress"]>;
type Props = {
  progress: Progress;
  profileId: string;
  mediaAccess: MediaAccess | null;
  busy: boolean;
  select: (id: string) => void;
  run: (action: string, payload: Record<string, unknown>) => Promise<void>;
};

function Miniature({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <Check size={14} /> :
    <img loading="lazy" alt="" width={18} height={18} src={src} onError={() => setFailed(true)} />;
}

const shortId = (id: string) => "#" + (id.length > 18 ? id.slice(0, 12) + "…" : id);

export function SyncProgressCard({ progress: p, profileId, mediaAccess, busy, select, run }: Props) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const batch = p.count > 1;
  const percent = p.total ? Math.floor(p.processed * 100 / p.total) : 0;
  const reused = p.processed - p.added - p.upgraded;
  const items = p.items.slice(all ? 0 : -6).reverse();
  const action = p.paused ? "已暂停" : p.failed ? "同步失败" : p.total === undefined ? "正在扫描作品"
    : p.phase === "index" ? "正在核对原图" : p.downloading.length ? "正在下载 " + p.downloading.map(shortId).join("、")
    : p.phase === "save" ? "正在入库" : "正在核对作品";
  const Icon = p.downloading.length ? Download : p.phase === "save" ? Save : ScanSearch;
  const resume = p.paused || p.failed;
  const controls = <div className="sp-controls">
    {p.taskId && resume && <button className="sc-link sp-cancel" disabled={busy}
      onClick={() => void run("cancel", { id: p.taskId })}>取消当前</button>}
    <button disabled={busy} onClick={() => void run(resume ? "resume" : "pause",
      p.taskId ? { id:p.taskId, wholeBatch:true } : { creatorId:p.id })}>
      {resume ? <CirclePlay size={15} /> : <CirclePause size={15} />}
      {p.failed ? "重试" : p.paused ? "恢复" : "暂停"}
    </button>
  </div>;
  const dot = <i className="sp-dot" aria-hidden="true" />;
  return <section className={"sync-progress" + (batch ? " sp-batch" : "")} data-stopped={resume} aria-label="同步进度">
    {batch && <div className="sp-top">
      {dot}<strong>{p.paused ? "批次已暂停" : p.failed ? "画师同步失败" : p.scheduled ? "定时同步中" : "批量同步中"}</strong>
      <span className="sp-tag sp-accent">第 {p.position} / {p.count} 位画师</span>
      {p.next && <span className="sp-next" title={p.next}>下一位：{p.next}</span>}
      {controls}
    </div>}
    <div className="sp-panel">
      <div className="sp-body">
        <CreatorAvatar id={p.id} name={p.name} profileId={profileId} mediaAccess={mediaAccess}/>
        <div className="sp-main">
          <div className="sp-title">
            {!batch && dot}
            <button className="sc-name" title={p.name} onClick={() => select(p.id)}><strong>{p.name}</strong></button>
            {p.provider && <span className="sp-tag sp-site">{sites[p.provider]}</span>}
            <span className="sp-numbers">{p.total === undefined ? "已发现 " + p.discovered + " 张" :
              "已处理 " + p.processed + " / " + p.total + " 张 · " + percent + "%"}</span>
            {!batch && controls}
          </div>
          <div className="sp-track" role="progressbar" aria-label={p.name + " 同步进度"}
            aria-valuenow={p.total === undefined ? undefined : percent}>
            <div className={p.total === undefined ? "sp-scan" : ""} style={p.total === undefined ? undefined : { transform: `scaleX(${Math.max(0, Math.min(1, percent / 100))})` }} />
          </div>
          <div className="sp-status">
            <span><Icon size={15} />{action}</span>
            <div className="sp-counts">
              <span className="sp-tag sp-accent">新增 {p.added}</span>
              <span className="sp-tag">复用 {reused}</span>
              {p.upgraded > 0 && <span className="sp-tag">升级 {p.upgraded}</span>}
              <span className={"sp-tag " + (p.failures.length ? "sp-error" : "sp-zero")}>失败 {p.failures.length}</span>
            </div>
          </div>
        </div>
      </div>
      <div className="sp-footer">
        <div className="sp-title">
          <button className="sc-link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}最近完成
          </button>
          <button className="sc-link" disabled={!p.processed && !p.failures.length} aria-expanded={open && all}
            onClick={() => { setAll(!open || !all); setOpen(true); }}>
            {open && all ? "只看最近" : "查看全部 " + (p.processed+p.failures.length) + " 张"}<ChevronRight size={14}/>
          </button>
        </div>
        {open && <div className={"sp-items" + (all ? " sp-list" : "")}>
          {p.failures.map(({id,reason},i)=><span className="sp-item sp-error" key={i} title={reason}>
            失败 {shortId(id)}{all && " · " + reason}
          </span>)}
          {items.map(({id,page,provider,result})=>
            <span className={"sp-item"+(result ? "" : " sp-reuse")} key={provider+":"+id+":"+page}
              title={sites[provider]+" #"+id}>
              {result ? <Miniature src={mediaUrl(result.uid,result.time,"thumbnail",mediaAccess)}/> : "已复用 "}
              {result?.upgrade && "已升级 "}{all && sites[provider]+" "}{shortId(id)}{page !== undefined && " · P"+(page+1)}
            </span>)}
          {!items.length && !p.failures.length && <span>暂无完成记录</span>}
        </div>}
      </div>
    </div>
  </section>;
}
