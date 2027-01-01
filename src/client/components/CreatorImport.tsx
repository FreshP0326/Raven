import { useCallback, useEffect, useRef, useState } from "react";
import type { Candidate } from "../../server/vault/index";
import { api } from "../api";
import { mediaUrl } from "../media";
import type { ItemPage } from "../types";
import "./creator-import.css";

const tabs = ["批量导入", "本地扫描", "关注导入", "自动发现"] as const;
type Mode = (typeof tabs)[number];
const platform = { x: "X", pixiv: "Pixiv", folder: "本地", danbooru: "Danbooru" };
const keyOf = (c: Candidate) => c.provider + ":" + c.id;
type Props = {
  profileId: string;
  busy: boolean;
  run: (action: string, payload?: Record<string, unknown>) => Promise<void>;
  message: string;
  clear: () => void;
  links: string;
  failed: string[];
  setLinks: (value: string) => void;
  stop: AbortController | null;
  filter: string;
  setFilter: (value: string) => void;
  candidates: Candidate[];
  ignored: boolean;
  setIgnored: (value: boolean) => void;
  ignoredCount: number;
  binding: (c: Candidate) => { id: string; name: string } | undefined;
};

function Preview({
  profileId,
  entry,
  remember,
}: {
  profileId: string;
  entry: Candidate;
  remember: (key: string, src: string) => void;
}) {
  const [images, setImages] = useState<string[]>();
  const [retry, setRetry] = useState(0);
  const { provider, id } = entry;
  useEffect(() => {
    if (images?.[0]) remember(keyOf(entry), images[0]);
  }, [images, entry, remember]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        if (provider === "folder") {
          const page = await api<ItemPage>("/api/items?limit=4&sort=updated&folder=" + encodeURIComponent(id), {
            signal,
          });
          setImages(page.items.map((item) => mediaUrl(item.id, item.modificationTime, "thumbnail", page.mediaAccess)));
        } else {
          const data = await api<{ images: string[] }>("/api/admin/creator-sync", {
            method: "POST",
            signal,
            headers: { "x-raven-admin": "1" },
            body: JSON.stringify({ profileId, action: "preview", provider, externalId: id }),
          });
          setImages(data.images);
        }
      } catch {
        if (!signal.aborted) setImages([]);
      }
    }, 350);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [profileId, id, provider, retry]);
  const url =
    provider === "folder"
      ? null
      : provider === "pixiv"
        ? "https://www.pixiv.net/users/" + id
        : provider === "x"
          ? "https://x.com/i/user/" + id
          : "https://danbooru.donmai.us/artists/" + id;
  return (
    <>
      <div className="ci-line">
        <strong>{entry.name}</strong>
        {url && (
          <a href={url} target="_blank" rel="noreferrer">
            主页 ↗
          </a>
        )}
      </div>
      <small>{entry.via?.length ? entry.via.join("、") + " 关注" : entry.alias || platform[provider] + " " + id}</small>
      <div className="ci-art">
        {images?.map((src, i) => (
          <img alt="" src={src} key={i} />
        ))}
      </div>
      {!images ? (
        <small>正在读取作品…</small>
      ) : (
        !images.length && (
          <button
            className="sc-link"
            onClick={() => {
              setImages(undefined);
              setRetry((n) => n + 1);
            }}
          >
            暂无预览 · 重试
          </button>
        )
      )}
    </>
  );
}

