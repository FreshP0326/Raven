import { useState } from "react";
import { api } from "../api";


export function SyncTools({profileId,disabled=false}:{
  profileId:string; disabled?:boolean;
}) {
  const [pending,setPending]=useState(false);
  const [status,setStatus]=useState("");
  const busy=pending || disabled;
  const post=<T,>(action:string,payload:Record<string,unknown>={})=>api<T>("/api/admin/creators",{
    method:"POST",headers:{"x-raven-admin":"1"},body:JSON.stringify({profileId,action,...payload})});
  async function run(){
    if(busy)return;
    setPending(true);setStatus("");
    try{
        const report=await post<{version:string|null;customExecutable:boolean;node:string;platform:string;proxyCount:number;customHostCount:number;tagValidation:boolean;plans:number;failed:number}>("diagnostics");
        setStatus("gallery-dl "+(report.version ?? "不可用，依赖它的订阅和下载将暂停，本地浏览不受影响")+(report.customExecutable?"（指定路径）":"（系统 PATH）")+" · Node "+report.node+" · 代理 "+report.proxyCount+" 个 · 允许域名 "+report.customHostCount+
          " 个 · Gelbooru 验证环境变量"+(report.tagValidation?"已配置":"未配置")+" · 计划 "+report.plans+" 项 · 失败 "+report.failed+" 项");
        if(!window.confirm("导出不含账户、路径和素材信息的环境报告？"))return;
        const link=document.createElement("a");
        link.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
        link.download="creator-diagnostics.json";link.click();window.setTimeout(()=>URL.revokeObjectURL(link.href),10000);
    }catch(error){
      setStatus(error instanceof Error ? error.message : "操作失败");
    }finally{setPending(false);}
  }
  return <>
      <button type="button" className="security-button" disabled={busy} onClick={()=>void run()}>检查环境</button>
      {status && <p role="status">{status}</p>}
  </>;
}
