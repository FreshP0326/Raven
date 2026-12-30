import {ContextMenu,Row,Divider} from "./ContextMenu";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, FolderInput, Search, Heart, Shuffle, RefreshCw, Eye, EyeOff, KeyRound,
  CalendarDays, Tags, X, ArrowLeft, UserRound, Check, LayoutGrid, SquareCheck, ArrowUp, Play } from "lucide-react";
import { buildWaterfallLayout, getVisibleTiles } from "../layouts";
import { useGalleryZoom } from "../useGalleryZoom";
import type { Candidate } from "../../server/vault/index";
import { api, cancelImportBatch, completeImportBatch, createImportBatch, uploadImportFile } from "../api";
import type { Folder } from "../types";
import type { OnlineGalleryPost, OnlineGallerySource, GalleryMode, GallerySettings, GalleryPeriod, GalleryPage } from "../../server/online-gallery";
import { galleryChannels, isChannel, isPixivFeed, requiresAccount } from "../../server/gallery-channels";
import { GalleryTagInput } from "./GalleryTagInput";
import { markImageLoaded, onFadeImageLoad } from "../motion";

const sources: Record<OnlineGallerySource, string> = { pixiv: "Pixiv", danbooru: "Danbooru", gelbooru: "Gelbooru" };
function defaultQuery(source: OnlineGallerySource): GalleryQuery {
  return { ...initialQuery, source, mode: source === "pixiv" ? "popular" : "latest" };
}
const feedDescriptions: Partial<Record<GalleryMode, string>> = {
  recommended: "根据你的喜好推荐", discovery: "探索更多作品", following: "已关注画师的最新投稿", latest: "全站最新插画",
};
const periods = { daily: "日榜", weekly: "周榜", monthly: "月榜" } as const;
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
function enabledSources() {
  const ids = Object.keys(sources) as OnlineGallerySource[];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem("eagle.enabledSites") ?? "null");
    if (Array.isArray(saved)) return ids.filter(id => saved.includes(id));
  } catch { /* Use the supported sites when storage is unavailable. */ }
  return ids;
}
function readBlocked() {
  try { return localStorage.getItem("raven.online.blockedTags") ?? ""; } catch { return ""; }
}
const splitTags = (value: string) => value.trim().toLowerCase().split(/[\s,，]+/).filter(Boolean);
type GalleryQuery = {
  source: OnlineGallerySource; mode: GalleryMode; q: string; random: boolean;
  sort: "popular" | "latest"; period: Exclude<GalleryPeriod, "hot">; date: string; from: string; to: string; userId?: string;
};
const initialQuery: GalleryQuery = { source: "pixiv", mode: "popular", sort: "popular", period: "daily", date: "", q: "", random: false, from: "", to: "" };
const settingsUrl = "/api/admin/online-gallery/settings";

