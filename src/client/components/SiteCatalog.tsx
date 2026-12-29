import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, ArrowUpRight, Plus, Search, ShieldCheck, X } from "lucide-react";
import { api } from "../api";
import { SITE_REGISTRY, siteDomains, type SiteId } from "../site-registry";
import type { SiteAccountsResponse } from "./SiteAccountsSettingsPanel";
import { SiteLogo } from "./SiteLogo";
import "./site-catalog.css";

export interface Instance { id: string; site: string; domain: string }
interface Props {
  data: SiteAccountsResponse;
  initial: string;
  instances: Instance[];
  onAdd: (id: SiteId, domain?: string) => void;
  onUpdate: (data: SiteAccountsResponse) => void;
  onClose: () => void;
  onSubscribe?: () => void;
}

const endpoint = "/api/admin/site-accounts/";
const headers = { "X-Raven-Admin": "1" };
const filters = ["全部", "待连接", "已连接"] as const;
const mobileQuery = "(max-width: 780px)";
type LocalAuth = { connected: boolean; verified: boolean; error?: string; revision: number };
type Connections = Partial<Record<SiteId, LocalAuth>>;
type Action = "verify" | "disconnect" | "login" | "detect" | "save";
const access = {
  pixiv: ["待登录", "订阅画师与收藏", "使用 Pixiv 账号浏览个人频道、收藏和关注画师的新作。"],
  x: ["待登录", "创作者主页与媒体", "登录后可同步账号有权访问的图片和视频。"],
  instagram: ["待登录", "创作者主页、帖子与 Reels", "公开主页可先尝试订阅，访问受限时请登录 Instagram。"],
  gelbooru: ["待连接", "按画师或标签订阅", "在账号选项中找到用户 ID 和 API 密钥，填入后验证。"],
  danbooru: ["可选登录", "画师、标签与收藏", "公开作品可直接订阅。访问个人收藏时再连接账号。"],
  bluesky: ["可选登录", "公开主页与媒体", "公开主页可直接订阅。连接账号时请使用单独的应用密码。"],
  misskey: ["按实例", "用户主页与公开动态", "公开主页可直接订阅。受限实例可单独授权，每次仅绑定一个域名。"],
  mastodon: ["按实例", "用户主页与媒体", "公开主页可直接订阅。受限实例可单独授权，每次仅绑定一个域名。"],
  bilibili: ["公开优先", "创作者空间、动态图片与投稿视频", "粘贴 UP 主空间链接即可订阅。视频同步由同步设置控制。"],
  behance: ["可选登录", "创作者主页与设计项目", "公开项目可直接订阅。访问受限时，请使用 Adobe 账号登录 Behance。"],
  artstation: ["免登录", "创作者主页与公开作品", "订阅画师的公开作品，无需连接账号。"],
  pinterest: ["可选登录", "创作者主页、画板与 Pin", "公开内容可直接订阅。部分画板或 Pin 需要账号权限。"],
} as const satisfies Record<SiteId, readonly [string, string, string]>;

const accountLinks = {
  gelbooru: "https://gelbooru.com/index.php?page=account&s=options",
  danbooru: "https://danbooru.donmai.us/profile",
  bluesky: "https://bsky.app/settings/app-passwords",
};

function navigate(event: KeyboardEvent<HTMLElement>) {
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const index = options.indexOf(event.target as HTMLButtonElement);
  const step = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : ["ArrowUp", "ArrowLeft"].includes(event.key) ? -1 : 0;
  if (!step || index < 0) return;
  event.preventDefault();
  const target = options[index + step];
  target?.focus();
  if (!window.matchMedia(mobileQuery).matches || target?.hasAttribute("aria-pressed")) target?.click();
}

