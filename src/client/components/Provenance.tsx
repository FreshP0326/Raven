import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Info } from "lucide-react";
import { useTransientFlag } from "../motion";
import { emptySourceProvenance, validSource, type SourceProvenance } from "../../server/source-provenance";
import type { ItemDetails } from "../types";
import { ArtworkSources } from "./ArtworkSources";
import "./provenance.css";

const platforms: Record<string, string> = {
  "artstation.com": "ArtStation", "pixiv.net": "Pixiv", "donmai.us": "Danbooru",
  "gelbooru.com": "Gelbooru", "x.com": "X", "twitter.com": "X", "behance.net": "Behance",
  "deviantart.com": "DeviantArt", "instagram.com": "Instagram", "pinterest.com": "Pinterest",
  "bilibili.com": "哔哩哔哩", "youtube.com": "YouTube", "flickr.com": "Flickr",
};
function platform(url: string) {
  if (!validSource(url)) return "";
  const host = new URL(url).hostname.replace(/^www\./, "");
  return Object.entries(platforms).find(([domain]) => host === domain || host.endsWith("." + domain))?.[1] ?? host;
}

const licenses = ["仅个人参考", "可商用", "CC 协议", "禁止商用", "需另行授权", "自有版权"];
type Draft = SourceProvenance & { sourceUrl: string };
const blank = { ...emptySourceProvenance, sourceUrl: "" };
type Common = { saving: boolean; save: (url: string, rights: SourceProvenance, overwrite: boolean) => Promise<boolean> };
type Single = Common & { item: ItemDetails; admin: boolean; notify: (kind: "success" | "error", text: string) => void };

function importDate(item: ItemDetails) {
  const time = item.importedAt || item.btime;
  if (!time) return "";
  const date = new Date(time < 1e11 ? time * 1000 : time);
  if (!Number.isFinite(date.valueOf())) return "";
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,"0"), String(date.getDate()).padStart(2,"0")].join("-");
}

export function SourceCard({item, admin, saving, save, notify}: Single) {
  const values = { ...blank, ...item.provenance, sourceUrl: item.sourceUrl };
  const filled = Object.values(values).some(Boolean) || Boolean(item.sourceKeys?.length);
  const [open, setOpen] = useState(filled);
  const [editing, setEditing] = useState(false);
  const [copied, flashCopied] = useTransientFlag(1500);
  const site = platform(values.sourceUrl);
  const label = values.sourceType || site;
  const date = values.collectedAt || importDate(item);
  const tone = ["可商用", "自有版权"].includes(values.license) ? "good" :
    values.license === "禁止商用" ? "bad" : values.license === "CC 协议" ? "" : "caution";
  async function copy() {
    try {
      await navigator.clipboard.writeText(values.sourceUrl);
      flashCopied();
      notify("success", "已复制来源链接");
    } catch { notify("error", "无法访问剪贴板，请右键复制链接"); }
  }
  return <div className="rights-card">
    <div className="rights-head">
      <button type="button" disabled={editing} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}来源与授权
      </button>
      <span className={"rights-pill " + (filled ? "good" : "empty")}>{filled ? "已填写" : "未填写"}</span>
      {admin && !editing && <button type="button" className="rights-edit" disabled={saving}
        onClick={() => {setEditing(true); setOpen(true);}}>{!open && !filled ? "+ 补充" : "编辑"}</button>}
    </div>
    {editing ? <SourceForm saving={saving} initial={{...values, collectedAt:date}} cancel={() => {setEditing(false); setOpen(filled);}}
      save={async (url, rights, overwrite) => {
        if (!await save(url, rights, overwrite)) return false;
        setEditing(false);
        setOpen(Boolean(url || Object.values(rights).some(Boolean) || item.sourceKeys?.length));
        return true;
      }}/> : open && <>
      <dl className="rights-details">
        <dt>作者 / 创作者</dt><dd>{values.author || "—"}</dd>
        <dt>来源页面</dt><dd className="rights-link">{site ? <>
          <a href={values.sourceUrl} target="_blank" rel="noopener noreferrer">{label} · 查看原帖 ↗</a>
          <button type="button" aria-label={copied ? "已复制来源链接" : "复制来源链接"} title={copied ? "已复制" : "复制来源链接"} onClick={copy}>{copied ? <Check size={14}/> : <Copy size={14}/>}</button>
        </> : values.sourceUrl || label || "—"}</dd>
        <dt>许可范围</dt><dd>{values.license ? <span className={"rights-pill " + tone}>{values.license}</span> : "—"}</dd>
        <dt>使用限制</dt><dd>{values.restrictions || "—"}</dd>
        <dt>采集日期</dt><dd>{date || "—"}</dd>
      </dl>
      {admin && <ArtworkSources keys={item.sourceKeys}/>}
    </>}
  </div>;
}

