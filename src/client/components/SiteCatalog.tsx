import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, Check, Eye, EyeOff, Search, ShieldCheck, X } from "lucide-react";
import { api } from "../api";
import { SITE_CATEGORIES, SITE_REGISTRY, downloads, isPublicSite, isUnsupportedSite, type SiteId } from "../site-registry";
import type { SiteAccountsResponse, SiteSummary } from "./SiteAccountsSettingsPanel";
import { SiteLogo } from "./SiteLogo";
import { SiteGuide } from "./SiteGuide";
import "./site-catalog.css";

export interface Instance { id: string; site: string; domain: string }
interface Props {
  data: SiteAccountsResponse;
  initial: string;
  enabled: string[];
  instances: Instance[];
  onAdd: (id: SiteId, domain?: string) => void;
  onUpdate: (data: SiteAccountsResponse) => void;
  onClose: () => void;
}

const endpoint = "/api/admin/site-accounts/";
const headers = { "X-Raven-Admin": "1" };
const narrow = () => window.matchMedia("(max-width: 720px)").matches;
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
type Draft = Partial<Record<"phpsessid" | "refreshToken" | "login" | "apiKey" | "authToken" | "ct0" | "credential" | "domain" | "url", string>>;
const dirty = (draft?: Draft) => !!draft && Object.entries(draft).some(([key, value]) => key !== "url" && key !== "domain" && value.trim());

function status(id: SiteId, added: boolean, account?: SiteSummary) {
  if (isUnsupportedSite(id)) return "暂不支持";
  if (!added) return isPublicSite(id) ? "公开下载" : id === "misskey" || id === "mastodon" ? "多实例" : id === "bluesky" ? "免登录同步" : "未添加";
  if (!account?.configured) return id === "bluesky" || id === "misskey" || id === "mastodon" ? "已添加 · 可公开同步" : "已添加 · 未配置";
  if (account.lastError) return "验证失败";
  if (id === "pixiv") return account.hasWebSession || account.hasSyncCredential ? (account.hasWebSession && account.hasSyncCredential ? "已配置" : "部分配置") : "未配置";
  if (id === "danbooru" || id === "gelbooru") return account.lastVerifiedAt ? "已验证" : "已配置 · 未验证";
  return "已配置";
}

function State({ text }: { text: string }) {
  const tone = text === "已验证" ? "ok" : text === "验证失败" ? "error" : /部分|未验证|未保存|待配置/.test(text) ? "warn" : "";
  return <span className={"sc-status " + tone}>{text}</span>;
}

function Field({ label, secret, value, onChange, placeholder, numeric }: {
  label: string; secret?: boolean; value: string; onChange: (value: string) => void; placeholder?: string; numeric?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const Toggle = visible ? EyeOff : Eye;
  return <div className="catalog-field">
    <label>{label}
      <input type={secret && !visible ? "password" : "text"} inputMode={numeric ? "numeric" : undefined}
        autoComplete="off" spellCheck={false} placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)} />
    </label>
    {secret && <button type="button" aria-label={(visible ? "隐藏" : "显示") + label} onClick={() => setVisible(!visible)}><Toggle size={16} /></button>}
  </div>;
}