export function SiteCatalog({ data, initial, instances, onAdd, onUpdate, onClose, onSubscribe }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState(Boolean(initial));
  const [selection, setSelection] = useState(initial.split(":")[0] || "pixiv");
  const [filter, setFilter] = useState<typeof filters[number]>("全部");
  const [query, setQuery] = useState("");
  const [connections, setConnections] = useState<Connections>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<Action>();
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [failure, setFailure] = useState(false);
  const [editing, setEditing] = useState(false);
  const rows = SITE_REGISTRY.map(item => {
    const account = data.sites.find(site => site.site === item.id);
    const auth = connections[item.id];
    const local = !!auth?.connected || !!account?.hasGalleryDl;
    const connected = local || !!account?.configured;
    const error = auth?.error || (!local ? account?.lastError : undefined);
    const [defaultState, scope, description] = access[item.id];
    const state = error ? "需处理" : connected ? "已连接" : defaultState;
    const group = error || state === "待登录" || state === "待连接" ? "待连接" : connected ? "已连接" : undefined;
    const terms = [item.name, item.id, ...item.aliases, siteDomains[item.id], account?.domain ?? "", ...instances.filter(i => i.site === item.id).map(i => i.domain)];
    return { ...item, auth, account, local, connected, state, error, group, terms, scope, description };
  });
  const visible = rows.filter(row => (filter === "全部" || filter === row.group) &&
    row.terms.some(term => term.toLowerCase().includes(query.trim().toLowerCase())));
  const selected = visible.find(row => row.id === selection) ?? visible[0];
  const { id, account, local, connected, state, error } = selected ?? rows[0];
  const isFederated = id === "misskey" || id === "mastodon";
  const formSite = id === "danbooru" || id === "gelbooru" || id === "bluesky" || isFederated;
  const loginSite = id === "pixiv" || id === "x" || id === "instagram" || id === "pinterest" || id === "behance" ? id : undefined;
  const desktopLogin = loginSite && !!window.ravenDesktop?.loginSite;
  const publicOnly = !connected && (id === "artstation" || id === "bilibili");
  const checkOnly = id === "behance" || id === "pinterest" || id === "bilibili" || id === "artstation";
  const domain = initial.startsWith(id + ":") ? initial.slice(id.length + 1) : account?.domain;

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    api<Connections>(endpoint + "local-gallery", { cache: "no-store", signal: controller.signal })
      .then(setConnections).catch(() => {
        if (!controller.signal.aborted) setLoadError("无法检测本机授权，请检查本机服务。");
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); el.close(); };
  }, []);
  useEffect(() => {
    setNotice("");
    setEditing(false);
    setFailure(false);
    setConfirm(false);
  }, [id]);

  function back() {
    setDetail(false);
    setEditing(false);
    setConfirm(false);
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  }

  async function run(action: Action, form?: FormData) {
    if (busy || loading) return;
    setBusy(action);
    setNotice("");
    setFailure(false);
    setConfirm(false);
    try {
      let result: SiteAccountsResponse;
      let message: string;
      if (action === "login") {
        if (!loginSite) return;
        const response = await window.ravenDesktop?.loginSite?.(loginSite);
        if (response?.error) throw new Error(response.error);
        if (!response?.saved) return;
        result = await api<SiteAccountsResponse>(endpoint.slice(0, -1), { cache: "no-store" });
        message = id === "behance" ? "已保存 Behance 账号，可在添加订阅时测试同步。" : response.unverified ? "账号已保存，请稍后验证连接。" : "账号已保存。";
      } else if (action === "save") {
        if (!form) return;
        const login = String(form.get("login")).trim();
        const secret = String(form.get("secret")).trim();
        if (!login || !secret) throw new Error("请填写完整的账号信息。");
        const payload = isFederated ? { domain: login.toLowerCase(), credential: secret }
          : id === "bluesky" ? { credential: login + ":" + secret } : { login, apiKey: secret };
        result = await api<SiteAccountsResponse>(endpoint + id, { method: "PUT", headers, body: JSON.stringify(payload) });
        message = isFederated || id === "bluesky" ? "账号已保存，请验证连接。" : "连接已验证。";
        setEditing(false);
      } else if (local || action === "detect") {
        const response = await api<{ connection: LocalAuth; accounts: SiteAccountsResponse }>(endpoint + "local-gallery/" + id, {
          method: "PUT", headers, body: JSON.stringify({ enabled: action !== "disconnect" }),
        });
        result = response.accounts;
        setConnections(prev => ({ ...prev, [id]: response.connection }));
        message = action === "disconnect" ? "已断开本机授权。" : response.connection.verified ? "连接已验证。" : "检测到本机授权，请在添加订阅时测试访问权限。";
        if (action === "disconnect" && result.sites.some(row => row.site === id && row.configured)) message += "仍有 Raven 保存的账号。";
      } else {
        const remove = action === "disconnect";
        result = await api<SiteAccountsResponse>(endpoint + id + (remove ? "" : "/verify"), { method: remove ? "DELETE" : "POST", headers });
        message = remove ? "已移除 Raven 保存的账号。" : "连接已验证。";
      }
      if (!local && action !== "detect") setConnections(prev => ({ ...prev, [id]: undefined }));
      onUpdate(result);
      if (action !== "disconnect") onAdd(id, isFederated ? result.sites.find(row => row.site === id)?.domain : undefined);
      setNotice(message);
      setFilter("全部");
      setSelection(id);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "连接失败，请稍后重试";
      if (action === "verify" && /401|拒绝授权|授权不可用|已失效/.test(message)) {
        setConnections(prev => ({ ...prev, [id]: { connected: local, verified: false, revision: 0, error: message } }));
      }
      setFailure(true);
      setNotice(/429|限流/.test(message) ? "请求过于频繁，请稍后再试。" :
        /未检测到本站|未找到 gallery-dl/.test(message) ? "未找到可用的本机授权。" :
        message.replaceAll("gallery-dl", "本机服务"));
    } finally {
      setBusy(undefined);
    }
  }

  return <dialog ref={dialog} className="site-catalog" aria-labelledby="catalog-title" data-detail={detail}
    onCancel={event => {
      event.preventDefault();
      if (busy) return;
      if (confirm) setConfirm(false);
      else if (detail && window.matchMedia(mobileQuery).matches) back();
      else onClose();
    }} onKeyDown={e => e.stopPropagation()}>
    <header className="catalog-top">
      <button className="catalog-back" disabled={!!busy} onClick={back} aria-label="返回站点"><ArrowLeft size={18}/></button>
      <h3 id="catalog-title">站点与账号</h3><span className="catalog-pill">{rows.length} 个站点</span>
      <label><Search size={16}/><input type="search" aria-label="搜索站点或域名" placeholder="搜索站点或域名…" value={query}
        disabled={!!busy} onChange={e => setQuery(e.target.value)} /></label>
      <button aria-label="关闭" disabled={!!busy} onClick={onClose}><X size={19}/></button>
    </header>
    <div className="catalog-body">
      <aside className="catalog-directory" inert={!!busy}>
        <nav className="catalog-nav" aria-label="筛选站点" onKeyDown={navigate}>
          {filters.map(name => <button key={name} aria-pressed={filter === name} onClick={() => setFilter(name)}>
            {name} {name === "全部" ? rows.length : rows.filter(row => row.group === name).length}
          </button>)}
        </nav>
        <div className="catalog-sites" role="listbox" aria-label="站点" onKeyDown={navigate}>
          {visible.map(row => <button key={row.id} role="option" aria-selected={row.id === id} tabIndex={row.id === id ? 0 : -1}
            onClick={() => {
              setSelection(row.id);
              setDetail(true);
              if (window.matchMedia(mobileQuery).matches) requestAnimationFrame(() => dialog.current?.querySelector<HTMLElement>(".catalog-heading")?.focus());
            }}>
            <SiteLogo site={row.id}/><strong>{row.id === "x" ? "X" : row.name}</strong>
            <span className="catalog-pill" data-state={row.state}>{row.state === "已连接" && <i/>}{row.state}</span>
          </button>)}
          {!visible.length && <p role="status">没有匹配的站点</p>}
        </div>
      </aside>
      {selected ? <div key={id} className="catalog-editor" aria-busy={!!busy}>
        <div className="catalog-heading" tabIndex={-1}>
          <SiteLogo site={id}/><div><h3>{selected.name}</h3>
            <p>{selected.scope}</p>
          </div>
          <span className="catalog-pill" data-state={state}>{state}</span>
        </div>
        {connected && <div className="catalog-auth">
          <ShieldCheck size={22}/>
          <div className="catalog-copy">
            <strong>{account?.domain || (local ? "本机授权" : "已保存账号")}</strong>
            <p>{confirm ? local ? "仅停用本机授权，保留原配置。" : "将清除 Raven 保存的本站账号，作品不受影响。"
              : account?.lastVerifiedAt && !error && (!local || id === "pixiv") ? "上次验证 " + new Date(account.lastVerifiedAt).toLocaleString()
              : selected.auth?.verified ? "连接已验证" : "尚未验证访问权限"}</p>
          </div>
          <div className="catalog-actions">
            {confirm ? <><button onClick={() => setConfirm(false)} autoFocus>取消</button>
              <button className="catalog-disconnect" onClick={() => void run("disconnect")}>确认断开</button></> :
              <>{!checkOnly && <button disabled={!!busy || loading} onClick={() => void run("verify")}>验证连接</button>}
              <button className="catalog-disconnect" disabled={!!busy || loading} onClick={() => { setEditing(false); setConfirm(true); }}>断开连接</button></>}
          </div>
        </div>}
        {!confirm && <section className="catalog-section">
          {!connected && <p>{selected.description}</p>}
          {formSite && (!connected || editing) && <form className="catalog-fields" autoComplete="off"
            onSubmit={event => { event.preventDefault(); void run("save", new FormData(event.currentTarget)); }}>
            <label>{isFederated ? "实例域名" : id === "gelbooru" ? "用户 ID" : id === "bluesky" ? "Bluesky 账号" : "用户名"}
              <input required name="login" defaultValue={isFederated ? domain : undefined} placeholder={isFederated ? siteDomains[id].split(" ")[0] : undefined}
                inputMode={id === "gelbooru" ? "numeric" : "text"} pattern={id === "gelbooru" ? "[0-9]+" : undefined} disabled={!!busy} /></label>
            <label>{isFederated ? "访问令牌" : id === "bluesky" ? "应用密码" : "API 密钥"}
              <input required name="secret" type="password" autoComplete="new-password" disabled={!!busy} /></label>
            {id === "gelbooru" || id === "danbooru" || id === "bluesky" ?
              <a href={accountLinks[id]} target="_blank" rel="noopener noreferrer">{id === "bluesky" ? "创建应用密码" : "获取 API 密钥"} ↗</a> :
              <p>请使用该实例签发的令牌。保存后会替换此前绑定的实例。</p>}
            <div className="catalog-buttons">
              <button className="catalog-primary" disabled={loading || !!busy}>{id === "bluesky" || isFederated ? "保存账号" : "验证并保存"}</button>
              {editing && <button type="button" onClick={() => setEditing(false)}>取消</button>}
            </div>
          </form>}
          <div className="catalog-buttons">
            {connected && formSite && !editing && !local && <button disabled={!!busy} onClick={() => setEditing(true)}>更换账号</button>}
            {desktopLogin && !local && <button className="catalog-primary" disabled={!!busy || loading} onClick={() => void run("login")}>
              {connected ? "重新登录" : "登录"} {id === "x" ? "X" : selected.name}<ArrowUpRight size={15}/></button>}
            {!connected && !isFederated && !publicOnly && (!formSite || selected.auth?.connected === false) && <button disabled={!!busy || loading}
              onClick={() => void run("detect")}>检查本机授权</button>}
          </div>
          {!desktopLogin && !connected && loginSite && <p>请在 Raven 桌面端登录。</p>}
        </section>}
        <div role="status" className="catalog-notice" data-error={failure || !!error}>
          {busy ? busy === "login" ? "请在打开的窗口中完成登录…" : "正在处理…" :
            notice || (error ? "上次验证未通过，请检查连接。" : !publicOnly && !isFederated ? loadError : "")}
        </div>
        {!confirm && !editing && <div className="catalog-subscribe">
          <button className={publicOnly || (connected && (!desktopLogin || local)) ? "catalog-primary" : ""} disabled={!!busy || !onSubscribe}
            onClick={() => { onClose(); onSubscribe?.(); }}><Plus size={16}/>添加订阅</button>
          <p>{onSubscribe ? "粘贴创作者主页后，可先测试同步。" : "请先打开可管理订阅的图库。"}</p>
        </div>}
      </div> : <div className="catalog-empty">请调整筛选条件或搜索词</div>}
    </div>
  </dialog>;
}