function GalleryLogin({ source, configured, galleryDl, onClose, onSaved }: {
  source: OnlineGallerySource; configured: boolean; galleryDl: boolean; onClose: () => void; onSaved: (settings: GallerySettings) => void;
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
  async function save(data?: FormData | "web" | "gallery-dl") {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      if (data === "gallery-dl") {
        onSaved(await api<GallerySettings>(settingsUrl, {
          method: "PUT", headers: { "x-raven-admin": "1" }, body: JSON.stringify({ source, pixivGalleryDl: !galleryDl }),
        }));
        return;
      }
      if (data === "web") {
        const result = await window.ravenDesktop?.loginSite?.("pixiv");
        if (result?.error) throw new Error(result.error);
        if (result?.saved) onSaved(await api<GallerySettings>(settingsUrl, { cache: "no-store" }));
        return;
      }
      const secret = String(data?.get("secret") ?? "").trim();
      const body = !data ? { source, clear: true } : pixiv ? { source, pixivSessionId: secret }
        : { source, login: String(data.get("login")).trim(), apiKey: secret };
      onSaved(await api<GallerySettings>(settingsUrl, {
        method: "PUT", headers: { "x-raven-admin": "1" }, body: JSON.stringify(body),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "登录失败");
    } finally {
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
      <p>{galleryDl ? "在线画廊正在使用本机 gallery-dl 授权。「发现」展示推荐作品的相关插画。" :
        (configured ? "已登录，可更换账号或退出。" : "登录后可查看个人频道和站内收藏。") + "凭据经加密后持久化保存，与「设置 → 站点与账号」及画师同步共用。"}</p>
      {pixiv && window.ravenDesktop && <button type="button" className="online-web-login" disabled={saving}
        onClick={() => void save("gallery-dl")}>{galleryDl ? "断开 gallery-dl" : "使用本机 gallery-dl 授权"}</button>}
      {pixiv && window.ravenDesktop?.loginSite &&
        <button type="button" className="online-web-login" disabled={saving} onClick={() => void save("web")}>
          <ExternalLink size={16} />{configured ? "重新登录 Pixiv" : "网页登录 Pixiv"}
        </button>}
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
        {configured && <button type="button" disabled={saving} onClick={() => void save()}>{galleryDl ? "退出网页登录" : "退出登录"}</button>}
        <button type="button" disabled={saving} onClick={onClose}>取消</button>
        <button disabled={saving}>{saving ? "处理中…" : "登录"}</button>
      </footer>
    </form>
  </dialog>;
}

function PostBadge({ post }: { post: OnlineGalleryPost }) {
  const value = post.likes ?? post.favorites ?? post.score;
  const pages = post.pages && post.pages > 1 ? post.pages : null;
  const playable = post.video || post.animated;
  if (value == null && !pages && !playable) return null;
  return <span className="online-badge">
    {value != null && <>{post.likes != null || post.favorites != null ? <Heart size={12} fill="currentColor"/> : <ArrowUp size={12}/>}
      {compact.format(value).toLowerCase()}</>}
    {pages && <>{value != null && " · "}{pages}P</>}
    {playable && <Play size={12} fill="currentColor"/>}
  </span>;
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
  const [enabled] = useState(enabledSources);
  const [draft, setDraft] = useState<GalleryQuery>(() => defaultQuery(enabled[0] ?? "pixiv"));
  const [multi, setMulti] = useState(false);
  const [rating, setRating] = useState("all");
  const [blocked, setBlocked] = useState(readBlocked);
  const [rankingDate, setRankingDate] = useState("");
  const lastPick = useRef<number | null>(null);
  const searchForm = useRef<HTMLFormElement>(null);
  const root = useRef<HTMLElement>(null);
  const detail = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { source, mode, random } = draft;
  const [query, setQuery] = useState("");
  const [feedPages, setFeedPages] = useState<GalleryPage[]>([]);
  const feed = isPixivFeed(source, mode);
  const channels = galleryChannels[source];
  const channelName = Object.entries(channels).find(([id]) => id === mode)?.[1] ?? "搜索";
  const [applied, setApplied] = useState(initialQuery);
  const [fuzzy, setFuzzy] = useState(false);
  const [suggestions, setSuggestions] = useState({ online: true, dictionary: true, local: true });
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const [results, setItems] = useState<OnlineGalleryPost[]>([]);
  const blocks = useMemo(() => new Set(splitTags(blocked)), [blocked]);
  const items = useMemo(() => results.filter(post => {
    if (rating !== "all" && post.rating !== rating) return false;
    const tags = post.tags.map(tag => tag.toLowerCase());
    return !tags.some(tag => blocks.has(tag));
  }), [results, rating, blocks]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<OnlineGalleryPost | null>(null);
  const [tagTranslations, setTagTranslations] = useState<Record<string, string>>({});
  const [tagTranslationLoading, setTagTranslationLoading] = useState(false);
  const [targetFolder, setTargetFolder] = useState("");
  const [creatorFolder, setCreatorFolder] = useState(false);
  const [settings, setSettings] = useState<GallerySettings>({ configured: { pixiv: false, danbooru: false, gelbooru: false } });
  const accounts = settings.configured;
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
  const [artistReturn, setArtistReturn] = useState<{ items: OnlineGalleryPost[]; query: GalleryQuery; history: GalleryPage[]; date: string; page: number; scrollTop: number } | null>(null);
  const [artistView, setArtistView] = useState("");
  const [showTargetPicker, setShowTargetPicker] = useState(false);
  const [queuedPosts, setQueuedPosts] = useState<OnlineGalleryPost[]>([]);
  const viewport = useRef<HTMLDivElement>(null);
  const allFolders = useMemo(() => flattenFolders(folders), [folders]);
  const available = (Object.keys(sources) as OnlineGallerySource[]).filter(id => enabled.includes(id) || accounts[id]);
  const folderNameById = useMemo(
    () => new Map(allFolders.map(({ folder }) => [folder.id, folder.name])),
    [allFolders],
  );
  const layout = useMemo(
    () => buildWaterfallLayout(items, viewportSize.width, {
      targetSize: ((viewportSize.width < 540 ? 142 : 226) * zoom) / 100,
      gap: viewportSize.width < 540 ? 9 : 16, padding: viewportSize.width < 540 ? 10 : 20,
      preserveRatio: true,
    }),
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
      .then(r => { if (r.configured) setSettings(r); })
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
  useLayoutEffect(() => {
    if (selected) detail.current?.focus({ preventScroll: true });
  }, [selected]);
  useEffect(() => {
    const node = root.current;
    const closeMenus = (event: PointerEvent) => {
      for (const menu of node?.querySelectorAll("details[open]") ?? []) {
        if (event.target instanceof Node && !menu.contains(event.target)) menu.removeAttribute("open");
      }
    };
    document.addEventListener("pointerdown", closeMenus);
    return () => document.removeEventListener("pointerdown", closeMenus);
  }, []);
  function openPost(post: OnlineGalleryPost | null) {
    if (!post && selected) {
      const trigger = opener.current?.isConnected ? opener.current : root.current;
      trigger?.focus({ preventScroll: true });
    }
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
    setFeedPages([]);
    setPage(0);
    lastPick.current = null;
    setItems([]);
    setSelectedKeys(new Set());
    setError("");
    openPost(null);
    setMenu(null);
  }
  async function runSearch(next = 1, filters = draft, current = settings, refresh = false) {
    if (busy || !available.includes(filters.source)) return;
    const { source, mode, random, userId } = filters;
    const q = filters.q.trim();
    const feed = isPixivFeed(source, mode) || (source === "pixiv" && current.pixivGalleryDl);
    const cached = feed && next !== page && filters === applied && !refresh ? feedPages[next - 1] : undefined;
    if (next === 1 && !cached) resetResults();
    if (requiresAccount(source, mode) && !current.configured[source]) return;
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
    if (feed && mode === "latest" && next > 1) {
      const lastId = feedPages[next - 2]?.nextId;
      if (lastId) params.set("lastId", lastId);
    }
    if (mode === "popular" && source !== "gelbooru" && !q) {
      params.set("period", filters.period);
      if (filters.date) params.set("date", filters.date);
    }
    if (mode === "search" && filters.sort === "popular" && !random) params.set("sort", "popular");
    if (random) params.set("random", "1");
    if (userId) params.set("userId", userId);
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    try {
      const result = cached ?? await api<GalleryPage>(
        "/api/admin/online-gallery/search?" + params, { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (feed && !cached) {
        setFeedPages([...feedPages.slice(0, next - 1), result]);
      }
      setRankingDate(result.date ?? filters.date);
      lastPick.current = null;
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
  const loadInitial = useEffectEvent(() => {
    if (!available.length) return;
    const next = defaultQuery(available[0]);
    setDraft(next);
    void runSearch(1, next);
  });
  const hasSites = available.length > 0;
  // Only load on entry or when the first configured site becomes available.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (hasSites) loadInitial(); }, [hasSites]);
  function changeMode(next: GalleryQuery) {
    setQuery(next.q);
    setArtistReturn(null);
    setDraft(next);
    void runSearch(1, next);
  }
  function browseArtist(post: OnlineGalleryPost) {
    if (!post.author.trim()) return;
    setArtistReturn({ items: results, query: applied, history: feedPages, date: rankingDate, page, scrollTop: viewport.current?.scrollTop ?? 0 });
    setArtistView(post.author);
    const next: GalleryQuery = { ...initialQuery, source, mode: "search", sort: "latest", q: source === "pixiv" ? post.author : post.author.replaceAll(" ", "_"),
      userId: source === "pixiv" ? post.authorId : undefined };
    setQuery(next.q);
    setDraft(next);
    void runSearch(1, next);
  }
  function returnFromArtist() {
    if (!artistReturn) return;
    resetResults();
    setFeedPages(artistReturn.history);
    setQuery(artistReturn.query.q);
    setItems(artistReturn.items);
    setRankingDate(artistReturn.date);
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
    if (!["jpg", "png", "gif", "webp", "tiff", "mp4", "webm"].includes(ext)) throw new Error("不支持的媒体格式");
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
      opener.current = root.current;
      openPost(pending);
      setError("请确认创作者，或选择直接导入目标目录");
      return;
    }
    if (!selected) root.current?.focus({ preventScroll: true });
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
    if (selectedKeys.has(keyOf(selected))) openPost(pending ?? null);
  }
  const needsLogin = requiresAccount(source, mode) && !accounts[source];
  const endOfFeed = feedPages[page - 1]?.more === false || feed && page > 0 && (mode === "latest"
    ? !feedPages[page - 1]?.nextId
    : mode === "following" && !results.length);
  const randomSearch = mode === "search" && random && (source !== "pixiv" || !query.trim());
  const dateSupported = mode === "search" && source !== "gelbooru";
  const accountLabel = (accounts[source] ? "管理 " : "登录 ") + sources[source];
  const target = (targetFolder ? folderNameById.get(targetFolder) : undefined) || "图库根目录";
  const folderSelect = <select aria-label="目标文件夹" disabled={busy} value={targetFolder} onChange={e => setTargetFolder(e.target.value)}>
    <FolderOptions folders={allFolders} />
  </select>;
  const archiveOption = <label className="online-artist-button"><input type="checkbox" disabled={busy} checked={creatorFolder}
    onChange={e => setCreatorFolder(e.target.checked)} />按画师归档</label>;
  function clearSelection() {
    lastPick.current = null;
    setSelectedKeys(new Set());
    if (root.current?.querySelector(".online-gallery-selection")?.contains(document.activeElement)) root.current.focus();
  }
  function resetFilters() {
    clearSelection();
    openPost(null);
    viewport.current?.scrollTo(0, 0);
  }
  function switchMode(id: string, site = source) {
    if (!isChannel(site, id) || (site === source && id === mode)) return;
    setRating("all");
    setRankingDate("");
    changeMode({ ...defaultQuery(site), mode: id });
  }
  function togglePost(index: number, range: boolean) {
    const next = new Set(selectedKeys);
    const start = range ? lastPick.current ?? index : index;
    const key = keyOf(items[index]);
    if (!range && next.has(key)) next.delete(key);
    else for (let i = Math.min(start, index); i <= Math.max(start, index); i++) next.add(keyOf(items[i]));
    lastPick.current = index;
    setSelectedKeys(next);
    setMulti(true);
    openPost(null);
  }
  function submitQuery(q: string) {
    if (!q.trim()) {
      changeMode(defaultQuery(source));
      return;
    }
    changeMode({ ...initialQuery, ...(mode === "search" ? draft : {}), source, mode: "search", q: q.trim(),
      userId: q === draft.q ? draft.userId : undefined, random: false });
  }
  const chosen = selected ? confirmed.get(artistKey(selected)) : undefined;
  return (
    <section
      tabIndex={-1}
      ref={root}
      className="online-gallery"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          const menu = root.current?.querySelector("details[open]");
          if (showSettings) return;
          if (menu) menu.removeAttribute("open");
          else if (showTargetPicker) setShowTargetPicker(false);
          else if (full) setFull(false);
          else if (selected) openPost(null);
          else if (multi) { setMulti(false); clearSelection(); }
          else onClose();
        }
      }}
    >
      <div className="online-content">
        <header className="online-gallery-toolbar">
          <div className="online-gallery-title"><LayoutGrid size={18}/><strong>在线画廊</strong></div>
          <select aria-label="搜索来源" disabled={busy || !available.length} value={source}
            onChange={e => {
              const site = e.target.value as OnlineGallerySource;
              switchMode(defaultQuery(site).mode, site);
            }}>
            {available.map(id => <option value={id} key={id}>{sources[id]}</option>)}
          </select>
          <div className="online-modes online-channels" role="group" aria-label="浏览模式">
            {Object.entries(channels).map(([id, label]) =>
              <button key={id} disabled={busy} aria-pressed={mode === id} onClick={() => switchMode(id)}>{label}</button>)}
          </div>
          <form className="online-gallery-search" ref={searchForm} onSubmit={e => { e.preventDefault(); submitQuery(query); }}>
            <button type="submit" disabled={busy || !hasSites} aria-label="执行搜索"><Search size={15}/></button>
            <GalleryTagInput source={source} label={sources[source]} query={query} fuzzy={fuzzy} suggestions={suggestions}
              onChange={setQuery} />
            {query && <button type="button" aria-label="清空搜索" onClick={() => { setQuery(""); if (mode === "search") changeMode(defaultQuery(source)); }}><X size={14}/></button>}
          </form>
          <button className="online-tool" aria-label="随机" title="随机" disabled={busy || needsLogin} aria-pressed={random} onClick={() => {
            changeMode({ ...draft, random: !random });
          }}><Shuffle size={14}/>随机</button>
          <button className="online-tool" aria-label="换一批" title={endOfFeed ? "已经到底" : "换一批"} disabled={busy || loading || needsLogin || endOfFeed} onClick={() => {
            if (query !== draft.q && query.trim()) submitQuery(query);
            else void runSearch(!randomSearch && page && page < 100 && (results.length || feed) ? page + 1 : 1, page ? applied : draft);
          }}><RefreshCw size={14}/>换一批</button>
          <button className="online-multi online-tool" aria-label="多选" title="多选" disabled={busy} aria-pressed={multi} onClick={() => {
            if (multi) clearSelection();
            setMulti(!multi);
            openPost(null);
          }}><SquareCheck size={15}/>多选</button>
          <button className="online-avatar" disabled={busy} aria-label={accountLabel} title={accountLabel}
            onClick={() => setShowSettings(true)}><UserRound size={17}/><span data-online={accounts[source]}/></button>
        </header>
        <div className="online-gallery-controls">
          {artistReturn && <button onClick={returnFromArtist}><ArrowLeft size={14}/>{artistView}</button>}
          {mode === "hot" && <span>近 48 小时</span>}
          {feed && <span>{feedDescriptions[mode]}</span>}
          {mode === "search" && <>
            <button aria-pressed={fuzzy} title="标签补全也匹配本地标签中间的文字" onClick={() => setFuzzy(!fuzzy)}>
              {fuzzy && <Check size={13}/>}模糊匹配
            </button>
          <details className="online-filter-menu">
            <summary><Tags size={14}/>标签类型 · {Object.values(suggestions).filter(Boolean).length}</summary>
            <div>{(["online", "dictionary", "local"] as const).map(key => <label key={key}>
              <input type="checkbox" checked={suggestions[key]} onChange={() => setSuggestions({ ...suggestions, [key]: !suggestions[key] })}/>
              {{ online: sources[source], dictionary: "中英词典", local: "本地图库" }[key]}
            </label>)}</div>
          </details>
          </>}
          {mode === "popular" && (source === "gelbooru" ? <span>高分排序</span> : <>
            <div className="online-modes" role="group" aria-label="榜单周期">
              {(Object.keys(periods) as (keyof typeof periods)[]).map(id =>
                <button key={id} disabled={busy} aria-pressed={draft.period === id}
                  onClick={() => changeMode({ ...draft, period: id, q: "", random: false })}>{periods[id]}</button>)}
            </div>
            <input type="date" aria-label="榜单日期" disabled={busy} value={draft.date || rankingDate}
                onChange={e => changeMode({ ...draft, date: e.target.value, q: "", random: false })}/>
          </>)}
          <details className="online-filter-menu">
            <summary>屏蔽 · {blocks.size}</summary>
            <div><label>屏蔽标签，空格分隔
              <input aria-label="屏蔽标签" disabled={busy} value={blocked} onChange={e => {
                resetFilters();
                setBlocked(e.target.value);
                try { localStorage.setItem("raven.online.blockedTags", e.target.value); } catch { setError("仅本次生效"); }
              }}/>
            </label></div>
          </details>
          {mode === "search" && <select aria-label="搜索排序" value={draft.sort} disabled={busy} onChange={e => {
            const next: GalleryQuery = { ...draft, sort: e.target.value === "popular" ? "popular" : "latest", random: false };
            if (source !== "pixiv" || draft.q) changeMode(next);
            else setDraft(next);
          }}><option value="popular">按热度</option><option value="latest">按最新</option></select>}
          <select aria-label="分级过滤" value={rating} disabled={busy} onChange={e => { resetFilters(); setRating(e.target.value); }}>
            <option value="all">全部</option><option value="general">一般</option>
            {source !== "pixiv" && <option value="sensitive">敏感</option>}<option value="restricted">限制级</option>
          </select>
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
          <div className="online-gallery-page">
            <span role="status">{loading ? "加载中…" : needsLogin ? "未登录" : page ? `第 ${page} 组 · ${items.length} 张` : "等待搜索"}</span>
            {page > 1 && !randomSearch && <button disabled={busy || loading} onClick={() => void runSearch(page - 1, applied)}>上一组</button>}
            {page > 0 && <button aria-label="刷新搜索结果" disabled={busy || loading} onClick={() => void runSearch(page, applied, settings, true)}><RefreshCw size={13}/></button>}
          </div>
        </div>
        <div className="online-gallery-results" data-multi={multi} ref={viewport}>
          {!items.length && !loading && (
            <div className="online-gallery-empty">
              {!hasSites ? "请在站点与账号中启用画廊站点" : needsLogin ?
                <button onClick={() => setShowSettings(true)}>{accountLabel} 查看{channelName}</button>
                : error ? <div role="alert">{error}
                  <button onClick={() => void runSearch(page || 1, draft, settings, true)}>重试</button>
                  {requiresAccount(source, mode) && <button onClick={() => setShowSettings(true)}>管理登录</button>}
                </div> : results.length ? "当前筛选没有匹配作品" : page ? "没有更多作品" : "输入关键词或标签，按回车搜索"}
            </div>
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
                  <button className="online-gallery-tile-open" disabled={busy} title={[post.title, post.author].filter(Boolean).join(" · ")}
                    aria-pressed={multi ? checked : undefined}
                    onClick={e => {
                      if (multi || e.ctrlKey || e.metaKey || e.shiftKey) togglePost(tile.index, e.shiftKey);
                      else { opener.current = e.currentTarget; openPost(post); }
                    }}>
                    <img ref={el => { if (el?.complete && el.naturalWidth > 0) markImageLoaded(el); }} data-fade-img="" onLoad={onFadeImageLoad} loading="lazy" decoding="async" src={post.thumbnailUrl} alt={post.title} />
                    <PostBadge post={post}/>
                    {checked && <span className="online-check"><Check size={15} strokeWidth={3}/></span>}
                  </button>
                </article>
              );
            })}
          </div>
        </div>
        {selectedKeys.size > 0 && (
          <div className="online-gallery-selection">
            <div><strong>已选 {selectedKeys.size} 项</strong>
              <button disabled={busy || loading} onClick={() => setSelectedKeys(new Set(items.map(keyOf)))}>全选本页</button>
              <button disabled={busy} aria-label="清除选择" onClick={clearSelection}><X size={15}/></button>
            </div>
            <div><label>目标：{folderSelect}</label>{archiveOption}</div>
            <button className="online-primary" disabled={busy || loading}
              onClick={() => void importPosts(items.filter(p => selectedKeys.has(keyOf(p))))}>
              <Download size={15}/>{busy ? "正在导入…" : `批量导入 ${selectedKeys.size} 项`}
            </button>
          </div>
        )}
      </div>
      {selected && (
        <aside ref={detail} tabIndex={-1} className="online-gallery-detail" aria-label="作品详情">
          <button className="online-gallery-detail-close" onClick={() => openPost(null)} aria-label="关闭详情">
            <X size={16} />
          </button>
          {selected.video ? <video className="online-video" controls preload="metadata" poster={selected.thumbnailUrl} src={selected.imageUrl}/> :
          <button className="online-preview" aria-label="查看大图" onClick={() => setFull(true)}>
            <img src={selected.imageUrl} alt={selected.title} />
          </button>}
          <h2>{selected.rank ? "#" + selected.rank + " " : ""}{selected.title}</h2>
          <div className="online-artist">
            <span>{selected.author.slice(0, 1) || <UserRound size={14}/>}</span>
            <div><strong className="artist-name">{selected.author || "未知画师"}</strong>
              <small>{sources[source]} · {selected.width} × {selected.height}</small></div>
            <button disabled={!selected.author || busy} onClick={() => browseArtist(selected)}>画师作品</button>
            <a href={selected.originalUrl} target="_blank" rel="noreferrer">原页 <ExternalLink size={12}/></a>
          </div>
          <div className="online-tags">
            {selected.tags.map(tag => <button key={tag} title={tag} disabled={busy} onClick={() => {
              changeMode({ ...initialQuery, source, mode: "search", q: tag });
            }}>#{tagTranslations[tag] || tag}</button>)}
            {tagTranslationLoading && <small>正在读取译名…</small>}
          </div>
          {archiveOption}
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
          <div className="online-single"><label>导入至：{folderSelect}</label>
            <button className={selectedKeys.size ? "" : "online-primary"} disabled={busy} onClick={() => void importPosts([selected])}>
              {busy ? "正在导入…" : selectedKeys.size ? "仅导入此作品" : "导入此作品"}
            </button>
          </div>
          {full && (
            <button className="online-full" aria-label="关闭大图" onClick={() => setFull(false)}>
              <img src={selected.imageUrl} alt={selected.title} />
            </button>
          )}
        </aside>
      )}
      {showSettings && <GalleryLogin source={source} configured={source === "pixiv" ? settings.pixivWeb ?? accounts.pixiv : accounts[source]}
        galleryDl={source === "pixiv" && !!settings.pixivGalleryDl} onClose={() => setShowSettings(false)}
        onSaved={updated => {
          setSettings(updated);
          setShowSettings(false);
          setArtistReturn(null);
          resetResults();
          if (requiresAccount(source, mode) || page || loading) void runSearch(1, draft, updated, true);
        }} />}
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={()=>setMenu(null)}>
        <Row icon={Eye} run={()=>openPost(menu.post)}>查看详情</Row>
        <Row icon={UserRound} run={()=>browseArtist(menu.post)}>查看画师作品</Row>
        <Divider/><Row icon={FolderInput} run={()=>chooseTarget([menu.post])}>导入到文件夹…</Row>
        <Row icon={Download} run={()=>downloadPost(menu.post)}>导出原图</Row>
        <Row icon={ExternalLink} run={()=>window.open(menu.post.originalUrl,"_blank","noopener,noreferrer")}>打开原始页面</Row>
      </ContextMenu>}
      {showTargetPicker && queuedPosts.length > 0 && (
        <div className="online-settings-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setShowTargetPicker(false); }}>
          <section className="online-settings-dialog online-target-dialog" role="dialog" aria-modal="true" aria-label="选择导入文件夹">
            <h2>导入到文件夹</h2>
            {folderSelect}
            {archiveOption}
            <div>
              <button onClick={() => setShowTargetPicker(false)}>取消</button>
              <button onClick={() => { setShowTargetPicker(false); void importPosts(queuedPosts); setQueuedPosts([]); }}>
                <Check size={14}/>确认导入 {queuedPosts.length} 项
              </button>
            </div>
          </section>
        </div>
      )}
      {error && items.length > 0 && (
        <button className="online-gallery-message" role="status" onClick={() => setError("")}>
          {error}
        </button>
      )}
    </section>
  );
});
