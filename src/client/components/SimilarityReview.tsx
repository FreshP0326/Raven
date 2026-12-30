import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { observeNonZeroRect } from "../virtual-rect";
import { Check, TriangleAlert, X } from "lucide-react";
import type { SimilarityItem, SimilarityScanResult } from "../../server/similarity-cleanup";
import { api } from "../api";
import { mediaUrl } from "../media";
import { formatBytes } from "../format";
import type { ItemDetails, MediaAccess } from "../types";
import "./similarity-review.css";

const observeVerticalNavRect = observeNonZeroRect<HTMLElement, Element>({ width: 260, height: 640 });
const observeHorizontalNavRect = observeNonZeroRect<HTMLElement, Element>({ width: 640, height: 60 });

interface Props {
  result: SimilarityScanResult;
  mediaAccess: MediaAccess | null;
  onClose: () => void;
  onMerged: (count: number) => void;
}
interface Choice {
  keep?: string;
  skipped?: boolean;
  excludedTags?: string[];
  spared?: string[];
}
const filename = (item: SimilarityItem) => item.name.toLowerCase().endsWith("." + item.ext.toLowerCase())
  ? item.name : item.name + "." + item.ext;
const dimensions = (item: SimilarityItem) => `${item.width} × ${item.height} · ${formatBytes(item.size)}`;
const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
const toggle = (values: string[], value: string) => values.includes(value) ? values.filter(v => v !== value) : [...values, value];

function Metadata({ keep, copies, excluded, change }: {
  keep: SimilarityItem; copies: SimilarityItem[]; excluded: string[]; change: (tags: string[]) => void;
}) {
  // The parent keys this panel by its ordered members, so tag edits keep the loaded details.
  const [items] = useState(() => [keep.id, ...copies.map(item => item.id)]);
  const [details, setDetails] = useState<ItemDetails[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const rows: ItemDetails[] = [];
      for (let i = 0; i < items.length; i += 4) {
        rows.push(...await Promise.all(items.slice(i, i + 4).map(item =>
          api<ItemDetails>("/api/items/" + encodeURIComponent(item), { signal: controller.signal }))));
      }
      if (!controller.signal.aborted) setDetails(rows);
    };
    void load().catch(() => { if (!controller.signal.aborted) setError("无法读取合并信息，请重新筛查"); });
    return () => controller.abort();
  }, [items]);
  if (!details.length) return <p>{error || "正在读取合并信息…"}</p>;
  return <dl>
    <dt>保留文件</dt><dd>{filename(keep)}</dd>
    {keep.rating > 0 && <><dt>评分保护</dt><dd className="sr-gold">★ {keep.rating} 已评分 · 默认保留</dd></>}
    <dt>来源链接</dt><dd>{details.find(d => d.sourceUrl)?.sourceUrl || "无链接"}</dd>
    <dt>文件夹</dt><dd>{unique(details.flatMap(d => d.folders)).join("、") || "无文件夹"}</dd>
    <dt>创作者</dt><dd>{unique(details.flatMap(d => d.artists?.map(a => a.name) ?? [])).join("、") || "无"}</dd>
    <dt>合并标签</dt><dd>{unique(details.flatMap(d => d.tags)).map(tag => {
      const original = details[0].tags.includes(tag);
      return <label key={tag}><input type="checkbox" disabled={original} checked={original || !excluded.includes(tag)}
        onChange={() => change(toggle(excluded, tag))} />{tag}{!original && <b> +</b>}</label>;
    })}{details.every(d => !d.tags.length) && "无标签"}</dd>
    <dt>注释</dt><dd style={{ whiteSpace: "pre-wrap" }}>{unique(details.map(d => d.annotation)).join("\n\n") || "无注释"}</dd>
    <dt>移入回收站</dt><dd className="sr-red">{copies.map(item => <div key={item.id}>{filename(item)}</div>)}</dd>
  </dl>;
}