export function SourceForm({initial = blank, count, save, saving, cancel}: Common & {
  initial?: Draft; count?: number; cancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [custom, setCustom] = useState(Boolean(initial.license && !licenses.includes(initial.license)));
  const [overwrite, setOverwrite] = useState(false);
  const url = draft.sourceUrl.trim();
  const site = platform(url);
  const invalid = Boolean(url && !site);
  const placeholder = count ? "留空则不修改" : "";
  function reset() {
    setDraft(blank);
    setOverwrite(false);
    setCustom(false);
  }
  function field(key: keyof Draft) {
    return { value: draft[key], onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setDraft({...draft, [key]:e.target.value}) };
  }
  async function apply() {
    const {sourceUrl, ...rights} = draft;
    if (await save(sourceUrl.trim(), rights, overwrite) && count) reset();
  }
  return <>
    <fieldset disabled={saving} className={count ? "rights-card rights-fields" : "rights-fields"}>
      {count && <strong>来源与授权</strong>}
      <div>来源页面
        <div className="rights-url">
          {site && <input aria-label="来源类型" title="可修改来源类型" maxLength={80} value={draft.sourceType || site}
            onFocus={e => e.target.select()} onChange={e => setDraft({...draft,sourceType:e.target.value})}/>}
          <input aria-label="来源页面" type="url" placeholder="https://" maxLength={2048} value={draft.sourceUrl}
            aria-invalid={invalid} onChange={e => setDraft({...draft, sourceUrl:e.target.value, sourceType:""})}/>
        </div>
        {invalid && <small role="alert">请填写有效的 HTTP 或 HTTPS 网址</small>}
      </div>
      <label>作者 / 创作者<input maxLength={300} placeholder={placeholder} {...field("author")}/></label>
      <label>许可 / 使用范围<select value={custom ? "custom" : draft.license}
        onChange={e => {setCustom(e.target.value === "custom"); setDraft({...draft,license:e.target.value === "custom" ? "" : e.target.value});}}>
        <option value="">{count ? "选择许可 · 留空不修改" : "未指定"}</option>
        {licenses.map(l => <option key={l}>{l}</option>)}<option value="custom">自定义…</option>
      </select></label>
      {custom && <input aria-label="自定义许可" maxLength={160} placeholder="填写许可名称或协议" {...field("license")}/>}
      <label>使用限制<textarea rows={2} maxLength={2000} placeholder={placeholder} {...field("restrictions")}/></label>
      <label>采集日期<input aria-label="采集日期" type="date" max="9999-12-31" {...field("collectedAt")}/></label>
      {count && !draft.collectedAt && <span className="rights-date-hint">保持各自原日期</span>}
    </fieldset>
    {count && <div className="rights-card">
      <strong>写入策略</strong>
      <div className="rights-switch" role="group" aria-label="写入策略">
        {["仅填写空字段","覆盖已有字段"].map((text,i) => <button key={text} type="button" disabled={saving}
          aria-pressed={overwrite === Boolean(i)} onClick={() => setOverwrite(Boolean(i))}>{text}</button>)}
      </div>
      <div className={"rights-hint " + (overwrite ? "caution" : "")}><Info size={14}/>
        {overwrite ? "将用当前非空输入覆盖所选 " + count + " 项的已有记录" : "仅补全缺失项，不会覆盖已有记录"}</div>
    </div>}
    <div className={"rights-actions" + (count ? " dock" : "")}>
      <button type="button" disabled={saving} onClick={reset}>{count ? "重置" : "清空"}</button>
      {cancel && <button type="button" className="inspector-secondary-button" disabled={saving} onClick={cancel}>取消</button>}
      <button type="button" className="inspector-primary-button" disabled={saving || invalid ||
        Boolean(count && !Object.values(draft).some(v => v.trim())) || (custom && !draft.license.trim())}
        onClick={apply}>{count ? "应用到 " + count + " 项" : "保存"}</button>
    </div>
  </>;
}
