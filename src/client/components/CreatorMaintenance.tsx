import { SyncTools } from "./SyncTools";
import type { CreatorDirectory, CreatorMaintenanceView } from "../../server/vault/index";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";

type View=CreatorMaintenanceView;
type Directory=CreatorDirectory["creators"];
type Props={profileId:string;people:Directory;selected:string[];filter:string;refresh:number;onChanged:()=>void};

export function CreatorMaintenance({profileId,people,selected,filter,refresh,onChanged}:Props){
  const [data,setData]=useState<View>();
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState("");
  const [limit,setLimit]=useState(50);
  const [folder,setFolder]=useState("");
  const [checked,setChecked]=useState<string[]>([]);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>{
    const abort=new AbortController();
    void api<View>("/api/admin/creators",{method:"POST",headers:{"x-raven-admin":"1"},signal:abort.signal,
      body:JSON.stringify({profileId,action:"maintenance"})}).then(setData).catch(e=>{if(!abort.signal.aborted)setStatus(String(e));});
    return ()=>abort.abort();
  },[profileId,refresh]);
  useEffect(()=>()=>controller.current?.abort(),[]);
  const peopleById=new Map(people.map(p=>[p.id,p]));
  const person=selected.length===1?peopleById.get(selected[0]):undefined;
  const matches=(value:string)=>value.toLowerCase().includes(filter.trim().toLowerCase());
  const post=<T,>(action:string,payload:Record<string,unknown>={},signal?:AbortSignal)=>api<T>("/api/admin/creators",{
    method:"POST",headers:{"x-raven-admin":"1"},body:JSON.stringify({profileId,action,...payload}),signal});
  async function run(action:string,payload:Record<string,unknown>={}){
    if(busy)return;
    setBusy(true);setStatus("");
    try{
      if(action==="probe"){
        const targets=people.filter(p=>p.provider==="danbooru" && (!selected.length || selected.includes(p.id)));
        if(!window.confirm("将向 Danbooru、Gelbooru 查询 "+targets.length+" 位创作者的公开编号和标签。继续？"))return;
        const abort=new AbortController();
        controller.current=abort;
        let count=0;
        for(const p of targets){
          setStatus("正在检查 "+p.name+" · "+count+"/"+targets.length);
          const result=await post<{changed:number}>("probe",{ids:[p.id]},abort.signal);
          count+=result.changed;
        }
        setStatus("已核对 "+count+" 位，未自动修改资料");
      }else{
        const result=await post<{changed:number}>(action,payload);
        setStatus("已处理 "+result.changed+" 项");
      }
      setChecked([]);onChanged();
    }catch(e){
      if(controller.current?.signal.aborted){setStatus("已停止检查");onChanged();}
      else setStatus(e instanceof Error?e.message:"操作失败");
    }finally{controller.current=null;setBusy(false);}
  }
  if(!data)return <small>{status || "读取维护资料…"}</small>;
  const rows=data.folders.filter(f=>f.renamed || (peopleById.get(f.id)?.folderIds.length ?? 0)>1 || person?.id===f.id)
    .filter(f=>matches(f.path+" "+peopleById.get(f.id)?.name));
  const remote=data.remote.filter(r=>matches(r.message+" "+peopleById.get(r.id)?.name));
  const changes=remote.filter(r=>r.kind!=="error" && checked.includes(r.id+r.kind));
  const history=data.history.filter(h=>matches(h.label));
  const repair=(entry:Record<string,unknown>)=>void run("repair",{entries:[entry]});
  return <>
    <div className="center-line">
      <SyncTools profileId={profileId} disabled={busy}/>
      <button disabled={busy} onClick={()=>void run("probe")}>{selected.length?"联网检查所选":"联网检查全部绑定"}</button>
      {controller.current && <button onClick={()=>controller.current?.abort()}>停止</button>}
    </div>
    {status && <div className="center-line" role="status">{status}</div>}
    {person && <form className="center-line" key={person.id+refresh} onSubmit={e=>{
      e.preventDefault();const form=new FormData(e.currentTarget);
      repair({id:person.id,kind:"profile",name:form.get("name"),aliases:String(form.get("aliases")).split(/[,，]/).map(a=>a.trim()).filter(Boolean)});
    }}>
      <input name="name" aria-label="名称" required maxLength={200} defaultValue={person.name}/>
      <input name="aliases" aria-label="别名" placeholder="别名，逗号分隔" defaultValue={person.aliases.join(", ")}/>
      <button disabled={busy}>保存资料</button>
      <button type="button" disabled={busy} onClick={()=>repair({id:person.id,kind:"separate",value:!data.separate.includes(person.id)})}>
        {data.separate.includes(person.id)?"恢复同名检查":"有意同名"}</button>
    </form>}
    <details><summary className="center-line">监控目录 · {data.roots.filter(r=>r.watched).length}</summary>
      <div className="center-line"><select value={folder} aria-label="监控目录" onChange={e=>setFolder(e.target.value)}>
        <option value="">选择目录及子目录</option>{data.roots.filter(r=>!r.watched).map(r=><option key={r.uid} value={r.uid}>{r.path}</option>)}</select>
        <button disabled={!folder || busy} onClick={()=>{void run("watch",{folder,enabled:true});setFolder("");}}>监控新文件夹</button></div>
      {data.roots.filter(r=>r.watched).map(r=><div className="center-line" key={r.uid}>{r.path}
        <button disabled={busy} onClick={()=>void run("watch",{folder:r.uid,enabled:false})}>取消监控</button></div>)}
    </details>
    <details open={remote.length>0}><summary className="center-line">来源检查 · {remote.length}</summary>
      <div className="center-line"><button onClick={()=>setChecked(remote.filter(r=>r.kind!=="error").slice(0,500).map(r=>r.id+r.kind))}>全选可修复项</button>
        <button disabled={busy || !changes.length} onClick={()=>{if(window.confirm("确认应用所选 "+changes.length+" 条资料或来源变更？"))void run("repair",{entries:changes});}}>应用所选 {changes.length}</button></div>
      {remote.slice(0,limit).map((r,index)=><label className="center-line" key={r.id+r.kind+index}>
        {r.kind!=="error" && <input type="checkbox" checked={checked.includes(r.id+r.kind)} onChange={e=>setChecked(e.target.checked?[...checked,r.id+r.kind]:checked.filter(k=>k!==r.id+r.kind))}/>}
        {peopleById.get(r.id)?.name} · {r.message}</label>)}
    </details>
    <details><summary className="center-line">文件夹变动与同步目标 · {rows.length}</summary>
      {rows.slice(0,limit).map(f=><div className="center-line" key={f.id+f.uid}>
        <span className="center-title" title={f.path}>{peopleById.get(f.id)?.name} · {f.path}</span><small>{f.count} 项</small>
        {!!(f.renamed) && <button disabled={busy} onClick={()=>repair({id:f.id,kind:"folder",folder:f.uid})}>采用目录资料</button>}
        {(peopleById.get(f.id)?.folderIds.length ?? 0)>1 && <button disabled={busy} onClick={()=>{
          if(window.confirm("将其他绑定目录中属于这位创作者的素材也加入“"+f.path+"”，以后同步到此目录。保留原目录和原图，新增关联无法批量撤销。目标目录如已共享，访问者也能看到这些素材。继续？"))
            repair({id:f.id,kind:"merge",folder:f.uid});
        }}>合并到此目录</button>}
        <button disabled={busy || f.destination===f.uid} onClick={()=>repair({id:f.id,kind:"target",folder:f.uid})}>{f.destination===f.uid?"当前目标":"设为同步目标"}</button>
      </div>)}
    </details>
    <details><summary className="center-line">维护历史 · {history.length}</summary>
      {history.slice(0,limit).map(op=><div key={op.id} className="center-line">{op.label}<small>{new Date(op.updated).toLocaleString()}</small>
        <button disabled={busy || !!op.undone} onClick={()=>void run("undo",{operation:op.id})}>{op.undone===2?"已合并":op.undone?"已撤销":"撤销"}</button></div>)}
    </details>
    {Math.max(rows.length,remote.length,history.length)>limit && <button onClick={()=>setLimit(v=>v+50)}>显示更多维护记录</button>}
  </>;
}
