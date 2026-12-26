import { useEffect, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { mediaUrl } from "../media";
import type { ItemPage } from "../types";

type Target = { query:string; rect:DOMRect; host:HTMLElement };

export function useCreatorPreview() {
  const [target,setTarget]=useState<Target>();
  const [preview,setPreview]=useState<{target:Target;page:ItemPage}>();
  useEffect(()=>{
    if(!target)return;
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      void api<ItemPage>("/api/items?limit=3&sort=updated&"+target.query,{signal:controller.signal})
        .then(page=>{if(!controller.signal.aborted)setPreview({target,page});})
        .catch(()=>{ /* A hover should not interrupt browsing. */ });
    },350);
    const cancel=()=>setTarget(undefined);
    window.addEventListener("scroll",cancel,true);
    return ()=>{window.clearTimeout(timer);controller.abort();window.removeEventListener("scroll",cancel,true);};
  },[target]);
  function hover(id:string,kind:"creators"|"folder"="creators"){
    return {
      onPointerEnter(event:PointerEvent<HTMLElement>){
        if(event.pointerType!=="mouse")return;
        const element=event.currentTarget;
        setTarget({query:kind+"="+encodeURIComponent(id),rect:element.getBoundingClientRect(),host:element.closest("dialog") ?? document.body});
      },
      onPointerLeave(){setTarget(undefined);},
      onPointerDown(){setTarget(undefined);},
    };
  }
  if(!target || preview?.target!==target || !preview.page.items.length)return {hover,strip:null};
  const {rect,host}=target;
  const width=Math.min(360,window.innerWidth-12);
  const left=Math.min(rect.right+6,window.innerWidth-width-6);
  const top=host===document.body ? Math.max(6,Math.min(rect.y-50,window.innerHeight-130)) :
    rect.top>140 ? rect.top-126 : rect.bottom+4;
  return {hover,strip:createPortal(<div aria-hidden className="creator-preview" style={{left,top,width}}>
    {preview.page.items.slice(0,3).map(item=><img alt="" key={item.id}
      src={mediaUrl(item.id,item.modificationTime,"thumbnail",preview.page.mediaAccess)}/>)}
  </div>,host)};
}
