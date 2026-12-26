import { rememberCreator } from "./creator-summary";
import { defaultSubscription, parseCreatorHomepageUrl, PRIMARY_SYNC_PROVIDERS, sites, type Provider, type Subscription } from "../../server/subscription";
import { SubscriptionPolicy } from "./SubscriptionPolicy";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Check, Ellipsis, Image, PencilLine, Rss, Search, SlidersHorizontal, Star, UserRound, X } from "lucide-react";
import type { CreatorDetail, CreatorDirectory } from "../../server/vault/index";
import { api } from "../api";
import { creatorAvatarKey, creatorAvatarUrl, mediaUrl } from "../media";
import type { CreatorWorkFilter } from "../creator-selection";
import { CreatorArtworkPicker } from "./CreatorArtworkPicker";
import { CreatorAvatarPicker } from "./CreatorAvatarPicker";
import { computeCoverMetrics, type CoverMetrics } from "./creator-cover-metrics";
import type { MediaAccess } from "../types";
import { useCreatorSyncControls } from "./CreatorSyncControls";
import { ReadFeedButton } from "./ReadFeedButton";
import "./creator-profile.css";
import { CreatorMemberships } from "./CreatorGroups";

type Person = CreatorDirectory["creators"][number];
type Props = {
  profileId: string;
  person: Person;
  refreshGroups: () => void;
  groups: CreatorDirectory["groups"];
  loaded: number;
  grouped: boolean;
  selectedIds: ReadonlySet<string>;
  mediaAccess: MediaAccess | null;
  filter: CreatorWorkFilter;
  onFilter: (filter: CreatorWorkFilter) => void;
  onOpenTasks: () => void;
  tasksOpen: boolean;
  onReview: () => void;
  onChanged: () => void | Promise<void>;
  onSimilarity: (folderId: string) => void;
};

export function sourceLinks(person: Person, detail?: CreatorDetail) {
  const links = new Map<string, string>();
  for (const { provider, tag } of detail?.identities ?? []) {
    if (!/^\d+$/.test(tag)) continue;
    if (provider === "pixiv") links.set("Pixiv", "https://www.pixiv.net/users/" + tag);
    if (provider === "danbooru") links.set("Danbooru", "https://danbooru.donmai.us/artists/" + tag);
  }
  const sources = { ...person.extras };
  if (person.provider && person.sourceTag) sources[person.provider] ??= person.sourceTag;
  for (const [provider, tag] of Object.entries(sources)) {
    if (!tag) continue;
    if (provider === "pixiv" && /^\d+$/.test(tag)) links.set("Pixiv", "https://www.pixiv.net/users/" + tag);
    if (provider === "gelbooru") links.set("Gelbooru", "https://gelbooru.com/index.php?page=post&s=list&tags=" + encodeURIComponent(tag));
    if (provider === "danbooru") links.set("Danbooru", "https://danbooru.donmai.us/posts?tags=" + encodeURIComponent(tag));
    if (["gallery", "pixiv", "x", "misskey", "mastodon", "bluesky", "bilibili"].includes(provider) && URL.canParse(tag)) {
      const url = new URL(tag);
      if (url.protocol !== "https:" || url.username || url.password) continue;
      const host = url.hostname.replace(/^www\./, "");
      const label = provider === "x" || ["x.com", "twitter.com"].includes(host)
        ? "X"
        : provider === "misskey"
          ? "Misskey"
          : provider === "mastodon"
            ? "Mastodon"
            : provider === "bluesky"
              ? "Bluesky"
              : provider === "bilibili"
                ? "Bilibili"
                : host === "pixiv.net"
                  ? "Pixiv"
                  : host;
      links.set(label, url.href);
    }
  }
  for (const {provider,tag} of person.accounts) {
    const url=provider==="pixiv" && /^\d+$/.test(tag) ? "https://www.pixiv.net/users/"+tag : tag;
    if (!url.startsWith("https://") || !URL.canParse(url) || [...links.values()].includes(url)) continue;
    const parsed=new URL(url);
    if (!parsed.username && !parsed.password) links.set(provider==="pixiv" ? "Pixiv "+tag : (sites[provider] ?? parsed.hostname) + " " + (parsed.pathname.slice(1) || parsed.hostname),url);
  }
  return links;
}

