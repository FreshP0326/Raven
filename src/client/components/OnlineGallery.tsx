import {ContextMenu,Row,Divider} from "./ContextMenu";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, FolderInput, Search, Flame, Heart, Shuffle, RefreshCw, LogIn, Eye, EyeOff, KeyRound, CalendarDays, Tags, ScanSearch, X, Globe2, RotateCw, ArrowLeft, UserRound, Check } from "lucide-react";
import { buildWaterfallLayout, getVisibleTiles } from "../layouts";
import { useGalleryZoom } from "../useGalleryZoom";
import type { Candidate } from "../../server/vault/index";
import { api, cancelImportBatch, completeImportBatch, createImportBatch, uploadImportFile } from "../api";
import type { Folder } from "../types";
import type { OnlineGalleryPost, OnlineGallerySource, GalleryMode, GallerySettings } from "../../server/online-gallery";
import { GalleryTagInput } from "./GalleryTagInput";

const sources: Record<OnlineGallerySource, string> = { pixiv: "Pixiv", danbooru: "Danbooru", gelbooru: "Gelbooru" };
const modes = [
  { id: "search", label: "搜索", Icon: Search },
  { id: "popular", label: "热门", Icon: Flame },
  { id: "favorites", label: "收藏", Icon: Heart },
] as const;
type GalleryQuery = {
  source: OnlineGallerySource; mode: GalleryMode; q: string; random: boolean;
  from: string; to: string; userId?: string;
};
const initialQuery: GalleryQuery = { source: "danbooru", mode: "search", q: "", random: false, from: "", to: "" };
const settingsUrl = "/api/admin/online-gallery/settings";

function GalleryLogin({ source, configured, onClose, onSaved }: {
  source: OnlineGallerySource; configured: boolean; onClose: () => void; onSaved: (settings: GallerySettings) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const pixiv = source === "pixiv";
  const name = sources[source];
  const loginLabel = source === "gelbooru" ? "用户 ID" : "用户名";
  const secretLabel = pixiv ? "PHPSESSID" : "API Key";
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  async function save(data?: FormData) {
    if (saving) return;
    setSaving(true);
    setError("");
    const secret = String(data?.get("secret") ?? "").trim();
    const body = !data ? { source, clear: true } : pixiv ? { source, pixivSessionId: secret }
      : { source, login: String(data.get("login")).trim(), apiKey: secret };
    try {
      onSaved(await api<GallerySettings>(settingsUrl, {
        method: "PUT", headers: { "x-raven-admin": "1" }, body: JSON.stringify(body),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "登录失败");
      setSaving(false);
    }
  }
  return <dialog ref={dialog} className="online-login" aria-label={"登录 " + name}
    onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}
    onKeyDown={e => e.stopPropagation()}
    onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
    <form onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)); }}>
      <header><strong>{configured ? "管理 " : "登录 "}{name}</strong>
        <button type="button" disabled={saving} onClick={onClose} aria-label="关闭登录"><X size={18} /></button>
      </header>
      <p>{configured ? "已登录，可更换账号或退出。" : "登录后可查看站内收藏。"}凭据经加密后持久化保存，与「设置 → 站点与账号」及画师同步共用。</p>
      {!pixiv && <label><UserRound size={16}/><input required name="login" aria-label={loginLabel} placeholder={loginLabel + " *"}
        autoComplete="off" maxLength={100} inputMode={source === "gelbooru" ? "numeric" : "text"} /></label>}
      <label><KeyRound size={16}/><input required name="secret" aria-label={secretLabel} placeholder={secretLabel + " *"}
        type={visible ? "text" : "password"} autoComplete="off" maxLength={pixiv ? 4096 : 512} />
        <button type="button" aria-label={visible ? "隐藏凭据" : "显示凭据"} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff size={16}/> : <Eye size={16}/>}
        </button>
      </label>
      {pixiv ? <small>使用 Pixiv 网页会话，勿输入账号密码。</small> :
        <a href={source === "danbooru" ? "https://danbooru.donmai.us/profile" : "https://gelbooru.com/index.php?page=account&s=options"}
          target="_blank" rel="noreferrer">如何获取 API Key？</a>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {configured && <button type="button" disabled={saving} onClick={() => void save()}>退出登录</button>}
        <button type="button" disabled={saving} onClick={onClose}>取消</button>
        <button disabled={saving}>{saving ? "处理中…" : "登录"}</button>
      </footer>
    </form>
  </dialog>;
}

