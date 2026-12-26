import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CreatorInbox } from "./components/CreatorInbox";
import "./styles.css";
import "./components/creator-center.css";

const reviews = {
  works: [], diagnostics:[], legacy:[], failures: [], changes: [
    { id: "creator-a", kind: "urls", message: "社交账号资料有更新", policy:{order:["gallery","pixiv"],mode:"all"}, accounts: [
      { provider: "gallery", options: [
        { tag: "https://x.com/hoshi_illustrate", current: false, proposed: true, owner: undefined },
        { tag: "https://x.com/hoshi_old", current: true, proposed: false, owner: undefined },
      ] },
      { provider: "pixiv", options: [{ tag: "24580136", current: true, proposed: false, owner: undefined }] },
    ] },
    { id: "creator-b", kind: "urls", message: "发现新的社交账号", policy:{order:["gallery","pixiv"],mode:"all"}, accounts: [
      { provider: "gallery", options: [{ tag: "https://x.com/mizuki_draw", current: false, proposed: true, owner: undefined }] },
    ] },
  ],
} as never;
const creators = [{id:"creator-a",name:"星野",avatar:"",urls:[]},{id:"creator-b",name:"水木",avatar:"",urls:[]}] as never;
function Preview() {
  return <main style={{padding:24,background:"var(--bg)",minHeight:"100vh"}}>
    <section className="creator-center subscription-center" style={{height:"auto",minHeight:510,margin:"0 auto",padding:20}}>
      <h1 style={{fontSize:18,margin:"0 0 15px"}}>待处理 · 社交账号</h1>
      <CreatorInbox openDiagnostics={()=>{}} reviews={reviews} creators={creators} busy={false} select={()=>{}} run={async()=>{}} decide={()=>{}} profileId="preview" mediaAccess={null}/>
    </section>
  </main>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Preview/></StrictMode>);

