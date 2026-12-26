import { SavedContext } from "../settings-save";
import { useContext, useEffect, useState, useRef } from "react";
import { ArrowUp, ArrowDown, Clock, Globe, GripVertical, Inbox, Minus, Plus, UserRound } from "lucide-react";
import type { AvatarPolicy, AvatarSite, SyncSettings } from "../../server/vault/index";
import { avatarSites, DEFAULT_AVATAR_ORDER } from "../../server/avatar-sites";
import { api } from "../api";
import { notifySyncActivityChanged } from "../sync-status";
import { SyncTools } from "./SyncTools";

import { PRIMARY_SYNC_PROVIDERS, sites, type Provider, type Subscription } from "../../server/subscription";
import { Row, Segment, Slider, Toggle } from "./SettingControls";

type Props = {
  onTools: () => void;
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

function RetryTasks({profileId}: {profileId:string}) {
  const [summary,setSummary] = useState("");
  const [busy,setBusy] = useState(false);
  async function retry(){
    if(!window.confirm("重试当前图库中所有失败的同步和转换任务？"))return;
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
    <button className="security-button" disabled={busy} onClick={() => void retry()}>重试失败任务</button>
    {summary && <p role="status">{summary}</p>}
  </>;
}

function Sources({ policy, includeVideos, save, saveVideos }: {
  policy: Subscription;
  includeVideos: boolean;
  save: (next: Subscription) => void;
  saveVideos: (next: boolean) => void;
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

export function SyncSettingsPanel({onTools,profileId,conversion,onImported}: Props) {
  const saved = useContext(SavedContext);
  const [tab,setTab] = useState<"base"|"net">(profileId ? "base" : "net");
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
      <Row label={label} hint={hint}><Toggle label={label} value={s[key]} onChange={v => void save({[key]:v})}/></Row>;
    const number = (key:"hours"|"scans"|"downloads"|"retries"|"warpPort"|"start"|"end",label:string,min:number,max:number) =>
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
    if(tab === "base") return <div className="pref-stack">
      <div className="pref-columns">
      <Sources policy={s.subscription} includeVideos={Boolean(s.includeVideos)}
        save={subscription => void save({subscription})}
        saveVideos={includeVideos => void save({includeVideos})}/>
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
    return <section className="settings-card">
      <h2><Globe size={16}/>网络与并发</h2>
      <div className="pref-trio">
        <div>枚举并发{number("scans","枚举并发",1,8)}</div>
        <div>下载并发{number("downloads","下载并发",1,12)}</div>
        <div>重试次数{number("retries","网络重试次数",0,5)}</div>
      </div>
      {toggle("rotate","网络故障自动换节点","轮换服务器配置的代理列表，不改变系统代理。")}
      {toggle("warp","Gelbooru WARP SOCKS5","仅用于下载 Gelbooru 文件，本地代理不可用时停止下载。")}
      {s.warp && <Row label="本地代理端口" hint="127.0.0.1">{number("warpPort","本地代理端口",1024,65535)}</Row>}
    </section>;
  }

  return <div className={tab === "net" && !conversion ? "pref-stack pref-network" : "pref-stack"}>
    {!conversion && profileId && <Segment label="同步设置" value={tab} options={[["base","基础规则"],["net","网络与维护"]]} onChange={setTab}/>}
    {error && <div role="alert" className="settings-row-error">{error} <button className="security-button" disabled={busy}
      onClick={() => {if(failed) void save(failed); else {setError("");setRevision(n => n+1);}}}>重试</button></div>}
    {!profileId ? <p className="sync-note">切换到 Vault 图库后，可以设置后台同步、下载和图片处理。</p>
      : settings ? <fieldset className="pref-fields" disabled={busy}>{fields(settings)}</fieldset>
      : !error && <p>正在读取同步设置…</p>}
    {!conversion && tab === "net" && profileId && (
        <div className="sync-tools"><SyncTools profileId={profileId} disabled={busy}/>
          <button className="security-button" onClick={onTools}>配置外部工具</button>
          <RetryTasks profileId={profileId}/>
        </div>
    )}
  </div>;
}