function originalImageUrl(post: OnlineGalleryPost) {
  const url = new URL(post.imageUrl, window.location.origin);
  url.searchParams.set("download", "1");
  return url.href;
}

const keyOf = (post: OnlineGalleryPost) => post.source + ":" + post.id;
const artistKey = (post: OnlineGalleryPost) => post.source + ":" + (post.authorId || post.author || "#" + post.id);
interface OnlineGalleryProps {
  vault: boolean;
  profileId: string;
  folders: Folder[];
  onClose: () => void;
  onImported: () => void;
}

function flattenFolders(folders: Folder[], depth = 0): Array<{ folder: Folder; label: string }> {
  return folders.flatMap((folder) => [
    { folder, label: `${"　".repeat(depth)}${folder.name}` },
    ...flattenFolders(folder.children ?? [], depth + 1),
  ]);
}

const FolderOptions = memo(function FolderOptions({
  folders,
}: {
  folders: ReadonlyArray<{ folder: Folder; label: string }>;
}) {
  return (
    <>
      <option value="">图库根目录</option>
      {folders.map(({ folder, label }) => (
        <option key={folder.id} value={folder.id}>
          {label}
        </option>
      ))}
    </>
  );
});

export const OnlineGallery = memo(function OnlineGallery({ vault, profileId, folders, onClose, onImported }: OnlineGalleryProps) {
  const zoom = useGalleryZoom();
  const [draft, setDraft] = useState(initialQuery);
  const { source, q: query, mode, random } = draft;
  const [applied, setApplied] = useState(initialQuery);
  const [fuzzy, setFuzzy] = useState(false);
  const [suggestions, setSuggestions] = useState({ online: true, dictionary: true, local: true });
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const [items, setItems] = useState<OnlineGalleryPost[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<OnlineGalleryPost | null>(null);
  const [tagTranslations, setTagTranslations] = useState<Record<string, string>>({});
  const [tagTranslationLoading, setTagTranslationLoading] = useState(false);
  const [targetFolder, setTargetFolder] = useState("");
  const [creatorFolder, setCreatorFolder] = useState(false);
  const [accounts, setAccounts] = useState<GallerySettings["configured"]>({ pixiv: false, danbooru: false, gelbooru: false });
  const [showSettings, setShowSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(0);
  const [full, setFull] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState(new Set<string>());
  const [confirmed, setConfirmed] = useState(new Map<string, string>());
  const [artist, setArtist] = useState("");
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const [menu, setMenu] = useState<{ post: OnlineGalleryPost; x: number; y: number } | null>(null);
  const [artistReturn, setArtistReturn] = useState<{ items: OnlineGalleryPost[]; query: GalleryQuery; page: number; scrollTop: number } | null>(null);
  const [artistView, setArtistView] = useState("");
  const [showTargetPicker, setShowTargetPicker] = useState(false);
  const [queuedPosts, setQueuedPosts] = useState<OnlineGalleryPost[]>([]);
  const viewport = useRef<HTMLDivElement>(null);
  const allFolders = useMemo(() => flattenFolders(folders), [folders]);
  const folderNameById = useMemo(
    () => new Map(allFolders.map(({ folder }) => [folder.id, folder.name])),
    [allFolders],
  );
  const layout = useMemo(
    () => buildWaterfallLayout(items, viewportSize.width, { targetSize: (196 * zoom) / 100 }),
    [items, viewportSize.width, zoom],
  );
  const overscan = Math.max(600, viewportSize.height || 900);
  const visibleTiles = useMemo(
    () => getVisibleTiles(layout, layout.tallest, scrollTop - overscan, scrollTop + (viewportSize.height || 900) + overscan),
    [layout, overscan, scrollTop, viewportSize.height],
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => {
      setViewportSize((prev) => (prev.width === el.clientWidth && prev.height === el.clientHeight
        ? prev
        : { width: el.clientWidth, height: el.clientHeight }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    let rafId = 0;
    const sync = () => {
      rafId = 0;
      const top = el.scrollTop;
      setScrollTop((anchor) => (anchor === 0 || Math.abs(top - anchor) >= overscan / 3 ? top : anchor));
    };
    const onScroll = () => {
      if (!rafId) rafId = requestAnimationFrame(sync);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(rafId);
      el.removeEventListener("scroll", onScroll);
    };
  }, [overscan]);
  useEffect(() => {
    const controller = new AbortController();
    void api<GallerySettings>(settingsUrl, { signal: controller.signal })
      .then(r => { if (r.configured) setAccounts(r.configured); })
      .catch(() => { if (!controller.signal.aborted) setError("无法读取站点登录状态"); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    setTagTranslations({});
    if (!selected || selected.source !== "pixiv") {
      setTagTranslationLoading(false);
      return;
    }
    const controller = new AbortController();
    setTagTranslationLoading(true);
    void api<{ translations: Record<string, string> }>("/api/admin/online-gallery/pixiv-details", {
      method: "POST",
      headers: { "x-raven-admin": "1" },
      body: JSON.stringify({ id: selected.id, tags: selected.tags }),
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setTagTranslations(result.translations);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setTagTranslationLoading(false);
      });
    return () => controller.abort();
  }, [selected]);
  function openPost(post: OnlineGalleryPost | null) {
    setSelected(post);
    setCandidates([]);
    setFull(false);
    setArtist(
      post
        ? post.source === "pixiv" && post.authorId
          ? "https://www.pixiv.net/users/" + post.authorId
          : post.author
        : "",
    );
  }
  useEffect(() => {
    if (!selected || !creatorFolder || confirmed.has(artistKey(selected)) || !artist.trim()) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setArchiveBusy(true);
      void api<{ candidates: Candidate[] }>(
        "/api/admin/online-gallery/artist-candidates?" + new URLSearchParams({ q: artist.trim() }),
        { signal: controller.signal },
      )
        .then((r) => {
          if (!controller.signal.aborted) setCandidates(r.candidates);
        })
        .catch(() => {
          if (!controller.signal.aborted) setError("候选查询失败，可手动确认名称");
        })
        .finally(() => {
          if (!controller.signal.aborted) setArchiveBusy(false);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setArchiveBusy(false);
    };
  }, [artist, selected, creatorFolder, confirmed]);
  function resetResults() {
    pending.current?.abort();
    setLoading(false);
    setPage(0);
    setItems([]);
    setSelectedKeys(new Set());
    setError("");
    openPost(null);
    setMenu(null);
  }
  async function runSearch(next = 1, filters = draft, configured = accounts) {
    if (busy) return;
    const { source, mode, random, userId } = filters;
    const q = filters.q.trim();
    if (next === 1) resetResults();
    if (mode === "favorites" && !configured[source]) return;
    if (source === "pixiv" && mode === "search" && !q && !random) {
      setError("请输入 Pixiv 关键词，或点「随机」浏览周榜");
      return;
    }
    if (filters.from && filters.to && filters.from > filters.to) {
      setError("开始日期不能晚于结束日期");
      return;
    }
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError("");
    openPost(null);
    const params = new URLSearchParams({ source, mode, q, page: String(next) });
    if (random) params.set("random", "1");
    if (userId) params.set("userId", userId);
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    try {
      const result = await api<{ items: OnlineGalleryPost[] }>(
        "/api/admin/online-gallery/search?" + params, { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setApplied(filters);
      setPage(next);
      setItems(result.items);
      setSelectedKeys(new Set());
      viewport.current?.scrollTo(0, 0);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "搜索失败");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  function changeMode(next: GalleryQuery) {
    setArtistReturn(null);
    setDraft(next);
    void runSearch(1, next);
  }
  function browseArtist(post: OnlineGalleryPost) {
    if (!post.author.trim()) return;
    setArtistReturn({ items, query: applied, page, scrollTop: viewport.current?.scrollTop ?? 0 });
    setArtistView(post.author);
    const next = { ...initialQuery, source, q: source === "pixiv" ? post.author : post.author.replaceAll(" ", "_"),
      userId: source === "pixiv" ? post.authorId : undefined };
    setDraft(next);
    void runSearch(1, next);
  }
  function returnFromArtist() {
    if (!artistReturn) return;
    resetResults();
    setItems(artistReturn.items);
    setApplied(artistReturn.query);
    setDraft(artistReturn.query);
    setPage(artistReturn.page);
    setArtistReturn(null);
    window.requestAnimationFrame(() => viewport.current?.scrollTo(0, artistReturn.scrollTop));
  }
  async function downloadPost(post: OnlineGalleryPost) {
    const link = document.createElement("a");
    link.href = originalImageUrl(post);
    link.download = `${post.source}-${post.id}`;
    document.body.append(link);
    link.click();
    link.remove();
  }
  function chooseTarget(posts: OnlineGalleryPost[]) {
    setQueuedPosts(posts);
    setShowTargetPicker(true);
    setMenu(null);
  }
  async function importPost(post: OnlineGalleryPost) {
    const response = await fetch(originalImageUrl(post));
    if (!response.ok) throw new Error((await response.json()).error || "图片下载失败");
    const blob = await response.blob();
    const ext = blob.type.split("/")[1]?.replace("jpeg", "jpg");
    if (!["jpg", "png", "gif", "webp", "tiff"].includes(ext)) throw new Error("不支持的图片格式");
    const file = new File([blob], post.source + "-" + post.id + "." + ext, { type: blob.type });
    const folder = creatorFolder ? confirmed.get(artistKey(post)) : "";
    const path = folder ? folder.replace(/[\\/:*?"<>|]/g, "_") + "/" + file.name : file.name;
    const folderId = targetFolder || null;
    const batch = vault ? "" : await createImportBatch(profileId, folderId);
    try {
      const upload = await uploadImportFile(
        batch,
        file,
        path,
        () => undefined,
        post.originalUrl,
        vault ? { profileId, folderId } : undefined,
      );
      const result = upload.outcome === "staged" ? await completeImportBatch(batch) : upload;
      if (result.outcome !== "completed") throw new Error(result.outcome === "failed" ? result.error : "导入未完成");
    } finally {
      if (batch) await cancelImportBatch(batch).catch(() => undefined);
    }
  }
  async function importPosts(posts: OnlineGalleryPost[]) {
    if (busy) return;
    const pending = posts.find((post) => creatorFolder && !confirmed.has(artistKey(post)));
    if (pending) {
      openPost(pending);
      setError("请确认创作者，或选择直接导入目标目录");
      return;
    }
    setBusy(true);
    setError("");
    const done = new Set<string>();
    const errors: string[] = [];
    const concurrency = vault ? 3 : 1;
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < posts.length) {
        const post = posts[nextIdx++];
        try {
          await importPost(post);
          done.add(keyOf(post));
        } catch (e) {
          errors.push("#" + post.id + " " + (e instanceof Error ? e.message : "导入失败"));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, posts.length) }, () => worker()));
    setSelectedKeys((old) => new Set([...old].filter((k) => !done.has(k))));
    setBusy(false);
    setError("已导入 " + done.size + " 项" + (errors.length ? "，失败 " + errors.length + " 项 · " + errors[0] : ""));
    if (done.size) onImported();
  }
  function confirm(name: string) {
    if (!selected) return;
    const next = new Map(confirmed).set(artistKey(selected), name.trim());
    setConfirmed(next);
    setCandidates([]);
    setError("");
    const pending = items.find((post) => selectedKeys.has(keyOf(post)) && !next.has(artistKey(post)));
    if (pending && selectedKeys.has(keyOf(selected))) openPost(pending);
  }
  const needsLogin = mode === "favorites" && !accounts[source];
  const randomSearch = mode === "search" && random && (source !== "pixiv" || !query.trim());
  const dateSupported = source === "danbooru" || (source === "pixiv" && mode !== "favorites" && !!query.trim());
  const accountLabel = (accounts[source] ? "管理 " : "登录 ") + sources[source];
  const target = (targetFolder ? folderNameById.get(targetFolder) : undefined) || "图库根目录";
  const chosen = selected ? confirmed.get(artistKey(selected)) : undefined;
  return (
    <section
      className="online-gallery"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          if (showSettings) return;
          else if (full) setFull(false);
          else if (selected) openPost(null);
          else onClose();
        }
      }}
    >
      <div className="online-content">
        <header className="online-gallery-toolbar">
          {artistReturn ? (
            <button className="online-gallery-icon online-artist-back" onClick={returnFromArtist}><ArrowLeft size={14} /><span>画师 · <span className="artist-name">{artistView}</span></span></button>
          ) : (
            <div className="online-gallery-title"><Globe2 size={16} /><strong>在线画廊</strong></div>
          )}
          <select aria-label="搜索来源" disabled={busy} value={source} onChange={e => {
            const next = { ...draft, source: e.target.value as OnlineGallerySource, from: "", to: "", userId: undefined };
            setArtistReturn(null);
            setDraft(next);
            resetResults();
            if (mode !== "search" || page) void runSearch(1, next);
          }}>
            {Object.entries(sources).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
          </select>
          <div className="online-modes" role="group" aria-label="浏览模式">
            {modes.map(({ id, label, Icon }) => (
              <button key={id} data-mode={id} disabled={busy} aria-pressed={mode === id}
                onClick={() => changeMode({ ...draft, mode: id, userId: undefined,
                  ...(source === "pixiv" && id === "favorites" ? { from: "", to: "" } : {}) })}>
                <Icon size={15} />{label}
              </button>
            ))}
          </div>
          <form className="online-gallery-search" onSubmit={e => { e.preventDefault(); void runSearch(); }}>
            <GalleryTagInput source={source} label={sources[source]} query={query} fuzzy={fuzzy} suggestions={suggestions}
              onChange={q => setDraft({ ...draft, q, userId: undefined,
                ...(!q.trim() && source === "pixiv" ? { from: "", to: "" } : {}) })} />
            {query && <button type="button" aria-label="清空搜索" onClick={() => setDraft({ ...draft, q: "", userId: undefined,
              ...(source === "pixiv" ? { from: "", to: "" } : {}) })}><X size={14}/></button>}
            <button type="submit" disabled={busy || loading || needsLogin} aria-label="执行搜索"><Search size={15}/></button>
          </form>
          <div className="online-batch">
            <button disabled={busy || needsLogin} aria-pressed={random}
              title={source === "pixiv" && !query.trim() && mode === "search" ? "随机查看 Pixiv 周榜" : "随机排序，保留当前搜索条件"} onClick={() => {
                const next = { ...draft, random: !random };
                setDraft(next);
                void runSearch(1, next);
              }}><Shuffle size={15}/>随机</button>
            <button disabled={busy || loading || needsLogin} onClick={() =>
              void runSearch(page && draft === applied && page < 100 && items.length ? page + 1 : 1)}>
              <RefreshCw size={15}/>再来一组
            </button>
          </div>
          <button className="online-avatar" disabled={busy} aria-label={accountLabel} title={accountLabel}
            onClick={() => setShowSettings(true)}>
            <UserRound size={17}/><span>{accounts[source] ? <Check size={10}/> : <LogIn size={10}/>}</span>
          </button>
        </header>
        <div className="online-gallery-controls">
          <button className="online-filter" title="标签补全也匹配本地标签中间的文字" aria-pressed={fuzzy}
            onClick={() => setFuzzy(!fuzzy)}><ScanSearch size={14}/>模糊匹配</button>
          {dateSupported && <details className="online-filter-menu">
            <summary><CalendarDays size={14}/>{draft.from || draft.to ? (draft.from || "最早") + " 至 " + (draft.to || "今天") : "日期范围"}</summary>
            <div>
              <label>开始<input type="date" value={draft.from} onChange={e => setDraft({ ...draft, from: e.target.value })}/></label>
              <label>结束<input type="date" value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })}/></label>
              <button onClick={e => {
                const next = { ...draft, from: "", to: "" };
                setDraft(next);
                e.currentTarget.closest("details")?.removeAttribute("open");
                void runSearch(1, next);
              }}>清除</button>
              <button onClick={e => { e.currentTarget.closest("details")?.removeAttribute("open"); void runSearch(); }}>应用</button>
            </div>
          </details>}
          <details className="online-filter-menu">
            <summary><Tags size={14}/>标签类型 · {Object.values(suggestions).filter(Boolean).length}</summary>
            <div>{(["online", "dictionary", "local"] as const).map(key => <label key={key}>
              <input type="checkbox" checked={suggestions[key]} onChange={() => setSuggestions({ ...suggestions, [key]: !suggestions[key] })}/>
              {{ online: sources[source], dictionary: "中英词典", local: "本地图库" }[key]}
            </label>)}</div>
          </details>
          <div className="online-gallery-page">
            <span role="status">{loading ? "加载中…" : needsLogin ? "未登录" : page ? `第 ${page} 组 · ${items.length} 张` : "等待搜索"}</span>
            {page > 0 && !randomSearch && <>
              <button disabled={busy || loading || page === 1} onClick={() => void runSearch(page - 1, applied)}>上一页</button>
              <button disabled={busy || loading || !items.length || page === 100} onClick={() => void runSearch(page + 1, applied)}>下一页</button>
              <button aria-label="刷新搜索结果" disabled={busy || loading} onClick={() => void runSearch(page, applied)}><RotateCw size={14}/></button>
            </>}
          </div>
          <button className="online-filter online-return" disabled={busy} onClick={onClose} aria-label="返回图库"><ArrowLeft size={14}/>图库</button>
        </div>
        <div className="online-gallery-results" ref={viewport}>
          {!items.length && !loading && (
            <div className="online-gallery-empty">{needsLogin ? <button className="online-gallery-icon" onClick={() => setShowSettings(true)}>{accountLabel} 查看收藏</button>
              : error || (page ? "没有更多作品" : "输入关键词或标签，按回车搜索")}</div>
          )}
          <div style={{ position: "relative", height: layout.height }}>
            {visibleTiles.map((tile) => {
              const post = items[tile.index];
              const key = keyOf(post);
              const checked = selectedKeys.has(key);
              return (
                <article
                  key={key}
                  className={"online-gallery-tile"+(menu?.post===post?" ctx-target":"") + (checked ? " is-selected" : "")}
                  style={{ transform: `translate3d(${tile.x}px, ${tile.y}px, 0)`, width: tile.width, height: tile.height }}
                  onContextMenu={(e) => { e.preventDefault(); setMenu({ post, x:e.clientX,y:e.clientY }); }}
                >
                  <button className="online-gallery-tile-open" onClick={() => openPost(post)}>
                    <img loading="lazy" decoding="async" src={post.thumbnailUrl} alt={post.title} />
                    <span>
                      <b>{post.title}</b>
                      {post.author !== post.title && <small className="artist-name">{post.author}</small>}
                    </span>
                  </button>
                  <label className="online-tile-select">
                    <input
                      aria-label={"选择 " + post.title}
                      type="checkbox"
                      disabled={busy}
                      checked={checked}
                      onChange={() => {
                        const next = new Set(selectedKeys);
                        if (checked) next.delete(key);
                        else next.add(key);
                        setSelectedKeys(next);
                      }}
                    />
                  </label>
                </article>
              );
            })}
          </div>
        </div>
        {selectedKeys.size > 0 && (
          <div className="online-gallery-selection">
            已选 {selectedKeys.size} 张 · {target}
            <button disabled={busy} onClick={() => setSelectedKeys(new Set())}>
              清除选择
            </button>
            <button
              disabled={busy || loading}
              onClick={() => chooseTarget(items.filter((p) => selectedKeys.has(keyOf(p))))}
            >
              <Download size={14} />
              {busy ? "正在导入…" : "导入所选"}
            </button>
          </div>
        )}
      </div>
      {selected && (
        <aside className="online-gallery-detail" aria-label="作品详情">
          <button className="online-gallery-detail-close" onClick={() => openPost(null)} aria-label="关闭详情">
            <X size={16} />
          </button>
          <button className="online-preview" aria-label="查看大图" onClick={() => setFull(true)}>
            <img src={selected.imageUrl} alt={selected.title} />
          </button>
          <h2>{selected.title}</h2>
          <p>作者 · <button className="online-author-link" disabled={!selected.author} onClick={() => void browseArtist(selected)}><span className="artist-name">{selected.author || "未知"}</span><UserRound size={13} /></button></p>
          <p>
            来源 · {sources[source]} · #{selected.id} · {selected.width} × {selected.height}
          </p>
          <a href={selected.originalUrl} target="_blank" rel="noreferrer">
            打开原始页面 <ExternalLink size={13} />
          </a>
          <label className="online-artist-button">
            <input
              disabled={busy}
              type="checkbox"
              checked={creatorFolder}
              onChange={(e) => setCreatorFolder(e.target.checked)}
            />
            按创作者归档
          </label>
          {creatorFolder && (
            <div className="online-candidate-list">
              {chosen !== undefined ? (
                <button
                  onClick={() => {
                    const next = new Map(confirmed);
                    next.delete(artistKey(selected));
                    setConfirmed(next);
                  }}
                >
                  {chosen || "直接导入目标目录"} · 更改
                </button>
              ) : (
                <>
                  <strong>确认 Danbooru Artist</strong>
                  <input
                    placeholder="画师名或主页链接"
                    value={artist}
                    onChange={(e) => {
                      setArtist(e.target.value);
                      setCandidates([]);
                    }}
                  />
                  {archiveBusy && <p>正在反查…</p>}
                  {candidates.map((c) => (
                    <button key={c.id} onClick={() => confirm(c.name)}>
                      <span className="artist-name">{c.name}</span> · #{c.id} {c.alias}
                    </button>
                  ))}
                  {artist.trim() && !artist.includes("/") && (
                    <button onClick={() => confirm(artist)}>使用「{artist}」</button>
                  )}
                  {selected.author && artist.includes("/") && (
                    <button onClick={() => confirm(selected.author)}>使用「{selected.author}」</button>
                  )}
                  <button onClick={() => confirm("")}>直接导入目标目录</button>
                </>
              )}
            </div>
          )}
          <button className="online-import-button" disabled={busy} onClick={() => chooseTarget([selected])}>
            <Download size={14} />
            {busy ? "正在导入…" : "导入到 " + target}
          </button>
          <p>
            标签 · {selected.tags.length
              ? selected.tags.map((tag) => tagTranslations[tag] ? `${tag}（${tagTranslations[tag]}）` : tag).join(" · ")
              : "无"}
            {tagTranslationLoading && <span> · 正在读取译名…</span>}
          </p>
          {full && (
            <button className="online-full" aria-label="关闭大图" onClick={() => setFull(false)}>
              <img src={selected.imageUrl} alt={selected.title} />
            </button>
          )}
        </aside>
      )}
      {showSettings && <GalleryLogin source={source} configured={accounts[source]} onClose={() => setShowSettings(false)}
        onSaved={({ configured }) => {
          setAccounts(configured);
          setShowSettings(false);
          setArtistReturn(null);
          resetResults();
          if (mode === "favorites" || page) void runSearch(1, draft, configured);
        }} />}
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={()=>setMenu(null)}>
        <Row icon={Eye} run={()=>openPost(menu.post)}>查看详情</Row>
        <Row icon={UserRound} run={()=>browseArtist(menu.post)}>查看画师作品</Row>
        <Divider/><Row icon={FolderInput} run={()=>chooseTarget([menu.post])}>导入到文件夹…</Row>
        <Row icon={Download} run={()=>downloadPost(menu.post)}>导出原图</Row>
        <Row icon={ExternalLink} run={()=>window.open(menu.post.originalUrl,"_blank","noopener,noreferrer")}>打开原始页面</Row>
      </ContextMenu>}
      {showTargetPicker && queuedPosts.length > 0 && <div className="online-settings-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowTargetPicker(false); }}><section className="online-settings-dialog online-target-dialog" role="dialog" aria-modal="true" aria-label="选择导入文件夹"><h2>导入到文件夹</h2><select value={targetFolder} onChange={(e) => setTargetFolder(e.target.value)}><FolderOptions folders={allFolders} /></select><label><input type="checkbox" checked={creatorFolder} onChange={(e) => setCreatorFolder(e.target.checked)} />按创作者归档（确认 Artist 后创建子文件夹）</label><div><button onClick={() => setShowTargetPicker(false)}>取消</button><button onClick={() => { setShowTargetPicker(false); void importPosts(queuedPosts); setQueuedPosts([]); }}><Check size={14} />确认导入 {queuedPosts.length} 项</button></div></section></div>}
      {error && items.length > 0 && (
        <button className="online-gallery-message" role="status" onClick={() => setError("")}>
          {error}
        </button>
      )}
    </section>
  );
});