export function SimilarityReview({ result, mediaAccess, onClose, onMerged }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const confirm = useRef<HTMLDialogElement>(null);
  const [threshold, setThreshold] = useState(result.threshold);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [focus, setFocus] = useState("");
  const [preview, setPreview] = useState<SimilarityItem | null>(null);
  const [locked, setLocked] = useState(false);
  const lens = useRef<HTMLImageElement>(null);
  const [scale, setScale] = useState(1);
  const timer = useRef<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const node = modal.current!;
    node.showModal();
    return () => { window.clearTimeout(timer.current); node.close(); };
  }, []);
  const groups = useMemo(() => result.groups.flatMap((group, index) => {
    const items = group.items.filter(item => item.score >= threshold);
    if (items.length < 2) return [];
    const choice = choices[group.id] ?? {};
    if (choice.keep && !items.some(item => item.id === choice.keep)) return [];
    const keep = items.find(item => item.id === choice.keep) ?? items[0];
    const rated = items.filter(item => item.rating > 0);
    const copies = items.filter(item => !item.rating && item !== keep && !choice.spared?.includes(item.id));
    const skipped = !copies.length || (choice.skipped ?? rated.length > 1);
    return [{ id: group.id, number: index + 1, items, keep, copies, rated, skipped, choice,
      score: items.reduce((min, item) => Math.min(min, item.score), 100).toFixed(1) }];
  }), [choices, result, threshold]);
  const current = groups.find(group => group.id === focus) ?? groups[0];
  const hasCurrent = Boolean(current);
  const currentIndex = current ? groups.indexOf(current) : -1;
  const navRef = useRef<HTMLElement>(null);
  const [isHorizontalNav, setIsHorizontalNav] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 860px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 860px)");
    const onChange = (event: MediaQueryListEvent) => setIsHorizontalNav(event.matches);
    setIsHorizontalNav(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const navVirtualizer = useVirtualizer({
    enabled: hasCurrent,
    count: groups.length,
    getScrollElement: () => navRef.current,
    observeElementRect: isHorizontalNav ? observeHorizontalNavRect : observeVerticalNavRect,
    getItemKey: (index) => groups[index]?.id ?? index,
    horizontal: isHorizontalNav,
    estimateSize: () => (isHorizontalNav ? 176 : 82),
    measureElement: (el) => {
      const rect = el.getBoundingClientRect();
      const size = isHorizontalNav ? rect.width : rect.height;
      return size > 0 ? size : isHorizontalNav ? 176 : 82;
    },
    overscan: 5,
    initialRect: isHorizontalNav ? { width: 640, height: 60 } : { width: 260, height: 640 },
  });
  const navVirtualizerRef = useRef(navVirtualizer);
  navVirtualizerRef.current = navVirtualizer;
  useLayoutEffect(() => {
    if (hasCurrent) navVirtualizerRef.current.measure();
  }, [hasCurrent, isHorizontalNav]);
  useEffect(() => {
    const el = navRef.current;
    if (!el || !groups.length) return;
    const total = navVirtualizerRef.current.getTotalSize();
    if (isHorizontalNav ? el.scrollLeft > total : el.scrollTop > total) {
      if (isHorizontalNav) el.scrollLeft = 0;
      else el.scrollTop = 0;
      navVirtualizerRef.current.scrollToOffset(0);
    } else if (currentIndex >= 0) {
      try {
        navVirtualizerRef.current.scrollToIndex(currentIndex, { align: "auto" });
      } catch {
        // Ignore layout scroll failures in non-visual environments.
      }
    }
  }, [currentIndex, groups.length, isHorizontalNav]);
  const selected = groups.filter(group => !group.skipped);
  const total = selected.reduce((n, group) => n + group.items.length, 0);
  const count = selected.reduce((n, group) => n + group.copies.length, 0);
  const rated = selected.reduce((n, group) => n + group.rated.length, 0);
  const update = (id: string, patch: Choice) => setChoices(old => ({
    ...old, [id]: { ...old[id], ...patch },
  }));
  const closePreview = () => { window.clearTimeout(timer.current); setPreview(null); setLocked(false); setScale(1); };
  const switchGroup = (id: string) => { closePreview(); setFocus(id); };
  const choose = (item: SimilarityItem) => {
    closePreview();
    update(current.id, { keep: item.id, excludedTags: [] });
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await api<{ affected: number }>("/api/admin/similarity/merge", {
        method: "POST", headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify({ runId: result.runId, groups: selected.map(g => ({
          id: g.id, keep: g.keep.id, copies: g.copies.map(item => item.id), excludedTags: g.choice.excludedTags ?? [],
        })) }),
      });
      onMerged(response.affected);
    } catch (e) {
      setError(e instanceof Error ? e.message : "合并失败");
      confirm.current?.close();
    } finally { setBusy(false); }
  };
  const step = (direction: number) => {
    if (preview) {
      const items = current.items;
      setPreview(items[(items.indexOf(preview) + direction + items.length) % items.length]);
    } else {
      const next = groups[groups.indexOf(current) + direction];
      if (next) switchGroup(next.id);
    }
  };
  return <dialog id="similarity-detail" ref={modal} className="sr-review" aria-label="相似筛查"
    onCancel={e => { e.preventDefault(); if (preview) closePreview(); else if (!busy) onClose(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if (confirm.current?.open || !current || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.target instanceof HTMLInputElement && !preview) return;
      if (e.key === " " && preview) { e.preventDefault(); if (locked) closePreview(); else setLocked(true); }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); step(e.key === "ArrowLeft" ? -1 : 1); }
      if (!preview && /^[1-9]$/.test(e.key) && current.items[+e.key - 1]) choose(current.items[+e.key - 1]);
      if (!preview && e.key.toLowerCase() === "s") update(current.id, { skipped: !current.skipped });
    }}>
    <header><strong>相似筛查 <i>/</i> {result.folders.length === 1 ? result.folders[0].name : "全部画师"}</strong>
      <small>已扫描 {result.scannedItems} 张 · {groups.length} 组</small>
      <label className="sr-range">相似度阈值 <input type="range" min={result.threshold} max={100} step={1 / 64} value={threshold}
        onChange={e => { closePreview(); setThreshold(e.target.valueAsNumber); }} />{+threshold.toFixed(2)}%</label>
      <span className="sr-gold">★ 已评分项受保护</span>
      <button aria-label="关闭" onClick={onClose}><X size={16}/></button>
    </header>
    {current ? <div className="sr-layout">
      <nav ref={navRef} aria-label="相似组">
        <div className="sr-select"><button onClick={() => {
          const skipped = selected.length > 0;
          setChoices(old => ({ ...old, ...Object.fromEntries(groups.map(g => [g.id, { ...g.choice, skipped: skipped || g.rated.length > 1 }])) }));
        }}>{selected.length ? "全不选" : "选择无冲突组"}</button></div>
        <div
          className="sr-nav-list"
          style={
            isHorizontalNav
              ? { position: "relative", width: navVirtualizer.getTotalSize(), height: 60, flex: "none" }
              : { position: "relative", height: navVirtualizer.getTotalSize(), width: "100%", flex: "none" }
          }
        >
          {navVirtualizer.getVirtualItems().map((vRow) => {
            const g = groups[vRow.index];
            if (!g) return null;
            return (
              <div
                key={vRow.key}
                data-index={vRow.index}
                ref={navVirtualizer.measureElement}
                className={`sr-entry ${current === g ? "active" : ""} ${g.skipped ? "skip" : ""}`}
                style={
                  isHorizontalNav
                    ? {
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: 176,
                        height: "100%",
                        transform: `translateX(${vRow.start}px)`,
                      }
                    : {
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vRow.start}px)`,
                      }
                }
              >
                <input type="checkbox" aria-label={`合并第 ${g.number} 组`} checked={!g.skipped} disabled={!g.copies.length}
                  onChange={() => update(g.id, { skipped: !g.skipped })}/>
                <button onClick={() => switchGroup(g.id)}>
                  <img loading="lazy" src={mediaUrl(g.keep.id, g.keep.modificationTime, "thumbnail", mediaAccess)} alt=""/>
                  <span>第 {g.number} 组<small>{g.items.length} 张 · {g.score}%{g.skipped && " · 已跳过"}</small></span>
                  {!!g.rated.length && <span className="sr-gold">★{g.rated.length > 1 && " 多项"}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </nav>
      <div className="sr-center">
        <div className="sr-head">
          <input aria-label="合并当前组" type="checkbox" checked={!current.skipped} disabled={!current.copies.length}
            onChange={() => update(current.id, { skipped: !current.skipped })}/>
          <strong>第 {current.number} 组 · {current.items.length} 张 · <b>{current.score}% 相似</b></strong>
          <button disabled={!current.copies.length} onClick={() => update(current.id, { skipped: !current.skipped })}>
            {current.skipped ? "纳入本组" : "跳过本组"}</button>
        </div>
        <div className="sr-images" key={current.id}>
          {current.items.map(item => <div key={item.id} className={item === current.keep ? "sr-unit keeper" : "sr-unit"}>
            <button className="sr-picture" aria-pressed={item === current.keep} onClick={() => choose(item)}
              onMouseEnter={() => { if (!locked) timer.current = window.setTimeout(() => setPreview(item), 280); }}
              onMouseMove={e => {
                if (!lens.current || locked || !item.width || !item.height) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const image = lens.current;
                const ratio = Math.min((rect.width - 4) / item.width, (rect.height - 4) / item.height);
                const offset = (pos: number, length: number, pixels: number, frame: number) =>
                  Math.max(Math.min(0, frame - pixels), Math.min(0, frame / 2 - (pos - (length - pixels * ratio) / 2) / ratio));
                const x = offset(e.clientX - rect.left, rect.width, item.width, image.parentElement!.clientWidth);
                const y = offset(e.clientY - rect.top, rect.height, item.height, image.parentElement!.clientHeight);
                image.style.transform = `translate(${x}px, ${y}px)`;
              }}
              onMouseLeave={() => { if (!locked) closePreview(); }}>
              <img src={mediaUrl(item.id, item.modificationTime, "preview", mediaAccess)} alt={filename(item)} loading="lazy"/>
              {item === current.keep && <span><Check size={13}/>保留</span>}
              {item.rating > 0 && <span className="sr-gold">★ {item.rating} 受保护</span>}
            </button>
            <strong title={filename(item)}>{filename(item)}</strong>
            <small>{dimensions(item)} · {item.id === result.groups[current.number - 1].representativeId ? "推荐" : item.score.toFixed(1) + "%"}</small>
            {item !== current.keep && !item.rating && <label className="sr-trash"><input type="checkbox" checked={current.copies.includes(item)}
              onChange={() => update(current.id, { spared: toggle(current.choice.spared ?? [], item.id) })}/>{current.copies.includes(item) ? "移入回收站" : "额外保留"}</label>}
          </div>)}
        </div>
        <small>点击图片保留 · 悬停放大 · 空格锁定 · ← → 切换</small>
      </div>
      <aside><div className="sr-head"><strong>合并前核对</strong></div>
        {current.rated.some(item => item !== current.keep) && <p className="sr-gold">★ {current.rated.length} 张已评分作品均保留</p>}
        {current.skipped ? <p>本组已跳过，不会修改任何文件。</p> :
          <Metadata key={JSON.stringify([current.id, current.keep.id, ...current.copies.map(c => c.id)])} keep={current.keep} copies={current.copies} excluded={current.choice.excludedTags ?? []}
            change={excludedTags => update(current.id, { excludedTags })}/>}
      </aside>
    </div> : <div className="sr-empty">没有达到当前相似度的图片组</div>}
    <footer><span>已选 {selected.length} 组 · 保留 {total - count} 张 · 移入回收站 {count} 张 · 跳过 {groups.length - selected.length} 组</span>
      <span role="alert" className="sr-red">{error || (count + selected.length > 500 ? "每批最多 500 张，请减少选择" : "")}</span>
      {current && <button onClick={() => { setChoices(old => ({ ...old, [current.id]: {} })); }}>重置本组</button>}
      <button className="sr-primary" disabled={!count || count + selected.length > 500 || busy}
        onClick={() => { closePreview(); confirm.current?.showModal(); confirm.current?.querySelector("button")?.focus(); }}>确认合并…</button>
    </footer>
    {preview && <div className={locked ? "sr-preview locked" : "sr-preview lens" + (current.items.indexOf(preview) >= current.items.length / 2 ? " left" : "")} onClick={closePreview}
      onWheel={e => { if (locked) setScale(old => Math.min(5, Math.max(1, old - Math.sign(e.deltaY) * 0.25))); }}>
      <div><img onError={e => {
        const fallback = mediaUrl(preview.id, preview.modificationTime, "preview", mediaAccess);
        if (e.currentTarget.getAttribute("src") !== fallback) e.currentTarget.src = fallback;
      }} ref={lens} key={preview.id + String(locked)} style={locked ? { transform: `scale(${scale})` } : undefined} src={mediaUrl(preview.id, preview.modificationTime, "original", mediaAccess)} alt={filename(preview)}/></div>
      <span>{locked ? "滚轮缩放 · ← → 对比 · 点击关闭" : "1:1 悬浮预览"} · {filename(preview)} · {preview.width} × {preview.height}</span>
    </div>}
    <dialog className="sr-confirm" ref={confirm} aria-label="确认批量合并" onCancel={e => { e.stopPropagation(); if (busy) e.preventDefault(); }}>
      <strong><TriangleAlert size={17}/>确认批量合并</strong>
      <p>涉及 {total} 张，保留 {total - count} 张（含 {rated} 张评分受保护），其余 {count} 张移入图库回收站。</p>
      <p>合并所选标签、文件夹、创作者和注释，缺少来源时补入首个链接。未逐组核对的选中组默认合并全部标签。</p>

      <div><button disabled={busy} onClick={() => confirm.current?.close()}>取消</button>
        <button className="sr-primary" disabled={busy} onClick={() => void submit()}>{busy ? "合并中…" : "确认合并"}</button></div>
    </dialog>
  </dialog>;
}
