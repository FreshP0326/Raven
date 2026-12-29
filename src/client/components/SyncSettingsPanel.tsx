import type { PublicationStatus } from "../../server/publication-backfill";
import { SavedContext } from "../settings-save";
import { useContext, useEffect, useState, useRef } from "react";
import { ArrowUp, ArrowDown, Clock, ArrowRight, GripVertical, Inbox, Minus, Plus, UserRound } from "lucide-react";
import type { AvatarPolicy, AvatarSite, SyncSettings } from "../../server/vault/index";
import { avatarSites, DEFAULT_AVATAR_ORDER } from "../../server/avatar-sites";
import { api } from "../api";
import { notifySyncActivityChanged } from "../sync-status";
import type { NetworkSettings } from "../../server/network-settings";
import { SyncTools } from "./SyncTools";

import { PRIMARY_SYNC_PROVIDERS, sites, type Provider, type Subscription } from "../../server/subscription";
import { Row, Segment, Slider, Toggle } from "./SettingControls";

type Props = {
  onTools: () => void;
  onNavigate?: (section: "network" | "index") => void;
  profileName?: string;
  profileId?: string;
  conversion: boolean;
  onImported?: () => void | Promise<void>;
};

function Stepper({ label, value, min, max, step = 1, save }: {
  label: string; value: number; min: number; max: number; step?: number; save: (v: number) => void;
}) {
  return <div className="pref-step">
    <button type="button" aria-label={"减少" + label} disabled={value <= min}
      onClick={() => save(Math.max(min,Number((value - step).toFixed(2))))}><Minus size={14}/></button>
    <input key={value} type="number" aria-label={label} defaultValue={value} required min={min} max={max} step={step}
      style={{width: Math.max(3, String(max).length + (step < 1 ? 4 : 1)) + "ch"}}
      onKeyDown={e => { if(e.key === "Enter") e.currentTarget.blur(); }}
      onBlur={e => {
        const input = e.currentTarget;
        if(input.validity.valid && input.valueAsNumber !== value) save(input.valueAsNumber);
        input.value = String(value);
      }}/>
    <button type="button" aria-label={"增加" + label} disabled={value >= max}
      onClick={() => save(Math.min(max,Number((value + step).toFixed(2))))}><Plus size={14}/></button>
  </div>;
}

function publicationRequest(profileId: string, action: "publicationStart" | "publicationStop" | "publicationStatus", signal?: AbortSignal) {
  return api<PublicationStatus>("/api/admin/creators", { method: "POST", headers: { "x-raven-admin": "1" },
    body: JSON.stringify({ profileId, action }), signal });
}