export function CreatorImport({
  profileId,
  busy,
  run,
  message,
  clear,
  links,
  failed,
  setLinks,
  stop,
  filter,
  setFilter,
  candidates,
  ignored,
  setIgnored,
  ignoredCount,
  binding,
}: Props) {
  const [thumbs, setThumbs] = useState(new Map<string, string>());
  const remember = useCallback((key: string, src: string) => {
    setThumbs((old) => {
      if (old.get(key) === src) return old;
      const next = new Map(old);
      if (next.size >= 80) next.delete(next.keys().next().value ?? "");
      return next.set(key, src);
    });
  }, []);
  const [mode, setMode] = useState<Mode>("批量导入");
  const [site, setSite] = useState<"pixiv" | "x">("pixiv");
  const [account, setAccount] = useState("");
  const [focus, setFocus] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [limit, setLimit] = useState(80);
  const all = useRef<HTMLInputElement>(null);
  const count = new Set(
    links
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  ).size;
  const rows = ignored
    ? candidates
    : mode === "自动发现"
      ? candidates.filter((c) => c.via?.length).sort((a, b) => (b.via?.length ?? 0) - (a.via?.length ?? 0))
      : mode === "本地扫描"
        ? candidates.filter((c) => c.provider === "folder")
        : mode === "关注导入"
          ? candidates.filter((c) => c.provider === site && !c.suggested)
          : candidates.filter((c) => c.provider === "danbooru");
  const current = rows.find((c) => keyOf(c) === focus) ?? rows[0];
  const picked = rows.filter((c) => selected.has(keyOf(c)));
  const batchSize = Math.min(500, rows.length);
  const folders = picked.filter((c) => c.provider === "folder").length;
  useEffect(() => {
    if (all.current) all.current.indeterminate = picked.length > 0 && picked.length < batchSize;
  }, [picked.length, batchSize, ignored]);
  function reset() {
    setSelected(new Set());
    setFocus("");
    setDrawer(false);
    setLimit(80);
  }
  function toggle(c: Candidate) {
    const next = new Set(selected);
    if (next.has(keyOf(c))) next.delete(keyOf(c));
    else if (next.size < 500) next.add(keyOf(c));
    setSelected(next);
  }
  function apply(dismiss: boolean) {
    const entries = picked.map((c) => ({ provider: c.provider, externalId: c.id, dismiss }));
    const detail = folders ? "将创建 " + folders + " 位本地画师。" : "首次同步可能下载历史作品。";
    if (!dismiss && !window.confirm("确认新建 " + entries.length + " 位画师？" + detail)) return;
    void run("approve", { entries });
    setSelected(new Set());
  }
  return (
    <>
      <nav aria-label="识别方式">
        {tabs.map((t) => (
          <button
            key={t}
            aria-pressed={mode === t}
            disabled={busy}
            onClick={() => {
              if (t === mode && !ignored) return;
              reset();
              setMode(t);
              setIgnored(false);
              setFilter("");
              clear();
              if (t === "自动发现") void run("recommend");
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      {!ignored && (
        <div className="ci-source">
          {mode === "批量导入" && (
            <>
              <textarea
                rows={4}
                aria-label="批量识别名称和主页"
                placeholder="每行一个公开名称或主页，最多 100 行"
                value={links}
                disabled={busy}
                onChange={(e) => {
                  setLinks(e.target.value);
                  clear();
                }}
              />
              <div className="ci-query">
                <small>每行一个名称或主页 · 去重后 {count} / 100 条</small>
                {stop ? (
                  <button onClick={() => stop.abort()}>停止查询</button>
                ) : (
                  <button disabled={busy || !count || count > 100} onClick={() => void run("links")}>
                    批量查询 Danbooru
                  </button>
                )}
                <small role="status">
                  {count > 100 ? "请删减至 100 条以内" : message || (busy ? "处理中…" : "")}
                  {!busy && failed.length > 0 && (
                    <button
                      className="sc-link"
                      title={failed.join("\n")}
                      onClick={() => void run("links", { retry: true })}
                    >
                      重试失败项
                    </button>
                  )}
                </small>
              </div>
            </>
          )}
          {mode === "本地扫描" && (
            <button disabled={busy} onClick={() => void run("scan")}>
              扫描未绑定文件夹
            </button>
          )}
          {mode === "关注导入" && (
            <>
              <select
                aria-label="关注平台"
                value={site}
                disabled={busy}
                onChange={(e) => {
                  setSite(e.target.value === "x" ? "x" : "pixiv");
                  setAccount("");
                  clear();
                  reset();
                }}
              >
                <option value="pixiv">Pixiv</option>
                <option value="x">X</option>
              </select>
              <input
                aria-label="关注账号"
                placeholder={site === "x" ? "@用户名或 X 主页" : "Pixiv 用户 ID"}
                value={account}
                disabled={busy}
                onChange={(e) => setAccount(e.target.value)}
              />
              <button
                disabled={busy || !account.trim() || (site === "pixiv" && !/^\d+$/.test(account.trim()))}
                onClick={() => void run("following", { provider: site, userId: account.trim() })}
              >
                读取公开关注
              </button>
              {site === "x" && <small>按简介和作品站链接筛选疑似画师</small>}
            </>
          )}
          {mode === "自动发现" && (
            <>
              <span>从已订阅画师的公开关注中发现 · 按共同关注人数排序</span>
              {stop ? <button onClick={()=>stop.abort()}>停止扫描</button> :
                <button disabled={busy} onClick={() => void run("recommend", { force: true })}>刷新推荐</button>}
            </>
          )}
          {mode !== "批量导入" && <small role="status">{message || (busy ? "正在读取…" : "")}</small>}
        </div>
      )}
      <div
        className="ci-work"
        onKeyDown={(e) => {
          if (e.key === "Escape" && drawer && window.matchMedia("(max-width:700px)").matches) {
            e.preventDefault();
            e.stopPropagation();
            setDrawer(false);
          }
        }}
      >
        <div className="ci-results">
          <div className="ci-line ci-filter">
            {!ignored && (
              <label>
                <input
                  type="checkbox"
                  ref={all}
                  disabled={busy || !rows.length}
                  checked={!!batchSize && picked.length === batchSize}
                  onChange={(e) => setSelected(new Set(e.target.checked ? rows.slice(0, 500).map(keyOf) : []))}
                />
                {rows.length > 500 ? "选择前 500 项" : "全选"}
              </label>
            )}
            <span>
              {ignored ? "已忽略" : "候选"} {rows.length}
            </span>
            <button
              className="sc-link"
              disabled={busy}
              onClick={() => {
                reset();
                clear();
                setFilter("");
                setIgnored(!ignored);
              }}
            >
              {ignored ? "返回候选" : "已忽略 " + ignoredCount}
            </button>
            <input
              type="search"
              placeholder="搜索候选"
              aria-label="搜索候选"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                reset();
              }}
            />
          </div>
          <div className="ci-list">
            {!rows.length && (
              <p className="sc-empty">{filter ? "没有匹配的候选" : ignored ? "暂无已忽略的画师" : "暂无候选"}</p>
            )}
            {rows.slice(0, limit).map((c, i) => {
              const key = keyOf(c);
              const payload = { provider: c.provider, externalId: c.id };
              const match = binding(c);
              return (
                <div key={key} className={"ci-line ci-row" + (c === current ? " current" : "")}>
                  {!ignored && (
                    <input
                      type="checkbox"
                      aria-label={"选择 " + c.name}
                      checked={selected.has(key)}
                      disabled={busy || (!selected.has(key) && picked.length >= 500)}
                      onChange={() => toggle(c)}
                    />
                  )}
                  {!ignored &&
                    (thumbs.has(key) ? (
                      <img className="ci-thumb" alt="" src={thumbs.get(key)} />
                    ) : (
                      <span className="ci-letter" aria-hidden="true">
                        {Array.from(c.name)[0]}
                      </span>
                    ))}
                  <button
                    className="ci-name"
                    onClick={() => {
                      setFocus(key);
                      setDrawer(window.matchMedia("(max-width:700px)").matches);
                    }}
                    onFocus={() => setFocus(key)}
                    onKeyDown={(e) => {
                      if (e.key === " " && !ignored && !busy) {
                        e.preventDefault();
                        toggle(c);
                      }
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const next = e.currentTarget
                          .closest(".ci-list")
                          ?.querySelectorAll<HTMLButtonElement>(".ci-name")[i + (e.key === "ArrowDown" ? 1 : -1)];
                        next?.focus();
                      }
                    }}
                  >
                    <span>
                      {c.name} <small>{platform[c.provider]}</small>
                    </span>
                    <small>
                      {c.via?.length
                        ? c.via.slice(0, 2).join("、") + (c.via.length > 2 ? "等 " + c.via.length + " 人" : "") + "关注"
                        : c.alias || "ID " + c.id}
                    </small>
                  </button>
                  {!ignored && c.provider === "folder" && (
                    <button
                      className="sc-link"
                      disabled={busy}
                      onClick={() => {
                        setMode("批量导入");
                        reset();
                        void run("lookup", { name: c.name });
                      }}
                    >
                      查同名
                    </button>
                  )}
                  {!ignored && match && (
                    <button
                      className="sc-link"
                      disabled={busy}
                      onClick={() => void run("candidate", { ...payload, creatorId: match.id })}
                    >
                      关联到 {match.name}
                    </button>
                  )}
                  <button
                    className="sc-link"
                    disabled={busy}
                    onClick={() => void run("candidate", { ...payload, restore: ignored, dismiss: !ignored })}
                  >
                    {ignored ? "恢复" : "忽略"}
                  </button>
                </div>
              );
            })}
            {rows.length > limit && (
              <button className="sc-link" onClick={() => setLimit((n) => n + 80)}>
                显示更多
              </button>
            )}
          </div>
        </div>
        {current && !ignored && (
          <aside className={"ci-preview" + (drawer ? " open" : "")}>
            <button className="ci-close" onClick={() => setDrawer(false)}>
              关闭预览
            </button>
            <Preview remember={remember} profileId={profileId} key={keyOf(current)} entry={current} />
          </aside>
        )}
      </div>
      {!ignored ? (
        <footer>
          <span>
            已选 {picked.length} / {rows.length} 项
          </span>
          <button disabled={busy || !picked.length} onClick={() => apply(true)}>
            忽略选中
          </button>
          <small>
            {picked.length === 500
              ? "单批最多 500 项"
              : mode === "本地扫描"
                ? "仅关联本地文件夹"
                : "首次同步可能下载历史作品"}
          </small>
          <button className="sc-primary" disabled={busy || !picked.length} onClick={() => apply(false)}>
            {mode === "本地扫描" ? "确认新建" : "确认新建订阅"} ({picked.length})
          </button>
        </footer>
      ) : (
        <small role="status">{message}</small>
      )}
    </>
  );
}