function formatSize(bytes: number) {
  const power = Math.min(4, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  return Number((bytes / 1024 ** power).toFixed(1)) + " " + ["B", "KB", "MB", "GB", "TB"][power];
}

function CreatorBanner({ image, access }: { image: NonNullable<CreatorDetail["banner"]>; access: MediaAccess | null }) {
  const [kind, setKind] = useState<"preview" | "thumbnail" | null>("preview");
  if (!kind) return null;
  return <img alt="" decoding="async" src={mediaUrl(image.id, image.modificationTime, kind, access)}
    onError={() => setKind(kind === "preview" ? "thumbnail" : null)}/>;
}

type Panel = "banner" | "avatar" | "settings" | "more" | "note" | "subscribe" | "unsubscribe";

export function CreatorProfile({ profileId, person, groups, refreshGroups, loaded, grouped, selectedIds, mediaAccess,
  onChanged, onSimilarity, filter, onFilter, onOpenTasks, tasksOpen, onReview }: Props) {
  const [detail, setDetail] = useState<CreatorDetail>();
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [drawerTab, setDrawerTab] = useState<"appearance" | "sync" | "info">("appearance");
  const [appearanceView, setAppearanceView] = useState<"banner" | "avatar">("banner");
  const [editedPolicy, setEditedPolicy] = useState<Subscription | null>(null);
  const [sourceProvider, setSourceProvider] = useState<Provider>(person.provider ?? "gelbooru");
  const [sourceTagInput, setSourceTagInput] = useState<string>(person.sourceTag ?? "");
  const drawer = useRef<HTMLDialogElement>(null);
  const coverRef = useRef<HTMLDivElement>(null);
  const [coverMetrics, setCoverMetrics] = useState<CoverMetrics>(() => computeCoverMetrics(0, 0, false));
  const [bannerDraft, setBannerDraft] = useState<{ banner: NonNullable<CreatorDetail["banner"]> | null; position: number } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setSourceProvider(person.provider ?? "gelbooru");
    setSourceTagInput(person.sourceTag ?? "");
  }, [person.id, person.provider, person.sourceTag]);
  const isBannerPickerOpen = panel !== null && drawerTab === "appearance" && appearanceView === "banner";

  function open(next: Panel | null) {
    setMessage("");
    if (next !== "banner") setBannerDraft(null);
    if (next === "banner" || next === "avatar") { setDrawerTab("appearance"); setAppearanceView(next); }
    else if (next === "settings" || next === "subscribe") setDrawerTab("sync");
    else if (next === "more" || next === "note") setDrawerTab("info");
    setPanel(next);
  }

  function selectDrawerTab(next: "appearance" | "sync" | "info") {
    if (next !== "appearance" || appearanceView !== "banner") setBannerDraft(null);
    setDrawerTab(next);
    setPanel(next === "appearance" ? appearanceView : next === "sync" ? (configured ? "settings" : "subscribe") : "note");
  }

  const isDrawerOpen = panel !== null;
  useEffect(() => {
    const element = drawer.current;
    if (!element || !isDrawerOpen) return;
    element.showModal();
    return () => element.close();
  }, [isDrawerOpen]);
  useEffect(() => {
    if (!isBannerPickerOpen) return;
    const element = coverRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      const hasImg = Boolean(element.querySelector("img"));
      const next = computeCoverMetrics(rect.width, rect.height, hasImg);
      setCoverMetrics(current =>
        Math.abs(current.width - next.width) < 0.5 &&
        Math.abs(current.height - next.height) < 0.5 &&
        current.portraitSize === next.portraitSize
          ? current
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isBannerPickerOpen, bannerDraft?.banner?.id, detail?.banner?.id]);
  const configured = Boolean(person.provider);
  const initialPolicy = detail?.subscription ?? detail?.globalSubscription ?? defaultSubscription;
  const policyChanged = useMemo(
    () => Boolean(editedPolicy && JSON.stringify(editedPolicy) !== JSON.stringify(initialPolicy)),
    [editedPolicy, initialPolicy],
  );
  const sync = useCreatorSyncControls({ enabled: configured, profileId, creatorId: person.id, onChanged, onOpenTasks,
    tasksOpen, onReview, onCloseSettings: () => open(null) });

  const personId = person.id;
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ profileId, creatorId: personId });
    void api<CreatorDetail>("/api/admin/creators?" + query, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) { rememberCreator(profileId, personId, data); setDetail(data); setSavedNote(data.note); } })
      .catch(error => { if (!controller.signal.aborted) setMessage(String(error)); });
    return () => controller.abort();
  }, [profileId, personId, revision]);

  async function submit(action: "subscription" | "update" | "schedule" | "setSource" | "preferences" | "group" | "unassign" | "profileImage" | "selectAvatar", payload: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await api("/api/admin/creators", { method: "POST", headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action, id: person.id, ...payload }) });
      if (typeof payload.note === "string") {
        const note = payload.note.trim();
        setDetail(current => current && { ...current, note });
        setSavedNote(note);
        open(null);
      }
      if (action === "profileImage" || action === "selectAvatar") {
        if (
          action === "profileImage" &&
          payload.slot === "banner" &&
          typeof payload.assetUid === "string" &&
          typeof payload.position === "number" &&
          bannerDraft?.banner?.id === payload.assetUid
        ) {
          const nextBanner = bannerDraft.banner;
          const nextPosition = payload.position;
          setDetail(current => current && { ...current, banner: nextBanner, bannerPosition: nextPosition, customBanner: true });
        }
        setRevision(n => n + 1);
        onChanged();
        open(null);
        return;
      }
      if (action === "subscription") {
        setRevision(n=>n+1);
        setMessage(payload.policy ? "已为这位画师保存同步偏好" : "已恢复全局设置");
      }
      if (action === "schedule") setMessage("同步周期已更新");
      if (action === "preferences") setMessage("同步规则已保存");
      if (action === "setSource") setMessage("同步来源已更新");
      if (payload.autoSubscribe || payload.subscribed === false) open(null);
      if (action === "unassign") setMessage("已移除所选关联");
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  const banner = detail?.banner;
  const displayedBanner = isBannerPickerOpen && bannerDraft ? bannerDraft.banner : banner;
  const displayedBannerPosition = isBannerPickerOpen && bannerDraft ? bannerDraft.position : (detail?.bannerPosition ?? 35);
  const avatar = detail?.avatar;
  const syncDate = detail?.lastSync ? new Date(detail.lastSync) : null;
  const links = useMemo(() => sourceLinks(person, detail), [detail, person]);
  const filters = [
    ["all", "全部作品", person.count],
    ["unread", "未读", detail?.unread],
    ["starred", "收藏", detail?.starred],
  ] as const;
  const validSync = syncDate && Number.isFinite(syncDate.getTime());
  const loadedLabel = "已载入 " + loaded + (grouped ? " 组及单图" : " 项");

  return <>
    {!!detail?.unread && <ReadFeedButton key={filter} profileId={profileId} creatorId={person.id}
      unreadOnly={filter === "unread"} onChanged={onChanged} />}
    <section className="creator-profile" aria-label="创作者详情">
    <div className="creator-hero">
      <div ref={coverRef} className="creator-cover" title={displayedBanner?.name} style={{objectPosition: "center " + displayedBannerPosition + "%"}}>
        {displayedBanner && <CreatorBanner key={displayedBanner.id + ":" + displayedBanner.modificationTime} image={displayedBanner} access={mediaAccess}/>}
        {detail && <button className="creator-cover-edit" onClick={() => open("banner")} aria-label="调整封面">
          <Image size={15}/><span>调整封面</span>
        </button>}
      </div>
      <div className="creator-bio">
        <div className="creator-name">
          <button className="creator-portrait" onClick={() => open("avatar")} disabled={!detail} aria-label="更换头像" title="更换头像">
            <UserRound size={29}/>
            {avatar && <img key={creatorAvatarKey(avatar)} alt=""
              src={creatorAvatarUrl(avatar, mediaAccess)}
              onError={event => { event.currentTarget.hidden = true; }}/>}
          </button>
          <div>
            <h2 className={person.topic ? undefined : "artist-name"} title={person.name}>{person.name}</h2>
            {!!person.aliases.length && <p title={person.aliases.join(" / ")}>{person.aliases.join(" / ")}</p>}
          </div>
        </div>
        <div className="creator-stats" title={loadedLabel}>
          <span><b>{person.count.toLocaleString()}</b> 件作品</span>
          <CreatorMemberships person={person} profileId={profileId} groups={groups} refresh={refreshGroups}/>
          {detail && <><span><b data-unread-count>{detail.unread}</b> 未读</span><span>{formatSize(detail.bytes)}</span></>}
          {validSync && <span title={syncDate.toLocaleString("zh-CN")}>最近同步 {syncDate.toLocaleDateString("zh-CN")}</span>}
          {person.subscribed && configured && !person.hours && <span>仅手动同步</span>}
          {detail && !detail.note && <button className="creator-note" onClick={() => open("note")} title="添加备注" aria-label="添加备注">
            <PencilLine size={14}/>
          </button>}
        </div>
        {links.size > 0 && <div className="creator-links">{[...links].map(([label,url]) =>
          <a key={label} href={url} target="_blank" rel="noopener noreferrer">{label}<ArrowUpRight size={12}/></a>
        )}</div>}
        {detail?.note && <button className="creator-note" onClick={() => open("note")} title={detail.note}>
          <PencilLine size={13}/><span>{detail.note}</span>
        </button>}
        <div className="creator-tools">
          <button className={person.subscribed ? "profile-primary" : ""} disabled={busy} aria-pressed={person.subscribed}
            title={person.subscribed ? "取消订阅" : "按默认周期自动同步，首次同步可能补全历史"}
            onClick={() => {
              if (person.subscribed) open("unsubscribe");
              else if (!configured) open("subscribe");
              else void submit("update", { autoSubscribe: true });
            }}>
            {person.subscribed ? <><Check size={15}/>已订阅</> : <><Rss size={14}/>订阅</>}
          </button>
          <button className="creator-star" disabled={busy} aria-label={person.favorite ? "已收藏" : "收藏"} aria-pressed={person.favorite}
            onClick={() => void submit("update", { favorite: !person.favorite })}>
            <Star size={14} fill={person.favorite ? "currentColor" : "none"}/><span>{person.favorite ? "已收藏" : "收藏"}</span>
          </button>
          {sync.primary}
          <button className="profile-icon" onClick={() => open("settings")} title="同步设置" aria-label="同步设置">
            <SlidersHorizontal size={16}/>{!configured && "设置来源"}
          </button>
          <button className="profile-icon" onClick={() => open("more")} aria-label="更多画师操作" title="更多画师操作"><Ellipsis size={18}/></button>
        </div>
        {sync.status}
        {!panel && (message || person.syncError) && <p role="status">{message || person.syncError}</p>}
      </div>
    </div>
    <div className="creator-workbar">
      {filters.map(([key,label,count]) => <button key={key} aria-pressed={filter===key} onClick={() => onFilter(key)}>
        {label} <small data-unread-count={key === "unread" || undefined}>{count?.toLocaleString()}</small>
      </button>)}
    </div>
    {panel && <dialog ref={drawer} className={"creator-drawer" + (isBannerPickerOpen ? " is-banner-picker" : "")} aria-label="画师管理抽屉"
      onCancel={() => open(null)} onKeyDown={e => e.stopPropagation()}
      onClick={e => { if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) open(null); }}>
      <header className="creator-inspector-head">
        <span className="inspector-avatar">{avatar && <img alt="" src={creatorAvatarUrl(avatar, mediaAccess)}/>}</span>
        <strong title={person.name}>{person.name}</strong><span className="inspector-count">{person.count.toLocaleString()} 项</span>
        <button className="inspector-icon" onClick={() => { if (person.folderIds.length === 1) { open(null); onSimilarity(person.folderIds[0]); } }} disabled={person.folderIds.length !== 1} aria-label="检查相似图片" title="检查相似图片"><Search size={16}/></button>
        <button className="inspector-icon" onClick={() => open(null)} aria-label="关闭"><X size={18}/></button>
      </header>
      <nav className="creator-inspector-tabs" aria-label="画师管理分类">
        <button aria-current={drawerTab === "appearance" ? "page" : undefined} onClick={() => selectDrawerTab("appearance")}>外观</button>
        <button aria-current={drawerTab === "sync" ? "page" : undefined} onClick={() => selectDrawerTab("sync")}>同步</button>
        <button aria-current={drawerTab === "info" ? "page" : undefined} onClick={() => selectDrawerTab("info")}>资料与备注</button>
      </nav>
      <div className="creator-inspector-content">
      {message && <p role="status">{message}</p>}
      {drawerTab === "appearance" && <>
        <div className="inspector-subtabs"><button aria-pressed={appearanceView === "banner"} onClick={() => {setAppearanceView("banner");setPanel("banner");}}>封面</button><button aria-pressed={appearanceView === "avatar"} onClick={() => {setBannerDraft(null);setAppearanceView("avatar");setPanel("avatar");}}>头像</button></div>
        {appearanceView === "banner" && detail && <CreatorArtworkPicker key="banner" creatorId={person.id} detail={detail} slot="banner" access={mediaAccess} busy={busy} coverMetrics={coverMetrics} onPreviewChange={setBannerDraft} onSave={(assetUid,position) => void submit("profileImage",{slot:"banner",assetUid,position})}/>}
        {appearanceView === "avatar" && detail && <CreatorAvatarPicker key={"avatar:"+person.id} profileId={profileId} creatorId={person.id} detail={detail} access={mediaAccess} busy={busy} onDetailChange={(next) => { rememberCreator(profileId, person.id, next); setDetail(next); }} onSave={(payload) => void submit("selectAvatar", payload)} onOpenSettings={() => open("settings")}/>}
      </>}
      {drawerTab === "info" && detail && <>
        <section className="inspector-card"><div className="inspector-card-title"><strong>个人备注</strong><span>{detail.note.length} / 500</span></div><form onSubmit={event => {event.preventDefault();void submit("update", {note:new FormData(event.currentTarget).get("note")});}}><textarea aria-label="画师备注" name="note" value={detail.note} onChange={event => setDetail({...detail,note:event.target.value})} maxLength={500} rows={4} placeholder="记录画师风格偏好、关注理由或整理说明…"/></form></section>
        <section className="inspector-card"><strong>画师概览</strong><div className="inspector-metrics"><div>已收录作品<b>{person.count.toLocaleString()} 项</b></div><div>已绑定来源<b>{person.accounts.length + (person.provider ? 1 : 0)} 个</b></div><div>当前分组<b>{person.groups.map(id => groups.find(group => group.id === id)?.name).filter(Boolean).join("、") || "未分组"}</b></div><div>最近同步<b>{validSync ? syncDate.toLocaleDateString("zh-CN") : "暂无"}</b></div></div></section>
        <section className="inspector-card"><strong>快捷维护</strong><button className="inspector-action" disabled={person.folderIds.length !== 1} onClick={() => {if(person.folderIds.length===1){open(null);onSimilarity(person.folderIds[0]);}}}><Search size={16}/>检查该画师相似图片 <span>›</span></button><button className="inspector-action" onClick={() => open("settings")}><SlidersHorizontal size={16}/>管理别名与绑定账号 <span>›</span></button></section>
        {!!groups.length && <section className="inspector-card"><label>当前分组<select aria-label="编辑所属分组" disabled={busy} value="" onChange={e => void submit("group",{groupId:e.target.value,member:!person.groups.includes(e.target.value)})}><option value="" disabled>加入或移出分组</option>{groups.map(g => <option key={g.id} value={g.id}>{person.groups.includes(g.id) ? "移出" : "加入"} · {g.name}</option>)}</select></label></section>}
        {!!selectedIds.size && <button disabled={busy} onClick={() => void submit("unassign",{assetUids:[...selectedIds]})}>移除所选关联</button>}
      </>}
      {drawerTab === "sync" && <>
      {panel === "unsubscribe" && <><p>停止自动同步「<span className={person.topic ? undefined : "artist-name"}>{person.name}</span>」，保留已入库的作品和来源设置。</p><button disabled={busy} onClick={() => void submit("update", { subscribed: false })}>取消订阅</button></>}
      {(panel === "settings" || panel === "subscribe") && <>
        <section className="inspector-card"><div className="inspector-card-title"><strong>同步周期与记录</strong>{configured && <button className="inspector-text-action" onClick={() => {open(null);onOpenTasks();}}>查看同步记录 ›</button>}</div>
          <div className="inspector-setting-row"><span>同步周期</span>{person.subscribed && configured ? <select aria-label="定时同步" disabled={busy} value={person.hours ?? 0} onChange={event => {const hours=Number(event.target.value);if(!hours || window.confirm("服务运行时将自动检查并下载这位创作者的作品，首次检查可能补全历史。确定启用？")) void submit("schedule",{hours});}}><option value={0}>仅手动同步</option><option value={-1}>跟随默认周期</option>{[1,6,12,24,72,168].map(hours=><option key={hours} value={hours}>每 {hours} 小时同步</option>)}</select> : <span>跟随默认周期</span>}</div>
          <div className="inspector-setting-row"><span>新作品处理</span><span>{detail?.subscription?.review ?? detail?.globalSubscription?.review ? "先审核再入库" : "自动入库"}</span></div>
          {sync.history && <div className="inspector-setting-row">{sync.history}</div>}
        </section>
        {panel === "subscribe" && <p>按默认周期自动同步，首次同步可能补全历史。</p>}
        {person.syncError && <p role="alert">{person.syncError}</p>}
        {configured && detail && <details className="creator-source" open><summary>下载策略与站点优先级</summary><SubscriptionPolicy key={`${person.id}:${revision}:${detail.subscription ? "custom" : "global"}`} initial={initialPolicy} busy={busy} onSave={policy=>void submit("subscription",{policy})} onChange={setEditedPolicy} hideActions/></details>}
        <details open={!configured} className="creator-source" key={"source:" + person.id}>
          <summary>{person.provider ? sites[person.provider] + " · " + person.sourceTag : "账号绑定与同步来源"}</summary>
          {person.accounts.map(({provider,tag})=><div key={provider+tag} className="creator-actions">{sites[provider]} · {tag || "已停用"}<button disabled={busy} onClick={()=>void submit("setSource",{provider,tag,remove:true})}>移除覆盖</button></div>)}
          {person.provider && <small>绑定账号不会自动启用下载站。替换会覆盖该站已有账号。Instagram、Pinterest、ArtStation、Behance 暂不支持作为同步源。</small>}
          <form onSubmit={event => {event.preventDefault();const form=new FormData(event.currentTarget);void submit("setSource",{provider:sourceProvider,tag:sourceTagInput.trim(),append:form.has("append"),autoSubscribe:panel === "subscribe"});}}>
            <select name="provider" aria-label="来源站点" value={sourceProvider} onChange={event => setSourceProvider(event.currentTarget.value as Provider)}>
              {(person.provider === "gallery" ? [...PRIMARY_SYNC_PROVIDERS, "gallery" as const] : PRIMARY_SYNC_PROVIDERS).map(key =>
                <option key={key} value={key}>{sites[key]}</option>)}
            </select>
            {configured && <label><input type="checkbox" name="append" defaultChecked/> 同站追加，保留原账号</label>}
            <div className="folder-search"><input name="tag" aria-label="来源标签或创作者主页网址" placeholder={({
              gelbooru: "Gelbooru 画师标签或列表网址",
              danbooru: "Danbooru 画师标签或列表网址",
              pixiv: "Pixiv 用户 ID 或主页网址",
              x: "https://x.com/用户名 或 @用户名",
              misskey: "https://misskey.io/@用户名",
              mastodon: "https://mastodon.social/@用户名",
              bluesky: "https://bsky.app/profile/handle",
              bilibili: "https://space.bilibili.com/UID",
              gallery: "允许域名内的 HTTPS 网址",
            } as Record<Provider, string>)[sourceProvider]} maxLength={200} required value={sourceTagInput} onChange={event => {
              const nextVal = event.currentTarget.value;
              setSourceTagInput(nextVal);
              const detected = parseCreatorHomepageUrl(nextVal);
              if (detected) setSourceProvider(detected.provider);
            }}/><button disabled={busy}>{panel === "subscribe" ? "保存并订阅" : "保存来源"}</button></div>
          </form>
        </details>
        {configured && <details className="creator-source" key={"rules:"+person.id}><summary>同步规则与自动转换</summary><form className="creator-rules" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);const tags=(field:string)=>String(data.get(field) ?? "").split(/[,，]/).map(t=>t.trim()).filter(Boolean);const videoSetting=String(data.get("includeVideos") ?? "inherit");void submit("preferences",{ratings:tags("ratings"),includeTags:tags("includeTags"),excludeTags:tags("excludeTags"),initialAfter:data.get("initialAfter"),maxItems:Number(data.get("maxItems")),convert:data.get("convert"),...(videoSetting === "inherit" ? {} : {includeVideos: videoSetting === "true"})});}}>
            <label>包含全部标签<input name="includeTags" placeholder="逗号分隔" defaultValue={person.rules.includeTags?.join(", ")}/></label><label>排除任一标签<input name="excludeTags" placeholder="逗号分隔" defaultValue={person.rules.excludeTags?.join(", ")}/></label><label>允许分级<input name="ratings" placeholder="g, s, q, e" defaultValue={person.rules.ratings?.join(", ")}/></label><label>起始日期<input type="date" name="initialAfter" defaultValue={person.rules.initialAfter?.slice(0,10)}/></label><label>每批上限<input name="maxItems" type="number" min={0} max={500} defaultValue={person.rules.maxItems ?? 500}/></label><select name="includeVideos" aria-label="社交平台视频同步" defaultValue={person.rules.includeVideos === undefined ? "inherit" : String(person.rules.includeVideos)}><option value="inherit">视频：跟随图库设置</option><option value="false">视频：仅下载图片</option><option value="true">视频：同时下载视频</option></select><select name="convert" aria-label="导入后转换" defaultValue={person.rules.convert ?? "inherit"}><option value="inherit">跟随图库设置</option><option value="">不转换</option><option value="avif">追加 AVIF 副本</option><option value="webp">追加 WebP 副本</option></select><small>仅处理静态图片。是否替换原图由「导入与转换」设置决定。</small><button disabled={busy}>保存规则</button>
          </form></details>}
      </>}
      </>}
      </div>
      {drawerTab === "info" && detail && <footer className="creator-inspector-footer">
        <button className="inspector-text-action" disabled={busy || !detail.note} onClick={() => setDetail({...detail,note:""})}>清空</button>
        <button className="profile-primary" disabled={busy || detail.note.trim() === savedNote} onClick={() => void submit("update", {note: detail.note})}><Check size={14}/>保存备注</button>
      </footer>}
      {drawerTab === "sync" && <footer className="creator-inspector-footer">
        <button className="inspector-text-action" disabled={busy} onClick={() => {setEditedPolicy(null);void submit("subscription",{policy:null});}}>恢复全局默认</button>
        <button className="profile-primary" disabled={busy || !configured || !policyChanged} onClick={() => editedPolicy && void submit("subscription",{policy:editedPolicy})}><Check size={14}/>保存偏好</button>
      </footer>}
    </dialog>}
  </section></>;
}