function PublicationTask({ profileId }: { profileId: string }) {
  const [status, setStatus] = useState<PublicationStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = status?.state === "running";

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await publicationRequest(profileId, "publicationStatus", controller.signal);
        if (controller.signal.aborted) return;
        setStatus(next);
        setError("");
        if (next.state !== "running") return;
      } catch {
        if (controller.signal.aborted) return;
        setError("读取补齐进度失败，稍后重试");
      }
      timer = setTimeout(refresh, 2000);
    }
    if (!busy) void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [profileId, busy]);

  async function toggle() {
    setBusy(true);
    setError("");
    try {
      setStatus(await publicationRequest(profileId, running ? "publicationStop" : "publicationStart"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  const labels = { idle: "", running: "正在补齐", stopped: "已停止", completed: "已完成", failed: "任务中断，可重新开始" };
  return <>
    <Row label="补齐发布时间" hint="仅查询缺少发布时间的作品，不下载图片。">
      <button type="button" className="security-button" disabled={busy || !status} onClick={() => void toggle()}>
        {running ? "停止补齐" : "开始补齐"}
      </button>
    </Row>
    {error && <p role="alert">{error}</p>}
    {status && status.state !== "idle" && <p role="status">
      {labels[status.state]} · 已检查 {status.checked} · 已补齐 {status.updated} · 查询失败 {status.failed} · 未查到 {status.missing} · 无可用来源 {status.unsupported}
    </p>}
  </>;
}

function RetryTasks({profileId}: {profileId:string}) {
  const [summary,setSummary] = useState("");
  const [busy,setBusy] = useState(false);
  const [confirming,setConfirming] = useState(false);
  async function retry(){
    setConfirming(false);
    setSummary("");
    setBusy(true);
    try{
      await api("/api/admin/creators",{method:"POST",headers:{"x-raven-admin":"1"},
        body:JSON.stringify({profileId,action:"retryFailed"})});
      notifySyncActivityChanged();
      setSummary("已请求重试");
    }catch(reason){setSummary(reason instanceof Error ? reason.message : "重试失败");}
    finally{setBusy(false);}
  }
  return <>
    <Row label="重试失败任务" hint="重新执行当前库中失败的同步和转换任务。">
      {confirming ? <div className="sync-actions">
        <button className="security-button" onClick={() => setConfirming(false)}>取消</button>
        <button className="security-button" onClick={() => void retry()}>确认全部重试</button>
      </div> : <button className="security-button" disabled={busy} onClick={() => setConfirming(true)}>{busy ? "提交中…" : "重试"}</button>}
    </Row>
    {summary && <p role="status">{summary}</p>}
  </>;
}

function Sources({ policy, includeVideos, maxItems, save, saveVideos, saveMaxItems }: {
  policy: Subscription;
  includeVideos: boolean;
  maxItems: number;
  save: (next: Subscription) => void;
  saveVideos: (next: boolean) => void;
  saveMaxItems: (next: number) => void;
}) {
  const {order, mode, review} = policy;
  const drag = useRef<number | null>(null);
  const visibleProviders: Provider[] = order.includes("gallery") ? [...PRIMARY_SYNC_PROVIDERS, "gallery"] : [...PRIMARY_SYNC_PROVIDERS];
  const providers = [...order, ...visibleProviders.filter(key => !order.includes(key))];
  function move(from: number, to: number) {
    if(from === to || !order[from] || !order[to]) return;
    const next = [...order];
    next.splice(from,1);
    next.splice(to,0,order[from]);
    save({...policy,order:next});
  }
  return <section className="settings-card">
    <h2><Inbox size={16}/>来源与入库</h2>
    <Row label="默认下载站" hint="选择后只从该站下载。其他绑定仅保存资料，可单独为画师启用。">
      <select aria-label="默认下载站" value={order.length===1 ? order[0] : ""}
        onChange={event=>save({...policy,mode:"priority",order:[event.currentTarget.value as Provider]})}>
        {order.length>1 && <option value="" disabled>自定义多站</option>}
        {visibleProviders.map((key)=><option key={key} value={key}>{sites[key]}</option>)}
      </select>
    </Row>
    <details className="pref-details"><summary>自定义全局下载站 · {order.map(key=>sites[key]).join(" → ")}</summary>
    <Row label="来源策略"><Segment label="来源策略" options={[["priority","按优先级"],["all","全部尝试"]]}
      value={mode} onChange={mode => save({...policy,mode})}/></Row>
    <p className="sync-note">{mode === "priority" ? "首选未绑定或不可用时回退，无新作时结束。" : "检查所有已选且已绑定的来源，合并同图版本。"}</p>
    {providers.map((key,i) => {
      const enabled = order.includes(key);
      const sortable = mode === "priority" && enabled;
      return <div className="pref-source" key={key}
        onDragOver={e => { if(sortable && drag.current !== null) e.preventDefault(); }}
        onDrop={e => {
          e.preventDefault();
          if(sortable && drag.current !== null) move(drag.current,i);
          drag.current = null;
        }}>
        {sortable && <span className="pref-handle" draggable onDragStart={e => {
          drag.current = i;
          e.dataTransfer.setData("text/plain",key);
          e.dataTransfer.effectAllowed = "move";
        }} onDragEnd={() => {drag.current = null;}}><GripVertical size={16}/></span>}
        <button role="checkbox" aria-checked={enabled} className="pref-check"
          disabled={enabled && order.length === 1} title={enabled && order.length === 1 ? "至少保留一个来源" : undefined}
          onClick={() => save({...policy,order:enabled ? order.filter(k => k !== key) : [...order,key]})}>
          <span aria-hidden="true">{enabled ? "✓" : ""}</span>{sites[key]}
        </button>
        {sortable && <>
          {!i && <span className="pref-pill">首选</span>}
          <button aria-label={"上移 " + sites[key]} disabled={!i} onClick={() => move(i,i-1)}><ArrowUp size={15}/></button>
          <button aria-label={"下移 " + sites[key]} disabled={i === order.length-1} onClick={() => move(i,i+1)}><ArrowDown size={15}/></button>
        </>}
      </div>;
    })}
    </details>
    <Row label="新作品处理"><Segment label="新作品处理" options={[["auto","自动入库"],["review","进入待审核"]]}
      value={review ? "review" : "auto"} onChange={v => save({...policy,review:v === "review"})}/></Row>
    <Row label="社交平台同步视频" hint="X、Misskey、Mastodon、Bluesky、Bilibili 默认仅下载创作者发布的图片；开启后同时下载视频。">
      <Toggle label="社交平台同步视频" value={includeVideos} onChange={saveVideos}/>
    </Row>
    <Row label="每次同步上限" hint="单次同步最多处理的作品数，0 表示不限制。超出的作品留到下次同步。">
      <Stepper label="每次同步上限" value={maxItems} min={0} max={100000} save={saveMaxItems}/>
    </Row>
  </section>;
}

type AvatarStatus = {
  running: boolean;
  queued: number;
  completed: number;
  failed: number;
  currentName: string | null;
};

function AvatarSettingsCard({
  profileId,
  policy,
  busy,
  save,
  onImported,
}: {
  profileId: string;
  policy: AvatarPolicy;
  busy: boolean;
  save: (next: AvatarPolicy) => void;
  onImported?: () => void | Promise<void>;
}) {
  const { order, autoFetchOnImport } = policy;
  const drag = useRef<number | null>(null);
  const [status, setStatus] = useState<AvatarStatus | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [note, setNote] = useState("");
  const [pollEpoch, setPollEpoch] = useState(0);
  const wasActive = useRef(false);
  const sitesList = [...order, ...DEFAULT_AVATAR_ORDER.filter((key) => !order.includes(key))];

  function move(from: number, to: number) {
    if (from === to || !order[from] || !order[to]) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, order[from]);
    save({ ...policy, order: next });
  }

  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  useEffect(() => {
    let timer: number | undefined;
    let isActive = false;
    const controller = new AbortController();
    async function poll() {
      if (document.hidden) return;
      try {
        const next = await api<AvatarStatus>("/api/admin/creators", {
          method: "POST",
          headers: { "x-raven-admin": "1" },
          body: JSON.stringify({ profileId, action: "avatarStatus" }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setStatus(next);
        isActive = next.running || next.queued > 0;
        if (wasActive.current && !isActive) {
          void onImportedRef.current?.();
          setNote(`头像处理完成 · 已处理 ${next.completed} 位${next.failed ? ` · 失败 ${next.failed} 位` : ""}`);
        }
        wasActive.current = isActive;
        if (isActive) timer = window.setTimeout(poll, 1500);
      } catch {
        // Keep the settings card usable even if polling fails transiently.
      }
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
        timer = undefined;
      } else if (isActive) {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [profileId, pollEpoch]);

  async function trigger(force: boolean) {
    if (actionBusy || busy) return;
    if (force && !window.confirm("重新联网刷新所有已绑定画师的头像？现有头像会被新版本更新。")) return;
    setActionBusy(true);
    setNote("");
    try {
      const res = await api<{ queued: number; status: AvatarStatus }>("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action: "backfillAvatars", force }),
      });
      setStatus(res.status);
      if (res.queued > 0) {
        wasActive.current = true;
        setNote(`已加入队列 ${res.queued} 位画师，正在后台获取`);
        setPollEpoch((n) => n + 1);
      } else {
        setNote(force ? "没有可刷新头像的画师" : "所有已绑定画师都已拥有首选头像");
      }
    } catch (reason) {
      setNote(reason instanceof Error ? reason.message : "启动头像获取失败");
    } finally {
      setActionBusy(false);
    }
  }

  async function cancel() {
    setActionBusy(true);
    try {
      const res = await api<{ status: AvatarStatus }>("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action: "cancelAvatars" }),
      });
      setStatus(res.status);
      wasActive.current = false;
      setNote("已停止后台头像获取");
    } catch (reason) {
      setNote(reason instanceof Error ? reason.message : "停止失败");
    } finally {
      setActionBusy(false);
    }
  }

  const active = Boolean(status && (status.running || status.queued > 0));
  return <section className="settings-card pref-avatar-card">
    <h2><UserRound size={16}/>画师头像</h2>
    <Row label="导入画师时自动获取头像" hint="按下方网站优先顺序在后台抓取真实社交头像，不阻塞导入。">
      <Toggle label="导入画师时自动获取头像" value={autoFetchOnImport}
        onChange={(next) => save({ ...policy, autoFetchOnImport: next })} />
    </Row>
    <div className="pref-avatar-order">
      <p className="sync-note">拖拽或使用上下箭头调整优先顺序。当前顺序：{order.map((key) => avatarSites[key]).join(" → ")}</p>
      {sitesList.map((key: AvatarSite) => {
        const enabled = order.includes(key);
        const indexInOrder = order.indexOf(key);
        return <div className="pref-source" key={key}
          onDragOver={(e) => { if (enabled && drag.current !== null) e.preventDefault(); }}
          onDrop={(e) => {
            e.preventDefault();
            if (enabled && drag.current !== null) move(drag.current, indexInOrder);
            drag.current = null;
          }}>
          {enabled && <span className="pref-handle" draggable onDragStart={(e) => {
            drag.current = indexInOrder;
            e.dataTransfer.setData("text/plain", key);
            e.dataTransfer.effectAllowed = "move";
          }} onDragEnd={() => { drag.current = null; }}><GripVertical size={16}/></span>}
          <button type="button" role="checkbox" aria-checked={enabled} className="pref-check"
            disabled={enabled && order.length === 1}
            title={enabled && order.length === 1 ? "至少保留一个头像网站" : undefined}
            onClick={() => save({
              ...policy,
              order: enabled ? order.filter((k) => k !== key) : [...order, key],
            })}>
            <span aria-hidden="true">{enabled ? "✓" : ""}</span>{avatarSites[key]}
          </button>
          {enabled && <>
            {indexInOrder === 0 && <span className="pref-pill">首选</span>}
            <button type="button" aria-label={"上移 " + avatarSites[key]} disabled={indexInOrder <= 0}
              onClick={() => move(indexInOrder, indexInOrder - 1)}><ArrowUp size={15}/></button>
            <button type="button" aria-label={"下移 " + avatarSites[key]} disabled={indexInOrder === order.length - 1}
              onClick={() => move(indexInOrder, indexInOrder + 1)}><ArrowDown size={15}/></button>
          </>}
        </div>;
      })}
    </div>
    <div className="pref-avatar-actions">
      <button type="button" className="security-button" disabled={busy || actionBusy || active}
        onClick={() => void trigger(false)}>为已有画师补全头像</button>
      <button type="button" className="security-button" disabled={busy || actionBusy || active}
        onClick={() => void trigger(true)}>重新刷新全部头像</button>
      {active && <button type="button" className="security-button" disabled={actionBusy}
        onClick={() => void cancel()}>停止</button>}
    </div>
    {(active || note) && <p role="status" className="sync-note">
      {active && status
        ? `正在获取头像 · 已完成 ${status.completed} · 剩余 ${status.queued}${status.currentName ? ` · 当前：${status.currentName}` : ""}`
        : note}
    </p>}
  </section>;
}

function requestSettings(profileId:string,patch?:Partial<SyncSettings>,signal?:AbortSignal) {
  return api<SyncSettings>("/api/admin/creators",{method:"POST",headers:{"x-raven-admin":"1"},
    body:JSON.stringify({action:"syncSettings",profileId,patch}),signal});
}

const syncTabs = ["规则与调度", "下载", "维护"] as const;

function NetworkLink({onOpen}: {onOpen: () => void}) {
  const [network, setNetwork] = useState<NetworkSettings>();
  useEffect(() => {
    const controller = new AbortController();
    void api<NetworkSettings>("/api/admin/network-settings", {signal: controller.signal})
      .then(value => { if (!controller.signal.aborted) setNetwork(value); })
      .catch(() => { /* The link still works without a summary. */ });
    return () => controller.abort();
  }, []);
  const modes = { direct: "直连", system: "系统代理", manual: "手动代理" };
  const size = network ? network.maxFileSizeBytes / 1024 ** 2 : 0;
  return <Row label="应用代理与连接测试" hint={network
    ? modes[network.proxyMode] + " · 单文件上限 " + (size >= 1024 ? size / 1024 + " GiB" : size + " MiB")
    : "设置应用代理、单文件上限并测试站点连接"}>
    <button className="sync-link" onClick={onOpen}>前往网络与下载 <ArrowRight size={14}/></button>
  </Row>;
}

export function SyncSettingsPanel({onTools,onNavigate,profileName,profileId,conversion,onImported}: Props) {
  const saved = useContext(SavedContext);
  const [tab,setTab] = useState<typeof syncTabs[number]>("规则与调度");
  const [settings,setSettings] = useState<SyncSettings>();
  const [error,setError] = useState("");
  const [revision,setRevision] = useState(0);
  const [busy,setBusy] = useState(false);
  const [custom,setCustom] = useState(false);
  const [windowDraft,setWindowDraft] = useState(false);
  const [failed,setFailed] = useState<Partial<SyncSettings>>();
  useEffect(() => {
    if(!profileId) return;
    const abort = new AbortController();
    void requestSettings(profileId,undefined,abort.signal).then(value => {
      if(!abort.signal.aborted) setSettings(value);
    }).catch(reason => {
      if(!abort.signal.aborted) setError(reason instanceof Error ? reason.message : "读取同步设置失败");
    });
    return () => abort.abort();
  },[profileId,revision]);

  async function save(patch: Partial<SyncSettings>) {
    if(!profileId || busy) return;
    setBusy(true);
    setError("");
    setFailed(undefined);
    try { setSettings(await requestSettings(profileId,patch)); saved(); }
    catch(reason) {
      setFailed(patch);
      setError(reason instanceof Error ? reason.message : "保存同步设置失败");
    } finally { setBusy(false); }
  }

  function fields(s: SyncSettings) {
    const toggle = (key:"enabled"|"catchUp"|"rotate"|"warp"|"autoConvert"|"replaceAfterConvert",label:string,hint?:string) =>
      <Row label={label} hint={hint}><Toggle label={label} value={failed?.[key] ?? s[key]} onChange={v => void save({[key]:v})}/></Row>;
    const number = (key:"hours"|"start"|"end",label:string,min:number,max:number) =>
      <Stepper label={label} value={s[key]} min={min} max={max} save={v => void save({[key]:v})}/>;
    if(conversion) {
      const c = s.conversion;
      const convert = (patch: Partial<typeof c>) => void save({conversion:{...c,...patch}});
      const mib = Number((c.minBytes/1048576).toFixed(2));
      return <section className="settings-card pref-convert">
        {toggle("autoConvert","导入后自动转换","仅处理新同步的图片，画师单独设置优先")}
        {toggle("replaceAfterConvert","自动转换成功后替换原图","关闭时另存副本。转换失败或未达到节省门槛时保留原图。")}
        {s.autoConvert && <>
          <Row label="目标格式"><Segment label="目标格式" value={c.format} unavailable={{label:"PNG",reason:"当前服务器仅支持 AVIF 和 WebP"}} options={[["avif","AVIF"],["webp","WebP"]]} onChange={format => convert({format})}/></Row>
          <Row label="压缩画质"><Slider label="压缩画质" min={1} max={100} step={1} value={c.quality} disabled={busy} save={quality => convert({quality})}/></Row>
          <details className="pref-details"><summary>进阶编码参数
            <span className="pref-summary">{["编码强度 "+c.effort,"同时 "+s.parallelism+" 张","≥ "+mib+" MiB","节省 ≥ "+c.minSaving+"%"].map(t => <span key={t} className="pref-pill">{t}</span>)}</span>
          </summary>
            <Row label="编码强度" hint="数值越高，编码耗时通常越长"><Stepper label="编码强度" min={0} max={6} value={c.effort} save={effort => convert({effort})}/></Row>
            <Row label="同时转换"><Segment label="同时转换" value={s.parallelism} options={[[1,"1 张"],[2,"2 张"],[4,"4 张"]]} onChange={parallelism => void save({parallelism})}/></Row>
            <Row label="源文件最小大小（MiB）"><Stepper label="源文件最小大小" min={0} max={1024} step={0.01} value={mib} save={v => convert({minBytes:Math.round(v*1048576)})}/></Row>
            <Row label="最小节省比例（%）"><Stepper label="最小节省比例" min={0} max={100} value={c.minSaving} save={minSaving => convert({minSaving})}/></Row>
          </details>
        </>}
      </section>;
    }
    const customHours = custom || ![6,12,24].includes(s.hours);
    const timed = windowDraft || s.start !== s.end;
    if(tab === "规则与调度") return <div className="pref-stack">
      <div className="pref-columns">
      <Sources policy={s.subscription} includeVideos={Boolean(s.includeVideos)} maxItems={s.maxItems ?? 0}
        save={subscription => void save({subscription})}
        saveVideos={includeVideos => void save({includeVideos})}
        saveMaxItems={maxItems => void save({maxItems})}/>
      <section className="settings-card">
        <h2><Clock size={16}/>定时调度</h2>
        {toggle("enabled","后台自动同步","只检查已开启定时同步的订阅，关闭后当前任务继续。")}
        {s.enabled && <>
          <Row label="默认周期"><Segment label="默认周期" value={customHours ? 0 : s.hours} options={[[6,"6h"],[12,"12h"],[24,"24h"],[0,"自定义"]]}
            onChange={hours => {setCustom(!hours); if(hours) void save({hours});}}/></Row>
          {customHours && <Row label="周期（小时）" hint="仅适用于跟随默认周期的订阅">{number("hours","默认同步周期",1,720)}</Row>}
          {toggle("catchUp","启动时自动补跑","在允许的时段内补跑错过的计划。")}
          <Row label="同步时段"><Segment label="同步时段" value={timed ? "custom" : "all"} options={[["all","全天"],["custom","自定义时段"]]}
            onChange={v => {setWindowDraft(v === "custom"); if(v === "all") void save({end:s.start});}}/></Row>
          {timed && <>
            <Row label="开始时间（整点）">{number("start","开始时间",0,23)}</Row>
            <Row label="结束时间（整点）">{number("end","结束时间",0,23)}</Row>
            <p className="sync-note">按服务器时间执行，可跨午夜。起止相同表示全天。</p>
          </>}
        </>}
      </section>
      </div>
      {profileId && <AvatarSettingsCard profileId={profileId} policy={s.avatar} busy={busy}
        save={avatar => void save({avatar})} onImported={onImported}/>}
    </div>;
    const draft = {...s, ...failed};
    function downloadNumber(key: "scans"|"downloads"|"retries", label: string, hint: string, min: number, max: number) {
      return <>
        <Row label={label} hint={hint}>
          <Stepper label={label} value={draft[key]} min={min} max={max} save={next => void save({[key]:next})}/>
        </Row>
        {failed && key in failed && failure}
      </>;
    }
    return <div className="sync-download">
      <h2>并发与重试</h2>
      {downloadNumber("scans","来源并发","同时检查的来源数量，范围 1 至 8。",1,8)}
      {downloadNumber("downloads","同步下载并发","当前库同时下载的文件数量，范围 1 至 12。",1,12)}
      {downloadNumber("retries","失败重试次数","网络请求失败后自动重试，范围 0 至 5。",0,5)}
      <h2>代理例外</h2>
      {toggle("rotate","故障时轮换代理节点","轮换服务器配置的代理列表，不改变系统代理。")}
      {failed?.rotate !== undefined && failure}
      {toggle("warp","Gelbooru WARP 代理","仅用于下载 Gelbooru 文件。代理不可用时停止下载。")}
      {failed?.warp !== undefined && failure}
      {draft.warp && <div className="sync-subrow">
        <Row label="本地代理端口" hint="端口范围 1024 至 65535。">
          <label className="sync-port">127.0.0.1:<input type="number" aria-label="本地代理端口" required
            min={1024} max={65535} defaultValue={draft.warpPort} key={draft.warpPort}
            onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
            onBlur={({currentTarget: input}) => {
              if (!input.validity.valid) { input.value = String(draft.warpPort); return; }
              if (input.valueAsNumber !== draft.warpPort) void save({warpPort: input.valueAsNumber});
            }}/></label>
        </Row>
        {failed?.warpPort !== undefined && failure}
      </div>}
      {onNavigate && <NetworkLink onOpen={() => onNavigate("network")}/>}
    </div>;
  }

  const failure = error && <div role="alert" className="settings-row-error sync-actions">{error}
    <button className="security-button" disabled={busy}
      onClick={() => {if(failed) void save(failed); else {setError("");setRevision(n => n+1);}}}>重试</button>
    {failed && <button className="security-button" onClick={() => {setFailed(undefined);setError("");}}>还原</button>}
  </div>;
  if (!profileId) return <div className="pref-stack">
    <p className="sync-note">切换到 Vault 图库后，可以设置后台同步、下载和图片处理。</p>
    {onNavigate && <div className="sync-actions">
      <button className="security-button" onClick={() => onNavigate("index")}>前往索引设置</button>
      <button className="security-button" onClick={() => onNavigate("network")}>打开网络与下载</button>
    </div>}
  </div>;

  const maintenance = !conversion && tab === "维护";
  const inlineFailure = tab === "下载" && failed && ["scans","downloads","retries","rotate","warp","warpPort"].some(key => key in failed);
  return <div className="pref-stack">
    {!conversion && <div className="sync-heading">
      <div role="tablist" aria-label="同步设置" onKeyDown={event => {
        const index = syncTabs.indexOf(tab);
        const count = syncTabs.length;
        const next = {ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.currentTarget.querySelectorAll("button")[next].focus();
        setTab(syncTabs[next]);
      }}>
        {syncTabs.map(name => <button key={name} role="tab" id={"sync-tab-" + name} aria-controls="sync-panel"
          aria-selected={name === tab} tabIndex={name === tab ? 0 : -1} onClick={() => setTab(name)}>{name}</button>)}
      </div>
      {profileName && <span title={profileName}>当前库 · {profileName}</span>}
    </div>}
    {!inlineFailure && failure}
    <div role={conversion ? undefined : "tabpanel"} id="sync-panel" aria-labelledby={conversion ? undefined : "sync-tab-" + tab}>
      {maintenance ? <div className="sync-maintenance">
        <SyncTools profileId={profileId} disabled={busy} onTools={onTools}/>
        <RetryTasks profileId={profileId}/>
        <PublicationTask profileId={profileId}/>
      </div> : settings ? <fieldset className="pref-fields" disabled={busy} aria-busy={busy}>{fields(settings)}</fieldset>
        : !error && <p>正在读取同步设置…</p>}
    </div>
  </div>;
}
