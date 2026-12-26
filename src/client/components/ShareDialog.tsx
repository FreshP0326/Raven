import "./share-dialog.css";
import "./security-access.css";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Eye, EyeOff, File, Folder, Link2, Settings2, Share2, SlidersHorizontal, User, X } from "lucide-react";
import { api } from "../api";
import type { ShareSecretResponse, ShareSummary, ShareTarget } from "../types";
import { Divider, Row } from "./ContextMenu";
import { ToggleSwitch } from "./ToggleSwitch";
import { downloadQrPng, QrCode } from "./QrCode";

const scope = {
  file: "仅此文件 · 不含父目录",
  folder: "此文件夹及子文件夹",
  creator: "本库内该创作者的作品",
};
const icons = { file: File, folder: Folder, creator: User };
const headers = { "X-Raven-Admin": "1" };
export type ShareAction = (target: ShareTarget, mode: "quick" | "custom" | "manage") => void;

function ShareCommands({ target, open }: { target: ShareTarget; open: ShareAction }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<{ shares: ShareSummary[] }>("/api/admin/shares", { signal: controller.signal, cache: "no-store" })
      .then(({ shares }) => setCount(shares.filter(s => s.status === "active" &&
        (s.targetKind ?? "folder") === target.kind && s.rootFolderId === target.id).length))
      .catch(() => setCount(0));
    return () => controller.abort();
  }, [target.id, target.kind]);
  return <>
    <div className="ctx-count">{scope[target.kind]}</div>
    <Row icon={Link2} hint="7天·免口令·预览" run={() => open(target, "quick")}>快速创建链接</Row>
    <Row icon={SlidersHorizontal} run={() => open(target, "custom")}>自定义分享…</Row>
    <Divider />
    <Row icon={Settings2} hint={count ? count + " 条" : undefined} run={() => open(target, "manage")}>管理已有链接</Row>
  </>;
}

export function ShareRow(props: { target: ShareTarget; open: ShareAction }) {
  return <Row icon={Share2} stackOnMobile sub={<ShareCommands {...props} />}>分享</Row>;
}

export function ShareDialog({ target, quick, close }: { target: ShareTarget; quick: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const link = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const [name, setName] = useState(target.name.trim().slice(0, 80));
  const [days, setDays] = useState(7);
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [original, setOriginal] = useState(false);
  const [result, setResult] = useState<ShareSecretResponse>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [manual, setManual] = useState<string | null>(null);
  const Icon = icons[target.kind];

  async function copy(url: string, withPassword = false) {
    setManual(null);
    const text = withPassword ? url + "  访问口令：" + password : url;
    setCopied("");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(withPassword ? "已复制链接与口令" : "已复制链接");
    } catch {
      setManual(text);
      link.current?.select();
    }
  }
  async function create() {
    if (busy || result) return;
    setBusy(true);
    setError("");
    try {
      const data = await api<ShareSecretResponse>("/api/admin/shares", {
        method: "POST", headers,
        body: JSON.stringify({
          targetKind: target.kind, targetId: target.id,
          name: name.trim(), password, allowOriginalDownload: original,
          expiresAt: days ? Date.now() + days * 86400000 : null,
        }),
      });
      setResult(data);
      void copy(data.shareUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建分享失败");
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    if (!result || !window.confirm("撤销此链接？访问者将立即失去权限。")) return;
    setBusy(true);
    try {
      await api("/api/admin/shares/" + encodeURIComponent(result.share.id) + "/revoke", { method: "POST", headers });
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "撤销失败");
      setBusy(false);
    }
  }
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    if (!quick) {
      const input = el.querySelector("input");
      input?.focus();
      input?.select();
    }
    return () => el.close();
  }, [quick]);
  const quickCreate = useEffectEvent(create);
  useEffect(() => {
    if (quick && !started.current) {
      started.current = true;
      void quickCreate();
    }
  }, [quick, quickCreate]);
  useEffect(() => {
    if (result) {
      link.current?.focus();
      link.current?.select();
    }
  }, [result, manual]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return <dialog ref={dialog} className="share-dialog" aria-labelledby="share-title"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }} onKeyDown={e => e.stopPropagation()}>
    <header><strong id="share-title">{result ? "分享链接已创建" : "创建分享链接"}</strong>
      <button className="security-button is-ghost is-icon" aria-label="关闭" disabled={busy} onClick={close}><X size={16} /></button>
    </header>
    <div className="share-object"><Icon size={15} /><span title={target.name}>{target.name}</span><small>{scope[target.kind]}</small></div>
    {result ? <>
      <div className="share-receipt">
        <QrCode value={result.shareUrl} label="分享二维码" size={104} padding={8} />
        <div>
          <div>{days ? days + " 天" : "永久"} · {password ? "口令保护" : "免口令"} · {original ? "允许下载原图" : "仅预览"}</div>
          <input ref={link} className="ui-input" aria-label="分享链接" readOnly value={manual ?? result.shareUrl} onFocus={e => e.currentTarget.select()} />
          <div className="share-buttons">
            <button className="security-button is-primary" onClick={() => void copy(result.shareUrl)}>复制链接</button>
            {password && <button className="security-button" onClick={() => void copy(result.shareUrl,true)}>复制链接与口令</button>}
            <button className="security-button" onClick={() => {
              if (!downloadQrPng(result.shareUrl, name.replace(/[\\/:*?"<>|]+/g, "_") + "-qr.png", 512)) setError("二维码保存失败，请复制链接");
            }}>保存二维码</button>
          </div>
        </div>
      </div>
      <div role="status">{manual ? "复制失败，请手动复制已选中的内容。" : copied}</div>
      <p>完整链接仅显示一次，关闭前请复制或保存二维码。</p>
      <footer><button className="security-button is-danger" disabled={busy} onClick={() => void revoke()}>撤销此链接</button>
        <button className="security-button is-primary" disabled={busy} onClick={close}>完成</button></footer>
    </> : quick && busy ? <p role="status">正在创建分享链接…</p> :
      <form onSubmit={e => { e.preventDefault(); void create(); }}>
        <fieldset disabled={busy}>
          <label>分享名称<input className="ui-input" required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
          <div>有效期<div className="ui-segmented">{[7,30,0].map(day =>
            <button key={day} type="button" aria-pressed={days === day} className={"ui-segmented-btn" + (days === day ? " is-active" : "")}
              onClick={() => setDays(day)}>{day ? day + " 天" : "永久"}</button>)}</div></div>
          <div>访问口令<div className="share-pass">
            <input className="ui-input" type={visible ? "text" : "password"} aria-label="访问口令" placeholder="可选，6 至 128 位"
              autoComplete="new-password" minLength={6} maxLength={128} value={password} onChange={e => setPassword(e.target.value)} />
            <button type="button" className="security-button is-icon" aria-label={visible ? "隐藏口令" : "显示口令"}
              onClick={() => setVisible(!visible)}>{visible ? <EyeOff size={14} /> : <Eye size={14} />}</button>
          </div></div>
          <div>允许下载原图<ToggleSwitch compact ariaLabel="允许下载原图" checked={original} onChange={setOriginal} /></div>
        </fieldset>
        <footer><button type="button" className="security-button" disabled={busy} onClick={close}>取消</button>
          <button className="security-button is-primary" disabled={busy || !name.trim()}>{busy ? "创建中…" : "创建链接"}</button></footer>
      </form>}
    {error && <p role="alert">{error}</p>}
  </dialog>;
}