export function SiteCatalog({ data, enabled, initial, instances, onUpdate, onAdd, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<typeof SITE_CATEGORIES[number]>("全部");
  const [selection, setSelection] = useState(initial.split(":")[0]);
  const [detail, setDetail] = useState(!!initial);
  const [mobile, setMobile] = useState(narrow);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 720px)");
    const resize = () => { setMobile(media.matches); setDetail(false); };
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const [drafts, setDrafts] = useState<Partial<Record<SiteId, Draft>>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ site: SiteId; error?: boolean; text: string }>();
  const [discard, setDiscard] = useState(false);
  const [clear, setClear] = useState<"phpsessid" | "refreshToken">();
  const filtered = SITE_REGISTRY.filter(item => (category === "全部" || item.category === category)
    && [item.name, ...item.aliases].some(term => term.toLowerCase().includes(query.trim().toLowerCase())));
  const selected = filtered.find(item => item.id === selection) ?? filtered[0];
  const id = selected?.id ?? "pixiv";
  const account = data.sites.find(item => item.site === id);
  const added = enabled.includes(id);
  const draft = drafts[id] ?? {};
  const federated = id === "misskey" || id === "mastodon";
  const publicOnly = isPublicSite(id);
  const booru = id === "danbooru" || id === "gelbooru";
  const canVerify = booru || (id === "pixiv" && !!account?.hasWebSession);
  const domains = instances.filter(item => item.site === id).map(item => item.domain);
  const domain = (draft.domain ?? (initial.startsWith(id + ":") ? initial.split(":")[1] : domains[0]) ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>(initial ? "summary" : "input")?.focus();
    return () => el.close();
  }, [initial]);

  useEffect(() => {
    if (!clear) return;
    const timer = window.setTimeout(() => setClear(undefined), 3000);
    return () => window.clearTimeout(timer);
  }, [clear]);

  function close() {
    if (busy) return;
    if (Object.values(drafts).some(dirty)) setDiscard(true);
    else onClose();
  }
  function back() {
    setDetail(false);
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  }
  function choose(site: SiteId) {
    setSelection(site);
    setDetail(true);
    setClear(undefined);
    if (mobile) requestAnimationFrame(() => form.current?.querySelector("summary")?.focus());
  }
  function change(key: keyof Draft, value: string) {
    setDrafts(prev => ({ ...prev, [id]: { ...prev[id], [key]: value } }));
    setFeedback(undefined);
  }
  function field(key: keyof Draft, label: string, placeholder?: string, secret = true) {
    return <Field key={key} label={label} value={draft[key] ?? ""} onChange={value => change(key, value)}
      placeholder={placeholder} secret={secret} numeric={key === "login" && id === "gelbooru"} />;
  }

  async function run(action: "add" | "save" | "verify" | "download" | "phpsessid" | "refreshToken") {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      let text = "";
      if (action === "download") {
        const url = draft.url?.trim();
        if (!url || !/^https:\/\//i.test(url)) throw new Error("请输入以 https:// 开头的公开作品链接。");
        if (federated && new URL(url).hostname !== domain) throw new Error("作品链接与当前实例域名不一致。");
        const result = await api<{ bytes: number }>(endpoint + "verify-site-download", {
          method: "POST", headers, body: JSON.stringify({ site: id, url }),
        });
        text = "公开下载通过 · " + result.bytes.toLocaleString() + " 字节";
      } else if (action === "verify") {
        onUpdate(await api<SiteAccountsResponse>(endpoint + id + "/verify", { method: "POST", headers }));
        text = id === "pixiv" ? "网页会话验证通过" : "连接验证通过";
      } else if (action === "phpsessid" || action === "refreshToken") {
        onUpdate(await api<SiteAccountsResponse>(endpoint + id + "?field=" + action, { method: "DELETE", headers }));
        change(action, "");
        setClear(undefined);
        text = "已清除该项凭据";
      } else {
        if (federated && !domainPattern.test(domain)) throw new Error("请输入有效的实例域名，不含路径或端口。");
        if (action === "save") {
          const body = Object.fromEntries(Object.entries(draft)
            .filter(([key, value]) => key !== "domain" && key !== "url" && value.trim())
            .map(([key, value]) => [key, value.trim()]));
          if (booru && (!body.login || !body.apiKey)) throw new Error("请同时填写账号和 API Key。");
          if (id === "x" && (!body.authToken || !body.ct0)) throw new Error("请填写同一会话的 auth_token 和 ct0。");
          if (isPublicSite(id) && body.credential) {
            const domain = new URL(downloads[id][0]).hostname.replace(/^www\./, "");
            const rows = body.credential.split(/\r?\n/).map(row => row.replace(/^#HttpOnly_/, ""))
              .filter(row => row && !row.startsWith("#"));
            if (!rows.length || rows.some(row => {
              const fields = row.split("\t");
              const host = fields[0].replace(/^\./, "").toLowerCase();
              return fields.length !== 7 || (host !== domain && !host.endsWith("." + domain));
            })) throw new Error("请仅粘贴 " + domain + " 的 Netscape 格式记录，不要包含其他站点。");
          }
          if (body.credential?.length > 4000) throw new Error("凭据超过 4000 字符，请仅保留本站所需记录。");
          if (!Object.keys(body).length) throw new Error("请先填写要保存的内容。");
          if (federated && account?.configured && !window.confirm("该平台只保存一份令牌。确定替换现有令牌？")) return;
          onUpdate(await api<SiteAccountsResponse>(endpoint + id, { method: "PUT", headers, body: JSON.stringify(body) }));
          setDrafts(prev => ({ ...prev, [id]: { domain: draft.domain, url: draft.url } }));
          text = booru || body.phpsessid ? "已保存并验证" : "已加密保存";
        } else text = "已添加到站点与账号";
        onAdd(id, federated ? domain : undefined);
      }
      setFeedback({ site: id, text });
    } catch (error) {
      setFeedback({ site: id, error: true, text: error instanceof Error ? error.message : "操作失败，请重试。" });
      if (action === "verify") {
        const next = await api<SiteAccountsResponse>(endpoint.slice(0, -1), { cache: "no-store" }).catch(() => null);
        if (next) onUpdate(next);
      }
    } finally {
      setBusy(false);
    }
  }

  const unsupported = isUnsupportedSite(id);
  const testable = !unsupported && (publicOnly || federated || id === "bluesky" || id === "x");
  const adding = !unsupported && (!added || (federated && !domains.includes(domain)));
  const saveText = id === "x" ? "保存会话" : booru || (id === "pixiv" && draft.phpsessid?.trim()) ? "验证并保存" : "保存配置";
  const primary = unsupported ? "save" : dirty(draft) ? "save" : adding ? "add" : testable ? "download" : "save";
  const primaryText = unsupported ? "暂不支持" : primary === "add" ? (federated ? "添加实例" : "添加站点")
    : primary === "download" ? "测试同步下载" : adding ? "保存并添加" : saveText;
  const webStatus = !account?.hasWebSession ? "待配置" : account.lastError ? "验证失败" : account.lastVerifiedAt ? "已验证" : "已配置";
  const syncStatus = account?.hasSyncCredential ? "已配置" : "待配置";

  function move(event: KeyboardEvent<HTMLElement>, columns: number) {
    const items = [...event.currentTarget.querySelectorAll("button")];
    const index = items.indexOf(event.target as HTMLButtonElement);
    const delta = ({ ArrowLeft: -1, ArrowRight: 1, ArrowDown: columns, ArrowUp: -columns } as Record<string, number>)[event.key];
    if (!delta || index < 0) return;
    event.preventDefault();
    const target = items[index + delta];
    target?.focus();
    if (target && columns === 0) target.click();
  }

  return <dialog ref={dialog} className="site-catalog" aria-labelledby="catalog-title" data-detail={detail}
    onCancel={e => {
      e.preventDefault();
      if (busy) return;
      if (discard) setDiscard(false);
      else if (detail && mobile) back();
      else close();
    }}
    onKeyDown={e => {
      e.stopPropagation();
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !discard && !busy && (detail || !mobile)) {
        e.preventDefault();
        form.current?.requestSubmit();
      }
    }}>
    <header className="catalog-top" inert={discard}>
      <button className="catalog-back" disabled={busy} type="button" onClick={back} aria-label="返回列表"><ArrowLeft size={18} /></button>
      <h3 id="catalog-title">{initial ? "站点配置" : "添加站点"}</h3>
      <span>已添加 {SITE_REGISTRY.filter(site => !isUnsupportedSite(site.id) && enabled.includes(site.id)).length} / {SITE_REGISTRY.filter(site => !isUnsupportedSite(site.id)).length}</span>
      <label><Search size={15} /><input type="search" aria-label="搜索站点" placeholder="搜索站点名称…" value={query}
        disabled={busy} onChange={e => setQuery(e.target.value)} /></label>
      <button type="button" aria-label="关闭" onClick={close} disabled={busy}><X size={18} /></button>
    </header>
    <div className="catalog-body" inert={discard}>
      <div className="catalog-directory" inert={busy}>
        <div className="catalog-nav" role="group" aria-label="站点分类" onKeyDown={e => move(e, 0)}>
          {SITE_CATEGORIES.map(name => <button type="button" key={name} aria-pressed={category === name}
            onClick={() => setCategory(name)}>{name}</button>)}
        </div>
        <div className="catalog-tiles" role="listbox" aria-label="站点" onKeyDown={e => move(e, mobile ? 1 : 2)}>
          {filtered.map(site => {
            const exists = enabled.includes(site.id);
            const state = dirty(drafts[site.id]) ? "未保存" : status(site.id, exists, data.sites.find(item => item.site === site.id));
            return <button key={site.id} type="button" role="option" aria-selected={site.id === id}
              tabIndex={site.id === id ? 0 : -1} onClick={() => choose(site.id)}
              onKeyDown={event => {
                if (event.key === "Enter" && !mobile) {
                  event.preventDefault();
                  choose(site.id);
                  requestAnimationFrame(() => form.current?.querySelector("summary")?.focus());
                }
              }}>
              <SiteLogo site={site.id} /><span><strong>{site.name}</strong><small>{site.tagline}</small></span>
              <span className="catalog-line"><State text={state} /><span>{isUnsupportedSite(site.id) ? "暂不支持" : site.id === id && !mobile ? "配置中" : exists ? "配置" : "＋ 添加"}</span></span>
            </button>;
          })}
        </div>
        {!filtered.length && <p role="status">没有匹配的站点</p>}
      </div>
      {selected && <form key={id} ref={form} className="catalog-editor" onSubmit={e => { e.preventDefault(); void run(primary); }}>
        <div className="catalog-heading">
          <SiteLogo site={id} />
          <div><strong>{selected.name}</strong><small>{selected.tagline} · {status(id, added, account)}</small></div>
          <small><ShieldCheck size={15} />{data.storageProtection === "windows-dpapi"
            ? "DPAPI 本地加密"
            : data.storageProtection === "macos-keychain"
              ? "钥匙串加密"
              : data.storageProtection === "linux-secret-service"
                ? "密钥环加密"
                : "本地密钥加密"}</small>
        </div>
        <div className="catalog-scroll">
          <SiteGuide id={id} domain={domainPattern.test(domain) ? domain : ""} />
          {unsupported ? (
            <p className="catalog-feedback" role="status">当前版本暂不支持将该站点作为同步源，后续版本再评估支持。</p>
          ) : (
          <fieldset disabled={busy}>
            {id === "pixiv" && <>
              {(["phpsessid", "refreshToken"] as const).map(key => {
                const web = key === "phpsessid";
                const saved = web ? account?.hasWebSession : account?.hasSyncCredential;
                return <div key={key}>
                  <div className="catalog-line"><strong>{web ? "在线浏览与收藏" : "后台画师同步"}</strong>
                    {saved && <button type="button" className="catalog-clear" onClick={() => clear === key ? void run(key) : setClear(key)}>
                      {clear === key ? "确认清除" : "清除"}</button>}
                  </div>
                  {field(key, web ? "PHPSESSID" : "refresh-token", saved ? "已保存，留空保留现有值" : web ? "填写网页会话" : "填写 gallery-dl Pixiv 同步令牌")}
                </div>;
              })}
              <div className="catalog-summary">
                <div className="catalog-line">浏览与收藏<State text={webStatus} /></div>
                <div className="catalog-line">后台画师同步<State text={syncStatus} /></div>
              </div>
            </>}
            {booru && <>
              {field("login", id === "gelbooru" ? "用户 ID（数字）" : "用户名", account?.maskedIdentity ?? undefined, false)}
              {field("apiKey", "API Key", "填写完整密钥")}
            </>}
            {id === "x" && <>{field("authToken", "auth_token Cookie")}{field("ct0", "ct0 Cookie")}</>}
            {federated && <>
              <div>
                <Field label="实例域名" value={draft.domain ?? domain} onChange={value => change("domain", value)} placeholder="仅填写域名" />
                <div className="catalog-domains">
                  {[...new Set([...domains, ...(id === "misskey" ? ["misskey.io", "nijimiss.moe"] : ["mastodon.social", "pawoo.net", "mstdn.jp"])])].map(host =>
                    <button type="button" key={host} onClick={() => change("domain", host)}>{domains.includes(host) && <Check size={12} />}{host}</button>)}
                </div>
              </div>
              {field("credential", "平台访问令牌（可选）", "每个平台只保存一份令牌")}
            </>}
            {id === "bluesky" && <p className="sync-note">Bluesky 创作者主页通过公开接口同步，无需登录凭据。默认仅下载图片，可在同步设置中允许视频。</p>}
            {testable && field("url", "创作者主页或公开作品链接", "https://…", false)}
            {publicOnly && <details><summary>登录配置（可选）</summary>
              <p>在自己的浏览器中登录本站，使用可信的本地 Cookie 管理工具，选择「仅当前站点 → 导出 → Netscape（cookies.txt）」。用文本编辑器打开文件，粘贴本站记录，保留制表符。不要导出所有网站，也不要把文件发给他人。</p>
              <label>Cookie 文件内容<textarea autoComplete="off" value={draft.credential ?? ""} spellCheck={false}
                onChange={e => change("credential", e.target.value)} placeholder="仅粘贴本站的 Netscape 格式记录" /></label>
            </details>}
          </fieldset>
          )}
        </div>
        {!unsupported && (feedback?.site === id ? <p className="catalog-feedback" role={feedback.error ? "alert" : "status"}>{feedback.text}</p>
          : account?.lastError && <p className="catalog-feedback" role="alert">{account.lastError}</p>)}
        <footer>
          {!unsupported && canVerify && account?.configured && <button type="button" disabled={busy} onClick={() => void run("verify")}>
            {account.lastError ? "重试验证" : id === "pixiv" ? "验证网页会话" : "仅验证连接"}</button>}
          {!unsupported && testable && primary !== "download" && <button type="button" disabled={busy} onClick={() => void run("download")}>测试同步下载</button>}
          <button type="submit" className="catalog-primary" disabled={unsupported || busy || (primary === "save" && !dirty(draft))}>
            {busy ? "处理中…" : primaryText}
          </button>
        </footer>
      </form>}
    </div>
    {discard && <footer className="catalog-discard" role="alert">
      有未保存的内容
      <button type="button" autoFocus onClick={() => setDiscard(false)}>继续编辑</button>
      <button type="button" onClick={onClose}>放弃并关闭</button>
    </footer>}
  </dialog>;
}
